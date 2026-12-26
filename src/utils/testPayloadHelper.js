const crypto = require('crypto')
const http = require('http')
const https = require('https')
const { mapToErrorCode } = require('./errorSanitizer')
const {
  DEFAULT_CLAUDE_CODE_USER_AGENT,
  DEFAULT_ANTHROPIC_VERSION
} = require('../services/claudeCodeHeadersService')

const DEFAULT_CLAUDE_TEST_MODEL = 'claude-sonnet-4-6'

// Persistent keep-alive agents for direct (non-proxy) axios upstream calls,
// eliminating per-request TCP + TLS handshakes when ProxyHelper returns null.
const directHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 256,
  maxFreeSockets: 64
})

const directHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 256,
  maxFreeSockets: 64
})

function getDirectHttpsAgent() {
  return directHttpsAgent
}

function getDirectHttpAgent() {
  return directHttpAgent
}

// Parse Claude model generation/family (supports Claude 3.x, 4.x, 4.6, 5.x, and Fable)
const MODERN_CLAUDE_MODEL_REGEX =
  /claude-(opus|sonnet|haiku|fable)-(\d{1,2})(?:[.-](\d{1,2})(?!\d))?/i
const LEGACY_CLAUDE_MODEL_REGEX =
  /claude-(\d{1,2})(?:[.-](\d{1,2})(?!\d))?-(opus|sonnet|haiku|fable)/i

/**
 * Determine whether a Claude model ID natively supports adaptive thinking (`thinking.type = "adaptive"`).
 * Claude 4.6+ (e.g. claude-opus-4-6, claude-sonnet-4-6) and all Claude 5.x / Fable models
 * (claude-opus-5-6, claude-sonnet-5-6, claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5, claude-fable-5-2)
 * support adaptive thinking natively.
 * @param {string} model
 * @returns {boolean}
 */
function supportsAdaptiveThinking(model) {
  if (typeof model !== 'string' || !model) {
    return false
  }
  const lower = model.toLowerCase()
  if (lower.includes('fable')) {
    return true
  }
  const modernMatch = lower.match(MODERN_CLAUDE_MODEL_REGEX)
  if (modernMatch) {
    const major = parseInt(modernMatch[2], 10)
    const minor = modernMatch[3] !== undefined ? parseInt(modernMatch[3], 10) : 0
    return major >= 5 || (major === 4 && minor >= 6)
  }
  const legacyMatch = lower.match(LEGACY_CLAUDE_MODEL_REGEX)
  if (legacyMatch) {
    const major = parseInt(legacyMatch[1], 10)
    const minor = legacyMatch[2] !== undefined ? parseInt(legacyMatch[2], 10) : 0
    return major >= 5 || (major === 4 && minor >= 6)
  }
  return false
}

// 将原始错误信息映射为安全的标准错误码消息
const sanitizeErrorMsg = (msg) => {
  const mapped = mapToErrorCode({ message: msg }, { logOriginal: false })
  return `[${mapped.code}] ${mapped.message}`
}

/**
 * 生成随机十六进制字符串
 * @param {number} bytes - 字节数
 * @returns {string} 十六进制字符串
 */
function randomHex(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex')
}

/**
 * 生成 Claude Code 风格的会话字符串
 * 默认使用 Claude Code v2.1.78+ JSON 格式，可通过 { legacy: true } 生成旧格式
 * @param {object} [options]
 * @param {boolean} [options.legacy=false]
 * @returns {string}
 */
function generateSessionString(options = {}) {
  const hex64 = randomHex(32) // 32 bytes => 64 hex characters
  const uuid = crypto.randomUUID()
  if (options && options.legacy === true) {
    return `user_${hex64}_account__session_${uuid}`
  }
  return JSON.stringify({
    device_id: hex64,
    account_uuid: '',
    session_id: uuid
  })
}

/**
 * 生成 Claude 测试请求体（兼容 Claude 4.6 / 5.x thinking 与 output_config.effort）
 * @param {string} model - 模型名称
 * @param {object} options - 可选配置
 * @param {boolean} [options.stream] - 是否流式（默认false）
 * @param {string} [options.prompt] - 自定义提示词（默认 'hi'）
 * @param {number} [options.maxTokens] - 最大输出 token（默认 1000）
 * @param {object} [options.thinking] - thinking 配置（enabled 或 adaptive）
 * @param {string} [options.effort] - 推理强度（low | medium | high | max），写入 output_config.effort
 * @returns {object} 测试请求体
 */
function createClaudeTestPayload(model = DEFAULT_CLAUDE_TEST_MODEL, options = {}) {
  const { stream, prompt = 'hi', maxTokens = 1000, thinking, effort } = options
  const effectiveModel = model || DEFAULT_CLAUDE_TEST_MODEL

  const payload = {
    model: effectiveModel,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: prompt,
            cache_control: {
              type: 'ephemeral'
            }
          }
        ]
      }
    ],
    system: [
      {
        type: 'text',
        text: "You are Claude Code, Anthropic's official CLI for Claude.",
        cache_control: {
          type: 'ephemeral'
        }
      }
    ],
    metadata: {
      user_id: generateSessionString()
    },
    max_tokens: maxTokens,
    temperature: 1
  }

  if (thinking && typeof thinking === 'object') {
    if (thinking.type === 'adaptive' && !supportsAdaptiveThinking(effectiveModel)) {
      const budgetTokens = Math.max(1024, maxTokens > 1024 ? maxTokens - 1 : 1024)
      if (payload.max_tokens <= budgetTokens) {
        payload.max_tokens = budgetTokens + 256
      }
      payload.thinking = { type: 'enabled', budget_tokens: budgetTokens }
    } else if (thinking.type === 'adaptive') {
      const { budget_tokens: _ignored, ...restThinking } = thinking
      payload.thinking = restThinking
    } else {
      payload.thinking = { ...thinking }
    }
  }

  if (typeof effort === 'string' && effort.trim()) {
    payload.output_config = { effort: effort.trim() }
  }

  if (stream) {
    payload.stream = true
  }

  return payload
}

/**
 * 发送流式测试请求并处理SSE响应
 * @param {object} options - 配置选项
 * @param {string} options.apiUrl - API URL
 * @param {string} options.authorization - Authorization header值
 * @param {object} options.responseStream - Express响应流
 * @param {object} [options.payload] - 请求体（默认使用createClaudeTestPayload）
 * @param {object} [options.proxyAgent] - 代理agent
 * @param {number} [options.timeout] - 超时时间（默认30000）
 * @param {object} [options.extraHeaders] - 额外的请求头
 * @returns {Promise<void>}
 */
async function sendStreamTestRequest(options) {
  const axios = require('axios')
  const logger = require('./logger')

  const {
    apiUrl,
    authorization,
    responseStream,
    payload = createClaudeTestPayload(DEFAULT_CLAUDE_TEST_MODEL, { stream: true }),
    proxyAgent = null,
    timeout = 30000,
    extraHeaders = {},
    sanitize = false
  } = options

  const sendSSE = (type, data = {}) => {
    if (!responseStream.destroyed && !responseStream.writableEnded) {
      try {
        responseStream.write(`data: ${JSON.stringify({ type, ...data })}\n\n`)
      } catch {
        // ignore
      }
    }
  }

  const endTest = (success, error = null) => {
    if (!responseStream.destroyed && !responseStream.writableEnded) {
      try {
        responseStream.write(
          `data: ${JSON.stringify({ type: 'test_complete', success, error: error || undefined })}\n\n`
        )
        responseStream.end()
      } catch {
        // ignore
      }
    }
  }

  // 设置响应头
  if (!responseStream.headersSent) {
    responseStream.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    })
  }

  sendSSE('test_start', { message: 'Test started' })

  const requestConfig = {
    method: 'POST',
    url: apiUrl,
    data: payload,
    headers: {
      'Content-Type': 'application/json',
      'anthropic-version': DEFAULT_ANTHROPIC_VERSION,
      'User-Agent': DEFAULT_CLAUDE_CODE_USER_AGENT,
      ...(authorization ? { authorization } : {}),
      ...extraHeaders
    },
    timeout,
    responseType: 'stream',
    validateStatus: () => true
  }

  if (proxyAgent) {
    requestConfig.httpAgent = proxyAgent
    requestConfig.httpsAgent = proxyAgent
    requestConfig.proxy = false
  } else {
    requestConfig.httpAgent = directHttpAgent
    requestConfig.httpsAgent = directHttpsAgent
  }

  try {
    const response = await axios(requestConfig)
    logger.debug(`🌊 Test response status: ${response.status}`)

    // 处理非200响应
    if (response.status !== 200) {
      return new Promise((resolve) => {
        const chunks = []
        response.data.on('data', (chunk) => chunks.push(chunk))
        response.data.on('end', () => {
          const errorData = Buffer.concat(chunks).toString()
          let errorMsg = `API Error: ${response.status}`
          try {
            const json = JSON.parse(errorData)
            errorMsg = extractErrorMessage(json, errorMsg)
          } catch {
            if (errorData.length < 200) {
              errorMsg = errorData || errorMsg
            }
          }
          endTest(false, sanitize ? sanitizeErrorMsg(errorMsg) : errorMsg)
          resolve()
        })
        response.data.on('error', (err) => {
          endTest(false, sanitize ? sanitizeErrorMsg(err.message) : err.message)
          resolve()
        })
      })
    }

    // 处理成功的流式响应
    return new Promise((resolve) => {
      let buffer = ''

      response.data.on('data', (chunk) => {
        buffer += chunk.toString()
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          if (!line.startsWith('data:')) {
            continue
          }
          const jsonStr = line.substring(5).trim()
          if (!jsonStr || jsonStr === '[DONE]') {
            continue
          }

          try {
            const data = JSON.parse(jsonStr)

            if (data.type === 'content_block_delta' && data.delta?.text) {
              sendSSE('content', { text: data.delta.text })
            }
            if (data.type === 'message_stop') {
              sendSSE('message_stop')
            }
            if (data.type === 'error' || data.error) {
              const errMsg = data.error?.message || data.message || data.error || 'Unknown error'
              sendSSE('error', { error: errMsg })
            }
          } catch {
            // ignore parse errors
          }
        }
      })

      response.data.on('end', () => {
        if (!responseStream.destroyed && !responseStream.writableEnded) {
          endTest(true)
        }
        resolve()
      })

      response.data.on('error', (err) => {
        endTest(false, err.message)
        resolve()
      })
    })
  } catch (error) {
    logger.error('❌ Stream test request failed:', error.message)
    endTest(false, error.message)
  }
}

/**
 * 生成 Gemini 测试请求体
 * @param {string} model - 模型名称
 * @param {object} options - 可选配置
 * @param {string} options.prompt - 自定义提示词（默认 'hi'）
 * @param {number} options.maxTokens - 最大输出 token（默认 100）
 * @returns {object} 测试请求体
 */
function createGeminiTestPayload(_model = 'gemini-2.5-pro', options = {}) {
  const { prompt = 'hi', maxTokens = 100 } = options
  return {
    contents: [
      {
        role: 'user',
        parts: [{ text: prompt }]
      }
    ],
    generationConfig: {
      maxOutputTokens: maxTokens,
      temperature: 1
    }
  }
}

/**
 * 生成 OpenAI Responses 测试请求体
 * @param {string} model - 模型名称
 * @param {object} options - 可选配置
 * @param {string} options.prompt - 自定义提示词（默认 'hi'）
 * @param {number} options.maxTokens - 最大输出 token（默认 100）
 * @returns {object} 测试请求体
 */
function createOpenAITestPayload(model = 'gpt-5', options = {}) {
  const { prompt = 'hi', maxTokens = 100, stream = true } = options
  return {
    model,
    input: [
      {
        role: 'user',
        content: prompt
      }
    ],
    max_output_tokens: maxTokens,
    stream
  }
}

/**
 * 生成 Chat Completions 测试请求体（用于 Azure OpenAI 等 Chat Completions 端点）
 * @param {string} model - 模型名称
 * @param {object} options - 可选配置
 * @param {string} options.prompt - 自定义提示词（默认 'hi'）
 * @param {number} options.maxTokens - 最大输出 token（默认 100）
 * @returns {object} 测试请求体
 */
function createChatCompletionsTestPayload(model = 'gpt-4o-mini', options = {}) {
  const { prompt = 'hi', maxTokens = 100 } = options
  return {
    model,
    messages: [
      {
        role: 'user',
        content: prompt
      }
    ],
    max_tokens: maxTokens
  }
}

/**
 * 从各种格式的错误响应中提取可读错误信息
 * 支持格式: {message}, {error:{message}}, {msg:{error:{message}}}, {error:"string"} 等
 * @param {object} json - 解析后的 JSON 错误响应
 * @param {string} fallback - 提取失败时的回退信息
 * @returns {string} 错误信息
 */
function extractErrorMessage(json, fallback) {
  if (!json || typeof json !== 'object') {
    return fallback
  }
  // 直接 message
  if (json.message && typeof json.message === 'string') {
    return json.message
  }
  // {error: {message: "..."}}
  if (json.error?.message) {
    return json.error.message
  }
  // {msg: {error: {message: "..."}}} (relay 包装格式)
  if (json.msg?.error?.message) {
    return json.msg.error.message
  }
  if (json.msg?.message) {
    return json.msg.message
  }
  // {error: "string"}
  if (typeof json.error === 'string') {
    return json.error
  }
  // {msg: "string"}
  if (typeof json.msg === 'string') {
    return json.msg
  }
  return fallback
}

module.exports = {
  DEFAULT_CLAUDE_TEST_MODEL,
  supportsAdaptiveThinking,
  getDirectHttpsAgent,
  getDirectHttpAgent,
  randomHex,
  generateSessionString,
  createClaudeTestPayload,
  createGeminiTestPayload,
  createOpenAITestPayload,
  createChatCompletionsTestPayload,
  extractErrorMessage,
  sanitizeErrorMsg,
  sendStreamTestRequest
}
