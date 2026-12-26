const axios = require('axios')
const http = require('http')
const https = require('https')
const crypto = require('crypto')
const ProxyHelper = require('../../utils/proxyHelper')
const logger = require('../../utils/logger')
const { filterForOpenAI } = require('../../utils/headerFilter')
const { IncrementalSSEParser } = require('../../utils/sseParser')
const openaiResponsesAccountService = require('../account/openaiResponsesAccountService')
const apiKeyService = require('../apiKeyService')
const unifiedOpenAIScheduler = require('../scheduler/unifiedOpenAIScheduler')
const config = require('../../../config/config')
const LRUCache = require('../../utils/lruCache')
const upstreamErrorHelper = require('../../utils/upstreamErrorHelper')
const {
  createRequestDetailMeta,
  extractOpenAICacheReadTokens
} = require('../../utils/requestDetailHelper')

// lastUsedAt 更新节流（每账户 60 秒内最多更新一次，使用 LRU 防止内存泄漏）
const lastUsedAtThrottle = new LRUCache(1000)
const LAST_USED_AT_THROTTLE_MS = 60000

// 直连（无代理）上游时复用的持久 keep-alive Agent（baseApi 可能是 http 或 https）
const KEEP_ALIVE_AGENT_OPTIONS = { keepAlive: true, maxSockets: 256, maxFreeSockets: 64 }
const keepAliveHttpAgent = new http.Agent(KEEP_ALIVE_AGENT_OPTIONS)
const keepAliveHttpsAgent = new https.Agent(KEEP_ALIVE_AGENT_OPTIONS)

const HOP_BY_HOP_HEADERS = new Set([
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding'
])

const PASSTHROUGH_RESPONSE_HEADERS = ['openai-version', 'x-request-id', 'openai-processing-ms']

function extractSessionId(req) {
  const headers = req.headers || {}
  let headerSessionId = headers.session_id || headers['x-session-id'] || null
  if (!headerSessionId) {
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase()
      if (lower === 'session_id' || lower === 'x-session-id') {
        headerSessionId = Array.isArray(value) ? value[0] : value
        break
      }
    }
  }
  return (
    headerSessionId ||
    req.body?.session_id ||
    req.body?.conversation_id ||
    req.body?.prompt_cache_key ||
    null
  )
}

function isCompactPath(req) {
  return (
    req.path === '/responses/compact' ||
    req.path === '/v1/responses/compact' ||
    Boolean(req.originalUrl && req.originalUrl.includes('/responses/compact'))
  )
}

function buildTargetUrl(baseApiRaw, req) {
  const baseApi = (baseApiRaw || '').replace(/\/+$/, '')
  const compact = isCompactPath(req)
  let targetPath = req.path || (compact ? '/responses/compact' : '/responses')

  if (baseApi.endsWith('/v1') && targetPath.startsWith('/v1/')) {
    targetPath = targetPath.slice(3)
  }

  return `${baseApi}${targetPath}`
}

function extractCacheCreationTokens(usageData) {
  if (!usageData || typeof usageData !== 'object') {
    return 0
  }

  const details = usageData.input_tokens_details || usageData.prompt_tokens_details || {}
  const candidates = [
    details.cache_creation_input_tokens,
    details.cache_creation_tokens,
    usageData.cache_creation_input_tokens,
    usageData.cache_creation_tokens
  ]

  for (const value of candidates) {
    if (value !== undefined && value !== null && value !== '') {
      const parsed = Number(value)
      if (!Number.isNaN(parsed)) {
        return parsed
      }
    }
  }

  return 0
}

class OpenAIResponsesRelayService {
  constructor() {
    this.defaultTimeout = config.requestTimeout || 600000
  }

  async _throttledUpdateLastUsedAt(accountId) {
    const now = Date.now()
    const lastUpdate = lastUsedAtThrottle.get(accountId)

    if (lastUpdate && now - lastUpdate < LAST_USED_AT_THROTTLE_MS) {
      return
    }

    lastUsedAtThrottle.set(accountId, now, LAST_USED_AT_THROTTLE_MS)
    await openaiResponsesAccountService.updateAccount(accountId, {
      lastUsedAt: new Date().toISOString()
    })
  }

  _buildUpstreamHeaders(incomingHeaders = {}, fullAccount) {
    const filtered = filterForOpenAI(incomingHeaders)
    const headers = {}
    let incomingUserAgent = null

    for (const [key, value] of Object.entries(filtered)) {
      const lower = key.toLowerCase()
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-type') {
        continue
      }
      if (lower === 'user-agent') {
        incomingUserAgent = value
        continue
      }
      headers[key] = value
    }

    headers.Authorization = `Bearer ${fullAccount.apiKey}`
    headers['Content-Type'] = 'application/json'

    if (fullAccount.userAgent) {
      headers['User-Agent'] = fullAccount.userAgent
      logger.debug(`📱 Using custom User-Agent: ${fullAccount.userAgent}`)
    } else if (incomingUserAgent) {
      headers['User-Agent'] = incomingUserAgent
      logger.debug(`📱 Forwarding original User-Agent: ${incomingUserAgent}`)
    }

    return headers
  }

  async handleRequest(req, res, account, apiKeyData) {
    let abortController = null
    const sessionId = extractSessionId(req)
    const sessionHash = sessionId
      ? crypto.createHash('sha256').update(String(sessionId)).digest('hex')
      : null

    try {
      const fullAccount =
        account?.apiKey && account?.baseApi
          ? account
          : await openaiResponsesAccountService.getAccount(account.id)
      if (!fullAccount) {
        throw new Error('Account not found')
      }

      abortController = new AbortController()

      const handleClientDisconnect = () => {
        logger.info('🔌 Client disconnected, aborting OpenAI-Responses request')
        if (abortController && !abortController.signal.aborted) {
          abortController.abort()
        }
      }

      req.once('close', handleClientDisconnect)
      res.once('close', handleClientDisconnect)

      const targetUrl = buildTargetUrl(fullAccount.baseApi, req)
      logger.info(`🎯 Forwarding to: ${targetUrl}`)

      const headers = this._buildUpstreamHeaders(req.headers, fullAccount)
      const isStream = Boolean(req.body?.stream)

      const requestOptions = {
        method: req.method || 'POST',
        url: targetUrl,
        headers,
        data: req.body,
        timeout: this.defaultTimeout,
        responseType: isStream ? 'stream' : 'json',
        validateStatus: () => true,
        signal: abortController.signal
      }

      const proxyAgent = fullAccount.proxy ? ProxyHelper.createProxyAgent(fullAccount.proxy) : null
      if (proxyAgent) {
        requestOptions.httpAgent = proxyAgent
        requestOptions.httpsAgent = proxyAgent
        requestOptions.proxy = false
        logger.info(
          `🌐 Using proxy for OpenAI-Responses: ${ProxyHelper.getProxyDescription(fullAccount.proxy)}`
        )
      } else {
        requestOptions.httpAgent = keepAliveHttpAgent
        requestOptions.httpsAgent = keepAliveHttpsAgent
      }

      logger.info('📤 OpenAI-Responses relay request', {
        accountId: account.id,
        accountName: account.name,
        targetUrl,
        method: requestOptions.method,
        stream: isStream,
        model: req.body?.model || 'unknown',
        userAgent: headers['User-Agent'] || 'not set'
      })

      const response = await axios(requestOptions)

      if (response.status === 429) {
        const { resetsInSeconds, errorData } = await this._handle429Error(
          account,
          response,
          isStream,
          sessionHash
        )

        const oaiAutoProtectionDisabled =
          account?.disableAutoProtection === true || account?.disableAutoProtection === 'true'
        if (!oaiAutoProtectionDisabled) {
          await upstreamErrorHelper
            .markTempUnavailable(
              account.id,
              'openai-responses',
              429,
              resetsInSeconds || upstreamErrorHelper.parseRetryAfter(response.headers)
            )
            .catch(() => {})
        }

        req.removeListener('close', handleClientDisconnect)
        res.removeListener('close', handleClientDisconnect)

        const errorResponse = errorData || {
          error: {
            message: 'Rate limit exceeded',
            type: 'rate_limit_error',
            code: 'rate_limit_exceeded',
            resets_in_seconds: resetsInSeconds
          }
        }
        return res.status(429).json(errorResponse)
      }

      if (response.status >= 400) {
        let errorData = response.data
        if (response.data && typeof response.data.pipe === 'function') {
          const chunks = []
          await new Promise((resolve) => {
            response.data.on('data', (chunk) => chunks.push(chunk))
            response.data.on('end', resolve)
            response.data.on('error', resolve)
            setTimeout(resolve, 5000)
          })
          const fullResponse = Buffer.concat(chunks).toString()

          try {
            if (fullResponse.includes('data: ')) {
              const lines = fullResponse.split('\n')
              for (const line of lines) {
                if (line.startsWith('data: ')) {
                  const jsonStr = line.slice(6).trim()
                  if (jsonStr && jsonStr !== '[DONE]') {
                    errorData = JSON.parse(jsonStr)
                    break
                  }
                }
              }
            } else {
              errorData = JSON.parse(fullResponse)
            }
          } catch (parseErr) {
            logger.error('Failed to parse error response:', parseErr)
            errorData = { error: { message: fullResponse || 'Unknown error' } }
          }
        }

        logger.error('OpenAI-Responses API error', {
          status: response.status,
          statusText: response.statusText,
          errorData
        })

        if (response.status === 401) {
          logger.warn(`🚫 OpenAI Responses账号认证失败（401错误）for account ${account?.id}`)

          try {
            const oaiAutoProtectionDisabled =
              account?.disableAutoProtection === true || account?.disableAutoProtection === 'true'
            if (!oaiAutoProtectionDisabled) {
              await upstreamErrorHelper
                .markTempUnavailable(account.id, 'openai-responses', 401)
                .catch(() => {})
            }
            if (sessionHash) {
              await unifiedOpenAIScheduler._deleteSessionMapping(sessionHash).catch(() => {})
            }
          } catch (markError) {
            logger.error(
              '❌ Failed to mark OpenAI-Responses account temporarily unavailable after 401:',
              markError
            )
          }

          let unauthorizedResponse = errorData
          if (
            !unauthorizedResponse ||
            typeof unauthorizedResponse !== 'object' ||
            unauthorizedResponse.pipe ||
            Buffer.isBuffer(unauthorizedResponse)
          ) {
            const fallbackMessage =
              typeof errorData === 'string' && errorData.trim() ? errorData.trim() : 'Unauthorized'
            unauthorizedResponse = {
              error: {
                message: fallbackMessage,
                type: 'unauthorized',
                code: 'unauthorized'
              }
            }
          }

          req.removeListener('close', handleClientDisconnect)
          res.removeListener('close', handleClientDisconnect)

          return res.status(401).json(unauthorizedResponse)
        }

        if (response.status >= 500 && account?.id) {
          try {
            const oaiAutoProtectionDisabled =
              account?.disableAutoProtection === true || account?.disableAutoProtection === 'true'
            if (!oaiAutoProtectionDisabled) {
              await upstreamErrorHelper.markTempUnavailable(
                account.id,
                'openai-responses',
                response.status
              )
            }
            if (sessionHash) {
              await unifiedOpenAIScheduler._deleteSessionMapping(sessionHash).catch(() => {})
            }
          } catch (markError) {
            logger.warn(
              'Failed to mark OpenAI-Responses account temporarily unavailable:',
              markError
            )
          }
        }

        req.removeListener('close', handleClientDisconnect)
        res.removeListener('close', handleClientDisconnect)

        return res
          .status(response.status)
          .json(upstreamErrorHelper.sanitizeErrorForClient(errorData))
      }

      await this._throttledUpdateLastUsedAt(account.id)

      for (const key of PASSTHROUGH_RESPONSE_HEADERS) {
        const val = response.headers?.[key]
        if (val !== undefined) {
          res.setHeader(key, val)
        }
      }

      if (isStream && response.data && typeof response.data.pipe === 'function') {
        return this._handleStreamResponse(
          response,
          res,
          account,
          apiKeyData,
          req.body?.model,
          handleClientDisconnect,
          req
        )
      }

      req.removeListener('close', handleClientDisconnect)
      res.removeListener('close', handleClientDisconnect)

      return this._handleNormalResponse(response, res, account, apiKeyData, req.body?.model, req)
    } catch (error) {
      if (abortController && !abortController.signal.aborted) {
        abortController.abort()
      }

      const errorInfo = {
        message: error.message,
        code: error.code,
        status: error.response?.status,
        statusText: error.response?.statusText
      }
      logger.error('OpenAI-Responses relay error:', errorInfo)

      if (error.code === 'ECONNREFUSED' || error.code === 'ETIMEDOUT') {
        if (account?.id) {
          const oaiAutoProtectionDisabled =
            account?.disableAutoProtection === true || account?.disableAutoProtection === 'true'
          if (!oaiAutoProtectionDisabled) {
            await upstreamErrorHelper
              .markTempUnavailable(account.id, 'openai-responses', 503)
              .catch(() => {})
          }
        }
      }

      if (res.headersSent) {
        return res.end()
      }

      if (error.response) {
        const status = error.response.status || 500
        let errorData = {
          error: {
            message: error.response.statusText || 'Request failed',
            type: 'api_error',
            code: error.code || 'unknown'
          }
        }

        if (error.response.data) {
          if (typeof error.response.data === 'object' && !error.response.data.pipe) {
            errorData = error.response.data
          } else if (typeof error.response.data === 'string') {
            try {
              errorData = JSON.parse(error.response.data)
            } catch (parseErr) {
              errorData.error.message = error.response.data
            }
          }
        }

        if (status === 401) {
          logger.warn(
            `🚫 OpenAI Responses账号认证失败（401错误）for account ${account?.id} (catch handler)`
          )

          try {
            const oaiAutoProtectionDisabled =
              account?.disableAutoProtection === true || account?.disableAutoProtection === 'true'
            if (!oaiAutoProtectionDisabled) {
              await upstreamErrorHelper
                .markTempUnavailable(account.id, 'openai-responses', 401)
                .catch(() => {})
            }
            if (sessionHash) {
              await unifiedOpenAIScheduler._deleteSessionMapping(sessionHash).catch(() => {})
            }
          } catch (markError) {
            logger.error(
              '❌ Failed to mark OpenAI-Responses account temporarily unavailable in catch handler:',
              markError
            )
          }

          let unauthorizedResponse = errorData
          if (
            !unauthorizedResponse ||
            typeof unauthorizedResponse !== 'object' ||
            unauthorizedResponse.pipe ||
            Buffer.isBuffer(unauthorizedResponse)
          ) {
            const fallbackMessage =
              typeof errorData === 'string' && errorData.trim() ? errorData.trim() : 'Unauthorized'
            unauthorizedResponse = {
              error: {
                message: fallbackMessage,
                type: 'unauthorized',
                code: 'unauthorized'
              }
            }
          }

          return res.status(401).json(unauthorizedResponse)
        }

        return res.status(status).json(upstreamErrorHelper.sanitizeErrorForClient(errorData))
      }

      return res.status(500).json({
        error: {
          message: 'Internal server error',
          type: 'internal_error',
          details: error.message
        }
      })
    }
  }

  async _handleStreamResponse(
    response,
    res,
    account,
    apiKeyData,
    requestedModel,
    handleClientDisconnect,
    req
  ) {
    res.status(response.status)
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders()
    }

    let usageData = null
    let actualModel = null
    let rateLimitDetected = false
    let rateLimitResetsInSeconds = null
    let streamEnded = false

    const sseParser = new IncrementalSSEParser()

    const processSSEEvent = (eventData) => {
      if (eventData.type === 'response.completed' && eventData.response) {
        if (eventData.response.model) {
          actualModel = eventData.response.model
          logger.debug(`📊 Captured actual model from response.completed: ${actualModel}`)
        }

        if (eventData.response.usage) {
          usageData = eventData.response.usage
          logger.info('📊 Successfully captured usage data from OpenAI-Responses:', {
            input_tokens: usageData.input_tokens,
            output_tokens: usageData.output_tokens,
            total_tokens: usageData.total_tokens
          })
        }
      }

      if (eventData.error) {
        if (
          eventData.error.type === 'rate_limit_error' ||
          eventData.error.type === 'usage_limit_reached' ||
          eventData.error.type === 'rate_limit_exceeded'
        ) {
          rateLimitDetected = true
          if (eventData.error.resets_in_seconds) {
            rateLimitResetsInSeconds = eventData.error.resets_in_seconds
            logger.warn(
              `🚫 Rate limit detected in stream, resets in ${rateLimitResetsInSeconds} seconds (${Math.ceil(rateLimitResetsInSeconds / 60)} minutes)`
            )
          }
        }
      }
    }

    response.data.on('data', (chunk) => {
      try {
        if (!res.destroyed && !streamEnded) {
          res.write(chunk)
        }

        const events = sseParser.feed(chunk)
        for (const event of events) {
          if (event.type === 'data' && event.data) {
            processSSEEvent(event.data)
          }
        }
      } catch (chunkError) {
        logger.error('Error processing stream chunk:', chunkError)
      }
    })

    response.data.on('end', async () => {
      streamEnded = true

      const remaining = sseParser.getRemaining()
      if (remaining.trim()) {
        const events = sseParser.feed('\n\n')
        for (const event of events) {
          if (event.type === 'data' && event.data) {
            processSSEEvent(event.data)
          }
        }
      }

      if (usageData) {
        try {
          const totalInputTokens = usageData.input_tokens || usageData.prompt_tokens || 0
          const outputTokens = usageData.output_tokens || usageData.completion_tokens || 0
          const cacheReadTokens = extractOpenAICacheReadTokens(usageData)
          const cacheCreateTokens = extractCacheCreationTokens(usageData)
          const actualInputTokens = Math.max(0, totalInputTokens - cacheReadTokens)

          const totalTokens =
            usageData.total_tokens || totalInputTokens + outputTokens + cacheCreateTokens
          const modelToRecord = actualModel || requestedModel || 'gpt-4'
          const serviceTier = req._serviceTier || req?.body?.service_tier || null

          await apiKeyService.recordUsage(
            apiKeyData.id,
            actualInputTokens,
            outputTokens,
            cacheCreateTokens,
            cacheReadTokens,
            modelToRecord,
            account.id,
            'openai-responses',
            serviceTier,
            createRequestDetailMeta(req, {
              requestBody: req.body,
              stream: true,
              statusCode: res.statusCode
            })
          )

          logger.info(
            `📊 Recorded usage - Input: ${totalInputTokens}(actual:${actualInputTokens}+cached:${cacheReadTokens}), CacheCreate: ${cacheCreateTokens}, Output: ${outputTokens}, Total: ${totalTokens}, Model: ${modelToRecord}`
          )

          await openaiResponsesAccountService.updateAccountUsage(account.id, totalTokens)

          if (parseFloat(account.dailyQuota) > 0) {
            const CostCalculator = require('../../utils/costCalculator')
            const costInfo = CostCalculator.calculateCost(
              {
                input_tokens: actualInputTokens,
                output_tokens: outputTokens,
                cache_creation_input_tokens: cacheCreateTokens,
                cache_read_input_tokens: cacheReadTokens
              },
              modelToRecord,
              serviceTier
            )
            await openaiResponsesAccountService.updateUsageQuota(account.id, costInfo.costs.total)
          }
        } catch (recordError) {
          logger.error('Failed to record usage:', recordError)
        }
      }

      if (rateLimitDetected) {
        const sessionId = extractSessionId(req)
        const sessionHash = sessionId
          ? crypto.createHash('sha256').update(String(sessionId)).digest('hex')
          : null

        await unifiedOpenAIScheduler.markAccountRateLimited(
          account.id,
          'openai-responses',
          sessionHash,
          rateLimitResetsInSeconds
        )

        logger.warn(
          `🚫 Processing rate limit for OpenAI-Responses account ${account.id} from stream`
        )
      }

      req.removeListener('close', handleClientDisconnect)
      res.removeListener('close', handleClientDisconnect)

      if (!res.destroyed) {
        res.end()
      }

      logger.info('Stream response completed', {
        accountId: account.id,
        hasUsage: Boolean(usageData),
        actualModel: actualModel || 'unknown'
      })
    })

    response.data.on('error', (streamError) => {
      streamEnded = true
      logger.error('Stream error:', streamError)

      req.removeListener('close', handleClientDisconnect)
      res.removeListener('close', handleClientDisconnect)

      if (!res.headersSent) {
        res.status(502).json({ error: { message: 'Upstream stream error' } })
      } else if (!res.destroyed) {
        res.end()
      }
    })

    const cleanup = () => {
      streamEnded = true
      try {
        response.data?.unpipe?.(res)
        response.data?.destroy?.()
      } catch (_) {
        // 忽略清理错误
      }
    }

    req.on('close', cleanup)
    req.on('aborted', cleanup)
  }

  async _handleNormalResponse(response, res, account, apiKeyData, requestedModel, req) {
    const responseData = response.data
    const usageData = responseData?.usage || responseData?.response?.usage
    const actualModel =
      responseData?.model || responseData?.response?.model || requestedModel || 'gpt-4'

    if (usageData) {
      try {
        const totalInputTokens = usageData.input_tokens || usageData.prompt_tokens || 0
        const outputTokens = usageData.output_tokens || usageData.completion_tokens || 0
        const cacheReadTokens = extractOpenAICacheReadTokens(usageData)
        const cacheCreateTokens = extractCacheCreationTokens(usageData)
        const actualInputTokens = Math.max(0, totalInputTokens - cacheReadTokens)

        const totalTokens =
          usageData.total_tokens || totalInputTokens + outputTokens + cacheCreateTokens
        const serviceTier = req?._serviceTier || req?.body?.service_tier || null

        await apiKeyService.recordUsage(
          apiKeyData.id,
          actualInputTokens,
          outputTokens,
          cacheCreateTokens,
          cacheReadTokens,
          actualModel,
          account.id,
          'openai-responses',
          serviceTier,
          createRequestDetailMeta(req, {
            requestBody: req?.body,
            stream: false,
            statusCode: response.status
          })
        )

        logger.info(
          `📊 Recorded non-stream usage - Input: ${totalInputTokens}(actual:${actualInputTokens}+cached:${cacheReadTokens}), CacheCreate: ${cacheCreateTokens}, Output: ${outputTokens}, Total: ${totalTokens}, Model: ${actualModel}`
        )

        await openaiResponsesAccountService.updateAccountUsage(account.id, totalTokens)

        if (parseFloat(account.dailyQuota) > 0) {
          const CostCalculator = require('../../utils/costCalculator')
          const costInfo = CostCalculator.calculateCost(
            {
              input_tokens: actualInputTokens,
              output_tokens: outputTokens,
              cache_creation_input_tokens: cacheCreateTokens,
              cache_read_input_tokens: cacheReadTokens
            },
            actualModel,
            serviceTier
          )
          await openaiResponsesAccountService.updateUsageQuota(account.id, costInfo.costs.total)
        }
      } catch (recordError) {
        logger.error('Failed to record usage:', recordError)
      }
    }

    res.status(response.status).json(responseData)

    logger.info('Normal response completed', {
      accountId: account.id,
      status: response.status,
      hasUsage: Boolean(usageData),
      model: actualModel
    })
  }

  async _handle429Error(account, response, isStream = false, sessionHash = null) {
    let resetsInSeconds = null
    let errorData = null

    try {
      if (isStream && response.data && typeof response.data.pipe === 'function') {
        const chunks = []
        await new Promise((resolve, reject) => {
          response.data.on('data', (chunk) => chunks.push(chunk))
          response.data.on('end', resolve)
          response.data.on('error', reject)
          setTimeout(resolve, 5000)
        })

        const fullResponse = Buffer.concat(chunks).toString()

        if (fullResponse.includes('data: ')) {
          const lines = fullResponse.split('\n')
          for (const line of lines) {
            if (line.startsWith('data: ')) {
              try {
                const jsonStr = line.slice(6).trim()
                if (jsonStr && jsonStr !== '[DONE]') {
                  errorData = JSON.parse(jsonStr)
                  break
                }
              } catch (parseErr) {
                // 继续尝试下一行
              }
            }
          }
        }

        if (!errorData) {
          try {
            errorData = JSON.parse(fullResponse)
          } catch (parseErr) {
            logger.error('Failed to parse 429 error response:', parseErr)
            logger.debug('Raw response:', fullResponse)
          }
        }
      } else if (response.data && typeof response.data !== 'object') {
        try {
          errorData = JSON.parse(response.data)
        } catch (parseErr) {
          logger.error('Failed to parse 429 error response as JSON:', parseErr)
          errorData = { error: { message: response.data } }
        }
      } else if (response.data && typeof response.data === 'object' && !response.data.pipe) {
        errorData = response.data
      }

      if (errorData && errorData.error) {
        if (errorData.error.resets_in_seconds) {
          resetsInSeconds = errorData.error.resets_in_seconds
          logger.info(
            `🕐 Rate limit will reset in ${resetsInSeconds} seconds (${Math.ceil(resetsInSeconds / 60)} minutes / ${Math.ceil(resetsInSeconds / 3600)} hours)`
          )
        } else if (errorData.error.resets_in) {
          resetsInSeconds = parseInt(errorData.error.resets_in, 10)
          logger.info(
            `🕐 Rate limit will reset in ${resetsInSeconds} seconds (${Math.ceil(resetsInSeconds / 60)} minutes / ${Math.ceil(resetsInSeconds / 3600)} hours)`
          )
        }
      }

      if (!resetsInSeconds) {
        logger.warn('⚠️ Could not extract reset time from 429 response, using default 60 minutes')
      }
    } catch (parseErr) {
      logger.error('⚠️ Failed to parse rate limit error:', parseErr)
    }

    await unifiedOpenAIScheduler.markAccountRateLimited(
      account.id,
      'openai-responses',
      sessionHash,
      resetsInSeconds
    )

    logger.warn('OpenAI-Responses account rate limited', {
      accountId: account.id,
      accountName: account.name,
      resetsInSeconds: resetsInSeconds || 'unknown',
      resetInMinutes: resetsInSeconds ? Math.ceil(resetsInSeconds / 60) : 60,
      resetInHours: resetsInSeconds ? Math.ceil(resetsInSeconds / 3600) : 1
    })

    return { resetsInSeconds, errorData }
  }

  _filterRequestHeaders(headers) {
    return filterForOpenAI(headers)
  }
}

module.exports = new OpenAIResponsesRelayService()
