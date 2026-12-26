const { EventEmitter } = require('events')
const http = require('http')
const https = require('https')
const crypto = require('crypto')

describe('Pure Native OpenAI Responses & Codex Pass-Through Relay', () => {
  let openaiRoutes
  let axiosMock
  let unifiedOpenAIScheduler
  let openaiAccountService
  let openaiResponsesAccountService
  let apiKeyService
  let ProxyHelper
  let relayService

  function createRes() {
    const res = {
      statusCode: 200,
      headers: {},
      chunks: [],
      destroyed: false,
      headersSent: false,
      status: jest.fn((code) => {
        res.statusCode = code
        return res
      }),
      json: jest.fn((payload) => {
        res.headersSent = true
        res.payload = payload
        return res
      }),
      setHeader: jest.fn((k, v) => {
        res.headers[k] = v
      }),
      flushHeaders: jest.fn(() => {
        res.headersSent = true
      }),
      write: jest.fn((chunk) => {
        res.headersSent = true
        res.chunks.push(chunk)
        return true
      }),
      end: jest.fn(() => {
        res.ended = true
      }),
      once: jest.fn(),
      removeListener: jest.fn()
    }
    return res
  }

  function createMockSSEStream(chunks) {
    const emitter = new EventEmitter()
    emitter.pipe = jest.fn()
    emitter.unpipe = jest.fn()
    emitter.destroy = jest.fn()
    const finishPromise = new Promise((resolve) => {
      setImmediate(() => {
        for (const chunk of chunks) {
          emitter.emit('data', chunk)
        }
        emitter.emit('end')
        setImmediate(resolve)
      })
    })
    return { stream: emitter, finishPromise }
  }

  beforeEach(() => {
    jest.resetModules()

    axiosMock = jest.fn()
    axiosMock.post = jest.fn()

    jest.doMock('axios', () => axiosMock)
    jest.doMock('../src/utils/logger', () => ({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      api: jest.fn(),
      success: jest.fn(),
      security: jest.fn()
    }))
    jest.doMock('../src/middleware/auth', () => ({
      authenticateApiKey: (_req, _res, next) => next()
    }))
    jest.doMock('../src/services/scheduler/unifiedOpenAIScheduler', () => ({
      selectAccountForApiKey: jest.fn(),
      markAccountRateLimited: jest.fn().mockResolvedValue({ success: true }),
      isAccountRateLimited: jest.fn().mockResolvedValue(false),
      removeAccountRateLimit: jest.fn().mockResolvedValue({ success: true }),
      markAccountUnauthorized: jest.fn().mockResolvedValue({ success: true }),
      _deleteSessionMapping: jest.fn().mockResolvedValue()
    }))
    jest.doMock('../src/services/account/openaiAccountService', () => ({
      getAccount: jest.fn(),
      decrypt: jest.fn(() => 'oauth-access-token'),
      isTokenExpired: jest.fn(() => false),
      refreshAccountToken: jest.fn(),
      updateCodexUsageSnapshot: jest.fn().mockResolvedValue()
    }))
    jest.doMock('../src/services/account/openaiResponsesAccountService', () => ({
      getAccount: jest.fn(),
      updateAccount: jest.fn().mockResolvedValue(),
      updateAccountUsage: jest.fn().mockResolvedValue(),
      updateUsageQuota: jest.fn().mockResolvedValue()
    }))
    jest.doMock('../src/services/apiKeyService', () => ({
      hasPermission: jest.fn(() => true),
      recordUsage: jest.fn().mockResolvedValue({ total: 0 })
    }))
    jest.doMock('../src/models/redis', () => ({
      getUsageStats: jest.fn()
    }))
    jest.doMock('../src/utils/proxyHelper', () => ({
      createProxyAgent: jest.fn(() => null),
      getProxyDescription: jest.fn(() => 'none')
    }))
    jest.doMock('../src/utils/rateLimitHelper', () => ({
      updateRateLimitCounters: jest.fn().mockResolvedValue({ totalTokens: 0, totalCost: 0 })
    }))
    jest.doMock('../src/utils/requestDetailHelper', () => ({
      createRequestDetailMeta: jest.fn(() => null),
      extractOpenAICacheReadTokens: jest.fn(
        (usage) => usage?.input_tokens_details?.cached_tokens || 0
      )
    }))
    jest.doMock('../src/utils/upstreamErrorHelper', () => ({
      markTempUnavailable: jest.fn().mockResolvedValue(),
      parseRetryAfter: jest.fn(() => null),
      sanitizeErrorForClient: jest.fn((d) => d)
    }))

    axiosMock = require('axios')
    unifiedOpenAIScheduler = require('../src/services/scheduler/unifiedOpenAIScheduler')
    openaiAccountService = require('../src/services/account/openaiAccountService')
    openaiResponsesAccountService = require('../src/services/account/openaiResponsesAccountService')
    apiKeyService = require('../src/services/apiKeyService')
    ProxyHelper = require('../src/utils/proxyHelper')
    relayService = require('../src/services/relay/openaiResponsesRelayService')
    openaiRoutes = require('../src/routes/openaiRoutes')
  })

  describe('route registration & stripped legacy exports', () => {
    test('registers native /responses and /responses/compact routes and removes /images/generations', () => {
      const registeredRoutes = openaiRoutes.stack
        .filter((layer) => layer.route)
        .map((layer) => ({
          path: layer.route.path,
          methods: Object.keys(layer.route.methods)
        }))

      expect(registeredRoutes).toEqual(
        expect.arrayContaining([
          { path: '/responses', methods: ['post'] },
          { path: '/v1/responses', methods: ['post'] },
          { path: '/responses/compact', methods: ['post'] },
          { path: '/v1/responses/compact', methods: ['post'] },
          { path: '/usage', methods: ['get'] },
          { path: '/key-info', methods: ['get'] }
        ])
      )

      const paths = registeredRoutes.map((r) => r.path)
      expect(paths).not.toContain('/images/generations')
      expect(paths).not.toContain('/v1/images/generations')
      expect(paths).not.toContain('/chat/completions')
      expect(paths).not.toContain('/v1/chat/completions')

      expect(openaiRoutes.CODEX_CLI_INSTRUCTIONS).toBeUndefined()
      expect(openaiRoutes.handleImages).toBeUndefined()
      expect(typeof openaiRoutes.handleResponses).toBe('function')
    })
  })

  describe('Codex OAuth (accountType="openai") pure pass-through without prompt or model tampering', () => {
    beforeEach(() => {
      unifiedOpenAIScheduler.selectAccountForApiKey.mockResolvedValue({
        accountId: 'oauth-1',
        accountType: 'openai'
      })
      openaiAccountService.getAccount.mockResolvedValue({
        id: 'oauth-1',
        name: 'Codex OAuth',
        accessToken: 'enc',
        accountId: 'chatgpt-acct-1'
      })
    })

    test.each([
      ['omitted instructions', undefined],
      ['empty instructions', ''],
      ['custom domain instructions', 'You are a domain-specific SQL assistant. Answer concisely.'],
      ['Codex instructions', 'You are Codex, based on GPT-5.6.']
    ])('passes %s through untouched without prompt injection', async (_label, instructionsVal) => {
      axiosMock.post.mockResolvedValue({
        status: 200,
        data: {
          model: 'gpt-5.6',
          usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 }
        },
        headers: {}
      })

      const body = {
        model: 'gpt-5.6',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'SELECT 1' }] }],
        tools: [
          {
            type: 'function',
            name: 'run_sql',
            description: 'Execute SQL query',
            parameters: { type: 'object', properties: { sql: { type: 'string' } } }
          }
        ],
        tool_choice: 'auto',
        stream: false
      }
      if (instructionsVal !== undefined) {
        body.instructions = instructionsVal
      }
      const originalSnapshot = JSON.parse(JSON.stringify(body))

      const req = {
        method: 'POST',
        path: '/v1/responses',
        originalUrl: '/openai/v1/responses',
        headers: {
          'user-agent': 'openai-python/1.99.0'
        },
        body,
        apiKey: {
          id: 'key-1',
          permissions: ['openai'],
          // Legacy toggles on stored key metadata must be completely ignored
          enableOpenAIResponsesCodexAdaptation: true,
          enableOpenAIResponsesPayloadRules: true,
          openaiResponsesPayloadRules: [{ action: 'set', path: 'instructions', value: 'MUTATED' }]
        },
        on: jest.fn()
      }

      await openaiRoutes.handleResponses(req, createRes())

      // req.body itself is never mutated
      expect(req.body).toEqual(originalSnapshot)

      expect(axiosMock.post).toHaveBeenCalledTimes(1)
      const [endpoint, postedBody] = axiosMock.post.mock.calls[0]
      expect(endpoint).toBe('https://chatgpt.com/backend-api/codex/responses')

      if (instructionsVal === undefined) {
        expect(Object.prototype.hasOwnProperty.call(postedBody, 'instructions')).toBe(false)
      } else {
        expect(postedBody.instructions).toBe(instructionsVal)
      }
      expect(postedBody.tools).toEqual(originalSnapshot.tools)
      expect(postedBody.tool_choice).toBe('auto')
      expect(postedBody.input).toEqual(originalSnapshot.input)
      expect(postedBody.store).toBe(false)
    })

    test.each([
      ['gpt-5.4'],
      ['gpt-5.4-pro'],
      ['gpt-5.4-mini'],
      ['gpt-5.6'],
      ['gpt-5.6-sol'],
      ['gpt-5-mini'],
      ['gpt-5-2025-08-07'],
      ['openai/gpt-5.6'],
      ['ft:gpt-5.4:acme::custom-1']
    ])(
      'preserves model "%s" 100% untouched for both scheduler selection and upstream payload',
      async (modelName) => {
        axiosMock.post.mockResolvedValue({
          status: 200,
          data: {
            model: modelName,
            usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }
          },
          headers: {}
        })

        const req = {
          method: 'POST',
          path: '/responses',
          originalUrl: '/openai/responses',
          headers: {
            'user-agent': 'codex_cli_rs/0.144.5',
            originator: 'codex_cli_rs',
            session_id: 'sess-model-check'
          },
          body: {
            model: modelName,
            input: 'hello',
            service_tier: 'priority',
            reasoning: { effort: 'xhigh', summary: 'detailed' },
            truncation: 'auto',
            parallel_tool_calls: false,
            include: ['reasoning.encrypted_content'],
            prompt_cache_key: 'pck-123',
            text: { verbosity: 'low' },
            store: true,
            stream: false
          },
          apiKey: { id: 'key-model', permissions: ['openai'] },
          on: jest.fn()
        }

        await openaiRoutes.handleResponses(req, createRes())

        const expectedSessionHash = crypto
          .createHash('sha256')
          .update('sess-model-check')
          .digest('hex')
        expect(unifiedOpenAIScheduler.selectAccountForApiKey).toHaveBeenCalledWith(
          req.apiKey,
          expectedSessionHash,
          modelName
        )

        const [, postedBody] = axiosMock.post.mock.calls[0]
        expect(postedBody).toEqual({
          model: modelName,
          input: 'hello',
          service_tier: 'priority',
          reasoning: { effort: 'xhigh', summary: 'detailed' },
          truncation: 'auto',
          parallel_tool_calls: false,
          include: ['reasoning.encrypted_content'],
          prompt_cache_key: 'pck-123',
          text: { verbosity: 'low' },
          store: false,
          stream: false
        })
        // Original req.body.store stays untouched
        expect(req.body.store).toBe(true)
        expect(apiKeyService.recordUsage.mock.calls[0][8]).toBe('priority')
      }
    )

    test.each([
      [
        'Codex CLI',
        {
          'user-agent': 'codex_cli_rs/0.150.0 (Windows 11; x86_64)',
          originator: 'codex_cli_rs',
          version: '0.150.0',
          'openai-beta': 'responses=v1',
          session_id: 'cli-sess-1'
        },
        {
          'user-agent': 'codex_cli_rs/0.150.0 (Windows 11; x86_64)',
          originator: 'codex_cli_rs',
          version: '0.150.0',
          'openai-beta': 'responses=v1',
          session_id: 'cli-sess-1'
        }
      ],
      [
        'Codex Desktop app',
        {
          'user-agent': 'Codex Desktop/0.148.0 (Mac OS 15.5; arm64)',
          originator: 'Codex Desktop'
        },
        {
          'user-agent': 'Codex Desktop/0.148.0 (Mac OS 15.5; arm64)',
          originator: 'Codex Desktop'
        }
      ],
      [
        'Codex Desktop web-gateway (omits originator)',
        {
          'user-agent': 'Codex Desktop/web-gateway'
        },
        {
          'user-agent': 'Codex Desktop/web-gateway',
          originator: 'codex_cli_rs'
        }
      ],
      [
        'Codex TypeScript SDK',
        {
          'user-agent': '@openai/codex-sdk/0.144.5',
          originator: '@openai/codex'
        },
        {
          'user-agent': '@openai/codex-sdk/0.144.5',
          originator: '@openai/codex'
        }
      ],
      [
        'Generic OpenAI Responses SDK (omits originator)',
        {
          'user-agent': 'OpenAI/JS 5.2.0'
        },
        {
          'user-agent': 'OpenAI/JS 5.2.0',
          originator: 'codex_cli_rs'
        }
      ],
      [
        'Headerless client (omits both user-agent and originator)',
        {},
        {
          'user-agent': 'codex_cli_rs/0.144.5',
          originator: 'codex_cli_rs'
        }
      ]
    ])(
      'preserves client headers for %s with minimal fallback only when omitted',
      async (_clientLabel, incomingHeaders, expectedIdentityHeaders) => {
        axiosMock.post.mockResolvedValue({
          status: 200,
          data: { model: 'gpt-5.4', usage: { input_tokens: 5, output_tokens: 5 } },
          headers: {}
        })

        const req = {
          method: 'POST',
          path: '/v1/responses',
          originalUrl: '/openai/v1/responses',
          headers: incomingHeaders,
          body: { model: 'gpt-5.4', input: 'ping', stream: false },
          apiKey: { id: 'key-hdr', permissions: ['openai'] },
          on: jest.fn()
        }

        await openaiRoutes.handleResponses(req, createRes())

        const [, , cfg] = axiosMock.post.mock.calls[0]
        expect(cfg.headers).toMatchObject({
          ...expectedIdentityHeaders,
          authorization: 'Bearer oauth-access-token',
          'chatgpt-account-id': 'chatgpt-acct-1',
          host: 'chatgpt.com',
          accept: 'application/json',
          'content-type': 'application/json'
        })
        if (!incomingHeaders.version) {
          expect(cfg.headers.version).toBeUndefined()
        }
      }
    )

    test('routes /responses/compact & /v1/responses/compact as non-streaming JSON by default, omits store without mutating req.body, and reuses keep-alive https.Agent', async () => {
      axiosMock.post.mockResolvedValue({
        status: 200,
        data: {
          id: 'resp_cmp_1',
          object: 'response.compaction',
          model: 'gpt-5.4',
          output: [],
          usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 }
        },
        headers: {}
      })

      const req1 = {
        method: 'POST',
        path: '/v1/responses/compact',
        originalUrl: '/openai/v1/responses/compact',
        headers: {
          'user-agent': 'codex_cli_rs/0.144.5',
          originator: 'codex_cli_rs'
        },
        body: {
          model: 'gpt-5.4',
          instructions: '',
          input: [{ role: 'user', content: 'compact me' }],
          store: true
        },
        apiKey: { id: 'key-1', permissions: ['openai'] },
        on: jest.fn()
      }

      const req2 = {
        ...req1,
        path: '/responses/compact',
        originalUrl: '/openai/responses/compact',
        body: {
          model: 'gpt-5.6',
          input: [{ role: 'user', content: 'compact me too' }]
        }
      }

      await openaiRoutes.handleResponses(req1, createRes())
      await openaiRoutes.handleResponses(req2, createRes())

      expect(axiosMock.post).toHaveBeenCalledTimes(2)
      const [url1, body1, cfg1] = axiosMock.post.mock.calls[0]
      const [url2, body2, cfg2] = axiosMock.post.mock.calls[1]

      expect(url1).toBe('https://chatgpt.com/backend-api/codex/responses/compact')
      expect(url2).toBe('https://chatgpt.com/backend-api/codex/responses/compact')
      expect(body1.store).toBeUndefined()
      expect(req1.body.store).toBe(true)
      expect(body1.instructions).toBe('')
      expect(body2.model).toBe('gpt-5.6')
      expect(cfg1.headers.accept).toBe('application/json')
      expect(cfg1.responseType).toBeUndefined()

      expect(cfg1.httpsAgent).toBeInstanceOf(https.Agent)
      expect(cfg1.httpsAgent.keepAlive).toBe(true)
      expect(cfg1.httpsAgent.maxSockets).toBe(256)
      expect(cfg1.httpsAgent.maxFreeSockets).toBe(64)
      expect(cfg1.httpsAgent).toBe(cfg2.httpsAgent)
    })

    test('streams raw SSE chunks untouched to res.write while passively recording usage and x-codex-* quota snapshots', async () => {
      const rawChunk1 = Buffer.from(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello"}\n\n'
      )
      const rawChunk2 = Buffer.from(
        'event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-5.6","usage":{"input_tokens":50,"output_tokens":12,"total_tokens":62,"input_tokens_details":{"cached_tokens":20}}}}\n\n'
      )
      const { stream, finishPromise } = createMockSSEStream([rawChunk1, rawChunk2])

      axiosMock.post.mockResolvedValue({
        status: 200,
        data: stream,
        headers: {
          'x-request-id': 'req_codex_stream_1',
          'x-codex-primary-used-percent': '42.5',
          'x-codex-primary-window-minutes': '300',
          'x-codex-secondary-used-percent': '15'
        }
      })

      const req = {
        method: 'POST',
        path: '/v1/responses',
        originalUrl: '/openai/v1/responses',
        headers: {},
        body: {
          model: 'gpt-5.6',
          input: 'hi',
          prompt_cache_key: 'cache-key-stream-1',
          service_tier: 'priority'
        },
        apiKey: { id: 'key-stream', permissions: ['openai'] },
        on: jest.fn()
      }
      const res = createRes()

      await openaiRoutes.handleResponses(req, res)
      await finishPromise

      const expectedHash = crypto.createHash('sha256').update('cache-key-stream-1').digest('hex')
      expect(unifiedOpenAIScheduler.selectAccountForApiKey).toHaveBeenCalledWith(
        req.apiKey,
        expectedHash,
        'gpt-5.6'
      )

      // Raw Buffer chunks written straight through untouched
      expect(res.chunks).toEqual([rawChunk1, rawChunk2])
      expect(res.headers['x-request-id']).toBe('req_codex_stream_1')
      expect(res.ended).toBe(true)

      expect(openaiAccountService.updateCodexUsageSnapshot).toHaveBeenCalledWith(
        'oauth-1',
        expect.objectContaining({
          primaryUsedPercent: 42.5,
          primaryWindowMinutes: 300,
          secondaryUsedPercent: 15
        })
      )

      // actualInputTokens = 50 - 20 = 30, cacheReadTokens = 20
      expect(apiKeyService.recordUsage).toHaveBeenCalledWith(
        'key-stream',
        30,
        12,
        0,
        20,
        'gpt-5.6',
        'oauth-1',
        'openai',
        'priority',
        null
      )
    })
  })

  describe('OpenAI-Responses (accountType="openai-responses") pure native pass-through', () => {
    test('delegates from openaiRoutes to openaiResponsesRelayService and forwards payload & headers untouched', async () => {
      unifiedOpenAIScheduler.selectAccountForApiKey.mockResolvedValue({
        accountId: 'resp-acct-1',
        accountType: 'openai-responses'
      })
      openaiResponsesAccountService.getAccount.mockResolvedValue({
        id: 'resp-acct-1',
        name: 'Responses Upstream',
        apiKey: 'sk-upstream-secret',
        baseApi: 'https://api.openai.com/v1/',
        proxy: null
      })
      ProxyHelper.createProxyAgent.mockReturnValue(null)

      axiosMock.mockResolvedValueOnce({
        status: 200,
        data: {
          id: 'resp_1',
          object: 'response',
          model: 'gpt-5.6',
          usage: { input_tokens: 24, output_tokens: 8, total_tokens: 32 }
        },
        headers: { 'x-request-id': 'req_oai_1' }
      })

      const originalPayload = {
        model: 'gpt-5.6',
        instructions: '',
        input: [{ role: 'user', content: 'test' }],
        tools: [{ type: 'web_search_preview' }],
        reasoning: { effort: 'high' },
        service_tier: 'priority',
        store: true,
        stream: false
      }

      const req = {
        method: 'POST',
        path: '/v1/responses',
        originalUrl: '/openai/v1/responses',
        headers: {
          host: 'relay.local:3000',
          authorization: 'Bearer cr_client_api_key',
          'x-api-key': 'cr_client_api_key',
          connection: 'keep-alive',
          'transfer-encoding': 'chunked',
          'cf-ray': '89abcdef',
          'user-agent': 'OpenAI/Python 1.99.0',
          'openai-beta': 'responses=v1',
          originator: 'custom_sdk',
          session_id: 'sess-resp-1'
        },
        body: { ...originalPayload },
        apiKey: { id: 'key-resp', permissions: ['openai'] },
        on: jest.fn(),
        once: jest.fn(),
        removeListener: jest.fn()
      }
      const res = createRes()

      await openaiRoutes.handleResponses(req, res)

      expect(axiosMock).toHaveBeenCalledTimes(1)
      const opts = axiosMock.mock.calls[0][0]
      expect(opts.url).toBe('https://api.openai.com/v1/responses')
      expect(opts.method).toBe('POST')
      // Payload forwarded 100% untouched (even store: true is preserved for standard Responses API!)
      expect(opts.data).toEqual(originalPayload)

      // Auth replaced, hop-by-hop/host/CDN stripped, client headers preserved without duplicate case keys
      expect(opts.headers.Authorization).toBe('Bearer sk-upstream-secret')
      expect(opts.headers.authorization).toBeUndefined()
      expect(opts.headers['x-api-key']).toBeUndefined()
      expect(opts.headers.host).toBeUndefined()
      expect(opts.headers.connection).toBeUndefined()
      expect(opts.headers['transfer-encoding']).toBeUndefined()
      expect(opts.headers['cf-ray']).toBeUndefined()
      expect(opts.headers['User-Agent']).toBe('OpenAI/Python 1.99.0')
      expect(opts.headers['user-agent']).toBeUndefined()
      expect(opts.headers['openai-beta']).toBe('responses=v1')
      expect(opts.headers.originator).toBe('custom_sdk')
      expect(opts.headers.session_id).toBe('sess-resp-1')

      expect(opts.httpAgent).toBeInstanceOf(http.Agent)
      expect(opts.httpsAgent).toBeInstanceOf(https.Agent)
      expect(opts.httpsAgent.keepAlive).toBe(true)
      expect(res.headers['x-request-id']).toBe('req_oai_1')
      expect(apiKeyService.recordUsage).toHaveBeenCalledWith(
        'key-resp',
        24,
        8,
        0,
        0,
        'gpt-5.6',
        'resp-acct-1',
        'openai-responses',
        'priority',
        null
      )
    })

    test('forwards /v1/responses/compact, streams SSE raw chunks passively, and clears sticky session on 401', async () => {
      openaiResponsesAccountService.getAccount.mockResolvedValue({
        id: 'resp-acct-1',
        name: 'Responses Upstream',
        apiKey: 'sk-upstream',
        baseApi: 'https://api.openai.com/v1/',
        proxy: null
      })
      ProxyHelper.createProxyAgent.mockReturnValue(null)

      const sseChunk = Buffer.from(
        'data: {"type":"response.completed","response":{"model":"gpt-5.4","usage":{"input_tokens":30,"output_tokens":10,"total_tokens":40}}}\n\n'
      )
      const { stream, finishPromise } = createMockSSEStream([sseChunk])

      axiosMock
        .mockResolvedValueOnce({
          status: 200,
          data: stream,
          headers: {}
        })
        .mockResolvedValueOnce({
          status: 401,
          data: { error: { message: 'Invalid key' } },
          headers: {}
        })

      const streamReq = {
        method: 'POST',
        path: '/responses',
        headers: { 'user-agent': 'Codex Desktop/0.144.5' },
        body: {
          model: 'gpt-5.4',
          input: 'stream test',
          service_tier: 'priority',
          stream: true
        },
        on: jest.fn(),
        once: jest.fn(),
        removeListener: jest.fn()
      }
      const streamRes = createRes()
      await relayService.handleRequest(
        streamReq,
        streamRes,
        { id: 'resp-acct-1', name: 'Responses Upstream' },
        { id: 'key-1' }
      )
      await finishPromise

      expect(streamRes.chunks).toEqual([sseChunk])
      expect(apiKeyService.recordUsage).toHaveBeenCalledWith(
        'key-1',
        30,
        10,
        0,
        0,
        'gpt-5.4',
        'resp-acct-1',
        'openai-responses',
        'priority',
        null
      )

      const compactReq = {
        method: 'POST',
        path: '/v1/responses/compact',
        headers: { 'user-agent': 'Codex Desktop/0.144.5' },
        body: {
          model: 'gpt-5.4',
          prompt_cache_key: 'cache-session-xyz',
          stream: false
        },
        on: jest.fn(),
        once: jest.fn(),
        removeListener: jest.fn()
      }
      const compactRes = createRes()
      await relayService.handleRequest(
        compactReq,
        compactRes,
        { id: 'resp-acct-1', name: 'Responses Upstream' },
        { id: 'key-1' }
      )

      const opts1 = axiosMock.mock.calls[0][0]
      const opts2 = axiosMock.mock.calls[1][0]
      expect(opts1.url).toBe('https://api.openai.com/v1/responses')
      expect(opts2.url).toBe('https://api.openai.com/v1/responses/compact')
      expect(opts1.httpsAgent).toBe(opts2.httpsAgent)

      const expectedHash = crypto.createHash('sha256').update('cache-session-xyz').digest('hex')
      expect(unifiedOpenAIScheduler._deleteSessionMapping).toHaveBeenCalledWith(expectedHash)
      expect(compactRes.statusCode).toBe(401)
    })
  })
})
