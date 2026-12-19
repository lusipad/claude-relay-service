const express = require('express')
const request = require('supertest')

const mockAuthenticateApiKey = jest.fn((req, res, next) => {
  req.apiKey = { id: 'key-1', permissions: 'all' }
  next()
})
jest.mock('../src/middleware/auth', () => ({
  authenticateApiKey: (req, res, next) => mockAuthenticateApiKey(req, res, next)
}))
jest.mock('../src/utils/logger', () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('../src/routes/openaiClaudeRoutes', () => ({
  handleChatCompletion: jest.fn((req, res) => res.json({ via: 'claude' }))
}))
jest.mock('../src/routes/openaiRoutes', () => ({
  handleResponses: jest.fn((req, res) => res.json({ via: 'codex' })),
  CODEX_CLI_INSTRUCTIONS: 'codex'
}))
jest.mock('../src/services/apiKeyService', () => ({
  hasPermission: jest.fn(() => true)
}))

const { handleChatCompletion } = require('../src/routes/openaiClaudeRoutes')
const { handleResponses } = require('../src/routes/openaiRoutes')
const { hasPermission } = require('../src/services/apiKeyService')
const unifiedRoutes = require('../src/routes/unified')
const app = express()
app.use(express.json())
app.use('/openai', unifiedRoutes)
// 与 app.js 保持相同的路由顺序。Responses 的鉴权与模型校验由 openaiRoutes 自己完成。
app.post(
  ['/openai/v1/responses', '/openai/v1/responses/compact'],
  mockAuthenticateApiKey,
  handleResponses
)

const messages = [{ role: 'user', content: 'hi' }]
const chat = (model, stream = false) =>
  request(app).post('/openai/v1/chat/completions').send({ model, messages, stream })

beforeEach(() => {
  jest.clearAllMocks()
  hasPermission.mockReturnValue(true)
})

it.each(['responses', 'responses/compact'])('authenticates Codex %s exactly once', async (path) => {
  const res = await request(app).post(`/openai/v1/${path}`).send({ model: 'gpt-5-codex' })
  expect(res.body).toEqual({ via: 'codex' })
  expect(mockAuthenticateApiKey).toHaveBeenCalledTimes(1)
  expect(handleResponses).toHaveBeenCalledTimes(1)
  expect(handleChatCompletion).not.toHaveBeenCalled()
})

it.each([
  'grok-4.5',
  'xai/grok-4',
  'gemini-2.5-pro',
  'ccr,claude-3',
  'azure/gpt-5',
  'us.anthropic.claude-v1',
  'other',
  {},
  null,
  undefined,
  ''
])('rejects unsupported model %p before contacting an upstream', async (model) => {
  const res = await chat(model)
  expect(res.status).toBe(400)
  expect(res.body.error.code).toBe('unsupported_model')
  expect(handleChatCompletion).not.toHaveBeenCalled()
  expect(handleResponses).not.toHaveBeenCalled()
})

it.each(['gpt-5-codex', 'gpt-5.3-codex-spark', 'o3', 'codex-mini', 'codex'])(
  'routes %s to Codex',
  async (model) => {
    const res = await chat(model)
    expect(res.body).toEqual({ via: 'codex' })
    expect(mockAuthenticateApiKey).toHaveBeenCalledTimes(1)
    expect(handleResponses.mock.calls[0][0].body).toMatchObject({
      model,
      instructions: 'codex',
      stream: false
    })
    expect(handleChatCompletion).not.toHaveBeenCalled()
  }
)

it.each(['claude-sonnet-4-6', 'claude-opus-4-6[1m]', 'claude-custom', 'haiku'])(
  'routes Claude model %p through the compatibility layer',
  async (model) => {
    const res = await chat(model)
    expect(res.body).toEqual({ via: 'claude' })
    expect(handleResponses).not.toHaveBeenCalled()
  }
)

it.each(['claude-sonnet-4-6', 'gpt-5-codex'])(
  'checks permission on %s before conversion',
  async (model) => {
    hasPermission.mockReturnValue(false)
    expect((await chat(model)).status).toBe(403)
    expect(handleChatCompletion).not.toHaveBeenCalled()
    expect(handleResponses).not.toHaveBeenCalled()
  }
)

it('keeps Codex errors intact and preserves 402', async () => {
  handleResponses.mockRejectedValueOnce(
    Object.assign(new Error('No accounts'), { statusCode: 402 })
  )
  const res = await chat('gpt-5', true)
  expect(res.status).toBe(402)
  expect(res.body.error.code).toBe('no_available_account')
})

it('preserves split UTF-8, CRLF and a trailing partial line, with exactly one DONE', async () => {
  handleResponses.mockImplementationOnce((req, res) => {
    res.setHeader('Content-Type', 'text/event-stream')
    const event = Buffer.from('data: {"type":"response.output_text.delta","delta":"上海"}\r\n\r\n')
    const split = event.indexOf('上') + 1
    res.write(event.subarray(0, split))
    res.write(event.subarray(split, -1))
    res.end('\ndata: {"type":"response.completed","response":{"status":"completed"}}')
  })
  const res = await chat('gpt-5', true)
  expect(res.text).toContain('上海')
  expect(res.text).toContain('"finish_reason":"stop"')
  expect(res.text.match(/data: \[DONE\]/g)).toHaveLength(1)
})

it('coalesces SSE writes and propagates downstream backpressure', async () => {
  const req = { body: { model: 'gpt-5', messages }, apiKey: { permissions: 'all' } }
  const write = jest.fn(() => false)
  const res = { statusCode: 200, json: jest.fn(), write, end: jest.fn(), getHeader: jest.fn() }
  handleResponses.mockImplementationOnce((_req, out) => {
    const data = 'data: {"type":"response.output_text.delta","delta":"a"}\n\n'
    expect(out.write(data + data)).toBe(false)
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0][0].match(/"content":"a"/g)).toHaveLength(2)
  })
  await unifiedRoutes.routeToBackend(req, res, req.body.model)
})

it('returns Chat Completions JSON for a non-stream Responses payload', async () => {
  handleResponses.mockImplementationOnce((req, res) =>
    res.json({
      object: 'response',
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }]
    })
  )
  const res = await chat('gpt-5')
  expect(res.body.object).toBe('chat.completion')
  expect(res.body.choices[0].message.content).toBe('ok')
})

it('filters the /openai model catalog by provider permission', async () => {
  hasPermission.mockImplementation((permissions, service) => service === 'openai')
  const res = await request(app).get('/openai/v1/models')
  expect(res.body.data.length).toBeGreaterThan(0)
  expect(res.body.data.every((m) => m.owned_by === 'openai')).toBe(true)
})
