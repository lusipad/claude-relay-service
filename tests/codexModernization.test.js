const { EventEmitter } = require('events')
const http = require('http')
const https = require('https')
const crypto = require('crypto')

describe('Pure Native OpenAI Responses & Codex Pass-Through Relay', () => {
  let openaiRoutes
  let unifiedOpenAIScheduler
  let openaiAccountService
  let openaiResponsesAccountService
  let apiKeyService
  let ProxyHelper
  let relayService
  let httpsRequestSpy
  let httpRequestSpy
  let queuedUpstreamResponses
  let capturedUpstreamCalls

  function createRes() {
    const emitter = new EventEmitter()
    const res = Object.assign(emitter, {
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
      })
    })
    return res
  }

  function enqueueJsonResponse({ status = 200, data = {}, headers = {} } = {}) {
    queuedUpstreamResponses.push({
      status,
      headers: { 'content-type': 'application/json', ...headers },
      chunks: [Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8')]
    })
  }

  function enqueueSSEStreamResponse(
    chunks,
    { status = 200, headers = {}, manualStream = null } = {}
  ) {
    let resolveFinish
    const finishPromise = new Promise((resolve) => {
      resolveFinish = resolve
    })
    queuedUpstreamResponses.push({
      status,
      headers: { 'content-type': 'text/event-stream', ...headers },
      chunks,
      isSSE: true,
      manualStream,
      onStreamDone: () => setImmediate(resolveFinish)
    })
    return { finishPromise }
  }

  function makeNativeRequestHandler(protocol) {
    return (options, onResponse) => {
      const mockReq = new EventEmitter()
      mockReq.destroyed = false
      const callRecord = {
        protocol,
        url: `${protocol}//${options.hostname}${options.path}`,
        method: options.method || 'POST',
        headers: options.headers || {},
        agent: options.agent,
        bodyBuffer: null,
        parsedBody: null
      }
      capturedUpstreamCalls.push(callRecord)

      mockReq.write = jest.fn((chunk) => {
        callRecord.bodyBuffer = chunk
        try {
          const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          callRecord.parsedBody = JSON.parse(str)
        } catch {
          callRecord.parsedBody = null
        }
      })

      mockReq.destroy = jest.fn((err) => {
        mockReq.destroyed = true
        if (err) {
          process.nextTick(() => mockReq.emit('error', err))
        }
      })

      mockReq.end = jest.fn(() => {
        const nextSpec = queuedUpstreamResponses.shift() || {
          status: 200,
          headers: {},
          chunks: [Buffer.from('{}')]
        }

        if (nextSpec.manualStream) {
          const streamRes = nextSpec.manualStream
          streamRes.statusCode = nextSpec.status
          streamRes.headers = nextSpec.headers
          onResponse(streamRes)
          return
        }

        const upstreamRes = new EventEmitter()
        upstreamRes.statusCode = nextSpec.status
        upstreamRes.headers = nextSpec.headers
        upstreamRes.destroyed = false
        upstreamRes.pause = jest.fn()
        upstreamRes.resume = jest.fn()
        upstreamRes.unpipe = jest.fn()
        upstreamRes.destroy = jest.fn(() => {
          upstreamRes.destroyed = true
        })

        onResponse(upstreamRes)

        setImmediate(() => {
          for (const chunk of nextSpec.chunks || []) {
            if (!upstreamRes.destroyed) {
              upstreamRes.emit('data', chunk)
            }
          }
          if (!upstreamRes.destroyed) {
            upstreamRes.emit('end')
          }
          if (typeof nextSpec.onStreamDone === 'function') {
            nextSpec.onStreamDone()
          }
        })
      })

      return mockReq
    }
  }

  beforeEach(() => {
    jest.resetModules()
    queuedUpstreamResponses = []
    capturedUpstreamCalls = []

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
      extractMinimalReasoningBodyStub: jest.fn(() => undefined),
      extractOpenAICacheReadTokens: jest.fn(
        (usage) => usage?.input_tokens_details?.cached_tokens || 0
      )
    }))
    jest.doMock('../src/services/requestDetailService', () => ({
      isCaptureEnabledFast: jest.fn(() => false),
      isBodyPreviewEnabledFast: jest.fn(() => false)
    }))
    jest.doMock('../src/utils/upstreamErrorHelper', () => ({
      markTempUnavailable: jest.fn().mockResolvedValue(),
      parseRetryAfter: jest.fn(() => null),
      sanitizeErrorForClient: jest.fn((d) => d)
    }))

    httpsRequestSpy = jest
      .spyOn(https, 'request')
      .mockImplementation(makeNativeRequestHandler('https:'))
    httpRequestSpy = jest
      .spyOn(http, 'request')
      .mockImplementation(makeNativeRequestHandler('http:'))

    unifiedOpenAIScheduler = require('../src/services/scheduler/unifiedOpenAIScheduler')
    openaiAccountService = require('../src/services/account/openaiAccountService')
    openaiResponsesAccountService = require('../src/services/account/openaiResponsesAccountService')
    apiKeyService = require('../src/services/apiKeyService')
    ProxyHelper = require('../src/utils/proxyHelper')
    relayService = require('../src/services/relay/openaiResponsesRelayService')
    openaiRoutes = require('../src/routes/openaiRoutes')
  })

  afterEach(() => {
    if (httpsRequestSpy) {
      httpsRequestSpy.mockRestore()
    }
    if (httpRequestSpy) {
      httpRequestSpy.mockRestore()
    }
  })

  describe('route registration & stripped legacy exports', () => {
    test('registers native /responses, /responses/compact, audio, and image routes without legacy /chat/completions converter', () => {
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
          { path: '/transcribe', methods: ['post'] },
          { path: '/v1/audio/transcriptions', methods: ['post'] },
          { path: '/v1/images/generations', methods: ['post'] },
          { path: '/usage', methods: ['get'] },
          { path: '/key-info', methods: ['get'] }
        ])
      )

      const paths = registeredRoutes.map((r) => r.path)
      expect(paths).not.toContain('/chat/completions')
      expect(paths).not.toContain('/v1/chat/completions')

      expect(openaiRoutes.CODEX_CLI_INSTRUCTIONS).toBeUndefined()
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
      enqueueJsonResponse({
        status: 200,
        data: {
          model: 'gpt-5.6',
          usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 }
        }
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
          enableOpenAIResponsesCodexAdaptation: true,
          enableOpenAIResponsesPayloadRules: true,
          openaiResponsesPayloadRules: [{ action: 'set', path: 'instructions', value: 'MUTATED' }]
        },
        on: jest.fn()
      }

      await openaiRoutes.handleResponses(req, createRes())

      expect(req.body).toEqual(originalSnapshot)

      expect(capturedUpstreamCalls).toHaveLength(1)
      const call = capturedUpstreamCalls[0]
      expect(call.url).toBe('https://chatgpt.com/backend-api/codex/responses')
      const postedBody = call.parsedBody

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
        enqueueJsonResponse({
          status: 200,
          data: {
            model: modelName,
            usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }
          }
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

        const postedBody = capturedUpstreamCalls[0].parsedBody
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
        enqueueJsonResponse({
          status: 200,
          data: { model: 'gpt-5.4', usage: { input_tokens: 5, output_tokens: 5 } }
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

        const sentHeaders = capturedUpstreamCalls[0].headers
        expect(sentHeaders).toMatchObject({
          ...expectedIdentityHeaders,
          authorization: 'Bearer oauth-access-token',
          'chatgpt-account-id': 'chatgpt-acct-1',
          host: 'chatgpt.com',
          accept: 'application/json',
          'accept-encoding': 'identity',
          'content-type': 'application/json'
        })
        if (!incomingHeaders.version) {
          expect(sentHeaders.version).toBeUndefined()
        }
      }
    )

    test('routes /responses/compact & /v1/responses/compact as non-streaming JSON by default, omits store without mutating req.body, and reuses keep-alive https.Agent', async () => {
      const compactResp = {
        id: 'resp_cmp_1',
        object: 'response.compaction',
        model: 'gpt-5.4',
        output: [],
        usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 }
      }
      enqueueJsonResponse({ status: 200, data: compactResp })
      enqueueJsonResponse({ status: 200, data: compactResp })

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

      const req2Body = {
        model: 'gpt-5.6',
        input: [{ role: 'user', content: 'compact me too' }]
      }
      const req2RawBody = Buffer.from(JSON.stringify(req2Body), 'utf8')
      const req2 = {
        ...req1,
        path: '/responses/compact',
        originalUrl: '/openai/responses/compact',
        body: req2Body,
        rawBody: req2RawBody
      }

      await openaiRoutes.handleResponses(req1, createRes())
      await openaiRoutes.handleResponses(req2, createRes())

      expect(capturedUpstreamCalls).toHaveLength(2)
      const [call1, call2] = capturedUpstreamCalls

      expect(call1.url).toBe('https://chatgpt.com/backend-api/codex/responses/compact')
      expect(call2.url).toBe('https://chatgpt.com/backend-api/codex/responses/compact')
      expect(call1.parsedBody.store).toBeUndefined()
      expect(req1.body.store).toBe(true)
      expect(call1.parsedBody.instructions).toBe('')
      expect(call2.parsedBody.model).toBe('gpt-5.6')
      // req2 had no `store` property on compact route, so rawBody Buffer was passed zero-copy and cleared!
      expect(call2.bodyBuffer).toBe(req2RawBody)
      expect(req2.rawBody).toBeNull()
      expect(call1.headers.accept).toBe('application/json')

      expect(call1.agent).toBeInstanceOf(https.Agent)
      expect(call1.agent.keepAlive).toBe(true)
      expect(call1.agent.maxSockets).toBe(256)
      expect(call1.agent.maxFreeSockets).toBe(64)
      expect(call1.agent).toBe(call2.agent)
    })

    test('reuses req.rawBody Buffer with zero JSON.stringify when store: false on /v1/responses and applies stream backpressure', async () => {
      const rawChunk1 = Buffer.from(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello"}\n\n'
      )
      const rawChunk2 = Buffer.from(
        'event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-5.6","usage":{"input_tokens":50,"output_tokens":12,"total_tokens":62,"input_tokens_details":{"cached_tokens":20}}}}\n\n'
      )

      const manualStream = new EventEmitter()
      manualStream.destroyed = false
      let streamDoneResolve
      const finishPromise = new Promise((r) => {
        streamDoneResolve = r
      })
      manualStream.pause = jest.fn()
      manualStream.resume = jest.fn(() => {
        setImmediate(() => {
          manualStream.emit('data', rawChunk2)
          manualStream.emit('end')
          setImmediate(streamDoneResolve)
        })
      })
      manualStream.destroy = jest.fn(() => {
        manualStream.destroyed = true
      })

      enqueueSSEStreamResponse([], {
        status: 200,
        manualStream,
        headers: {
          'x-request-id': 'req_codex_stream_1',
          'x-codex-primary-used-percent': '42.5',
          'x-codex-primary-window-minutes': '300',
          'x-codex-secondary-used-percent': '15'
        }
      })

      const body = {
        model: 'gpt-5.6',
        input: 'hi',
        store: false,
        prompt_cache_key: 'cache-key-stream-1',
        service_tier: 'priority'
      }
      const rawBody = Buffer.from(JSON.stringify(body), 'utf8')

      const req = {
        method: 'POST',
        path: '/v1/responses',
        originalUrl: '/openai/v1/responses',
        headers: {},
        body,
        rawBody,
        apiKey: { id: 'key-stream', permissions: ['openai'] },
        on: jest.fn(),
        removeListener: jest.fn()
      }
      const res = createRes()
      res.write = jest.fn((chunk) => {
        res.headersSent = true
        res.chunks.push(chunk)
        if (res.chunks.length === 1) {
          setImmediate(() => res.emit('drain'))
          return false
        }
        return true
      })

      const stringifySpy = jest.spyOn(JSON, 'stringify')
      try {
        await openaiRoutes.handleResponses(req, res)
        // Emit first chunk after handleResponses attaches stream listeners
        manualStream.emit('data', rawChunk1)
        await finishPromise

        // Zero-copy rawBody Buffer sent directly and cleared immediately
        expect(capturedUpstreamCalls[0].bodyBuffer).toBe(rawBody)
        expect(req.rawBody).toBeNull()
        expect(stringifySpy).not.toHaveBeenCalled()

        // Backpressure pause/drain verified
        expect(manualStream.pause).toHaveBeenCalledTimes(1)
        expect(manualStream.resume).toHaveBeenCalledTimes(1)

        const expectedHash = crypto.createHash('sha256').update('cache-key-stream-1').digest('hex')
        expect(unifiedOpenAIScheduler.selectAccountForApiKey).toHaveBeenCalledWith(
          req.apiKey,
          expectedHash,
          'gpt-5.6'
        )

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
      } finally {
        stringifySpy.mockRestore()
      }
    })
  })

  describe('OpenAI-Responses (accountType="openai-responses") pure native pass-through', () => {
    test('delegates from openaiRoutes to openaiResponsesRelayService and forwards rawBody Buffer zero-copy & headers untouched', async () => {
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

      enqueueJsonResponse({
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
      const rawBody = Buffer.from(JSON.stringify(originalPayload), 'utf8')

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
          'content-length': '999999',
          'accept-encoding': 'gzip, br',
          'cf-ray': '89abcdef',
          'user-agent': 'OpenAI/Python 1.99.0',
          'openai-beta': 'responses=v1',
          originator: 'custom_sdk',
          session_id: 'sess-resp-1'
        },
        body: { ...originalPayload },
        rawBody,
        apiKey: { id: 'key-resp', permissions: ['openai'] },
        on: jest.fn(),
        once: jest.fn(),
        removeListener: jest.fn()
      }
      const res = createRes()

      const stringifySpy = jest.spyOn(JSON, 'stringify')
      try {
        await openaiRoutes.handleResponses(req, res)

        expect(capturedUpstreamCalls).toHaveLength(1)
        const call = capturedUpstreamCalls[0]
        expect(call.url).toBe('https://api.openai.com/v1/responses')
        expect(call.method).toBe('POST')
        // Zero-copy rawBody Buffer forwarded directly with 0 JSON.stringify calls and req.rawBody cleared!
        expect(call.bodyBuffer).toBe(rawBody)
        expect(req.rawBody).toBeNull()
        expect(stringifySpy).not.toHaveBeenCalled()
        expect(call.parsedBody).toEqual(originalPayload)

        expect(call.headers.Authorization).toBe('Bearer sk-upstream-secret')
        expect(call.headers.authorization).toBeUndefined()
        expect(call.headers['x-api-key']).toBeUndefined()
        expect(call.headers.host).toBeUndefined()
        expect(call.headers.connection).toBeUndefined()
        expect(call.headers['transfer-encoding']).toBeUndefined()
        expect(call.headers['content-length']).toBeUndefined()
        expect(call.headers['Content-Length']).toBe(String(rawBody.length))
        expect(call.headers['Accept-Encoding']).toBe('identity')
        expect(call.headers['cf-ray']).toBeUndefined()
        expect(call.headers['User-Agent']).toBe('OpenAI/Python 1.99.0')
        expect(call.headers['user-agent']).toBeUndefined()
        expect(call.headers['openai-beta']).toBe('responses=v1')
        expect(call.headers.originator).toBe('custom_sdk')
        expect(call.headers.session_id).toBe('sess-resp-1')

        expect(call.agent).toBeInstanceOf(https.Agent)
        expect(call.agent.keepAlive).toBe(true)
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
      } finally {
        stringifySpy.mockRestore()
      }
    })

    test('forwards /v1/responses/compact, streams SSE raw chunks with pause/drain backpressure, and clears sticky session on 401', async () => {
      openaiResponsesAccountService.getAccount.mockResolvedValue({
        id: 'resp-acct-1',
        name: 'Responses Upstream',
        apiKey: 'sk-upstream',
        baseApi: 'https://api.openai.com/v1/',
        proxy: null
      })
      ProxyHelper.createProxyAgent.mockReturnValue(null)

      const sseChunk1 = Buffer.from(
        'data: {"type":"response.output_text.delta","delta":"Part1"}\n\n'
      )
      const sseChunk2 = Buffer.from(
        'data: {"type":"response.completed","response":{"model":"gpt-5.4","usage":{"input_tokens":30,"output_tokens":10,"total_tokens":40}}}\n\n'
      )
      const manualStream = new EventEmitter()
      manualStream.destroyed = false
      let resolveStreamDone
      const finishPromise = new Promise((r) => {
        resolveStreamDone = r
      })
      manualStream.pause = jest.fn()
      manualStream.resume = jest.fn(() => {
        setImmediate(() => {
          manualStream.emit('data', sseChunk2)
          manualStream.emit('end')
          setImmediate(resolveStreamDone)
        })
      })
      manualStream.destroy = jest.fn()

      enqueueSSEStreamResponse([], { status: 200, manualStream })
      enqueueJsonResponse({ status: 401, data: { error: { message: 'Invalid key' } } })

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
      streamRes.write = jest.fn((chunk) => {
        streamRes.headersSent = true
        streamRes.chunks.push(chunk)
        if (streamRes.chunks.length === 1) {
          setImmediate(() => streamRes.emit('drain'))
          return false
        }
        return true
      })

      await relayService.handleRequest(
        streamReq,
        streamRes,
        { id: 'resp-acct-1', name: 'Responses Upstream' },
        { id: 'key-1' }
      )
      manualStream.emit('data', sseChunk1)
      await finishPromise

      expect(manualStream.pause).toHaveBeenCalledTimes(1)
      expect(manualStream.resume).toHaveBeenCalledTimes(1)
      expect(streamRes.chunks).toEqual([sseChunk1, sseChunk2])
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

      const [call1, call2] = capturedUpstreamCalls
      expect(call1.url).toBe('https://api.openai.com/v1/responses')
      expect(call2.url).toBe('https://api.openai.com/v1/responses/compact')
      expect(call1.agent).toBe(call2.agent)

      const expectedHash = crypto.createHash('sha256').update('cache-session-xyz').digest('hex')
      expect(unifiedOpenAIScheduler._deleteSessionMapping).toHaveBeenCalledWith(expectedHash)
      expect(compactRes.statusCode).toBe(401)
    })
  })
})
