const express = require('express')
const request = require('supertest')

jest.mock('axios', () => ({
  post: jest.fn()
}))

jest.mock('../src/middleware/auth', () => ({
  authenticateAdmin: (req, res, next) => next()
}))

jest.mock('../src/services/account/openaiResponsesAccountService', () => ({
  getAccount: jest.fn()
}))

jest.mock('../src/services/account/claudeAccountService', () => ({
  getAccount: jest.fn()
}))

jest.mock('../src/services/relay/claudeRelayService', () => ({
  testAccountConnection: jest.fn(async (accountId, res, model) =>
    res.status(200).json({ success: true, accountId, model })
  ),
  testAccountConnectionSync: jest.fn(async (accountId, model) => ({
    success: true,
    accountId,
    model
  }))
}))

jest.mock('../src/services/accountTestSchedulerService', () => ({
  validateCronExpression: jest.fn(() => true)
}))
jest.mock('../src/services/accountGroupService', () => ({}))
jest.mock('../src/services/apiKeyService', () => ({}))
jest.mock('../src/models/redis', () => ({
  saveAccountTestResult: jest.fn(async () => {}),
  setAccountLastTestTime: jest.fn(async () => {})
}))
jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  success: jest.fn()
}))
jest.mock('../src/utils/webhookNotifier', () => ({}))
jest.mock('../src/routes/admin/utils', () => ({
  formatAccountExpiry: jest.fn((account) => account),
  mapExpiryField: jest.fn((updates) => updates)
}))

const axios = require('axios')
const ProxyHelper = require('../src/utils/proxyHelper')
const openaiResponsesAccountService = require('../src/services/account/openaiResponsesAccountService')
const claudeRelayService = require('../src/services/relay/claudeRelayService')
const openaiResponsesAccountsRouter = require('../src/routes/admin/openaiResponsesAccounts')
const claudeAccountsRouter = require('../src/routes/admin/claudeAccounts')

describe('Account connectivity test routes', () => {
  const buildApp = () => {
    const app = express()
    app.use(express.json())
    app.use('/admin', openaiResponsesAccountsRouter)
    app.use('/admin', claudeAccountsRouter)
    return app
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterAll(() => {
    ProxyHelper.destroyAgents()
  })

  it('uses ProxyHelper.getAxiosAgentConfig for proxied OpenAI-Responses accounts instead of throwing getProxyAgent error', async () => {
    const fakeAgent = { kind: 'socks5-proxy-agent' }
    const agentConfigSpy = jest
      .spyOn(ProxyHelper, 'getAxiosAgentConfig')
      .mockReturnValue({ httpAgent: fakeAgent, httpsAgent: fakeAgent, proxy: false })

    openaiResponsesAccountService.getAccount.mockResolvedValue({
      id: 'resp-1',
      name: 'ikun',
      apiKey: 'sk-test-key',
      baseApi: 'https://relay.example.com/v1/',
      userAgent: 'codex_cli_rs/0.144.5',
      proxy: JSON.stringify({ type: 'socks5', host: '127.0.0.1', port: 1080 })
    })

    axios.post.mockResolvedValue({
      data: {
        output: [
          {
            type: 'message',
            content: [{ type: 'output_text', text: 'pong from gpt-6-luna' }]
          }
        ]
      }
    })

    const app = buildApp()
    const response = await request(app)
      .post('/admin/openai-responses-accounts/resp-1/test')
      .send({ model: 'gpt-6-luna' })

    expect(response.status).toBe(200)
    expect(response.body.success).toBe(true)
    expect(response.body.data).toMatchObject({
      accountId: 'resp-1',
      accountName: 'ikun',
      model: 'gpt-6-luna',
      responseText: 'pong from gpt-6-luna'
    })

    expect(agentConfigSpy).toHaveBeenCalledWith(
      JSON.stringify({ type: 'socks5', host: '127.0.0.1', port: 1080 })
    )
    expect(axios.post).toHaveBeenCalledWith(
      'https://relay.example.com/v1/responses',
      expect.objectContaining({ model: 'gpt-6-luna', stream: false }),
      expect.objectContaining({
        httpAgent: fakeAgent,
        httpsAgent: fakeAgent,
        proxy: false,
        headers: expect.objectContaining({
          Authorization: 'Bearer sk-test-key',
          'User-Agent': 'codex_cli_rs/0.144.5'
        })
      })
    )

    agentConfigSpy.mockRestore()
  })

  it('extracts text when an OpenAI-Responses upstream ignores stream:false and returns SSE text', async () => {
    openaiResponsesAccountService.getAccount.mockResolvedValue({
      id: 'resp-2',
      name: 'sse-upstream',
      apiKey: 'sk-test-key',
      baseApi: 'https://relay.example.com'
    })

    axios.post.mockResolvedValue({
      data: [
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"Hello "}',
        '',
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"world"}',
        '',
        'data: [DONE]'
      ].join('\n')
    })

    const app = buildApp()
    const response = await request(app)
      .post('/admin/openai-responses-accounts/resp-2/test')
      .send({ model: 'gpt-6.2-sol' })

    expect(response.status).toBe(200)
    expect(response.body.success).toBe(true)
    expect(response.body.data.responseText).toBe('Hello world')
    expect(axios.post).toHaveBeenCalledWith(
      'https://relay.example.com/v1/responses',
      expect.objectContaining({ model: 'gpt-6.2-sol' }),
      expect.objectContaining({ proxy: false })
    )
  })

  it('forwards selected model to claudeRelayService.testAccountConnection', async () => {
    const app = buildApp()
    const response = await request(app)
      .post('/admin/claude-accounts/claude-1/test')
      .send({ model: 'claude-opus-5-6' })

    expect(response.status).toBe(200)
    expect(claudeRelayService.testAccountConnection).toHaveBeenCalledWith(
      'claude-1',
      expect.any(Object),
      'claude-opus-5-6'
    )
  })
})
