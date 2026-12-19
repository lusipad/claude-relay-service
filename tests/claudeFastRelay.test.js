const { EventEmitter } = require('node:events')
const { Readable, PassThrough } = require('node:stream')

jest.mock('../config/config', () => ({ claude: {} }))
jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}))
jest.mock('../src/utils/performanceOptimizer', () => ({}))
jest.mock('../src/models/redis', () => ({}))
jest.mock('../src/services/userMessageQueueService', () => ({ isUserMessageRequest: () => false }))
jest.mock('../src/services/scheduler/unifiedClaudeScheduler', () => ({
  selectAccountForApiKey: jest.fn()
}))
jest.mock('../src/services/account/claudeAccountService', () => ({
  getAccount: jest.fn(async () => ({ id: 'o', name: 'official' })),
  getValidAccessToken: jest.fn(async () => 'mock')
}))
jest.mock('../src/services/account/claudeConsoleAccountService', () => ({
  getMappedModel: (mapping, name) => mapping[name] || name,
  isAccountRateLimited: jest.fn(async () => false),
  isAccountOverloaded: jest.fn(async () => false)
}))
jest.mock('axios', () => jest.fn())

const { createClaudeSseReader } = require('../src/services/relay/claudeSse')
const relay = require('../src/services/relay/claudeRelayService')
const consoleRelay = require('../src/services/relay/claudeConsoleRelayService')
const scheduler = require('../src/services/scheduler/unifiedClaudeScheduler')
const sessionHelper = require('../src/utils/sessionHelper')
const axios = require('axios')

const selection = { accountId: 'o', accountType: 'claude-official', sessionHash: null }
const model = 'claude-sonnet-4-5'
const data = [
  'event: message_start\r\n',
  'data: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":9}}}\r\n\r\n',
  'data: {"type":"content_block_delta","delta":{"text":"机床✅"}}\n\n',
  'data: {"type":"message_delta","usage":{"output_tokens":42}}'
].join('')
const chunks = Array.from(Buffer.from(data), (byte) => Buffer.from([byte]))
const account = { apiUrl: 'http://mock.invalid', apiKey: 'mock' }
function output() {
  const dest = new PassThrough()
  dest.headersSent = true
  dest.setEncoding('utf8')
  return dest
}

afterEach(() => {
  jest.restoreAllMocks()
  jest.clearAllMocks()
})

test('raw Claude output preserves split UTF-8, CRLF and final event, only metering lines are parsed', () => {
  const dest = output()
  const read = createClaudeSseReader(new PassThrough(), dest)
  const events = chunks.flatMap((chunk) => read(chunk)).concat(read())
  expect(dest.read()).toEqual(data)
  expect(events.map((line) => JSON.parse(line.slice(5)).type)).toEqual([
    'message_start',
    'message_delta'
  ])
})

test('transformer gets complete lines, metering sees original errors and escaped usage keys', () => {
  const dest = output()
  const transform = jest.fn((str) => str.toUpperCase())
  const read = createClaudeSseReader(new PassThrough(), dest, transform)
  expect(read('data: {"type":"err')).toEqual([])
  expect(transform).not.toHaveBeenCalled()
  expect(read('or","error":{}}\n\ndata: {"\\u0075sage":{}}\n')).toHaveLength(2)
  expect(dest.read()).toContain('"ERROR"')
  expect(read()).toEqual([])
})

test('backpressure pauses once, resumes on drain, and drops drain listener on disconnect', () => {
  const dest = new EventEmitter()
  dest.write = jest.fn(() => false)
  const source = { pause: jest.fn(), resume: jest.fn(), destroy: jest.fn() }
  const read = createClaudeSseReader(source, dest)
  read('data: {}\n')
  expect(source.pause).toHaveBeenCalledTimes(1)
  dest.emit('drain')
  expect(source.resume).toHaveBeenCalledTimes(1)
  expect(dest.listenerCount('close')).toBe(0)
  read('data: {}\n')
  dest.emit('close')
  expect(source.destroy).toHaveBeenCalledTimes(1)
  expect(dest.listenerCount('drain')).toBe(0)
})

test('end-to-end console stream reports one usage summary with an unterminated final line', async () => {
  const dest = output()
  const usage = jest.fn()
  axios.mockResolvedValueOnce({ status: 200, data: Readable.from(chunks) })
  await consoleRelay._makeClaudeConsoleStreamRequest({ model }, account, null, {}, dest, 'c', usage)
  expect(usage).toHaveBeenCalledTimes(1)
  expect(usage).toHaveBeenCalledWith(
    expect.objectContaining({ accountId: 'c', input_tokens: 9, output_tokens: 42 })
  )
  expect(dest.read()).toBe(data)
})

test('console disconnect cancels an in-flight upstream request before headers arrive', async () => {
  axios.mockImplementationOnce(() => new Promise(() => {}))
  const dest = output()
  const result = consoleRelay._makeClaudeConsoleStreamRequest(
    { model },
    account,
    null,
    {},
    dest,
    'c',
    jest.fn()
  )
  dest.destroy()
  await expect(result).rejects.toThrow('Client disconnected')
  expect(axios.mock.calls[0][0].signal.aborted).toBe(true)
})

test('stream reuses route selection and frees retry data when preparation fails', async () => {
  const hash = jest.spyOn(sessionHelper, 'generateSessionHash')
  jest.spyOn(relay, '_isActualClaudeCodeRequest').mockReturnValue(true)
  jest.spyOn(relay, '_processRequestBody').mockImplementation((body) => body)
  const send = jest
    .spyOn(relay, '_makeClaudeStreamRequestWithUsageCapture')
    .mockRejectedValueOnce(new Error('test'))
  await expect(
    relay.relayStreamRequestWithUsageCapture({ model }, {}, output(), {}, jest.fn(), null, {
      preselectedAccount: selection
    })
  ).rejects.toThrow('test')
  expect(send.mock.calls[0].slice(6, 9)).toEqual(['o', 'claude-official', null])
  expect(hash).not.toHaveBeenCalled()
  expect(scheduler.selectAccountForApiKey).not.toHaveBeenCalled()
  expect(relay.bodyStore.size).toBe(0)
})

test('body fields never choose an account and Console mappings cannot cross providers or restrictions', async () => {
  scheduler.selectAccountForApiKey.mockResolvedValueOnce({
    accountId: 'chosen',
    accountType: 'claude-official'
  })
  const key = { enableModelRestriction: true, restrictedModels: ['claude-opus-4-8'] }
  await expect(
    relay._resolveAccount({ model, preselectedAccount: selection }, key)
  ).resolves.toMatchObject({ accountId: 'chosen' })
  for (const target of ['claude-opus-4-8', 'gpt-5', 'gemini-pro']) {
    expect(() =>
      consoleRelay._resolveModel(model, { supportedModels: { [model]: target } }, key)
    ).toThrow('Claude model not allowed')
  }
  expect(
    consoleRelay._resolveModel(model, { supportedModels: { [model]: 'claude-haiku-4-5' } }, key)
  ).toBe('claude-haiku-4-5')
})

test('cache limit preserves system and newest message markers without dropping text', () => {
  const block = (text) => ({ text, cache_control: { type: 'ephemeral' } })
  const messages = Array.from({ length: 1024 }, (_, i) => ({ content: [block(i)] }))
  const system = [block('A'), block('B')]
  relay._enforceCacheControlLimit({ messages, system })
  expect(system.every((item) => item.cache_control)).toBe(true)
  expect(
    messages
      .flatMap((m) => m.content)
      .filter((item) => item.cache_control)
      .map((item) => item.text)
  ).toEqual([1022, 1023])
  expect(messages[0].content[0]).toEqual({ text: 0 })
})
