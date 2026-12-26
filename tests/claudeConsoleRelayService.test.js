const { EventEmitter } = require('events')
const https = require('https')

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

jest.mock('axios', () => jest.fn())

jest.mock('../src/utils/testPayloadHelper', () => ({
  createClaudeTestPayload: jest.fn(),
  sendStreamTestRequest: jest.fn()
}))

const axios = require('axios')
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

  describe('pure pass-through relayRequest & raw chunk streaming', () => {
    it('forwards request body and client anthropic-version / anthropic-beta untouched with pooled keep-alive agent', async () => {
      claudeConsoleAccountService.getAccount.mockResolvedValue({
        id: 'console-1',
        name: 'Console Direct',
        apiUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-api03-console-secret',
        proxy: null,
        maxConcurrentTasks: 0
      })
      claudeConsoleAccountService._createProxyAgent.mockReturnValue(null)
      axios.mockResolvedValueOnce({
        status: 200,
        headers: { 'content-type': 'application/json' },
        data: {
          id: 'msg_console_1',
          type: 'message',
          content: [{ type: 'text', text: 'pong' }],
          usage: { input_tokens: 12, output_tokens: 4 }
        }
      })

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

      await claudeConsoleRelayService.relayRequest(
        clientBody,
        { id: 'k1', name: 'Key 1' },
        null,
        null,
        {
          'User-Agent': 'custom-sdk/1.2.3',
          'Anthropic-Version': '2025-01-01',
          'Anthropic-Beta': 'context-1m-2025-08-07,extended-cache-ttl-2025-04-11',
          Authorization: 'Bearer client-relay-key-must-not-leak'
        },
        'console-1'
      )

      expect(axios).toHaveBeenCalledTimes(1)
      const cfg = axios.mock.calls[0][0]
      // Zero-copy pass-through when model is not remapped
      expect(cfg.data).toBe(clientBody)
      expect(cfg.headers['x-api-key']).toBe('sk-ant-api03-console-secret')
      expect(cfg.headers.Authorization).toBeUndefined()
      expect(cfg.headers.authorization).toBeUndefined()
      expect(cfg.headers['anthropic-version']).toBe('2025-01-01')
      expect(cfg.headers['anthropic-beta']).toBe(
        'context-1m-2025-08-07,extended-cache-ttl-2025-04-11'
      )
      expect(cfg.headers['User-Agent']).toBe('custom-sdk/1.2.3')
      expect(cfg.httpsAgent).toBeInstanceOf(https.Agent)
      expect(cfg.httpsAgent.keepAlive).toBe(true)
    })

    it('streams raw Buffer chunks directly without line-splitting while passively capturing SSE usage', async () => {
      claudeConsoleAccountService.getAccount.mockResolvedValue({
        id: 'console-stream-1',
        name: 'Console Stream',
        apiUrl: 'https://api.anthropic.com',
        apiKey: 'custom-bearer-token',
        proxy: null,
        maxConcurrentTasks: 0
      })
      claudeConsoleAccountService._createProxyAgent.mockReturnValue(null)

      const upstreamStream = new EventEmitter()
      const rawChunk1 = Buffer.from(
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-6","usage":{"input_tokens":120,"cache_creation_input_tokens":30,"cache_read_input_tokens":500,"cache_creation":{"ephemeral_5m_input_tokens":10,"ephemeral_1h_input_tokens":20}}}}\n\nevent: content_block_del'
      )
      const rawChunk2 = Buffer.from(
        'ta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":45}}\n\n'
      )

      axios.mockImplementationOnce(async () => {
        process.nextTick(() => {
          upstreamStream.emit('data', rawChunk1)
          upstreamStream.emit('data', rawChunk2)
          upstreamStream.emit('end')
        })
        return {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          data: upstreamStream
        }
      })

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
          return true
        }),
        end: jest.fn(function (cb) {
          this.writableEnded = true
          if (cb) {
            cb()
          }
        })
      })

      let capturedUsage = null
      await claudeConsoleRelayService.relayStreamRequestWithUsageCapture(
        {
          model: 'claude-sonnet-5-6',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }]
        },
        { id: 'k1', name: 'Key 1' },
        resStream,
        {},
        (usage) => {
          capturedUsage = usage
        },
        'console-stream-1'
      )

      // Exact raw Buffer chunks written directly to responseStream without re-joining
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
    })
  })
})
