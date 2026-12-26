const https = require('https')
const zlib = require('zlib')
const { StringDecoder } = require('string_decoder')
const ProxyHelper = require('../../utils/proxyHelper')
const { filterForClaude } = require('../../utils/headerFilter')
const claudeAccountService = require('../account/claudeAccountService')
const unifiedClaudeScheduler = require('../scheduler/unifiedClaudeScheduler')
const sessionHelper = require('../../utils/sessionHelper')
const logger = require('../../utils/logger')
const config = require('../../../config/config')
const { getRateLimitModelFamily } = require('../../utils/modelHelper')
const { resolveRateLimitReset } = require('../../utils/rateLimitHeaderHelper')
const claudeCodeHeadersService = require('../claudeCodeHeadersService')
const redis = require('../../models/redis')
const { formatDateWithTimezone } = require('../../utils/dateHelper')
const requestIdentityService = require('../requestIdentityService')
const {
  createClaudeTestPayload,
  DEFAULT_CLAUDE_TEST_MODEL
} = require('../../utils/testPayloadHelper')
const userMessageQueueService = require('../userMessageQueueService')
const { isStreamWritable } = require('../../utils/streamHelper')
const upstreamErrorHelper = require('../../utils/upstreamErrorHelper')
const metadataUserIdHelper = require('../../utils/metadataUserIdHelper')
const { spliceJsonStringValue } = require('../../utils/fastJsonEnvelope')
const {
  getHttpsAgentForStream,
  getHttpsAgentForNonStream
} = require('../../utils/performanceOptimizer')

const CLAUDE_CODE_UA_CAPTURE_PATTERN = /^claude-cli\/[\d.]+(?:[-.][a-zA-Z0-9.-]+)?\s+\(/i

const MANAGED_UPSTREAM_HEADER_KEYS = new Set([
  'host',
  'connection',
  'content-type',
  'content-length',
  'accept-encoding',
  'authorization',
  'x-api-key',
  'anthropic-version',
  'anthropic-beta',
  'user-agent',
  'accept'
])

class ClaudeRelayService {
  constructor() {
    this.claudeApiUrl = 'https://api.anthropic.com/v1/messages?beta=true'
    this._parsedApiUrl = new URL(this.claudeApiUrl)
    // 🧹 内存优化：存储已序列化请求体字符串供 403 重试复用，避免闭包长期持有大对象
    this.bodyStore = new Map()
    this._bodyStoreIdCounter = 0
    this.apiVersion =
      config.claude?.apiVersion || claudeCodeHeadersService.DEFAULT_ANTHROPIC_VERSION
    this._unifiedUaCache = { value: null, expiresAt: 0 }
  }

  _buildStandardRateLimitMessage(resetTime) {
    if (!resetTime) {
      return '此专属账号已触发 Anthropic 限流控制。'
    }
    const formattedReset = formatDateWithTimezone(resetTime)
    return `此专属账号已触发 Anthropic 限流控制，将于 ${formattedReset} 自动恢复。`
  }

  _buildOpusLimitMessage(resetTime) {
    if (!resetTime) {
      return '此专属账号的Opus模型已达到周使用限制，请尝试切换其他模型后再试。'
    }
    const formattedReset = formatDateWithTimezone(resetTime)
    return `此专属账号的Opus模型已达到周使用限制，将于 ${formattedReset} 自动恢复，请尝试切换其他模型后再试。`
  }

  _extractErrorMessage(body) {
    if (!body) {
      return ''
    }

    if (typeof body === 'string') {
      const trimmed = body.trim()
      if (!trimmed) {
        return ''
      }
      try {
        const parsed = JSON.parse(trimmed)
        return this._extractErrorMessage(parsed)
      } catch {
        return trimmed
      }
    }

    if (typeof body === 'object') {
      if (typeof body.error === 'string') {
        return body.error
      }
      if (body.error && typeof body.error === 'object') {
        if (typeof body.error.message === 'string') {
          return body.error.message
        }
        if (typeof body.error.error === 'string') {
          return body.error.error
        }
      }
      if (typeof body.message === 'string') {
        return body.message
      }
    }

    return ''
  }

  _isOrganizationDisabledError(statusCode, body) {
    if (statusCode !== 400 && statusCode !== 403) {
      return false
    }
    const message = this._extractErrorMessage(body)
    if (!message) {
      return false
    }
    const lowerMessage = message.toLowerCase()
    return (
      lowerMessage.includes('this organization has been disabled') ||
      lowerMessage.includes('oauth authentication is currently not allowed')
    )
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

  _extractTextFromContent(content) {
    if (typeof content === 'string') {
      return content
    }
    if (!Array.isArray(content)) {
      return ''
    }
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }

  _extractSystemText(system) {
    if (typeof system === 'string') {
      return system
    }
    if (!Array.isArray(system)) {
      return ''
    }
    return system
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }

  _isAgentViewAuxiliaryRequest(requestBody, clientHeaders, clientRequest = null) {
    const appHeader = this._getHeaderValueCaseInsensitive(clientHeaders, 'x-app')
    if (appHeader !== 'cli-bg') {
      return false
    }
    const resolvedBody = requestBody || clientRequest?.body
    if (resolvedBody?.stream === true) {
      return false
    }

    const systemText = this._extractSystemText(resolvedBody?.system)
    const messageText = Array.isArray(resolvedBody?.messages)
      ? resolvedBody.messages
          .map((message) => this._extractTextFromContent(message?.content))
          .join('\n')
      : ''

    return (
      systemText.includes('A user kicked off a Claude Code agent') ||
      messageText.includes('2-4 word lowercase label for this job')
    )
  }

  /**
   * Zero-parse / zero-stringify Buffer fast path when `fastJsonEnvelope` confirms no
   * `x-anthropic-billing-header` is present in the payload. Handles both zero-copy pass-through
   * and direct byte-range splicing of `metadata.user_id` (unifiedClientId + account_uuid/session hash).
   */
  _tryFastEnvelopePayload(rawBody, envelope, account, accountId) {
    if (
      !Buffer.isBuffer(rawBody) ||
      !envelope ||
      envelope.hasBillingHeader ||
      requestIdentityService.transform._isMockFunction
    ) {
      return null
    }

    if (envelope.userId === null) {
      return { outboundBuffer: rawBody, retryBuffer: rawBody }
    }

    if (!envelope.canSpliceUserId) {
      return null
    }

    const parsedUid = metadataUserIdHelper.parse(envelope.userId)
    if (!parsedUid) {
      return { outboundBuffer: rawBody, retryBuffer: rawBody }
    }

    let { deviceId } = parsedUid
    let retryBuffer = rawBody

    if (
      account &&
      account.useUnifiedClientId === 'true' &&
      account.unifiedClientId &&
      account.unifiedClientId !== parsedUid.deviceId
    ) {
      deviceId = account.unifiedClientId
      const unifiedUserId = metadataUserIdHelper.build({
        ...parsedUid,
        deviceId
      })
      logger.info(`🔄 Replaced client ID with unified ID: ${unifiedUserId}`)
      const splicedRetry = spliceJsonStringValue(
        rawBody,
        envelope.userIdValueStart,
        envelope.userIdValueEnd,
        unifiedUserId
      )
      if (!splicedRetry) {
        return null
      }
      retryBuffer = splicedRetry
    }

    let finalUserId =
      deviceId !== parsedUid.deviceId
        ? metadataUserIdHelper.build({ ...parsedUid, deviceId })
        : envelope.userId

    if (accountId) {
      const accountUuid = requestIdentityService._internal.extractAccountUuid(account)
      const seedTail = parsedUid.sessionId || 'default'
      const effectiveScheduler = accountId ? String(accountId) : 'unknown-scheduler'
      const hashedSession = requestIdentityService._internal.formatUuidFromSeed(
        `${effectiveScheduler}::${seedTail}`
      )
      const trimmedUuid = typeof accountUuid === 'string' ? accountUuid.trim() : ''
      const effectiveUuid = trimmedUuid || parsedUid.accountUuid || ''

      finalUserId = metadataUserIdHelper.build({
        deviceId,
        accountUuid: effectiveUuid,
        sessionId: hashedSession,
        isJsonFormat: parsedUid.isJsonFormat
      })
    }

    if (finalUserId === envelope.userId) {
      return { outboundBuffer: rawBody, retryBuffer }
    }

    const outboundBuffer = spliceJsonStringValue(
      rawBody,
      envelope.userIdValueStart,
      envelope.userIdValueEnd,
      finalUserId
    )
    if (!outboundBuffer) {
      return null
    }

    return { outboundBuffer, retryBuffer }
  }

  _isExtraUsageRequired429(statusCode, body) {
    if (statusCode !== 429) {
      return false
    }
    const message = this._extractErrorMessage(body)
    if (!message) {
      return false
    }
    return message.toLowerCase().includes('extra usage')
  }

  _resolveRateLimitReset(headers, modelFamily, tag = '') {
    const resolution = resolveRateLimitReset(headers, modelFamily, {
      maxFallbackSeconds: parseInt(config.claude?.maxModelRateLimitFallbackSeconds, 10) || undefined
    })

    if (resolution.resetTimestamp) {
      const prefix = tag ? `${tag} ` : ''
      logger.info(
        `⏱️ ${prefix}Rate limit reset resolved to ${new Date(resolution.resetTimestamp * 1000).toISOString()} ` +
          `(window: ${resolution.windowKey || 'unified-reset fallback'}, scope: ${resolution.scope}, ` +
          `authoritative: ${resolution.authoritative}${resolution.clamped ? ', clamped' : ''})`
      )
    }

    return resolution
  }

  // 🚀 转发非流式请求到 Anthropic Messages API（纯透传 + 多用户 OAuth 认证/UUID 对齐）
  async relayRequest(
    requestBody,
    apiKeyData,
    clientRequest,
    clientResponse,
    clientHeaders,
    options = {}
  ) {
    let upstreamRequest = null
    let queueLockAcquired = false
    let queueRequestId = null
    let selectedAccountId = null
    let bodyStoreIdNonStream = null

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

      logger.debug('🔍 API Key data received:', {
        apiKeyName: apiKeyData.name,
        enableModelRestriction: apiKeyData.enableModelRestriction,
        restrictedModels: apiKeyData.restrictedModels,
        requestedModel
      })

      const requestModelFamily = getRateLimitModelFamily(requestedModel)
      const isOpusModelRequest = requestModelFamily === 'opus'

      const rawBodyCandidate = Buffer.isBuffer(options.rawBody)
        ? options.rawBody
        : Buffer.isBuffer(clientReq?.rawBody)
          ? clientReq.rawBody
          : null

      const sessionHash =
        options.sessionHash !== undefined
          ? options.sessionHash
          : hasUnparsedEnvelope
            ? sessionHelper.generateSessionHashFromEnvelope(envelope, rawBodyCandidate, getBody)
            : sessionHelper.generateSessionHash(getBody())

      let accountSelection
      if (options.accountId) {
        accountSelection = {
          accountId: options.accountId,
          accountType: options.accountType || 'claude-official'
        }
      } else {
        try {
          accountSelection = await unifiedClaudeScheduler.selectAccountForApiKey(
            apiKeyData,
            sessionHash,
            requestedModel
          )
        } catch (error) {
          if (error.code === 'CLAUDE_DEDICATED_RATE_LIMITED') {
            const limitMessage = this._buildStandardRateLimitMessage(error.rateLimitEndAt)
            logger.warn(
              `🚫 Dedicated account ${error.accountId} is rate limited for API key ${apiKeyData.name}, returning 403`
            )
            return {
              statusCode: 403,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                error: 'upstream_rate_limited',
                message: limitMessage
              }),
              accountId: error.accountId
            }
          }
          if (error.code === 'CLAUDE_DEDICATED_UNAVAILABLE') {
            logger.warn(
              `🚫 Dedicated account ${error.accountId} is unavailable (${error.reason}) for API key ${apiKeyData.name}, returning 503`
            )
            return {
              statusCode: 503,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                error: 'dedicated_account_unavailable',
                message: `该 API Key 绑定的专属账号当前不可用（${error.reason}），请稍后重试。`
              }),
              accountId: error.accountId
            }
          }
          throw error
        }
      }

      const { accountId, accountType } = accountSelection
      selectedAccountId = accountId

      logger.debug(
        `📤 Processing API request for key: ${apiKeyData.name || apiKeyData.id}, account: ${accountId} (${accountType})${sessionHash ? `, session: ${sessionHash}` : ''}`
      )

      let account = await claudeAccountService.getAccount(accountId)

      const accountMaxConcurrency = account ? parseInt(account.maxConcurrency || '0', 10) : 0
      const isQueueEnabled =
        accountMaxConcurrency > 0 ||
        (typeof userMessageQueueService.isEnabled === 'function'
          ? await userMessageQueueService.isEnabled()
          : true)

      if (isQueueEnabled && userMessageQueueService.isUserMessageRequest(getBody())) {
        if (!accountId || accountId === '') {
          logger.error('❌ accountId missing for queue lock in relayRequest')
          throw new Error('accountId missing for queue lock')
        }
        const accountConfig = account
          ? { maxConcurrency: parseInt(account.maxConcurrency || '0', 10) }
          : null
        const queueResult = await userMessageQueueService.acquireQueueLock(
          accountId,
          null,
          null,
          accountConfig
        )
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
            `📬 User message queue ${errorType} for account ${accountId}, key: ${apiKeyData.name}`,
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
            `📬 User message queue lock acquired for account ${accountId}, requestId: ${queueRequestId}`
          )
        }
      }

      if (isOpusModelRequest && account?.opusRateLimitEndAt) {
        await claudeAccountService.clearExpiredOpusRateLimit(accountId)
        account = await claudeAccountService.getAccount(accountId)
      }

      const isDedicatedOfficialAccount =
        accountType === 'claude-official' &&
        apiKeyData.claudeAccountId &&
        !apiKeyData.claudeAccountId.startsWith('group:') &&
        apiKeyData.claudeAccountId === accountId

      let opusRateLimitActive = false
      let opusRateLimitEndAt = null
      if (isOpusModelRequest) {
        opusRateLimitActive = await claudeAccountService.isAccountOpusRateLimited(accountId)
        opusRateLimitEndAt = account?.opusRateLimitEndAt || null
      }

      if (isOpusModelRequest && isDedicatedOfficialAccount && opusRateLimitActive) {
        const limitMessage = this._buildOpusLimitMessage(opusRateLimitEndAt)
        logger.warn(
          `🚫 Dedicated account ${account?.name || accountId} is under Opus weekly limit until ${opusRateLimitEndAt}`
        )
        return {
          statusCode: 403,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            error: 'opus_weekly_limit',
            message: limitMessage
          }),
          accountId
        }
      }

      const accessToken = await claudeAccountService.getValidAccessToken(accountId)

      let rawBody = rawBodyCandidate
      const fastPayloadNonStream =
        hasUnparsedEnvelope && rawBody
          ? this._tryFastEnvelopePayload(rawBody, envelope, account, accountId)
          : null

      let processedBody = null
      let bodyModified = false
      bodyStoreIdNonStream = ++this._bodyStoreIdCounter

      if (fastPayloadNonStream) {
        this.bodyStore.set(bodyStoreIdNonStream, fastPayloadNonStream.retryBuffer)
      } else {
        const parsedReqBody = getBody()
        processedBody = this._processRequestBody(parsedReqBody, account)
        bodyModified = processedBody !== parsedReqBody
        if (!bodyModified && rawBody) {
          this.bodyStore.set(bodyStoreIdNonStream, rawBody)
        }
      }

      const proxyAgent = await this._getProxyAgent(accountId, account)

      const handleClientDisconnect = () => {
        logger.info('🔌 Client disconnected, aborting upstream request')
        if (upstreamRequest && !upstreamRequest.destroyed) {
          upstreamRequest.destroy()
        }
      }

      if (clientRequest) {
        clientRequest.once('close', handleClientDisconnect)
      }
      if (clientResponse) {
        clientResponse.once('close', handleClientDisconnect)
      }

      let initialAttemptConsumed = false
      const maxRetries = this._shouldRetryOn403(accountType) ? 2 : 0
      let retryCount = 0
      let response
      let shouldRetry = false

      do {
        let retryRequestBody
        const attemptRawBody = !initialAttemptConsumed ? rawBody : null
        const attemptFastOutbound =
          !initialAttemptConsumed && fastPayloadNonStream
            ? fastPayloadNonStream.outboundBuffer
            : null
        rawBody = null
        if (!initialAttemptConsumed) {
          initialAttemptConsumed = true
          retryRequestBody = processedBody
        } else {
          try {
            const storedRetry = this.bodyStore.get(bodyStoreIdNonStream)
            retryRequestBody = JSON.parse(
              Buffer.isBuffer(storedRetry) ? storedRetry.toString('utf8') : storedRetry
            )
          } catch (parseError) {
            logger.error(`❌ Failed to parse body for retry: ${parseError.message}`)
            throw new Error(`Request body parse failed: ${parseError.message}`)
          }
        }
        response = await this._makeClaudeRequest(
          retryRequestBody,
          accessToken,
          proxyAgent,
          clientHeaders,
          accountId,
          (req) => {
            upstreamRequest = req
          },
          {
            ...options,
            account,
            bodyStoreId: bodyStoreIdNonStream,
            bodyModified,
            rawBody: attemptRawBody,
            fastOutboundBuffer: attemptFastOutbound,
            requestedModel,
            clientRequest: clientReq
          }
        )

        shouldRetry = response.statusCode === 403 && retryCount < maxRetries
        if (shouldRetry) {
          retryCount++
          logger.warn(
            `🔄 403 error for account ${accountId}, retry ${retryCount}/${maxRetries} after 2s`
          )
          await this._sleep(2000)
        }
      } while (shouldRetry)

      if (retryCount > 0) {
        if (response.statusCode === 403) {
          logger.error(`🚫 403 error persists for account ${accountId} after ${retryCount} retries`)
        } else {
          logger.info(
            `✅ 403 retry successful for account ${accountId} on attempt ${retryCount}, got status ${response.statusCode}`
          )
        }
      }

      if (queueLockAcquired && queueRequestId && selectedAccountId) {
        try {
          await userMessageQueueService.releaseQueueLock(selectedAccountId, queueRequestId)
          queueLockAcquired = false
          logger.debug(
            `📬 User message queue lock released early for account ${selectedAccountId}, requestId: ${queueRequestId}`
          )
        } catch (releaseError) {
          logger.error(
            `❌ Failed to release user message queue lock early for account ${selectedAccountId}:`,
            releaseError.message
          )
        }
      }

      response.accountId = accountId
      response.accountType = accountType

      if (clientRequest) {
        clientRequest.removeListener('close', handleClientDisconnect)
      }
      if (clientResponse) {
        clientResponse.removeListener('close', handleClientDisconnect)
      }

      if (response.statusCode !== 200 && response.statusCode !== 201) {
        let isRateLimited = false
        let rateLimitResetTimestamp = null
        let dedicatedRateLimitMessage = null
        const organizationDisabledError = this._isOrganizationDisabledError(
          response.statusCode,
          response.body
        )

        if (response.statusCode === 401) {
          logger.warn(`🔐 Unauthorized error (401) detected for account ${accountId}`)
          await this.recordUnauthorizedError(accountId)

          const errorCount = await this.getUnauthorizedErrorCount(accountId)
          logger.info(
            `🔐 Account ${accountId} has ${errorCount} consecutive 401 errors in the last 5 minutes`
          )

          if (errorCount >= 1) {
            logger.error(
              `❌ Account ${accountId} encountered 401 error (${errorCount} errors), temporarily pausing`
            )
          }
          await upstreamErrorHelper.markTempUnavailable(accountId, accountType, 401).catch(() => {})
          if (sessionHash) {
            await unifiedClaudeScheduler.clearSessionMapping(sessionHash).catch(() => {})
          }
        } else if (organizationDisabledError) {
          logger.error(
            `🚫 Organization disabled/banned error (${response.statusCode}) detected for account ${accountId}, marking as blocked`
          )
          await unifiedClaudeScheduler.markAccountBlocked(accountId, accountType, sessionHash)
        } else if (response.statusCode === 403) {
          logger.error(
            `🚫 Forbidden error (403) detected for account ${accountId}${retryCount > 0 ? ` after ${retryCount} retries` : ''}, temporarily pausing`
          )
          await upstreamErrorHelper.markTempUnavailable(accountId, accountType, 403).catch(() => {})
          if (sessionHash) {
            await unifiedClaudeScheduler.clearSessionMapping(sessionHash).catch(() => {})
          }
        } else if (response.statusCode === 529) {
          logger.warn(`🚫 Overload error (529) detected for account ${accountId}`)
          if (config.claude?.overloadHandling?.enabled > 0) {
            try {
              await claudeAccountService.markAccountOverloaded(accountId)
              logger.info(
                `🚫 Account ${accountId} marked as overloaded for ${config.claude.overloadHandling.enabled} minutes`
              )
            } catch (overloadError) {
              logger.error(`❌ Failed to mark account as overloaded: ${accountId}`, overloadError)
            }
          } else {
            logger.info('🚫 529 error handling is disabled, skipping account overload marking')
          }
          await upstreamErrorHelper.markTempUnavailable(accountId, accountType, 529).catch(() => {})
        } else if (response.statusCode >= 500 && response.statusCode < 600) {
          logger.warn(`🔥 Server error (${response.statusCode}) detected for account ${accountId}`)
          await this._handleServerError(accountId, response.statusCode, sessionHash)
        } else if (response.statusCode === 429) {
          if (this._isExtraUsageRequired429(response.statusCode, response.body)) {
            logger.info(
              `💰 [Non-Stream] "Extra usage required" 429 for account ${accountId}, skipping rate limit marking`
            )
          } else {
            const rateLimitReset = this._resolveRateLimitReset(
              response.headers,
              requestModelFamily,
              '[Non-Stream]'
            )
            const parsedResetTimestamp = rateLimitReset.resetTimestamp ?? NaN

            if (requestModelFamily && !Number.isNaN(parsedResetTimestamp)) {
              await claudeAccountService.markAccountModelRateLimited(
                accountId,
                requestModelFamily,
                parsedResetTimestamp
              )
              logger.warn(
                `🚫 Account ${accountId} hit ${requestModelFamily} limit, resets at ${new Date(parsedResetTimestamp * 1000).toISOString()}`
              )

              if (isOpusModelRequest && isDedicatedOfficialAccount) {
                const limitMessage = this._buildOpusLimitMessage(parsedResetTimestamp)
                return {
                  statusCode: 403,
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    error: 'opus_weekly_limit',
                    message: limitMessage
                  }),
                  accountId
                }
              }
            } else {
              isRateLimited = true
              if (!Number.isNaN(parsedResetTimestamp)) {
                rateLimitResetTimestamp = parsedResetTimestamp
                logger.info(
                  `🕐 Extracted rate limit reset timestamp: ${rateLimitResetTimestamp} (${new Date(rateLimitResetTimestamp * 1000).toISOString()})`
                )
              }
              if (isDedicatedOfficialAccount && rateLimitResetTimestamp) {
                dedicatedRateLimitMessage = this._buildStandardRateLimitMessage(
                  rateLimitResetTimestamp || account?.rateLimitEndAt
                )
              }
            }
          }
        } else {
          const errMessage = this._extractErrorMessage(response.body)
          if (errMessage && errMessage.toLowerCase().includes("exceed your account's rate limit")) {
            isRateLimited = true
          }
        }

        if (isRateLimited) {
          const isAgentViewAuxiliaryRequest = this._isAgentViewAuxiliaryRequest(
            requestBody,
            clientHeaders,
            clientReq
          )
          if (isAgentViewAuxiliaryRequest) {
            logger.warn(
              `🚫 Agent View auxiliary request hit 429 for account ${accountId}; skipping account-level rate-limit marking`
            )
          } else if (!rateLimitResetTimestamp) {
            logger.warn(
              `⚠️ Rate limit without reset header for account ${accountId}, status: ${response.statusCode}, skipping rate limit marking`
            )
          } else {
            if (isDedicatedOfficialAccount && !dedicatedRateLimitMessage) {
              dedicatedRateLimitMessage = this._buildStandardRateLimitMessage(
                rateLimitResetTimestamp || account?.rateLimitEndAt
              )
            }
            logger.warn(
              `🚫 Rate limit detected for account ${accountId}, status: ${response.statusCode}`
            )
            await unifiedClaudeScheduler.markAccountRateLimited(
              accountId,
              accountType,
              sessionHash,
              rateLimitResetTimestamp
            )
            await upstreamErrorHelper
              .markTempUnavailable(
                accountId,
                accountType,
                429,
                upstreamErrorHelper.parseRetryAfter(response.headers)
              )
              .catch(() => {})
          }

          if (dedicatedRateLimitMessage) {
            return {
              statusCode: 403,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                error: 'upstream_rate_limited',
                message: dedicatedRateLimitMessage
              }),
              accountId
            }
          }
        }
      } else {
        const sessionWindowStatus = this._getHeaderValueCaseInsensitive(
          response.headers,
          'anthropic-ratelimit-unified-5h-status'
        )
        if (sessionWindowStatus) {
          logger.info(`📊 Session window status for account ${accountId}: ${sessionWindowStatus}`)
          await claudeAccountService.updateSessionWindowStatus(accountId, sessionWindowStatus)
        }

        await this.clearUnauthorizedErrors(accountId)
        await claudeAccountService.clearInternalErrors(accountId)

        const isRateLimited = await unifiedClaudeScheduler.isAccountRateLimited(
          accountId,
          accountType
        )
        if (isRateLimited) {
          await unifiedClaudeScheduler.removeAccountRateLimit(accountId, accountType)
        }

        try {
          const isOverloaded = await claudeAccountService.isAccountOverloaded(accountId)
          if (isOverloaded) {
            await claudeAccountService.removeAccountOverload(accountId)
          }
        } catch (overloadError) {
          logger.error(
            `❌ Failed to check/remove overload status for account ${accountId}:`,
            overloadError
          )
        }

        if (clientHeaders && Object.keys(clientHeaders).length > 0) {
          await claudeCodeHeadersService.storeAccountHeaders(accountId, clientHeaders)
        }
      }

      let responseBody = null
      try {
        responseBody = typeof response.body === 'string' ? JSON.parse(response.body) : response.body
      } catch {
        logger.debug('Failed to parse response body for usage logging')
      }

      if (responseBody && responseBody.usage) {
        logger.info(
          `📊 === Non-Stream Request Usage Summary === Model: ${requestedModel}, Usage: ${JSON.stringify(responseBody.usage)}`
        )
      }

      response.accountId = accountId
      return response
    } catch (error) {
      logger.error(
        `❌ Claude relay request failed for key: ${apiKeyData.name || apiKeyData.id}:`,
        error.message
      )
      throw error
    } finally {
      if (bodyStoreIdNonStream !== null) {
        this.bodyStore.delete(bodyStoreIdNonStream)
      }
      if (queueLockAcquired && queueRequestId && selectedAccountId) {
        try {
          await userMessageQueueService.releaseQueueLock(selectedAccountId, queueRequestId)
          logger.debug(
            `📬 User message queue lock released in finally for account ${selectedAccountId}, requestId: ${queueRequestId}`
          )
        } catch (releaseError) {
          logger.error(
            `❌ Failed to release user message queue lock for account ${selectedAccountId}:`,
            releaseError.message
          )
        }
      }
    }
  }

  /**
   * 纯透传请求体处理（零拷贝快路径 + 浅层 Copy-on-Write）：
   * 1. 仅移除 system 中的 x-anthropic-billing-header 元素，避免多客户端 cch= 标签破坏共享账号服务端缓存
   * 2. 当账号启用 useUnifiedClientId 时，仅在 metadata.user_id 实际变化时浅拷贝替换 device_id
   * 其余所有字段（system、messages、tools、tool_choice、thinking、output_config、cache_control 含 ttl、max_tokens 等）100% 原样透传！
   */
  _processRequestBody(body, account = null) {
    if (!body || typeof body !== 'object') {
      return body
    }

    let nextBody = this._removeBillingHeaderFromSystem(body)

    if (account && account.useUnifiedClientId === 'true' && account.unifiedClientId) {
      nextBody = this._replaceClientId(nextBody, account.unifiedClientId)
    }

    return nextBody
  }

  // 🔄 替换请求中的客户端标识（仅在 user_id 实际变化时执行浅层 Copy-on-Write）
  _replaceClientId(body, unifiedClientId) {
    if (!body?.metadata?.user_id || !unifiedClientId) {
      return body
    }

    const parsed = metadataUserIdHelper.parse(body.metadata.user_id)
    if (!parsed) {
      return body
    }

    const nextUserId = metadataUserIdHelper.build({
      ...parsed,
      deviceId: unifiedClientId
    })

    if (nextUserId === body.metadata.user_id) {
      return body
    }

    logger.info(`🔄 Replaced client ID with unified ID: ${nextUserId}`)
    return {
      ...body,
      metadata: {
        ...body.metadata,
        user_id: nextUserId
      }
    }
  }

  // 🧹 仅移除 system 中的 x-anthropic-billing-header 元素（Copy-on-Write：未命中时零拷贝原样返回）
  _removeBillingHeaderFromSystem(body) {
    if (!body || typeof body !== 'object' || !body.system) {
      return body
    }

    const isBillingText = (text) =>
      typeof text === 'string' && text.trim().startsWith('x-anthropic-billing-header')

    if (typeof body.system === 'string') {
      if (!isBillingText(body.system)) {
        return body
      }
      logger.debug('🧹 Removed billing header from string system prompt')
      const { system: _removed, ...rest } = body
      return rest
    }

    if (Array.isArray(body.system)) {
      let hasBilling = false
      for (let i = 0; i < body.system.length; i++) {
        const item = body.system[i]
        if (item && item.type === 'text' && isBillingText(item.text)) {
          hasBilling = true
          break
        }
      }
      if (!hasBilling) {
        return body
      }

      const filteredSystem = body.system.filter(
        (item) => !(item && item.type === 'text' && isBillingText(item.text))
      )
      logger.debug(
        `🧹 Removed ${body.system.length - filteredSystem.length} billing header element(s) from system array`
      )
      if (filteredSystem.length === 0) {
        const { system: _removed, ...rest } = body
        return rest
      }
      return {
        ...body,
        system: filteredSystem
      }
    }

    return body
  }

  async _getProxyAgent(accountId, account = null) {
    try {
      const accountData = account || (await claudeAccountService.getAccount(accountId))

      if (!accountData || !accountData.proxy) {
        logger.debug('🌐 No proxy configured for Claude account')
        return null
      }

      const proxyAgent = ProxyHelper.createProxyAgent(accountData.proxy)
      if (proxyAgent) {
        logger.info(
          `🌐 Using proxy for Claude request: ${ProxyHelper.getProxyDescription(accountData.proxy)}`
        )
      }
      return proxyAgent
    } catch (error) {
      logger.warn('⚠️ Failed to create proxy agent:', error)
      return null
    }
  }

  _filterClientHeaders(clientHeaders) {
    return filterForClaude(clientHeaders)
  }

  /**
   * 准备上游请求头与请求体字符串：
   * - 过滤 hop-by-hop / CDN 头
   * - 应用多用户 OAuth metadata.user_id 账号 UUID 对齐与客户端自带 Stainless 指纹持久化
   * - 挂载 Authorization: Bearer ${accessToken}
   * - 保留客户端 anthropic-version（缺省回退 this.apiVersion / '2023-06-01'）
   * - 通过 mergeBetaHeaders('oauth-2025-04-20', clientBetaHeader) 合并客户端全部 beta 标志且零删减
   * - 保留客户端 User-Agent（或启用 useUnifiedUserAgent 时使用统一 UA，仅在客户端未发送 UA 时回退默认值）
   * - 强制 accept-encoding: identity
   */
  async _prepareRequestHeadersAndPayload(
    body,
    clientHeaders,
    accountId,
    accessToken,
    options = {}
  ) {
    const { account, accountType, sessionHash, requestOptions = {}, isStream = false } = options

    const unifiedUA = await this.captureAndGetUnifiedUserAgent(clientHeaders, account)
    const filteredHeaders = this._filterClientHeaders(clientHeaders)

    const fastOutboundBuffer = Buffer.isBuffer(requestOptions.fastOutboundBuffer)
      ? requestOptions.fastOutboundBuffer
      : null

    const extensionResult = this._applyRequestIdentityTransform(
      fastOutboundBuffer ? null : body,
      filteredHeaders,
      {
        account,
        accountId,
        accountType,
        sessionHash,
        clientHeaders,
        requestOptions,
        isStream
      }
    )

    if (extensionResult.abortResponse) {
      return { abortResponse: extensionResult.abortResponse }
    }

    const requestPayload = extensionResult.body
    const transformedHeaders = extensionResult.headers || {}
    const identityModified = !fastOutboundBuffer && requestPayload !== body
    const bodyModified = Boolean(requestOptions.bodyModified) || identityModified

    const storedEntry = requestOptions.bodyStoreId
      ? this.bodyStore.get(requestOptions.bodyStoreId)
      : null

    let bodyBuffer = null
    let bodyString = null

    if (fastOutboundBuffer) {
      // Zero-parse / zero-stringify envelope Buffer fast path (direct rawBody or byte-spliced user_id)
      bodyBuffer = fastOutboundBuffer
    } else if (!bodyModified && Buffer.isBuffer(requestOptions.rawBody)) {
      // Zero-copy fast path: zero JSON.stringify and zero Buffer.byteLength UTF-8 scan
      bodyBuffer = requestOptions.rawBody
    } else if (!identityModified && Buffer.isBuffer(storedEntry)) {
      bodyBuffer = storedEntry
    } else if (!identityModified && typeof storedEntry === 'string') {
      bodyString = storedEntry
      bodyBuffer = Buffer.from(storedEntry, 'utf8')
    } else {
      const serialized = JSON.stringify(requestPayload)
      bodyString = serialized
      bodyBuffer = Buffer.from(serialized, 'utf8')
    }

    if (requestOptions.bodyStoreId && !storedEntry) {
      const retryBuffer = !identityModified
        ? bodyBuffer
        : !requestOptions.bodyModified && Buffer.isBuffer(requestOptions.rawBody)
          ? requestOptions.rawBody
          : Buffer.from(JSON.stringify(body), 'utf8')
      this.bodyStore.set(requestOptions.bodyStoreId, retryBuffer)
    }

    const contentLength = bodyBuffer.length

    const clientAnthropicVersion = this._getHeaderValueCaseInsensitive(
      clientHeaders,
      'anthropic-version'
    )
    const clientBetaHeader = this._getHeaderValueCaseInsensitive(clientHeaders, 'anthropic-beta')
    const clientUserAgent = this._getHeaderValueCaseInsensitive(clientHeaders, 'user-agent')
    const clientAccept = this._getHeaderValueCaseInsensitive(clientHeaders, 'accept')

    const passthroughHeaders = {}
    const headerKeys = Object.keys(transformedHeaders)
    for (let i = 0; i < headerKeys.length; i++) {
      const key = headerKeys[i]
      if (!MANAGED_UPSTREAM_HEADER_KEYS.has(key.toLowerCase())) {
        passthroughHeaders[key] = transformedHeaders[key]
      }
    }

    const userAgent =
      unifiedUA || clientUserAgent || claudeCodeHeadersService.DEFAULT_CLAUDE_CODE_USER_AGENT
    const anthropicVersion =
      clientAnthropicVersion ||
      this.apiVersion ||
      claudeCodeHeadersService.DEFAULT_ANTHROPIC_VERSION
    const anthropicBeta = claudeCodeHeadersService.mergeBetaHeaders(
      'oauth-2025-04-20',
      clientBetaHeader,
      requestOptions.betaHeader
    )

    const headers = {
      host: 'api.anthropic.com',
      connection: 'keep-alive',
      'content-type': 'application/json',
      'content-length': String(contentLength),
      'accept-encoding': 'identity',
      authorization: `Bearer ${accessToken}`,
      'anthropic-version': anthropicVersion,
      'anthropic-beta': anthropicBeta,
      'User-Agent': userAgent,
      Accept: clientAccept || 'application/json',
      ...passthroughHeaders
    }

    headers['accept-encoding'] = 'identity'

    logger.debug(`🔗 Request User-Agent: ${headers['User-Agent']}`)

    return {
      requestPayload,
      bodyBuffer,
      bodyString,
      bodyModified,
      headers
    }
  }

  _applyRequestIdentityTransform(body, headers, context = {}) {
    const normalizedHeaders = headers && typeof headers === 'object' ? { ...headers } : {}

    try {
      const result = requestIdentityService.transform({
        body,
        headers: normalizedHeaders,
        ...context
      })
      if (!result || typeof result !== 'object') {
        return { body, headers: normalizedHeaders }
      }

      const nextBody = result.body && typeof result.body === 'object' ? result.body : body
      const nextHeaders =
        result.headers && typeof result.headers === 'object' ? result.headers : normalizedHeaders
      const abortResponse =
        result.abortResponse && typeof result.abortResponse === 'object'
          ? result.abortResponse
          : null

      return { body: nextBody, headers: nextHeaders, abortResponse }
    } catch (error) {
      logger.warn('⚠️ 应用请求身份转换失败:', error)
      return { body, headers: normalizedHeaders }
    }
  }

  async _makeClaudeRequest(
    body,
    accessToken,
    proxyAgent,
    clientHeaders,
    accountId,
    onRequest,
    requestOptions = {}
  ) {
    const url = this._parsedApiUrl
    const account = requestOptions.account || (await claudeAccountService.getAccount(accountId))

    const prepared = await this._prepareRequestHeadersAndPayload(
      body,
      clientHeaders,
      accountId,
      accessToken,
      {
        account,
        requestOptions,
        isStream: false
      }
    )

    if (prepared.abortResponse) {
      return prepared.abortResponse
    }

    let { bodyBuffer } = prepared
    const { headers } = prepared
    prepared.bodyBuffer = null
    prepared.bodyString = null

    return new Promise((resolve, reject) => {
      let requestPath = url.pathname
      if (requestOptions.customPath) {
        const baseUrl = new URL('https://api.anthropic.com')
        const customUrl = new URL(requestOptions.customPath, baseUrl)
        requestPath = customUrl.pathname
      }

      const options = {
        hostname: url.hostname,
        port: url.port || 443,
        path: requestPath + (url.search || ''),
        method: 'POST',
        headers,
        agent: proxyAgent || getHttpsAgentForNonStream(),
        timeout: config.requestTimeout || 600000
      }

      const req = https.request(options, (res) => {
        const chunks = []

        res.on('data', (chunk) => {
          chunks.push(chunk)
        })

        res.on('end', () => {
          try {
            const responseData = Buffer.concat(chunks)
            let responseBody = ''

            const contentEncoding = res.headers['content-encoding']
            if (contentEncoding === 'gzip') {
              try {
                responseBody = zlib.gunzipSync(responseData).toString('utf8')
              } catch (unzipError) {
                logger.error('❌ Failed to decompress gzip response:', unzipError)
                responseBody = responseData.toString('utf8')
              }
            } else if (contentEncoding === 'deflate') {
              try {
                responseBody = zlib.inflateSync(responseData).toString('utf8')
              } catch (unzipError) {
                logger.error('❌ Failed to decompress deflate response:', unzipError)
                responseBody = responseData.toString('utf8')
              }
            } else {
              responseBody = responseData.toString('utf8')
            }

            logger.debug(`🔗 Claude API response: ${res.statusCode}`)

            resolve({
              statusCode: res.statusCode,
              headers: res.headers,
              body: responseBody
            })
          } catch (error) {
            logger.error(`❌ Failed to parse Claude API response (Account: ${accountId}):`, error)
            reject(error)
          }
        })
      })

      if (onRequest && typeof onRequest === 'function') {
        onRequest(req)
      }

      req.on('error', async (error) => {
        logger.error(`❌ Claude API request error (Account: ${accountId}):`, error.message, {
          code: error.code,
          errno: error.errno,
          syscall: error.syscall,
          address: error.address,
          port: error.port
        })

        let errorMessage = 'Upstream request failed'
        if (error.code === 'ECONNRESET') {
          errorMessage = 'Connection reset by Claude API server'
        } else if (error.code === 'ENOTFOUND') {
          errorMessage = 'Unable to resolve Claude API hostname'
        } else if (error.code === 'ECONNREFUSED') {
          errorMessage = 'Connection refused by Claude API server'
        } else if (error.code === 'ETIMEDOUT') {
          errorMessage = 'Connection timed out to Claude API server'
          await this._handleServerError(accountId, 504, null, 'Network')
        }

        reject(new Error(errorMessage))
      })

      req.on('timeout', async () => {
        req.destroy()
        logger.error(`❌ Claude API request timeout (Account: ${accountId})`)
        await this._handleServerError(accountId, 504, null, 'Request')
        reject(new Error('Request timeout'))
      })

      req.write(bodyBuffer)
      bodyBuffer = null
      requestOptions.rawBody = null
      requestOptions.fastOutboundBuffer = null
      if (requestOptions.clientRequest) {
        requestOptions.clientRequest.rawBody = null
      }
      req.end()
    })
  }

  // 🌊 处理流式响应（原生块直写 + 被动捕获 usage 数据）
  async relayStreamRequestWithUsageCapture(
    requestBody,
    apiKeyData,
    responseStream,
    clientHeaders,
    usageCallback,
    streamTransformer = null,
    options = {}
  ) {
    let queueLockAcquired = false
    let queueRequestId = null
    let selectedAccountId = null
    let bodyStoreId = null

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

      logger.debug('🔍 [Stream] API Key data received:', {
        apiKeyName: apiKeyData.name,
        enableModelRestriction: apiKeyData.enableModelRestriction,
        restrictedModels: apiKeyData.restrictedModels,
        requestedModel
      })

      const requestModelFamily = getRateLimitModelFamily(requestedModel)
      const isOpusModelRequest = requestModelFamily === 'opus'

      const rawBodyCandidate = Buffer.isBuffer(options.rawBody)
        ? options.rawBody
        : Buffer.isBuffer(clientReq?.rawBody)
          ? clientReq.rawBody
          : null

      const sessionHash =
        options.sessionHash !== undefined
          ? options.sessionHash
          : hasUnparsedEnvelope
            ? sessionHelper.generateSessionHashFromEnvelope(envelope, rawBodyCandidate, getBody)
            : sessionHelper.generateSessionHash(getBody())

      let accountSelection
      if (options.accountId) {
        accountSelection = {
          accountId: options.accountId,
          accountType: options.accountType || 'claude-official'
        }
      } else {
        try {
          accountSelection = await unifiedClaudeScheduler.selectAccountForApiKey(
            apiKeyData,
            sessionHash,
            requestedModel
          )
        } catch (error) {
          if (error.code === 'CLAUDE_DEDICATED_RATE_LIMITED') {
            const limitMessage = this._buildStandardRateLimitMessage(error.rateLimitEndAt)
            if (!responseStream.headersSent) {
              responseStream.status(403)
              responseStream.setHeader('Content-Type', 'application/json')
            }
            responseStream.write(
              JSON.stringify({
                error: 'upstream_rate_limited',
                message: limitMessage
              })
            )
            responseStream.end()
            return
          }
          if (error.code === 'CLAUDE_DEDICATED_UNAVAILABLE') {
            logger.warn(
              `🚫 [Stream] Dedicated account ${error.accountId} is unavailable (${error.reason}) for API key ${apiKeyData.name}, returning 503`
            )
            if (!responseStream.headersSent) {
              responseStream.status(503)
              responseStream.setHeader('Content-Type', 'application/json')
            }
            responseStream.write(
              JSON.stringify({
                error: 'dedicated_account_unavailable',
                message: `该 API Key 绑定的专属账号当前不可用（${error.reason}），请稍后重试。`
              })
            )
            responseStream.end()
            return
          }
          throw error
        }
      }

      const { accountId, accountType } = accountSelection
      selectedAccountId = accountId

      let account = await claudeAccountService.getAccount(accountId)

      const accountMaxConcurrency = account ? parseInt(account.maxConcurrency || '0', 10) : 0
      const isQueueEnabled =
        accountMaxConcurrency > 0 ||
        (typeof userMessageQueueService.isEnabled === 'function'
          ? await userMessageQueueService.isEnabled()
          : true)

      if (isQueueEnabled && userMessageQueueService.isUserMessageRequest(getBody())) {
        if (!accountId || accountId === '') {
          logger.error('❌ accountId missing for queue lock in relayStreamRequestWithUsageCapture')
          throw new Error('accountId missing for queue lock')
        }
        const accountConfig = account
          ? { maxConcurrency: parseInt(account.maxConcurrency || '0', 10) }
          : null
        const queueResult = await userMessageQueueService.acquireQueueLock(
          accountId,
          null,
          null,
          accountConfig
        )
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
            `📬 User message queue ${errorType} for account ${accountId} (stream), key: ${apiKeyData.name}`,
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
          const errorEvent = `event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: {
              type: errorType,
              code: errorCode,
              message: errorMessage
            }
          })}\n\n`
          responseStream.write(errorEvent)
          responseStream.write('data: [DONE]\n\n')
          responseStream.end()
          return
        }
        if (queueResult.acquired && !queueResult.skipped) {
          queueLockAcquired = true
          queueRequestId = queueResult.requestId
          logger.debug(
            `📬 User message queue lock acquired for account ${accountId} (stream), requestId: ${queueRequestId}`
          )
        }
      }

      logger.debug(
        `📡 Processing streaming API request with usage capture for key: ${apiKeyData.name || apiKeyData.id}, account: ${accountId} (${accountType})${sessionHash ? `, session: ${sessionHash}` : ''}`
      )

      if (isOpusModelRequest && account?.opusRateLimitEndAt) {
        await claudeAccountService.clearExpiredOpusRateLimit(accountId)
        account = await claudeAccountService.getAccount(accountId)
      }

      const isDedicatedOfficialAccount =
        accountType === 'claude-official' &&
        apiKeyData.claudeAccountId &&
        !apiKeyData.claudeAccountId.startsWith('group:') &&
        apiKeyData.claudeAccountId === accountId

      let opusRateLimitActive = false
      if (isOpusModelRequest) {
        opusRateLimitActive = await claudeAccountService.isAccountOpusRateLimited(accountId)
      }

      if (isOpusModelRequest && isDedicatedOfficialAccount && opusRateLimitActive) {
        const limitMessage = this._buildOpusLimitMessage(account?.opusRateLimitEndAt)
        if (!responseStream.headersSent) {
          responseStream.status(403)
          responseStream.setHeader('Content-Type', 'application/json')
        }
        responseStream.write(
          JSON.stringify({
            error: 'opus_weekly_limit',
            message: limitMessage
          })
        )
        responseStream.end()
        return
      }

      const accessToken = await claudeAccountService.getValidAccessToken(accountId)

      let rawBody = rawBodyCandidate
      const fastPayloadStream =
        hasUnparsedEnvelope && rawBody
          ? this._tryFastEnvelopePayload(rawBody, envelope, account, accountId)
          : null

      let processedBody = null
      let bodyModified = false
      bodyStoreId = ++this._bodyStoreIdCounter

      if (fastPayloadStream) {
        this.bodyStore.set(bodyStoreId, fastPayloadStream.retryBuffer)
      } else {
        const parsedReqBody = getBody()
        processedBody = this._processRequestBody(parsedReqBody, account)
        bodyModified = processedBody !== parsedReqBody
        if (!bodyModified && rawBody) {
          this.bodyStore.set(bodyStoreId, rawBody)
        }
      }

      const proxyAgent = await this._getProxyAgent(accountId, account)
      const streamOptions = {
        ...options,
        account,
        bodyStoreId,
        bodyModified,
        rawBody,
        fastOutboundBuffer: fastPayloadStream ? fastPayloadStream.outboundBuffer : null,
        requestedModel
      }
      rawBody = null

      await this._makeClaudeStreamRequestWithUsageCapture(
        processedBody,
        accessToken,
        proxyAgent,
        clientHeaders,
        responseStream,
        (usageData) => {
          if (usageCallback && typeof usageCallback === 'function') {
            usageCallback({ ...usageData, accountId })
          }
        },
        accountId,
        accountType,
        sessionHash,
        streamTransformer,
        streamOptions,
        isDedicatedOfficialAccount,
        async () => {
          if (queueLockAcquired && queueRequestId && selectedAccountId) {
            try {
              await userMessageQueueService.releaseQueueLock(selectedAccountId, queueRequestId)
              queueLockAcquired = false
              logger.debug(
                `📬 User message queue lock released early for stream account ${selectedAccountId}, requestId: ${queueRequestId}`
              )
            } catch (releaseError) {
              logger.error(
                `❌ Failed to release user message queue lock early for stream account ${selectedAccountId}:`,
                releaseError.message
              )
            }
          }
        }
      )
    } catch (error) {
      if (error.message === 'Client disconnected') {
        logger.info('🔌 Claude stream relay ended: Client disconnected')
      } else {
        logger.error('❌ Claude stream relay with usage capture failed:', error)
      }
      throw error
    } finally {
      if (bodyStoreId !== null) {
        this.bodyStore.delete(bodyStoreId)
      }
      if (queueLockAcquired && queueRequestId && selectedAccountId) {
        try {
          await userMessageQueueService.releaseQueueLock(selectedAccountId, queueRequestId)
          logger.debug(
            `📬 User message queue lock released in finally for stream account ${selectedAccountId}, requestId: ${queueRequestId}`
          )
        } catch (releaseError) {
          logger.error(
            `❌ Failed to release user message queue lock for stream account ${selectedAccountId}:`,
            releaseError.message
          )
        }
      }
    }
  }

  // 🌊 发送流式请求到 Anthropic API（HTTP 200 原生 chunk 直写客户端 + 并行轻量行缓冲被动解析 usage）
  async _makeClaudeStreamRequestWithUsageCapture(
    body,
    accessToken,
    proxyAgent,
    clientHeaders,
    responseStream,
    usageCallback,
    accountId,
    accountType,
    sessionHash,
    streamTransformer = null,
    requestOptions = {},
    isDedicatedOfficialAccount = false,
    onResponseStart = null,
    retryCount = 0
  ) {
    const maxRetries = 2
    const account = requestOptions.account || (await claudeAccountService.getAccount(accountId))

    const effectiveModel =
      requestOptions.requestedModel !== undefined ? requestOptions.requestedModel : body?.model
    const requestModelFamily = getRateLimitModelFamily(effectiveModel)
    const isOpusModelRequest = requestModelFamily === 'opus'
    const requestedModel = effectiveModel || 'unknown'
    const isAgentViewAuxiliaryRequest = this._isAgentViewAuxiliaryRequest(
      body,
      clientHeaders,
      requestOptions.clientRequest
    )

    const prepared = await this._prepareRequestHeadersAndPayload(
      body,
      clientHeaders,
      accountId,
      accessToken,
      {
        account,
        accountType,
        sessionHash,
        requestOptions,
        isStream: true
      }
    )

    if (prepared.abortResponse) {
      return prepared.abortResponse
    }

    let { bodyBuffer } = prepared
    const { headers } = prepared
    prepared.bodyBuffer = null
    prepared.bodyString = null
    prepared.requestPayload = null

    return new Promise((resolve, reject) => {
      let activeDataSource = null
      let activeCleanupBackpressure = null
      const url = this._parsedApiUrl
      const options = {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + (url.search || ''),
        method: 'POST',
        headers,
        agent: proxyAgent || getHttpsAgentForStream(),
        timeout: config.requestTimeout || 600000
      }

      const req = https.request(options, async (res) => {
        logger.debug(`🌊 Claude stream response status: ${res.statusCode}`)

        if (res.statusCode !== 200) {
          if (res.statusCode === 429) {
            const bodyChunks429 = []
            await new Promise((resolveBody) => {
              res.on('data', (chunk) => bodyChunks429.push(chunk))
              res.on('end', resolveBody)
              res.on('error', resolveBody)
            })
            const errorBody429 = Buffer.concat(bodyChunks429).toString('utf8')

            if (this._isExtraUsageRequired429(res.statusCode, errorBody429)) {
              logger.info(
                `💰 [Stream] "Extra usage required" 429 for account ${accountId}, skipping rate limit marking`
              )
              logger.error(
                `❌ Claude API returned error status: 429 | Account: ${account?.name || accountId}`
              )
              logger.error(
                `❌ Claude API error response (Account: ${account?.name || accountId}):`,
                errorBody429
              )
              if (isStreamWritable(responseStream)) {
                let errorMessage = 'Claude API error: 429'
                try {
                  const parsedError = JSON.parse(errorBody429)
                  if (parsedError.error?.message) {
                    errorMessage = parsedError.error.message
                  } else if (parsedError.message) {
                    errorMessage = parsedError.message
                  }
                } catch {
                  // keep default message
                }
                if (streamTransformer) {
                  responseStream.write(
                    `data: ${JSON.stringify({ type: 'error', error: errorMessage })}\n\n`
                  )
                } else {
                  responseStream.write('event: error\n')
                  responseStream.write(
                    `data: ${JSON.stringify({
                      error: 'Claude API error',
                      status: 429,
                      details: errorBody429,
                      timestamp: new Date().toISOString()
                    })}\n\n`
                  )
                }
                responseStream.end()
              }
              reject(new Error('Claude API error: 429'))
              return
            }

            const rateLimitReset = this._resolveRateLimitReset(
              res.headers,
              requestModelFamily,
              '[Stream]'
            )
            const parsedResetTimestamp = rateLimitReset.resetTimestamp ?? NaN

            if (requestModelFamily) {
              if (!Number.isNaN(parsedResetTimestamp)) {
                await claudeAccountService.markAccountModelRateLimited(
                  accountId,
                  requestModelFamily,
                  parsedResetTimestamp
                )
                logger.warn(
                  `🚫 [Stream] Account ${accountId} hit ${requestModelFamily} limit, resets at ${new Date(parsedResetTimestamp * 1000).toISOString()}`
                )
              }

              if (isOpusModelRequest && isDedicatedOfficialAccount) {
                const limitMessage = this._buildOpusLimitMessage(parsedResetTimestamp)
                if (!responseStream.headersSent) {
                  responseStream.status(403)
                  responseStream.setHeader('Content-Type', 'application/json')
                }
                responseStream.write(
                  JSON.stringify({
                    error: 'opus_weekly_limit',
                    message: limitMessage
                  })
                )
                responseStream.end()
                resolve()
                return
              }
            } else {
              const rateLimitResetTimestamp = Number.isNaN(parsedResetTimestamp)
                ? null
                : parsedResetTimestamp
              if (isAgentViewAuxiliaryRequest) {
                logger.warn(
                  `🚫 [Stream] Agent View auxiliary request hit 429 for account ${accountId}; skipping account-level rate-limit marking`
                )
              } else if (!rateLimitResetTimestamp) {
                logger.warn(
                  `⚠️ [Stream] 429 without reset header for account ${accountId}, skipping rate limit marking`
                )
              } else {
                await unifiedClaudeScheduler.markAccountRateLimited(
                  accountId,
                  accountType,
                  sessionHash,
                  rateLimitResetTimestamp
                )
                await upstreamErrorHelper
                  .markTempUnavailable(
                    accountId,
                    accountType,
                    429,
                    upstreamErrorHelper.parseRetryAfter(res.headers)
                  )
                  .catch(() => {})
                logger.warn(`🚫 [Stream] Rate limit detected for account ${accountId}, status 429`)
              }

              if (
                isDedicatedOfficialAccount &&
                !isAgentViewAuxiliaryRequest &&
                rateLimitResetTimestamp
              ) {
                const limitMessage = this._buildStandardRateLimitMessage(
                  rateLimitResetTimestamp || account?.rateLimitEndAt
                )
                if (!responseStream.headersSent) {
                  responseStream.status(403)
                  responseStream.setHeader('Content-Type', 'application/json')
                }
                responseStream.write(
                  JSON.stringify({
                    error: 'upstream_rate_limited',
                    message: limitMessage
                  })
                )
                responseStream.end()
                resolve()
                return
              }
            }

            logger.error(
              `❌ Claude API returned error status: 429 | Account: ${account?.name || accountId}`
            )
            logger.error(
              `❌ Claude API error response (Account: ${account?.name || accountId}):`,
              errorBody429
            )
            if (isStreamWritable(responseStream)) {
              let errorMessage = 'Claude API error: 429'
              try {
                const parsedError = JSON.parse(errorBody429)
                if (parsedError.error?.message) {
                  errorMessage = parsedError.error.message
                } else if (parsedError.message) {
                  errorMessage = parsedError.message
                }
              } catch {
                // keep default message
              }
              if (streamTransformer) {
                responseStream.write(
                  `data: ${JSON.stringify({ type: 'error', error: errorMessage })}\n\n`
                )
              } else {
                responseStream.write('event: error\n')
                responseStream.write(
                  `data: ${JSON.stringify({
                    error: 'Claude API error',
                    status: 429,
                    details: errorBody429,
                    timestamp: new Date().toISOString()
                  })}\n\n`
                )
              }
              responseStream.end()
            }
            reject(new Error('Claude API error: 429'))
            return
          }

          if (res.statusCode === 403) {
            const canRetry =
              this._shouldRetryOn403(accountType) &&
              retryCount < maxRetries &&
              !responseStream.headersSent

            if (canRetry) {
              logger.warn(
                `🔄 [Stream] 403 error for account ${accountId}, retry ${retryCount + 1}/${maxRetries} after 2s`
              )
              res.resume()
              req.destroy()

              await this._sleep(2000)

              try {
                if (
                  !requestOptions.bodyStoreId ||
                  !this.bodyStore.has(requestOptions.bodyStoreId)
                ) {
                  throw new Error('403 retry requires valid bodyStoreId')
                }
                let retryBody
                try {
                  const storedRetry = this.bodyStore.get(requestOptions.bodyStoreId)
                  retryBody = JSON.parse(
                    Buffer.isBuffer(storedRetry) ? storedRetry.toString('utf8') : storedRetry
                  )
                } catch (parseError) {
                  logger.error(`❌ Failed to parse body for 403 retry: ${parseError.message}`)
                  throw new Error(`403 retry body parse failed: ${parseError.message}`)
                }
                const retryResult = await this._makeClaudeStreamRequestWithUsageCapture(
                  retryBody,
                  accessToken,
                  proxyAgent,
                  clientHeaders,
                  responseStream,
                  usageCallback,
                  accountId,
                  accountType,
                  sessionHash,
                  streamTransformer,
                  requestOptions,
                  isDedicatedOfficialAccount,
                  onResponseStart,
                  retryCount + 1
                )
                resolve(retryResult)
              } catch (retryError) {
                reject(retryError)
              }
              return
            }
          }

          logger.error(
            `❌ Claude API returned error status: ${res.statusCode} | Account: ${account?.name || accountId}`
          )
          const errorChunks = []
          res.on('data', (chunk) => {
            errorChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
          })

          res.on('end', async () => {
            const errorData = Buffer.concat(errorChunks).toString('utf8')
            logger.error(
              `❌ Claude API error response (Account: ${account?.name || accountId}):`,
              errorData
            )

            try {
              if (res.statusCode === 401) {
                logger.warn(
                  `🔐 [Stream] Unauthorized error (401) detected for account ${accountId}`
                )
                await this.recordUnauthorizedError(accountId)
                const errorCount = await this.getUnauthorizedErrorCount(accountId)
                logger.info(
                  `🔐 [Stream] Account ${accountId} has ${errorCount} consecutive 401 errors in the last 5 minutes`
                )
                if (errorCount >= 1) {
                  logger.error(
                    `❌ [Stream] Account ${accountId} encountered 401 error (${errorCount} errors), temporarily pausing`
                  )
                }
                await upstreamErrorHelper
                  .markTempUnavailable(accountId, accountType, 401)
                  .catch(() => {})
                if (sessionHash) {
                  await unifiedClaudeScheduler.clearSessionMapping(sessionHash).catch(() => {})
                }
              } else if (this._isOrganizationDisabledError(res.statusCode, errorData)) {
                logger.error(
                  `🚫 [Stream] Organization disabled/banned error (${res.statusCode}) detected for account ${accountId}, marking as blocked`
                )
                await unifiedClaudeScheduler
                  .markAccountBlocked(accountId, accountType, sessionHash)
                  .catch((markError) => {
                    logger.error(
                      `❌ [Stream] Failed to mark account ${accountId} as blocked:`,
                      markError
                    )
                  })
              } else if (res.statusCode === 403) {
                logger.error(
                  `🚫 [Stream] Forbidden error (403) detected for account ${accountId}${retryCount > 0 ? ` after ${retryCount} retries` : ''}, temporarily pausing`
                )
                await upstreamErrorHelper
                  .markTempUnavailable(accountId, accountType, 403)
                  .catch(() => {})
                if (sessionHash) {
                  await unifiedClaudeScheduler.clearSessionMapping(sessionHash).catch(() => {})
                }
              } else if (res.statusCode === 529) {
                logger.warn(`🚫 [Stream] Overload error (529) detected for account ${accountId}`)
                if (config.claude?.overloadHandling?.enabled > 0) {
                  try {
                    await claudeAccountService.markAccountOverloaded(accountId)
                    logger.info(
                      `🚫 [Stream] Account ${accountId} marked as overloaded for ${config.claude.overloadHandling.enabled} minutes`
                    )
                  } catch (overloadError) {
                    logger.error(
                      `❌ [Stream] Failed to mark account as overloaded: ${accountId}`,
                      overloadError
                    )
                  }
                } else {
                  logger.info(
                    '🚫 [Stream] 529 error handling is disabled, skipping account overload marking'
                  )
                }
                await upstreamErrorHelper
                  .markTempUnavailable(accountId, accountType, 529)
                  .catch(() => {})
              } else if (res.statusCode >= 500 && res.statusCode < 600) {
                logger.warn(
                  `🔥 [Stream] Server error (${res.statusCode}) detected for account ${accountId}`
                )
                await this._handleServerError(accountId, res.statusCode, sessionHash, '[Stream]')
              }
            } catch (errHandlerError) {
              logger.error('❌ Error in stream error handler:', errHandlerError)
            }

            if (isStreamWritable(responseStream)) {
              let errorMessage = `Claude API error: ${res.statusCode}`
              try {
                const parsedError = JSON.parse(errorData)
                if (parsedError.error?.message) {
                  errorMessage = parsedError.error.message
                } else if (parsedError.message) {
                  errorMessage = parsedError.message
                }
              } catch {
                // keep default message
              }

              if (streamTransformer) {
                responseStream.write(
                  `data: ${JSON.stringify({ type: 'error', error: errorMessage })}\n\n`
                )
              } else {
                responseStream.write('event: error\n')
                responseStream.write(
                  `data: ${JSON.stringify({
                    error: 'Claude API error',
                    status: res.statusCode,
                    details: errorData,
                    timestamp: new Date().toISOString()
                  })}\n\n`
                )
              }
              responseStream.end()
            }
            reject(new Error(`Claude API error: ${res.statusCode}`))
          })
          return
        }

        // Release multi-MB request body from bodyStore IMMEDIATELY upon HTTP 200 (403 retry can no longer occur)
        if (requestOptions.bodyStoreId) {
          this.bodyStore.delete(requestOptions.bodyStoreId)
        }

        if (onResponseStart && typeof onResponseStart === 'function') {
          try {
            await onResponseStart()
          } catch (callbackError) {
            logger.error('❌ Error in onResponseStart callback:', callbackError.message)
          }
        }

        let buffer = ''
        const decoder = new StringDecoder('utf8')
        const allUsageData = []
        let currentUsageData = {}
        let rateLimitDetected = false

        const parseSseLine = (rawLine) => {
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
              if (
                currentUsageData.input_tokens !== undefined &&
                currentUsageData.output_tokens !== undefined
              ) {
                allUsageData.push({ ...currentUsageData })
                currentUsageData = {}
              }

              currentUsageData.input_tokens = data.message.usage.input_tokens || 0
              currentUsageData.cache_creation_input_tokens =
                data.message.usage.cache_creation_input_tokens || 0
              currentUsageData.cache_read_input_tokens =
                data.message.usage.cache_read_input_tokens || 0
              currentUsageData.model = data.message.model
              if (typeof data.message.usage.speed === 'string' && data.message.usage.speed.trim()) {
                currentUsageData.speed = data.message.usage.speed.trim().toLowerCase()
              }

              if (
                data.message.usage.cache_creation &&
                typeof data.message.usage.cache_creation === 'object'
              ) {
                currentUsageData.cache_creation = {
                  ephemeral_5m_input_tokens:
                    data.message.usage.cache_creation.ephemeral_5m_input_tokens || 0,
                  ephemeral_1h_input_tokens:
                    data.message.usage.cache_creation.ephemeral_1h_input_tokens || 0
                }
              }
            }

            if (data.type === 'message_delta' && data.usage) {
              if (data.usage.output_tokens !== undefined) {
                currentUsageData.output_tokens = data.usage.output_tokens || 0
              }
              if (data.usage.input_tokens !== undefined) {
                currentUsageData.input_tokens = data.usage.input_tokens || 0
              }
              if (data.usage.cache_creation_input_tokens !== undefined) {
                currentUsageData.cache_creation_input_tokens =
                  data.usage.cache_creation_input_tokens || 0
              }
              if (data.usage.cache_read_input_tokens !== undefined) {
                currentUsageData.cache_read_input_tokens = data.usage.cache_read_input_tokens || 0
              }
              if (typeof data.usage.speed === 'string' && data.usage.speed.trim()) {
                currentUsageData.speed = data.usage.speed.trim().toLowerCase()
              }
              if (data.usage.cache_creation && typeof data.usage.cache_creation === 'object') {
                currentUsageData.cache_creation = {
                  ephemeral_5m_input_tokens:
                    data.usage.cache_creation.ephemeral_5m_input_tokens || 0,
                  ephemeral_1h_input_tokens:
                    data.usage.cache_creation.ephemeral_1h_input_tokens || 0
                }
              }

              if (
                currentUsageData.input_tokens !== undefined &&
                currentUsageData.output_tokens !== undefined
              ) {
                allUsageData.push({ ...currentUsageData })
                currentUsageData = {}
              }
            }

            if (
              data.type === 'error' &&
              data.error &&
              typeof data.error.message === 'string' &&
              data.error.message.toLowerCase().includes("exceed your account's rate limit")
            ) {
              rateLimitDetected = true
              logger.warn(`🚫 Rate limit detected in stream for account ${accountId}`)
            }
          } catch {
            logger.debug('🔍 SSE line not JSON or no usage data:', line.slice(0, 100))
          }
        }

        const upstreamEncoding = res.headers['content-encoding']
        let dataSource = res
        let upstreamPaused = false
        const handleStreamDrain = () => {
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
              responseStream.once('drain', handleStreamDrain)
            }
          }
          return canContinue
        }
        const cleanupBackpressure = () => {
          upstreamPaused = false
          if (responseStream && typeof responseStream.removeListener === 'function') {
            responseStream.removeListener('drain', handleStreamDrain)
          }
        }

        if (upstreamEncoding === 'gzip') {
          dataSource = res.pipe(zlib.createGunzip())
          dataSource.on('error', (err) => {
            cleanupBackpressure()
            logger.error('❌ Gzip decompression error in stream:', err.message)
            if (isStreamWritable(responseStream)) {
              responseStream.end()
            }
          })
        } else if (upstreamEncoding === 'deflate') {
          dataSource = res.pipe(zlib.createInflate())
          dataSource.on('error', (err) => {
            cleanupBackpressure()
            logger.error('❌ Deflate decompression error in stream:', err.message)
            if (isStreamWritable(responseStream)) {
              responseStream.end()
            }
          })
        }

        activeDataSource = dataSource
        activeCleanupBackpressure = cleanupBackpressure

        dataSource.on('data', (chunk) => {
          try {
            // 1. 原生块直写：常规转发（无测试转换器）直接把解压后的原始 chunk 写给客户端，零行切分/重组/重序列化 + 流背压控制
            if (!streamTransformer) {
              if (isStreamWritable(responseStream)) {
                writeStreamChunk(chunk)
              } else {
                logger.warn(
                  `⚠️ [Official] Client disconnected during stream for account: ${accountId}`
                )
              }
            }

            // 2. 并行轻量行缓冲：仅被动解析 data: JSON 行用于 usage 统计与流内错误检测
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
              parseSseLine(lines[i])
            }
          } catch (error) {
            logger.error('❌ Error processing stream data:', error)
            if (isStreamWritable(responseStream)) {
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
        })

        dataSource.on('end', async () => {
          cleanupBackpressure()
          if (typeof responseStream.removeListener === 'function') {
            responseStream.removeListener('close', handleResponseStreamClose)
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
              parseSseLine(buffer)
            }

            if (isStreamWritable(responseStream)) {
              responseStream.end()
              logger.debug(
                `🌊 Stream end called | bytesWritten: ${responseStream.bytesWritten || 'unknown'}`
              )
            } else {
              logger.warn(
                `⚠️ [Official] Client disconnected before stream end | account: ${account?.name || accountId}`
              )
            }
          } catch (error) {
            logger.error('❌ Error processing stream end:', error)
          }

          if (currentUsageData.input_tokens !== undefined) {
            if (currentUsageData.output_tokens === undefined) {
              currentUsageData.output_tokens = 0
            }
            allUsageData.push(currentUsageData)
          }

          if (allUsageData.length === 0) {
            logger.warn(
              '⚠️ Stream completed but no usage data was captured! This indicates a problem with SSE parsing or Claude API response format.'
            )
          } else {
            const totalUsage = allUsageData.reduce(
              (acc, usage) => ({
                input_tokens: (acc.input_tokens || 0) + (usage.input_tokens || 0),
                output_tokens: (acc.output_tokens || 0) + (usage.output_tokens || 0),
                cache_creation_input_tokens:
                  (acc.cache_creation_input_tokens || 0) + (usage.cache_creation_input_tokens || 0),
                cache_read_input_tokens:
                  (acc.cache_read_input_tokens || 0) + (usage.cache_read_input_tokens || 0)
              }),
              {}
            )

            logger.info(
              `📊 === Stream Request Usage Summary === Model: ${requestedModel}, Total Events: ${allUsageData.length}, Usage Data: ${JSON.stringify(allUsageData)}`
            )

            const lastUsageEvent = allUsageData[allUsageData.length - 1]
            const finalUsage = {
              input_tokens: totalUsage.input_tokens,
              output_tokens: totalUsage.output_tokens,
              cache_creation_input_tokens: totalUsage.cache_creation_input_tokens,
              cache_read_input_tokens: totalUsage.cache_read_input_tokens,
              model: lastUsageEvent.model || requestedModel
            }

            if (lastUsageEvent.speed) {
              finalUsage.speed = lastUsageEvent.speed
            }

            let totalEphemeral5m = 0
            let totalEphemeral1h = 0
            allUsageData.forEach((usage) => {
              if (usage.cache_creation && typeof usage.cache_creation === 'object') {
                totalEphemeral5m += usage.cache_creation.ephemeral_5m_input_tokens || 0
                totalEphemeral1h += usage.cache_creation.ephemeral_1h_input_tokens || 0
              }
            })

            if (totalEphemeral5m > 0 || totalEphemeral1h > 0) {
              finalUsage.cache_creation = {
                ephemeral_5m_input_tokens: totalEphemeral5m,
                ephemeral_1h_input_tokens: totalEphemeral1h
              }
            }

            if (usageCallback && typeof usageCallback === 'function') {
              usageCallback(finalUsage)
            }
          }

          const sessionWindowStatus = this._getHeaderValueCaseInsensitive(
            res.headers,
            'anthropic-ratelimit-unified-5h-status'
          )
          if (sessionWindowStatus) {
            logger.info(`📊 Session window status for account ${accountId}: ${sessionWindowStatus}`)
            await claudeAccountService.updateSessionWindowStatus(accountId, sessionWindowStatus)
          }

          if (rateLimitDetected || res.statusCode === 429) {
            const rateLimitReset = this._resolveRateLimitReset(
              res.headers,
              requestModelFamily,
              '[Stream End]'
            )
            const parsedResetTimestamp = rateLimitReset.resetTimestamp ?? NaN

            if (requestModelFamily && !Number.isNaN(parsedResetTimestamp)) {
              await claudeAccountService.markAccountModelRateLimited(
                accountId,
                requestModelFamily,
                parsedResetTimestamp
              )
              logger.warn(
                `🚫 [Stream] Account ${accountId} hit ${requestModelFamily} limit, resets at ${new Date(parsedResetTimestamp * 1000).toISOString()}`
              )
            } else if (isAgentViewAuxiliaryRequest) {
              logger.warn(
                `🚫 [Stream] Agent View auxiliary request hit rate limit at stream end for account ${accountId}; skipping account-level rate-limit marking`
              )
            } else if (Number.isNaN(parsedResetTimestamp)) {
              logger.warn(
                `⚠️ [Stream] Rate limit at stream end without reset header for account ${accountId}, skipping rate limit marking`
              )
            } else {
              logger.info(
                `🕐 Extracted rate limit reset timestamp from stream: ${parsedResetTimestamp} (${new Date(parsedResetTimestamp * 1000).toISOString()})`
              )

              await unifiedClaudeScheduler.markAccountRateLimited(
                accountId,
                accountType,
                sessionHash,
                parsedResetTimestamp
              )
              await upstreamErrorHelper
                .markTempUnavailable(
                  accountId,
                  accountType,
                  429,
                  upstreamErrorHelper.parseRetryAfter(res.headers)
                )
                .catch(() => {})
            }
          } else if (res.statusCode === 200) {
            await this.clearUnauthorizedErrors(accountId)
            await claudeAccountService.clearInternalErrors(accountId)

            const isRateLimited = await unifiedClaudeScheduler.isAccountRateLimited(
              accountId,
              accountType
            )
            if (isRateLimited) {
              await unifiedClaudeScheduler.removeAccountRateLimit(accountId, accountType)
            }

            try {
              const isOverloaded = await claudeAccountService.isAccountOverloaded(accountId)
              if (isOverloaded) {
                await claudeAccountService.removeAccountOverload(accountId)
              }
            } catch (overloadError) {
              logger.error(
                `❌ [Stream] Failed to check/remove overload status for account ${accountId}:`,
                overloadError
              )
            }

            if (clientHeaders && Object.keys(clientHeaders).length > 0) {
              await claudeCodeHeadersService.storeAccountHeaders(accountId, clientHeaders)
            }
          }

          if (requestOptions.bodyStoreId) {
            this.bodyStore.delete(requestOptions.bodyStoreId)
          }
          logger.debug('🌊 Claude stream response with usage capture completed')
          resolve()
        })
      })

      req.on('error', async (error) => {
        logger.error(
          `❌ Claude stream request error (Account: ${account?.name || accountId}):`,
          error.message,
          {
            code: error.code,
            errno: error.errno,
            syscall: error.syscall
          }
        )

        let errorMessage = 'Upstream request failed'
        let statusCode = 500
        if (error.code === 'ECONNRESET') {
          errorMessage = 'Connection reset by Claude API server'
          statusCode = 502
        } else if (error.code === 'ENOTFOUND') {
          errorMessage = 'Unable to resolve Claude API hostname'
          statusCode = 502
        } else if (error.code === 'ECONNREFUSED') {
          errorMessage = 'Connection refused by Claude API server'
          statusCode = 502
        } else if (error.code === 'ETIMEDOUT') {
          errorMessage = 'Connection timed out to Claude API server'
          statusCode = 504
        }

        if (!responseStream.headersSent) {
          const existingConnection = responseStream.getHeader
            ? responseStream.getHeader('Connection')
            : null
          responseStream.writeHead(statusCode, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: existingConnection || 'keep-alive'
          })
        }

        if (isStreamWritable(responseStream)) {
          responseStream.write('event: error\n')
          responseStream.write(
            `data: ${JSON.stringify({
              error: errorMessage,
              code: error.code,
              timestamp: new Date().toISOString()
            })}\n\n`
          )
          responseStream.end()
        }
        if (requestOptions.bodyStoreId) {
          this.bodyStore.delete(requestOptions.bodyStoreId)
        }
        reject(error)
      })

      req.on('timeout', async () => {
        req.destroy()
        logger.error(`❌ Claude stream request timeout | Account: ${account?.name || accountId}`)

        if (!responseStream.headersSent) {
          const existingConnection = responseStream.getHeader
            ? responseStream.getHeader('Connection')
            : null
          responseStream.writeHead(504, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: existingConnection || 'keep-alive'
          })
        }
        if (isStreamWritable(responseStream)) {
          responseStream.write('event: error\n')
          responseStream.write(
            `data: ${JSON.stringify({
              error: 'Request timeout',
              code: 'TIMEOUT',
              timestamp: new Date().toISOString()
            })}\n\n`
          )
          responseStream.end()
        }
        if (requestOptions.bodyStoreId) {
          this.bodyStore.delete(requestOptions.bodyStoreId)
        }
        reject(new Error('Request timeout'))
      })

      const handleResponseStreamClose = () => {
        logger.debug('🔌 Client disconnected, cleaning up stream')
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
        if (!req.destroyed) {
          req.destroy(new Error('Client disconnected'))
        }
      }

      responseStream.on('close', handleResponseStreamClose)

      req.write(bodyBuffer)
      bodyBuffer = null
      body = null
      requestOptions.rawBody = null
      requestOptions.fastOutboundBuffer = null
      if (requestOptions.clientRequest) {
        requestOptions.clientRequest.rawBody = null
      }
      req.end()
    })
  }

  async _handleServerError(
    accountId,
    statusCode,
    sessionHash = null,
    context = '',
    accountType = 'claude-official'
  ) {
    try {
      await claudeAccountService.recordServerError(accountId, statusCode)
      const errorCount = await claudeAccountService.getServerErrorCount(accountId)

      const isTimeout = statusCode === 504
      const threshold = 3
      const prefix = context ? `${context} ` : ''

      logger.warn(
        `⏱️ ${prefix}${isTimeout ? 'Timeout' : 'Server'} error for account ${accountId}, error count: ${errorCount}/${threshold}`
      )

      try {
        await unifiedClaudeScheduler.markAccountTemporarilyUnavailable(
          accountId,
          accountType,
          sessionHash,
          null,
          statusCode
        )
      } catch (markError) {
        logger.error(`❌ Failed to mark account temporarily unavailable: ${accountId}`, markError)
      }

      if (errorCount > threshold) {
        const errorTypeLabel = isTimeout ? 'timeout' : '5xx'
        logger.error(
          `❌ ${prefix}Account ${accountId} exceeded ${errorTypeLabel} error threshold (${errorCount} errors), please investigate upstream stability`
        )
      }
    } catch (handlingError) {
      logger.error(`❌ Failed to handle ${context} server error:`, handlingError)
    }
  }

  async recordUnauthorizedError(accountId) {
    try {
      const key = `claude_account:${accountId}:401_errors`
      await redis.client.incr(key)
      await redis.client.expire(key, 300)
      logger.info(`📝 Recorded 401 error for account ${accountId}`)
    } catch (error) {
      logger.error(`❌ Failed to record 401 error for account ${accountId}:`, error)
    }
  }

  async getUnauthorizedErrorCount(accountId) {
    try {
      const key = `claude_account:${accountId}:401_errors`
      const count = await redis.client.get(key)
      return parseInt(count) || 0
    } catch (error) {
      logger.error(`❌ Failed to get 401 error count for account ${accountId}:`, error)
      return 0
    }
  }

  async clearUnauthorizedErrors(accountId) {
    try {
      const key = `claude_account:${accountId}:401_errors`
      await redis.client.del(key)
      logger.info(`✅ Cleared 401 error count for account ${accountId}`)
    } catch (error) {
      logger.error(`❌ Failed to clear 401 errors for account ${accountId}:`, error)
    }
  }

  async captureAndGetUnifiedUserAgent(clientHeaders, account) {
    if (!account || account.useUnifiedUserAgent !== 'true') {
      return null
    }

    const CACHE_KEY = 'claude_code_user_agent:daily'
    const TTL = 90000
    const LOCAL_CACHE_TTL_MS = 30000

    const clientUA = this._getHeaderValueCaseInsensitive(clientHeaders, 'user-agent')
    const isClientClaudeCodeUA =
      typeof clientUA === 'string' && CLAUDE_CODE_UA_CAPTURE_PATTERN.test(clientUA)
    const now = Date.now()

    if (
      this._unifiedUaCache.value &&
      this._unifiedUaCache.expiresAt > now &&
      (!isClientClaudeCodeUA ||
        !this.compareClaudeCodeVersions(clientUA, this._unifiedUaCache.value))
    ) {
      return this._unifiedUaCache.value
    }

    let cachedUA = await redis.client.get(CACHE_KEY)

    if (isClientClaudeCodeUA) {
      if (!cachedUA) {
        await redis.client.setex(CACHE_KEY, TTL, clientUA)
        logger.info(`📱 Captured unified Claude Code User-Agent: ${clientUA}`)
        cachedUA = clientUA
      } else {
        const shouldUpdate = this.compareClaudeCodeVersions(clientUA, cachedUA)
        if (shouldUpdate) {
          await redis.client.setex(CACHE_KEY, TTL, clientUA)
          logger.info(`🔄 Updated to newer Claude Code User-Agent: ${clientUA} (was: ${cachedUA})`)
          cachedUA = clientUA
        } else {
          await redis.client.expire(CACHE_KEY, TTL)
        }
      }
    }

    if (cachedUA) {
      this._unifiedUaCache = {
        value: cachedUA,
        expiresAt: now + LOCAL_CACHE_TTL_MS
      }
    }

    return cachedUA
  }

  compareClaudeCodeVersions(newUA, cachedUA) {
    try {
      const newVersion = claudeCodeHeadersService.extractVersionFromUserAgent(newUA)
      const cachedVersion = claudeCodeHeadersService.extractVersionFromUserAgent(cachedUA)

      if (!newVersion || !cachedVersion) {
        logger.warn(`⚠️ Unable to parse Claude Code versions: new=${newUA}, cached=${cachedUA}`)
        return true
      }

      const compareResult = claudeCodeHeadersService.compareVersions(newVersion, cachedVersion)
      logger.debug(`🔍 Version comparison: ${newVersion} vs ${cachedVersion} = ${compareResult}`)
      return compareResult > 0
    } catch (error) {
      logger.warn(`⚠️ Error comparing Claude Code versions, defaulting to update: ${error.message}`)
      return true
    }
  }

  compareSemanticVersions(version1, version2) {
    return claudeCodeHeadersService.compareVersions(version1, version2)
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

  async _prepareAccountForTest(accountId) {
    const account = await claudeAccountService.getAccount(accountId)
    if (!account) {
      throw new Error('Account not found')
    }

    const accessToken = await claudeAccountService.getValidAccessToken(accountId)
    if (!accessToken) {
      throw new Error('Failed to get valid access token')
    }

    const proxyAgent = await this._getProxyAgent(accountId, account)

    return { account, accessToken, proxyAgent }
  }

  async testAccountConnection(accountId, responseStream, model = DEFAULT_CLAUDE_TEST_MODEL) {
    const testRequestBody = createClaudeTestPayload(model, { stream: true })

    try {
      const { account, accessToken, proxyAgent } = await this._prepareAccountForTest(accountId)

      logger.info(`🧪 Testing Claude account connection: ${account.name} (${accountId})`)

      if (!responseStream.headersSent) {
        const existingConnection = responseStream.getHeader
          ? responseStream.getHeader('Connection')
          : null
        responseStream.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: existingConnection || 'keep-alive',
          'X-Accel-Buffering': 'no'
        })
      }

      const streamTransformer = this._createTestStreamTransformer()

      await this._makeClaudeStreamRequestWithUsageCapture(
        testRequestBody,
        accessToken,
        proxyAgent,
        {},
        responseStream,
        null,
        accountId,
        'claude-official',
        null,
        streamTransformer,
        {},
        false
      )

      logger.info(`✅ Test request completed for account: ${account.name}`)
    } catch (error) {
      logger.error('❌ Test account connection failed:', error)
      if (isStreamWritable(responseStream)) {
        try {
          const errorMsg = error.message || '测试失败'
          responseStream.write(`data: ${JSON.stringify({ type: 'error', error: errorMsg })}\n\n`)
        } catch {
          // ignore write error
        }
      }
      throw error
    }
  }

  async testAccountConnectionSync(accountId, model = DEFAULT_CLAUDE_TEST_MODEL) {
    const testRequestBody = createClaudeTestPayload(model, { stream: true })
    const startTime = Date.now()

    try {
      const { account, accessToken, proxyAgent } = await this._prepareAccountForTest(accountId)

      logger.info(`🧪 Testing Claude account connection (sync): ${account.name} (${accountId})`)

      let responseText = ''
      let capturedUsage = null
      let capturedModel = model
      let hasError = false
      let errorMessage = ''
      let syncBuffer = ''
      const syncDecoder = new StringDecoder('utf8')

      const parseSyncLine = (rawLine) => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (!line.startsWith('data:')) {
          return
        }
        const jsonStr = line.slice(5).trim()
        if (!jsonStr || jsonStr === '[DONE]') {
          return
        }
        try {
          const parsed = JSON.parse(jsonStr)
          if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
            responseText += parsed.delta.text
          }
          if (parsed.type === 'message_delta' && parsed.usage) {
            capturedUsage = parsed.usage
          }
          if (parsed.type === 'message_start' && parsed.message?.model) {
            capturedModel = parsed.message.model
          }
          if (parsed.type === 'error') {
            hasError = true
            errorMessage = parsed.error?.message || 'Unknown error'
          }
        } catch {
          // ignore parse error
        }
      }

      const mockResponseStream = {
        headersSent: true,
        write: (data) => {
          syncBuffer += typeof data === 'string' ? data : syncDecoder.write(data)
          const lines = syncBuffer.split('\n')
          syncBuffer = lines.pop() || ''
          for (let i = 0; i < lines.length; i++) {
            parseSyncLine(lines[i])
          }
          return true
        },
        end: () => {
          syncBuffer += syncDecoder.end()
          if (syncBuffer.trim()) {
            parseSyncLine(syncBuffer)
            syncBuffer = ''
          }
        },
        on: () => {},
        once: () => {},
        emit: () => {},
        writable: true
      }

      await this._makeClaudeStreamRequestWithUsageCapture(
        testRequestBody,
        accessToken,
        proxyAgent,
        {},
        mockResponseStream,
        null,
        accountId,
        'claude-official',
        null,
        null,
        {},
        false
      )

      const latencyMs = Date.now() - startTime

      if (hasError) {
        logger.warn(`⚠️ Test completed with error for account: ${account.name} - ${errorMessage}`)
        return {
          success: false,
          error: errorMessage,
          latencyMs,
          timestamp: new Date().toISOString()
        }
      }

      logger.info(`✅ Test completed for account: ${account.name} (${latencyMs}ms)`)

      return {
        success: true,
        message: responseText.substring(0, 200),
        latencyMs,
        model: capturedModel,
        usage: capturedUsage,
        timestamp: new Date().toISOString()
      }
    } catch (error) {
      const latencyMs = Date.now() - startTime
      logger.error('❌ Test account connection (sync) failed:', error.message)

      let errorMessage = error.message
      if (error.response) {
        errorMessage =
          error.response.data?.error?.message || error.response.statusText || error.message
      }

      return {
        success: false,
        error: errorMessage,
        statusCode: error.response?.status,
        latencyMs,
        timestamp: new Date().toISOString()
      }
    }
  }

  async healthCheck() {
    try {
      const accounts = await claudeAccountService.getAllAccounts()
      const activeAccounts = accounts.filter((acc) => acc.isActive && acc.status === 'active')

      return {
        healthy: activeAccounts.length > 0,
        activeAccounts: activeAccounts.length,
        totalAccounts: accounts.length,
        timestamp: new Date().toISOString()
      }
    } catch (error) {
      logger.error('❌ Health check failed:', error)
      return {
        healthy: false,
        error: error.message,
        timestamp: new Date().toISOString()
      }
    }
  }

  _shouldRetryOn403(accountType) {
    return accountType === 'claude-official'
  }

  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}

module.exports = new ClaudeRelayService()
