'use strict'

const http = require('http')
const https = require('https')
const { EventEmitter } = require('events')
const logger = require('../../utils/logger')
const redis = require('../../models/redis')
const ProxyHelper = require('../../utils/proxyHelper')
const { filterForOpenAI } = require('../../utils/headerFilter')
const { authenticateApiKey } = require('../../middleware/auth')
const { updateRateLimitCounters } = require('../../utils/rateLimitHelper')
const unifiedOpenAIScheduler = require('../scheduler/unifiedOpenAIScheduler')
const openaiResponsesAccountService = require('../account/openaiResponsesAccountService')
const apiKeyService = require('../apiKeyService')

const RESPONSE_DONE_MARKER = Buffer.from('"response.done"')
const MAX_TAP_TEXT_FRAME_BYTES = 65536

const REALTIME_WS_PATHS = new Set([
  '/openai/v1/realtime',
  '/openai/realtime',
  '/api/v1/realtime',
  '/v1/realtime',
  '/realtime'
])

const WEBRTC_BLOCKED_WS_PATHS = new Set([
  '/openai/v1/realtime/calls',
  '/openai/realtime/calls',
  '/v1/realtime/calls',
  '/realtime/calls'
])

function writeHttpJsonAndClose(socket, statusCode, statusText, payload) {
  if (!socket || socket.destroyed) {
    return
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  const head =
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
    'Content-Type: application/json; charset=utf-8\r\n' +
    `Content-Length: ${body.length}\r\n` +
    'Connection: close\r\n\r\n'
  try {
    socket.write(head)
    socket.end(body)
  } catch {
    socket.destroy()
  }
}

/**
 * 构造发送给客户端的 RFC 6455 无掩码 Close 帧
 */
function buildWsCloseFrame(code = 1000, reason = '') {
  const reasonBuf = reason ? Buffer.from(String(reason).slice(0, 120), 'utf8') : Buffer.alloc(0)
  const payloadLen = 2 + reasonBuf.length
  const frame = Buffer.allocUnsafe(2 + payloadLen)
  frame[0] = 0x88 // FIN=1, opcode=8 (Close)
  frame[1] = payloadLen
  frame.writeUInt16BE(code, 2)
  if (reasonBuf.length > 0) {
    reasonBuf.copy(frame, 4)
  }
  return frame
}

/**
 * 零拷贝服务端 -> 客户端无掩码 WebSocket 帧旁路嗅探器：
 * - 音频帧（response.audio.delta）通过 C++ Buffer#indexOf 快速跳过，0 字符串分配、0 JSON.parse
 * - 仅在检测到包含 "response.done" 的小文本帧时解析 usage，用于多人共享实时扣费与超额熔断
 */
class WsServerFrameTap {
  constructor(onResponseDone) {
    this._buf = Buffer.alloc(0)
    this._fragChunks = null
    this._fragLength = 0
    this._fragTooLarge = false
    this._disabled = false
    this._onResponseDone = onResponseDone
  }

  feed(chunk) {
    if (this._disabled || !Buffer.isBuffer(chunk) || chunk.length === 0) {
      return
    }

    this._buf = this._buf.length === 0 ? chunk : Buffer.concat([this._buf, chunk])

    while (this._buf.length >= 2) {
      const b0 = this._buf[0]
      const b1 = this._buf[1]
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0

      // 若协商了 permessage-deflate 压缩扩展（RSV1 !== 0），放弃明文帧嗅探以避免误解析
      if (rsv !== 0) {
        this._disabled = true
        this._buf = Buffer.alloc(0)
        return
      }

      let payloadLen = b1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (this._buf.length < 4) {
          return
        }
        payloadLen = this._buf.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) {
          return
        }
        const hi = this._buf.readUInt32BE(2)
        const lo = this._buf.readUInt32BE(6)
        payloadLen = hi * 0x100000000 + lo
        offset = 10
      }

      if (masked) {
        offset += 4
      }

      if (this._buf.length < offset + payloadLen) {
        return
      }

      let payload = this._buf.subarray(offset, offset + payloadLen)
      if (masked) {
        const maskKey = this._buf.subarray(offset - 4, offset)
        const unmasked = Buffer.allocUnsafe(payloadLen)
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ maskKey[i & 3]
        }
        payload = unmasked
      }

      this._buf =
        offset + payloadLen === this._buf.length
          ? Buffer.alloc(0)
          : this._buf.subarray(offset + payloadLen)

      // 控制帧（Close / Ping / Pong）不打断分片文本状态
      if (opcode >= 0x08) {
        continue
      }

      if (opcode === 0x01) {
        if (fin) {
          if (
            payload.length <= MAX_TAP_TEXT_FRAME_BYTES &&
            payload.indexOf(RESPONSE_DONE_MARKER) !== -1
          ) {
            this._inspectResponseDonePayload(payload)
          }
        } else {
          this._fragTooLarge = payload.length > MAX_TAP_TEXT_FRAME_BYTES
          this._fragChunks = this._fragTooLarge ? null : [Buffer.from(payload)]
          this._fragLength = payload.length
        }
      } else if (opcode === 0x00 && (this._fragChunks !== null || this._fragTooLarge)) {
        this._fragLength += payload.length
        if (this._fragLength > MAX_TAP_TEXT_FRAME_BYTES) {
          this._fragTooLarge = true
          this._fragChunks = null
        } else if (this._fragChunks) {
          this._fragChunks.push(Buffer.from(payload))
        }
        if (fin) {
          if (!this._fragTooLarge && this._fragChunks) {
            const full = Buffer.concat(this._fragChunks, this._fragLength)
            if (full.indexOf(RESPONSE_DONE_MARKER) !== -1) {
              this._inspectResponseDonePayload(full)
            }
          }
          this._fragChunks = null
          this._fragLength = 0
          this._fragTooLarge = false
        }
      }
    }
  }

  _inspectResponseDonePayload(payloadBuf) {
    try {
      const event = JSON.parse(payloadBuf.toString('utf8'))
      if (event && event.type === 'response.done' && event.response) {
        this._onResponseDone(event.response)
      }
    } catch {
      // 忽略异常帧
    }
  }
}

/**
 * 从 WebSocket Upgrade 请求头、Sec-WebSocket-Protocol 或 Query 提取 cr_ API Key，
 * 并返回剥离了客户端密钥后的干净转发参数。
 */
function extractWsApiKeyAndSanitize(req, parsedUrl) {
  let extractedKey = ''
  const rawProtocols = req.headers['sec-websocket-protocol']
  const cleanProtocols = []

  if (typeof rawProtocols === 'string' && rawProtocols.trim()) {
    const parts = rawProtocols.split(',')
    for (let i = 0; i < parts.length; i++) {
      const token = parts[i].trim()
      if (!token) {
        continue
      }
      if (token.toLowerCase().startsWith('openai-insecure-api-key.')) {
        const candidate = token.slice('openai-insecure-api-key.'.length).trim()
        if (candidate && !extractedKey) {
          extractedKey = candidate
        }
        continue
      }
      cleanProtocols.push(token)
    }
  }

  if (parsedUrl.searchParams.has('api_key')) {
    if (!extractedKey) {
      extractedKey = parsedUrl.searchParams.get('api_key') || ''
    }
    parsedUrl.searchParams.delete('api_key')
  }
  if (parsedUrl.searchParams.has('key')) {
    if (!extractedKey) {
      extractedKey = parsedUrl.searchParams.get('key') || ''
    }
    parsedUrl.searchParams.delete('key')
  }

  return {
    extractedKey: extractedKey.trim(),
    cleanSecWebsocketProtocol: cleanProtocols.length > 0 ? cleanProtocols.join(', ') : null
  }
}

/**
 * 运行复用的 authenticateApiKey 中间件（完整继承配额校验、模型黑名单、1-RTT 窗口限流与零定时器并发租约）
 */
function authenticateWsUpgradeRequest(req, clientSocket, requestedModel) {
  return new Promise((resolve) => {
    const syntheticRes = new EventEmitter()
    let statusCode = 200
    const resHeaders = {}
    let finished = false

    syntheticRes.headersSent = false
    syntheticRes.setHeader = (k, v) => {
      resHeaders[String(k).toLowerCase()] = v
    }
    syntheticRes.set = syntheticRes.setHeader
    syntheticRes.getHeader = (k) => resHeaders[String(k).toLowerCase()]
    syntheticRes.status = (code) => {
      statusCode = code
      return syntheticRes
    }
    syntheticRes.json = (payload) => {
      if (finished) {
        return syntheticRes
      }
      finished = true
      syntheticRes.headersSent = true
      writeHttpJsonAndClose(clientSocket, statusCode, 'Auth Rejected', payload)
      syntheticRes.emit('finish')
      syntheticRes.emit('close')
      resolve(false)
      return syntheticRes
    }

    // 仅在客户端 TCP Socket 真正关闭时触发 res 'close'，确保并发租约在整个语音通话期间持续有效并自动续期
    clientSocket.once('close', () => {
      syntheticRes.emit('close')
    })
    clientSocket.once('error', (err) => {
      syntheticRes.emit('error', err)
    })

    req.path = req.path || req.url.split('?')[0]
    req.originalUrl = req.originalUrl || req.url
    req.query = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams.entries())
    req.body = requestedModel ? { model: requestedModel } : {}

    authenticateApiKey(req, syntheticRes, (err) => {
      if (finished) {
        return
      }
      if (err) {
        finished = true
        writeHttpJsonAndClose(clientSocket, 500, 'Internal Server Error', {
          error: { message: 'Authentication error' }
        })
        resolve(false)
        return
      }
      finished = true
      resolve(true)
    })
  })
}

async function isApiKeyOverCostLimitLive(apiKeyData) {
  if (!apiKeyData?.id) {
    return false
  }
  const dailyLimit = Number(apiKeyData.dailyCostLimit || 0)
  const totalLimit = Number(apiKeyData.totalCostLimit || 0)
  if (dailyLimit <= 0 && totalLimit <= 0) {
    return false
  }

  try {
    if (dailyLimit > 0) {
      const dailyCost = Number((await redis.getDailyCost(apiKeyData.id)) || 0)
      if (dailyCost >= dailyLimit) {
        return true
      }
    }
    if (totalLimit > 0) {
      const costStats = await redis.getCostStats(apiKeyData.id)
      if (Number(costStats?.total || 0) >= totalLimit) {
        return true
      }
    }
  } catch (err) {
    logger.debug('Realtime live quota check skipped:', err.message)
  }
  return false
}

async function handleRealtimeWsUpgrade(req, clientSocket, head) {
  const parsedIncoming = new URL(req.url || '/', 'http://localhost')
  const pathname = parsedIncoming.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'

  if (WEBRTC_BLOCKED_WS_PATHS.has(pathname)) {
    return writeHttpJsonAndClose(clientSocket, 403, 'Forbidden', {
      error: {
        message: 'WebRTC direct media endpoints are disabled in shared relay mode.',
        type: 'permission_denied',
        code: 'webrtc_disabled_in_shared_mode'
      }
    })
  }

  if (!REALTIME_WS_PATHS.has(pathname)) {
    return writeHttpJsonAndClose(clientSocket, 404, 'Not Found', {
      error: { message: `Unsupported WebSocket upgrade path: ${pathname}`, type: 'not_found' }
    })
  }

  const { extractedKey, cleanSecWebsocketProtocol } = extractWsApiKeyAndSanitize(
    req,
    parsedIncoming
  )
  if (extractedKey && !req.headers.authorization && !req.headers['x-api-key']) {
    req.headers['x-api-key'] = extractedKey
  }

  const requestedModel = parsedIncoming.searchParams.get('model') || 'gpt-realtime'
  const authed = await authenticateWsUpgradeRequest(req, clientSocket, requestedModel)
  if (!authed) {
    return
  }

  const apiKeyData = req.apiKey || {}
  if (!apiKeyService.hasPermission(apiKeyData.permissions, 'openai')) {
    return writeHttpJsonAndClose(clientSocket, 403, 'Forbidden', {
      error: {
        message: 'This API key does not have permission to access OpenAI Realtime',
        type: 'permission_denied'
      }
    })
  }

  let selected
  try {
    selected = await unifiedOpenAIScheduler.selectAccountForApiKey(apiKeyData, null, requestedModel)
  } catch (schedErr) {
    return writeHttpJsonAndClose(clientSocket, 503, 'Service Unavailable', {
      error: { message: schedErr.message || 'No available OpenAI account' }
    })
  }

  if (!selected || !selected.accountId || selected.accountType !== 'openai-responses') {
    return writeHttpJsonAndClose(clientSocket, 400, 'Bad Request', {
      error: {
        message:
          'OpenAI Realtime WebSocket (/v1/realtime) requires an OpenAI Platform API (openai-responses) account; ChatGPT Codex web OAuth accounts do not support /v1/realtime.',
        type: 'invalid_request_error'
      }
    })
  }

  const account = await openaiResponsesAccountService.getAccount(selected.accountId)
  if (!account || !account.apiKey) {
    return writeHttpJsonAndClose(clientSocket, 403, 'Forbidden', {
      error: { message: 'Selected OpenAI-Responses account has no valid API key' }
    })
  }

  let proxy = null
  if (account.proxy) {
    try {
      proxy = typeof account.proxy === 'string' ? JSON.parse(account.proxy) : account.proxy
    } catch {
      proxy = null
    }
  }

  const baseApi = (account.baseApi || 'https://api.openai.com/v1').replace(/\/+$/, '')
  const searchSuffix = parsedIncoming.searchParams.toString()
  const targetHttpUrl = `${baseApi}/realtime${searchSuffix ? `?${searchSuffix}` : ''}`
  const targetUrlObj = new URL(targetHttpUrl)
  const isHttps = targetUrlObj.protocol === 'https:' || targetUrlObj.protocol === 'wss:'
  const transport = isHttps ? https : http
  const proxyAgent = ProxyHelper.createProxyAgent(proxy)

  // 过滤所有 CDN/客户端真实 IP 头，并不协商 permessage-deflate（保持零 zlib 缓冲与 response.done 帧可读）
  const filteredIncoming = filterForOpenAI(req.headers)
  delete filteredIncoming['sec-websocket-protocol']
  delete filteredIncoming['openai-beta']
  const upstreamHeaders = {
    ...filteredIncoming,
    Host: targetUrlObj.host,
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    Authorization: `Bearer ${account.apiKey}`,
    'Sec-WebSocket-Key': req.headers['sec-websocket-key'],
    'Sec-WebSocket-Version': req.headers['sec-websocket-version'] || '13',
    'OpenAI-Beta': req.headers['openai-beta'] || 'realtime=v1'
  }

  if (cleanSecWebsocketProtocol) {
    upstreamHeaders['Sec-WebSocket-Protocol'] = cleanSecWebsocketProtocol
  }

  const connectTimeoutMs = parseInt(process.env.REALTIME_WS_CONNECT_TIMEOUT_MS, 10) || 20000
  const maxDurationMs = parseInt(process.env.REALTIME_WS_MAX_DURATION_MS, 10) || 15 * 60 * 1000
  const idleTimeoutMs = parseInt(process.env.REALTIME_WS_IDLE_TIMEOUT_MS, 10) || 3 * 60 * 1000

  const upstreamReq = transport.request({
    hostname: targetUrlObj.hostname,
    port: targetUrlObj.port || (isHttps ? 443 : 80),
    path: `${targetUrlObj.pathname}${targetUrlObj.search}`,
    method: 'GET',
    headers: upstreamHeaders,
    agent: proxyAgent || false,
    timeout: connectTimeoutMs
  })

  let upgraded = false

  upstreamReq.on('response', (upstreamRes) => {
    // 上游拒绝 Upgrade（如 401 / 429 / 400），转发错误状态并释放连接
    const chunks = []
    upstreamRes.on('data', (c) => chunks.push(c))
    upstreamRes.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let payload
      try {
        payload = JSON.parse(raw)
      } catch {
        payload = { error: { message: raw || `Upstream HTTP ${upstreamRes.statusCode}` } }
      }
      writeHttpJsonAndClose(
        clientSocket,
        upstreamRes.statusCode || 502,
        upstreamRes.statusMessage || 'Bad Gateway',
        payload
      )
    })
  })

  upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    upgraded = true
    clientSocket.setNoDelay?.(true)
    upstreamSocket.setNoDelay?.(true)

    // 原样回写 101 Switching Protocols 响应头（若客户端使用了 openai-insecure-api-key 子协议且上游选定了 realtime，则保持一致）
    let handshake = 'HTTP/1.1 101 Switching Protocols\r\n'
    for (const [k, v] of Object.entries(upstreamRes.headers || {})) {
      if (v === undefined) {
        continue
      }
      if (Array.isArray(v)) {
        for (const item of v) {
          handshake += `${k}: ${item}\r\n`
        }
      } else {
        handshake += `${k}: ${v}\r\n`
      }
    }
    handshake += '\r\n'
    clientSocket.write(handshake)

    if (head && head.length > 0) {
      upstreamSocket.write(head)
    }

    let closed = false
    let maxTimer = null
    let idleTimer = null

    const closeTunnel = (wsCode, reason) => {
      if (closed) {
        return
      }
      closed = true
      if (maxTimer) {
        clearTimeout(maxTimer)
        maxTimer = null
      }
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      if (wsCode && !clientSocket.destroyed) {
        try {
          clientSocket.end(buildWsCloseFrame(wsCode, reason))
        } catch {
          clientSocket.destroy()
        }
      } else {
        try {
          clientSocket.end()
        } catch {
          clientSocket.destroy()
        }
      }
      try {
        upstreamSocket.end()
      } catch {
        upstreamSocket.destroy()
      }
      const forceDestroyTimer = setTimeout(() => {
        if (!clientSocket.destroyed) {
          clientSocket.destroy()
        }
        if (!upstreamSocket.destroyed) {
          upstreamSocket.destroy()
        }
      }, 50)
      forceDestroyTimer.unref?.()
    }

    const refreshIdleTimer = () => {
      if (closed || idleTimeoutMs <= 0) {
        return
      }
      if (idleTimer) {
        clearTimeout(idleTimer)
      }
      idleTimer = setTimeout(() => {
        logger.info(`⏱️ Closing idle Realtime WebSocket for key ${apiKeyData.id}`)
        closeTunnel(1000, 'Idle timeout')
      }, idleTimeoutMs)
      idleTimer.unref?.()
    }

    if (maxDurationMs > 0) {
      maxTimer = setTimeout(() => {
        logger.info(`⏱️ Max session duration reached for Realtime WebSocket key ${apiKeyData.id}`)
        closeTunnel(1000, 'Max session duration reached')
      }, maxDurationMs)
      maxTimer.unref?.()
    }
    refreshIdleTimer()

    const frameTap = new WsServerFrameTap((responseObj) => {
      const usage = responseObj?.usage
      if (!usage || !apiKeyData.id) {
        return
      }
      const effectiveModel = responseObj.model || requestedModel
      const totalInput = Number(usage.input_tokens) || 0
      const cached =
        Number(
          usage.input_token_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens
        ) || 0
      const actualInput = Math.max(0, totalInput - cached)
      const outputTokens = Number(usage.output_tokens) || 0

      if (actualInput <= 0 && outputTokens <= 0 && cached <= 0) {
        return
      }

      apiKeyService
        .recordUsage(
          apiKeyData.id,
          actualInput,
          outputTokens,
          0,
          cached,
          effectiveModel,
          selected.accountId,
          'openai-responses',
          null,
          null
        )
        .then(async (costs) => {
          if (req.rateLimitInfo) {
            await updateRateLimitCounters(
              req.rateLimitInfo,
              {
                inputTokens: actualInput,
                outputTokens,
                cacheCreateTokens: 0,
                cacheReadTokens: cached
              },
              effectiveModel,
              apiKeyData.id,
              'openai-responses',
              null,
              costs
            )
          }
          if (await isApiKeyOverCostLimitLive(apiKeyData)) {
            logger.warn(
              `🚫 Realtime WebSocket quota exceeded mid-session for key ${apiKeyData.id}, terminating call`
            )
            closeTunnel(1008, 'API key cost quota exceeded')
          }
        })
        .catch((err) => {
          logger.error('Failed to record Realtime WebSocket turn usage:', err)
        })
    })

    if (upstreamHead && upstreamHead.length > 0) {
      frameTap.feed(upstreamHead)
      clientSocket.write(upstreamHead)
    }

    // 双向背压管道直通（零缓冲音频帧）
    upstreamSocket.on('data', (chunk) => {
      refreshIdleTimer()
      frameTap.feed(chunk)
      if (!clientSocket.destroyed) {
        const ok = clientSocket.write(chunk)
        if (ok === false) {
          upstreamSocket.pause()
          clientSocket.once('drain', () => {
            if (!upstreamSocket.destroyed) {
              upstreamSocket.resume()
            }
          })
        }
      }
    })

    clientSocket.on('data', (chunk) => {
      refreshIdleTimer()
      if (!upstreamSocket.destroyed) {
        const ok = upstreamSocket.write(chunk)
        if (ok === false) {
          clientSocket.pause()
          upstreamSocket.once('drain', () => {
            if (!clientSocket.destroyed) {
              clientSocket.resume()
            }
          })
        }
      }
    })

    upstreamSocket.on('end', () => closeTunnel())
    upstreamSocket.on('close', () => closeTunnel())
    upstreamSocket.on('error', () => closeTunnel())
    clientSocket.on('end', () => closeTunnel())
    clientSocket.on('close', () => closeTunnel())
    clientSocket.on('error', () => closeTunnel())
  })

  upstreamReq.on('timeout', () => {
    if (!upgraded) {
      upstreamReq.destroy(new Error('Upstream WebSocket upgrade timeout'))
    }
  })

  upstreamReq.on('error', (err) => {
    if (!upgraded) {
      logger.error('Realtime WebSocket upstream connect error:', err.message)
      writeHttpJsonAndClose(clientSocket, 502, 'Bad Gateway', {
        error: { message: 'Failed to connect to upstream Realtime WebSocket' }
      })
    }
  })

  clientSocket.once('close', () => {
    if (!upgraded && !upstreamReq.destroyed) {
      upstreamReq.destroy()
    }
  })

  upstreamReq.end()
}

function attachRealtimeUpgradeHandler(httpServer) {
  if (!httpServer || typeof httpServer.on !== 'function') {
    return
  }
  httpServer.on('upgrade', (req, socket, head) => {
    handleRealtimeWsUpgrade(req, socket, head).catch((err) => {
      logger.error('Unhandled Realtime WebSocket upgrade error:', err)
      writeHttpJsonAndClose(socket, 500, 'Internal Server Error', {
        error: { message: 'Internal WebSocket upgrade error' }
      })
    })
  })
}

module.exports = {
  attachRealtimeUpgradeHandler,
  handleRealtimeWsUpgrade,
  WsServerFrameTap,
  extractWsApiKeyAndSanitize
}
