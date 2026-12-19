const express = require('express')
const claudeRelayService = require('../services/relay/claudeRelayService')
const claudeConsoleRelayService = require('../services/relay/claudeConsoleRelayService')
const unifiedClaudeScheduler = require('../services/scheduler/unifiedClaudeScheduler')
const apiKeyService = require('../services/apiKeyService')
const { authenticateApiKey } = require('../middleware/auth')
const logger = require('../utils/logger')
const modelService = require('../services/modelService')
const sessionHelper = require('../utils/sessionHelper')
const { updateRateLimitCounters } = require('../utils/rateLimitHelper')
const claudeRelayConfigService = require('../services/claudeRelayConfigService')
const claudeAccountService = require('../services/account/claudeAccountService')
const claudeConsoleAccountService = require('../services/account/claudeConsoleAccountService')
const {
  isWarmupRequest,
  buildMockWarmupResponse,
  sendMockWarmupStream
} = require('../utils/warmupInterceptor')
const { sanitizeUpstreamError } = require('../utils/errorSanitizer')
const { dumpAnthropicMessagesRequest } = require('../utils/anthropicRequestDump')
const { createRequestDetailMeta } = require('../utils/requestDetailHelper')
const router = express.Router()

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

/**
 * 判断是否为旧会话（污染的会话）
 * Claude Code 发送的请求特点：
 * - messages 数组通常只有 1 个元素
 * - 历史对话记录嵌套在单个 message 的 content 数组中
 * - content 数组中包含 <system-reminder> 开头的系统注入内容
 *
 * 污染会话的特征：
 * 1. messages.length > 1
 * 2. messages.length === 1 但 content 中有多个用户输入
 * 3. "warmup" 请求：单条简单消息 + 无 tools（真正新会话会带 tools）
 *
 * @param {Object} body - 请求体
 * @returns {boolean} 是否为旧会话
 */
function isOldSession(body) {
  const messages = body?.messages
  const tools = body?.tools

  if (!messages || messages.length === 0) {
    return false
  }

  // 1. 多条消息 = 旧会话
  if (messages.length > 1) {
    return true
  }

  // 2. 单条消息，分析 content
  const firstMessage = messages[0]
  const content = firstMessage?.content

  if (!content) {
    return false
  }

  // 如果 content 是字符串，只有一条输入，需要检查 tools
  if (typeof content === 'string') {
    // 有 tools = 正常新会话，无 tools = 可疑
    return !tools || tools.length === 0
  }

  // 如果 content 是数组，统计非 system-reminder 的元素
  if (Array.isArray(content)) {
    const userInputs = content.filter((item) => {
      if (item.type !== 'text') {
        return false
      }
      const text = item.text || ''
      // 剔除以 <system-reminder> 开头的
      return !text.trimStart().startsWith('<system-reminder>')
    })

    // 多个用户输入 = 旧会话
    if (userInputs.length > 1) {
      return true
    }

    // Warmup 检测：单个消息 + 无 tools = 旧会话
    if (userInputs.length === 1 && (!tools || tools.length === 0)) {
      return true
    }
  }

  return false
}

function checkClaudeRequest(req, res) {
  if (!apiKeyService.hasPermission(req.apiKey?.permissions, 'claude')) {
    res
      .status(403)
      .json({ error: { type: 'permission_error', message: '此 API Key 无权访问 Claude 服务' } })
    return false
  }
  if (modelService.detectBackendFromModel(req.body?.model) !== 'claude') {
    res.status(400).json({
      error: {
        type: 'invalid_request_error',
        code: 'unsupported_model',
        message: 'A Claude model is required'
      }
    })
    return false
  }
  if (modelService.isRestricted(req.apiKey, req.body.model)) {
    res.status(403).json({ error: { type: 'forbidden', message: '暂无该模型访问权限' } })
    return false
  }
  return true
}

function checkClaudeAccount(accountType) {
  if (accountType !== 'claude-official' && accountType !== 'claude-console') {
    throw Object.assign(new Error('Unsupported Claude account type'), {
      code: 'CLAUDE_DEDICATED_UNAVAILABLE'
    })
  }
}

// 普通消息不需要为预热开关再次查询并解密账户。
async function shouldInterceptWarmup(body, accountId, accountType) {
  if (!isWarmupRequest(body)) {
    return false
  }
  const service =
    accountType === 'claude-official' ? claudeAccountService : claudeConsoleAccountService
  const account = await service.getAccount(accountId)
  return account?.interceptWarmup === 'true'
}

// 两种账户共用同一套缓存计费。流式回调不阻塞上游，非流式仍在返回前完成计费。
async function recordClaudeUsage(req, res, usage, model, accountId, accountType) {
  if (usage?.input_tokens === undefined || usage.output_tokens === undefined) {
    logger.warn('Incomplete Claude usage data, skipping accounting')
    return
  }
  const inputTokens = usage.input_tokens || 0
  const outputTokens = usage.output_tokens || 0
  const cacheReadTokens = usage.cache_read_input_tokens || 0
  const shortCache = usage.cache_creation?.ephemeral_5m_input_tokens || 0
  const longCache = usage.cache_creation?.ephemeral_1h_input_tokens || 0
  const cacheCreateTokens =
    usage.cache_creation && typeof usage.cache_creation === 'object'
      ? shortCache + longCache
      : usage.cache_creation_input_tokens || 0
  const usageObject = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_creation_input_tokens: cacheCreateTokens,
    cache_read_input_tokens: cacheReadTokens
  }
  if (shortCache > 0 || longCache > 0) {
    usageObject.cache_creation = {
      ephemeral_5m_input_tokens: shortCache,
      ephemeral_1h_input_tokens: longCache
    }
  }
  const beta =
    req.headers['anthropic-beta'] || req.headers['Anthropic-Beta'] || req.headers['ANTHROPIC-BETA']
  if (beta) {
    usageObject.request_anthropic_beta = beta
  }
  if (typeof req.body.speed === 'string' && req.body.speed.trim()) {
    usageObject.request_speed = req.body.speed.trim().toLowerCase()
  }
  if (typeof usage.speed === 'string' && usage.speed.trim()) {
    usageObject.speed = usage.speed.trim().toLowerCase()
  }
  const stream = req.body.stream === true
  const { id } = req.apiKey
  const { rateLimitInfo } = req
  let costs = null
  try {
    costs = await apiKeyService.recordUsageWithDetails(
      id,
      usageObject,
      model,
      accountId,
      accountType,
      createRequestDetailMeta(req, { requestBody: req.body, stream, statusCode: res.statusCode })
    )
  } catch (error) {
    // 即使统计写入失败，仍使用原有限流计算更新计数。
    logger.error('Failed to record Claude usage:', error)
  }
  await queueRateLimitUpdate(
    rateLimitInfo,
    { inputTokens, outputTokens, cacheCreateTokens, cacheReadTokens },
    model,
    stream ? 'claude-stream' : 'claude-non-stream',
    id,
    accountType,
    costs
  )
}

// 🔧 共享的消息处理函数
async function handleMessagesRequest(req, res) {
  try {
    const startTime = Date.now()

    if (!checkClaudeRequest(req, res)) {
      return
    }

    // 🔄 并发满额重试标志：最多重试一次（使用req对象存储状态）
    if (req._concurrencyRetryAttempted === undefined) {
      req._concurrencyRetryAttempted = false
    }

    // 严格的输入验证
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

    logger.api('📥 /v1/messages request received', {
      model: req.body.model || null,
      stream: req.body.stream === true
    })

    dumpAnthropicMessagesRequest(req, {
      route: '/v1/messages',
      model: req.body?.model || null,
      stream: req.body?.stream === true
    })

    // 检查是否为流式请求
    const isStream = req.body.stream === true

    logger.api(
      `🚀 Processing ${isStream ? 'stream' : 'non-stream'} request for key: ${req.apiKey.name}`
    )

    if (res.destroyed || res.socket?.destroyed || res.writableEnded) {
      return
    }

    // 生成会话哈希用于sticky会话
    const sessionHash = sessionHelper.generateSessionHash(req.body)

    // 🔒 全局会话绑定验证
    let forcedAccount = null
    let needSessionBinding = false
    let originalSessionIdForBinding = null

    try {
      const globalBindingEnabled = await claudeRelayConfigService.isGlobalSessionBindingEnabled()

      if (globalBindingEnabled) {
        const originalSessionId = claudeRelayConfigService.extractOriginalSessionId(req.body)

        if (originalSessionId) {
          const validation = await claudeRelayConfigService.validateNewSession(
            req.body,
            originalSessionId
          )

          if (!validation.valid) {
            logger.api(
              `❌ Session binding validation failed: ${validation.code} for session ${originalSessionId}`
            )
            return res.status(403).json({
              error: {
                type: 'session_binding_error',
                message: validation.error
              }
            })
          }

          // 如果已有绑定，使用绑定的账户
          if (validation.binding) {
            forcedAccount = validation.binding
            logger.api(
              `🔗 Using bound account for session ${originalSessionId}: ${forcedAccount.accountId}`
            )
          }

          // 标记需要在调度成功后建立绑定
          if (validation.isNewSession) {
            needSessionBinding = true
            originalSessionIdForBinding = originalSessionId
            logger.api(`📝 New session detected, will create binding: ${originalSessionId}`)
          }
        }
      }
    } catch (error) {
      logger.error('❌ Error in global session binding check:', error)
      // 配置服务出错时不阻断请求
    }

    // 使用统一调度选择账号（传递请求的模型）
    const requestedModel = req.body.model
    let accountId
    let accountType
    try {
      const selection = await unifiedClaudeScheduler.selectAccountForApiKey(
        req.apiKey,
        sessionHash,
        requestedModel,
        forcedAccount
      )
      ;({ accountId, accountType } = selection)
    } catch (error) {
      // 处理会话绑定账户不可用的错误
      if (error.code === 'SESSION_BINDING_ACCOUNT_UNAVAILABLE') {
        const errorMessage = await claudeRelayConfigService.getSessionBindingErrorMessage()
        return res.status(403).json({
          error: {
            type: 'session_binding_error',
            message: errorMessage
          }
        })
      }
      if (error.code === 'CLAUDE_DEDICATED_RATE_LIMITED') {
        const limitMessage = claudeRelayService._buildStandardRateLimitMessage(error.rateLimitEndAt)
        return res.status(403).json({ error: 'upstream_rate_limited', message: limitMessage })
      }
      throw error
    }

    checkClaudeAccount(accountType)
    // 🔗 在成功调度后建立会话绑定（仅 claude-official 类型）
    // claude-official 只接受：1) 新会话 2) 已绑定的会话
    if (
      needSessionBinding &&
      originalSessionIdForBinding &&
      accountId &&
      accountType === 'claude-official'
    ) {
      // 🆕 允许新 session ID 创建绑定（支持 Claude Code /clear 等场景）
      // 信任客户端的 session ID 作为新会话的标识，不再检查请求内容
      logger.info(
        `🔗 Creating new session binding: sessionId=${originalSessionIdForBinding}, ` +
          `messages.length=${req.body?.messages?.length}, tools.length=${req.body?.tools?.length || 0}, ` +
          `accountId=${accountId}, accountType=${accountType}`
      )

      // 创建绑定
      try {
        await claudeRelayConfigService.setOriginalSessionBinding(
          originalSessionIdForBinding,
          accountId,
          accountType
        )
      } catch (bindingError) {
        logger.warn(`⚠️ Failed to create session binding:`, bindingError)
      }
    }

    const preselectedAccount = { accountId, accountType, sessionHash }
    const interceptWarmup = await shouldInterceptWarmup(req.body, accountId, accountType)
    if (res.destroyed || res.socket?.destroyed || res.writableEnded) {
      return
    }

    if (isStream) {
      // ⚠️ 检查 headers 是否已发送（可能在排队心跳时已设置）
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'text/event-stream')
        res.setHeader('Cache-Control', 'no-cache')
        // ⚠️ 关键修复：尊重 auth.js 提前设置的 Connection: close
        // 当并发队列功能启用时，auth.js 会设置 Connection: close 来禁用 Keep-Alive
        // 这里只在没有设置过 Connection 头时才设置 keep-alive
        const existingConnection = res.getHeader('Connection')
        if (!existingConnection) {
          res.setHeader('Connection', 'keep-alive')
        } else {
          logger.api(
            `🔌 [STREAM] Preserving existing Connection header: ${existingConnection} for key: ${req.apiKey?.name || 'unknown'}`
          )
        }
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('X-Accel-Buffering', 'no') // 禁用 Nginx 缓冲
      } else {
        logger.debug(
          `📤 [STREAM] Headers already sent, skipping setHeader for key: ${req.apiKey?.name || 'unknown'}`
        )
      }

      // 禁用 Nagle 算法，确保数据立即发送
      if (res.socket && typeof res.socket.setNoDelay === 'function') {
        res.socket.setNoDelay(true)
      }

      if (interceptWarmup) {
        return sendMockWarmupStream(res, requestedModel)
      }

      const usageCallback = (usage) => {
        recordClaudeUsage(
          req,
          res,
          usage,
          usage?.model || requestedModel,
          usage?.accountId || accountId,
          accountType
        ).catch((error) => logger.error('Failed to process Claude stream usage:', error))
      }
      if (accountType === 'claude-official') {
        await claudeRelayService.relayStreamRequestWithUsageCapture(
          req.body,
          req.apiKey,
          res,
          req.headers,
          usageCallback,
          null,
          { preselectedAccount }
        )
      } else {
        await claudeConsoleRelayService.relayStreamRequestWithUsageCapture(
          req.body,
          req.apiKey,
          res,
          req.headers,
          usageCallback,
          accountId
        )
      }
    } else {
      if (interceptWarmup) {
        return res.json(buildMockWarmupResponse(requestedModel))
      }
      const response =
        accountType === 'claude-official'
          ? await claudeRelayService.relayRequest(req.body, req.apiKey, req, res, req.headers, {
              preselectedAccount
            })
          : await claudeConsoleRelayService.relayRequest(
              req.body,
              req.apiKey,
              req,
              res,
              req.headers,
              accountId
            )

      // 🔍 检查客户端连接是否仍然有效
      // 在长时间请求过程中，客户端可能已经断开连接（超时、用户取消等）
      if (res.destroyed || res.socket?.destroyed || res.writableEnded) {
        logger.warn(
          `⚠️ Client disconnected before non-stream response could be sent for key: ${req.apiKey?.name || 'unknown'}`
        )
        return undefined
      }

      res.status(response.statusCode)

      // 设置响应头，避免 Content-Length 和 Transfer-Encoding 冲突
      const skipHeaders = ['content-encoding', 'transfer-encoding', 'content-length']
      Object.keys(response.headers).forEach((key) => {
        if (!skipHeaders.includes(key.toLowerCase())) {
          res.setHeader(key, response.headers[key])
        }
      })

      // 原始 JSON 仅解析一次提取 usage，避免重新序列化响应内容及全量写日志。
      let jsonData
      try {
        jsonData = JSON.parse(response.body)
      } catch (error) {
        logger.warn('Failed to parse Claude API response as JSON:', error.message)
        return res.send(response.body)
      }
      if (jsonData?.usage) {
        await recordClaudeUsage(
          req,
          res,
          jsonData.usage,
          jsonData.model || requestedModel,
          response.accountId || accountId,
          accountType
        )
      }
      res.type('application/json').send(response.body)
    }

    const duration = Date.now() - startTime
    logger.api(`✅ Request completed in ${duration}ms for key: ${req.apiKey.name}`)
    return undefined
  } catch (error) {
    let handledError = error

    if (handledError.code === 'CLAUDE_MODEL_NOT_ALLOWED' && !res.headersSent) {
      return res
        .status(403)
        .type('application/json')
        .json({ error: { type: 'forbidden', message: 'Model not allowed' } })
    }
    if (handledError.code === 'CLAUDE_DEDICATED_UNAVAILABLE' && !res.headersSent) {
      return res
        .status(503)
        .json({ error: 'service_unavailable', message: 'Claude account unavailable' })
    }

    // 🔄 并发满额降级处理：捕获CONSOLE_ACCOUNT_CONCURRENCY_FULL错误
    if (
      handledError.code === 'CONSOLE_ACCOUNT_CONCURRENCY_FULL' &&
      !req._concurrencyRetryAttempted
    ) {
      req._concurrencyRetryAttempted = true
      logger.warn(
        `⚠️ Console account ${handledError.accountId} concurrency full, attempting fallback to other accounts...`
      )

      // 只有在响应头未发送时才能重试
      if (!res.headersSent) {
        try {
          // 清理粘性会话映射（如果存在）
          const sessionHash = sessionHelper.generateSessionHash(req.body)
          await unifiedClaudeScheduler.clearSessionMapping(sessionHash)

          logger.info('🔄 Session mapping cleared, retrying handleMessagesRequest...')

          // 递归重试整个请求处理（会选择新账户）
          return await handleMessagesRequest(req, res)
        } catch (retryError) {
          // 重试失败
          if (retryError.code === 'CONSOLE_ACCOUNT_CONCURRENCY_FULL') {
            logger.error('❌ All Console accounts reached concurrency limit after retry')
            return res.status(503).json({
              error: 'service_unavailable',
              message:
                'All available Claude Console accounts have reached their concurrency limit. Please try again later.'
            })
          }
          // 其他错误继续向下处理
          handledError = retryError
        }
      } else {
        // 响应头已发送，无法重试
        logger.error('❌ Cannot retry concurrency full error - response headers already sent')
        if (!res.destroyed && !res.finished) {
          res.end()
        }
        return undefined
      }
    }

    // 🚫 第二次并发满额错误：已经重试过，直接返回503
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
      } else {
        if (!res.destroyed && !res.finished) {
          res.end()
        }
        return undefined
      }
    }

    logger.error('❌ Claude relay error:', handledError.message, {
      code: handledError.code,
      stack: handledError.stack
    })

    // 确保在任何情况下都能返回有效的JSON响应
    if (!res.headersSent) {
      // 根据错误类型设置适当的状态码
      let statusCode = 500
      let errorType = 'Relay service error'

      if (
        handledError.message.includes('Connection reset') ||
        handledError.message.includes('socket hang up')
      ) {
        statusCode = 502
        errorType = 'Upstream connection error'
      } else if (handledError.message.includes('Connection refused')) {
        statusCode = 502
        errorType = 'Upstream service unavailable'
      } else if (handledError.message.includes('timeout')) {
        statusCode = 504
        errorType = 'Upstream timeout'
      } else if (
        handledError.message.includes('resolve') ||
        handledError.message.includes('ENOTFOUND')
      ) {
        statusCode = 502
        errorType = 'Upstream hostname resolution failed'
      }

      return res.status(statusCode).json({
        error: errorType,
        message: handledError.message || 'An unexpected error occurred',
        timestamp: new Date().toISOString()
      })
    } else {
      // 如果响应头已经发送，尝试结束响应
      if (!res.destroyed && !res.finished) {
        res.end()
      }
      return undefined
    }
  }
}

// 🚀 Claude API messages 端点 - /api/v1/messages
router.post('/v1/messages', authenticateApiKey, handleMessagesRequest)

// 🚀 Claude API messages 端点 - /claude/v1/messages (别名)
router.post('/claude/v1/messages', authenticateApiKey, handleMessagesRequest)

router.get('/v1/models', authenticateApiKey, (req, res) => {
  const { permissions } = req.apiKey
  const models = modelService.getVisibleModels(req.apiKey, {
    anthropic: apiKeyService.hasPermission(permissions, 'claude'),
    openai:
      req.baseUrl.toLowerCase() !== '/claude' && apiKeyService.hasPermission(permissions, 'openai')
  })
  res.json({ object: 'list', data: models })
})

// 🏥 健康检查端点
router.get('/health', async (req, res) => {
  try {
    const healthStatus = await claudeRelayService.healthCheck()

    res.status(healthStatus.healthy ? 200 : 503).json({
      status: healthStatus.healthy ? 'healthy' : 'unhealthy',
      service: 'claude-relay-service',
      version: '1.0.0',
      ...healthStatus
    })
  } catch (error) {
    logger.error('❌ Health check error:', error)
    res.status(503).json({
      status: 'unhealthy',
      service: 'claude-relay-service',
      error: error.message,
      timestamp: new Date().toISOString()
    })
  }
})

// 📊 API Key状态检查端点 - /api/v1/key-info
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

// 📈 使用统计端点 - /api/v1/usage
router.get('/v1/usage', authenticateApiKey, async (req, res) => {
  try {
    const usage = await apiKeyService.getUsageStats(req.apiKey.id)

    res.json({
      usage,
      limits: {
        tokens: req.apiKey.tokenLimit,
        requests: 0 // 请求限制已移除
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

// 👤 用户信息端点 - Claude Code 客户端需要
router.get('/v1/me', authenticateApiKey, async (req, res) => {
  try {
    // 返回基础用户信息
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

// 💰 余额/限制端点 - Claude Code 客户端需要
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

// 🔢 Token计数端点 - count_tokens beta API
router.post('/v1/messages/count_tokens', authenticateApiKey, (req, res, next) => {
  handleCountTokens(req, res).catch(next)
})

async function handleCountTokens(req, res) {
  if (!checkClaudeRequest(req, res)) {
    return
  }

  // 🔗 会话绑定验证（与 messages 端点保持一致）
  const originalSessionId = claudeRelayConfigService.extractOriginalSessionId(req.body)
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

  // 🔗 检测旧会话（污染的会话）- 仅对需要绑定的新会话检查
  if (sessionValidation.isNewSession && originalSessionId) {
    if (isOldSession(req.body)) {
      const cfg = await claudeRelayConfigService.getConfig()
      logger.warn(
        `🚫 Old session rejected (count_tokens): sessionId=${originalSessionId}, messages.length=${req.body?.messages?.length}, tools.length=${req.body?.tools?.length || 0}, isOldSession=true`
      )
      return res.status(400).json({
        error: {
          type: 'session_binding_error',
          message: cfg.sessionBindingErrorMessage || '你的本地session已污染，请清理后使用。'
        }
      })
    }
  }

  logger.info(`🔢 Processing token count request for key: ${req.apiKey.name}`)

  const sessionHash = sessionHelper.generateSessionHash(req.body)
  const requestedModel = req.body.model
  const maxAttempts = 2
  let attempt = 0

  const processRequest = async () => {
    const { accountId, accountType } = await unifiedClaudeScheduler.selectAccountForApiKey(
      req.apiKey,
      sessionHash,
      requestedModel,
      sessionValidation.binding || null
    )
    checkClaudeAccount(accountType)

    // 🔍 claude-console 账户特殊处理：检查 count_tokens 端点是否可用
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
      customPath: '/v1/messages/count_tokens'
    }

    const response =
      accountType === 'claude-official'
        ? await claudeRelayService.relayRequest(req.body, req.apiKey, req, res, req.headers, {
            ...relayOptions,
            preselectedAccount: { accountId, accountType, sessionHash }
          })
        : await claudeConsoleRelayService.relayRequest(
            req.body,
            req.apiKey,
            req,
            res,
            req.headers,
            accountId,
            relayOptions
          )

    // 🔍 claude-console 账户：检测上游 404 响应并标记
    if (accountType === 'claude-console' && response.statusCode === 404) {
      logger.warn(
        `⚠️ count_tokens endpoint returned 404 for Claude Console account ${accountId}, marking as unavailable`
      )
      // 标记失败不应影响 fallback 响应
      try {
        await claudeConsoleAccountService.markCountTokensUnavailable(accountId)
      } catch (markError) {
        logger.error(
          `❌ Failed to mark count_tokens unavailable for account ${accountId}, but will still return fallback:`,
          markError
        )
      }
      return { fallbackResponse: true }
    }

    res.status(response.statusCode)

    const skipHeaders = ['content-encoding', 'transfer-encoding', 'content-length']
    Object.keys(response.headers).forEach((key) => {
      if (!skipHeaders.includes(key.toLowerCase())) {
        res.setHeader(key, response.headers[key])
      }
    })

    try {
      const jsonData = JSON.parse(response.body)
      if (response.statusCode < 200 || response.statusCode >= 300) {
        const sanitizedData = sanitizeUpstreamError(jsonData)
        res.json(sanitizedData)
      } else {
        res.json(jsonData)
      }
    } catch (parseError) {
      res.send(response.body)
    }

    logger.info(`✅ Token count request completed for key: ${req.apiKey.name}`)
    return { fallbackResponse: false }
  }

  while (attempt < maxAttempts) {
    try {
      const result = await processRequest()

      // 🔍 处理 fallback 响应（claude-console 账户 count_tokens 不可用）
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

      if (error.code === 'CLAUDE_MODEL_NOT_ALLOWED' && !res.headersSent) {
        return res.status(403).json({ error: { type: 'forbidden', message: 'Model not allowed' } })
      }
      if (error.code === 'SESSION_BINDING_ACCOUNT_UNAVAILABLE' && !res.headersSent) {
        return res
          .status(403)
          .json({ error: { type: 'session_binding_error', message: 'Bound account unavailable' } })
      }
      if (error.code === 'CLAUDE_DEDICATED_UNAVAILABLE' && !res.headersSent) {
        return res
          .status(503)
          .json({ error: 'service_unavailable', message: 'Claude account unavailable' })
      }

      if (error.httpStatus) {
        return res.status(error.httpStatus).json(error.errorPayload)
      }

      // 客户端断开连接不是错误，使用 INFO 级别
      if (error.message === 'Client disconnected') {
        logger.info('🔌 Client disconnected during token count request')
        if (!res.headersSent) {
          return res.status(499).end() // 499 Client Closed Request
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
}

// Claude Code 客户端遥测端点 - 返回成功响应避免 404 日志
router.post('/api/event_logging/batch', (req, res) => {
  res.status(200).json({ success: true })
})

module.exports = router
module.exports.handleMessagesRequest = handleMessagesRequest
