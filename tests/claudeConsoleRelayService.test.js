const { EventEmitter } = require('events')
const https = require('https')
const zlib = require('zlib')

jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  performance: jest.fn(),
  isLevelEnabled: jest.fn(() => false)
}))

jest.mock('../src/services/account/claudeConsoleAccountService', () => ({
  getAccount: jest.fn(),
  getMappedModel: jest.fn((_map, model) => model),
  _createProxyAgent: jest.fn(() => null),
  isAccountRateLimited: jest.fn(async () => false),
  removeAccountRateLimit: jest.fn(async () => {}),
  isAccountOverloaded: jest.fn(async () => false),
  removeAccountOverload: jest.fn(async () => {})
}))

jest.mock(
  '../config/config',
  () => ({
    claude: { apiVersion: '2023-06-01' }
  }),
  { virtual: true }
)

jest.mock('../src/models/redis', () => ({
  getClientSafe: jest.fn(() => ({
    exists: jest.fn(async () => 0),
    hset: jest.fn(async () => 1)
  })),
  incrConsoleAccountConcurrency: jest.fn(async () => 1),
  decrConsoleAccountConcurrency: jest.fn(async () => 0),
  refreshConsoleAccountConcurrencyLease: jest.fn(async () => 1)
}))

jest.mock('../src/services/userMessageQueueService', () => ({
  isUserMessageRequest: jest.fn(() => false),
  acquireQueueLock: jest.fn(async () => ({ acquired: false, skipped: true })),
  releaseQueueLock: jest.fn(async () => {})
}))

jest.mock('../src/utils/testPayloadHelper', () => ({
  createClaudeTestPayload: jest.fn(),
  sendStreamTestRequest: jest.fn()
}))

const claudeConsoleRelayService = require('../src/services/relay/claudeConsoleRelayService')
const claudeConsoleAccountService = require('../src/services/account/claudeConsoleAccountService')
const { createClaudeTestPayload, sendStreamTestRequest } = require('../src/utils/testPayloadHelper')

describe('claudeConsoleRelayService', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('testAccountConnection', () => {
    it('passes selected model stream payload and bearer auth for non sk-ant key', async () => {
      claudeConsoleAccountService.getAccount.mockResolvedValue({
        name: 'Console A1',
        apiUrl: 'https://console.example.com',
        apiKey: 'test-key',
        proxy: null,
        userAgent: null
      })
      claudeConsoleAccountService._createProxyAgent.mockReturnValue(undefined)

      const payload = {
        model: 'claude-sonnet-4-6',
        stream: true
      }
      createClaudeTestPayload.mockReturnValue(payload)
      sendStreamTestRequest.mockResolvedValue(undefined)

      const res = {}
      await claudeConsoleRelayService.testAccountConnection('a1', res, 'claude-sonnet-4-6')

      expect(createClaudeTestPayload).toHaveBeenCalledWith('claude-sonnet-4-6', { stream: true })
      expect(sendStreamTestRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          payload,
          authorization: 'Bearer test-key'
        })
      )
    })

    it('passes selected model stream payload and x-api-key for sk-ant key', async () => {
      claudeConsoleAccountService.getAccount.mockResolvedValue({
        name: 'Console A1',
        apiUrl: 'https://console.example.com',
        apiKey: 'sk-ant-test-key',
        proxy: null,
        userAgent: null
      })
      claudeConsoleAccountService._createProxyAgent.mockReturnValue(undefined)

      const payload = {
        model: 'claude-sonnet-4-6',
        stream: true
      }
      createClaudeTestPayload.mockReturnValue(payload)
      sendStreamTestRequest.mockResolvedValue(undefined)

      const res = {}
      await claudeConsoleRelayService.testAccountConnection('a1', res, 'claude-sonnet-4-6')

      expect(createClaudeTestPayload).toHaveBeenCalledWith('claude-sonnet-4-6', { stream: true })
      const requestOptions = sendStreamTestRequest.mock.calls[0][0]
      expect(requestOptions).toEqual(
        expect.objectContaining({
          payload,
          extraHeaders: expect.objectContaining({
            'x-api-key': 'sk-ant-test-key'
          })
        })
      )
      expect(requestOptions).not.toHaveProperty('authorization')
    })
  })

  describe('pure pass-through native HTTPS relayRequest, zero-copy rawBody & stream backpressure', () => {
    it('forwards rawBody Buffer zero-copy without JSON.stringify when model is not remapped, clears rawBody immediately, and reuses pooled keep-alive agent', async () => {
      claudeConsoleAccountService.getAccount.mockResolvedValue({
        id: 'console-1',
        name: 'Console Direct',
        apiUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-api03-console-secret',
        proxy: null,
        maxConcurrentTasks: 0
      })
      claudeConsoleAccountService._createProxyAgent.mockReturnValue(null)

      const clientBody = {
        model: 'claude-opus-5-6',
        max_tokens: 64000,
        temperature: 0.7,
        top_p: 0.95,
        thinking: { type: 'adaptive', budget_tokens: 8192 },
        output_config: { effort: 'max' },
        context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] },
        system: [
          {
            type: 'text',
            text: 'Custom system prompt',
            cache_control: { type: 'ephemeral', ttl: '1h' }
          }
        ],
        tools: [{ name: 'my_snake_tool', input_schema: { type: 'object' } }],
        messages: [{ role: 'user', content: 'ping' }]
      }
      const rawBody = Buffer.from(JSON.stringify(clientBody), 'utf8')
      const clientReq = new EventEmitter()
      clientReq.rawBody = rawBody

      let capturedOptions = null
      let writtenPayload = null
      let rawBodyAtEnd = undefined

      const responseJson = JSON.stringify({
        id: 'msg_console_1',
        type: 'message',
        content: [{ type: 'text', text: 'pong' }],
        usage: { input_tokens: 12, output_tokens: 4 }
      })

      const httpsSpy = jest.spyOn(https, 'request').mockImplementation((reqOpts, onRes) => {
        capturedOptions = reqOpts
        const mockReq = new EventEmitter()
        mockReq.write = jest.fn((buf) => {
          writtenPayload = buf
        })
        mockReq.end = jest.fn(() => {
          rawBodyAtEnd = clientReq.rawBody
          const upstreamRes = new EventEmitter()
          upstreamRes.statusCode = 200
          upstreamRes.headers = {
            'content-type': 'application/json',
            'content-encoding': 'gzip'
          }
          onRes(upstreamRes)
          process.nextTick(() => {
            upstreamRes.emit('data', zlib.gzipSync(Buffer.from(responseJson, 'utf8')))
            upstreamRes.emit('end')
          })
        })
        mockReq.destroy = jest.fn()
        return mockReq
      })

      const stringifySpy = jest.spyOn(JSON, 'stringify')

      try {
        const result = await claudeConsoleRelayService.relayRequest(
          clientBody,
          { id: 'k1', name: 'Key 1' },
          clientReq,
          null,
          {
            'User-Agent': 'custom-sdk/1.2.3',
            'Anthropic-Version': '2025-01-01',
            'Anthropic-Beta': 'context-1m-2025-08-07,extended-cache-ttl-2025-04-11',
            Authorization: 'Bearer client-relay-key-must-not-leak'
          },
          'console-1',
          { rawBody }
        )

        expect(httpsSpy).toHaveBeenCalledTimes(1)
        // Zero-copy rawBody Buffer written directly with 0 JSON.stringify calls on clientBody
        expect(writtenPayload).toBe(rawBody)
        expect(stringifySpy.mock.calls.filter(([arg]) => arg === clientBody)).toHaveLength(0)
        expect(rawBodyAtEnd).toBeNull()
        expect(clientReq.rawBody).toBeNull()

        expect(capturedOptions.headers['x-api-key']).toBe('sk-ant-api03-console-secret')
        expect(capturedOptions.headers.Authorization).toBeUndefined()
        expect(capturedOptions.headers.authorization).toBeUndefined()
        expect(capturedOptions.headers['anthropic-version']).toBe('2025-01-01')
        expect(capturedOptions.headers['anthropic-beta']).toBe(
          'context-1m-2025-08-07,extended-cache-ttl-2025-04-11'
        )
        expect(capturedOptions.headers['User-Agent']).toBe('custom-sdk/1.2.3')
        expect(capturedOptions.headers['Accept-Encoding']).toBe('identity')
        expect(capturedOptions.headers['Content-Length']).toBe(String(rawBody.length))
        expect(capturedOptions.agent).toBeInstanceOf(https.Agent)
        expect(capturedOptions.agent.keepAlive).toBe(true)
        expect(result.statusCode).toBe(200)
        expect(result.body).toBe(responseJson)
      } finally {
        stringifySpy.mockRestore()
        httpsSpy.mockRestore()
      }
    })

    it('re-serializes cleanly when supportedModels remaps the requested model', async () => {
      claudeConsoleAccountService.getAccount.mockResolvedValue({
        id: 'console-remap',
        name: 'Console Remap',
        apiUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-api03-remap',
        supportedModels: { 'claude-opus-5-6': 'claude-sonnet-5-6' },
        proxy: null,
        maxConcurrentTasks: 0
      })
      claudeConsoleAccountService.getMappedModel.mockReturnValueOnce('claude-sonnet-5-6')
      claudeConsoleAccountService._createProxyAgent.mockReturnValue(null)

      const clientBody = {
        model: 'claude-opus-5-6',
        messages: [{ role: 'user', content: 'hi' }]
      }
      const rawBody = Buffer.from(JSON.stringify(clientBody), 'utf8')
      let writtenBuf = null

      const httpsSpy = jest.spyOn(https, 'request').mockImplementation((_opts, onRes) => {
        const mockReq = new EventEmitter()
        mockReq.write = jest.fn((buf) => {
          writtenBuf = buf
        })
        mockReq.end = jest.fn(() => {
          const upstreamRes = new EventEmitter()
          upstreamRes.statusCode = 200
          upstreamRes.headers = { 'content-type': 'application/json' }
          onRes(upstreamRes)
          process.nextTick(() => {
            upstreamRes.emit('data', Buffer.from('{"id":"msg_2"}'))
            upstreamRes.emit('end')
          })
        })
        mockReq.destroy = jest.fn()
        return mockReq
      })

      try {
        await claudeConsoleRelayService.relayRequest(
          clientBody,
          { id: 'k1', name: 'Key 1' },
          null,
          null,
          {},
          'console-remap',
          { rawBody }
        )

        expect(Buffer.isBuffer(writtenBuf)).toBe(true)
        expect(writtenBuf).not.toBe(rawBody)
        expect(JSON.parse(writtenBuf.toString('utf8')).model).toBe('claude-sonnet-5-6')
      } finally {
        httpsSpy.mockRestore()
      }
    })

    it('streams raw Buffer chunks directly with pause/drain backpressure while passively capturing SSE usage', async () => {
      claudeConsoleAccountService.getAccount.mockResolvedValue({
        id: 'console-stream-1',
        name: 'Console Stream',
        apiUrl: 'https://api.anthropic.com',
        apiKey: 'custom-bearer-token',
        proxy: null,
        maxConcurrentTasks: 0
      })
      claudeConsoleAccountService._createProxyAgent.mockReturnValue(null)

      const rawChunk1 = Buffer.from(
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-6","usage":{"input_tokens":120,"cache_creation_input_tokens":30,"cache_read_input_tokens":500,"cache_creation":{"ephemeral_5m_input_tokens":10,"ephemeral_1h_input_tokens":20}}}}\n\nevent: content_block_del'
      )
      const rawChunk2 = Buffer.from(
        'ta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":45}}\n\n'
      )

      let pauseCount = 0
      let resumeCount = 0

      const httpsSpy = jest.spyOn(https, 'request').mockImplementation((_opts, onRes) => {
        const mockReq = new EventEmitter()
        mockReq.write = jest.fn()
        mockReq.end = jest.fn(() => {
          const upstreamStream = new EventEmitter()
          upstreamStream.statusCode = 200
          upstreamStream.headers = { 'content-type': 'text/event-stream' }
          upstreamStream.destroyed = false
          upstreamStream.pause = jest.fn(() => {
            pauseCount += 1
          })
          upstreamStream.resume = jest.fn(() => {
            resumeCount += 1
            process.nextTick(() => {
              upstreamStream.emit('data', rawChunk2)
              upstreamStream.emit('end')
            })
          })
          upstreamStream.destroy = jest.fn()
          onRes(upstreamStream)
          process.nextTick(() => {
            upstreamStream.emit('data', rawChunk1)
          })
        })
        mockReq.destroy = jest.fn()
        return mockReq
      })

      try {
        const writtenChunks = []
        const resStream = new EventEmitter()
        Object.assign(resStream, {
          headersSent: false,
          destroyed: false,
          writableEnded: false,
          writable: true,
          writeHead: jest.fn(function () {
            this.headersSent = true
          }),
          write: jest.fn((chunk) => {
            writtenChunks.push(chunk)
            if (writtenChunks.length === 1) {
              process.nextTick(() => {
                resStream.emit('drain')
              })
              return false
            }
            return true
          }),
          end: jest.fn(function (cb) {
            this.writableEnded = true
            if (cb) {
              cb()
            }
          })
        })

        const reqPayload = {
          model: 'claude-sonnet-5-6',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }]
        }
        const rawBody = Buffer.from(JSON.stringify(reqPayload), 'utf8')
        const clientReq = { rawBody }

        let capturedUsage = null
        await claudeConsoleRelayService.relayStreamRequestWithUsageCapture(
          reqPayload,
          { id: 'k1', name: 'Key 1' },
          resStream,
          {},
          (usage) => {
            capturedUsage = usage
          },
          'console-stream-1',
          null,
          { rawBody, clientRequest: clientReq }
        )

        expect(clientReq.rawBody).toBeNull()
        expect(pauseCount).toBe(1)
        expect(resumeCount).toBe(1)
        expect(writtenChunks).toHaveLength(2)
        expect(writtenChunks[0]).toBe(rawChunk1)
        expect(writtenChunks[1]).toBe(rawChunk2)

        expect(capturedUsage).toEqual({
          accountId: 'console-stream-1',
          model: 'claude-sonnet-5-6',
          input_tokens: 120,
          output_tokens: 45,
          cache_creation_input_tokens: 30,
          cache_read_input_tokens: 500,
          cache_creation: {
            ephemeral_5m_input_tokens: 10,
            ephemeral_1h_input_tokens: 20
          }
        })
      } finally {
        httpsSpy.mockRestore()
      }
    })
  })
})
