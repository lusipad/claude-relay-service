'use strict'

const http = require('http')
const net = require('net')
const crypto = require('crypto')
const express = require('express')
const request = require('supertest')

jest.mock('../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  api: jest.fn(),
  database: jest.fn(),
  security: jest.fn(),
  success: jest.fn(),
  isLevelEnabled: () => false
}))

jest.mock('../src/middleware/auth', () => ({
  authenticateApiKey: jest.fn((req, _res, next) => {
    req.apiKey = req._mockApiKey || {
      id: 'key-shared-1',
      name: 'Shared Pool Key',
      permissions: 'all',
      enableModelRestriction: false,
      restrictedModels: [],
      dailyCostLimit: 0,
      totalCostLimit: 0
    }
    next()
  })
}))

jest.mock('../src/services/scheduler/unifiedOpenAIScheduler', () => ({
  selectAccountForApiKey: jest.fn(),
  markAccountRateLimited: jest.fn().mockResolvedValue(undefined),
  markAccountUnauthorized: jest.fn().mockResolvedValue(undefined)
}))

jest.mock('../src/services/account/openaiAccountService', () => ({
  getAccount: jest.fn(),
  isTokenExpired: jest.fn(() => false),
  decrypt: jest.fn((v) => v),
  updateCodexUsageSnapshot: jest.fn().mockResolvedValue(undefined)
}))

jest.mock('../src/services/account/openaiResponsesAccountService', () => ({
  getAccount: jest.fn(),
  updateAccount: jest.fn().mockResolvedValue(undefined)
}))

jest.mock('../src/services/apiKeyService', () => ({
  hasPermission: jest.fn((perm) => !perm || perm === 'all' || perm === 'openai'),
  recordUsage: jest.fn().mockResolvedValue({ total: 0.05 })
}))

jest.mock('../src/models/redis', () => ({
  getDailyCost: jest.fn().mockResolvedValue(0),
  getCostStats: jest.fn().mockResolvedValue({ total: 0 }),
  getUsageStats: jest.fn().mockResolvedValue({})
}))

const unifiedOpenAIScheduler = require('../src/services/scheduler/unifiedOpenAIScheduler')
const openaiResponsesAccountService = require('../src/services/account/openaiResponsesAccountService')
const apiKeyService = require('../src/services/apiKeyService')
const redis = require('../src/models/redis')
const pricingService = require('../src/services/pricingService')
const CostCalculator = require('../src/utils/costCalculator')
const { createOpenAIResponsesSSEParser } = require('../src/utils/sseParser')
const openaiRoutes = require('../src/routes/openaiRoutes')
const {
  attachRealtimeUpgradeHandler,
  WsServerFrameTap
} = require('../src/services/relay/openaiRealtimeWsService')

function encodeUnmaskedWsTextFrame(str) {
  const payload = Buffer.from(str, 'utf8')
  let header
  if (payload.length < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x81
    header[1] = payload.length
  } else {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  }
  return Buffer.concat([header, payload])
}

describe('Multi-User Safe Voice, Realtime WebSocket, and Image Generation Suite', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('1. Image & Audio Pricing Retention', () => {
    test('retains and prices gpt-image, gpt-realtime, transcribe, and tts models accurately', () => {
      pricingService.pricingData = pricingService._compactPricingData({
        'gpt-5.5': {
          input_cost_per_token: 0.00000175,
          output_cost_per_token: 0.000014,
          litellm_provider: 'openai',
          mode: 'responses'
        },
        'gpt-image-1.5': {
          input_cost_per_token: 0.000005,
          output_cost_per_token: 0.00004,
          litellm_provider: 'openai',
          mode: 'image_generation'
        },
        'gpt-realtime': {
          input_cost_per_token: 0.000032,
          output_cost_per_token: 0.000064,
          litellm_provider: 'openai',
          mode: 'realtime'
        },
        'gpt-4o-transcribe': {
          input_cost_per_token: 0.0000025,
          output_cost_per_token: 0.00001,
          litellm_provider: 'openai',
          mode: 'audio_transcription'
        },
        'text-embedding-3-large': {
          input_cost_per_token: 0.00000013,
          litellm_provider: 'openai',
          mode: 'embedding'
        }
      })

      expect(pricingService.getModelPricing('gpt-image-1.5')).toBeTruthy()
      expect(pricingService.getModelPricing('gpt-image-2')).toBeTruthy()
      expect(pricingService.getModelPricing('gpt-realtime')).toBeTruthy()
      expect(pricingService.getModelPricing('gpt-4o-transcribe')).toBeTruthy()
      expect(pricingService.getModelPricing('text-embedding-3-large')).toBeNull()

      const imgCost = CostCalculator.calculateCost(
        { input_tokens: 200, output_tokens: 4160 },
        'gpt-image-2'
      )
      expect(imgCost.costs.total).toBeGreaterThan(0.16)

      const voiceCost = CostCalculator.calculateCost(
        { input_tokens: 1000, output_tokens: 2000 },
        'gpt-realtime'
      )
      expect(voiceCost.costs.total).toBeGreaterThan(0.15)
    })
  })

  describe('2. Zero-Parse Multi-MB Image SSE Stream Filter', () => {
    test('discards multi-MB partial_image SSE frames in O(1) memory and extracts usage from oversized response.completed', () => {
      const parser = createOpenAIResponsesSSEParser()
      const bigBase64 = 'A'.repeat(250 * 1024) // 250 KB Base64 image chunk (>32 KB threshold)

      // 1. Feed oversized partial_image across multiple chunks: should be discarded with 0 events
      const partialFrame = `data: {"type":"response.image_generation_call.partial_image","partial_image_b64":"${bigBase64}"}\n\n`
      for (let i = 0; i < partialFrame.length; i += 16384) {
        const out = parser.feed(partialFrame.slice(i, i + 16384))
        expect(out).toHaveLength(0)
        expect(parser.getRemaining().length).toBeLessThanOrEqual(32768)
      }
      expect(parser.getRemaining().length).toBe(0)

      // 2. Feed oversized response.completed carrying embedded Base64 image + trailing usage
      const completedFrame =
        'data: {"type":"response.completed","response":{"id":"resp_img_1","model":"gpt-5.5",' +
        `"output":[{"type":"image_generation_call","result":"${bigBase64}"}],` +
        '"usage":{"input_tokens":180,"input_tokens_details":{"cached_tokens":40},"output_tokens":4160,"total_tokens":4340}}}\n\n'

      const collected = []
      for (let i = 0; i < completedFrame.length; i += 16384) {
        collected.push(...parser.feed(completedFrame.slice(i, i + 16384)))
        expect(parser.getRemaining().length).toBeLessThanOrEqual(32768)
      }

      expect(collected).toHaveLength(1)
      expect(collected[0].type).toBe('data')
      expect(collected[0].data.type).toBe('response.completed')
      expect(collected[0].data.response.model).toBe('gpt-5.5')
      expect(collected[0].data.response.usage).toEqual({
        input_tokens: 180,
        input_tokens_details: { cached_tokens: 40 },
        output_tokens: 4160,
        total_tokens: 4340
      })
    })
  })

  describe('3. HTTP WebRTC Block, Audio Streaming & Image Generation Guardrails', () => {
    let upstreamServer
    let upstreamPort
    let lastUpstreamReq
    let app

    beforeAll(async () => {
      upstreamServer = http.createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          lastUpstreamReq = {
            url: req.url,
            headers: req.headers,
            body: Buffer.concat(chunks)
          }

          if (req.url === '/v1/audio/transcriptions') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                text: 'hello from shared relay',
                usage: { input_tokens: 320, output_tokens: 12, total_tokens: 332 }
              })
            )
            return
          }

          if (req.url === '/v1/audio/speech') {
            res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
            res.end(Buffer.alloc(3200, 0x55))
            return
          }

          if (req.url === '/v1/images/generations') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                created: 1760000000,
                data: [{ b64_json: 'aW1hZ2VfYmFzZTY0X2RhdGE=' }],
                usage: { input_tokens: 85, output_tokens: 4160, total_tokens: 4245 }
              })
            )
            return
          }

          res.writeHead(404)
          res.end()
        })
      })

      await new Promise((resolve) => {
        upstreamServer.listen(0, '127.0.0.1', () => {
          upstreamPort = upstreamServer.address().port
          resolve()
        })
      })

      app = express()
      app.use((req, _res, next) => {
        if (req.headers['x-test-restrict-image'] === '1') {
          req._mockApiKey = {
            id: 'key-restricted',
            name: 'Coding Only Key',
            permissions: 'openai',
            enableModelRestriction: true,
            restrictedModels: ['gpt-image-*']
          }
        }
        next()
      })
      app.use(express.json({ limit: '10mb' }))
      app.use('/openai', openaiRoutes)
    })

    afterAll(async () => {
      await new Promise((resolve) => upstreamServer.close(resolve))
    })

    test('blocks WebRTC direct endpoints (/realtime/calls, /realtime/client_secrets) with 403 to prevent IP leaks', async () => {
      for (const path of [
        '/openai/v1/realtime/calls',
        '/openai/v1/realtime/sessions',
        '/openai/v1/realtime/client_secrets'
      ]) {
        const res = await request(app).post(path).send({})
        expect(res.status).toBe(403)
        expect(res.body.error.code).toBe('webrtc_disabled_in_shared_mode')
      }
    })

    test('streams multipart audio transcription without client IP headers and records token usage', async () => {
      unifiedOpenAIScheduler.selectAccountForApiKey.mockResolvedValue({
        accountId: 'acc-resp-1',
        accountType: 'openai-responses'
      })
      openaiResponsesAccountService.getAccount.mockResolvedValue({
        id: 'acc-resp-1',
        name: 'Platform Account',
        apiKey: 'sk-upstream-real',
        baseApi: `http://127.0.0.1:${upstreamPort}/v1`
      })

      const res = await request(app)
        .post('/openai/v1/audio/transcriptions')
        .set('X-Forwarded-For', '203.0.113.99')
        .set('CF-Connecting-IP', '203.0.113.99')
        .set('Content-Type', 'multipart/form-data; boundary=----TestBoundary')
        .send(
          '------TestBoundary\r\nContent-Disposition: form-data; name="model"\r\n\r\ngpt-4o-transcribe\r\n------TestBoundary--\r\n'
        )

      expect(res.status).toBe(200)
      expect(res.body.text).toBe('hello from shared relay')
      expect(lastUpstreamReq.headers.authorization).toBe('Bearer sk-upstream-real')
      expect(lastUpstreamReq.headers['x-forwarded-for']).toBeUndefined()
      expect(lastUpstreamReq.headers['cf-connecting-ip']).toBeUndefined()

      await new Promise((r) => setTimeout(r, 20))
      expect(apiKeyService.recordUsage).toHaveBeenCalledWith(
        'key-shared-1',
        320,
        12,
        0,
        0,
        'gpt-4o-transcribe',
        'acc-resp-1',
        'openai-responses',
        null,
        null
      )
    })

    test('streams binary TTS audio (/v1/audio/speech) and records audio output usage', async () => {
      unifiedOpenAIScheduler.selectAccountForApiKey.mockResolvedValue({
        accountId: 'acc-resp-1',
        accountType: 'openai-responses'
      })
      openaiResponsesAccountService.getAccount.mockResolvedValue({
        id: 'acc-resp-1',
        name: 'Platform Account',
        apiKey: 'sk-upstream-real',
        baseApi: `http://127.0.0.1:${upstreamPort}/v1`
      })

      const res = await request(app)
        .post('/openai/v1/audio/speech')
        .send({ model: 'gpt-4o-mini-tts', input: 'Hello shared team!', voice: 'alloy' })

      expect(res.status).toBe(200)
      expect(res.headers['content-type']).toContain('audio/mpeg')
      expect(res.body.length).toBe(3200)

      await new Promise((r) => setTimeout(r, 20))
      expect(apiKeyService.recordUsage).toHaveBeenCalled()
    })

    test('enforces model blacklist and max n cap on /v1/images/generations, and records image tokens on pass-through', async () => {
      const blockedModelRes = await request(app)
        .post('/openai/v1/images/generations')
        .set('x-test-restrict-image', '1')
        .send({ model: 'gpt-image-2', prompt: 'a cat' })
      expect(blockedModelRes.status).toBe(403)

      const excessiveBatchRes = await request(app)
        .post('/openai/v1/images/generations')
        .send({ model: 'gpt-image-2', prompt: 'a cat', n: 9 })
      expect(excessiveBatchRes.status).toBe(400)

      unifiedOpenAIScheduler.selectAccountForApiKey.mockResolvedValue({
        accountId: 'acc-resp-1',
        accountType: 'openai-responses'
      })
      openaiResponsesAccountService.getAccount.mockResolvedValue({
        id: 'acc-resp-1',
        name: 'Platform Account',
        apiKey: 'sk-upstream-real',
        baseApi: `http://127.0.0.1:${upstreamPort}/v1`
      })

      const okRes = await request(app)
        .post('/openai/v1/images/generations')
        .send({ model: 'gpt-image-2', prompt: 'minimalist architecture', n: 1 })

      expect(okRes.status).toBe(200)
      expect(okRes.body.data[0].b64_json).toBe('aW1hZ2VfYmFzZTY0X2RhdGE=')

      await new Promise((r) => setTimeout(r, 20))
      expect(apiKeyService.recordUsage).toHaveBeenCalledWith(
        'key-shared-1',
        85,
        4160,
        0,
        0,
        'gpt-image-2',
        'acc-resp-1',
        'openai-responses',
        null,
        null
      )
    })

    test('serves GET /openai/v1/models filtered by wildcard model restrictions and allows Codex client paths', async () => {
      const fullRes = await request(app).get('/openai/v1/models')
      expect(fullRes.status).toBe(200)
      expect(fullRes.body.object).toBe('list')
      const fullIds = fullRes.body.data.map((m) => m.id)
      expect(fullIds).toContain('gpt-5.6')
      expect(fullIds).toContain('gpt-image-2')
      expect(fullIds).toContain('gpt-realtime')
      expect(fullIds).not.toContain('claude-opus-5-6')

      const restrictedRes = await request(app)
        .get('/openai/v1/models')
        .set('x-test-restrict-image', '1')
      expect(restrictedRes.status).toBe(200)
      const restrictedIds = restrictedRes.body.data.map((m) => m.id)
      expect(restrictedIds).toContain('gpt-5.6')
      expect(restrictedIds).not.toContain('gpt-image-2')
      expect(restrictedIds).not.toContain('gpt-image-1.5')

      const CodexCliValidator = require('../src/validators/clients/codexCliValidator')
      for (const allowedPath of [
        '/openai/transcribe',
        '/openai/v1/audio/transcriptions',
        '/openai/v1/images/generations',
        '/openai/v1/models',
        '/openai/v1/realtime'
      ]) {
        expect(
          CodexCliValidator.validate({
            path: allowedPath,
            headers: { 'user-agent': 'codex_cli_rs/0.144.5' }
          })
        ).toBe(true)
      }
    })
  })

  describe('4. Realtime WebSocket Proxy Tunnel & Mid-Call Quota Cutoff', () => {
    test('WsServerFrameTap skips audio.delta frames and captures response.done usage across split chunks', () => {
      const captured = []
      const tap = new WsServerFrameTap((resp) => captured.push(resp))

      const audioDelta = encodeUnmaskedWsTextFrame(
        JSON.stringify({ type: 'response.audio.delta', delta: 'AAAA'.repeat(500) })
      )
      const responseDone = encodeUnmaskedWsTextFrame(
        JSON.stringify({
          type: 'response.done',
          response: {
            model: 'gpt-realtime',
            usage: {
              input_tokens: 500,
              input_token_details: { cached_tokens: 100 },
              output_tokens: 900
            }
          }
        })
      )

      const combined = Buffer.concat([audioDelta, responseDone])
      tap.feed(combined.subarray(0, 35))
      tap.feed(combined.subarray(35))

      expect(captured).toHaveLength(1)
      expect(captured[0].usage.output_tokens).toBe(900)
    })

    test('tunnels WebSocket upgrade without leaking cr_ key or client IP, bills response.done, and cuts off on quota exceed', async () => {
      let upstreamWsHeaders = null
      const upstreamSockets = new Set()
      const upstreamWsServer = http.createServer()
      upstreamWsServer.on('upgrade', (req, socket) => {
        upstreamSockets.add(socket)
        socket.on('close', () => upstreamSockets.delete(socket))
        socket.on('end', () => socket.destroy())
        socket.on('error', () => socket.destroy())
        upstreamWsHeaders = req.headers
        const accept = crypto
          .createHash('sha1')
          .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64')
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${accept}\r\n` +
            'Sec-WebSocket-Protocol: realtime\r\n\r\n'
        )

        // Emit a response.done frame from upstream OpenAI Realtime
        const doneFrame = encodeUnmaskedWsTextFrame(
          JSON.stringify({
            type: 'response.done',
            response: {
              model: 'gpt-realtime',
              usage: { input_tokens: 600, output_tokens: 1200 }
            }
          })
        )
        socket.write(doneFrame)
      })

      const upstreamWsPort = await new Promise((resolve) => {
        upstreamWsServer.listen(0, '127.0.0.1', () => resolve(upstreamWsServer.address().port))
      })

      const relayServer = http.createServer()
      attachRealtimeUpgradeHandler(relayServer)
      const relayPort = await new Promise((resolve) => {
        relayServer.listen(0, '127.0.0.1', () => resolve(relayServer.address().port))
      })

      // Simulate shared key exceeding its $1.00 daily limit right after this voice turn
      const { authenticateApiKey } = require('../src/middleware/auth')
      authenticateApiKey.mockImplementationOnce((req, _res, next) => {
        req.apiKey = {
          id: 'key-voice-quota',
          name: 'Voice Shared Key',
          permissions: 'openai',
          dailyCostLimit: 1.0,
          totalCostLimit: 0
        }
        next()
      })
      redis.getDailyCost.mockResolvedValueOnce(1.25)

      unifiedOpenAIScheduler.selectAccountForApiKey.mockResolvedValue({
        accountId: 'acc-rt-1',
        accountType: 'openai-responses'
      })
      openaiResponsesAccountService.getAccount.mockResolvedValue({
        id: 'acc-rt-1',
        name: 'Realtime Account',
        apiKey: 'sk-realtime-upstream',
        baseApi: `http://127.0.0.1:${upstreamWsPort}/v1`
      })

      const receivedChunks = []
      await new Promise((resolve, reject) => {
        const client = net.connect(relayPort, '127.0.0.1', () => {
          client.write(
            'GET /openai/v1/realtime?model=gpt-realtime HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${relayPort}\r\n` +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
              'Sec-WebSocket-Version: 13\r\n' +
              'Sec-WebSocket-Protocol: realtime, openai-insecure-api-key.cr_secret123\r\n' +
              'X-Forwarded-For: 198.51.100.42\r\n\r\n'
          )
        })
        client.on('data', (c) => receivedChunks.push(c))
        client.on('close', resolve)
        client.on('error', reject)
      })

      await new Promise((r) => upstreamWsServer.close(r))
      await new Promise((r) => relayServer.close(r))

      const fullWire = Buffer.concat(receivedChunks)
      expect(fullWire.toString('utf8', 0, 32)).toContain('101 Switching Protocols')
      expect(upstreamWsHeaders.authorization).toBe('Bearer sk-realtime-upstream')
      expect(upstreamWsHeaders['x-forwarded-for']).toBeUndefined()
      expect(upstreamWsHeaders['sec-websocket-protocol']).toBe('realtime')
      expect(upstreamWsHeaders['sec-websocket-protocol']).not.toContain('cr_secret123')

      expect(apiKeyService.recordUsage).toHaveBeenCalledWith(
        'key-voice-quota',
        600,
        1200,
        0,
        0,
        'gpt-realtime',
        'acc-rt-1',
        'openai-responses',
        null,
        null
      )
      // Verify Close frame 1008 (0x88, ..., 0x03 0xf0) was sent when quota exceeded mid-call
      expect(fullWire.includes(Buffer.from([0x03, 0xf0]))).toBe(true)
    })
  })
})
