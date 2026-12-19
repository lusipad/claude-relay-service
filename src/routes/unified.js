const express = require('express')
const { authenticateApiKey } = require('../middleware/auth')
const logger = require('../utils/logger')
const { handleChatCompletion } = require('./openaiClaudeRoutes')
const { StringDecoder } = require('node:string_decoder')
const modelService = require('../services/modelService')
const { detectBackendFromModel } = modelService
const openaiRoutes = require('./openaiRoutes')
const { CODEX_CLI_INSTRUCTIONS } = openaiRoutes
const apiKeyService = require('../services/apiKeyService')
const CodexToOpenAIConverter = require('../services/codexToOpenAI')

const router = express.Router()

function buildRouteError(error) {
  const status = error?.statusCode || 500
  if (status === 500) {
    return {
      error: {
        message: 'Internal server error',
        type: 'server_error',
        code: 'internal_error'
      }
    }
  }
  return {
    error: {
      message: error.message || 'Request failed',
      type: status === 402 ? 'no_available_account' : 'server_error',
      code: status === 402 ? 'no_available_account' : 'internal_error'
    }
  }
}

async function handleClaudeBackend(req, res, permissions) {
  if (!apiKeyService.hasPermission(permissions, 'claude')) {
    return res.status(403).json({
      error: {
        message: 'This API key does not have permission to access Claude',
        type: 'permission_denied',
        code: 'permission_denied'
      }
    })
  }
  return await handleChatCompletion(req, res, req.apiKey)
}

// 支持分片 UTF-8、跨块 CRLF 以及没有尾随空行的最后一个事件。
// 每个上游块最多写入一次，下游背压传给原来的数据泵。
function convertCodexStream(res, converter, model) {
  const state = converter.createStreamState()
  const decoder = new StringDecoder('utf8')
  const write = res.write.bind(res)
  const end = res.end.bind(res)
  const parts = []

  function convert(chunk, final) {
    let text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    if (final) {
      text += decoder.end()
    }
    // 一条大事件跨多次读取时，仅在遇到换行符时拼接，避免反复复制和扫描整段负载。
    const boundary = final ? text.length : text.lastIndexOf('\n') + 1
    if (!boundary && !final) {
      if (text) {
        parts.push(text)
      }
      return ''
    }
    let complete = text.slice(0, boundary)
    if (parts.length) {
      parts.push(complete)
      complete = parts.join('')
      parts.length = 0
    }
    if (boundary < text.length) {
      parts.push(text.slice(boundary))
    }
    let output = ''
    for (const line of complete.split('\n')) {
      if (!line.startsWith('data:')) {
        continue
      }
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') {
        continue
      }
      try {
        const event = JSON.parse(data)
        if (!event.error) {
          output += converter.convertStreamChunk(event, model, state).join('')
          continue
        }
      } catch {
        // 保留上游无法转换的错误负载。
      }
      output += `data: ${data}\n\n`
    }
    return output
  }

  res.write = function (chunk, encoding, callback) {
    if (res.statusCode >= 400) {
      return write(chunk, encoding, callback)
    }
    const output = convert(chunk, false)
    const done = typeof encoding === 'function' ? encoding : callback
    if (output) {
      return write(output, done)
    }
    if (done) {
      process.nextTick(done)
    }
    return true
  }

  res.end = function (chunk, encoding, callback) {
    if (
      res.statusCode >= 400 ||
      String(res.getHeader('Content-Type')).includes('application/json')
    ) {
      return end(chunk, encoding, callback)
    }
    const done =
      typeof chunk === 'function' ? chunk : typeof encoding === 'function' ? encoding : callback
    const last = typeof chunk === 'function' ? '' : chunk || ''
    return end(`${convert(last, true)}data: [DONE]\n\n`, done)
  }
}

async function routeToBackend(req, res, requestedModel) {
  const backend = detectBackendFromModel(requestedModel)

  if (!backend) {
    return res.status(400).json({
      error: {
        message: 'Unsupported model. Use a Claude or Codex model.',
        type: 'invalid_request_error',
        code: 'unsupported_model'
      }
    })
  }
  logger.debug(`Routing request - Model: ${requestedModel}, Backend: ${backend}`)

  // 检查权限
  const { permissions } = req.apiKey

  if (backend === 'claude') {
    return await handleClaudeBackend(req, res, permissions)
  } else if (backend === 'openai') {
    // OpenAI 后端
    if (!apiKeyService.hasPermission(permissions, 'openai')) {
      return res.status(403).json({
        error: {
          message: 'This API key does not have permission to access OpenAI',
          type: 'permission_denied',
          code: 'permission_denied'
        }
      })
    }
    // 响应格式拦截：Codex/Responses → OpenAI Chat Completions
    const codexConverter = new CodexToOpenAIConverter()
    const originalJson = res.json.bind(res)

    // 流式：patch res.write/res.end 拦截 SSE 事件
    // 与 openaiRoutes 保持一致：stream 缺省时视为流式（stream !== false）
    if (req.body.stream !== false) {
      convertCodexStream(res, codexConverter, requestedModel)
    }

    // 非流式：patch res.json 拦截 JSON 响应
    // chatgpt.com 后端返回 { type: "response.completed", response: {...} }
    // api.openai.com 后端返回标准 Response 对象 { object: "response", status, output, ... }
    res.json = function (data) {
      if (res.statusCode >= 400) {
        return originalJson(data)
      }
      if (data && (data.type === 'response.completed' || data.object === 'response')) {
        try {
          return originalJson(codexConverter.convertResponse(data, requestedModel))
        } catch (e) {
          logger.debug('Codex response conversion failed, passing through:', e.message)
          return originalJson(data)
        }
      }
      return originalJson(data)
    }

    // 输入转换：Chat Completions → Responses API 格式
    req.body = codexConverter.buildRequestFromOpenAI(req.body)
    // 注入 Codex CLI 系统提示词（与 handleResponses 非 Codex CLI 适配一致）
    req.body.instructions = CODEX_CLI_INSTRUCTIONS
    req._fromUnifiedEndpoint = true
    // 修正请求路径：body 已转为 Responses 格式，路径需与之匹配
    // Express req.path 是只读 getter（派生自 req.url），需改 req.url
    req.url = '/v1/responses'

    return await openaiRoutes.handleResponses(req, res)
  }
}

// /v1/responses 和 /v1/responses/compact 直接交由 openaiRoutes 处理，避免重复鉴权和占用并发槽位。
router.get('/v1/models', authenticateApiKey, (req, res) => {
  const { permissions } = req.apiKey
  const models = modelService.getVisibleModels(req.apiKey, {
    anthropic: apiKeyService.hasPermission(permissions, 'claude'),
    openai: apiKeyService.hasPermission(permissions, 'openai')
  })
  res.json({ object: 'list', data: models })
})

// 🔄 OpenAI 兼容的 chat/completions 端点（智能后端路由）
router.post('/v1/chat/completions', authenticateApiKey, async (req, res) => {
  try {
    // 验证必需参数
    if (!req.body.messages || !Array.isArray(req.body.messages) || req.body.messages.length === 0) {
      return res.status(400).json({
        error: {
          message: 'Messages array is required and cannot be empty',
          type: 'invalid_request_error',
          code: 'invalid_request'
        }
      })
    }

    await routeToBackend(req, res, req.body.model)
  } catch (error) {
    logger.error('❌ OpenAI chat/completions error:', error)
    if (!res.headersSent) {
      res.status(error.statusCode || 500).json(buildRouteError(error))
    }
  }
})

// 🔄 OpenAI 兼容的 completions 端点（传统格式，智能后端路由）
router.post('/v1/completions', authenticateApiKey, async (req, res) => {
  try {
    // 验证必需参数
    if (!req.body.prompt) {
      return res.status(400).json({
        error: {
          message: 'Prompt is required',
          type: 'invalid_request_error',
          code: 'invalid_request'
        }
      })
    }

    // 将传统 completions 格式转换为 chat 格式
    const originalBody = req.body
    const { model: requestedModel } = originalBody

    req.body = {
      model: requestedModel,
      messages: [
        {
          role: 'user',
          content: originalBody.prompt
        }
      ],
      max_tokens: originalBody.max_tokens,
      temperature: originalBody.temperature,
      top_p: originalBody.top_p,
      stream: originalBody.stream,
      stop: originalBody.stop,
      n: originalBody.n || 1,
      presence_penalty: originalBody.presence_penalty,
      frequency_penalty: originalBody.frequency_penalty,
      logit_bias: originalBody.logit_bias,
      user: originalBody.user
    }

    // 使用统一的后端路由处理器
    await routeToBackend(req, res, requestedModel)
  } catch (error) {
    logger.error('❌ OpenAI completions error:', error)
    if (!res.headersSent) {
      res.status(error.statusCode || 500).json(buildRouteError(error))
    }
  }
})

module.exports = router
module.exports.detectBackendFromModel = detectBackendFromModel
module.exports.routeToBackend = routeToBackend
