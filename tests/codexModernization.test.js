const https = require('https')
const crypto = require('crypto')

jest.mock('../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  api: jest.fn(),
  success: jest.fn(),
  security: jest.fn()
}))

const codexInstructions = require('../src/utils/codexInstructions')
const CodexCliValidator = require('../src/validators/clients/codexCliValidator')

describe('codexInstructions shared module', () => {
  describe('built-in instructions & default headers', () => {
    test('exports modernized CODEX_CLI_INSTRUCTIONS preserving required prefix', () => {
      expect(typeof codexInstructions.CODEX_CLI_INSTRUCTIONS).toBe('string')
      expect(codexInstructions.CODEX_CLI_INSTRUCTIONS.length).toBeGreaterThan(5000)
      expect(
        codexInstructions.CODEX_CLI_INSTRUCTIONS.startsWith(
          codexInstructions.CODEX_INSTRUCTIONS_PREFIX
        )
      ).toBe(true)
      expect(codexInstructions.CODEX_CLI_INSTRUCTIONS).toContain(
        'The user does not see command execution outputs'
      )
      expect(codexInstructions.isCodexInstructions(codexInstructions.CODEX_CLI_INSTRUCTIONS)).toBe(
        true
      )
      expect(
        codexInstructions.isCodexInstructions(
          'You are Codex, based on GPT-5.4. You are running as a coding agent.'
        )
      ).toBe(true)
      expect(
        codexInstructions.isCodexInstructions('You are Codex, an AI coding agent by OpenAI.')
      ).toBe(true)
      expect(codexInstructions.isCodexInstructions('You are a helpful assistant.')).toBe(false)
    })

    test('builds centralized default Codex headers and supports overrides', () => {
      expect(codexInstructions.getDefaultCodexHeaders()).toEqual({
        originator: codexInstructions.CODEX_CLI_ORIGINATOR,
        'user-agent': `${codexInstructions.CODEX_CLI_ORIGINATOR}/${codexInstructions.CODEX_CLI_VERSION}`,
        version: codexInstructions.CODEX_CLI_VERSION
      })

      expect(
        codexInstructions.getDefaultCodexHeaders({
          originator: 'codex_exec',
          version: '0.150.0'
        })
      ).toEqual({
        originator: 'codex_exec',
        'user-agent': 'codex_exec/0.150.0',
        version: '0.150.0'
      })
    })
  })

  describe('Codex client User-Agent & originator detection', () => {
    test.each([
      [
        'codex_cli_rs/0.144.5 (Ubuntu 22.4.0; x86_64) WindowsTerminal',
        'codex_cli_rs',
        '0.144.5',
        false,
        false
      ],
      [
        'codex_vscode/0.35.0 (Windows 10.0.26100; x86_64) unknown (Cursor; 0.4.10)',
        'codex_vscode',
        '0.35.0',
        false,
        false
      ],
      [
        'codex_exec/0.89.0 (Mac OS 26.2.0; arm64) xterm-256color',
        'codex_exec',
        '0.89.0',
        false,
        false
      ],
      ['codex_desktop/0.144.5 (Mac OS 15.5.0; arm64)', 'codex_desktop', '0.144.5', true, false],
      ['Codex Desktop/0.144.5 (Mac OS 15.5.0; arm64)', 'codex_desktop', '0.144.5', true, false],
      ['Codex Desktop/web-gateway', 'codex_desktop', 'web-gateway', true, true],
      ['codex-desktop/1.2.0', 'codex_desktop', '1.2.0', true, false],
      ['codex-tui/0.144.5 (Linux; x86_64)', 'codex_tui', '0.144.5', false, false],
      ['codex_app/1.0.0 (Mac OS; arm64)', 'codex_app', '1.0.0', false, false],
      ['codex_sdk_ts/0.144.5', 'codex_sdk_ts', '0.144.5', false, false],
      ['@openai/codex/0.144.5 (Node.js v22)', 'openai_codex', '0.144.5', false, false],
      ['@openai/codex-sdk/0.144.5', 'openai_codex', '0.144.5', false, false],
      ['@openai/codex', 'openai_codex', '', false, false]
    ])(
      'detects official Codex UA: %s',
      (ua, expectedType, expectedVer, expectedDesktop, expectedGateway) => {
        const parsed = codexInstructions.detectCodexClient(ua)
        expect(parsed).not.toBeNull()
        expect(parsed).toMatchObject({
          clientType: expectedType,
          version: expectedVer,
          isDesktop: expectedDesktop,
          isWebGateway: expectedGateway
        })
        expect(codexInstructions.isCodexClientUserAgent(ua)).toBe(true)
        expect(codexInstructions.isCodexDesktopUserAgent(ua)).toBe(expectedDesktop)
      }
    )

    test.each([
      [''],
      [null],
      ['curl/8.7.1'],
      ['openai-python/1.99.0'],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'],
      ['codex_cli_rs/not-a-semver'],
      ['@openai/codex/not-a-semver']
    ])('rejects non-Codex UA: %s', (ua) => {
      expect(codexInstructions.detectCodexClient(ua)).toBeNull()
      expect(codexInstructions.isCodexClientUserAgent(ua)).toBe(false)
    })

    test('validates originator compatibility across CLI, Desktop, and SDK clients', () => {
      expect(codexInstructions.isOriginatorCompatible('codex_cli_rs', 'codex_cli_rs')).toBe(true)
      expect(codexInstructions.isOriginatorCompatible('codex_cli_rs', 'codex_vscode')).toBe(false)

      // Codex Desktop accepts codex_desktop, "Codex Desktop", codex_cli_rs, or empty (web-gateway)
      expect(codexInstructions.isOriginatorCompatible('codex_desktop', 'codex_desktop')).toBe(true)
      expect(codexInstructions.isOriginatorCompatible('codex_desktop', 'Codex Desktop')).toBe(true)
      expect(codexInstructions.isOriginatorCompatible('codex_desktop', 'codex_cli_rs')).toBe(true)
      expect(codexInstructions.isOriginatorCompatible('codex_desktop', '')).toBe(true)
      expect(codexInstructions.isOriginatorCompatible('codex_desktop', 'codex_vscode')).toBe(false)

      expect(codexInstructions.isOriginatorCompatible('codex_tui', 'codex-tui')).toBe(true)
      expect(codexInstructions.isOriginatorCompatible('codex_tui', 'codex_cli_rs')).toBe(true)
      expect(codexInstructions.isOriginatorCompatible('openai_codex', '@openai/codex')).toBe(true)
      expect(codexInstructions.isOriginatorCompatible('openai_codex', 'codex_sdk_ts')).toBe(true)
      expect(codexInstructions.isOriginatorCompatible('openai_codex', '')).toBe(true)
    })
  })

  describe('model normalization for Codex backend', () => {
    test.each([
      ['gpt-5', 'gpt-5'],
      ['gpt-5-codex', 'gpt-5-codex'],
      ['gpt-5.1', 'gpt-5.1'],
      ['gpt-5.1-codex', 'gpt-5.1-codex'],
      ['gpt-5.1-codex-max', 'gpt-5.1-codex-max'],
      ['gpt-5.1-codex-mini', 'gpt-5.1-codex-mini'],
      ['gpt-5.2', 'gpt-5.2'],
      ['gpt-5.2-codex', 'gpt-5.2-codex'],
      ['gpt-5.3-codex', 'gpt-5.3-codex'],
      ['gpt-5.3-codex-spark', 'gpt-5.3-codex-spark'],
      ['gpt-5.4', 'gpt-5.4'],
      ['gpt-5.4-mini', 'gpt-5.4-mini'],
      ['gpt-5.4-pro', 'gpt-5.4-pro'],
      ['gpt-5.5', 'gpt-5.5'],
      ['gpt-5.6', 'gpt-5.6'],
      ['gpt-5.6-sol', 'gpt-5.6-sol'],
      ['codex-mini', 'codex-mini'],
      ['gpt-6', 'gpt-6'],
      ['gpt-6-mini', 'gpt-6-mini'],
      ['gpt-6-pro', 'gpt-6-pro'],
      ['gpt-6.1', 'gpt-6.1'],
      ['gpt-6-codex', 'gpt-6-codex']
    ])('preserves modern GPT-5.x / GPT-6 / Codex model %s without downgrade', (input, expected) => {
      expect(codexInstructions.getCodexCompatibleModel(input)).toBe(expected)
      const body = { model: input }
      codexInstructions.normalizeGpt5ModelForCodex(body)
      expect(body.model).toBe(expected)
    })

    test.each([
      ['gpt-5-2025-08-07', 'gpt-5'],
      ['gpt-5-mini', 'gpt-5'],
      ['gpt-5-nano', 'gpt-5'],
      ['gpt-5.1-2025-11-13', 'gpt-5.1'],
      ['gpt-5.4-2026-03-05', 'gpt-5.4'],
      ['gpt-6-2026-10-01', 'gpt-6'],
      ['openai/gpt-5.4-pro', 'gpt-5.4-pro'],
      ['openai/gpt-6', 'gpt-6'],
      ['gpt-4.1', 'gpt-4.1'],
      ['o3', 'o3'],
      [null, null]
    ])('normalizes %s -> %s', (input, expected) => {
      expect(codexInstructions.getCodexCompatibleModel(input)).toBe(expected)
    })
  })
})

describe('CodexCliValidator modernization', () => {
  const validSessionId = '01972b7c-89ef-7456-9abc-def012345678'

  test('accepts Codex Desktop (versioned and web-gateway) with flexible originator & instructions', () => {
    const gatewayReq = {
      path: '/openai/v1/responses',
      headers: {
        'user-agent': 'Codex Desktop/web-gateway',
        'x-session-id': validSessionId
      },
      body: {
        model: 'gpt-5.4',
        service_tier: 'priority',
        instructions: 'Codex Desktop built-in workspace instructions'
      }
    }
    expect(CodexCliValidator.validate(gatewayReq)).toBe(true)

    const desktopAppReq = {
      path: '/openai/responses',
      headers: {
        'user-agent': 'codex_desktop/0.144.5 (Mac OS 15.5.0; arm64)',
        originator: 'Codex Desktop',
        session_id: validSessionId
      },
      body: {
        model: 'gpt-5.4-pro',
        instructions: 'You are Codex running in Codex Desktop.'
      }
    }
    expect(CodexCliValidator.validate(desktopAppReq)).toBe(true)
  })

  test('accepts modern Codex CLI / TUI / SDK requests with GPT-5.4 and GPT-6 models', () => {
    const cliReq = {
      path: '/openai/v1/responses',
      headers: {
        'user-agent': 'codex_cli_rs/0.144.5 (Ubuntu 24.04; x86_64)',
        originator: 'codex_cli_rs',
        session_id: validSessionId
      },
      body: {
        model: 'gpt-6',
        instructions: 'You are Codex, based on GPT-6. You are running as a coding agent.'
      }
    }
    expect(CodexCliValidator.validate(cliReq)).toBe(true)

    const tuiReq = {
      path: '/openai/v1/responses',
      headers: {
        'user-agent': 'codex-tui/0.144.5',
        originator: 'codex_cli_rs',
        session_id: validSessionId
      },
      body: {
        model: 'gpt-5.3-codex-spark',
        instructions: codexInstructions.CODEX_CLI_INSTRUCTIONS
      }
    }
    expect(CodexCliValidator.validate(tuiReq)).toBe(true)

    const sdkReq = {
      path: '/openai/v1/responses',
      headers: {
        'user-agent': '@openai/codex/0.144.5',
        session_id: validSessionId
      },
      body: {
        model: 'gpt-5.4',
        instructions: 'You are Codex, an OpenAI coding agent.'
      }
    }
    expect(CodexCliValidator.validate(sdkReq)).toBe(true)
  })

  test('rejects mismatched originator, short session_id, or spoofed non-Codex instructions', () => {
    expect(
      CodexCliValidator.validate({
        path: '/openai/v1/responses',
        headers: {
          'user-agent': 'codex_cli_rs/0.144.5',
          originator: 'codex_vscode',
          session_id: validSessionId
        },
        body: {
          model: 'gpt-5.4',
          instructions: codexInstructions.CODEX_CLI_INSTRUCTIONS
        }
      })
    ).toBe(false)

    expect(
      CodexCliValidator.validate({
        path: '/openai/v1/responses',
        headers: {
          'user-agent': 'codex_cli_rs/0.144.5',
          originator: 'codex_cli_rs',
          session_id: 'short-id'
        },
        body: {
          model: 'gpt-5.4',
          instructions: codexInstructions.CODEX_CLI_INSTRUCTIONS
        }
      })
    ).toBe(false)

    expect(
      CodexCliValidator.validate({
        path: '/openai/v1/responses',
        headers: {
          'user-agent': 'codex_cli_rs/0.144.5',
          originator: 'codex_cli_rs',
          session_id: validSessionId
        },
        body: {
          model: 'gpt-5.4',
          instructions: 'You are a generic assistant.'
        }
      })
    ).toBe(false)
  })

  test('compareVersions safely handles prerelease tags', () => {
    expect(CodexCliValidator.compareVersions('0.145.0-alpha.2', '0.144.5')).toBe(1)
    expect(CodexCliValidator.compareVersions('0.144.5', '0.144.5+build.1')).toBe(0)
    expect(CodexCliValidator.compareVersions('0.38.0', '0.144.5')).toBe(-1)
  })
})

describe('openaiRoutes & openaiResponsesRelayService modernization', () => {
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
      destroyed: false,
      headersSent: false,
      status: jest.fn((code) => {
        res.statusCode = code
        return res
      }),
      json: jest.fn((payload) => {
        res.payload = payload
        return res
      }),
      setHeader: jest.fn((k, v) => {
        res.headers[k] = v
      }),
      write: jest.fn(),
      end: jest.fn(),
      once: jest.fn(),
      removeListener: jest.fn()
    }
    return res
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
      markAccountRateLimited: jest.fn(),
      isAccountRateLimited: jest.fn().mockResolvedValue(false),
      removeAccountRateLimit: jest.fn(),
      markAccountUnauthorized: jest.fn(),
      _deleteSessionMapping: jest.fn().mockResolvedValue()
    }))
    jest.doMock('../src/services/account/openaiAccountService', () => ({
      getAccount: jest.fn(),
      decrypt: jest.fn(() => 'oauth-access-token'),
      isTokenExpired: jest.fn(() => false),
      refreshAccountToken: jest.fn(),
      updateCodexUsageSnapshot: jest.fn()
    }))
    jest.doMock('../src/services/account/openaiResponsesAccountService', () => ({
      getAccount: jest.fn(),
      updateAccount: jest.fn(),
      updateAccountUsage: jest.fn(),
      updateUsageQuota: jest.fn()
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
      extractOpenAICacheReadTokens: jest.fn(() => 0)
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

  test('re-exports CODEX_CLI_INSTRUCTIONS from openaiRoutes for backward compatibility', () => {
    const freshInstructions = require('../src/utils/codexInstructions')
    expect(openaiRoutes.CODEX_CLI_INSTRUCTIONS).toBe(freshInstructions.CODEX_CLI_INSTRUCTIONS)
  })

  test('preserves Codex Desktop service_tier (Fast mode), built-in instructions, xhigh reasoning, and modern fields even when adaptation toggle is enabled', async () => {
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
    axiosMock.post.mockResolvedValue({
      status: 200,
      data: {
        model: 'gpt-5.4-pro',
        usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
      },
      headers: {}
    })

    const desktopInstructions = 'Codex Desktop built-in system instructions'
    const req = {
      method: 'POST',
      path: '/v1/responses',
      originalUrl: '/openai/v1/responses',
      headers: {
        'user-agent': 'Codex Desktop/web-gateway'
      },
      body: {
        model: 'gpt-5.4-pro',
        instructions: desktopInstructions,
        service_tier: 'priority',
        reasoning: { effort: 'xhigh', summary: 'auto' },
        truncation: 'auto',
        parallel_tool_calls: true,
        include: ['reasoning.encrypted_content'],
        prompt_cache_key: 'desktop-cache-key',
        stream: false
      },
      apiKey: {
        id: 'key-desktop',
        permissions: ['openai'],
        enableOpenAIResponsesCodexAdaptation: true,
        enableOpenAIResponsesPayloadRules: false
      },
      on: jest.fn()
    }

    await openaiRoutes.handleResponses(req, createRes())

    expect(axiosMock.post).toHaveBeenCalledTimes(1)
    const [endpoint, postedBody, postedConfig] = axiosMock.post.mock.calls[0]
    expect(endpoint).toBe('https://chatgpt.com/backend-api/codex/responses')
    expect(postedBody).toMatchObject({
      model: 'gpt-5.4-pro',
      instructions: desktopInstructions,
      service_tier: 'priority',
      reasoning: { effort: 'xhigh', summary: 'auto' },
      truncation: 'auto',
      parallel_tool_calls: true,
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: 'desktop-cache-key',
      store: false
    })
    expect(postedConfig.headers['user-agent']).toBe('Codex Desktop/web-gateway')
    expect(apiKeyService.recordUsage.mock.calls[0][8]).toBe('priority')
  })

  test('routes /v1/responses/compact as non-streaming JSON by default, omits store, and reuses persistent keep-alive https.Agent', async () => {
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

    const makeCompactReq = () => ({
      method: 'POST',
      path: '/v1/responses/compact',
      originalUrl: '/openai/v1/responses/compact',
      headers: {
        'user-agent': 'codex_cli_rs/0.144.5',
        originator: 'codex_cli_rs'
      },
      body: {
        model: 'gpt-5.4',
        instructions: 'You are Codex.',
        input: [],
        store: true
      },
      apiKey: { id: 'key-1', permissions: ['openai'] },
      on: jest.fn()
    })

    await openaiRoutes.handleResponses(makeCompactReq(), createRes())
    await openaiRoutes.handleResponses(makeCompactReq(), createRes())

    expect(axiosMock.post).toHaveBeenCalledTimes(2)
    const [url1, body1, cfg1] = axiosMock.post.mock.calls[0]
    const [, , cfg2] = axiosMock.post.mock.calls[1]

    expect(url1).toBe('https://chatgpt.com/backend-api/codex/responses/compact')
    expect(body1.store).toBeUndefined()
    expect(body1.model).toBe('gpt-5.4')
    expect(cfg1.headers.accept).toBe('application/json')
    expect(cfg1.responseType).toBeUndefined()

    // Persistent keep-alive https.Agent reused across direct non-proxy calls
    expect(cfg1.httpsAgent).toBeInstanceOf(https.Agent)
    expect(cfg1.httpsAgent.keepAlive).toBe(true)
    expect(cfg1.httpsAgent.maxSockets).toBe(256)
    expect(cfg1.httpsAgent.maxFreeSockets).toBe(64)
    expect(cfg1.httpsAgent).toBe(cfg2.httpsAgent)
  })

  test('injects centralized default Codex headers for non-Codex clients on OAuth Codex backend', async () => {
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
    axiosMock.post.mockResolvedValue({
      status: 200,
      data: { model: 'gpt-6', usage: { input_tokens: 5, output_tokens: 5 } },
      headers: {}
    })

    const req = {
      method: 'POST',
      path: '/v1/responses',
      originalUrl: '/openai/v1/responses',
      headers: { 'user-agent': 'python-httpx/0.28.1' },
      body: { model: 'gpt-6', stream: false },
      apiKey: {
        id: 'key-1',
        permissions: ['openai'],
        enableOpenAIResponsesCodexAdaptation: false
      },
      on: jest.fn()
    }

    await openaiRoutes.handleResponses(req, createRes())

    const [, postedBody, cfg] = axiosMock.post.mock.calls[0]
    expect(postedBody.model).toBe('gpt-6')
    expect(cfg.headers['originator']).toBe(codexInstructions.CODEX_CLI_ORIGINATOR)
    expect(cfg.headers['user-agent']).toBe(codexInstructions.CODEX_CLI_USER_AGENT)
    expect(cfg.headers['version']).toBe(codexInstructions.CODEX_CLI_VERSION)
  })

  test('openaiResponsesRelayService reuses persistent keep-alive https.Agent, normalizes baseApi, and clears sticky session via prompt_cache_key on 401', async () => {
    openaiResponsesAccountService.getAccount.mockResolvedValue({
      id: 'resp-acct-1',
      name: 'Responses Upstream',
      apiKey: 'sk-upstream',
      baseApi: 'https://api.openai.com/v1/',
      providerEndpoint: 'responses',
      proxy: null
    })
    ProxyHelper.createProxyAgent.mockReturnValue(null)

    axiosMock
      .mockResolvedValueOnce({
        status: 200,
        data: {
          id: 'resp_cmp',
          object: 'response.compaction',
          model: 'gpt-5.4',
          usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 }
        },
        headers: {}
      })
      .mockResolvedValueOnce({
        status: 401,
        data: { error: { message: 'Invalid key' } },
        headers: {}
      })

    const makeRelayReq = () => ({
      method: 'POST',
      path: '/v1/responses/compact',
      headers: { 'user-agent': 'Codex Desktop/0.144.5' },
      body: {
        model: 'gpt-5.4',
        prompt_cache_key: 'cache-session-xyz',
        service_tier: 'priority',
        stream: false
      },
      on: jest.fn(),
      once: jest.fn(),
      removeListener: jest.fn()
    })

    await relayService.handleRequest(
      makeRelayReq(),
      createRes(),
      { id: 'resp-acct-1', name: 'Responses Upstream' },
      { id: 'key-1' }
    )
    await relayService.handleRequest(
      makeRelayReq(),
      createRes(),
      { id: 'resp-acct-1', name: 'Responses Upstream' },
      { id: 'key-1' }
    )

    expect(axiosMock).toHaveBeenCalledTimes(2)
    const opts1 = axiosMock.mock.calls[0][0]
    const opts2 = axiosMock.mock.calls[1][0]

    expect(opts1.url).toBe('https://api.openai.com/v1/responses/compact')
    expect(opts1.httpsAgent).toBeInstanceOf(https.Agent)
    expect(opts1.httpsAgent.keepAlive).toBe(true)
    expect(opts1.httpsAgent.maxSockets).toBe(256)
    expect(opts1.httpsAgent.maxFreeSockets).toBe(64)
    expect(opts1.httpsAgent).toBe(opts2.httpsAgent)

    const expectedHash = crypto.createHash('sha256').update('cache-session-xyz').digest('hex')
    expect(unifiedOpenAIScheduler._deleteSessionMapping).toHaveBeenCalledWith(expectedHash)
  })
})

describe('unified & openaiClaudeRoutes modern model routing', () => {
  let detectBackendFromModel
  let preserveModernResponsesFields
  let DEFAULT_UNIFIED_MODEL
  let normalizeClaudeModelId
  let buildSupportedClaudeModelList
  let DEFAULT_CLAUDE_MODEL

  beforeAll(() => {
    jest.resetModules()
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
    jest.doMock('../src/services/apiKeyService', () => ({
      hasPermission: jest.fn(() => true),
      recordUsageWithDetails: jest.fn().mockResolvedValue({})
    }))
    jest.doMock('../src/handlers/geminiHandlers', () => ({
      handleStandardGenerateContent: jest.fn(),
      handleStandardStreamGenerateContent: jest.fn()
    }))
    jest.doMock('../src/routes/openaiRoutes', () => ({
      handleResponses: jest.fn()
    }))
    jest.doMock('../src/services/relay/claudeRelayService', () => ({
      relayRequest: jest.fn(),
      relayStreamRequestWithUsageCapture: jest.fn(),
      _buildStandardRateLimitMessage: jest.fn(() => 'rate limited')
    }))
    jest.doMock('../src/services/relay/claudeConsoleRelayService', () => ({
      relayRequest: jest.fn(),
      relayStreamRequestWithUsageCapture: jest.fn()
    }))
    jest.doMock('../src/services/scheduler/unifiedClaudeScheduler', () => ({
      selectAccountForApiKey: jest.fn()
    }))
    jest.doMock('../src/services/claudeCodeHeadersService', () => ({
      getAccountHeaders: jest.fn().mockResolvedValue({})
    }))
    jest.doMock('../src/services/pricingService', () => ({
      getModelPricing: jest.fn(() => null)
    }))
    jest.doMock('../src/utils/sessionHelper', () => ({
      generateSessionHash: jest.fn(() => null)
    }))
    jest.doMock('../src/utils/rateLimitHelper', () => ({
      updateRateLimitCounters: jest.fn().mockResolvedValue({ totalTokens: 0, totalCost: 0 })
    }))
    ;({
      detectBackendFromModel,
      preserveModernResponsesFields,
      DEFAULT_UNIFIED_MODEL
    } = require('../src/routes/unified'))
    ;({
      normalizeClaudeModelId,
      buildSupportedClaudeModelList,
      DEFAULT_CLAUDE_MODEL
    } = require('../src/routes/openaiClaudeRoutes'))
  })

  test.each([
    // Claude 5.x & 4.x & Bedrock & CCR
    ['claude-fable-5', 'claude'],
    ['claude-fable-5-mythos-5', 'claude'],
    ['claude-opus-5', 'claude'],
    ['claude-opus-5-20260501', 'claude'],
    ['claude-sonnet-5', 'claude'],
    ['claude-sonnet-5-20260501', 'claude'],
    ['claude-haiku-5', 'claude'],
    ['anthropic/claude-fable-5', 'claude'],
    ['us.anthropic.claude-opus-4-6-20250610-v1:0', 'claude'],
    ['ccr,grok-4.5', 'claude'],
    ['ccr,gpt-5.4', 'claude'],
    // Gemini 4.x & vendor-prefixed
    ['gemini-4-pro', 'gemini'],
    ['gemini-4-flash', 'gemini'],
    ['gemini-4.0-ultra-preview', 'gemini'],
    ['google/gemini-4-pro', 'gemini'],
    ['models/gemini-4-flash', 'gemini'],
    // OpenAI GPT-5.x, GPT-6.x, Codex, o-series
    ['gpt-5.3-codex', 'openai'],
    ['gpt-5.3-codex-spark', 'openai'],
    ['gpt-5.4', 'openai'],
    ['gpt-5.4-pro', 'openai'],
    ['gpt-5.5', 'openai'],
    ['gpt-5.6-sol', 'openai'],
    ['gpt-6', 'openai'],
    ['gpt-6.1-pro', 'openai'],
    ['codex-mini', 'openai'],
    ['o3', 'openai'],
    ['o4-mini', 'openai'],
    ['openai/gpt-5.4', 'openai'],
    ['openai/gpt-6', 'openai'],
    // Grok 4.x
    ['grok-4', 'grok'],
    ['grok-4.7', 'grok'],
    ['xai/grok-4', 'grok'],
    ['x-ai/grok-4.6', 'grok'],
    ['grok/grok-4.5', 'grok']
  ])('detectBackendFromModel(%s) -> %s', (model, expectedBackend) => {
    expect(detectBackendFromModel(model)).toBe(expectedBackend)
  })

  test('preserveModernResponsesFields forwards service_tier, xhigh reasoning, truncation, include, and prompt_cache_key', () => {
    const responsesBody = {
      model: 'gpt-5.4',
      reasoning: { effort: 'medium', summary: 'auto' },
      parallel_tool_calls: true,
      include: ['reasoning.encrypted_content']
    }
    preserveModernResponsesFields(
      {
        service_tier: 'priority',
        prompt_cache_key: 'pck-1',
        parallel_tool_calls: false,
        truncation: 'auto',
        include: ['message.input_image.image_url'],
        reasoning: { effort: 'xhigh', summary: 'detailed' },
        verbosity: 'low'
      },
      responsesBody
    )

    expect(responsesBody).toEqual({
      model: 'gpt-5.4',
      service_tier: 'priority',
      prompt_cache_key: 'pck-1',
      parallel_tool_calls: false,
      truncation: 'auto',
      include: ['reasoning.encrypted_content', 'message.input_image.image_url'],
      reasoning: { effort: 'xhigh', summary: 'detailed' },
      text: { verbosity: 'low' }
    })
  })

  test('modernizes default fallback models and Claude model list / prefix normalization', () => {
    expect(DEFAULT_UNIFIED_MODEL).toBe('claude-sonnet-4-5-20250929')
    expect(DEFAULT_CLAUDE_MODEL).toBe('claude-sonnet-4-5-20250929')

    expect(normalizeClaudeModelId('')).toBe('claude-sonnet-4-5-20250929')
    expect(normalizeClaudeModelId('anthropic/claude-fable-5')).toBe('claude-fable-5')
    expect(normalizeClaudeModelId('anthropic/claude-opus-5')).toBe('claude-opus-5')
    expect(normalizeClaudeModelId('ccr,claude-sonnet-5')).toBe('ccr,claude-sonnet-5')
    expect(normalizeClaudeModelId('us.anthropic.claude-opus-4-6-20250610-v1:0')).toBe(
      'us.anthropic.claude-opus-4-6-20250610-v1:0'
    )

    const modelIds = buildSupportedClaudeModelList().map((m) => m.id)
    expect(modelIds).toEqual(
      expect.arrayContaining([
        'claude-fable-5',
        'claude-opus-5',
        'claude-sonnet-5',
        'claude-haiku-5',
        'claude-opus-4-6',
        'claude-sonnet-4-6',
        'claude-opus-4-20250514',
        'claude-sonnet-4-20250514'
      ])
    )
  })
})
