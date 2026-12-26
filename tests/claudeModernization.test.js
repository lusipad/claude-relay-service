const { EventEmitter } = require('events')
const https = require('https')

const mockRedisKV = new Map()
const mockRedisClient = {
  get: jest.fn(async (key) => (mockRedisKV.has(key) ? mockRedisKV.get(key) : null)),
  set: jest.fn(async (key, val) => {
    mockRedisKV.set(key, val)
    return 'OK'
  }),
  setex: jest.fn(async (key, _ttl, val) => {
    mockRedisKV.set(key, val)
    return 'OK'
  }),
  del: jest.fn(async (key) => {
    mockRedisKV.delete(key)
    return 1
  }),
  incr: jest.fn(async () => 1),
  expire: jest.fn(async () => 1),
  exists: jest.fn(async () => 0),
  hset: jest.fn(async () => 1),
  mget: jest.fn(async (keys) => keys.map((k) => (mockRedisKV.has(k) ? mockRedisKV.get(k) : null)))
}

jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  api: jest.fn(),
  performance: jest.fn(),
  isLevelEnabled: jest.fn(() => false)
}))

jest.mock('../src/models/redis', () => ({
  getClient: jest.fn(() => mockRedisClient),
  getClientSafe: jest.fn(() => mockRedisClient),
  client: mockRedisClient,
  scanKeys: jest.fn(async () =>
    Array.from(mockRedisKV.keys()).filter((k) => k.startsWith('claude_code_headers:'))
  ),
  incrConsoleAccountConcurrency: jest.fn(async () => 1),
  decrConsoleAccountConcurrency: jest.fn(async () => 0),
  refreshConsoleAccountConcurrencyLease: jest.fn(async () => 1),
  setAccountLastUsed: jest.fn(async () => 'OK')
}))

jest.mock('axios', () => jest.fn())

jest.mock('../src/services/account/claudeAccountService', () => ({
  getAccount: jest.fn(),
  getAllAccounts: jest.fn(async () => []),
  getValidAccessToken: jest.fn(),
  isAccountOpusRateLimited: jest.fn(async () => false),
  clearExpiredOpusRateLimit: jest.fn(async () => {}),
  isAccountRateLimited: jest.fn(async () => false),
  removeAccountRateLimit: jest.fn(async () => {}),
  isAccountOverloaded: jest.fn(async () => false),
  removeAccountOverload: jest.fn(async () => {}),
  clearInternalErrors: jest.fn(async () => {}),
  updateSessionWindowStatus: jest.fn(async () => {})
}))

jest.mock('../src/services/account/claudeConsoleAccountService', () => ({
  getAccount: jest.fn(),
  getAllAccounts: jest.fn(async () => []),
  getMappedModel: jest.fn((_map, model) => model),
  _createProxyAgent: jest.fn(() => null),
  isAccountRateLimited: jest.fn(async () => false),
  removeAccountRateLimit: jest.fn(async () => {}),
  isAccountOverloaded: jest.fn(async () => false),
  removeAccountOverload: jest.fn(async () => {}),
  isCountTokensUnavailable: jest.fn(async () => false),
  markCountTokensUnavailable: jest.fn(async () => {})
}))

jest.mock('../src/services/userMessageQueueService', () => ({
  isUserMessageRequest: jest.fn(() => false),
  acquireQueueLock: jest.fn(async () => ({ acquired: false, skipped: true })),
  releaseQueueLock: jest.fn(async () => {})
}))

jest.mock('../src/middleware/auth', () => ({
  authenticateApiKey: (req, _res, next) => next()
}))

jest.mock('../src/services/apiKeyService', () => ({
  hasPermission: jest.fn(() => true),
  recordUsageWithDetails: jest.fn(async () => ({ total: 0.01 })),
  getUsageStats: jest.fn(async () => ({ totalTokens: 150 }))
}))

const realSetInterval = global.setInterval
global.setInterval = (fn, ms, ...args) => {
  const timer = realSetInterval(fn, ms, ...args)
  if (timer && typeof timer.unref === 'function') {
    timer.unref()
  }
  return timer
}
const axios = require('axios')
const claudeCodeHeadersService = require('../src/services/claudeCodeHeadersService')
const claudeAccountService = require('../src/services/account/claudeAccountService')
const claudeConsoleRelayService = require('../src/services/relay/claudeConsoleRelayService')
const claudeRelayService = require('../src/services/relay/claudeRelayService')
const unifiedClaudeScheduler = require('../src/services/scheduler/unifiedClaudeScheduler')
const apiKeyService = require('../src/services/apiKeyService')
const apiRoutes = require('../src/routes/api')
const testPayloadHelper = require('../src/utils/testPayloadHelper')
const metadataUserIdHelper = require('../src/utils/metadataUserIdHelper')
global.setInterval = realSetInterval

const MODERN_JSON_USER_ID = JSON.stringify({
  device_id: 'a'.repeat(64),
  account_uuid: '',
  session_id: '89abcdef-0123-4567-89ab-cdef01234567'
})

describe('Pure Native Anthropic Messages Pass-Through Claude Relay Suite', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRedisKV.clear()
    claudeCodeHeadersService.clearMemoryCache()
    apiKeyService.hasPermission.mockReturnValue(true)
    apiKeyService.recordUsageWithDetails.mockResolvedValue({ total: 0.01 })
    apiKeyService.getUsageStats.mockResolvedValue({ totalTokens: 150 })
  })

  describe('1. Zero Tampering Invariants on ClaudeRelayService & ClaudeConsoleRelayService', () => {
    it('removes all legacy prompt injection, tool-name rewriting, and parameter truncation methods', () => {
      const removedMethods = [
        'isRealClaudeCodeRequest',
        '_isActualClaudeCodeRequest',
        '_isClaudeCodeUserAgent',
        '_toPascalCaseToolName',
        '_getToolNameSuffix',
        '_toRandomizedToolName',
        '_transformToolNamesInRequestBody',
        '_restoreToolName',
        '_restoreToolNamesInContentBlocks',
        '_restoreToolNamesInResponseObject',
        '_restoreToolNamesInResponseBody',
        '_restoreToolNamesInStreamEvent',
        '_createToolNameStripperStreamTransformer',
        '_patchOrphanedToolUse',
        '_validateAndLimitMaxTokens',
        '_stripTtlFromCacheControl',
        '_enforceCacheControlLimit',
        '_normalizeThinkingAndSamplingParams',
        '_parseClaudeModelCapabilities'
      ]

      for (const method of removedMethods) {
        expect(claudeRelayService[method]).toBeUndefined()
      }
      expect(claudeRelayService.claudeCodeSystemPrompt).toBeUndefined()
      expect(claudeRelayService.systemPrompt).toBeUndefined()
      expect(claudeConsoleRelayService._parseClaudeModelCapabilities).toBeUndefined()
    })

    it('returns untouched body by reference (zero-copy) and preserves system, tools, thinking, ttl, max_tokens, and sampling params 100% untouched', () => {
      const complexBody = {
        model: 'claude-sonnet-4-5-20250929',
        max_tokens: 128000,
        temperature: 0.35,
        top_p: 0.9,
        top_k: 50,
        thinking: { type: 'adaptive', budget_tokens: 16384 },
        output_config: { effort: 'max' },
        context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] },
        system: 'You are a custom domain-specific coding assistant.',
        tools: [
          {
            name: 'read_local_file',
            description: 'Read a file',
            input_schema: { type: 'object', properties: { path: { type: 'string' } } },
            input_examples: [{ path: 'README.md' }],
            cache_control: { type: 'ephemeral', ttl: '1h' }
          }
        ],
        tool_choice: { type: 'tool', name: 'read_local_file' },
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'toolu_unpaired', name: 'read_local_file', input: {} }
            ]
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'b1', cache_control: { type: 'ephemeral', ttl: '1h' } },
              { type: 'text', text: 'b2', cache_control: { type: 'ephemeral', ttl: '5m' } },
              { type: 'text', text: 'b3', cache_control: { type: 'ephemeral' } },
              { type: 'text', text: 'b4', cache_control: { type: 'ephemeral' } },
              { type: 'text', text: 'b5', cache_control: { type: 'ephemeral', ttl: '1h' } }
            ]
          }
        ]
      }

      const snapshot = JSON.stringify(complexBody)
      const processed = claudeRelayService._processRequestBody(complexBody, null)

      // Zero-copy when no x-anthropic-billing-header and no unifiedClientId rewrite
      expect(processed).toBe(complexBody)
      expect(JSON.stringify(processed)).toBe(snapshot)
    })

    it('strips ONLY x-anthropic-billing-header blocks from system with Copy-on-Write and aligns metadata.user_id without mutating caller input', async () => {
      const originalBody = {
        model: 'claude-opus-5-6',
        max_tokens: 16000,
        system: [
          {
            type: 'text',
            text: 'x-anthropic-billing-header: cc_version=2.1.92.a1f; cc_entrypoint=cli; cch=7f3c2;'
          },
          {
            type: 'text',
            text: 'Primary system prompt',
            cache_control: { type: 'ephemeral', ttl: '1h' }
          }
        ],
        metadata: {
          user_id: MODERN_JSON_USER_ID,
          custom_tag: 'keep-me'
        },
        messages: [{ role: 'user', content: 'hello' }]
      }
      const snapshot = JSON.stringify(originalBody)

      const account = {
        id: 'oauth-acc-1',
        useUnifiedClientId: 'true',
        unifiedClientId: 'b'.repeat(64),
        extInfo: JSON.stringify({ account_uuid: '11111111-2222-4333-8444-555555555555' })
      }

      const processed = claudeRelayService._processRequestBody(originalBody, account)
      expect(JSON.stringify(originalBody)).toBe(snapshot)
      expect(processed).not.toBe(originalBody)
      // Messages array reference preserved (shallow Copy-on-Write)
      expect(processed.messages).toBe(originalBody.messages)
      expect(processed.system).toEqual([
        {
          type: 'text',
          text: 'Primary system prompt',
          cache_control: { type: 'ephemeral', ttl: '1h' }
        }
      ])

      const prepared = await claudeRelayService._prepareRequestHeadersAndPayload(
        processed,
        { 'User-Agent': 'my-custom-client/3.0.0' },
        'oauth-acc-1',
        'sk-ant-oat01-test',
        { account }
      )

      const parsedUid = metadataUserIdHelper.parse(prepared.requestPayload.metadata.user_id)
      expect(parsedUid.deviceId).toBe('b'.repeat(64))
      expect(parsedUid.accountUuid).toBe('11111111-2222-4333-8444-555555555555')
      expect(prepared.requestPayload.metadata.custom_tag).toBe('keep-me')
      expect(JSON.stringify(originalBody)).toBe(snapshot)
    })
  })

  describe('2. OAuth Upstream Headers & Beta Flag Merging', () => {
    it('merges oauth-2025-04-20 with client anthropic-beta untouched, preserves client anthropic-version & User-Agent, and forces accept-encoding: identity', async () => {
      const payload = {
        model: 'claude-opus-5-6',
        max_tokens: 1024,
        tools: [{ name: 'snake_case_tool', input_schema: { type: 'object' } }],
        messages: [{ role: 'user', content: 'hi' }]
      }
      const preSerialized = JSON.stringify(payload)
      claudeRelayService.bodyStore.set(424242, preSerialized)

      try {
        const prepared = await claudeRelayService._prepareRequestHeadersAndPayload(
          payload,
          {
            'Anthropic-Version': '2024-10-22',
            'Anthropic-Beta': 'context-1m-2025-08-07, custom-beta-2026-09-01',
            'User-Agent': 'anthropic-typescript-sdk/1.5.0',
            'Accept-Encoding': 'gzip, zstd',
            'cf-ray': 'must-be-filtered'
          },
          'acc-headers-1',
          'oat-access-token',
          {
            account: { useUnifiedUserAgent: 'false' },
            requestOptions: { bodyStoreId: 424242 },
            isStream: false
          }
        )

        // Reuses pre-serialized bodyStore string without double JSON.stringify
        expect(prepared.bodyString).toBe(preSerialized)
        expect(prepared.headers.authorization).toBe('Bearer oat-access-token')
        expect(prepared.headers['accept-encoding']).toBe('identity')
        expect(prepared.headers['Accept-Encoding']).toBeUndefined()
        expect(prepared.headers['anthropic-version']).toBe('2024-10-22')
        expect(prepared.headers['Anthropic-Version']).toBeUndefined()
        expect(prepared.headers['anthropic-beta']).toBe(
          'oauth-2025-04-20,context-1m-2025-08-07,custom-beta-2026-09-01'
        )
        expect(prepared.headers['Anthropic-Beta']).toBeUndefined()
        expect(prepared.headers['User-Agent']).toBe('anthropic-typescript-sdk/1.5.0')
        expect(prepared.headers['cf-ray']).toBeUndefined()
      } finally {
        claudeRelayService.bodyStore.delete(424242)
      }
    })

    it('falls back to DEFAULT_ANTHROPIC_VERSION and DEFAULT_CLAUDE_CODE_USER_AGENT only when client omits them', async () => {
      const prepared = await claudeRelayService._prepareRequestHeadersAndPayload(
        { model: 'claude-sonnet-4-6', max_tokens: 256, messages: [{ role: 'user', content: 'x' }] },
        {},
        'acc-fallback-1',
        'oat-token-2',
        { account: { useUnifiedUserAgent: 'false' } }
      )

      expect(prepared.headers['anthropic-version']).toBe('2023-06-01')
      expect(prepared.headers['anthropic-beta']).toBe('oauth-2025-04-20')
      expect(prepared.headers['User-Agent']).toBe(
        claudeCodeHeadersService.DEFAULT_CLAUDE_CODE_USER_AGENT
      )
    })

    it('compares semantic and pre-release versions and caches account headers accurately', async () => {
      expect(claudeCodeHeadersService.compareVersions('2.1.92', '1.0.123')).toBe(1)
      expect(claudeCodeHeadersService.compareVersions('2.1.92', '2.1.92-beta.1')).toBe(1)
      expect(claudeCodeHeadersService.compareVersions('2.1.92-beta.2', '2.1.92-beta.1')).toBe(1)
      expect(claudeCodeHeadersService.compareVersions('2.1.9', '2.1.92')).toBe(-1)

      await claudeCodeHeadersService.storeAccountHeaders('acc-1', {
        'User-Agent': 'claude-cli/2.1.95 (external, cli)',
        'X-App': 'cli'
      })
      const latest = await claudeCodeHeadersService.getAccountHeaders('acc-1')
      expect(latest['user-agent']).toBe('claude-cli/2.1.95 (external, cli)')
    })
  })

  describe('3. Raw Chunk Streaming & Multi-Byte UTF-8 Passive Usage Capture', () => {
    it('writes raw decompressed Buffer chunks directly to responseStream without splitting/re-joining while passively capturing usage', async () => {
      claudeAccountService.getAccount.mockResolvedValue({
        id: 'acc-stream-1',
        name: 'Official Stream Account',
        useUnifiedUserAgent: 'false'
      })

      // Split a multi-byte UTF-8 CJK character ("你好" = e4 bd a0 e5 a5 bd) AND an SSE JSON line across 2 TCP chunks
      const partA = Buffer.from(
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-opus-5-6","usage":{"input_tokens":250,"cache_creation_input_tokens":100,"cache_read_input_tokens":900,"speed":"fast","cache_creation":{"ephemeral_5m_input_tokens":40,"ephemeral_1h_input_tokens":60}}}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"'
      )
      const utf8Bytes = Buffer.from('你好世界', 'utf8')
      const rawChunk1 = Buffer.concat([partA, utf8Bytes.subarray(0, 2)])
      const rawChunk2 = Buffer.concat([
        utf8Bytes.subarray(2),
        Buffer.from(
          '"}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":88}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
        )
      ])

      const httpsRequestSpy = jest
        .spyOn(https, 'request')
        .mockImplementation((_options, onResponse) => {
          const mockReq = new EventEmitter()
          mockReq.write = jest.fn()
          mockReq.end = jest.fn(() => {
            const upstreamRes = new EventEmitter()
            upstreamRes.statusCode = 200
            upstreamRes.headers = {
              'content-type': 'text/event-stream',
              'anthropic-ratelimit-unified-5h-status': 'allowed'
            }
            onResponse(upstreamRes)
            process.nextTick(() => {
              upstreamRes.emit('data', rawChunk1)
              upstreamRes.emit('data', rawChunk2)
              upstreamRes.emit('end')
            })
          })
          mockReq.destroy = jest.fn()
          return mockReq
        })

      try {
        const writtenChunks = []
        const resStream = new EventEmitter()
        Object.assign(resStream, {
          headersSent: true,
          destroyed: false,
          writableEnded: false,
          writable: true,
          write: jest.fn((chunk) => {
            writtenChunks.push(chunk)
            return true
          }),
          end: jest.fn(function () {
            this.writableEnded = true
          })
        })

        let capturedUsage = null
        await claudeRelayService._makeClaudeStreamRequestWithUsageCapture(
          {
            model: 'claude-opus-5-6',
            stream: true,
            tools: [{ name: 'raw_tool_name', input_schema: { type: 'object' } }],
            messages: [{ role: 'user', content: 'hi' }]
          },
          'oat-stream-token',
          null,
          { 'user-agent': 'claude-cli/2.1.92 (external, cli)' },
          resStream,
          (usage) => {
            capturedUsage = usage
          },
          'acc-stream-1',
          'claude-official',
          'sess-hash-1'
        )

        // Exact raw Buffer objects forwarded directly without re-encoding or line splitting
        expect(writtenChunks).toHaveLength(2)
        expect(writtenChunks[0]).toBe(rawChunk1)
        expect(writtenChunks[1]).toBe(rawChunk2)
        expect(Buffer.concat(writtenChunks).toString('utf8')).toContain('你好世界')

        expect(capturedUsage).toEqual({
          input_tokens: 250,
          output_tokens: 88,
          cache_creation_input_tokens: 100,
          cache_read_input_tokens: 900,
          model: 'claude-opus-5-6',
          speed: 'fast',
          cache_creation: {
            ephemeral_5m_input_tokens: 40,
            ephemeral_1h_input_tokens: 60
          }
        })
      } finally {
        httpsRequestSpy.mockRestore()
      }
    })
  })

  describe('4. Pure Native Anthropic Endpoints (src/routes/api.js) & Test Payload Helper', () => {
    it('routes /v1/messages cleanly via unifiedClaudeScheduler without mutating req.body fields', async () => {
      const selectSpy = jest
        .spyOn(unifiedClaudeScheduler, 'selectAccountForApiKey')
        .mockResolvedValue({ accountId: 'official-1', accountType: 'claude-official' })
      const relaySpy = jest.spyOn(claudeRelayService, 'relayRequest').mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'msg_native_1',
          type: 'message',
          model: 'claude-opus-5-6',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 10, output_tokens: 5 }
        }),
        accountId: 'official-1'
      })

      try {
        const rawReqBody = {
          model: 'claude-opus-5-6',
          max_tokens: 32000,
          context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] },
          tools: [
            {
              name: 'bash_exec',
              input_schema: { type: 'object' },
              input_examples: [{ cmd: 'pwd' }]
            }
          ],
          thinking: { type: 'adaptive' },
          system: [{ type: 'text', text: 'Sys', cache_control: { type: 'ephemeral', ttl: '1h' } }],
          messages: [{ role: 'user', content: 'run' }]
        }
        const snapshot = JSON.stringify(rawReqBody)

        const req = {
          body: rawReqBody,
          headers: { 'anthropic-beta': 'context-1m-2025-08-07' },
          apiKey: { id: 'key-1', name: 'TestKey', permissions: 'all' }
        }
        const responseHeaders = {}
        const res = {
          statusCode: 200,
          headersSent: false,
          destroyed: false,
          writableEnded: false,
          status: jest.fn(function (code) {
            this.statusCode = code
            return this
          }),
          setHeader: jest.fn((k, v) => {
            responseHeaders[k.toLowerCase()] = v
          }),
          getHeader: jest.fn((k) => responseHeaders[k.toLowerCase()]),
          json: jest.fn(function (obj) {
            this.sentBody = JSON.stringify(obj)
            this.writableEnded = true
            return this
          }),
          send: jest.fn(function (body) {
            this.sentBody = body
            this.writableEnded = true
            return this
          })
        }

        await apiRoutes.handleMessagesRequest(req, res)

        expect(selectSpy).toHaveBeenCalledTimes(1)
        expect(relaySpy).toHaveBeenCalledTimes(1)
        // req.body passed to relay untouched (including context_management, input_examples, ttl: '1h')
        expect(relaySpy.mock.calls[0][0]).toBe(rawReqBody)
        expect(JSON.stringify(rawReqBody)).toBe(snapshot)
        expect(res.statusCode).toBe(200)
        expect(JSON.parse(res.sentBody).id).toBe('msg_native_1')
        expect(apiKeyService.recordUsageWithDetails).toHaveBeenCalledTimes(1)
      } finally {
        selectSpy.mockRestore()
        relaySpy.mockRestore()
      }
    })

    it('builds minimal native Anthropic test payloads with zero built-in prompt injection and uses persistent keep-alive agents', async () => {
      const payload = testPayloadHelper.createClaudeTestPayload('claude-opus-5-6', {
        stream: true,
        thinking: { type: 'adaptive' },
        effort: 'high'
      })

      expect(payload).toEqual({
        model: 'claude-opus-5-6',
        max_tokens: 1000,
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high' },
        stream: true
      })
      expect(payload.system).toBeUndefined()

      const streamEmitter = new EventEmitter()
      axios.mockImplementationOnce(async () => {
        process.nextTick(() => {
          streamEmitter.emit(
            'data',
            Buffer.from(
              'data: {"type":"content_block_delta","delta":{"text":"ok"}}\ndata: {"type":"message_stop"}\n'
            )
          )
          streamEmitter.emit('end')
        })
        return { status: 200, data: streamEmitter }
      })

      const chunks = []
      const resStream = {
        headersSent: false,
        destroyed: false,
        writableEnded: false,
        writeHead: jest.fn(function () {
          this.headersSent = true
        }),
        write: jest.fn((c) => chunks.push(c)),
        end: jest.fn(function () {
          this.writableEnded = true
        })
      }

      await testPayloadHelper.sendStreamTestRequest({
        apiUrl: 'https://api.anthropic.com/v1/messages?beta=true',
        authorization: 'Bearer test-token',
        responseStream: resStream,
        payload,
        proxyAgent: null
      })

      expect(axios).toHaveBeenCalledTimes(1)
      const axiosCfg = axios.mock.calls[0][0]
      expect(axiosCfg.httpsAgent).toBe(testPayloadHelper.getDirectHttpsAgent())
      expect(axiosCfg.httpsAgent.keepAlive).toBe(true)
      expect(axiosCfg.httpsAgent.maxSockets).toBe(256)
      expect(axiosCfg.httpsAgent.maxFreeSockets).toBe(64)
      expect(chunks.join('')).toContain('"type":"test_complete","success":true')
    })

    it('forwards POST /v1/messages/count_tokens natively to upstream /v1/messages/count_tokens without old-session blocking and serves /v1/me, /v1/organizations, /event_logging/batch', async () => {
      const findRouteHandler = (method, routePath) => {
        const layer = apiRoutes.stack.find(
          (l) => l.route && l.route.path === routePath && l.route.methods[method]
        )
        expect(layer).toBeDefined()
        return layer.route.stack[layer.route.stack.length - 1].handle
      }

      const selectSpy = jest
        .spyOn(unifiedClaudeScheduler, 'selectAccountForApiKey')
        .mockResolvedValue({ accountId: 'official-ct-1', accountType: 'claude-official' })
      const relaySpy = jest.spyOn(claudeRelayService, 'relayRequest').mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input_tokens: 4321 }),
        accountId: 'official-ct-1'
      })

      try {
        const countTokensHandler = findRouteHandler('post', '/v1/messages/count_tokens')
        const multiTurnBody = {
          model: 'claude-opus-5-6',
          messages: [
            { role: 'user', content: 'turn 1' },
            { role: 'assistant', content: 'reply 1' },
            { role: 'user', content: 'turn 2 without tools' }
          ]
        }
        const ctHeaders = {}
        const ctRes = {
          statusCode: 200,
          headersSent: false,
          status: jest.fn(function (c) {
            this.statusCode = c
            return this
          }),
          setHeader: jest.fn((k, v) => {
            ctHeaders[k.toLowerCase()] = v
          }),
          getHeader: jest.fn((k) => ctHeaders[k.toLowerCase()]),
          json: jest.fn(function (o) {
            this.payload = o
            return this
          }),
          send: jest.fn(function (s) {
            this.payload = JSON.parse(s)
            return this
          })
        }

        await countTokensHandler(
          {
            body: multiTurnBody,
            headers: {},
            apiKey: { id: 'k-ct', name: 'CTKey', permissions: 'claude', tokenLimit: 100000 }
          },
          ctRes
        )

        expect(relaySpy).toHaveBeenCalledWith(
          multiTurnBody,
          expect.objectContaining({ id: 'k-ct' }),
          expect.any(Object),
          ctRes,
          {},
          expect.objectContaining({
            customPath: '/v1/messages/count_tokens',
            skipUsageRecord: true,
            accountId: 'official-ct-1'
          })
        )
        expect(ctRes.statusCode).toBe(200)
        expect(ctRes.payload).toEqual({ input_tokens: 4321 })

        // Verify /v1/me, /v1/organizations, and /event_logging/batch
        const meHandler = findRouteHandler('get', '/v1/me')
        let meJson = null
        await meHandler(
          { apiKey: { id: 'k1', name: 'UserKey' } },
          { json: (d) => (meJson = d), status: () => ({ json: () => {} }) }
        )
        expect(meJson).toMatchObject({ id: 'user_k1', type: 'user', display_name: 'UserKey' })

        const orgsHandler = findRouteHandler('get', '/v1/organizations')
        let orgsJson = null
        await orgsHandler(
          { apiKey: { id: 'k1', name: 'OrgKey' } },
          { json: (d) => (orgsJson = d), status: () => ({ json: () => {} }) }
        )
        expect(orgsJson).toEqual([{ id: 'org_k1', uuid: 'org_k1', name: 'OrgKey' }])

        const eventBatchHandler = findRouteHandler('post', '/event_logging/batch')
        let batchStatus = null
        let batchJson = null
        eventBatchHandler(
          {},
          {
            status(code) {
              batchStatus = code
              return { json: (d) => (batchJson = d) }
            }
          }
        )
        expect(batchStatus).toBe(200)
        expect(batchJson).toEqual({ success: true })
      } finally {
        selectSpy.mockRestore()
        relaySpy.mockRestore()
      }
    })

    it('parses raw Buffer chunks accurately in claudeRelayService.testAccountConnectionSync', async () => {
      claudeAccountService.getAccount.mockResolvedValue({
        id: 'acc-sync-test',
        name: 'Sync Test Account',
        useUnifiedUserAgent: 'false'
      })
      claudeAccountService.getValidAccessToken.mockResolvedValue('oat-sync-token')

      const httpsRequestSpy = jest
        .spyOn(https, 'request')
        .mockImplementation((_options, onResponse) => {
          const mockReq = new EventEmitter()
          mockReq.write = jest.fn()
          mockReq.end = jest.fn(() => {
            const upstreamRes = new EventEmitter()
            upstreamRes.statusCode = 200
            upstreamRes.headers = { 'content-type': 'text/event-stream' }
            onResponse(upstreamRes)
            process.nextTick(() => {
              upstreamRes.emit(
                'data',
                Buffer.from(
                  'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":8}}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"pong"}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":2}}\n\n'
                )
              )
              upstreamRes.emit('end')
            })
          })
          mockReq.destroy = jest.fn()
          return mockReq
        })

      try {
        const result = await claudeRelayService.testAccountConnectionSync(
          'acc-sync-test',
          'claude-sonnet-4-6'
        )
        expect(result.success).toBe(true)
        expect(result.message).toBe('pong')
        expect(result.model).toBe('claude-sonnet-4-6')
        expect(result.usage).toEqual({ output_tokens: 2 })
      } finally {
        httpsRequestSpy.mockRestore()
      }
    })
  })

  describe('5. Zero-Copy rawBody Buffer Pass-Through, Immediate HTTP 200 Memory Release & Backpressure', () => {
    it('sends unmodified rawBody Buffer directly to https.request with zero JSON.stringify, frees bodyStore immediately on HTTP 200, and applies pause/drain backpressure', async () => {
      claudeAccountService.getAccount.mockResolvedValue({
        id: 'acc-zerocopy-1',
        name: 'ZeroCopy Stream Account',
        useUnifiedUserAgent: 'false',
        useUnifiedClientId: 'false'
      })
      claudeAccountService.getValidAccessToken.mockResolvedValue('oat-zerocopy-token')

      const payload = {
        model: 'claude-opus-5-6',
        max_tokens: 4096,
        stream: true,
        messages: [{ role: 'user', content: 'large context payload'.repeat(50) }]
      }
      const rawBody = Buffer.from(JSON.stringify(payload), 'utf8')
      const clientReq = { rawBody }

      let writtenOutbound = null
      let bodyStoreSizeAtFirstChunk = -1
      let bodyStoreSizeAfterHeaders = -1
      let rawBodyAfterWrite = undefined
      let pauseCalls = 0
      let resumeCalls = 0
      let destroyCalls = 0

      const chunk1 = Buffer.from(
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-opus-5-6","usage":{"input_tokens":100}}}\n\n'
      )
      const chunk2 = Buffer.from(
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":20}}\n\n'
      )

      const httpsRequestSpy = jest
        .spyOn(https, 'request')
        .mockImplementation((reqOptions, onResponse) => {
          const mockReq = new EventEmitter()
          mockReq.write = jest.fn((data) => {
            writtenOutbound = data
          })
          mockReq.end = jest.fn(() => {
            rawBodyAfterWrite = clientReq.rawBody
            const upstreamRes = new EventEmitter()
            upstreamRes.statusCode = 200
            upstreamRes.headers = { 'content-type': 'text/event-stream' }
            upstreamRes.destroyed = false
            upstreamRes.pause = jest.fn(() => {
              pauseCalls += 1
            })
            upstreamRes.resume = jest.fn(() => {
              resumeCalls += 1
              process.nextTick(() => {
                upstreamRes.emit('data', chunk2)
                upstreamRes.emit('end')
              })
            })
            upstreamRes.destroy = jest.fn(() => {
              destroyCalls += 1
              upstreamRes.destroyed = true
            })
            expect(reqOptions.headers['content-length']).toBe(String(rawBody.length))
            onResponse(upstreamRes)
            bodyStoreSizeAfterHeaders = claudeRelayService.bodyStore.size
            process.nextTick(() => {
              bodyStoreSizeAtFirstChunk = claudeRelayService.bodyStore.size
              upstreamRes.emit('data', chunk1)
            })
          })
          mockReq.destroy = jest.fn()
          return mockReq
        })

      const stringifySpy = jest.spyOn(JSON, 'stringify')

      try {
        const resStream = new EventEmitter()
        let writeCount = 0
        Object.assign(resStream, {
          headersSent: true,
          destroyed: false,
          writableEnded: false,
          writable: true,
          write: jest.fn(() => {
            writeCount += 1
            if (writeCount === 1) {
              // Simulate slow client TCP buffer saturation on first chunk
              process.nextTick(() => {
                resStream.emit('drain')
              })
              return false
            }
            return true
          }),
          end: jest.fn(function () {
            this.writableEnded = true
          })
        })

        let capturedUsage = null
        await claudeRelayService.relayStreamRequestWithUsageCapture(
          payload,
          { id: 'k-zc', name: 'ZCKey' },
          resStream,
          { 'user-agent': 'anthropic-sdk/1.0.0' },
          (u) => {
            capturedUsage = u
          },
          null,
          {
            accountId: 'acc-zerocopy-1',
            accountType: 'claude-official',
            sessionHash: 'zc-sess',
            rawBody,
            clientRequest: clientReq
          }
        )

        // 1. Exact same rawBody Buffer sent directly with ZERO JSON.stringify of request payload
        expect(Buffer.isBuffer(writtenOutbound)).toBe(true)
        expect(writtenOutbound).toBe(rawBody)
        const payloadStringifyCalls = stringifySpy.mock.calls.filter(([arg]) => arg === payload)
        expect(payloadStringifyCalls).toHaveLength(0)

        // 2. clientRequest.rawBody cleared immediately after upstream req.write(), and bodyStore freed immediately on HTTP 200
        expect(rawBodyAfterWrite).toBeNull()
        expect(bodyStoreSizeAfterHeaders).toBe(0)
        expect(bodyStoreSizeAtFirstChunk).toBe(0)
        expect(claudeRelayService.bodyStore.size).toBe(0)

        // 3. Backpressure: paused on write() === false and resumed on 'drain'
        expect(pauseCalls).toBe(1)
        expect(resumeCalls).toBe(1)
        expect(destroyCalls).toBe(0)
        expect(capturedUsage).toMatchObject({ input_tokens: 100, output_tokens: 20 })
      } finally {
        stringifySpy.mockRestore()
        httpsRequestSpy.mockRestore()
      }
    })
  })
})
