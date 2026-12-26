const http = require('http')
const https = require('https')
const zlib = require('zlib')
const { StringDecoder } = require('string_decoder')
const { v4: uuidv4 } = require('uuid')
const claudeConsoleAccountService = require('../account/claudeConsoleAccountService')
const redis = require('../../models/redis')
const logger = require('../../utils/logger')
const config = require('../../../config/config')
const {
  sanitizeUpstreamError,
  sanitizeErrorMessage,
  isAccountDisabledError
} = require('../../utils/errorSanitizer')
const upstreamErrorHelper = require('../../utils/upstreamErrorHelper')
const userMessageQueueService = require('../userMessageQueueService')
const { isStreamWritable } = require('../../utils/streamHelper')
const { filterForClaude } = require('../../utils/headerFilter')
const {
  DEFAULT_CLAUDE_CODE_USER_AGENT,
  DEFAULT_ANTHROPIC_VERSION,
  mergeBetaHeaders
} = require('../claudeCodeHeadersService')

// Persistent keep-alive agents for direct (non-proxy) native HTTP/HTTPS calls to eliminate per-request TLS handshakes
const directConsoleHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 256,
  maxFreeSockets: 64
})

const directConsoleHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 256,
  maxFreeSockets: 64
})

const MANAGED_CONSOLE_HEADER_KEYS = new Set([
  'host',
  'connection',
  'content-length',
  'accept-encoding',
  'user-agent',
  'content-type',
  'anthropic-version',
  'anthropic-beta',
  'authorization',
  'x-api-key'
])

function decompressConsoleBuffer(buf, contentEncoding) {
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
    logger.warn(`⚠️ Failed to decompress Console ${enc} payload: ${err.message}`)
  }
  return buf
}

class ClaudeConsoleRelayService {
  constructor() {
    this.defaultUserAgent = DEFAULT_CLAUDE_CODE_USER_AGENT
    this.directHttpsAgent = directConsoleHttpsAgent
    this.directHttpAgent = directConsoleHttpAgent
  }

  _isDebugEnabled() {
    return typeof logger.isLevelEnabled === 'function' ? logger.isLevelEnabled('debug') : false
  }

  _getHeaderValueCaseInsensitive(headers, key) {
    if (!headers || typeof headers !== 'object') {
      return undefined
    }
    const lowerKey = key.toLowerCase()
    const keys = Object.keys(headers)
    for (let i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === lowerKey) {
        return headers[keys[i]]
      }
    }
    return undefined
  }

  /**
   * Pure pass-through payload preparation:
   * Zero prompt/tool/parameter tampering. Only performs shallow Copy-on-Write if the Console
   * account explicitly maps the requested model ID to a different target model ID.
   */
  _prepareConsoleRequestBody(requestBody, mappedModel) {
    if (!requestBody || typeof requestBody !== 'object') {
      return requestBody
    }
    if (mappedModel && mappedModel !== requestBody.model) {
      return {
        ...requestBody,
        model: mappedModel
      }
    }
    return requestBody
  }

  /**
   * Build clean upstream headers swapping Console x-api-key / Authorization while preserving
   * client anthropic-version, anthropic-beta, and User-Agent untouched.
   */
  _buildConsoleUpstreamHeaders(account, clientHeaders, filteredHeaders, betaOption) {
    const clientBeta = this._getHeaderValueCaseInsensitive(clientHeaders, 'anthropic-beta')
    const clientVersion = this._getHeaderValueCaseInsensitive(clientHeaders, 'anthropic-version')
    const clientUserAgent = this._getHeaderValueCaseInsensitive(clientHeaders, 'user-agent')
    const clientContentType = this._getHeaderValueCaseInsensitive(clientHeaders, 'content-type')

    const cleanFiltered = {}
    if (filteredHeaders && typeof filteredHeaders === 'object') {
      const keys = Object.keys(filteredHeaders)
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]
        if (!MANAGED_CONSOLE_HEADER_KEYS.has(key.toLowerCase())) {
          cleanFiltered[key] = filteredHeaders[key]
        }
      }
    }

    const userAgent = account.userAgent || clientUserAgent || this.defaultUserAgent

    const headers = {
      'Content-Type': clientContentType || 'application/json',
      'Accept-Encoding': 'identity',
      'anthropic-version': clientVersion || config?.claude?.apiVersion || DEFAULT_ANTHROPIC_VERSION,
      'User-Agent': userAgent,
      ...cleanFiltered
    }

    if (account.apiKey && account.apiKey.startsWith('sk-ant-')) {
      headers['x-api-key'] = account.apiKey
    } else {
      headers['Authorization'] = `Bearer ${account.apiKey}`
    }

    if (betaOption) {
      const mergedBeta = mergeBetaHeaders(betaOption, clientBeta)
      if (mergedBeta) {
        headers['anthropic-beta'] = mergedBeta
      }
    } else if (clientBeta) {
      headers['anthropic-beta'] = clientBeta
    }

    return headers
  }

  _sendNativeConsoleRequest({
    url,
    headers,
    bodyBuffer,
    proxyAgent,
    timeoutMs,
    onRequest,
    onAfterWrite
  }) {
    const parsedUrl = new URL(url)
    const isHttps = parsedUrl.protocol === 'https:'
    const transport = isHttps ? https : http
    const hostname =
      parsedUrl.hostname.startsWith('[') && parsedUrl.hostname.endsWith(']')
        ? parsedUrl.hostname.slice(1, -1)
        : parsedUrl.hostname
    const agent = proxyAgent || (isHttps ? this.directHttpsAgent : this.directHttpAgent)
    const requestHeaders = {
      ...headers,
      'Content-Length': String(bodyBuffer.length),
      'Accept-Encoding': 'identity'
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
          resolve({ req, res })
        }
      )

      if (typeof onRequest === 'function') {
        onRequest(req)
      }

      req.on('timeout', () => {
        const timeoutErr = new Error(`timeout of ${timeoutMs}ms exceeded`)
        timeoutErr.code = 'ETIMEDOUT'
        req.destroy(timeoutErr)
      })

      req.on('error', (err) => {
        reject(err)
      })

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

  // 🚀 转发非流式请求到 Claude Console API（纯透传）
  async relayRequest(
    requestBody,
    apiKeyData,
    clientRequest,
    clientResponse,
    clientHeaders,
    accountId,
    options = {}
  ) {
    let upstreamReq = null
    let clientDisconnected = false
    let account = null
    const requestId = uuidv4()
    let concurrencyAcquired = false
    let queueLockAcquired = false
    let queueRequestId = null

    try {
      const clientReq = clientRequest || options.clientRequest || null
      const envelope = options.envelope || clientReq?._envelope || null
      const hasUnparsedEnvelope = Boolean(
        envelope && (!clientReq || clientReq._bodyParsed !== true)
      )
      const getBody = () => {
        if (requestBody && typeof requestBody === 'object') {
          return requestBody
        }
        return clientReq ? clientReq.body : requestBody
      }
      const requestedModel = hasUnparsedEnvelope
        ? envelope.hasModelKey
          ? envelope.model
          : undefined
        : getBody()?.model

      const isQueueEnabled =
        typeof userMessageQueueService.isEnabled === 'function'
          ? await userMessageQueueService.isEnabled()
          : true

      if (isQueueEnabled && userMessageQueueService.isUserMessageRequest(getBody())) {
        if (!accountId || accountId === '') {
          logger.error('❌ accountId missing for queue lock in console relayRequest')
          throw new Error('accountId missing for queue lock')
        }
        const queueResult = await userMessageQueueService.acquireQueueLock(accountId)
        if (!queueResult.acquired && !queueResult.skipped) {
          const isBackendError = queueResult.error === 'queue_backend_error'
          const errorCode = isBackendError ? 'QUEUE_BACKEND_ERROR' : 'QUEUE_TIMEOUT'
          const errorType = isBackendError ? 'queue_backend_error' : 'queue_timeout'
          const errorMessage = isBackendError
            ? 'Queue service temporarily unavailable, please retry later'
            : 'User message queue wait timeout, please retry later'
          const statusCode = isBackendError ? 500 : 503

          logger.performance('user_message_queue_error', {
            errorType,
            errorCode,
            accountId,
            statusCode,
            apiKeyName: apiKeyData.name,
            backendError: isBackendError ? queueResult.errorMessage : undefined
          })

          logger.warn(
            `📬 User message queue ${errorType} for console account ${accountId}, key: ${apiKeyData.name}`,
            isBackendError ? { backendError: queueResult.errorMessage } : {}
          )
          return {
            statusCode,
            headers: {
              'Content-Type': 'application/json',
              'x-user-message-queue-error': errorType
            },
            body: JSON.stringify({
              type: 'error',
              error: {
                type: errorType,
                code: errorCode,
                message: errorMessage
              }
            }),
            accountId
          }
        }
        if (queueResult.acquired && !queueResult.skipped) {
          queueLockAcquired = true
          queueRequestId = queueResult.requestId
          logger.debug(
            `📬 User message queue lock acquired for console account ${accountId}, requestId: ${queueRequestId}`
          )
        }
      }

      account = await claudeConsoleAccountService.getAccount(accountId)
      if (!account) {
        throw new Error('Claude Console Claude account not found')
      }

      const autoProtectionDisabled = account.disableAutoProtection === true

      logger.debug(
        `📤 Processing Claude Console API request for key: ${apiKeyData.name || apiKeyData.id}, account: ${account.name} (${accountId}), request: ${requestId}`
      )

      if (account.maxConcurrentTasks > 0) {
        const newConcurrency = Number(
          await redis.incrConsoleAccountConcurrency(accountId, requestId, 600)
        )
        concurrencyAcquired = true

        if (newConcurrency > account.maxConcurrentTasks) {
          await redis.decrConsoleAccountConcurrency(accountId, requestId)
          concurrencyAcquired = false

          logger.warn(
            `⚠️ Console account ${account.name} (${accountId}) concurrency limit exceeded: ${newConcurrency}/${account.maxConcurrentTasks} (request: ${requestId}, rolled back)`
          )

          const error = new Error('Console account concurrency limit reached')
          error.code = 'CONSOLE_ACCOUNT_CONCURRENCY_FULL'
          error.accountId = accountId
          throw error
        }

        logger.debug(
          `🔓 Acquired concurrency slot for account ${account.name} (${accountId}), current: ${newConcurrency}/${account.maxConcurrentTasks}, request: ${requestId}`
        )
      }

      let mappedModel = requestedModel
      let modelRemapped = false
      if (
        account.supportedModels &&
        typeof account.supportedModels === 'object' &&
        !Array.isArray(account.supportedModels)
      ) {
        const newModel = claudeConsoleAccountService.getMappedModel(
          account.supportedModels,
          requestedModel
        )
        if (newModel && newModel !== requestedModel) {
          logger.info(`🔄 Mapping model from ${requestedModel} to ${newModel}`)
          mappedModel = newModel
          modelRemapped = true
        }
      }

      const rawBodyCandidate = Buffer.isBuffer(options.rawBody)
        ? options.rawBody
        : Buffer.isBuffer(clientRequest?.rawBody)
          ? clientRequest.rawBody
          : null
      const bodyBuffer =
        !modelRemapped && rawBodyCandidate
          ? rawBodyCandidate
          : Buffer.from(
              JSON.stringify(this._prepareConsoleRequestBody(getBody(), mappedModel) ?? {}),
              'utf8'
            )

      const proxyAgent = claudeConsoleAccountService._createProxyAgent(account.proxy)

      const handleClientDisconnect = () => {
        clientDisconnected = true
        logger.info('🔌 Client disconnected, aborting Claude Console Claude request')
        if (upstreamReq && !upstreamReq.destroyed) {
          const abortErr = new Error('Client disconnected')
          abortErr.name = 'AbortError'
          upstreamReq.destroy(abortErr)
        }
      }

      if (clientRequest) {
        clientRequest.once('close', handleClientDisconnect)
      }
      if (clientResponse) {
        clientResponse.once('close', handleClientDisconnect)
      }

      const cleanUrl = account.apiUrl.replace(/\/$/, '')
      let apiEndpoint
      if (options.customPath) {
        const baseUrl = cleanUrl.replace(/\/v1\/messages$/, '')
        apiEndpoint = `${baseUrl}${options.customPath}`
      } else {
        apiEndpoint = cleanUrl.endsWith('/v1/messages') ? cleanUrl : `${cleanUrl}/v1/messages`
      }

      const filteredHeaders = this._filterClientHeaders(clientHeaders)
      const upstreamHeaders = this._buildConsoleUpstreamHeaders(
        account,
        clientHeaders,
        filteredHeaders,
        options.betaHeader
      )

      if (this._isDebugEnabled()) {
        logger.debug(`🎯 Final API endpoint: ${apiEndpoint}`)
        logger.debug(`[DEBUG] Filtered client headers: ${JSON.stringify(filteredHeaders)}`)
      }

      const { res: upstreamRes } = await this._sendNativeConsoleRequest({
        url: apiEndpoint,
        headers: upstreamHeaders,
        bodyBuffer,
        proxyAgent,
        timeoutMs: config.requestTimeout || 600000,
        onRequest: (req) => {
          upstreamReq = req
        },
        onAfterWrite: () => {
          options.rawBody = null
          if (clientRequest) {
            clientRequest.rawBody = null
          }
          if (options.clientRequest) {
            options.clientRequest.rawBody = null
          }
        }
      })

      const rawResponseText = await new Promise((resolveBody, rejectBody) => {
        const chunks = []
        upstreamRes.on('data', (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        })
        upstreamRes.on('end', () => {
          const combined = Buffer.concat(chunks)
          const decompressed = decompressConsoleBuffer(
            combined,
            upstreamRes.headers?.['content-encoding']
          )
          resolveBody(decompressed.toString('utf8'))
        })
        upstreamRes.on('error', rejectBody)
      })

      let parsedErrorData = null
      if (upstreamRes.statusCode < 200 || upstreamRes.statusCode >= 300) {
        try {
          parsedErrorData = JSON.parse(rawResponseText)
        } catch {
          parsedErrorData = rawResponseText
        }
      }

      const response = {
        status: upstreamRes.statusCode,
        headers: upstreamRes.headers || {},
        data:
          upstreamRes.statusCode >= 200 && upstreamRes.statusCode < 300
            ? rawResponseText
            : parsedErrorData
      }

      if (queueLockAcquired && queueRequestId && accountId) {
        try {
          await userMessageQueueService.releaseQueueLock(accountId, queueRequestId)
          queueLockAcquired = false
          logger.debug(
            `📬 User message queue lock released early for console account ${accountId}, requestId: ${queueRequestId}`
          )
        } catch (releaseError) {
          logger.error(
            `❌ Failed to release user message queue lock early for console account ${accountId}:`,
            releaseError.message
          )
        }
      }

      if (clientRequest) {
        clientRequest.removeListener('close', handleClientDisconnect)
      }
      if (clientResponse) {
        clientResponse.removeListener('close', handleClientDisconnect)
      }

      logger.debug(`🔗 Claude Console API response: ${response.status}`)

      if (response.status < 200 || response.status >= 300) {
        const rawData =
          typeof response.data === 'string' ? response.data : JSON.stringify(response.data)
        logger.error(
          `📝 Upstream error response from ${account?.name || accountId}: ${rawData.substring(0, 500)}`
        )

        try {
          const responseData =
            typeof response.data === 'string' ? JSON.parse(response.data) : response.data
          const sanitizedData = sanitizeUpstreamError(responseData)
          logger.error(`🧹 [SANITIZED] Error response to client: ${JSON.stringify(sanitizedData)}`)
        } catch {
          const sanitizedText = sanitizeErrorMessage(rawData)
          logger.error(`🧹 [SANITIZED] Error response to client: ${sanitizedText}`)
        }
      } else if (this._isDebugEnabled()) {
        const preview =
          typeof response.data === 'string'
            ? response.data.substring(0, 200)
            : JSON.stringify(response.data).substring(0, 200)
        logger.debug(`[DEBUG] Response data preview: ${preview}`)
      }

      const accountDisabledError = isAccountDisabledError(response.status, response.data)

      if (response.status === 401) {
        logger.warn(
          `🚫 Unauthorized error detected for Claude Console account ${accountId}${autoProtectionDisabled ? ' (auto-protection disabled, skipping status change)' : ''}`
        )
        if (!autoProtectionDisabled) {
          await upstreamErrorHelper
            .markTempUnavailable(accountId, 'claude-console', 401)
            .catch(() => {})
        }
      } else if (accountDisabledError) {
        logger.error(
          `🚫 Account disabled error (400) detected for Claude Console account ${accountId}${autoProtectionDisabled ? ' (auto-protection disabled, skipping status change)' : ''}`
        )
        const errorDetails =
          typeof response.data === 'string' ? response.data : JSON.stringify(response.data)
        if (!autoProtectionDisabled) {
          await claudeConsoleAccountService.markConsoleAccountBlocked(accountId, errorDetails)
        }
      } else if (response.status === 429) {
        logger.warn(
          `🚫 Rate limit detected for Claude Console account ${accountId}${autoProtectionDisabled ? ' (auto-protection disabled, skipping status change)' : ''}`
        )
        await claudeConsoleAccountService.checkQuotaUsage(accountId).catch((err) => {
          logger.error('❌ Failed to check quota after 429 error:', err)
        })

        if (!autoProtectionDisabled) {
          await claudeConsoleAccountService.markAccountRateLimited(accountId)
          await upstreamErrorHelper
            .markTempUnavailable(
              accountId,
              'claude-console',
              429,
              upstreamErrorHelper.parseRetryAfter(response.headers)
            )
            .catch(() => {})
        }
      } else if (response.status === 529) {
        logger.warn(
          `🚫 Overload error detected for Claude Console account ${accountId}${autoProtectionDisabled ? ' (auto-protection disabled, skipping status change)' : ''}`
        )
        if (!autoProtectionDisabled) {
          await claudeConsoleAccountService.markAccountOverloaded(accountId)
          await upstreamErrorHelper
            .markTempUnavailable(accountId, 'claude-console', 529)
            .catch(() => {})
        }
      } else if (response.status >= 500) {
        logger.warn(
          `🔥 Server error (${response.status}) detected for Claude Console account ${accountId}${autoProtectionDisabled ? ' (auto-protection disabled, skipping status change)' : ''}`
        )
        if (!autoProtectionDisabled) {
          await upstreamErrorHelper
            .markTempUnavailable(accountId, 'claude-console', response.status)
            .catch(() => {})
        }
      } else if (response.status === 200 || response.status === 201) {
        const isRateLimited = await claudeConsoleAccountService.isAccountRateLimited(accountId)
        if (isRateLimited) {
          await claudeConsoleAccountService.removeAccountRateLimit(accountId)
        }
        const isOverloaded = await claudeConsoleAccountService.isAccountOverloaded(accountId)
        if (isOverloaded) {
          await claudeConsoleAccountService.removeAccountOverload(accountId)
        }
      }

      await this._updateLastUsedTime(accountId)

      let responseBody
      if (response.status < 200 || response.status >= 300) {
        try {
          const responseData =
            typeof response.data === 'string' ? JSON.parse(response.data) : response.data
          const sanitizedData = sanitizeUpstreamError(responseData)
          responseBody = JSON.stringify(sanitizedData)
        } catch {
          const rawText =
            typeof response.data === 'string' ? response.data : JSON.stringify(response.data)
          responseBody = sanitizeErrorMessage(rawText)
        }
      } else {
        responseBody =
          typeof response.data === 'string' ? response.data : JSON.stringify(response.data)
      }

      return {
        statusCode: response.status,
        headers: response.headers,
        body: responseBody,
        accountId
      }
    } catch (error) {
      if (
        clientDisconnected ||
        error.name === 'AbortError' ||
        error.name === 'CanceledError' ||
        error.code === 'ECONNABORTED' ||
        error.code === 'ERR_CANCELED'
      ) {
        logger.info('Request aborted due to client disconnect')
        throw new Error('Client disconnected')
      }

      logger.error(
        `❌ Claude Console relay request failed (Account: ${account?.name || accountId}):`,
        error.message
      )

      throw error
    } finally {
      if (concurrencyAcquired) {
        try {
          await redis.decrConsoleAccountConcurrency(accountId, requestId)
          logger.debug(
            `🔓 Released concurrency slot for account ${account?.name || accountId}, request: ${requestId}`
          )
        } catch (releaseError) {
          logger.error(
            `❌ Failed to release concurrency slot for account ${accountId}, request: ${requestId}:`,
            releaseError.message
          )
        }
      }

      if (queueLockAcquired && queueRequestId && accountId) {
        try {
          await userMessageQueueService.releaseQueueLock(accountId, queueRequestId)
          logger.debug(
            `📬 User message queue lock released in finally for console account ${accountId}, requestId: ${queueRequestId}`
          )
        } catch (releaseError) {
          logger.error(
            `❌ Failed to release user message queue lock for account ${accountId}:`,
            releaseError.message
          )
        }
      }
    }
  }

  // 🌊 处理流式响应（原生 chunk 直写 + 被动捕获 usage）
  async relayStreamRequestWithUsageCapture(
    requestBody,
    apiKeyData,
    responseStream,
    clientHeaders,
    usageCallback,
    accountId,
    streamTransformer = null,
    options = {}
  ) {
    let account = null
    const requestId = uuidv4()
    let concurrencyAcquired = false
    let leaseRefreshInterval = null
    let queueLockAcquired = false
    let queueRequestId = null

    try {
      const clientReq = options.clientRequest || null
      const envelope = options.envelope || clientReq?._envelope || null
      const hasUnparsedEnvelope = Boolean(
        envelope && (!clientReq || clientReq._bodyParsed !== true)
      )
      const getBody = () => {
        if (requestBody && typeof requestBody === 'object') {
          return requestBody
        }
        return clientReq ? clientReq.body : requestBody
      }
      const requestedModel = hasUnparsedEnvelope
        ? envelope.hasModelKey
          ? envelope.model
          : undefined
        : getBody()?.model

      const isQueueEnabled =
        typeof userMessageQueueService.isEnabled === 'function'
          ? await userMessageQueueService.isEnabled()
          : true

      if (isQueueEnabled && userMessageQueueService.isUserMessageRequest(getBody())) {
        if (!accountId || accountId === '') {
          logger.error(
            '❌ accountId missing for queue lock in console relayStreamRequestWithUsageCapture'
          )
          throw new Error('accountId missing for queue lock')
        }
        const queueResult = await userMessageQueueService.acquireQueueLock(accountId)
        if (!queueResult.acquired && !queueResult.skipped) {
          const isBackendError = queueResult.error === 'queue_backend_error'
          const errorCode = isBackendError ? 'QUEUE_BACKEND_ERROR' : 'QUEUE_TIMEOUT'
          const errorType = isBackendError ? 'queue_backend_error' : 'queue_timeout'
          const errorMessage = isBackendError
            ? 'Queue service temporarily unavailable, please retry later'
            : 'User message queue wait timeout, please retry later'
          const statusCode = isBackendError ? 500 : 503

          logger.performance('user_message_queue_error', {
            errorType,
            errorCode,
            accountId,
            statusCode,
            stream: true,
            apiKeyName: apiKeyData.name,
            backendError: isBackendError ? queueResult.errorMessage : undefined
          })

          logger.warn(
            `📬 User message queue ${errorType} for console account ${accountId} (stream), key: ${apiKeyData.name}`,
            isBackendError ? { backendError: queueResult.errorMessage } : {}
          )
          if (!responseStream.headersSent) {
            const existingConnection = responseStream.getHeader
              ? responseStream.getHeader('Connection')
              : null
            responseStream.writeHead(statusCode, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: existingConnection || 'keep-alive',
              'x-user-message-queue-error': errorType
            })
          }
          const errorEvent = `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: errorType, code: errorCode, message: errorMessage } })}\n\n`
          responseStream.write(errorEvent)
          responseStream.write('data: [DONE]\n\n')
          responseStream.end()
          return
        }
        if (queueResult.acquired && !queueResult.skipped) {
          queueLockAcquired = true
          queueRequestId = queueResult.requestId
          logger.debug(
            `📬 User message queue lock acquired for console account ${accountId} (stream), requestId: ${queueRequestId}`
          )
        }
      }

      account = await claudeConsoleAccountService.getAccount(accountId)
      if (!account) {
        throw new Error('Claude Console Claude account not found')
      }

      logger.debug(
        `📡 Processing streaming Claude Console API request for key: ${apiKeyData.name || apiKeyData.id}, account: ${account.name} (${accountId}), request: ${requestId}`
      )

      if (account.maxConcurrentTasks > 0) {
        const newConcurrency = Number(
          await redis.incrConsoleAccountConcurrency(accountId, requestId, 600)
        )
        concurrencyAcquired = true

        if (newConcurrency > account.maxConcurrentTasks) {
          await redis.decrConsoleAccountConcurrency(accountId, requestId)
          concurrencyAcquired = false

          logger.warn(
            `⚠️ Console account ${account.name} (${accountId}) concurrency limit exceeded: ${newConcurrency}/${account.maxConcurrentTasks} (stream request: ${requestId}, rolled back)`
          )

          const error = new Error('Console account concurrency limit reached')
          error.code = 'CONSOLE_ACCOUNT_CONCURRENCY_FULL'
          error.accountId = accountId
          throw error
        }

        logger.debug(
          `🔓 Acquired concurrency slot for stream account ${account.name} (${accountId}), current: ${newConcurrency}/${account.maxConcurrentTasks}, request: ${requestId}`
        )

        leaseRefreshInterval = setInterval(
          async () => {
            try {
              await redis.refreshConsoleAccountConcurrencyLease(accountId, requestId, 600)
              logger.debug(
                `🔄 Refreshed concurrency lease for stream account ${account.name} (${accountId}), request: ${requestId}`
              )
            } catch (refreshError) {
              logger.error(
                `❌ Failed to refresh concurrency lease for account ${accountId}, request: ${requestId}:`,
                refreshError.message
              )
            }
          },
          5 * 60 * 1000
        )
        if (leaseRefreshInterval && typeof leaseRefreshInterval.unref === 'function') {
          leaseRefreshInterval.unref()
        }
      }

      let mappedModel = requestedModel
      let modelRemapped = false
      if (
        account.supportedModels &&
        typeof account.supportedModels === 'object' &&
        !Array.isArray(account.supportedModels)
      ) {
        const newModel = claudeConsoleAccountService.getMappedModel(
          account.supportedModels,
          requestedModel
        )
        if (newModel && newModel !== requestedModel) {
          logger.info(`🔄 [Stream] Mapping model from ${requestedModel} to ${newModel}`)
          mappedModel = newModel
          modelRemapped = true
        }
      }

      const hasRawStreamBody =
        Buffer.isBuffer(options.rawBody) || Buffer.isBuffer(clientReq?.rawBody)
      const outboundRequestBody =
        !modelRemapped && hasRawStreamBody
          ? null
          : this._prepareConsoleRequestBody(getBody(), mappedModel)
      const streamRequestOptions = {
        ...options,
        bodyModified: modelRemapped,
        requestedModel: mappedModel
      }

      const proxyAgent = claudeConsoleAccountService._createProxyAgent(account.proxy)

      await this._makeClaudeConsoleStreamRequest(
        outboundRequestBody,
        account,
        proxyAgent,
        clientHeaders,
        responseStream,
        accountId,
        usageCallback,
        streamTransformer,
        streamRequestOptions,
        async () => {
          if (queueLockAcquired && queueRequestId && accountId) {
            try {
              await userMessageQueueService.releaseQueueLock(accountId, queueRequestId)
              queueLockAcquired = false
              logger.debug(
                `📬 User message queue lock released early for console stream account ${accountId}, requestId: ${queueRequestId}`
              )
            } catch (releaseError) {
              logger.error(
                `❌ Failed to release user message queue lock early for console stream account ${accountId}:`,
                releaseError.message
              )
            }
          }
        }
      )

      this._updateLastUsedTime(accountId).catch(() => {})
    } catch (error) {
      if (error.message === 'Client disconnected') {
        logger.info(
          `🔌 Claude Console stream relay ended: Client disconnected (Account: ${account?.name || accountId})`
        )
      } else {
        logger.error(
          `❌ Claude Console stream relay failed (Account: ${account?.name || accountId}):`,
          error
        )
      }
      throw error
    } finally {
      if (leaseRefreshInterval) {
        clearInterval(leaseRefreshInterval)
      }

      if (concurrencyAcquired) {
        try {
          await redis.decrConsoleAccountConcurrency(accountId, requestId)
          logger.debug(
            `🔓 Released concurrency slot for stream account ${account?.name || accountId}, request: ${requestId}`
          )
        } catch (releaseError) {
          logger.error(
            `❌ Failed to release concurrency slot for stream account ${accountId}, request: ${requestId}:`,
            releaseError.message
          )
        }
      }

      if (queueLockAcquired && queueRequestId && accountId) {
        try {
          await userMessageQueueService.releaseQueueLock(accountId, queueRequestId)
          logger.debug(
            `📬 User message queue lock released in finally for console stream account ${accountId}, requestId: ${queueRequestId}`
          )
        } catch (releaseError) {
          logger.error(
            `❌ Failed to release user message queue lock for stream account ${accountId}:`,
            releaseError.message
          )
        }
      }
    }
  }

  // 🌊 发送流式请求到 Claude Console API（HTTP 200 原生 chunk 直写 + 被动捕获 usage）
  async _makeClaudeConsoleStreamRequest(
    body,
    account,
    proxyAgent,
    clientHeaders,
    responseStream,
    accountId,
    usageCallback,
    streamTransformer = null,
    requestOptions = {},
    onResponseHeaderReceived = null
  ) {
    return new Promise((resolve, reject) => {
      let aborted = false
      let upstreamReq = null
      let activeDataSource = null
      let activeCleanupBackpressure = null
      const defaultModel =
        requestOptions.requestedModel || body?.model || account?.defaultModel || null

      const cleanUrl = account.apiUrl.replace(/\/$/, '')
      const apiEndpoint = cleanUrl.endsWith('/v1/messages') ? cleanUrl : `${cleanUrl}/v1/messages`

      const filteredHeaders = this._filterClientHeaders(clientHeaders)
      const upstreamHeaders = this._buildConsoleUpstreamHeaders(
        account,
        clientHeaders,
        filteredHeaders,
        requestOptions.betaHeader
      )

      if (this._isDebugEnabled()) {
        logger.debug(`🎯 Final API endpoint for stream: ${apiEndpoint}`)
        logger.debug(`[DEBUG] Filtered client headers: ${JSON.stringify(filteredHeaders)}`)
      }

      const rawBodyCandidate = Buffer.isBuffer(requestOptions.rawBody)
        ? requestOptions.rawBody
        : Buffer.isBuffer(requestOptions.clientRequest?.rawBody)
          ? requestOptions.clientRequest.rawBody
          : null
      const bodyBuffer =
        !requestOptions.bodyModified && rawBodyCandidate
          ? rawBodyCandidate
          : Buffer.from(JSON.stringify(body ?? {}), 'utf8')
      body = null

      const handleStreamClientClose = () => {
        logger.debug('🔌 Client disconnected, cleaning up Claude Console stream')
        aborted = true
        if (activeCleanupBackpressure) {
          activeCleanupBackpressure()
        }
        if (
          activeDataSource &&
          !activeDataSource.destroyed &&
          typeof activeDataSource.destroy === 'function'
        ) {
          activeDataSource.destroy()
        }
        if (upstreamReq && !upstreamReq.destroyed) {
          upstreamReq.destroy()
        }
      }

      responseStream.on('close', handleStreamClientClose)

      this._sendNativeConsoleRequest({
        url: apiEndpoint,
        headers: upstreamHeaders,
        bodyBuffer,
        proxyAgent,
        timeoutMs: config.requestTimeout || 600000,
        onRequest: (req) => {
          upstreamReq = req
        },
        onAfterWrite: () => {
          requestOptions.rawBody = null
          if (requestOptions.clientRequest) {
            requestOptions.clientRequest.rawBody = null
          }
        }
      })
        .then(async ({ res: upstreamRes }) => {
          const response = {
            status: upstreamRes.statusCode,
            headers: upstreamRes.headers || {},
            data: upstreamRes
          }
          logger.debug(`🌊 Claude Console Claude stream response status: ${response.status}`)

          if (response.status !== 200) {
            logger.error(
              `❌ Claude Console API returned error status: ${response.status} | Account: ${account?.name || accountId}`
            )

            const errorChunks = []
            response.data.on('data', (chunk) => {
              errorChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
            })

            response.data.on('end', async () => {
              if (typeof responseStream.removeListener === 'function') {
                responseStream.removeListener('close', handleStreamClientClose)
              }
              const decompressedErr = decompressConsoleBuffer(
                Buffer.concat(errorChunks),
                response.headers?.['content-encoding']
              )
              const fullErrorData = decompressedErr.toString('utf8')
              const autoProtectionDisabled = account.disableAutoProtection === true
              logger.error(
                `📝 [Stream] Upstream error response from ${account?.name || accountId}: ${fullErrorData.substring(0, 500)}`
              )

              const accountDisabledError = isAccountDisabledError(response.status, fullErrorData)

              if (response.status === 401) {
                logger.warn(
                  `🚫 [Stream] Unauthorized error detected for Claude Console account ${accountId}${autoProtectionDisabled ? ' (auto-protection disabled, skipping status change)' : ''}`
                )
                if (!autoProtectionDisabled) {
                  await upstreamErrorHelper
                    .markTempUnavailable(accountId, 'claude-console', 401)
                    .catch(() => {})
                }
              } else if (accountDisabledError) {
                logger.error(
                  `🚫 [Stream] Account disabled error (400) detected for Claude Console account ${accountId}${autoProtectionDisabled ? ' (auto-protection disabled, skipping status change)' : ''}`
                )
                if (!autoProtectionDisabled) {
                  await claudeConsoleAccountService.markConsoleAccountBlocked(
                    accountId,
                    fullErrorData
                  )
                }
              } else if (response.status === 429) {
                logger.warn(
                  `🚫 [Stream] Rate limit detected for Claude Console account ${accountId}${autoProtectionDisabled ? ' (auto-protection disabled, skipping status change)' : ''}`
                )
                claudeConsoleAccountService.checkQuotaUsage(accountId).catch((err) => {
                  logger.error('❌ Failed to check quota after 429 error:', err)
                })
                if (!autoProtectionDisabled) {
                  await claudeConsoleAccountService.markAccountRateLimited(accountId)
                  await upstreamErrorHelper
                    .markTempUnavailable(
                      accountId,
                      'claude-console',
                      429,
                      upstreamErrorHelper.parseRetryAfter(response.headers)
                    )
                    .catch(() => {})
                }
              } else if (response.status === 529) {
                logger.warn(
                  `🚫 [Stream] Overload error detected for Claude Console account ${accountId}${autoProtectionDisabled ? ' (auto-protection disabled, skipping status change)' : ''}`
                )
                if (!autoProtectionDisabled) {
                  await claudeConsoleAccountService.markAccountOverloaded(accountId)
                  await upstreamErrorHelper
                    .markTempUnavailable(accountId, 'claude-console', 529)
                    .catch(() => {})
                }
              } else if (response.status >= 500) {
                logger.warn(
                  `🔥 [Stream] Server error (${response.status}) detected for Claude Console account ${accountId}${autoProtectionDisabled ? ' (auto-protection disabled, skipping status change)' : ''}`
                )
                if (!autoProtectionDisabled) {
                  await upstreamErrorHelper
                    .markTempUnavailable(accountId, 'claude-console', response.status)
                    .catch(() => {})
                }
              }

              if (!responseStream.headersSent) {
                responseStream.writeHead(response.status, {
                  'Content-Type': 'application/json',
                  'Cache-Control': 'no-cache'
                })
              }

              try {
                const errorJson = JSON.parse(fullErrorData)
                const sanitizedError = sanitizeUpstreamError(errorJson)
                logger.error(
                  `🧹 [Stream] [SANITIZED] Error response to client: ${JSON.stringify(sanitizedError)}`
                )
                if (isStreamWritable(responseStream)) {
                  responseStream.write(JSON.stringify(sanitizedError))
                  responseStream.end()
                }
              } catch {
                const sanitizedText = sanitizeErrorMessage(fullErrorData)
                logger.error(`🧹 [Stream] [SANITIZED] Error response to client: ${sanitizedText}`)
                if (isStreamWritable(responseStream)) {
                  responseStream.write(sanitizedText)
                  responseStream.end()
                }
              }
              resolve()
            })

            return
          }

          if (onResponseHeaderReceived && typeof onResponseHeaderReceived === 'function') {
            try {
              await onResponseHeaderReceived()
            } catch (callbackError) {
              logger.error(
                `❌ Failed to execute onResponseHeaderReceived callback for console stream account ${accountId}:`,
                callbackError.message
              )
            }
          }

          claudeConsoleAccountService.isAccountRateLimited(accountId).then((isRateLimited) => {
            if (isRateLimited) {
              claudeConsoleAccountService.removeAccountRateLimit(accountId)
            }
          })
          claudeConsoleAccountService.isAccountOverloaded(accountId).then((isOverloaded) => {
            if (isOverloaded) {
              claudeConsoleAccountService.removeAccountOverload(accountId)
            }
          })

          if (!responseStream.headersSent) {
            const existingConnection = responseStream.getHeader
              ? responseStream.getHeader('Connection')
              : null
            const connectionHeader = existingConnection || 'keep-alive'
            responseStream.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: connectionHeader,
              'X-Accel-Buffering': 'no'
            })
          }

          let buffer = ''
          const decoder = new StringDecoder('utf8')
          let finalUsageReported = false
          const collectedUsageData = {
            model: defaultModel
          }

          const parseConsoleSseLine = (rawLine) => {
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
            if (!line.startsWith('data:')) {
              return
            }
            const jsonStr = line.slice(5).trimStart()
            if (!jsonStr || jsonStr === '[DONE]') {
              return
            }
            try {
              const data = JSON.parse(jsonStr)

              if (data.type === 'message_start' && data.message && data.message.usage) {
                collectedUsageData.input_tokens = data.message.usage.input_tokens || 0
                collectedUsageData.cache_creation_input_tokens =
                  data.message.usage.cache_creation_input_tokens || 0
                collectedUsageData.cache_read_input_tokens =
                  data.message.usage.cache_read_input_tokens || 0
                collectedUsageData.model = data.message.model
                if (
                  typeof data.message.usage.speed === 'string' &&
                  data.message.usage.speed.trim()
                ) {
                  collectedUsageData.speed = data.message.usage.speed.trim().toLowerCase()
                }

                if (
                  data.message.usage.cache_creation &&
                  typeof data.message.usage.cache_creation === 'object'
                ) {
                  collectedUsageData.cache_creation = {
                    ephemeral_5m_input_tokens:
                      data.message.usage.cache_creation.ephemeral_5m_input_tokens || 0,
                    ephemeral_1h_input_tokens:
                      data.message.usage.cache_creation.ephemeral_1h_input_tokens || 0
                  }
                }
              }

              if (data.type === 'message_delta' && data.usage) {
                if (data.usage.output_tokens !== undefined) {
                  collectedUsageData.output_tokens = data.usage.output_tokens || 0
                }
                if (data.usage.input_tokens !== undefined) {
                  collectedUsageData.input_tokens = data.usage.input_tokens || 0
                }
                if (data.usage.cache_creation_input_tokens !== undefined) {
                  collectedUsageData.cache_creation_input_tokens =
                    data.usage.cache_creation_input_tokens || 0
                }
                if (data.usage.cache_read_input_tokens !== undefined) {
                  collectedUsageData.cache_read_input_tokens =
                    data.usage.cache_read_input_tokens || 0
                }
                if (typeof data.usage.speed === 'string' && data.usage.speed.trim()) {
                  collectedUsageData.speed = data.usage.speed.trim().toLowerCase()
                }
                if (data.usage.cache_creation && typeof data.usage.cache_creation === 'object') {
                  collectedUsageData.cache_creation = {
                    ephemeral_5m_input_tokens:
                      data.usage.cache_creation.ephemeral_5m_input_tokens || 0,
                    ephemeral_1h_input_tokens:
                      data.usage.cache_creation.ephemeral_1h_input_tokens || 0
                  }
                }
              }
            } catch {
              // ignore non-JSON SSE lines
            }
          }

          const upstreamEncoding = String(response.headers?.['content-encoding'] || '')
            .toLowerCase()
            .trim()
          let dataSource = response.data
          if (upstreamEncoding === 'gzip' || upstreamEncoding === 'x-gzip') {
            dataSource = response.data.pipe(zlib.createGunzip())
          } else if (upstreamEncoding === 'deflate') {
            dataSource = response.data.pipe(zlib.createInflate())
          }

          let upstreamPaused = false
          const handleDrain = () => {
            upstreamPaused = false
            if (dataSource && !dataSource.destroyed && typeof dataSource.resume === 'function') {
              dataSource.resume()
            }
          }
          const writeStreamChunk = (chunkToWrite) => {
            const canContinue = responseStream.write(chunkToWrite)
            if (
              canContinue === false &&
              !upstreamPaused &&
              dataSource &&
              !dataSource.destroyed &&
              typeof dataSource.pause === 'function'
            ) {
              upstreamPaused = true
              dataSource.pause()
              if (typeof responseStream.once === 'function') {
                responseStream.once('drain', handleDrain)
              }
            }
            return canContinue
          }
          const cleanupBackpressure = () => {
            upstreamPaused = false
            if (responseStream && typeof responseStream.removeListener === 'function') {
              responseStream.removeListener('drain', handleDrain)
            }
          }

          activeDataSource = dataSource
          activeCleanupBackpressure = cleanupBackpressure

          dataSource.on('data', (chunk) => {
            try {
              if (aborted) {
                return
              }

              // 1. 原生块直写：常规转发直接将原始 chunk 写给客户端，零行切分/重组 + 流背压控制
              if (!streamTransformer) {
                if (isStreamWritable(responseStream)) {
                  writeStreamChunk(chunk)
                } else {
                  logger.warn(
                    `⚠️ [Console] Client disconnected during stream for account: ${account?.name || accountId}`
                  )
                }
              }

              // 2. 被动解析 SSE data: 行提取 usage
              buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
              const lines = buffer.split('\n')
              buffer = lines.pop() || ''

              if (streamTransformer && lines.length > 0 && isStreamWritable(responseStream)) {
                const transformed = streamTransformer(`${lines.join('\n')}\n`)
                if (transformed) {
                  writeStreamChunk(transformed)
                }
              }

              for (let i = 0; i < lines.length; i++) {
                parseConsoleSseLine(lines[i])
              }
            } catch (error) {
              logger.error(
                `❌ Error processing Claude Console stream data (Account: ${account?.name || accountId}):`,
                error
              )
              if (isStreamWritable(responseStream)) {
                if (streamTransformer) {
                  responseStream.write(
                    `data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`
                  )
                } else {
                  responseStream.write('event: error\n')
                  responseStream.write(
                    `data: ${JSON.stringify({
                      error: 'Stream processing error',
                      message: error.message,
                      timestamp: new Date().toISOString()
                    })}\n\n`
                  )
                }
              }
            }
          })

          dataSource.on('end', () => {
            cleanupBackpressure()
            if (typeof responseStream.removeListener === 'function') {
              responseStream.removeListener('close', handleStreamClientClose)
            }
            try {
              buffer += decoder.end()
              if (buffer.trim()) {
                if (streamTransformer && isStreamWritable(responseStream)) {
                  const transformed = streamTransformer(buffer)
                  if (transformed) {
                    responseStream.write(transformed)
                  }
                }
                parseConsoleSseLine(buffer)
              }

              // Finish client response stream IMMEDIATELY before post-stream Redis usage accounting
              if (isStreamWritable(responseStream)) {
                if (responseStream.socket && !responseStream.socket.destroyed) {
                  responseStream.socket.setNoDelay(true)
                }
                responseStream.end()
              } else {
                logger.warn(
                  `⚠️ [Console] Client disconnected before stream end | account: ${account?.name || accountId}`
                )
              }

              if (!finalUsageReported) {
                if (
                  collectedUsageData.input_tokens !== undefined ||
                  collectedUsageData.output_tokens !== undefined
                ) {
                  if (collectedUsageData.input_tokens === undefined) {
                    collectedUsageData.input_tokens = 0
                  }
                  if (collectedUsageData.output_tokens === undefined) {
                    collectedUsageData.output_tokens = 0
                  }
                  if (!collectedUsageData.model) {
                    collectedUsageData.model = defaultModel
                  }
                  if (usageCallback && typeof usageCallback === 'function') {
                    usageCallback({ ...collectedUsageData, accountId })
                  }
                  finalUsageReported = true
                } else {
                  logger.warn(
                    '⚠️ [Console] Stream completed but no usage data was captured! This indicates a problem with SSE parsing or API response format.'
                  )
                }
              }

              resolve()
            } catch (error) {
              logger.error('❌ Error processing stream end:', error)
              reject(error)
            }
          })

          dataSource.on('error', (error) => {
            cleanupBackpressure()
            if (typeof responseStream.removeListener === 'function') {
              responseStream.removeListener('close', handleStreamClientClose)
            }
            if (aborted) {
              resolve()
              return
            }
            logger.error(
              `❌ Claude Console stream error (Account: ${account?.name || accountId}):`,
              error
            )
            if (isStreamWritable(responseStream)) {
              if (streamTransformer) {
                responseStream.write(
                  `data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`
                )
              } else {
                responseStream.write('event: error\n')
                responseStream.write(
                  `data: ${JSON.stringify({
                    error: 'Stream error',
                    message: error.message,
                    timestamp: new Date().toISOString()
                  })}\n\n`
                )
              }
              responseStream.end()
            }
            reject(error)
          })
        })
        .catch((error) => {
          if (activeCleanupBackpressure) {
            activeCleanupBackpressure()
          }
          if (typeof responseStream.removeListener === 'function') {
            responseStream.removeListener('close', handleStreamClientClose)
          }
          if (aborted) {
            resolve()
            return
          }

          logger.error(
            `❌ Claude Console stream request error (Account: ${account?.name || accountId}):`,
            error.message
          )

          if (error.response) {
            const catchAutoProtectionDisabled =
              account?.disableAutoProtection === true || account?.disableAutoProtection === 'true'
            if (error.response.status === 401) {
              if (!catchAutoProtectionDisabled) {
                upstreamErrorHelper
                  .markTempUnavailable(accountId, 'claude-console', 401)
                  .catch(() => {})
              }
            } else if (error.response.status === 429) {
              if (!catchAutoProtectionDisabled) {
                claudeConsoleAccountService.markAccountRateLimited(accountId)
                claudeConsoleAccountService.checkQuotaUsage(accountId).catch((err) => {
                  logger.error('❌ Failed to check quota after 429 error:', err)
                })
                upstreamErrorHelper
                  .markTempUnavailable(
                    accountId,
                    'claude-console',
                    429,
                    upstreamErrorHelper.parseRetryAfter(error.response.headers)
                  )
                  .catch(() => {})
              }
            } else if (error.response.status === 529) {
              if (!catchAutoProtectionDisabled) {
                claudeConsoleAccountService.markAccountOverloaded(accountId)
                upstreamErrorHelper
                  .markTempUnavailable(accountId, 'claude-console', 529)
                  .catch(() => {})
              }
            }
          }

          if (!responseStream.headersSent) {
            const existingConnection = responseStream.getHeader
              ? responseStream.getHeader('Connection')
              : null
            responseStream.writeHead(error.response?.status || 500, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: existingConnection || 'keep-alive'
            })
          }

          if (isStreamWritable(responseStream)) {
            if (streamTransformer) {
              responseStream.write(
                `data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`
              )
            } else {
              responseStream.write('event: error\n')
              responseStream.write(
                `data: ${JSON.stringify({
                  error: error.message,
                  code: error.code,
                  timestamp: new Date().toISOString()
                })}\n\n`
              )
            }
            responseStream.end()
          }

          reject(error)
        })
    })
  }

  _filterClientHeaders(clientHeaders) {
    return filterForClaude(clientHeaders)
  }

  async _updateLastUsedTime(accountId) {
    try {
      const client = redis.getClientSafe()
      const accountKey = `claude_console_account:${accountId}`
      const exists = await client.exists(accountKey)

      if (!exists) {
        logger.debug(`🔎 跳过更新已删除的Claude Console账号最近使用时间: ${accountId}`)
        return
      }

      await client.hset(accountKey, 'lastUsedAt', new Date().toISOString())
    } catch (error) {
      logger.warn(
        `⚠️ Failed to update last used time for Claude Console account ${accountId}:`,
        error.message
      )
    }
  }

  _createTestStreamTransformer() {
    let testStartSent = false

    return (rawData) => {
      const lines = rawData.split('\n')
      const outputLines = []

      for (const line of lines) {
        if (!line.startsWith('data:')) {
          if (line.trim() === '') {
            outputLines.push('')
          }
          continue
        }

        const jsonStr = line.slice(5).trim()
        if (!jsonStr || jsonStr === '[DONE]') {
          continue
        }

        try {
          const data = JSON.parse(jsonStr)

          if (data.type === 'message_start' && !testStartSent) {
            testStartSent = true
            outputLines.push(`data: ${JSON.stringify({ type: 'test_start' })}`)
            outputLines.push('')
          }

          if (data.type === 'content_block_delta' && data.delta && data.delta.text) {
            outputLines.push(`data: ${JSON.stringify({ type: 'content', text: data.delta.text })}`)
            outputLines.push('')
          }

          if (data.type === 'message_stop') {
            outputLines.push(`data: ${JSON.stringify({ type: 'test_complete', success: true })}`)
            outputLines.push('')
          }

          if (data.type === 'error') {
            const errorMsg = data.error?.message || data.message || '未知错误'
            outputLines.push(`data: ${JSON.stringify({ type: 'error', error: errorMsg })}`)
            outputLines.push('')
          }
        } catch {
          // ignore parse errors
        }
      }

      return outputLines.length > 0 ? outputLines.join('\n') : null
    }
  }

  async testAccountConnection(accountId, responseStream, model) {
    const {
      createClaudeTestPayload,
      sendStreamTestRequest
    } = require('../../utils/testPayloadHelper')

    try {
      const account = await claudeConsoleAccountService.getAccount(accountId)
      if (!account) {
        throw new Error('Account not found')
      }

      logger.info(`🧪 Testing Claude Console account connection: ${account.name} (${accountId})`)

      const cleanUrl = account.apiUrl.replace(/\/$/, '')
      const apiUrl = cleanUrl.endsWith('/v1/messages')
        ? cleanUrl
        : `${cleanUrl}/v1/messages?beta=true`
      const payload = createClaudeTestPayload(model, { stream: true })

      const extraHeaders = account.userAgent ? { 'User-Agent': account.userAgent } : {}
      const requestOptions = {
        apiUrl,
        responseStream,
        payload,
        proxyAgent: claudeConsoleAccountService._createProxyAgent(account.proxy),
        extraHeaders
      }

      if (account.apiKey && account.apiKey.startsWith('sk-ant-')) {
        requestOptions.extraHeaders['x-api-key'] = account.apiKey
      } else {
        requestOptions.authorization = `Bearer ${account.apiKey}`
      }

      await sendStreamTestRequest(requestOptions)
    } catch (error) {
      logger.error('❌ Test account connection failed:', error)
      if (!responseStream.headersSent) {
        responseStream.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache'
        })
      }
      if (isStreamWritable(responseStream)) {
        responseStream.write(
          `data: ${JSON.stringify({ type: 'test_complete', success: false, error: error.message })}\n\n`
        )
        responseStream.end()
      }
    }
  }

  async healthCheck() {
    try {
      const accounts = await claudeConsoleAccountService.getAllAccounts()
      const activeAccounts = accounts.filter((acc) => acc.isActive && acc.status === 'active')

      return {
        healthy: activeAccounts.length > 0,
        activeAccounts: activeAccounts.length,
        totalAccounts: accounts.length,
        timestamp: new Date().toISOString()
      }
    } catch (error) {
      logger.error('❌ Claude Console Claude health check failed:', error)
      return {
        healthy: false,
        error: error.message,
        timestamp: new Date().toISOString()
      }
    }
  }
}

module.exports = new ClaudeConsoleRelayService()
