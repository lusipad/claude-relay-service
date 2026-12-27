'use strict'

const http = require('http')
const https = require('https')
const zlib = require('zlib')
const crypto = require('crypto')
const logger = require('../../utils/logger')
const config = require('../../../config/config')
const ProxyHelper = require('../../utils/proxyHelper')
const { filterForOpenAI } = require('../../utils/headerFilter')
const { getSafeMessage } = require('../../utils/errorSanitizer')
const { updateRateLimitCounters } = require('../../utils/rateLimitHelper')
const { createOpenAIResponsesSSEParser } = require('../../utils/sseParser')
const unifiedOpenAIScheduler = require('../scheduler/unifiedOpenAIScheduler')
const openaiAccountService = require('../account/openaiAccountService')
const openaiResponsesAccountService = require('../account/openaiResponsesAccountService')
const apiKeyService = require('../apiKeyService')

const CODEX_RESPONSES_ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses'
const CODEX_TRANSCRIBE_ENDPOINT = 'https://chatgpt.com/backend-api/transcribe'
const CODEX_IMAGES_HOST_MODEL = process.env.CODEX_IMAGES_HOST_MODEL || 'gpt-5.4'
const DEFAULT_CODEX_ORIGINATOR = 'codex_cli_rs'
const DEFAULT_CODEX_USER_AGENT = 'codex_cli_rs/0.144.5'

const MAX_AUDIO_UPLOAD_BYTES = (parseInt(process.env.MAX_AUDIO_UPLOAD_MB, 10) || 25) * 1024 * 1024
const MAX_IMAGE_EDIT_UPLOAD_BYTES =
  (parseInt(process.env.MAX_IMAGE_UPLOAD_MB, 10) || 50) * 1024 * 1024
const MAX_SHARED_IMAGES_PER_REQUEST = parseInt(process.env.MAX_SHARED_IMAGES_PER_REQUEST, 10) || 4

const KEEP_ALIVE_OPTIONS = { keepAlive: true, maxSockets: 128, maxFreeSockets: 32 }
const directHttpAgent = new http.Agent(KEEP_ALIVE_OPTIONS)
const directHttpsAgent = new https.Agent(KEEP_ALIVE_OPTIONS)

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer'
])

function normalizeBaseApiV1(baseApiRaw) {
  const base = (baseApiRaw || 'https://api.openai.com/v1').replace(/\/+$/, '')
  return base
}

function isModelRestrictedForApiKey(apiKeyData, modelName) {
  if (!apiKeyData || !apiKeyData.enableModelRestriction || !modelName) {
    return false
  }
  const list = Array.isArray(apiKeyData.restrictedModels) ? apiKeyData.restrictedModels : []
  if (list.length === 0) {
    return false
  }
  const target = String(modelName).trim().toLowerCase()
  for (let i = 0; i < list.length; i++) {
    const pattern = String(list[i] || '')
      .trim()
      .toLowerCase()
    if (!pattern) {
      continue
    }
    if (pattern === target) {
      return true
    }
    if (pattern.endsWith('*') && target.startsWith(pattern.slice(0, -1))) {
      return true
    }
  }
  return false
}

function resolveAgent(urlObj, proxy) {
  const proxyAgent = ProxyHelper.createProxyAgent(proxy)
  if (proxyAgent) {
    return proxyAgent
  }
  return urlObj.protocol === 'https:' ? directHttpsAgent : directHttpAgent
}

function parseAccountProxy(rawProxy) {
  if (!rawProxy) {
    return null
  }
  if (typeof rawProxy === 'object') {
    return rawProxy
  }
  try {
    return JSON.parse(rawProxy)
  } catch {
    return null
  }
}

/**
 * 选择账号：支持要求必须是 openai-responses（标准 Platform API，如 TTS / Translations / Edits）
 * 或同时支持 openai（ChatGPT Codex OAuth）与 openai-responses。
 */
async function selectMediaAccount(apiKeyData, sessionHash, requestedModel, options = {}) {
  const { requirePlatformApi = false } = options
  const result = await unifiedOpenAIScheduler.selectAccountForApiKey(
    apiKeyData,
    sessionHash,
    requestedModel
  )

  if (!result || !result.accountId) {
    const err = new Error('No available OpenAI account found')
    err.statusCode = 402
    throw err
  }

  if (result.accountType === 'openai-responses') {
    const account = await openaiResponsesAccountService.getAccount(result.accountId)
    if (!account || !account.apiKey) {
      const err = new Error(`OpenAI-Responses account ${result.accountId} has no valid apiKey`)
      err.statusCode = 403
      throw err
    }
    return {
      accountId: result.accountId,
      accountType: 'openai-responses',
      account,
      accessToken: account.apiKey,
      proxy: parseAccountProxy(account.proxy)
    }
  }

  if (requirePlatformApi) {
    const err = new Error(
      'This endpoint requires an OpenAI Platform API (openai-responses) account; ChatGPT Codex OAuth accounts do not expose this endpoint upstream'
    )
    err.statusCode = 400
    throw err
  }

  let account = await openaiAccountService.getAccount(result.accountId)
  if (!account || !account.accessToken) {
    const err = new Error(`OpenAI account ${result.accountId} has no valid accessToken`)
    err.statusCode = 403
    throw err
  }

  if (openaiAccountService.isTokenExpired(account) && account.refreshToken) {
    await openaiAccountService.refreshAccountToken(result.accountId)
    account = await openaiAccountService.getAccount(result.accountId)
  }

  const accessToken = openaiAccountService.decrypt(account.accessToken)
  if (!accessToken) {
    const err = new Error('Failed to decrypt OpenAI accessToken')
    err.statusCode = 403
    throw err
  }

  return {
    accountId: result.accountId,
    accountType: 'openai',
    account,
    accessToken,
    proxy: parseAccountProxy(account.proxy)
  }
}

function recordMediaUsageAsync({
  req,
  apiKeyData,
  accountId,
  accountType,
  model,
  inputTokens,
  outputTokens,
  cacheReadTokens = 0,
  channelTag = 'openai-media'
}) {
  if (!apiKeyData?.id || (inputTokens <= 0 && outputTokens <= 0 && cacheReadTokens <= 0)) {
    return
  }

  apiKeyService
    .recordUsage(
      apiKeyData.id,
      inputTokens,
      outputTokens,
      0,
      cacheReadTokens,
      model,
      accountId,
      accountType,
      null,
      null
    )
    .then((costs) => {
      if (req?.rateLimitInfo) {
        return updateRateLimitCounters(
          req.rateLimitInfo,
          {
            inputTokens,
            outputTokens,
            cacheCreateTokens: 0,
            cacheReadTokens
          },
          model,
          apiKeyData.id,
          accountType,
          null,
          costs
        )
      }
      return null
    })
    .catch((err) => {
      logger.error(`Failed to record ${channelTag} usage:`, err)
    })
}

function decompressIfNeeded(buf, encodingHeader) {
  if (!buf || !buf.length || !encodingHeader) {
    return buf
  }
  const enc = String(encodingHeader).toLowerCase().trim()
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
  } catch {
    // 返回原始 buffer
  }
  return buf
}

/**
 * 零缓冲请求流 -> 上游流式管道（用于 multipart/form-data 音频上传与图片编辑上传）
 */
function streamRequestToUpstream({
  req,
  res,
  targetUrl,
  upstreamHeaders,
  proxy,
  maxUploadBytes,
  timeoutMs,
  onCompleteJson
}) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(targetUrl)
    const isHttps = parsedUrl.protocol === 'https:'
    const transport = isHttps ? https : http
    const agent = resolveAgent(parsedUrl, proxy)

    let uploadedBytes = 0
    let abortedForSize = false

    const upstreamReq = transport.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        headers: upstreamHeaders,
        agent,
        timeout: timeoutMs
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode || 500
        res.status(status)

        for (const [k, v] of Object.entries(upstreamRes.headers || {})) {
          const lower = k.toLowerCase()
          if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower) || lower === 'content-encoding') {
            continue
          }
          if (lower === 'content-length') {
            continue
          }
          if (v !== undefined) {
            res.setHeader(k, v)
          }
        }

        const sourceStream = (() => {
          const enc = String(upstreamRes.headers?.['content-encoding'] || '')
            .toLowerCase()
            .trim()
          if (enc === 'gzip' || enc === 'x-gzip') {
            return upstreamRes.pipe(zlib.createGunzip())
          }
          if (enc === 'deflate') {
            return upstreamRes.pipe(zlib.createInflate())
          }
          if (enc === 'br' && typeof zlib.createBrotliDecompress === 'function') {
            return upstreamRes.pipe(zlib.createBrotliDecompress())
          }
          return upstreamRes
        })()

        // 采样尾包（最多 16 KB）以提取 JSON usage 字段，同时直接流式写入客户端（零全量缓冲）
        let tailSample = ''
        const MAX_TAIL_SAMPLE = 16384
        let paused = false

        const onDrain = () => {
          paused = false
          if (!sourceStream.destroyed && typeof sourceStream.resume === 'function') {
            sourceStream.resume()
          }
        }

        sourceStream.on('data', (chunk) => {
          if (!res.destroyed) {
            const ok = res.write(chunk)
            if (ok === false && !paused && typeof sourceStream.pause === 'function') {
              paused = true
              sourceStream.pause()
              res.once('drain', onDrain)
            }
          }

          if (onCompleteJson && status >= 200 && status < 300) {
            const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
            const combined = tailSample + str
            tailSample =
              combined.length > MAX_TAIL_SAMPLE
                ? combined.slice(combined.length - MAX_TAIL_SAMPLE)
                : combined
          }
        })

        sourceStream.on('end', () => {
          res.removeListener('drain', onDrain)
          if (!res.writableEnded) {
            res.end()
          }
          if (onCompleteJson && status >= 200 && status < 300) {
            try {
              onCompleteJson({ status, tailSample, uploadedBytes })
            } catch (cbErr) {
              logger.debug('Media post-stream usage parse skipped:', cbErr.message)
            }
          }
          resolve({ status, uploadedBytes })
        })

        sourceStream.on('error', (streamErr) => {
          res.removeListener('drain', onDrain)
          reject(streamErr)
        })
      }
    )

    upstreamReq.on('timeout', () => {
      const err = new Error(`Upstream media request timeout after ${timeoutMs}ms`)
      err.code = 'ETIMEDOUT'
      upstreamReq.destroy(err)
    })

    upstreamReq.on('error', (err) => {
      if (!abortedForSize) {
        reject(err)
      }
    })

    const onClientAbort = () => {
      if (!upstreamReq.destroyed) {
        upstreamReq.destroy()
      }
    }
    req.once('aborted', onClientAbort)
    res.once('close', () => {
      req.removeListener('aborted', onClientAbort)
    })

    if (Buffer.isBuffer(req.rawBody) && req.rawBody.length > 0) {
      uploadedBytes = req.rawBody.length
      if (maxUploadBytes > 0 && uploadedBytes > maxUploadBytes) {
        abortedForSize = true
        upstreamReq.destroy()
        const sizeErr = new Error(
          `Upload size ${uploadedBytes} bytes exceeds maximum allowed ${maxUploadBytes} bytes`
        )
        sizeErr.statusCode = 413
        return reject(sizeErr)
      }
      const buf = req.rawBody
      req.rawBody = null
      upstreamReq.end(buf)
      return
    }

    if (req.readableEnded && req.body && typeof req.body === 'object') {
      const serialized = Buffer.from(JSON.stringify(req.body), 'utf8')
      uploadedBytes = serialized.length
      upstreamReq.end(serialized)
      return
    }

    let upstreamPaused = false
    const onUpstreamDrain = () => {
      upstreamPaused = false
      if (!req.destroyed && typeof req.resume === 'function') {
        req.resume()
      }
    }

    req.on('data', (chunk) => {
      if (abortedForSize) {
        return
      }
      uploadedBytes += chunk.length
      if (maxUploadBytes > 0 && uploadedBytes > maxUploadBytes) {
        abortedForSize = true
        upstreamReq.removeListener('drain', onUpstreamDrain)
        upstreamReq.destroy()
        const sizeErr = new Error(
          `Upload size exceeds maximum allowed ${Math.round(maxUploadBytes / (1024 * 1024))}MB`
        )
        sizeErr.statusCode = 413
        reject(sizeErr)
        return
      }
      const ok = upstreamReq.write(chunk)
      if (ok === false && !upstreamPaused && typeof req.pause === 'function') {
        upstreamPaused = true
        req.pause()
        upstreamReq.once('drain', onUpstreamDrain)
      }
    })

    req.on('end', () => {
      upstreamReq.removeListener('drain', onUpstreamDrain)
      if (!abortedForSize && !upstreamReq.writableEnded) {
        upstreamReq.end()
      }
    })

    req.on('error', (err) => {
      upstreamReq.removeListener('drain', onUpstreamDrain)
      upstreamReq.destroy()
      reject(err)
    })
  })
}

function extractUsageFromTailSample(tailSample) {
  if (!tailSample) {
    return null
  }
  try {
    const parsed = JSON.parse(tailSample)
    if (parsed && typeof parsed.usage === 'object') {
      return { usage: parsed.usage, model: parsed.model || null }
    }
  } catch {
    // 若响应超过 16KB（如携带多张 Base64 大图的 /images/generations 响应），直接从尾部切片提取 "usage":{...}
    const idx = tailSample.lastIndexOf('"usage"')
    if (idx !== -1) {
      const braceStart = tailSample.indexOf('{', idx + 7)
      if (braceStart !== -1) {
        let depth = 0
        let inStr = false
        let esc = false
        for (let i = braceStart; i < tailSample.length; i++) {
          const c = tailSample.charCodeAt(i)
          if (inStr) {
            if (esc) {
              esc = false
            } else if (c === 92) {
              esc = true
            } else if (c === 34) {
              inStr = false
            }
            continue
          }
          if (c === 34) {
            inStr = true
          } else if (c === 123) {
            depth++
          } else if (c === 125) {
            depth--
            if (depth === 0) {
              try {
                return {
                  usage: JSON.parse(tailSample.slice(braceStart, i + 1)),
                  model: null
                }
              } catch {
                return null
              }
            }
          }
        }
      }
    }
  }
  return null
}

/**
 * 1. 显式拦截 WebRTC SDP / 客户端直连临时凭证端点，防止多人共享场景下泄露拼车用户真实本地 IP
 */
function handleBlockedWebRtc(req, res) {
  const apiKeyId = req.apiKey?.id || 'unknown'
  logger.security(
    `🛡️ Blocked WebRTC direct-media request ${req.originalUrl} for shared key ${apiKeyId} (IP leak protection)`
  )
  return res.status(403).json({
    error: {
      message:
        'WebRTC direct media endpoints (/realtime/calls, /realtime/sessions, /realtime/client_secrets) are disabled in shared relay mode to prevent client IP exposure. Use server-proxied WebSocket (/openai/v1/realtime) or HTTP audio endpoints instead.',
      type: 'permission_denied',
      code: 'webrtc_disabled_in_shared_mode'
    }
  })
}

/**
 * 2. 语音听写与音频转写（支持 Codex OAuth backend-api/transcribe 与 Platform API /v1/audio/transcriptions）
 */
async function handleAudioTranscription(req, res) {
  const apiKeyData = req.apiKey || {}
  if (!apiKeyService.hasPermission(apiKeyData.permissions, 'openai')) {
    return res.status(403).json({
      error: {
        message: 'This API key does not have permission to access OpenAI',
        type: 'permission_denied',
        code: 'permission_denied'
      }
    })
  }

  const contentLength = parseInt(req.headers['content-length'] || '0', 10)
  if (contentLength > MAX_AUDIO_UPLOAD_BYTES) {
    return res.status(413).json({
      error: {
        message: `Audio upload exceeds maximum allowed size of ${Math.round(MAX_AUDIO_UPLOAD_BYTES / (1024 * 1024))}MB`,
        type: 'invalid_request_error'
      }
    })
  }

  const requestedModel = req.query?.model || req.body?.model || 'gpt-4o-transcribe'
  if (isModelRestrictedForApiKey(apiKeyData, requestedModel)) {
    return res.status(403).json({
      error: {
        message: `Access to model "${requestedModel}" is restricted for this API key`,
        type: 'permission_denied'
      }
    })
  }

  try {
    const isTranslation = req.path.includes('/translations')
    const { accountId, accountType, account, accessToken, proxy } = await selectMediaAccount(
      apiKeyData,
      null,
      requestedModel,
      { requirePlatformApi: isTranslation }
    )

    const filteredIncoming = filterForOpenAI(req.headers)
    const upstreamHeaders = {
      ...filteredIncoming,
      'Accept-Encoding': 'identity'
    }

    if (req.headers['content-type']) {
      upstreamHeaders['Content-Type'] = req.headers['content-type']
    }
    if (req.headers['content-length'] && !Buffer.isBuffer(req.rawBody)) {
      upstreamHeaders['Content-Length'] = req.headers['content-length']
    }

    let targetUrl
    if (accountType === 'openai') {
      targetUrl = CODEX_TRANSCRIBE_ENDPOINT
      upstreamHeaders.Authorization = `Bearer ${accessToken}`
      upstreamHeaders['chatgpt-account-id'] =
        account.accountId || account.chatgptUserId || accountId
      if (!upstreamHeaders['user-agent'] && !upstreamHeaders['User-Agent']) {
        upstreamHeaders['User-Agent'] = DEFAULT_CODEX_USER_AGENT
      }
      if (!upstreamHeaders.originator) {
        upstreamHeaders.originator = DEFAULT_CODEX_ORIGINATOR
      }
    } else {
      const baseV1 = normalizeBaseApiV1(account.baseApi)
      const subPath = isTranslation ? '/audio/translations' : '/audio/transcriptions'
      targetUrl = `${baseV1}${subPath}`
      upstreamHeaders.Authorization = `Bearer ${accessToken}`
      if (account.userAgent) {
        upstreamHeaders['User-Agent'] = account.userAgent
      }
    }

    await streamRequestToUpstream({
      req,
      res,
      targetUrl,
      upstreamHeaders,
      proxy,
      maxUploadBytes: MAX_AUDIO_UPLOAD_BYTES,
      timeoutMs: config.requestTimeout || 120000,
      onCompleteJson: ({ tailSample, uploadedBytes }) => {
        const extracted = extractUsageFromTailSample(tailSample)
        const usage = extracted?.usage
        const effectiveModel = extracted?.model || requestedModel
        const inputTokens =
          Number(usage?.input_tokens ?? usage?.prompt_tokens) ||
          Math.max(50, Math.ceil((uploadedBytes || 16000) / 320))
        const outputTokens = Number(usage?.output_tokens ?? usage?.completion_tokens) || 0
        recordMediaUsageAsync({
          req,
          apiKeyData,
          accountId,
          accountType,
          model: effectiveModel,
          inputTokens,
          outputTokens,
          channelTag: 'openai-audio-transcribe'
        })
      }
    })
  } catch (error) {
    const status = error.statusCode || 500
    logger.error('Audio transcription relay error:', error.message)
    if (!res.headersSent) {
      res.status(status).json({
        error: {
          message: getSafeMessage(error),
          type: status >= 400 && status < 500 ? 'invalid_request_error' : 'api_error'
        }
      })
    }
  }
}

/**
 * 3. 语音合成 TTS（/v1/audio/speech）零缓冲二进制音频流回传
 */
async function handleAudioSpeech(req, res) {
  const apiKeyData = req.apiKey || {}
  if (!apiKeyService.hasPermission(apiKeyData.permissions, 'openai')) {
    return res.status(403).json({
      error: {
        message: 'This API key does not have permission to access OpenAI',
        type: 'permission_denied',
        code: 'permission_denied'
      }
    })
  }

  const body = req.body || {}
  const model = String(body.model || 'gpt-4o-mini-tts').trim()
  const inputText = typeof body.input === 'string' ? body.input : ''
  if (!inputText) {
    return res.status(400).json({
      error: { message: 'input text is required', type: 'invalid_request_error' }
    })
  }

  if (isModelRestrictedForApiKey(apiKeyData, model)) {
    return res.status(403).json({
      error: {
        message: `Access to model "${model}" is restricted for this API key`,
        type: 'permission_denied'
      }
    })
  }

  try {
    const { accountId, accountType, account, accessToken, proxy } = await selectMediaAccount(
      apiKeyData,
      null,
      model,
      { requirePlatformApi: true }
    )

    const payloadBuf = Buffer.isBuffer(req.rawBody)
      ? req.rawBody
      : Buffer.from(JSON.stringify(body), 'utf8')
    req.rawBody = null

    const baseV1 = normalizeBaseApiV1(account.baseApi)
    const targetUrl = `${baseV1}/audio/speech`
    const parsedUrl = new URL(targetUrl)
    const isHttps = parsedUrl.protocol === 'https:'
    const transport = isHttps ? https : http
    const agent = resolveAgent(parsedUrl, proxy)

    const filteredIncoming = filterForOpenAI(req.headers)
    const upstreamHeaders = {
      ...filteredIncoming,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Content-Length': String(payloadBuf.length),
      'Accept-Encoding': 'identity'
    }
    if (account.userAgent) {
      upstreamHeaders['User-Agent'] = account.userAgent
    }

    await new Promise((resolve, reject) => {
      const upstreamReq = transport.request(
        {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (isHttps ? 443 : 80),
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method: 'POST',
          headers: upstreamHeaders,
          agent,
          timeout: config.requestTimeout || 120000
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode || 500
          res.status(status)
          for (const [k, v] of Object.entries(upstreamRes.headers || {})) {
            if (!HOP_BY_HOP_RESPONSE_HEADERS.has(k.toLowerCase()) && v !== undefined) {
              res.setHeader(k, v)
            }
          }

          let audioBytes = 0
          let paused = false
          const onDrain = () => {
            paused = false
            if (!upstreamRes.destroyed && typeof upstreamRes.resume === 'function') {
              upstreamRes.resume()
            }
          }

          upstreamRes.on('data', (chunk) => {
            audioBytes += chunk.length
            if (!res.destroyed) {
              const ok = res.write(chunk)
              if (ok === false && !paused && typeof upstreamRes.pause === 'function') {
                paused = true
                upstreamRes.pause()
                res.once('drain', onDrain)
              }
            }
          })

          upstreamRes.on('end', () => {
            res.removeListener('drain', onDrain)
            if (!res.writableEnded) {
              res.end()
            }
            if (status >= 200 && status < 300) {
              const estimatedInputTokens = Math.max(1, Math.ceil(inputText.length / 3))
              const estimatedAudioOutputTokens = Math.max(25, Math.ceil(audioBytes / 160))
              recordMediaUsageAsync({
                req,
                apiKeyData,
                accountId,
                accountType,
                model,
                inputTokens: estimatedInputTokens,
                outputTokens: estimatedAudioOutputTokens,
                channelTag: 'openai-audio-speech'
              })
            }
            resolve()
          })

          upstreamRes.on('error', (err) => {
            res.removeListener('drain', onDrain)
            reject(err)
          })
        }
      )

      upstreamReq.on('timeout', () => {
        const err = new Error('Upstream audio speech timeout')
        err.code = 'ETIMEDOUT'
        upstreamReq.destroy(err)
      })
      upstreamReq.on('error', reject)
      req.once('aborted', () => {
        if (!upstreamReq.destroyed) {
          upstreamReq.destroy()
        }
      })
      upstreamReq.end(payloadBuf)
    })
  } catch (error) {
    const status = error.statusCode || 500
    logger.error('Audio speech relay error:', error.message)
    if (!res.headersSent) {
      res.status(status).json({
        error: {
          message: getSafeMessage(error),
          type: status >= 400 && status < 500 ? 'invalid_request_error' : 'api_error'
        }
      })
    }
  }
}

/**
 * 在 Codex OAuth 账号（无独立 /images/generations 端点）上调用原生 Codex image_generation 工具执行生图
 */
async function executeCodexNativeImageGeneration({
  req,
  res,
  body,
  imageModel,
  n,
  apiKeyData,
  accountId,
  account,
  accessToken,
  proxy,
  sessionHash
}) {
  const tool = { type: 'image_generation', action: 'generate', model: imageModel }
  if (body.size) {
    tool.size = String(body.size)
  }
  if (body.quality) {
    tool.quality = String(body.quality)
  }
  if (body.background) {
    tool.background = String(body.background)
  }
  if (body.output_format) {
    tool.output_format = String(body.output_format)
  }
  if (body.moderation) {
    tool.moderation = String(body.moderation)
  }
  if (Number.isInteger(body.output_compression)) {
    tool.output_compression = body.output_compression
  }
  if (n > 1) {
    tool.n = n
  }

  const payloadBuf = Buffer.from(
    JSON.stringify({
      instructions: '',
      stream: true,
      reasoning: { effort: 'low', summary: 'auto' },
      parallel_tool_calls: true,
      model: CODEX_IMAGES_HOST_MODEL,
      store: false,
      tool_choice: { type: 'image_generation' },
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: String(body.prompt).trim() }]
        }
      ],
      tools: [tool]
    }),
    'utf8'
  )

  const parsedUrl = new URL(CODEX_RESPONSES_ENDPOINT)
  const agent = resolveAgent(parsedUrl, proxy)
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'chatgpt-account-id': account.accountId || account.chatgptUserId || accountId,
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
    'Content-Length': String(payloadBuf.length),
    'Accept-Encoding': 'identity',
    originator: DEFAULT_CODEX_ORIGINATOR,
    'User-Agent': DEFAULT_CODEX_USER_AGENT
  }

  await new Promise((resolve, reject) => {
    const upstreamReq = https.request(
      {
        hostname: parsedUrl.hostname,
        port: 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        headers,
        agent,
        timeout: config.requestTimeout || 300000
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode || 500
        if (status < 200 || status >= 300) {
          const errChunks = []
          upstreamRes.on('data', (c) => errChunks.push(c))
          upstreamRes.on('end', async () => {
            const rawErr = decompressIfNeeded(
              Buffer.concat(errChunks),
              upstreamRes.headers?.['content-encoding']
            ).toString('utf8')

            if (status === 429) {
              unifiedOpenAIScheduler
                .markAccountRateLimited(accountId, 'openai', sessionHash, null)
                .catch(() => {})
            } else if (status === 401 || status === 402) {
              unifiedOpenAIScheduler
                .markAccountUnauthorized(accountId, 'openai', sessionHash, `HTTP ${status}`)
                .catch(() => {})
            }

            let parsedErr = null
            try {
              parsedErr = JSON.parse(rawErr)
            } catch {
              parsedErr = {
                error: { message: getSafeMessage(rawErr || `Upstream HTTP ${status}`) }
              }
            }
            if (!res.headersSent) {
              res.status(status).json(parsedErr)
            }
            resolve()
          })
          upstreamRes.on('error', reject)
          return
        }

        // 流式解析 Codex SSE 中的 image_generation_call 结果与 response.completed usage
        const images = []
        let usageData = null
        const lineParser = createOpenAIResponsesSSEParser()
        let lineBuf = ''

        upstreamRes.on('data', (chunk) => {
          const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)

          // 1. 提取 response.completed 的精确 usage
          const events = lineParser.feed(str)
          for (let i = 0; i < events.length; i++) {
            const ev = events[i]
            if (
              ev.type === 'data' &&
              ev.data?.type === 'response.completed' &&
              ev.data.response?.usage
            ) {
              usageData = ev.data.response.usage
            }
          }

          // 2. 仅当行内包含 image_generation_call 且处于完成态时提取 result Base64（跳过 partial_image 中间帧！）
          lineBuf += str
          let nlIdx
          while ((nlIdx = lineBuf.indexOf('\n')) !== -1) {
            const line = lineBuf.slice(0, nlIdx).trim()
            lineBuf = lineBuf.slice(nlIdx + 1)
            if (
              line.startsWith('data: ') &&
              line.includes('"image_generation_call"') &&
              !line.includes('partial_image') &&
              (line.includes('response.output_item.done') || line.includes('"status":"completed"'))
            ) {
              try {
                const parsed = JSON.parse(line.slice(6))
                const item = parsed.item || null
                if (
                  item &&
                  item.type === 'image_generation_call' &&
                  typeof item.result === 'string'
                ) {
                  images.push({
                    b64_json: item.result,
                    ...(item.revised_prompt ? { revised_prompt: item.revised_prompt } : {})
                  })
                }
              } catch {
                // 忽略非标准帧
              }
            }
          }
        })

        upstreamRes.on('end', () => {
          if (images.length === 0) {
            if (!res.headersSent) {
              res.status(502).json({
                error: {
                  message: 'Upstream completed without returning generated image data',
                  type: 'api_error'
                }
              })
            }
            return resolve()
          }

          const inputTokens = Number(usageData?.input_tokens) || 200
          const cacheReadTokens = Number(usageData?.input_tokens_details?.cached_tokens) || 0
          const actualInput = Math.max(0, inputTokens - cacheReadTokens)
          const outputTokens = Number(usageData?.output_tokens) || images.length * 4160

          res.status(200).json({
            created: Math.floor(Date.now() / 1000),
            data: images,
            usage: usageData || {
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              total_tokens: inputTokens + outputTokens
            }
          })

          recordMediaUsageAsync({
            req,
            apiKeyData,
            accountId,
            accountType: 'openai',
            model: imageModel,
            inputTokens: actualInput,
            outputTokens,
            cacheReadTokens,
            channelTag: 'openai-codex-images'
          })
          resolve()
        })

        upstreamRes.on('error', reject)
      }
    )

    upstreamReq.on('timeout', () => {
      const err = new Error('Codex image generation timeout')
      err.code = 'ETIMEDOUT'
      upstreamReq.destroy(err)
    })
    upstreamReq.on('error', reject)
    req.once('aborted', () => {
      if (!upstreamReq.destroyed) {
        upstreamReq.destroy()
      }
    })
    upstreamReq.end(payloadBuf)
  })
}

/**
 * 4. 生图与改图接口（/v1/images/generations & /v1/images/edits）
 * - 多人共享安全护栏：限制单次最大张数 n、强制校验 API Key 模型黑名单、全程走服务端代理隐藏客户端 IP、精准扣减图像 Token 额度
 */
async function handleImageGeneration(req, res) {
  const apiKeyData = req.apiKey || {}
  if (!apiKeyService.hasPermission(apiKeyData.permissions, 'openai')) {
    return res.status(403).json({
      error: {
        message: 'This API key does not have permission to access OpenAI',
        type: 'permission_denied',
        code: 'permission_denied'
      }
    })
  }

  const isEditRoute = req.path.includes('/edits')
  const body = req.body || {}
  const imageModel = String(req.query?.model || body.model || 'gpt-image-1.5').trim()

  if (isModelRestrictedForApiKey(apiKeyData, imageModel)) {
    return res.status(403).json({
      error: {
        message: `Access to image model "${imageModel}" is restricted for this API key`,
        type: 'permission_denied'
      }
    })
  }

  if (!isEditRoute) {
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    if (!prompt) {
      return res.status(400).json({
        error: { message: 'prompt is required', type: 'invalid_request_error' }
      })
    }

    if (body.n !== undefined) {
      if (!Number.isInteger(body.n) || body.n < 1 || body.n > MAX_SHARED_IMAGES_PER_REQUEST) {
        return res.status(400).json({
          error: {
            message: `n must be an integer between 1 and ${MAX_SHARED_IMAGES_PER_REQUEST} in shared relay mode`,
            type: 'invalid_request_error'
          }
        })
      }
    }
  }

  const n = Number.isInteger(body.n) ? body.n : 1
  const sessionId = req.headers.session_id || body.session_id || null
  const sessionHash = sessionId
    ? crypto.createHash('sha256').update(String(sessionId)).digest('hex')
    : null

  try {
    const { accountId, accountType, account, accessToken, proxy } = await selectMediaAccount(
      apiKeyData,
      sessionHash,
      imageModel,
      { requirePlatformApi: isEditRoute }
    )

    req.rawBody = null

    if (accountType === 'openai' && !isEditRoute) {
      return await executeCodexNativeImageGeneration({
        req,
        res,
        body,
        imageModel,
        n,
        apiKeyData,
        accountId,
        account,
        accessToken,
        proxy,
        sessionHash
      })
    }

    const baseV1 = normalizeBaseApiV1(account.baseApi)
    const targetUrl = `${baseV1}${isEditRoute ? '/images/edits' : '/images/generations'}`
    const filteredIncoming = filterForOpenAI(req.headers)
    const upstreamHeaders = {
      ...filteredIncoming,
      Authorization: `Bearer ${accessToken}`,
      'Accept-Encoding': 'identity'
    }
    if (req.headers['content-type']) {
      upstreamHeaders['Content-Type'] = req.headers['content-type']
    } else if (!isEditRoute) {
      upstreamHeaders['Content-Type'] = 'application/json'
    }
    if (account.userAgent) {
      upstreamHeaders['User-Agent'] = account.userAgent
    }

    if (!isEditRoute && body && typeof body === 'object') {
      req.rawBody = Buffer.from(JSON.stringify(body), 'utf8')
      upstreamHeaders['Content-Length'] = String(req.rawBody.length)
    } else if (req.headers['content-length']) {
      upstreamHeaders['Content-Length'] = req.headers['content-length']
    }

    await streamRequestToUpstream({
      req,
      res,
      targetUrl,
      upstreamHeaders,
      proxy,
      maxUploadBytes: MAX_IMAGE_EDIT_UPLOAD_BYTES,
      timeoutMs: config.requestTimeout || 300000,
      onCompleteJson: ({ tailSample }) => {
        const extracted = extractUsageFromTailSample(tailSample)
        const usage = extracted?.usage
        const inputTokens = Number(usage?.input_tokens ?? usage?.prompt_tokens) || 150
        const outputTokens = Number(usage?.output_tokens ?? usage?.completion_tokens) || n * 4160
        recordMediaUsageAsync({
          req,
          apiKeyData,
          accountId,
          accountType,
          model: imageModel,
          inputTokens,
          outputTokens,
          channelTag: isEditRoute ? 'openai-images-edit' : 'openai-images-gen'
        })
      }
    })
  } catch (error) {
    const status = error.statusCode || 500
    logger.error('Image relay error:', error.message)
    if (!res.headersSent) {
      res.status(status).json({
        error: {
          message: getSafeMessage(error),
          type: status >= 400 && status < 500 ? 'invalid_request_error' : 'api_error'
        }
      })
    }
  }
}

module.exports = {
  handleBlockedWebRtc,
  handleAudioTranscription,
  handleAudioSpeech,
  handleImageGeneration,
  isModelRestrictedForApiKey
}
