const { PassThrough } = require('stream')
const http = require('http')
const https = require('https')

jest.mock('../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  api: jest.fn(),
  success: jest.fn(),
  security: jest.fn()
}))

const config = require('../config/config')
const ProxyHelper = require('../src/utils/proxyHelper')
const LRUCache = require('../src/utils/lruCache')
const { parseSSELine, IncrementalSSEParser, SSELineSplitter } = require('../src/utils/sseParser')
const {
  isStreamWritable,
  safeWriteStream,
  safeEndStream,
  createIncrementalLineReader
} = require('../src/utils/streamHelper')
const {
  cdnHeaders,
  filterForOpenAI,
  filterForClaude,
  filterForGemini
} = require('../src/utils/headerFilter')

describe('ProxyHelper keep-alive connection pooling & bounded cache', () => {
  const originalProxyConfig = { ...(config.proxy || {}) }

  beforeEach(() => {
    ProxyHelper.destroyAgents()
    ProxyHelper._agentCacheMaxSize = 500
    config.proxy = { ...originalProxyConfig }
  })

  afterAll(() => {
    ProxyHelper.destroyAgents()
    config.proxy = originalProxyConfig
  })

  it('defaults keepAlive to true with pool settings when config.proxy.keepAlive is undefined', () => {
    config.proxy = { useIPv4: true }
    const httpProxyAgent = ProxyHelper.createProxyAgent({
      type: 'http',
      host: '127.0.0.1',
      port: 8080
    })
    const socksProxyAgent = ProxyHelper.createProxyAgent({
      type: 'socks5',
      host: '127.0.0.1',
      port: 1080
    })

    expect(httpProxyAgent).toBeTruthy()
    expect(httpProxyAgent.keepAlive).toBe(true)
    expect(httpProxyAgent.keepAliveMsecs).toBe(30000)
    expect(httpProxyAgent.maxSockets).toBe(256)
    expect(httpProxyAgent.maxFreeSockets).toBe(64)
    expect(httpProxyAgent.scheduling).toBe('lifo')

    expect(socksProxyAgent).toBeTruthy()
    expect(socksProxyAgent.keepAlive).toBe(true)
    expect(socksProxyAgent.maxSockets).toBe(256)
    expect(socksProxyAgent.maxFreeSockets).toBe(64)
  })

  it('disables keepAlive only when explicitly set to false', () => {
    config.proxy = { keepAlive: false, useIPv4: true }
    const agent = ProxyHelper.createProxyAgent({
      type: 'http',
      host: '127.0.0.1',
      port: 8081
    })

    expect(agent).toBeTruthy()
    expect(agent.keepAlive).toBe(false)

    // Per-call options.keepAlive override works in both directions
    const forcedKeepAlive = ProxyHelper.createProxyAgent(
      { type: 'http', host: '127.0.0.1', port: 8081 },
      { keepAlive: true }
    )
    expect(forcedKeepAlive).not.toBe(agent)
    expect(forcedKeepAlive.keepAlive).toBe(true)
  })

  it('reuses cached proxy agents for identical object/JSON configs and bounds cache size with LRU eviction', () => {
    config.proxy = { keepAlive: true, useIPv4: true }
    ProxyHelper._agentCacheMaxSize = 3

    const a1 = ProxyHelper.createProxyAgent({ type: 'http', host: '10.0.0.1', port: 8001 })
    const a1Dup = ProxyHelper.createProxyAgent(
      JSON.stringify({ type: 'http', host: '10.0.0.1', port: 8001 })
    )
    expect(a1Dup).toBe(a1)

    const a2 = ProxyHelper.createProxyAgent({ type: 'http', host: '10.0.0.2', port: 8002 })
    const a3 = ProxyHelper.createProxyAgent({ type: 'http', host: '10.0.0.3', port: 8003 })
    expect(ProxyHelper.getAgentCacheStats().cachedProxyAgents).toBe(3)

    // Touch a1 so a2 becomes the oldest entry
    expect(ProxyHelper.createProxyAgent({ type: 'http', host: '10.0.0.1', port: 8001 })).toBe(a1)

    const mockFreeDestroy = jest.fn()
    a2.freeSockets = { '10.0.0.2:8002': [{ destroy: mockFreeDestroy }] }

    const a4 = ProxyHelper.createProxyAgent({ type: 'http', host: '10.0.0.4', port: 8004 })
    expect(a4).toBeTruthy()
    expect(ProxyHelper.getAgentCacheStats().cachedProxyAgents).toBe(3)
    expect(mockFreeDestroy).toHaveBeenCalledTimes(1)

    // a1 and a3 are still cached; a2 was evicted
    expect(ProxyHelper.createProxyAgent({ type: 'http', host: '10.0.0.1', port: 8001 })).toBe(a1)
    expect(ProxyHelper.createProxyAgent({ type: 'http', host: '10.0.0.3', port: 8003 })).toBe(a3)
  })

  it('provides persistent keep-alive default HTTP/HTTPS agents and axios agent config', () => {
    config.proxy = { keepAlive: true }
    const httpAgent = ProxyHelper.getDefaultHttpAgent()
    const httpsAgent = ProxyHelper.getDefaultHttpsAgent()

    expect(httpAgent).toBeInstanceOf(http.Agent)
    expect(httpsAgent).toBeInstanceOf(https.Agent)
    expect(httpAgent.keepAlive).toBe(true)
    expect(httpsAgent.keepAlive).toBe(true)
    expect(httpsAgent.maxSockets).toBe(256)
    expect(httpsAgent.maxFreeSockets).toBe(64)
    expect(ProxyHelper.getDefaultHttpAgent()).toBe(httpAgent)
    expect(ProxyHelper.getDefaultHttpsAgent()).toBe(httpsAgent)

    const directCfg = ProxyHelper.getAxiosAgentConfig(null)
    expect(directCfg).toEqual({
      httpAgent,
      httpsAgent,
      proxy: false
    })

    const proxiedCfg = ProxyHelper.getAxiosAgentConfig({
      type: 'http',
      host: '127.0.0.1',
      port: 8888
    })
    expect(proxiedCfg.proxy).toBe(false)
    expect(proxiedCfg.httpAgent).toBe(proxiedCfg.httpsAgent)
    expect(proxiedCfg.httpsAgent).not.toBe(httpsAgent)
  })
})

describe('LRUCache O(1) zero-allocation get & LRU refresh on set', () => {
  it('mutates entry in place on get() without allocating a new wrapper object', () => {
    const cache = new LRUCache(3)
    cache.set('k1', { secret: 'v1' })
    cache.set('k2', { secret: 'v2' })

    const entryBefore = cache.cache.get('k1')
    const val = cache.get('k1')
    const entryAfter = cache.cache.get('k1')

    expect(val).toEqual({ secret: 'v1' })
    expect(entryAfter).toBe(entryBefore)
    // k1 moved to most-recently-used tail of Map
    expect(Array.from(cache.cache.keys())).toEqual(['k2', 'k1'])
  })

  it('refreshes LRU position when set() updates an existing key so it is not evicted prematurely', () => {
    const cache = new LRUCache(2)
    cache.set('a', 1)
    cache.set('b', 2)
    // Update 'a' — 'a' must become most-recently-used, leaving 'b' as eviction candidate
    cache.set('a', 10)
    cache.set('c', 3)

    expect(cache.get('a')).toBe(10)
    expect(cache.get('b')).toBeUndefined()
    expect(cache.get('c')).toBe(3)
    expect(cache.getStats().evictions).toBe(1)
  })

  it('supports has(), delete(), size, TTL expiration, cleanup(), clear(), and silent logging', () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const cache = new LRUCache(10)
      cache.set('live', 'ok', 60000)
      cache.set('short', 'gone', 1)

      expect(cache.size).toBe(2)
      expect(cache.has('live')).toBe(true)
      expect(cache.delete('nonexistent')).toBe(false)

      // Force expiration deterministically
      cache.cache.get('short').expiry = Date.now() - 10
      expect(cache.has('short')).toBe(false)

      cache.set('short2', 'gone2', 1)
      cache.cache.get('short2').expiry = Date.now() - 10
      expect(cache.cleanup()).toBe(1)
      expect(cache.size).toBe(1)

      cache.clear()
      expect(cache.size).toBe(0)
      expect(cache.getStats()).toMatchObject({
        size: 0,
        maxSize: 10,
        hits: 0,
        misses: 0,
        evictions: 0
      })
      // cleanup() and clear() must not spam console.log
      expect(logSpy).not.toHaveBeenCalled()
    } finally {
      logSpy.mockRestore()
    }
  })
})

describe('SSEParser & streamHelper correctness and UTF-8 chunk safety', () => {
  it('parseSSELine handles data, [DONE], empty control, other, and invalid JSON lines', () => {
    expect(parseSSELine('event: message_start')).toEqual({
      type: 'other',
      line: 'event: message_start',
      data: null
    })
    expect(parseSSELine('data: [DONE]')).toEqual({
      type: 'control',
      line: 'data: [DONE]',
      data: null,
      jsonStr: '[DONE]'
    })
    expect(parseSSELine('data:   ')).toEqual({
      type: 'control',
      line: 'data:   ',
      data: null,
      jsonStr: ''
    })
    expect(parseSSELine('data: {"ok":true}')).toEqual({
      type: 'data',
      line: 'data: {"ok":true}',
      data: { ok: true },
      jsonStr: '{"ok":true}'
    })
    const invalid = parseSSELine('data: {bad')
    expect(invalid.type).toBe('invalid')
    expect(invalid.error).toBeInstanceOf(Error)
  })

  it('IncrementalSSEParser parses arbitrarily fragmented LF/CRLF streams and split multi-byte UTF-8 Buffers', () => {
    const parser = new IncrementalSSEParser()
    const payload =
      'event: response.output_text.delta\n' +
      'data: {"text":"你好🚀世界"}\n\n' +
      '\n' +
      'event: response.completed\r\n' +
      'data: {"type":"response.completed","usage":{"input_tokens":12,"output_tokens":34}}\r\n\r\n' +
      'data: [DONE]\r\n\r\n'

    const buf = Buffer.from(payload, 'utf8')
    const collected = []
    // Feed 3 bytes at a time so multi-byte UTF-8 sequences (3-byte CJK & 4-byte emoji) and \r\n\r\n split mid-sequence
    for (let i = 0; i < buf.length; i += 3) {
      collected.push(...parser.feed(buf.subarray(i, i + 3)))
    }

    expect(parser.getRemaining()).toBe('')
    expect(collected).toEqual([
      { type: 'event', name: 'response.output_text.delta' },
      { type: 'data', data: { text: '你好🚀世界' } },
      { type: 'event', name: 'response.completed' },
      {
        type: 'data',
        data: {
          type: 'response.completed',
          usage: { input_tokens: 12, output_tokens: 34 }
        }
      },
      { type: 'done' }
    ])
  })

  it('SSELineSplitter and createIncrementalLineReader preserve split UTF-8 and trailing lines', () => {
    const raw = 'data: {"msg":"第一行🚀"}\n\ndata: {"msg":"第二行🎉"}\ndata: {"tail":true}'
    const rawBuf = Buffer.from(raw, 'utf8')

    const splitter = new SSELineSplitter()
    const linesA = []
    const linesB = []
    const reader = createIncrementalLineReader((line) => linesB.push(line))

    for (let i = 0; i < rawBuf.length; i += 2) {
      const slice = rawBuf.subarray(i, i + 2)
      linesA.push(...splitter.push(slice))
      reader.push(slice)
    }
    const tailA = splitter.flush()
    if (tailA) {
      linesA.push(tailA)
    }
    reader.flush()

    const expected = raw.split('\n')
    expect(linesA).toEqual(expected)
    expect(linesB).toEqual(expected)
  })

  it('isStreamWritable, safeWriteStream, and safeEndStream guard closed/ended streams', () => {
    expect(isStreamWritable(null)).toBe(false)
    expect(isStreamWritable({ destroyed: true })).toBe(false)
    expect(isStreamWritable({ writableEnded: true })).toBe(false)
    expect(isStreamWritable({ writableFinished: true })).toBe(false)
    expect(isStreamWritable({ writable: false })).toBe(false)
    expect(isStreamWritable({ socket: { destroyed: true } })).toBe(false)

    const live = { write: jest.fn(), end: jest.fn() }
    expect(isStreamWritable(live)).toBe(true)
    expect(safeWriteStream(live, 'chunk')).toBe(true)
    expect(safeEndStream(live)).toBe(true)
    expect(live.write).toHaveBeenCalledWith('chunk')
    expect(live.end).toHaveBeenCalledTimes(1)

    const dead = { destroyed: true, write: jest.fn(), end: jest.fn() }
    expect(safeWriteStream(dead, 'chunk')).toBe(false)
    expect(safeEndStream(dead)).toBe(false)
    expect(dead.write).not.toHaveBeenCalled()
    expect(dead.end).not.toHaveBeenCalled()
  })
})

describe('headerFilter O(1) Set-backed filtering', () => {
  const sampleHeaders = {
    Host: 'relay.example.com',
    Authorization: 'Bearer cr_secret',
    'X-Api-Key': 'cr_secret',
    'X-Cr-Api-Key': 'cr_secret',
    'CF-Ray': '12345-SJC',
    'X-Forwarded-For': '1.2.3.4',
    'Accept-Encoding': 'gzip, zstd',
    'User-Agent': 'claude-cli/2.1.0',
    'Content-Type': 'application/json',
    'Anthropic-Beta': 'claude-code-20250219',
    'X-Stainless-OS': 'Windows',
    'X-Custom-Trace': 'trace-99'
  }

  it('exports cdnHeaders list and strips auth + CDN headers for OpenAI and Gemini', () => {
    expect(cdnHeaders).toContain('cf-ray')

    const openaiFiltered = filterForOpenAI(sampleHeaders)
    expect(openaiFiltered.Host).toBeUndefined()
    expect(openaiFiltered.Authorization).toBeUndefined()
    expect(openaiFiltered['X-Api-Key']).toBeUndefined()
    expect(openaiFiltered['X-Cr-Api-Key']).toBeUndefined()
    expect(openaiFiltered['CF-Ray']).toBeUndefined()
    expect(openaiFiltered['X-Forwarded-For']).toBeUndefined()
    expect(openaiFiltered['User-Agent']).toBe('claude-cli/2.1.0')
    expect(openaiFiltered['X-Custom-Trace']).toBe('trace-99')

    const geminiFiltered = filterForGemini(sampleHeaders)
    expect(geminiFiltered['CF-Ray']).toBeUndefined()
    expect(geminiFiltered.Authorization).toBeUndefined()
    expect(geminiFiltered['X-Custom-Trace']).toBe('trace-99')
  })

  it('enforces strict whitelist for Claude and blocks accept-encoding / custom / CDN headers', () => {
    const claudeFiltered = filterForClaude(sampleHeaders)
    expect(claudeFiltered).toEqual({
      'User-Agent': 'claude-cli/2.1.0',
      'Content-Type': 'application/json',
      'Anthropic-Beta': 'claude-code-20250219',
      'X-Stainless-OS': 'Windows'
    })
    expect(filterForClaude(null)).toEqual({})
    expect(filterForOpenAI(undefined)).toEqual({})
  })
})

describe('Secondary relay services pooled keep-alive agents & O(N) SSE usage parsing', () => {
  afterEach(() => {
    ProxyHelper.destroyAgents()
    jest.restoreAllMocks()
  })

  it('geminiRelayService attaches pooled keep-alive agents on direct requests and parses fragmented SSE streams', async () => {
    let geminiRelayService
    let mockAxios
    const mockRecordUsage = jest.fn(async () => {})

    jest.isolateModules(() => {
      jest.doMock('axios', () => jest.fn())
      jest.doMock('../src/services/apiKeyService', () => ({
        recordUsage: (...args) => mockRecordUsage(...args)
      }))
      mockAxios = require('axios')
      geminiRelayService = require('../src/services/relay/geminiRelayService')
    })

    const sseStream = new PassThrough()
    mockAxios.mockResolvedValueOnce({ status: 200, data: sseStream })

    const generator = await geminiRelayService.sendGeminiRequest({
      messages: [{ role: 'user', content: 'hi' }],
      model: 'gemini-2.5-flash',
      stream: true,
      accessToken: 'tok',
      proxy: null,
      apiKeyId: 'key-1',
      accountId: 'acc-1'
    })

    expect(mockAxios).toHaveBeenCalledTimes(1)
    const sentCfg = mockAxios.mock.calls[0][0]
    expect(sentCfg.httpsAgent).toBeInstanceOf(https.Agent)
    expect(sentCfg.httpsAgent.keepAlive).toBe(true)
    expect(sentCfg.proxy).toBe(false)

    // Push fragmented multi-byte UTF-8 chunks
    const body =
      'data: {"candidates":[{"content":{"parts":[{"text":"你好🚀"}]}}]}\n\n' +
      'data: {"candidates":[{"content":{"parts":[{"text":"完成"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":7,"totalTokenCount":18}}\n\n'
    const buf = Buffer.from(body, 'utf8')
    for (let i = 0; i < buf.length; i += 5) {
      sseStream.write(buf.subarray(i, i + 5))
    }
    sseStream.end()

    const yielded = []
    for await (const item of generator) {
      yielded.push(item)
    }

    expect(yielded.join('')).toContain('你好🚀')
    expect(yielded[yielded.length - 1]).toBe('data: [DONE]\n\n')
    expect(mockRecordUsage).toHaveBeenCalledWith(
      'key-1',
      11,
      7,
      0,
      0,
      'models/gemini-2.5-flash',
      'acc-1',
      'gemini',
      null,
      null
    )
  })

  it('grokRelayService attaches pooled keep-alive agents on direct requests and parses fragmented SSE usage once', async () => {
    let grokRelayService
    let mockAxios
    const mockRecordUsage = jest.fn(async () => {})

    jest.isolateModules(() => {
      jest.doMock('axios', () => jest.fn())
      jest.doMock('../src/services/scheduler/grokScheduler', () => ({
        selectAccount: jest.fn(async () => ({ id: 'grok-1' })),
        deleteSessionMapping: jest.fn(async () => {})
      }))
      jest.doMock('../src/services/account/grokAccountService', () => ({
        getAccount: jest.fn(async () => ({
          id: 'grok-1',
          authType: 'api_key',
          apiKey: 'xai-test',
          proxy: null
        })),
        touchLastUsedAt: jest.fn(async () => {}),
        recordQuotaObservation: jest.fn(async () => {})
      }))
      jest.doMock('../src/services/apiKeyService', () => ({
        recordUsage: (...args) => mockRecordUsage(...args)
      }))
      jest.doMock('../src/utils/upstreamErrorHelper', () => ({}))
      mockAxios = require('axios')
      grokRelayService = require('../src/services/relay/grokRelayService')
    })

    const upstreamStream = new PassThrough()
    mockAxios.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      data: upstreamStream
    })

    const req = Object.assign(new PassThrough(), {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'user-agent': 'test-client' },
      body: { model: 'grok-4', stream: true, messages: [{ role: 'user', content: 'hi' }] }
    })

    const written = []
    let endedResolve
    const endedPromise = new Promise((resolve) => {
      endedResolve = resolve
    })
    const res = Object.assign(new PassThrough(), {
      headers: {},
      setHeader(k, v) {
        this.headers[k] = v
      },
      write: jest.fn((chunk) => {
        written.push(chunk)
        return true
      }),
      end: jest.fn(() => {
        endedResolve()
      })
    })

    await grokRelayService.handleRequest(req, res, { id: 'grok-1' }, { id: 'k-grok' })

    expect(mockAxios).toHaveBeenCalledTimes(1)
    const reqOpts = mockAxios.mock.calls[0][0]
    expect(reqOpts.httpsAgent).toBeInstanceOf(https.Agent)
    expect(reqOpts.httpsAgent.keepAlive).toBe(true)
    expect(reqOpts.proxy).toBe(false)

    const ssePayload =
      'data: {"id":"1","choices":[{"delta":{"content":"hello"}}]}\n\n' +
      'data: {"id":"1","model":"grok-4-0709","usage":{"prompt_tokens":25,"completion_tokens":15}}\n\n' +
      'data: [DONE]\n\n'
    const buf = Buffer.from(ssePayload, 'utf8')
    for (let i = 0; i < buf.length; i += 7) {
      upstreamStream.write(buf.subarray(i, i + 7))
    }
    upstreamStream.end()

    await endedPromise
    await new Promise((r) => setImmediate(r))

    expect(Buffer.concat(written).toString('utf8')).toBe(ssePayload)
    expect(mockRecordUsage).toHaveBeenCalledTimes(1)
    expect(mockRecordUsage.mock.calls[0].slice(0, 3)).toEqual(['k-grok', 25, 15])
  })

  it('droidRelayService attaches pooled keep-alive HTTPS agent on direct stream requests and parses Anthropic & OpenAI usage lines', async () => {
    let droidRelayService
    let httpsRequestSpy

    jest.isolateModules(() => {
      jest.doMock('../src/services/account/droidAccountService', () => ({}))
      jest.doMock('../src/services/scheduler/droidScheduler', () => ({}))
      jest.doMock('../src/services/apiKeyService', () => ({}))
      jest.doMock('../src/models/redis', () => ({}))
      jest.doMock('../src/utils/upstreamErrorHelper', () => ({}))
      const httpsMod = require('https')
      httpsRequestSpy = jest.spyOn(httpsMod, 'request').mockImplementation((options, cb) => {
        const fakeReq = Object.assign(new PassThrough(), {
          end: jest.fn(() => {
            const fakeRes = Object.assign(new PassThrough(), {
              statusCode: 200,
              headers: { 'content-type': 'text/event-stream' }
            })
            cb(fakeRes)
            const streamBody =
              'event: message_start\n' +
              'data: {"type":"message_start","message":{"usage":{"input_tokens":77}}}\n\n' +
              'event: message_stop\n' +
              'data: {"type":"message_stop"}\n\n'
            fakeRes.write(Buffer.from(streamBody.slice(0, 31), 'utf8'))
            fakeRes.write(Buffer.from(streamBody.slice(31), 'utf8'))
            fakeRes.end()
          })
        })
        return fakeReq
      })
      droidRelayService = require('../src/services/relay/droidRelayService')
    })

    const clientRes = Object.assign(new PassThrough(), {
      statusCode: 200,
      headers: {},
      setHeader(k, v) {
        this.headers[k] = v
      }
    })
    const result = await droidRelayService._handleStreamRequest(
      'https://api.factory.ai/api/llm/a/v1/messages',
      { Authorization: 'Bearer test' },
      { model: 'claude-sonnet-4-5', stream: true },
      null, // no proxy -> must attach default keep-alive https.Agent
      { headers: {} },
      clientRes,
      { id: 'droid-acc-1', name: 'DroidAcc' },
      { id: 'k-droid' },
      { model: 'claude-sonnet-4-5' },
      'anthropic',
      true // skipUsageRecord
    )
    expect(result).toEqual({ statusCode: 200, streaming: true })
    expect(httpsRequestSpy).toHaveBeenCalledTimes(1)
    const httpsOpts = httpsRequestSpy.mock.calls[0][0]
    expect(httpsOpts.agent).toBeInstanceOf(https.Agent)
    expect(httpsOpts.agent.keepAlive).toBe(true)

    const anthropicUsage = {}
    droidRelayService._parseAnthropicUsageLines(
      [
        'event: message_start',
        'data: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_read_input_tokens":80,"cache_creation_input_tokens":40}}}',
        'data: {"type":"content_block_delta","delta":{"text":"ignored fast path"}}',
        'data: {"type":"message_delta","usage":{"output_tokens":55}}'
      ],
      anthropicUsage
    )
    expect(anthropicUsage).toMatchObject({
      input_tokens: 120,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 40,
      output_tokens: 55
    })

    const openaiUsage = {}
    droidRelayService._parseOpenAIUsageLines(
      [
        'data: {"choices":[{"delta":{"content":"fast skip"}}]}',
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":200,"output_tokens":90,"total_tokens":290,"input_tokens_details":{"cached_tokens":150}}}}',
        'data: [DONE]'
      ],
      openaiUsage
    )
    expect(openaiUsage).toMatchObject({
      input_tokens: 200,
      output_tokens: 90,
      total_tokens: 290,
      cache_read_input_tokens: 150
    })
  })
})

describe('bench-hotpath InMemoryRedisClient harness', () => {
  it('accurately counts standalone commands, pipelined commands, round-trips, and TTL semantics', async () => {
    const { InMemoryRedisClient } = require('../scripts/bench-hotpath')
    const client = new InMemoryRedisClient()

    expect(await client.ttl('missing-key')).toBe(-2)
    await client.set('live-key', 'v1')
    expect(await client.ttl('live-key')).toBe(-1)
    await client.set('exp-key', 'v2', 'EX', 60)
    expect(await client.ttl('exp-key')).toBeGreaterThan(0)

    client.resetCounts()
    await client.get('live-key')
    const pipe = client.pipeline()
    pipe.hincrby('usage:k1', 'tokens', 100)
    pipe.hincrby('usage:k1', 'requests', 1)
    pipe.expire('usage:k1', 3600)
    const pipeRes = await pipe.exec()

    expect(pipeRes).toEqual([
      [null, 100],
      [null, 1],
      [null, 1]
    ])
    expect(client.stats.commands).toBe(4)
    expect(client.stats.roundTrips).toBe(2)
    expect(client.stats.pipelineExecs).toBe(1)
  })
})
