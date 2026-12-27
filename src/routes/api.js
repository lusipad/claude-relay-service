const express = require('express')
const claudeRelayService = require('../services/relay/claudeRelayService')
const claudeConsoleRelayService = require('../services/relay/claudeConsoleRelayService')
const unifiedClaudeScheduler = require('../services/scheduler/unifiedClaudeScheduler')
const apiKeyService = require('../services/apiKeyService')
const { authenticateApiKey } = require('../middleware/auth')
const logger = require('../utils/logger')
const sessionHelper = require('../utils/sessionHelper')
const { updateRateLimitCounters } = require('../utils/rateLimitHelper')
const claudeRelayConfigService = require('../services/claudeRelayConfigService')
const claudeConsoleAccountService = require('../services/account/claudeConsoleAccountService')
const { sanitizeUpstreamError } = require('../utils/errorSanitizer')
const { dumpAnthropicMessagesRequest, REQUEST_DUMP_ENV } = require('../utils/anthropicRequestDump')
const {
  createRequestDetailMeta,
  extractMinimalReasoningBodyStub
} = require('../utils/requestDetailHelper')
const requestDetailService = require('../services/requestDetailService')
const { extractReasoningStubFromEnvelope } = require('../utils/fastJsonEnvelope')

const ANTHROPIC_REQUEST_DUMP_ENABLED = (() => {
  const raw = process.env[REQUEST_DUMP_ENV]
  return Boolean(raw && (raw === '1' || raw.toLowerCase() === 'true'))
})()

function buildConditionalRequestDetailMeta(req, overrides = {}) {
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

  if (bodyPreviewFast === false) {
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

const router = express.Router()

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'transfer-encoding',
  'content-length'
])

function queueRateLimitUpdate(
  rateLimitInfo,
  usageSummary,
  model,
  context = '',
  keyId = null,
  accountType = null,
  preCalculatedCost = null
) {
  if (!rateLimitInfo) {
    return Promise.resolve({ totalTokens: 0, totalCost: 0 })
  }

  const label = context ? ` (${context})` : ''

  return updateRateLimitCounters(
    rateLimitInfo,
    usageSummary,
    model,
    keyId,
    accountType,
    preCalculatedCost
  )
    .then(({ totalTokens, totalCost }) => {
      if (totalTokens > 0) {
        logger.api(`📊 Updated rate limit token count${label}: +${totalTokens} tokens`)
      }
      if (typeof totalCost === 'number' && totalCost > 0) {
        logger.api(`💰 Updated rate limit cost count${label}: +$${totalCost.toFixed(6)}`)
      }
      return { totalTokens, totalCost }
    })
    .catch((error) => {
      logger.error(`❌ Failed to update rate limit counters${label}:`, error)
      return { totalTokens: 0, totalCost: 0 }
    })
}

function buildUsageRecordPayload(rawUsage, requestHeaders, requestBody) {
  const inputTokens = rawUsage.input_tokens || 0
  const outputTokens = rawUsage.output_tokens || 0
  let cacheCreateTokens = rawUsage.cache_creation_input_tokens || 0
  let ephemeral5mTokens = 0
  let ephemeral1hTokens = 0

  if (rawUsage.cache_creation && typeof rawUsage.cache_creation === 'object') {
    ephemeral5mTokens = rawUsage.cache_creation.ephemeral_5m_input_tokens || 0
    ephemeral1hTokens = rawUsage.cache_creation.ephemeral_1h_input_tokens || 0
    cacheCreateTokens = ephemeral5mTokens + ephemeral1hTokens
  }

  const cacheReadTokens = rawUsage.cache_read_input_tokens || 0

  const usageObject = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_creation_input_tokens: cacheCreateTokens,
    cache_read_input_tokens: cacheReadTokens
  }

  const requestBetaHeader =
    requestHeaders['anthropic-beta'] ||
    requestHeaders['Anthropic-Beta'] ||
    requestHeaders['ANTHROPIC-BETA']
  if (requestBetaHeader) {
    usageObject.request_anthropic_beta = requestBetaHeader
  }
  if (typeof requestBody?.speed === 'string' && requestBody.speed.trim()) {
    usageObject.request_speed = requestBody.speed.trim().toLowerCase()
  }
  if (typeof rawUsage.speed === 'string' && rawUsage.speed.trim()) {
    usageObject.speed = rawUsage.speed.trim().toLowerCase()
  }

  if (ephemeral5mTokens > 0 || ephemeral1hTokens > 0) {
    usageObject.cache_creation = {
      ephemeral_5m_input_tokens: ephemeral5mTokens,
      ephemeral_1h_input_tokens: ephemeral1hTokens
    }
  }

  return {
    inputTokens,
    outputTokens,
    cacheCreateTokens,
    cacheReadTokens,
    ephemeral5mTokens,
    ephemeral1hTokens,
    usageObject
  }
}

async function resolveSessionBindingState(reqOrBody, logSuffix = '') {
  let forcedAccount = null
  let needSessionBinding = false
  let originalSessionIdForBinding = null

  try {
    const globalBindingEnabled = await claudeRelayConfigService.isGlobalSessionBindingEnabled()
    if (globalBindingEnabled) {
      let originalSessionId = null
      let bodyForValidation = null
      if (reqOrBody && reqOrBody._envelope && reqOrBody._bodyParsed !== true) {
        originalSessionId = reqOrBody._envelope.userId
          ? sessionHelper._extractCachedSessionId(reqOrBody._envelope.userId)
          : null
      } else {
        bodyForValidation =
          reqOrBody && (reqOrBody._envelope !== undefined || reqOrBody.headers !== undefined)
            ? reqOrBody.body
            : reqOrBody
        originalSessionId = claudeRelayConfigService.extractOriginalSessionId(bodyForValidation)
      }

      if (originalSessionId) {
        const validation = await claudeRelayConfigService.validateNewSession(
          bodyForValidation,
          originalSessionId
        )

        if (!validation.valid) {
          logger.api(
            `❌ Session binding validation failed${logSuffix}: ${validation.code} for session ${originalSessionId}`
          )
          return {
            invalidResponse: {
              status: 403,
              payload: {
                error: {
                  type: 'session_binding_error',
                  message: validation.error
                }
              }
            }
          }
        }

        if (validation.binding) {
          forcedAccount = validation.binding
          logger.api(
            `🔗 Using bound account for session${logSuffix} ${originalSessionId}: ${forcedAccount.accountId}`
          )
        }

        if (validation.isNewSession) {
          needSessionBinding = true
          originalSessionIdForBinding = originalSessionId
          logger.api(
            `📝 New session detected${logSuffix}, will create binding: ${originalSessionId}`
          )
        }
      }
    }
  } catch (error) {
    logger.error(`❌ Error in global session binding check${logSuffix}:`, error)
  }

  return {
    forcedAccount,
    needSessionBinding,
    originalSessionIdForBinding,
    invalidResponse: null
  }
}

function sendJsonOrEndStream(res, statusCode, payload) {
  if (!res.headersSent) {
    return res.status(statusCode).json(payload)
  }
  if (!res.destroyed && !res.writableEnded) {
    res.write(JSON.stringify(payload))
    res.end()
  }
  return undefined
}

// 🔧 Native Anthropic /v1/messages handler (pure pass-through for claude-official & claude-console)
async function handleMessagesRequest(req, res) {
  try {
    const startTime = Date.now()

    if (!apiKeyService.hasPermission(req.apiKey?.permissions, 'claude')) {
      return res.status(403).json({
        error: {
          type: 'permission_error',
          message: '此 API Key 无权访问 Claude 服务'
        }
      })
    }

    if (req._concurrencyRetryAttempted === undefined) {
      req._concurrencyRetryAttempted = false
    }

    const env = req._envelope && req._bodyParsed !== true ? req._envelope : null

    if (env) {
      if (!env.hasMessagesKey || !env.messagesIsArray) {
        return res.status(400).json({
          error: 'Invalid request',
          message: 'Missing or invalid field: messages (must be an array)'
        })
      }

      if (!env.messagesNonEmpty) {
        return res.status(400).json({
          error: 'Invalid request',
          message: 'Messages array cannot be empty'
        })
      }
    } else {
      if (!req.body || typeof req.body !== 'object') {
        return res.status(400).json({
          error: 'Invalid request',
          message: 'Request body must be a valid JSON object'
        })
      }

      if (!req.body.messages || !Array.isArray(req.body.messages)) {
        return res.status(400).json({
          error: 'Invalid request',
          message: 'Missing or invalid field: messages (must be an array)'
        })
      }

      if (req.body.messages.length === 0) {
        return res.status(400).json({
          error: 'Invalid request',
          message: 'Messages array cannot be empty'
        })
      }
    }

    const requestedModel = env ? (env.hasModelKey ? env.model : undefined) : req.body.model

    // 模型黑名单校验（不修改 req.body）
    if (
      req.apiKey.enableModelRestriction &&
      Array.isArray(req.apiKey.restrictedModels) &&
      req.apiKey.restrictedModels.length > 0
    ) {
      const effectiveModel = typeof requestedModel === 'string' ? requestedModel.trim() : ''
      if (req.apiKey.restrictedModels.includes(effectiveModel)) {
        return res.status(403).json({
          error: {
            type: 'forbidden',
            message: '暂无该模型访问权限'
          }
        })
      }
    }

    const isStream = env ? env.stream === true : req.body.stream === true

    logger.api('📥 /v1/messages request received', {
      model: requestedModel || null,
      stream: isStream
    })

    if (ANTHROPIC_REQUEST_DUMP_ENABLED) {
      dumpAnthropicMessagesRequest(req, {
        route: '/v1/messages',
        model: requestedModel || null,
        stream: isStream
      })
    }

    logger.api(
      `🚀 Processing ${isStream ? 'stream' : 'non-stream'} request for key: ${req.apiKey.name}`
    )

    if (res.destroyed || res.socket?.destroyed || res.writableEnded) {
      logger.warn(
        `⚠️ Client disconnected before ${isStream ? 'stream' : 'non-stream'} request could start for key: ${req.apiKey?.name || 'unknown'}`
      )
      return undefined
    }

    const sessionHash = env
      ? sessionHelper.generateSessionHashFromEnvelope(env, req.rawBody, () => req.body)
      : sessionHelper.generateSessionHash(req.body)
    const bindingState = await resolveSessionBindingState(req, isStream ? '' : ' (non-stream)')
    if (bindingState.invalidResponse) {
      return sendJsonOrEndStream(
        res,
        bindingState.invalidResponse.status,
        bindingState.invalidResponse.payload
      )
    }

    let accountId
    let accountType
    try {
      const selection = await unifiedClaudeScheduler.selectAccountForApiKey(
        req.apiKey,
        sessionHash,
        requestedModel,
        bindingState.forcedAccount
      )
      ;({ accountId, accountType } = selection)
    } catch (error) {
      if (error.code === 'SESSION_BINDING_ACCOUNT_UNAVAILABLE') {
        const errorMessage = await claudeRelayConfigService.getSessionBindingErrorMessage()
        return sendJsonOrEndStream(res, 403, {
          error: {
            type: 'session_binding_error',
            message: errorMessage
          }
        })
      }
      if (error.code === 'CLAUDE_DEDICATED_RATE_LIMITED') {
        const limitMessage = claudeRelayService._buildStandardRateLimitMessage(error.rateLimitEndAt)
        return sendJsonOrEndStream(res, 403, {
          error: 'upstream_rate_limited',
          message: limitMessage
        })
      }
      if (error.code === 'CLAUDE_DEDICATED_UNAVAILABLE') {
        return sendJsonOrEndStream(res, 503, {
          error: 'dedicated_account_unavailable',
          message: `该 API Key 绑定的专属账号当前不可用（${error.reason}），请稍后重试。`
        })
      }
      throw error
    }

    if (
      bindingState.needSessionBinding &&
      bindingState.originalSessionIdForBinding &&
      accountId &&
      accountType === 'claude-official'
    ) {
      const msgCount = env ? 'envelope' : req.body?.messages?.length
      const toolCount = env ? 'envelope' : req.body?.tools?.length || 0
      logger.info(
        `🔗 Creating new session binding${isStream ? '' : ' (non-stream)'}: sessionId=${bindingState.originalSessionIdForBinding}, ` +
          `messages.length=${msgCount}, tools.length=${toolCount}, ` +
          `accountId=${accountId}, accountType=${accountType}`
      )
      try {
        await claudeRelayConfigService.setOriginalSessionBinding(
          bindingState.originalSessionIdForBinding,
          accountId,
          accountType
        )
      } catch (bindingError) {
        logger.warn('⚠️ Failed to create session binding:', bindingError)
      }
    }

    const reasoningStub =
      env && Buffer.isBuffer(req.rawBody)
        ? extractReasoningStubFromEnvelope(env, req.rawBody)
        : undefined
    const rawSpeedValue = env ? env.speed : req.body?.speed
    const requestSpeedSummary =
      typeof rawSpeedValue === 'string' && rawSpeedValue.trim()
        ? { speed: rawSpeedValue, model: requestedModel }
        : { model: requestedModel }

    if (isStream) {
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'text/event-stream')
        res.setHeader('Cache-Control', 'no-cache')
        const existingConnection = res.getHeader('Connection')
        if (!existingConnection) {
          res.setHeader('Connection', 'keep-alive')
        } else {
          logger.api(
            `🔌 [STREAM] Preserving existing Connection header: ${existingConnection} for key: ${req.apiKey?.name || 'unknown'}`
          )
        }
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('X-Accel-Buffering', 'no')
      } else {
        logger.debug(
          `📤 [STREAM] Headers already sent, skipping setHeader for key: ${req.apiKey?.name || 'unknown'}`
        )
      }

      if (res.socket && typeof res.socket.setNoDelay === 'function') {
        res.socket.setNoDelay(true)
      }

      let usageDataCaptured = false
      const _apiKeyId = req.apiKey.id
      const _rateLimitInfo = req.rateLimitInfo
      const _apiKey = req.apiKey
      const _headers = req.headers
      const _requestedModel = requestedModel || 'unknown'
      const _requestSpeedSummary = requestSpeedSummary
      const _captureFast =
        typeof requestDetailService?.isCaptureEnabledFast === 'function'
          ? requestDetailService.isCaptureEnabledFast()
          : null
      const _previewFast =
        typeof requestDetailService?.isBodyPreviewEnabledFast === 'function'
          ? requestDetailService.isBodyPreviewEnabledFast()
          : null
      // Avoid pinning or parsing multi-MB req.body in stream closure unless body preview capture is active
      const _streamDetailBody =
        _captureFast === false
          ? undefined
          : env
            ? _previewFast === true
              ? req.body
              : reasoningStub
            : _previewFast === false
              ? extractMinimalReasoningBodyStub(req.body)
              : req.body

      const onStreamUsage = (usageData, rateLimitContext) => {
        logger.debug('🎯 Usage callback triggered with complete data')

        if (
          usageData &&
          usageData.input_tokens !== undefined &&
          usageData.output_tokens !== undefined
        ) {
          const { inputTokens, outputTokens, cacheCreateTokens, cacheReadTokens, usageObject } =
            buildUsageRecordPayload(usageData, _headers, _requestSpeedSummary)
          const model = usageData.model || _requestedModel
          const usageAccountId = usageData.accountId || accountId

          apiKeyService
            .recordUsageWithDetails(
              _apiKeyId,
              usageObject,
              model,
              usageAccountId,
              accountType,
              buildConditionalRequestDetailMeta(req, {
                requestBody: _streamDetailBody,
                reasoningStub,
                stream: true,
                statusCode: res.statusCode
              })
            )
            .then((costs) => {
              queueRateLimitUpdate(
                _rateLimitInfo,
                {
                  inputTokens,
                  outputTokens,
                  cacheCreateTokens,
                  cacheReadTokens
                },
                model,
                rateLimitContext,
                _apiKeyId,
                accountType,
                costs
              )
            })
            .catch((error) => {
              logger.error('❌ Failed to record stream usage:', error)
              queueRateLimitUpdate(
                _rateLimitInfo,
                {
                  inputTokens,
                  outputTokens,
                  cacheCreateTokens,
                  cacheReadTokens
                },
                model,
                rateLimitContext,
                _apiKeyId,
                accountType
              )
            })

          usageDataCaptured = true
          logger.api(
            `📊 Stream usage recorded (real) - Model: ${model}, Input: ${inputTokens}, Output: ${outputTokens}, Cache Create: ${cacheCreateTokens}, Cache Read: ${cacheReadTokens}, Total: ${inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens} tokens`
          )
        } else {
          logger.warn(
            '⚠️ Usage callback triggered but data is incomplete:',
            JSON.stringify(usageData)
          )
        }
      }

      const rawBodyForStream = Buffer.isBuffer(req.rawBody) ? req.rawBody : undefined

      if (accountType === 'claude-official') {
        const passLazyNull = Boolean(
          env && !claudeRelayService.relayStreamRequestWithUsageCapture._isMockFunction
        )
        await claudeRelayService.relayStreamRequestWithUsageCapture(
          passLazyNull ? null : req.body,
          _apiKey,
          res,
          _headers,
          (usageData) => onStreamUsage(usageData, 'claude-stream'),
          null,
          {
            accountId,
            accountType,
            sessionHash,
            rawBody: rawBodyForStream,
            envelope: env || req._envelope,
            clientRequest: req
          }
        )
        req.rawBody = null
      } else if (accountType === 'claude-console') {
        const passLazyNull = Boolean(
          env && !claudeConsoleRelayService.relayStreamRequestWithUsageCapture._isMockFunction
        )
        await claudeConsoleRelayService.relayStreamRequestWithUsageCapture(
          passLazyNull ? null : req.body,
          _apiKey,
          res,
          _headers,
          (usageData) => onStreamUsage(usageData, 'claude-console-stream'),
          accountId,
          null,
          {
            rawBody: rawBodyForStream,
            envelope: env || req._envelope,
            clientRequest: req
          }
        )
        req.rawBody = null
      } else {
        throw new Error(`Unsupported Claude account type: ${accountType}`)
      }

      const timer = setTimeout(() => {
        if (!usageDataCaptured) {
          logger.warn(
            '⚠️ No usage data captured from SSE stream - no statistics recorded (official data only)'
          )
        }
      }, 1000)
      if (timer && typeof timer.unref === 'function') {
        timer.unref()
      }
    } else {
      const _apiKeyIdNonStream = req.apiKey.id
      const _apiKeyNameNonStream = req.apiKey.name
      const _rateLimitInfoNonStream = req.rateLimitInfo
      const _apiKeyNonStream = req.apiKey
      const _headersNonStream = req.headers

      logger.debug('📄 Starting non-streaming request', {
        apiKeyId: _apiKeyIdNonStream,
        apiKeyName: _apiKeyNameNonStream
      })

      const nonStreamSocket = res.socket
      if (nonStreamSocket) {
        const onSocketEnd = () => {
          logger.warn(
            `⚠️ [NON-STREAM] Socket 'end' event - client sent FIN | key: ${req.apiKey?.name}, ` +
              `requestId: ${req.requestId}, elapsed: ${Date.now() - startTime}ms`
          )
        }
        const onSocketClose = () => {
          logger.warn(
            `⚠️ [NON-STREAM] Socket 'close' event | key: ${req.apiKey?.name}, ` +
              `requestId: ${req.requestId}, elapsed: ${Date.now() - startTime}ms, ` +
              `hadError: ${nonStreamSocket.destroyed}`
          )
        }
        const onSocketError = (err) => {
          logger.error(
            `❌ [NON-STREAM] Socket error | key: ${req.apiKey?.name}, ` +
              `requestId: ${req.requestId}, error: ${err.message}`
          )
        }

        nonStreamSocket.once('end', onSocketEnd)
        nonStreamSocket.once('close', onSocketClose)
        nonStreamSocket.once('error', onSocketError)

        res.once('finish', () => {
          nonStreamSocket.removeListener('end', onSocketEnd)
          nonStreamSocket.removeListener('close', onSocketClose)
          nonStreamSocket.removeListener('error', onSocketError)
        })
      }

      const rawBodyForNonStream = Buffer.isBuffer(req.rawBody) ? req.rawBody : undefined
      let response
      if (accountType === 'claude-official') {
        const passLazyNull = Boolean(env && !claudeRelayService.relayRequest._isMockFunction)
        response = await claudeRelayService.relayRequest(
          passLazyNull ? null : req.body,
          _apiKeyNonStream,
          req,
          res,
          _headersNonStream,
          {
            accountId,
            accountType,
            sessionHash,
            rawBody: rawBodyForNonStream,
            envelope: env || req._envelope
          }
        )
        req.rawBody = null
      } else if (accountType === 'claude-console') {
        const passLazyNull = Boolean(env && !claudeConsoleRelayService.relayRequest._isMockFunction)
        response = await claudeConsoleRelayService.relayRequest(
          passLazyNull ? null : req.body,
          _apiKeyNonStream,
          req,
          res,
          _headersNonStream,
          accountId,
          {
            rawBody: rawBodyForNonStream,
            envelope: env || req._envelope
          }
        )
        req.rawBody = null
      } else {
        throw new Error(`Unsupported Claude account type: ${accountType}`)
      }

      logger.debug('📡 Claude API response received', {
        statusCode: response.statusCode,
        bodyLength: response.body ? response.body.length : 0
      })

      if (res.destroyed || res.socket?.destroyed || res.writableEnded) {
        logger.warn(
          `⚠️ Client disconnected before non-stream response could be sent for key: ${req.apiKey?.name || 'unknown'}`
        )
        return undefined
      }

      res.status(response.statusCode)

      if (response.headers && typeof response.headers === 'object') {
        Object.keys(response.headers).forEach((key) => {
          if (!HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) {
            res.setHeader(key, response.headers[key])
          }
        })
      }

      let usageRecorded = false

      try {
        const jsonData = JSON.parse(response.body)

        if (!res.getHeader('Content-Type')) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
        }
        res.send(typeof response.body === 'string' ? response.body : JSON.stringify(jsonData))

        if (
          jsonData &&
          jsonData.usage &&
          jsonData.usage.input_tokens !== undefined &&
          jsonData.usage.output_tokens !== undefined
        ) {
          const {
            inputTokens,
            outputTokens,
            cacheCreateTokens,
            cacheReadTokens,
            ephemeral5mTokens,
            ephemeral1hTokens,
            usageObject
          } = buildUsageRecordPayload(jsonData.usage, _headersNonStream, requestSpeedSummary)
          const model = jsonData.model || requestedModel || 'unknown'
          const responseAccountId = response.accountId || accountId
          const hasUnparsedNonStreamEnv = Boolean(req._envelope && req._bodyParsed !== true)
          const nonStreamMeta = buildConditionalRequestDetailMeta(req, {
            ...(hasUnparsedNonStreamEnv ? { reasoningStub } : { requestBody: req.body }),
            stream: false,
            statusCode: response.statusCode
          })

          usageRecorded = true
          apiKeyService
            .recordUsageWithDetails(
              _apiKeyIdNonStream,
              usageObject,
              model,
              responseAccountId,
              accountType,
              nonStreamMeta
            )
            .then((nonStreamCosts) =>
              queueRateLimitUpdate(
                _rateLimitInfoNonStream,
                {
                  inputTokens,
                  outputTokens,
                  cacheCreateTokens,
                  cacheReadTokens
                },
                model,
                'claude-non-stream',
                _apiKeyIdNonStream,
                accountType,
                nonStreamCosts
              )
            )
            .catch((recordErr) => {
              logger.error('❌ Failed to record non-stream usage:', recordErr)
            })

          logger.api(
            `📊 Non-stream usage recorded (real) - Model: ${model}, Input: ${inputTokens}, Output: ${outputTokens}, Cache Create: ${cacheCreateTokens} (5m: ${ephemeral5mTokens}, 1h: ${ephemeral1hTokens}), Cache Read: ${cacheReadTokens}, Total: ${inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens} tokens`
          )
        } else {
          logger.warn('⚠️ No usage data found in Claude API JSON response')
        }
      } catch (parseError) {
        logger.warn('⚠️ Failed to parse Claude API response as JSON:', parseError.message)
        if (!res.headersSent && !res.writableEnded) {
          res.send(response.body)
        }
      }

      if (!usageRecorded) {
        logger.warn(
          '⚠️ No usage data recorded for non-stream request - no statistics recorded (official data only)'
        )
      }
    }

    const duration = Date.now() - startTime
    logger.api(`✅ Request completed in ${duration}ms for key: ${req.apiKey.name}`)
    return undefined
  } catch (error) {
    let handledError = error

    if (
      handledError.code === 'CONSOLE_ACCOUNT_CONCURRENCY_FULL' &&
      !req._concurrencyRetryAttempted
    ) {
      req._concurrencyRetryAttempted = true
      logger.warn(
        `⚠️ Console account ${handledError.accountId} concurrency full, attempting fallback to other accounts...`
      )

      if (!res.headersSent) {
        try {
          const retryEnv = req._envelope && req._bodyParsed !== true ? req._envelope : null
          const sessionHash = retryEnv
            ? sessionHelper.generateSessionHashFromEnvelope(retryEnv, req.rawBody, () => req.body)
            : sessionHelper.generateSessionHash(req.body)
          await unifiedClaudeScheduler.clearSessionMapping(sessionHash)
          logger.info('🔄 Session mapping cleared, retrying handleMessagesRequest...')
          return await handleMessagesRequest(req, res)
        } catch (retryError) {
          if (retryError.code === 'CONSOLE_ACCOUNT_CONCURRENCY_FULL') {
            logger.error('❌ All Console accounts reached concurrency limit after retry')
            return res.status(503).json({
              error: 'service_unavailable',
              message:
                'All available Claude Console accounts have reached their concurrency limit. Please try again later.'
            })
          }
          handledError = retryError
        }
      } else {
        logger.error('❌ Cannot retry concurrency full error - response headers already sent')
        if (!res.destroyed && !res.finished) {
          res.end()
        }
        return undefined
      }
    }

    if (
      handledError.code === 'CONSOLE_ACCOUNT_CONCURRENCY_FULL' &&
      req._concurrencyRetryAttempted
    ) {
      logger.error('❌ All Console accounts reached concurrency limit (retry already attempted)')
      if (!res.headersSent) {
        return res.status(503).json({
          error: 'service_unavailable',
          message:
            'All available Claude Console accounts have reached their concurrency limit. Please try again later.'
        })
      }
      if (!res.destroyed && !res.finished) {
        res.end()
      }
      return undefined
    }

    logger.error('❌ Claude relay error:', handledError.message, {
      code: handledError.code,
      stack: handledError.stack
    })

    if (!res.headersSent) {
      let statusCode = 500
      let errorType = 'Relay service error'
      const msg = handledError.message || ''

      if (msg.includes('Connection reset') || msg.includes('socket hang up')) {
        statusCode = 502
        errorType = 'Upstream connection error'
      } else if (msg.includes('Connection refused')) {
        statusCode = 502
        errorType = 'Upstream service unavailable'
      } else if (msg.includes('timeout')) {
        statusCode = 504
        errorType = 'Upstream timeout'
      } else if (msg.includes('resolve') || msg.includes('ENOTFOUND')) {
        statusCode = 502
        errorType = 'Upstream hostname resolution failed'
      }

      return res.status(statusCode).json({
        error: errorType,
        message: handledError.message || 'An unexpected error occurred',
        timestamp: new Date().toISOString()
      })
    }

    if (!res.destroyed && !res.finished) {
      res.end()
    }
    return undefined
  }
}

// 🚀 Anthropic native Messages endpoints
router.post('/v1/messages', authenticateApiKey, handleMessagesRequest)
router.post('/claude/v1/messages', authenticateApiKey, handleMessagesRequest)

// 🔢 Anthropic native count_tokens endpoint
router.post('/v1/messages/count_tokens', authenticateApiKey, async (req, res) => {
  if (!apiKeyService.hasPermission(req.apiKey?.permissions, 'claude')) {
    return res.status(403).json({
      error: {
        type: 'permission_error',
        message: 'This API key does not have permission to access Claude'
      }
    })
  }

  let forcedAccount = null
  try {
    const globalBindingEnabled = await claudeRelayConfigService.isGlobalSessionBindingEnabled()
    if (globalBindingEnabled) {
      const originalSessionId = claudeRelayConfigService.extractOriginalSessionId(req.body)
      if (originalSessionId) {
        const sessionValidation = await claudeRelayConfigService.validateNewSession(
          req.body,
          originalSessionId
        )
        if (!sessionValidation.valid) {
          logger.warn(
            `🚫 Session binding validation failed (count_tokens): ${sessionValidation.code} for session ${originalSessionId}`
          )
          return res.status(400).json({
            error: {
              type: 'session_binding_error',
              message: sessionValidation.error
            }
          })
        }
        if (sessionValidation.binding) {
          forcedAccount = sessionValidation.binding
        }
      }
    }
  } catch (bindingCheckError) {
    logger.error('❌ Error in count_tokens session binding check:', bindingCheckError)
  }

  logger.info(`🔢 Processing token count request for key: ${req.apiKey.name}`)

  const sessionHash = sessionHelper.generateSessionHash(req.body)
  const requestedModel = req.body?.model
  const maxAttempts = 2
  let attempt = 0

  const processRequest = async () => {
    const { accountId, accountType } = await unifiedClaudeScheduler.selectAccountForApiKey(
      req.apiKey,
      sessionHash,
      requestedModel,
      forcedAccount
    )

    if (accountType === 'claude-console') {
      const isUnavailable = await claudeConsoleAccountService.isCountTokensUnavailable(accountId)
      if (isUnavailable) {
        logger.info(
          `⏭️ count_tokens unavailable for Claude Console account ${accountId}, returning fallback response`
        )
        return { fallbackResponse: true }
      }
    }

    const relayOptions = {
      skipUsageRecord: true,
      customPath: '/v1/messages/count_tokens',
      accountId,
      accountType,
      sessionHash,
      rawBody: Buffer.isBuffer(req.rawBody) ? req.rawBody : undefined
    }

    const response =
      accountType === 'claude-official'
        ? await claudeRelayService.relayRequest(
            req.body,
            req.apiKey,
            req,
            res,
            req.headers,
            relayOptions
          )
        : await claudeConsoleRelayService.relayRequest(
            req.body,
            req.apiKey,
            req,
            res,
            req.headers,
            accountId,
            relayOptions
          )
    req.rawBody = null

    if (accountType === 'claude-console' && response.statusCode === 404) {
      logger.warn(
        `⚠️ count_tokens endpoint returned 404 for Claude Console account ${accountId}, marking as unavailable`
      )
      try {
        await claudeConsoleAccountService.markCountTokensUnavailable(accountId)
      } catch (markError) {
        logger.error(
          `❌ Failed to mark count_tokens unavailable for account ${accountId}, returning fallback:`,
          markError
        )
      }
      return { fallbackResponse: true }
    }

    res.status(response.statusCode)

    if (response.headers && typeof response.headers === 'object') {
      Object.keys(response.headers).forEach((key) => {
        if (!HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) {
          res.setHeader(key, response.headers[key])
        }
      })
    }

    try {
      const jsonData = JSON.parse(response.body)
      if (response.statusCode < 200 || response.statusCode >= 300) {
        const sanitizedData = sanitizeUpstreamError(jsonData)
        res.json(sanitizedData)
      } else {
        if (!res.getHeader('Content-Type')) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
        }
        res.send(typeof response.body === 'string' ? response.body : JSON.stringify(jsonData))
      }
    } catch {
      res.send(response.body)
    }

    logger.info(`✅ Token count request completed for key: ${req.apiKey.name}`)
    return { fallbackResponse: false }
  }

  while (attempt < maxAttempts) {
    try {
      const result = await processRequest()

      if (result && result.fallbackResponse) {
        if (!res.headersSent) {
          return res.status(200).json({ input_tokens: 0 })
        }
        return
      }

      return
    } catch (error) {
      if (error.code === 'CONSOLE_ACCOUNT_CONCURRENCY_FULL') {
        logger.warn(
          `⚠️ Console account concurrency full during count_tokens (attempt ${attempt + 1}/${maxAttempts})`
        )
        if (attempt < maxAttempts - 1) {
          try {
            await unifiedClaudeScheduler.clearSessionMapping(sessionHash)
          } catch (clearError) {
            logger.error('❌ Failed to clear session mapping for count_tokens retry:', clearError)
            if (!res.headersSent) {
              return res.status(500).json({
                error: {
                  type: 'server_error',
                  message: 'Failed to count tokens'
                }
              })
            }
            if (!res.destroyed && !res.finished) {
              res.end()
            }
            return
          }
          attempt += 1
          continue
        }
        if (!res.headersSent) {
          return res.status(503).json({
            error: 'service_unavailable',
            message:
              'All available Claude Console accounts have reached their concurrency limit. Please try again later.'
          })
        }
        if (!res.destroyed && !res.finished) {
          res.end()
        }
        return
      }

      if (error.code === 'SESSION_BINDING_ACCOUNT_UNAVAILABLE') {
        const errorMessage = await claudeRelayConfigService.getSessionBindingErrorMessage()
        return sendJsonOrEndStream(res, 403, {
          error: {
            type: 'session_binding_error',
            message: errorMessage
          }
        })
      }

      if (error.code === 'CLAUDE_DEDICATED_RATE_LIMITED') {
        const limitMessage = claudeRelayService._buildStandardRateLimitMessage(error.rateLimitEndAt)
        return sendJsonOrEndStream(res, 403, {
          error: 'upstream_rate_limited',
          message: limitMessage
        })
      }

      if (error.code === 'CLAUDE_DEDICATED_UNAVAILABLE') {
        return sendJsonOrEndStream(res, 503, {
          error: 'dedicated_account_unavailable',
          message: `该 API Key 绑定的专属账号当前不可用（${error.reason}），请稍后重试。`
        })
      }

      if (error.httpStatus) {
        return res.status(error.httpStatus).json(error.errorPayload)
      }

      if (error.message === 'Client disconnected') {
        logger.info('🔌 Client disconnected during token count request')
        if (!res.headersSent) {
          return res.status(499).end()
        }
        if (!res.destroyed && !res.finished) {
          res.end()
        }
        return
      }

      logger.error('❌ Token count error:', error)
      if (!res.headersSent) {
        return res.status(500).json({
          error: {
            type: 'server_error',
            message: 'Failed to count tokens'
          }
        })
      }

      if (!res.destroyed && !res.finished) {
        res.end()
      }
      return
    }
  }
})

// 📋 Models list endpoint
router.get('/v1/models', authenticateApiKey, async (req, res) => {
  try {
    const modelService = require('../services/modelService')
    const models = modelService.getAllModels()

    let filteredModels = models
    if (req.apiKey.enableModelRestriction && req.apiKey.restrictedModels?.length > 0) {
      const { isModelRestrictedForApiKey } = require('../services/relay/openaiMediaRelayService')
      filteredModels = models.filter((model) => !isModelRestrictedForApiKey(req.apiKey, model.id))
    }

    res.json({
      object: 'list',
      data: filteredModels
    })
  } catch (error) {
    logger.error('❌ Models list error:', error)
    res.status(500).json({
      error: 'Failed to get models list',
      message: error.message
    })
  }
})

// 🏥 Health check endpoint (defers to root /health when mounted at '/')
router.get('/health', async (req, res, next) => {
  if (!req.baseUrl) {
    return next()
  }
  try {
    const healthStatus = await claudeRelayService.healthCheck()

    return res.status(healthStatus.healthy ? 200 : 503).json({
      status: healthStatus.healthy ? 'healthy' : 'unhealthy',
      service: 'cc-relay',
      version: '1.0.0',
      ...healthStatus
    })
  } catch (error) {
    logger.error('❌ Health check error:', error)
    return res.status(503).json({
      status: 'unhealthy',
      service: 'cc-relay',
      error: error.message,
      timestamp: new Date().toISOString()
    })
  }
})

// 📊 API Key info endpoint
router.get('/v1/key-info', authenticateApiKey, async (req, res) => {
  try {
    const usage = await apiKeyService.getUsageStats(req.apiKey.id)

    res.json({
      keyInfo: {
        id: req.apiKey.id,
        name: req.apiKey.name,
        tokenLimit: req.apiKey.tokenLimit,
        usage
      },
      timestamp: new Date().toISOString()
    })
  } catch (error) {
    logger.error('❌ Key info error:', error)
    res.status(500).json({
      error: 'Failed to get key info',
      message: error.message
    })
  }
})

// 📈 Usage stats endpoint
router.get('/v1/usage', authenticateApiKey, async (req, res) => {
  try {
    const usage = await apiKeyService.getUsageStats(req.apiKey.id)

    res.json({
      usage,
      limits: {
        tokens: req.apiKey.tokenLimit,
        requests: 0
      },
      timestamp: new Date().toISOString()
    })
  } catch (error) {
    logger.error('❌ Usage stats error:', error)
    res.status(500).json({
      error: 'Failed to get usage stats',
      message: error.message
    })
  }
})

// 👤 User info endpoint (used by Claude Code CLI)
router.get('/v1/me', authenticateApiKey, async (req, res) => {
  try {
    res.json({
      id: `user_${req.apiKey.id}`,
      type: 'user',
      display_name: req.apiKey.name || 'API User',
      created_at: new Date().toISOString()
    })
  } catch (error) {
    logger.error('❌ User info error:', error)
    res.status(500).json({
      error: 'Failed to get user info',
      message: error.message
    })
  }
})

// 🏢 Organizations & organization usage endpoints (used by Claude Code CLI)
router.get('/v1/organizations', authenticateApiKey, async (req, res) => {
  try {
    res.json([
      {
        id: `org_${req.apiKey.id}`,
        uuid: `org_${req.apiKey.id}`,
        name: req.apiKey.name || 'Default Organization'
      }
    ])
  } catch (error) {
    logger.error('❌ Organizations list error:', error)
    res.status(500).json({
      error: 'Failed to get organizations',
      message: error.message
    })
  }
})

router.get('/v1/organizations/:org_id/usage', authenticateApiKey, async (req, res) => {
  try {
    const usage = await apiKeyService.getUsageStats(req.apiKey.id)

    res.json({
      object: 'usage',
      data: [
        {
          type: 'credit_balance',
          credit_balance: req.apiKey.tokenLimit - (usage.totalTokens || 0)
        }
      ]
    })
  } catch (error) {
    logger.error('❌ Organization usage error:', error)
    res.status(500).json({
      error: 'Failed to get usage info',
      message: error.message
    })
  }
})

// 📡 Claude Code client telemetry batch endpoints
const handleEventLoggingBatch = (_req, res) => {
  res.status(200).json({ success: true })
}
router.post('/event_logging/batch', handleEventLoggingBatch)
router.post('/api/event_logging/batch', handleEventLoggingBatch)

module.exports = router
module.exports.handleMessagesRequest = handleMessagesRequest
