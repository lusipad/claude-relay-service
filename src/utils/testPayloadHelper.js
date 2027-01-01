const crypto = require('crypto')
const http = require('http')
const https = require('https')
const { mapToErrorCode } = require('./errorSanitizer')
const {
  DEFAULT_CLAUDE_CODE_USER_AGENT,
  DEFAULT_ANTHROPIC_VERSION
} = require('../services/claudeCodeHeadersService')

const DEFAULT_CLAUDE_TEST_MODEL = 'claude-sonnet-5-6'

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

const sanitizeErrorMsg = (msg) => {
  const mapped = mapToErrorCode({ message: msg }, { logOriginal: false })
  return `[${mapped.code}] ${mapped.message}`
}

function randomHex(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex')
}

function generateSessionString(options = {}) {
  const hex64 = randomHex(32)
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
 * Build a minimal native Anthropic /v1/messages connectivity test payload
 * with zero built-in prompt injection or parameter tampering.
 * @param {string} model
 * @param {object} [options]
 * @returns {object}
 */
function createClaudeTestPayload(model = DEFAULT_CLAUDE_TEST_MODEL, options = {}) {
  const { stream, prompt = 'hi', maxTokens = 1000, thinking, effort } = options
  const effectiveModel = model || DEFAULT_CLAUDE_TEST_MODEL

  const payload = {
    model: effectiveModel,
    max_tokens: maxTokens,
    messages: [
      {
        role: 'user',
        content: prompt
      }
    ]
  }

  if (thinking && typeof thinking === 'object') {
    payload.thinking = { ...thinking }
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
 * Send a streaming connectivity test request and emit SSE events to the admin UI stream.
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
 * Build a minimal native OpenAI Responses connectivity test payload.
 */
function createOpenAITestPayload(model = 'gpt-6-luna', options = {}) {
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

function extractErrorMessage(json, fallback) {
  if (!json || typeof json !== 'object') {
    return fallback
  }
  if (json.message && typeof json.message === 'string') {
    return json.message
  }
  if (json.error?.message) {
    return json.error.message
  }
  if (json.msg?.error?.message) {
    return json.msg.error.message
  }
  if (json.msg?.message) {
    return json.msg.message
  }
  if (typeof json.error === 'string') {
    return json.error
  }
  if (typeof json.msg === 'string') {
    return json.msg
  }
  return fallback
}

module.exports = {
  DEFAULT_CLAUDE_TEST_MODEL,
  getDirectHttpsAgent,
  getDirectHttpAgent,
  randomHex,
  generateSessionString,
  createClaudeTestPayload,
  createOpenAITestPayload,
  extractErrorMessage,
  sanitizeErrorMsg,
  sendStreamTestRequest
}
