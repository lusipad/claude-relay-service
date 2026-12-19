const express = require('express')
const request = require('supertest')

const mockApiKey = {
  id: 'key',
  permissions: ['claude'],
  enableModelRestriction: true,
  restrictedModels: ['claude-hidden']
}
jest.mock('../src/middleware/auth', () => ({
  authenticateApiKey: (req, res, next) => {
    req.apiKey = mockApiKey
    req.rateLimitInfo = { window: 1 }
    res.setHeader('Connection', 'close')
    next()
  }
}))
jest.mock('../src/services/apiKeyService', () => ({
  hasPermission: jest.fn((permissions, service) => permissions.includes(service)),
  recordUsageWithDetails: jest.fn().mockResolvedValue({ totalCost: 1 })
}))
jest.mock('../src/utils/logger', () => ({
  api: jest.fn(),
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}))
jest.mock('../src/services/relay/claudeRelayService', () => ({
  relayRequest: jest.fn(),
  relayStreamRequestWithUsageCapture: jest.fn()
}))
jest.mock('../src/services/relay/claudeConsoleRelayService', () => ({
  relayRequest: jest.fn(),
  relayStreamRequestWithUsageCapture: jest.fn()
}))
jest.mock('../src/services/account/claudeAccountService', () => ({
  getAccount: jest.fn().mockResolvedValue({ interceptWarmup: 'true' })
}))
jest.mock('../src/services/account/claudeConsoleAccountService', () => ({
  getAccount: jest.fn(),
  isCountTokensUnavailable: jest.fn()
}))
jest.mock('../src/services/claudeCodeHeadersService', () => ({
  getAccountHeaders: jest.fn().mockResolvedValue({})
}))
jest.mock('../src/services/claudeRelayConfigService', () => ({
  isGlobalSessionBindingEnabled: jest.fn().mockResolvedValue(false),
  extractOriginalSessionId: jest.fn(() => 'session-id'),
  validateNewSession: jest.fn().mockResolvedValue({ valid: true }),
  setOriginalSessionBinding: jest.fn()
}))
jest.mock('../src/services/scheduler/unifiedClaudeScheduler', () => ({
  selectAccountForApiKey: jest.fn(),
  clearSessionMapping: jest.fn()
}))
jest.mock('../src/utils/sessionHelper', () => ({ generateSessionHash: jest.fn(() => 'hash') }))
jest.mock('../src/utils/anthropicRequestDump', () => ({ dumpAnthropicMessagesRequest: jest.fn() }))
jest.mock('../src/utils/requestDetailHelper', () => ({
  createRequestDetailMeta: jest.fn((_req, detail) => detail)
}))
jest.mock('../src/utils/rateLimitHelper', () => ({
  updateRateLimitCounters: jest.fn().mockResolvedValue({})
}))

const { recordUsageWithDetails } = require('../src/services/apiKeyService')
const { updateRateLimitCounters } = require('../src/utils/rateLimitHelper')
const session = require('../src/services/claudeRelayConfigService')
const official = require('../src/services/relay/claudeRelayService')
const consoleService = require('../src/services/relay/claudeConsoleRelayService')
const officialAccounts = require('../src/services/account/claudeAccountService')
const consoleAccounts = require('../src/services/account/claudeConsoleAccountService')
const scheduler = require('../src/services/scheduler/unifiedClaudeScheduler')
const api = require('../src/routes/api')
const compat = require('../src/routes/openaiClaudeRoutes')
const app = express()
app.use(express.json())
app.use('/api', api)
app.use('/claude', api)
app.use('/openai/claude', compat)

const model = 'claude-sonnet-4-6'
const messages = [{ role: 'user', content: 'hi' }]
const officialSelection = { accountId: 'selected', accountType: 'claude-official' }
const consoleSelection = { ...officialSelection, accountType: 'claude-console' }
const usage = {
  input_tokens: 2,
  output_tokens: 5,
  cache_read_input_tokens: 8,
  cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 4 },
  speed: 'Fast'
}
const body = JSON.stringify(
  { model, usage, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
  null,
  2
)
const post = (path, extras = {}) =>
  request(app)
    .post(path)
    .set('anthropic-beta', 'test')
    .send({ messages, model, ...extras })
beforeEach(() => {
  jest.clearAllMocks()
  scheduler.selectAccountForApiKey.mockResolvedValue(officialSelection)
  for (const service of [official, consoleService]) {
    service.relayRequest.mockResolvedValue({
      body,
      statusCode: 200,
      headers: { 'content-length': '1' }
    })
    service.relayStreamRequestWithUsageCapture.mockImplementation(
      async (_body, _key, res, _headers, callback) => {
        callback(usage)
        res.end('data: [DONE]\n\n')
      }
    )
  }
})

it.each([
  ['/api/v1/messages', 'gpt-5'],
  ['/claude/v1/messages', 'gemini-2.5-pro'],
  ['/api/claude/v1/messages', 'ccr,claude-opus-4-6'],
  ['/api/v1/messages/count_tokens', 'grok-4'],
  ['/openai/claude/v1/chat/completions', 'foo']
])('rejects %s request for %s before scheduling', async (path, requested) => {
  expect((await post(path, { model: requested })).status).toBe(400)
  expect(scheduler.selectAccountForApiKey).not.toHaveBeenCalled()
})

it.each([
  '/api/v1/messages',
  '/api/v1/messages/count_tokens',
  '/openai/claude/v1/chat/completions'
])('enforces restricted models at %s', async (path) => {
  expect((await post(path, { model: 'Claude-Hidden' })).status).toBe(403)
  expect(scheduler.selectAccountForApiKey).not.toHaveBeenCalled()
})

it.each([
  ['claude-official', false],
  ['claude-official', true],
  ['claude-console', false],
  ['claude-console', true]
])('reuses %s selection and accounts once for stream=%s', async (accountType, stream) => {
  scheduler.selectAccountForApiKey.mockResolvedValue({ ...officialSelection, accountType })
  const res = await post('/api/v1/messages', {
    stream,
    speed: 'FAST',
    preselectedAccount: { accountId: 'forged' }
  })
  expect(res.status).toBe(200)
  expect(res.text).toBe(stream ? 'data: [DONE]\n\n' : body)
  expect(res.headers.connection).toBe('close')
  expect(scheduler.selectAccountForApiKey).toHaveBeenCalledTimes(1)
  expect(officialAccounts.getAccount).not.toHaveBeenCalled()
  expect(consoleAccounts.getAccount).not.toHaveBeenCalled()
  const isOfficial = accountType === 'claude-official'
  const service = isOfficial ? official : consoleService
  const calls = stream
    ? service.relayStreamRequestWithUsageCapture.mock.calls
    : service.relayRequest.mock.calls
  expect(calls).toHaveLength(1)
  expect(calls[0].at(-1)).toEqual(
    isOfficial ? { preselectedAccount: { ...officialSelection, sessionHash: 'hash' } } : 'selected'
  )
  expect(recordUsageWithDetails).toHaveBeenCalledTimes(1)
  expect(recordUsageWithDetails).toHaveBeenCalledWith(
    'key',
    {
      ...usage,
      cache_creation_input_tokens: 7,
      request_anthropic_beta: 'test',
      request_speed: 'fast',
      speed: 'fast'
    },
    model,
    'selected',
    accountType,
    expect.objectContaining({ stream, statusCode: 200 })
  )
  expect(updateRateLimitCounters).toHaveBeenCalledWith(
    { window: 1 },
    {
      inputTokens: 2,
      outputTokens: 5,
      cacheCreateTokens: 7,
      cacheReadTokens: 8
    },
    model,
    'key',
    accountType,
    { totalCost: 1 }
  )
})

it('still intercepts real warmup messages when enabled', async () => {
  const res = await post('/api/v1/messages', { messages: [{ role: 'user', content: 'Warmup' }] })
  expect(res.body.id).toMatch(/^msg_warmup_/)
  expect(officialAccounts.getAccount).toHaveBeenCalledTimes(1)
  expect(official.relayRequest).not.toHaveBeenCalled()
  expect(recordUsageWithDetails).not.toHaveBeenCalled()
})

it('honors session bindings on count_tokens and forwards the selected account without charging', async () => {
  session.validateNewSession.mockResolvedValueOnce({ valid: true, binding: officialSelection })
  official.relayRequest.mockResolvedValueOnce({
    statusCode: 200,
    headers: {},
    body: '{"input_tokens":2}'
  })
  const res = await post('/api/v1/messages/count_tokens')
  expect(res.body.input_tokens).toBe(2)
  expect(scheduler.selectAccountForApiKey).toHaveBeenCalledWith(
    mockApiKey,
    'hash',
    model,
    officialSelection
  )
  expect(official.relayRequest.mock.calls[0][5]).toEqual({
    preselectedAccount: { ...officialSelection, sessionHash: 'hash' },
    skipUsageRecord: true,
    customPath: '/v1/messages/count_tokens'
  })
  expect(recordUsageWithDetails).not.toHaveBeenCalled()
})

it('keeps the existing Console concurrency retry bounded and bills only the successful request', async () => {
  scheduler.selectAccountForApiKey.mockResolvedValueOnce(consoleSelection)
  consoleService.relayRequest.mockRejectedValueOnce(
    Object.assign(new Error('Full'), { code: 'CONSOLE_ACCOUNT_CONCURRENCY_FULL' })
  )
  const res = await post('/claude/v1/messages')
  expect(res.status).toBe(200)
  expect(scheduler.selectAccountForApiKey).toHaveBeenCalledTimes(2)
  expect(scheduler.clearSessionMapping).toHaveBeenCalledWith('hash')
  expect(recordUsageWithDetails).toHaveBeenCalledTimes(1)
  expect(recordUsageWithDetails.mock.calls[0][4]).toBe('claude-official')
})

it('passes a server-selected account through the OpenAI compatibility layer', async () => {
  const res = await post('/openai/claude/v1/chat/completions')
  expect(res.status).toBe(200)
  expect(res.body.choices[0].message.content).toBe('ok')
  expect(official.relayRequest.mock.calls[0][5].preselectedAccount).toEqual({
    ...officialSelection,
    sessionHash: 'hash'
  })
})

it.each(['/api/v1/models', '/claude/v1/models', '/openai/claude/v1/models'])(
  'lists only allowed models on %s',
  async (path) => {
    const res = await request(app).get(path)
    expect(res.body.data.length).toBeGreaterThan(0)
    expect(res.body.data.every((entry) => entry.owned_by === 'anthropic')).toBe(true)
  }
)

it('rejects a different provider in a Claude model detail URL', async () => {
  expect((await request(app).get('/openai/claude/v1/models/grok-4')).status).toBe(404)
})

it('never sends an unexpected scheduler account to the official relay', async () => {
  scheduler.selectAccountForApiKey.mockResolvedValueOnce({
    accountId: 'legacy',
    accountType: 'bedrock'
  })
  const res = await post('/api/v1/messages')
  expect(res.status).toBe(503)
  expect(official.relayRequest).not.toHaveBeenCalled()
  expect(consoleService.relayRequest).not.toHaveBeenCalled()
})

it.each([
  '/api/v1/messages',
  '/api/v1/messages/count_tokens',
  '/openai/claude/v1/chat/completions'
])('blocks mapped models on %s without billing', async (path) => {
  scheduler.selectAccountForApiKey.mockResolvedValueOnce(consoleSelection)
  consoleService.relayRequest.mockRejectedValueOnce(
    Object.assign(new Error('Mapped model denied'), { code: 'CLAUDE_MODEL_NOT_ALLOWED' })
  )
  const res = await post(path)
  expect(res.status).toBe(403)
  expect(recordUsageWithDetails).not.toHaveBeenCalled()
})

it('blocks a restricted Claude model with a context suffix', async () => {
  const res = await post('/api/v1/messages', { model: 'claude-hidden[1m]' })
  expect(res.status).toBe(403)
  expect(scheduler.selectAccountForApiKey).not.toHaveBeenCalled()
})

it.each(['/api/v1/messages', '/openai/claude/v1/chat/completions'])(
  'returns JSON 403 on a mapped model rejection before the first SSE byte at %s',
  async (path) => {
    scheduler.selectAccountForApiKey.mockResolvedValueOnce(consoleSelection)
    consoleService.relayStreamRequestWithUsageCapture.mockRejectedValueOnce(
      Object.assign(new Error('Mapped model denied'), { code: 'CLAUDE_MODEL_NOT_ALLOWED' })
    )
    const res = await post(path, { stream: true })
    expect(res.status).toBe(403)
    expect(res.type).toBe('application/json')
    expect(recordUsageWithDetails).not.toHaveBeenCalled()
  }
)
