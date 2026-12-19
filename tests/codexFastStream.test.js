const { EventEmitter, once } = require('node:events')
const { Readable, Writable, PassThrough } = require('node:stream')
const express = require('express')
const request = require('supertest')

jest.mock('../config/config', () => ({ requestTimeout: 5000 }))
jest.mock('axios', () => Object.assign(jest.fn(), { post: jest.fn() }))
jest.mock('../src/middleware/auth', () => ({
  authenticateApiKey: (req, _res, next) => {
    req.apiKey = {
      id: 'key',
      permissions: ['openai'],
      enableModelRestriction: true,
      restrictedModels: ['gpt-4.1']
    }
    req.rateLimitInfo = { tokenCountKey: 'count' }
    next()
  }
}))
jest.mock('../src/services/scheduler/unifiedOpenAIScheduler', () => ({
  selectAccountForApiKey: jest.fn(),
  markAccountRateLimited: jest.fn()
}))
jest.mock('../src/services/account/openaiAccountService', () => ({
  getAccount: jest.fn(async () => ({ id: 'selected', accessToken: 'encrypted' })),
  isTokenExpired: () => false,
  decrypt: () => 'test',
  updateCodexUsageSnapshot: jest.fn(async () => {})
}))
jest.mock('../src/services/account/openaiResponsesAccountService', () => ({
  getAccount: jest.fn(async () => ({
    id: 'selected',
    apiKey: 'test',
    baseApi: 'https://test.invalid/v1',
    dailyQuota: '10'
  })),
  updateAccountUsage: jest.fn(),
  updateUsageQuota: jest.fn()
}))
jest.mock('../src/services/apiKeyService', () => ({
  hasPermission: jest.fn(() => true),
  recordUsage: jest.fn(async () => ({ realCost: 0.125, ratedCost: 0.25 }))
}))
jest.mock('../src/models/redis', () => ({}))
jest.mock('../src/utils/logger', () => ({
  info: jest.fn(),
  debug: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  security: jest.fn(),
  api: jest.fn()
}))
jest.mock('../src/utils/proxyHelper', () => ({ createProxyAgent: () => null }))
jest.mock('../src/utils/rateLimitHelper', () => ({
  updateRateLimitCounters: jest.fn(async () => ({ totalTokens: 28 }))
}))

const axios = require('axios')
const scheduler = require('../src/services/scheduler/unifiedOpenAIScheduler')
const responses = require('../src/services/account/openaiResponsesAccountService')
const apiKeyService = require('../src/services/apiKeyService')
const { updateRateLimitCounters } = require('../src/utils/rateLimitHelper')
const {
  ResponsesMeter,
  watchDisconnect,
  forwardResponsesStream,
  readErrorBody
} = require('../src/services/relay/openaiStream')
const router = require('../src/routes/openaiRoutes')
const app = express().use(express.json()).use('/openai', router)

const delta = 'data: {"type":"response.output_text.delta","delta":"你好"}\r\n\r\n'
const completed =
  'data:{"type":"response.completed","response":{"model":"gpt-5.4","usage":{"input_tokens":20,"output_tokens":8,"input_tokens_details":{"cached_tokens":12}}}}'
const limited = 'data: {"error":{"type":"usage_limit_reached","resets_in_seconds":90}}\r\n\r\n'

beforeEach(() => jest.clearAllMocks())

test('only parses the final accounting event for 10,000 normal SSE deltas', () => {
  const meter = new ResponsesMeter()
  const packet = Buffer.from(delta.repeat(10000) + completed)
  const parse = jest.spyOn(JSON, 'parse')
  try {
    for (let i = 0; i < packet.length; i += 103) {
      meter.feed(packet.subarray(i, i + 103))
    }
    meter.finish()
    expect(parse).toHaveBeenCalledTimes(1)
  } finally {
    parse.mockRestore()
  }
  expect(meter.usage.output_tokens).toBe(8)
  expect(meter.parts).toHaveLength(0)
})

test('upstream pauses until the downstream drains, never buffers the full output', async () => {
  const chunks = Array.from({ length: 128 }, () => Buffer.from(delta))
  const source = Readable.from([...chunks, Buffer.from(completed)])
  let release
  let writes = 0
  const sink = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, done) {
      writes++
      if (writes === 1) {
        release = done
      } else {
        done()
      }
    }
  })
  const paused = once(source, 'pause')
  const forwarding = forwardResponsesStream(source, sink)
  await paused
  expect(writes).toBe(1)
  expect(source.isPaused()).toBe(true)
  release()
  const meter = await forwarding
  expect(writes).toBe(129)
  expect(meter.usage.input_tokens).toBe(20)
  expect(sink.writableEnded).toBe(false)
  sink.end()
})

test('normal POST request close is ignored, downstream disconnect cancels upstream and removes listeners', async () => {
  const source = new PassThrough()
  const req = new EventEmitter()
  const sink = new Writable({
    write(_chunk, _encoding, done) {
      done()
    }
  })
  const watch = watchDisconnect(req, sink)
  const forwarding = forwardResponsesStream(source, sink)
  req.emit('close')
  expect(watch.signal.aborted).toBe(false)
  source.write(`${completed}\n\n`)
  sink.destroy()
  const meter = await forwarding
  watch.cleanup()
  expect(meter.usage.input_tokens).toBe(20)
  expect(watch.signal.aborted).toBe(true)
  expect(source.destroyed).toBe(true)
  expect(sink.listenerCount('close')).toBe(0)
  expect(req.listenerCount('aborted')).toBe(0)
})

test.each(['openai', 'openai-responses'])(
  '%s keeps fragmented SSE bytes and bills once with the actual model, tier and cache reads',
  async (accountType) => {
    scheduler.selectAccountForApiKey.mockResolvedValue({ accountId: 'selected', accountType })
    const raw = Buffer.from(`${delta + completed}\r\n\r\n${limited}`)
    const upstream = {
      status: 200,
      headers: {},
      data: Readable.from([...raw].map((byte) => Buffer.from([byte])))
    }
    const send = accountType === 'openai' ? axios.post : axios
    send.mockResolvedValueOnce(upstream)
    const response = await request(app)
      .post('/openai/v1/responses')
      .send({ model: 'gpt-5', stream: true, service_tier: 'priority', prompt_cache_key: 'sid' })
      .expect(200)
    expect(response.text).toBe(raw.toString())
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage).toHaveBeenCalledWith(
      'key',
      8,
      8,
      0,
      12,
      'gpt-5.4',
      'selected',
      accountType,
      'priority',
      expect.objectContaining({ stream: true })
    )
    expect(updateRateLimitCounters).toHaveBeenCalledTimes(1)
    expect(scheduler.markAccountRateLimited).toHaveBeenCalledWith(
      'selected',
      accountType,
      scheduler.selectAccountForApiKey.mock.calls[0][1],
      90
    )
    if (accountType === 'openai-responses') {
      expect(responses.getAccount).toHaveBeenCalledTimes(1)
      expect(responses.updateAccountUsage).toHaveBeenCalledWith('selected', 28)
      expect(responses.updateUsageQuota).toHaveBeenCalledWith('selected', 0.125)
    }
  }
)

test('compact defaults to a JSON response without passing store upstream', async () => {
  scheduler.selectAccountForApiKey.mockResolvedValue({
    accountId: 'selected',
    accountType: 'openai'
  })
  axios.post.mockResolvedValueOnce({
    status: 200,
    headers: {},
    data: { model: 'gpt-5', usage: { input_tokens: 1, output_tokens: 2 } }
  })
  await request(app)
    .post('/openai/v1/responses/compact')
    .send({ model: 'gpt-5', store: true })
    .expect(200)
    .expect('Content-Type', /json/)
  const [endpoint, payload, options] = axios.post.mock.calls[0]
  expect(endpoint).toMatch(/responses\/compact$/)
  expect(payload).not.toHaveProperty('store')
  expect(options.responseType).not.toBe('stream')
  expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
})

test('rejects unknown providers, malformed selectors, blocked models and removed images route before scheduling', async () => {
  for (const model of ['gemini-2.5-pro', 'claude-sonnet-4', 'gpt-image-2', null, 123]) {
    await request(app).post('/openai/v1/responses').send({ model }).expect(400)
  }
  await request(app).post('/openai/v1/responses').send({ model: 'GPT-4.1' }).expect(403)
  await request(app).post('/openai/v1/images/generations').send({}).expect(404)
  expect(scheduler.selectAccountForApiKey).not.toHaveBeenCalled()
})

test('a streaming 429 marks the account with its reset window and never bills usage', async () => {
  scheduler.selectAccountForApiKey.mockResolvedValue({
    accountId: 'selected',
    accountType: 'openai'
  })
  axios.post.mockResolvedValueOnce({
    status: 429,
    headers: {},
    data: Readable.from(['{"error":{"resets_in_seconds":', '45}}'])
  })
  const result = await request(app)
    .post('/openai/v1/responses')
    .send({ model: 'gpt-5', stream: true })
    .expect(429)
  expect(result.text).toContain('resets_in_seconds')
  expect(scheduler.markAccountRateLimited).toHaveBeenCalledWith('selected', 'openai', null, 45)
  expect(apiKeyService.recordUsage).not.toHaveBeenCalled()
})

test('oversized upstream error bodies stop reading at 1 MiB', async () => {
  const source = Readable.from([Buffer.alloc(1024 * 1024), Buffer.from('extra')])
  expect(await readErrorBody(source)).toBe('')
  expect(source.destroyed).toBe(true)
})

test('handles top-level SSE error codes and an unterminated final event', () => {
  const meter = new ResponsesMeter()
  meter.feed('data: {"type":"error","code":"rate_limit_exceeded","resets_in_seconds":135}')
  meter.finish()
  expect(meter.rateLimited).toBe(true)
  expect(meter.resetSeconds).toBe(135)
})

test('both standard and compact routes require a final model', async () => {
  for (const path of ['/openai/v1/responses', '/openai/v1/responses/compact']) {
    const response = await request(app).post(path).send({ input: 'test' }).expect(400)
    expect(response.body.error.code).toBe('unsupported_model')
  }
  expect(scheduler.selectAccountForApiKey).not.toHaveBeenCalled()
})

test('payload rules can fill a missing model but cannot remove it or select a restricted model', async () => {
  const rules = require('../src/services/requestBodyRuleService')
  const apply = jest.spyOn(rules, 'applyRules')
  const apiKey = {
    id: 'key',
    permissions: ['openai'],
    enableOpenAIResponsesPayloadRules: true,
    enableModelRestriction: true,
    restrictedModels: ['gpt-4.1'],
    openaiResponsesPayloadRules: [{ path: 'model', valueType: 'string', value: 'gpt-5' }]
  }
  const invoke = (body) => {
    const req = {
      apiKey,
      body,
      path: '/V1/Responses/',
      originalUrl: '/openai/V1/Responses/?q=/responses/compact',
      headers: {}
    }
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() }
    return router.handleResponses(req, res).then(() => res)
  }
  try {
    scheduler.selectAccountForApiKey.mockResolvedValue({
      accountId: 'selected',
      accountType: 'openai'
    })
    axios.post.mockResolvedValueOnce({ status: 200, headers: {}, data: { model: 'gpt-5' } })
    const valid = await invoke({ stream: false })
    expect(valid.status).toHaveBeenCalledWith(200)
    expect(scheduler.selectAccountForApiKey).toHaveBeenCalledWith(apiKey, null, 'gpt-5')
    apply.mockReturnValueOnce({})
    expect((await invoke({ model: 'gpt-5' })).status).toHaveBeenCalledWith(400)
    apply.mockReturnValueOnce({ model: 'gpt-4.1' })
    expect((await invoke({ model: 'gpt-5' })).status).toHaveBeenCalledWith(403)
    expect(scheduler.selectAccountForApiKey).toHaveBeenCalledTimes(1)
  } finally {
    apply.mockRestore()
  }
})

test.each(['response.incomplete', 'response.failed'])(
  '%s bills reported usage exactly once even when a terminal record repeats',
  async (type) => {
    const terminal = completed.replace('response.completed', type)
    scheduler.selectAccountForApiKey.mockResolvedValue({
      accountId: 'selected',
      accountType: 'openai'
    })
    axios.post.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: Readable.from([terminal, '\r\n\r\n', terminal])
    })
    await request(app)
      .post('/openai/v1/responses')
      .send({ model: 'gpt-5', stream: true })
      .expect(200)
    expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(1)
    expect(apiKeyService.recordUsage).toHaveBeenCalledWith(
      'key',
      8,
      8,
      0,
      12,
      'gpt-5.4',
      'selected',
      'openai',
      null,
      expect.objectContaining({ stream: true })
    )
  }
)

test('a failed response without usage does not fabricate a charge', async () => {
  const meter = new ResponsesMeter()
  meter.feed('data: {"type":"response.failed","response":{"error":{"code":"rate_limit_exceeded"}}}')
  meter.finish()
  expect(meter.usage).toBeNull()
  expect(meter.rateLimited).toBe(true)
})
