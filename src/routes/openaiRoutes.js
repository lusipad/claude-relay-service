const express = require('express')
const router = express.Router()
const crypto = require('crypto')
const http = require('http')
const https = require('https')
const zlib = require('zlib')
const logger = require('../utils/logger')
const config = require('../../config/config')
const { authenticateApiKey } = require('../middleware/auth')
const unifiedOpenAIScheduler = require('../services/scheduler/unifiedOpenAIScheduler')
const openaiAccountService = require('../services/account/openaiAccountService')
const openaiResponsesAccountService = require('../services/account/openaiResponsesAccountService')
const openaiResponsesRelayService = require('../services/relay/openaiResponsesRelayService')
const apiKeyService = require('../services/apiKeyService')
const redis = require('../models/redis')
const ProxyHelper = require('../utils/proxyHelper')
const { updateRateLimitCounters } = require('../utils/rateLimitHelper')
const { createOpenAIResponsesSSEParser } = require('../utils/sseParser')
const openaiMediaRelayService = require('../services/relay/openaiMediaRelayService')
const { getSafeMessage } = require('../utils/errorSanitizer')
const {
  createRequestDetailMeta,
  extractMinimalReasoningBodyStub,
  extractOpenAICacheReadTokens
} = require('../utils/requestDetailHelper')
const requestDetailService = require('../services/requestDetailService')
const {
  ensureCodexStoreFalseBuffer,
  extractReasoningStubFromEnvelope
} = require('../utils/fastJsonEnvelope')

function buildConditionalOpenAIDetailMeta(req, overrides = {}) {
  const captureFast =
    typeof requestDetailService?.isCaptureEnabledFast === 'function'
      ? requestDetailService.isCaptureEnabledFast()
      : null

  if (captureFast === false && !createRequestDetailMeta._isMockFunction) {
    return null
  }

  const bodyPreviewFast =
    typeof requestDetailService?.isBodyPreviewEnabledFast === 'function'
      ? requestDetailService.isBodyPreviewEnabledFast()
      : null

  const hasUnparsedEnvelope = Boolean(req?._envelope && req._bodyParsed !== true)
  const { reasoningStub, ...cleanOverrides } = overrides

  if (bodyPreviewFast === false && !createRequestDetailMeta._isMockFunction) {
    const stubBody =
      cleanOverrides.requestBody !== undefined
        ? cleanOverrides.requestBody
        : hasUnparsedEnvelope
          ? reasoningStub
          : req?.body
    return createRequestDetailMeta(req, {
      ...cleanOverrides,
      requestBody: stubBody,
      includeBody: false
    })
  }

  if (
    hasUnparsedEnvelope &&
    bodyPreviewFast !== true &&
    !createRequestDetailMeta._isMockFunction &&
    cleanOverrides.requestBody === undefined
  ) {
    return createRequestDetailMeta(req, {
      ...cleanOverrides,
      requestBody: reasoningStub,
      includeBody: false
    })
  }

  return createRequestDetailMeta(req, cleanOverrides)
}

function decompressCodexBuffer(buf, contentEncoding) {
  if (!buf || buf.length === 0 || !contentEncoding) {
    return buf
  }
  const enc = String(contentEncoding).toLowerCase().trim()
  try {
    if (enc === 'gzip' || enc === 'x-gzip') {
      return zlib.gunzipSync(buf)
    }
    if (enc === 'deflate') {
      return zlib.inflateSync(buf)
    }
    if (enc === 'br' && typeof zlib.brotliDecompressSync === 'function') {
      return zlib.brotliDecompressSync(buf)
    }
  } catch (err) {
    logger.warn(`⚠️ Failed to decompress Codex ${enc} payload: ${err.message}`)
  }
  return buf
}

function wrapDecompressedCodexStream(res) {
  const enc = String(res.headers?.['content-encoding'] || '')
    .toLowerCase()
    .trim()
  if (enc === 'gzip' || enc === 'x-gzip') {
    return res.pipe(zlib.createGunzip())
  }
  if (enc === 'deflate') {
    return res.pipe(zlib.createInflate())
  }
  if (enc === 'br' && typeof zlib.createBrotliDecompress === 'function') {
    return res.pipe(zlib.createBrotliDecompress())
  }
  return res
}

function sendNativeCodexRequest({
  url,
  headers,
  bodyBuffer,
  agent,
  timeoutMs,
  isStream,
  onAfterWrite
}) {
  const parsedUrl = new URL(url)
  const isHttps = parsedUrl.protocol === 'https:'
  const transport = isHttps ? https : http
  const hostname =
    parsedUrl.hostname.startsWith('[') && parsedUrl.hostname.endsWith(']')
      ? parsedUrl.hostname.slice(1, -1)
      : parsedUrl.hostname
  const requestHeaders = {
    ...headers,
    'accept-encoding': 'identity',
    'content-length': String(bodyBuffer.length)
  }

  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        headers: requestHeaders,
        agent,
        timeout: timeoutMs
      },
      (res) => {
        const status = res.statusCode || 500
        const responseHeaders = res.headers || {}

        if (isStream && status !== 429 && status !== 401 && status !== 402) {
          resolve({
            status,
            headers: responseHeaders,
            data: wrapDecompressedCodexStream(res),
            req
          })
          return
        }

        const chunks = []
        res.on('data', (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        })
        res.on('end', () => {
          const decompressed = decompressCodexBuffer(
            Buffer.concat(chunks),
            responseHeaders['content-encoding']
          )
          const rawText = decompressed.toString('utf8')
          let parsedData = rawText
          if (rawText) {
            try {
              parsedData = JSON.parse(rawText)
            } catch {
              parsedData = rawText
            }
          } else {
            parsedData = null
          }
          resolve({
            status,
            headers: responseHeaders,
            data: parsedData,
            rawText,
            req
          })
        })
        res.on('error', reject)
      }
    )

    req.on('timeout', () => {
      const timeoutErr = new Error(`timeout of ${timeoutMs}ms exceeded`)
      timeoutErr.code = 'ETIMEDOUT'
      req.destroy(timeoutErr)
    })

    req.on('error', reject)

    let outbound = bodyBuffer
    bodyBuffer = null
    req.write(outbound)
    outbound = null
    if (typeof onAfterWrite === 'function') {
      onAfterWrite()
    }
    req.end()
  })
}

const CODEX_RESPONSES_ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses'
const CODEX_RESPONSES_COMPACT_ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses/compact'
const DEFAULT_CODEX_ORIGINATOR = 'codex_cli_rs'
const DEFAULT_CODEX_USER_AGENT = 'codex_cli_rs/0.144.5'
const PASSTHROUGH_CLIENT_HEADER_KEYS = [
  'user-agent',
  'originator',
  'version',
  'openai-beta',
  'session_id'
]

// 直连（无代理）ChatGPT Codex 后端时复用的持久 keep-alive Agent，避免每个请求重新握手 TLS
const codexKeepAliveAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 256,
  maxFreeSockets: 64
})

function createProxyAgent(proxy) {
  return ProxyHelper.createProxyAgent(proxy)
}

function checkOpenAIPermissions(apiKeyData) {
  return apiKeyService.hasPermission(apiKeyData?.permissions, 'openai')
}

function normalizeHeaders(headers = {}) {
  if (!headers || typeof headers !== 'object') {
    return {}
  }
  const normalized = {}
  for (const [key, value] of Object.entries(headers)) {
    if (!key) {
      continue
    }
    normalized[key.toLowerCase()] = Array.isArray(value) ? value[0] : value
  }
  return normalized
}

function toNumberSafe(value) {
  if (value === undefined || value === null || value === '') {
    return null
  }
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function extractCodexUsageHeaders(headers) {
  const normalized = normalizeHeaders(headers)
  if (!normalized || Object.keys(normalized).length === 0) {
    return null
  }

  const snapshot = {
    primaryUsedPercent: toNumberSafe(normalized['x-codex-primary-used-percent']),
    primaryResetAfterSeconds: toNumberSafe(normalized['x-codex-primary-reset-after-seconds']),
    primaryWindowMinutes: toNumberSafe(normalized['x-codex-primary-window-minutes']),
    secondaryUsedPercent: toNumberSafe(normalized['x-codex-secondary-used-percent']),
    secondaryResetAfterSeconds: toNumberSafe(normalized['x-codex-secondary-reset-after-seconds']),
    secondaryWindowMinutes: toNumberSafe(normalized['x-codex-secondary-window-minutes']),
    primaryOverSecondaryPercent: toNumberSafe(
      normalized['x-codex-primary-over-secondary-limit-percent']
    )
  }

  const hasData = Object.values(snapshot).some((value) => value !== null)
  return hasData ? snapshot : null
}

function isCompactResponsesRoute(req) {
  return (
    req.path === '/responses/compact' ||
    req.path === '/v1/responses/compact' ||
    Boolean(req.originalUrl && req.originalUrl.includes('/responses/compact'))
  )
}

function resolveUpstreamAgent(proxy) {
  const proxyAgent = createProxyAgent(proxy)
  if (proxyAgent) {
    return { agent: proxyAgent, usedProxy: true }
  }
  return { agent: codexKeepAliveAgent, usedProxy: false }
}

// 构造发往 ChatGPT Codex OAuth 后端的请求头：
// 原样透传客户端头（user-agent, originator, version, openai-beta, session_id），
// 仅在客户端完全未提供 originator 或 user-agent 时补充最小回退值以满足 Codex OAuth 校验。
function buildCodexUpstreamHeaders(
  normalizedIncoming,
  { accessToken, account, accountId, isStream }
) {
  const headers = {}

  for (const key of PASSTHROUGH_CLIENT_HEADER_KEYS) {
    const value = normalizedIncoming[key]
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      headers[key] = value
    }
  }

  if (!headers.originator) {
    headers.originator = DEFAULT_CODEX_ORIGINATOR
  }
  if (!headers['user-agent']) {
    headers['user-agent'] = DEFAULT_CODEX_USER_AGENT
  }

  headers.authorization = `Bearer ${accessToken}`
  headers['chatgpt-account-id'] = account.accountId || account.chatgptUserId || accountId
  headers.host = 'chatgpt.com'
  headers.accept = isStream ? 'text/event-stream' : 'application/json'
  headers['accept-encoding'] = 'identity'
  headers['content-type'] = 'application/json'

  return headers
}

// 构造发往 ChatGPT Codex OAuth 后端的请求体（不修改入参 req.body，不注入提示词，不改写模型）：
// 非 compact 路由唯一协议约束为 store: false；compact 路由禁止携带 store 字段。
function buildCodexOutboundPayload(body, compactRoute) {
  const source = body && typeof body === 'object' ? body : {}
  if (compactRoute) {
    if (Object.prototype.hasOwnProperty.call(source, 'store')) {
      const { store: _omittedStore, ...rest } = source
      return rest
    }
    return { ...source }
  }
  return { ...source, store: false }
}

async function applyRateLimitTracking(
  req,
  usageSummary,
  model,
  context = '',
  accountType = null,
  preCalculatedCost = null
) {
  if (!req.rateLimitInfo) {
    return
  }

  const label = context ? ` (${context})` : ''

  try {
    const { totalTokens, totalCost } = await updateRateLimitCounters(
      req.rateLimitInfo,
      usageSummary,
      model,
      req.apiKey?.id,
      accountType,
      preCalculatedCost
    )

    if (totalTokens > 0) {
      logger.api(`📊 Updated rate limit token count${label}: +${totalTokens} tokens`)
    }
    if (typeof totalCost === 'number' && totalCost > 0) {
      logger.api(`💰 Updated rate limit cost count${label}: +$${totalCost.toFixed(6)}`)
    }
  } catch (error) {
    logger.error(`❌ Failed to update rate limit counters${label}:`, error)
  }
}

// 使用统一调度器选择 OpenAI / OpenAI-Responses 账户
async function selectOpenAIAccount(apiKeyData, sessionHash = null, requestedModel = null) {
  try {
    const result = await unifiedOpenAIScheduler.selectAccountForApiKey(
      apiKeyData,
      sessionHash,
      requestedModel
    )

    if (!result || !result.accountId) {
      const noAccountError = new Error('No available OpenAI account found')
      noAccountError.statusCode = 402
      throw noAccountError
    }

    let account = null
    let accessToken = null
    let proxy = null

    if (result.accountType === 'openai-responses') {
      account = await openaiResponsesAccountService.getAccount(result.accountId)
      if (!account || !account.apiKey) {
        const configError = new Error(
          `OpenAI-Responses account ${result.accountId} has no valid apiKey`
        )
        configError.statusCode = 403
        throw configError
      }

      if (account.proxy) {
        try {
          proxy = typeof account.proxy === 'string' ? JSON.parse(account.proxy) : account.proxy
        } catch (e) {
          logger.warn('Failed to parse proxy configuration:', e)
        }
      }

      logger.debug(`Selected OpenAI-Responses account: ${account.name} (${result.accountId})`)
    } else {
      account = await openaiAccountService.getAccount(result.accountId)
      if (!account || !account.accessToken) {
        const configError = new Error(`OpenAI account ${result.accountId} has no valid accessToken`)
        configError.statusCode = 403
        throw configError
      }

      if (openaiAccountService.isTokenExpired(account)) {
        if (account.refreshToken) {
          logger.info(`🔄 Token expired, auto-refreshing for account ${account.name} (fallback)`)
          try {
            await openaiAccountService.refreshAccountToken(result.accountId)
            account = await openaiAccountService.getAccount(result.accountId)
            logger.info('✅ Token refreshed successfully in route handler')
          } catch (refreshError) {
            logger.error(`Failed to refresh token for ${account.name}:`, refreshError)
            const authError = new Error(`Token expired and refresh failed: ${refreshError.message}`)
            authError.statusCode = 403
            throw authError
          }
        } else {
          const authError = new Error(
            `Token expired and no refresh token available for account ${account.name}`
          )
          authError.statusCode = 403
          throw authError
        }
      }

      accessToken = openaiAccountService.decrypt(account.accessToken)
      if (!accessToken) {
        const decryptError = new Error('Failed to decrypt OpenAI accessToken')
        decryptError.statusCode = 403
        throw decryptError
      }

      if (account.proxy) {
        try {
          proxy = typeof account.proxy === 'string' ? JSON.parse(account.proxy) : account.proxy
        } catch (e) {
          logger.warn('Failed to parse proxy configuration:', e)
        }
      }

      logger.debug(`Selected OpenAI account: ${account.name} (${result.accountId})`)
    }

    return {
      accessToken,
      accountId: result.accountId,
      accountName: account.name,
      accountType: result.accountType,
      proxy,
      account
    }
  } catch (error) {
    logger.error('Failed to select OpenAI account:', error)
    throw error
  }
}

// 原生 OpenAI Responses & Compact 纯透传处理函数
const handleResponses = async (req, res) => {
  let upstream = null
  let accountId = null
  let accountType = 'openai'
  let sessionHash = null
  let account = null
  let proxy = null
  let accessToken = null

  try {
    const apiKeyData = req.apiKey || {}

    if (!checkOpenAIPermissions(apiKeyData)) {
      logger.security(
        `🚫 API Key ${apiKeyData.id || 'unknown'} 缺少 OpenAI 权限，拒绝访问 ${req.originalUrl}`
      )
      return res.status(403).json({
        error: {
          message: 'This API key does not have permission to access OpenAI',
          type: 'permission_denied',
          code: 'permission_denied'
        }
      })
    }

    const compactRoute = isCompactResponsesRoute(req)
    const normalizedIncoming = normalizeHeaders(req.headers)
    const env = req._envelope && req._bodyParsed !== true ? req._envelope : null

    const sessionId =
      normalizedIncoming.session_id ||
      normalizedIncoming['x-session-id'] ||
      (env
        ? env.sessionId || env.conversationId || env.promptCacheKey
        : req.body?.session_id || req.body?.conversation_id || req.body?.prompt_cache_key) ||
      null

    sessionHash = sessionId
      ? crypto.createHash('sha256').update(String(sessionId)).digest('hex')
      : null

    const requestedModel = env ? env.model || null : req.body?.model || null
    req._serviceTier = env ? env.serviceTier || null : req.body?.service_tier || null
    const isStream = env
      ? compactRoute
        ? env.stream === true
        : env.stream !== false
      : compactRoute
        ? req.body?.stream === true
        : req.body?.stream !== false

    ;({ accessToken, accountId, accountType, proxy, account } = await selectOpenAIAccount(
      apiKeyData,
      sessionHash,
      requestedModel
    ))

    if (accountType === 'openai-responses') {
      logger.debug(`🔀 Using OpenAI-Responses relay service for account: ${account.name}`)
      return await openaiResponsesRelayService.handleRequest(req, res, account, apiKeyData)
    }

    const headers = buildCodexUpstreamHeaders(normalizedIncoming, {
      accessToken,
      account,
      accountId,
      isStream
    })

    const reasoningStub =
      env && Buffer.isBuffer(req.rawBody)
        ? extractReasoningStubFromEnvelope(env, req.rawBody)
        : undefined

    let outboundBuffer
    if (env && Buffer.isBuffer(req.rawBody)) {
      outboundBuffer = ensureCodexStoreFalseBuffer(req.rawBody, env, compactRoute, () => req.body)
    } else {
      const canReuseRawBody =
        Buffer.isBuffer(req.rawBody) &&
        req.body &&
        typeof req.body === 'object' &&
        !Array.isArray(req.body) &&
        (compactRoute
          ? !Object.prototype.hasOwnProperty.call(req.body, 'store')
          : req.body.store === false)

      outboundBuffer = canReuseRawBody
        ? req.rawBody
        : Buffer.from(JSON.stringify(buildCodexOutboundPayload(req.body, compactRoute)), 'utf8')
    }

    const { agent: upstreamAgent, usedProxy } = resolveUpstreamAgent(proxy)
    if (usedProxy) {
      logger.debug(`🌐 Using proxy for OpenAI request: ${ProxyHelper.getProxyDescription(proxy)}`)
    } else {
      logger.debug('🌐 No proxy configured for OpenAI request, using keep-alive agent')
    }

    const codexEndpoint = compactRoute ? CODEX_RESPONSES_COMPACT_ENDPOINT : CODEX_RESPONSES_ENDPOINT

    upstream = await sendNativeCodexRequest({
      url: codexEndpoint,
      headers,
      bodyBuffer: outboundBuffer,
      agent: upstreamAgent,
      timeoutMs: config.requestTimeout || 600000,
      isStream,
      onAfterWrite: () => {
        req.rawBody = null
      }
    })

    const codexUsageSnapshot = extractCodexUsageHeaders(upstream.headers)
    if (codexUsageSnapshot) {
      try {
        await openaiAccountService.updateCodexUsageSnapshot(accountId, codexUsageSnapshot)
      } catch (codexError) {
        logger.error('⚠️ 更新 Codex 使用统计失败:', codexError)
      }
    }

    if (upstream.status === 429) {
      logger.warn(`🚫 Rate limit detected for OpenAI account ${accountId} (Codex API)`)

      let resetsInSeconds = null
      let errorData = null

      try {
        if (isStream && upstream.data && typeof upstream.data.on === 'function') {
          const chunks = []
          await new Promise((resolve, reject) => {
            upstream.data.on('data', (chunk) => chunks.push(chunk))
            upstream.data.on('end', resolve)
            upstream.data.on('error', reject)
            setTimeout(resolve, 5000)
          })

          const fullResponse = Buffer.concat(chunks).toString()
          try {
            errorData = JSON.parse(fullResponse)
          } catch (parseError) {
            logger.error('Failed to parse 429 error response:', parseError)
            logger.debug('Raw response:', fullResponse)
          }
        } else {
          errorData = upstream.data
        }

        if (errorData && errorData.error && errorData.error.resets_in_seconds) {
          resetsInSeconds = errorData.error.resets_in_seconds
          logger.info(
            `🕐 Codex rate limit will reset in ${resetsInSeconds} seconds (${Math.ceil(resetsInSeconds / 60)} minutes / ${Math.ceil(resetsInSeconds / 3600)} hours)`
          )
        } else {
          logger.warn(
            '⚠️ Could not extract resets_in_seconds from 429 response, using default 60 minutes'
          )
        }
      } catch (parseErr) {
        logger.error('⚠️ Failed to parse rate limit error:', parseErr)
      }

      await unifiedOpenAIScheduler.markAccountRateLimited(
        accountId,
        'openai',
        sessionHash,
        resetsInSeconds
      )

      const errorResponse = errorData || {
        error: {
          type: 'usage_limit_reached',
          message: 'The usage limit has been reached',
          resets_in_seconds: resetsInSeconds
        }
      }

      if (isStream) {
        res.status(429)
        res.setHeader('Content-Type', 'text/event-stream')
        res.setHeader('Cache-Control', 'no-cache')
        res.setHeader('Connection', 'keep-alive')
        res.write(`data: ${JSON.stringify(errorResponse)}\n\n`)
        res.end()
      } else {
        res.status(429).json(errorResponse)
      }

      return
    } else if (upstream.status === 401 || upstream.status === 402) {
      const unauthorizedStatus = upstream.status
      const statusDescription = unauthorizedStatus === 401 ? 'Unauthorized' : 'Payment required'
      logger.warn(
        `🔐 ${statusDescription} error detected for OpenAI account ${accountId} (Codex API)`
      )

      let errorData = null

      try {
        if (isStream && upstream.data && typeof upstream.data.on === 'function') {
          const chunks = []
          await new Promise((resolve, reject) => {
            upstream.data.on('data', (chunk) => chunks.push(chunk))
            upstream.data.on('end', resolve)
            upstream.data.on('error', reject)
            setTimeout(resolve, 5000)
          })

          const fullResponse = Buffer.concat(chunks).toString()
          try {
            errorData = JSON.parse(fullResponse)
          } catch (parseError) {
            logger.error(`Failed to parse ${unauthorizedStatus} error response:`, parseError)
            logger.debug(`Raw ${unauthorizedStatus} response:`, fullResponse)
            errorData = { error: { message: fullResponse || 'Unauthorized' } }
          }
        } else {
          errorData = upstream.data
        }
      } catch (parseError) {
        logger.error(`⚠️ Failed to handle ${unauthorizedStatus} error response:`, parseError)
      }

      const statusLabel = unauthorizedStatus === 401 ? '401错误' : '402错误'
      const extraHint = unauthorizedStatus === 402 ? '，可能欠费' : ''
      let reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）`
      if (errorData) {
        const messageCandidate =
          errorData.error &&
          typeof errorData.error.message === 'string' &&
          errorData.error.message.trim()
            ? errorData.error.message.trim()
            : typeof errorData.message === 'string' && errorData.message.trim()
              ? errorData.message.trim()
              : null
        if (messageCandidate) {
          reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）：${messageCandidate}`
        }
      }

      try {
        await unifiedOpenAIScheduler.markAccountUnauthorized(
          accountId,
          'openai',
          sessionHash,
          reason
        )
      } catch (markError) {
        logger.error(
          `❌ Failed to mark OpenAI account unauthorized after ${unauthorizedStatus}:`,
          markError
        )
      }

      let errorResponse = errorData
      if (!errorResponse || typeof errorResponse !== 'object' || Buffer.isBuffer(errorResponse)) {
        const fallbackMessage =
          typeof errorData === 'string' && errorData.trim() ? errorData.trim() : 'Unauthorized'
        errorResponse = {
          error: {
            message: fallbackMessage,
            type: 'unauthorized',
            code: 'unauthorized'
          }
        }
      }

      res.status(unauthorizedStatus).json(errorResponse)
      return
    } else if (upstream.status === 200 || upstream.status === 201) {
      const isRateLimited = await unifiedOpenAIScheduler.isAccountRateLimited(accountId)
      if (isRateLimited) {
        logger.info(
          `✅ Removing rate limit for OpenAI account ${accountId} after successful request`
        )
        await unifiedOpenAIScheduler.removeAccountRateLimit(accountId, 'openai')
      }
    }

    res.status(upstream.status)

    if (isStream) {
      res.setHeader('Content-Type', 'text/event-stream')
      res.setHeader('Cache-Control', 'no-cache')
      res.setHeader('Connection', 'keep-alive')
      res.setHeader('X-Accel-Buffering', 'no')
    } else {
      res.setHeader('Content-Type', 'application/json')
    }

    const passThroughHeaderKeys = ['openai-version', 'x-request-id', 'openai-processing-ms']
    for (const key of passThroughHeaderKeys) {
      const val = upstream.headers?.[key]
      if (val !== undefined) {
        res.setHeader(key, val)
      }
    }

    if (isStream && typeof res.flushHeaders === 'function') {
      res.flushHeaders()
    }

    let usageData = null
    let actualModel = null
    let usageReported = false
    let rateLimitDetected = false
    let rateLimitResetsInSeconds = null

    if (!isStream) {
      try {
        logger.debug(`📄 Processing OpenAI non-stream response for model: ${requestedModel}`)

        const responseData = upstream.data
        actualModel = responseData?.model || requestedModel || 'gpt-4'
        usageData = responseData?.usage

        logger.debug(`📊 Non-stream response - Model: ${actualModel}, Usage:`, usageData)

        res.json(responseData)

        if (usageData) {
          const totalInputTokens = usageData.input_tokens || usageData.prompt_tokens || 0
          const outputTokens = usageData.output_tokens || usageData.completion_tokens || 0
          const cacheReadTokens = extractOpenAICacheReadTokens(usageData)
          const actualInputTokens = Math.max(0, totalInputTokens - cacheReadTokens)
          const nonStreamDetailMeta = buildConditionalOpenAIDetailMeta(req, {
            ...(req._envelope && req._bodyParsed !== true
              ? { reasoningStub }
              : { requestBody: req.body }),
            stream: false,
            statusCode: upstream.status
          })

          apiKeyService
            .recordUsage(
              apiKeyData.id,
              actualInputTokens,
              outputTokens,
              0,
              cacheReadTokens,
              actualModel,
              accountId,
              'openai',
              req._serviceTier,
              nonStreamDetailMeta
            )
            .then((nonStreamCosts) => {
              logger.info(
                `📊 Recorded OpenAI non-stream usage - Input: ${totalInputTokens}(actual:${actualInputTokens}+cached:${cacheReadTokens}), Output: ${outputTokens}, Total: ${usageData.total_tokens || totalInputTokens + outputTokens}, Model: ${actualModel}`
              )

              return applyRateLimitTracking(
                req,
                {
                  inputTokens: actualInputTokens,
                  outputTokens,
                  cacheCreateTokens: 0,
                  cacheReadTokens
                },
                actualModel,
                'openai-non-stream',
                'openai',
                nonStreamCosts
              )
            })
            .catch((recordErr) => {
              logger.error('Failed to record OpenAI non-stream usage:', recordErr)
            })
        }

        return
      } catch (nonStreamError) {
        logger.error('Failed to process non-stream response:', nonStreamError)
        if (!res.headersSent) {
          res.status(500).json({ error: { message: 'Failed to process response' } })
        }
        return
      }
    }

    const sseParser = createOpenAIResponsesSSEParser()

    const processSSEEvent = (eventData) => {
      if (eventData.type === 'response.completed' && eventData.response) {
        if (eventData.response.model) {
          actualModel = eventData.response.model
          logger.debug(`📊 Captured actual model: ${actualModel}`)
        }

        if (eventData.response.usage) {
          usageData = eventData.response.usage
          logger.debug('📊 Captured OpenAI usage data:', usageData)
        }
      }

      if (eventData.error && eventData.error.type === 'usage_limit_reached') {
        rateLimitDetected = true
        if (eventData.error.resets_in_seconds) {
          rateLimitResetsInSeconds = eventData.error.resets_in_seconds
          logger.warn(
            `🚫 Rate limit detected in stream, resets in ${rateLimitResetsInSeconds} seconds`
          )
        }
      }
    }

    const captureFast =
      typeof requestDetailService?.isCaptureEnabledFast === 'function'
        ? requestDetailService.isCaptureEnabledFast()
        : null
    const previewFast =
      typeof requestDetailService?.isBodyPreviewEnabledFast === 'function'
        ? requestDetailService.isBodyPreviewEnabledFast()
        : null
    const hasUnparsedStreamEnvelope = Boolean(req._envelope && req._bodyParsed !== true)
    const streamDetailBody =
      captureFast === false
        ? undefined
        : hasUnparsedStreamEnvelope
          ? previewFast === true
            ? req.body
            : reasoningStub
          : previewFast === false
            ? extractMinimalReasoningBodyStub(req.body)
            : req.body

    const dataSource = upstream.data
    let upstreamPaused = false
    const handleDrain = () => {
      upstreamPaused = false
      if (dataSource && !dataSource.destroyed && typeof dataSource.resume === 'function') {
        dataSource.resume()
      }
    }
    const cleanupBackpressure = () => {
      upstreamPaused = false
      if (res && typeof res.removeListener === 'function') {
        res.removeListener('drain', handleDrain)
      }
    }

    const cleanup = () => {
      cleanupBackpressure()
      try {
        dataSource?.unpipe?.(res)
        dataSource?.destroy?.()
        if (upstream?.req && !upstream.req.destroyed) {
          upstream.req.destroy()
        }
      } catch (_) {
        // 忽略流销毁异常
      }
    }

    dataSource.on('data', (chunk) => {
      try {
        if (!res.destroyed) {
          const canContinue = res.write(chunk)
          if (
            canContinue === false &&
            !upstreamPaused &&
            dataSource &&
            !dataSource.destroyed &&
            typeof dataSource.pause === 'function'
          ) {
            upstreamPaused = true
            dataSource.pause()
            if (typeof res.once === 'function') {
              res.once('drain', handleDrain)
            }
          }
        }

        const events = sseParser.feed(chunk)
        for (const event of events) {
          if (event.type === 'data' && event.data) {
            processSSEEvent(event.data)
          }
        }
      } catch (chunkError) {
        logger.error('Error processing OpenAI stream chunk:', chunkError)
      }
    })

    dataSource.on('end', () => {
      cleanupBackpressure()
      if (typeof req.removeListener === 'function') {
        req.removeListener('close', cleanup)
        req.removeListener('aborted', cleanup)
      }

      const remaining = sseParser.getRemaining()
      if (remaining.trim()) {
        const events = sseParser.feed('\n\n')
        for (const event of events) {
          if (event.type === 'data' && event.data) {
            processSSEEvent(event.data)
          }
        }
      }

      // Finish client response stream IMMEDIATELY before post-stream Redis usage/rate-limit accounting
      const finalStatusCode = res.statusCode
      if (!res.destroyed && !res.writableEnded) {
        res.end()
      }

      if (!usageReported && usageData) {
        usageReported = true
        const totalInputTokens = usageData.input_tokens || 0
        const outputTokens = usageData.output_tokens || 0
        const cacheReadTokens = extractOpenAICacheReadTokens(usageData)
        const actualInputTokens = Math.max(0, totalInputTokens - cacheReadTokens)
        const modelToRecord = actualModel || requestedModel || 'gpt-4'
        const detailMeta = buildConditionalOpenAIDetailMeta(req, {
          requestBody: streamDetailBody,
          reasoningStub,
          stream: true,
          statusCode: finalStatusCode
        })

        apiKeyService
          .recordUsage(
            apiKeyData.id,
            actualInputTokens,
            outputTokens,
            0,
            cacheReadTokens,
            modelToRecord,
            accountId,
            'openai',
            req._serviceTier,
            detailMeta
          )
          .then((streamCosts) => {
            logger.info(
              `📊 Recorded OpenAI usage - Input: ${totalInputTokens}(actual:${actualInputTokens}+cached:${cacheReadTokens}), Output: ${outputTokens}, Total: ${usageData.total_tokens || totalInputTokens + outputTokens}, Model: ${modelToRecord} (actual: ${actualModel}, requested: ${requestedModel})`
            )

            return applyRateLimitTracking(
              req,
              {
                inputTokens: actualInputTokens,
                outputTokens,
                cacheCreateTokens: 0,
                cacheReadTokens
              },
              modelToRecord,
              'openai-stream',
              'openai',
              streamCosts
            )
          })
          .catch((recordError) => {
            logger.error('Failed to record OpenAI usage:', recordError)
          })
      }

      if (rateLimitDetected) {
        logger.warn(`🚫 Processing rate limit for OpenAI account ${accountId} from stream`)
        unifiedOpenAIScheduler
          .markAccountRateLimited(accountId, 'openai', sessionHash, rateLimitResetsInSeconds)
          .catch((rlErr) => {
            logger.error('Failed to mark OpenAI account rate limited after stream:', rlErr)
          })
      } else if (upstream.status === 200) {
        unifiedOpenAIScheduler
          .isAccountRateLimited(accountId)
          .then((isRateLimited) => {
            if (isRateLimited) {
              logger.info(
                `✅ Removing rate limit for OpenAI account ${accountId} after successful stream`
              )
              return unifiedOpenAIScheduler.removeAccountRateLimit(accountId, 'openai')
            }
            return undefined
          })
          .catch((rlErr) => {
            logger.error('Failed to clear OpenAI account rate limit after stream:', rlErr)
          })
      }
    })

    dataSource.on('error', (err) => {
      cleanupBackpressure()
      if (typeof req.removeListener === 'function') {
        req.removeListener('close', cleanup)
        req.removeListener('aborted', cleanup)
      }
      logger.error('Upstream stream error:', err)
      if (!res.headersSent) {
        res.status(502).json({ error: { message: 'Upstream stream error' } })
      } else {
        res.end()
      }
    })

    req.on('close', cleanup)
    req.on('aborted', cleanup)
  } catch (error) {
    logger.error('Proxy to ChatGPT codex/responses failed:', error)
    const status = error.statusCode || error.response?.status || 500

    if ((status === 401 || status === 402) && accountId) {
      const statusLabel = status === 401 ? '401错误' : '402错误'
      const extraHint = status === 402 ? '，可能欠费' : ''
      let reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）`
      const errorData = error.response?.data
      if (errorData) {
        if (typeof errorData === 'string' && errorData.trim()) {
          reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）：${errorData.trim()}`
        } else if (
          errorData.error &&
          typeof errorData.error.message === 'string' &&
          errorData.error.message.trim()
        ) {
          reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）：${errorData.error.message.trim()}`
        } else if (typeof errorData.message === 'string' && errorData.message.trim()) {
          reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）：${errorData.message.trim()}`
        }
      } else if (error.message) {
        reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）：${error.message}`
      }

      try {
        await unifiedOpenAIScheduler.markAccountUnauthorized(
          accountId,
          accountType || 'openai',
          sessionHash,
          reason
        )
      } catch (markError) {
        logger.error('❌ Failed to mark OpenAI account unauthorized in catch handler:', markError)
      }
    }

    let responsePayload = error.response?.data
    if (!responsePayload) {
      responsePayload = { error: { message: getSafeMessage(error) } }
    } else if (typeof responsePayload === 'string') {
      responsePayload = { error: { message: getSafeMessage(responsePayload) } }
    } else if (typeof responsePayload === 'object' && !responsePayload.error) {
      responsePayload = {
        error: { message: getSafeMessage(responsePayload.message || error) }
      }
    } else if (responsePayload.error?.message) {
      responsePayload.error.message = getSafeMessage(responsePayload.error.message)
    }

    if (!res.headersSent) {
      res.status(status).json(responsePayload)
    }
  }
}

router.post('/responses', authenticateApiKey, handleResponses)
router.post('/v1/responses', authenticateApiKey, handleResponses)
router.post('/responses/compact', authenticateApiKey, handleResponses)
router.post('/v1/responses/compact', authenticateApiKey, handleResponses)

// 多人共享安全拦截：显式禁止 WebRTC 直连媒体握手，防止泄露客户端真实本地 IP
router.post('/realtime/calls', authenticateApiKey, openaiMediaRelayService.handleBlockedWebRtc)
router.post('/v1/realtime/calls', authenticateApiKey, openaiMediaRelayService.handleBlockedWebRtc)
router.post('/realtime/sessions', authenticateApiKey, openaiMediaRelayService.handleBlockedWebRtc)
router.post(
  '/v1/realtime/sessions',
  authenticateApiKey,
  openaiMediaRelayService.handleBlockedWebRtc
)
router.post(
  '/realtime/client_secrets',
  authenticateApiKey,
  openaiMediaRelayService.handleBlockedWebRtc
)
router.post(
  '/v1/realtime/client_secrets',
  authenticateApiKey,
  openaiMediaRelayService.handleBlockedWebRtc
)

// 服务端全代理零缓冲语音直通（支持 Codex OAuth transcribe 与 OpenAI Audio API）
router.post('/transcribe', authenticateApiKey, openaiMediaRelayService.handleAudioTranscription)
router.post(
  '/audio/transcriptions',
  authenticateApiKey,
  openaiMediaRelayService.handleAudioTranscription
)
router.post(
  '/v1/audio/transcriptions',
  authenticateApiKey,
  openaiMediaRelayService.handleAudioTranscription
)
router.post(
  '/audio/translations',
  authenticateApiKey,
  openaiMediaRelayService.handleAudioTranscription
)
router.post(
  '/v1/audio/translations',
  authenticateApiKey,
  openaiMediaRelayService.handleAudioTranscription
)
router.post('/audio/speech', authenticateApiKey, openaiMediaRelayService.handleAudioSpeech)
router.post('/v1/audio/speech', authenticateApiKey, openaiMediaRelayService.handleAudioSpeech)

// 服务端全代理生图与改图直通（支持 Codex OAuth 与 OpenAI Images API）
router.post(
  '/images/generations',
  authenticateApiKey,
  openaiMediaRelayService.handleImageGeneration
)
router.post(
  '/v1/images/generations',
  authenticateApiKey,
  openaiMediaRelayService.handleImageGeneration
)
router.post('/images/edits', authenticateApiKey, openaiMediaRelayService.handleImageGeneration)
router.post('/v1/images/edits', authenticateApiKey, openaiMediaRelayService.handleImageGeneration)

const handleOpenAIModels = (req, res) => {
  try {
    const apiKeyData = req.apiKey || {}
    if (!checkOpenAIPermissions(apiKeyData)) {
      return res.status(403).json({
        error: {
          message: 'This API key does not have permission to access OpenAI',
          type: 'permission_denied',
          code: 'permission_denied'
        }
      })
    }

    const modelService = require('../services/modelService')
    const allModels = modelService.getAllModels()
    const openaiModels = allModels.filter(
      (m) =>
        m.owned_by === 'openai' &&
        !openaiMediaRelayService.isModelRestrictedForApiKey(apiKeyData, m.id)
    )

    return res.json({
      object: 'list',
      data: openaiModels
    })
  } catch (error) {
    logger.error('Failed to list OpenAI models:', error)
    return res.status(500).json({
      error: {
        message: 'Failed to retrieve OpenAI models list',
        type: 'api_error'
      }
    })
  }
}

router.get('/models', authenticateApiKey, handleOpenAIModels)
router.get('/v1/models', authenticateApiKey, handleOpenAIModels)

router.get('/usage', authenticateApiKey, async (req, res) => {
  try {
    const keyData = req.apiKey
    const usage = await redis.getUsageStats(keyData.id)

    res.json({
      object: 'usage',
      total_tokens: usage?.total?.tokens || 0,
      total_requests: usage?.total?.requests || 0,
      daily_tokens: usage?.daily?.tokens || 0,
      daily_requests: usage?.daily?.requests || 0,
      monthly_tokens: usage?.monthly?.tokens || 0,
      monthly_requests: usage?.monthly?.requests || 0
    })
  } catch (error) {
    logger.error('Failed to get usage stats:', error)
    res.status(500).json({
      error: {
        message: 'Failed to retrieve usage statistics',
        type: 'api_error'
      }
    })
  }
})

router.get('/key-info', authenticateApiKey, async (req, res) => {
  try {
    const keyData = req.apiKey
    const usage = await redis.getUsageStats(keyData.id)
    const tokensUsed = usage?.total?.tokens || 0
    res.json({
      id: keyData.id,
      name: keyData.name,
      description: keyData.description,
      permissions: keyData.permissions,
      token_limit: keyData.tokenLimit,
      tokens_used: tokensUsed,
      tokens_remaining:
        keyData.tokenLimit > 0 ? Math.max(0, keyData.tokenLimit - tokensUsed) : null,
      rate_limit: {
        window: keyData.rateLimitWindow,
        requests: keyData.rateLimitRequests
      },
      usage: {
        total: usage?.total || {},
        daily: usage?.daily || {},
        monthly: usage?.monthly || {}
      }
    })
  } catch (error) {
    logger.error('Failed to get key info:', error)
    res.status(500).json({
      error: {
        message: 'Failed to retrieve API key information',
        type: 'api_error'
      }
    })
  }
})

module.exports = router
module.exports.handleResponses = handleResponses
