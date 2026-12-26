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
const { cdnHeaders, filterForOpenAI, filterForClaude } = require('../src/utils/headerFilter')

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
    expect(httpProxyAgent.maxFreeSockets).toBe(32)
    expect(httpProxyAgent.scheduling).toBe('lifo')

    expect(socksProxyAgent).toBeTruthy()
    expect(socksProxyAgent.keepAlive).toBe(true)
    expect(socksProxyAgent.maxSockets).toBe(256)
    expect(socksProxyAgent.maxFreeSockets).toBe(32)
    expect(socksProxyAgent.options.freeSocketTimeout).toBe(15000)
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
    expect(httpsAgent.maxFreeSockets).toBe(32)
    expect(httpsAgent.scheduling).toBe('lifo')
    expect(httpsAgent.options.freeSocketTimeout).toBe(15000)
    expect(httpAgent.options.freeSocketTimeout).toBe(15000)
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

  it('exports cdnHeaders list and strips auth + CDN headers for OpenAI', () => {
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

describe('bench-hotpath InMemoryRedisClient & native HTTP SSE harness', () => {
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

  it('simulates sub-millisecond networked Redis RTTs and streams SSE over native http.request with backpressure', async () => {
    const { EventEmitter } = require('events')
    const {
      InMemoryRedisClient,
      forwardNativeHttpSSE,
      buildMultiTurn256KBPayloads
    } = require('../scripts/bench-hotpath')

    // 1) 256 KB 40-message + 12-tool multi-turn payload builder
    const fixtures = buildMultiTurn256KBPayloads({ stickyCount: 2, newSessionCount: 1 })
    expect(fixtures.messageCount).toBe(40)
    expect(fixtures.toolCount).toBe(12)
    expect(fixtures.payloadBytes).toBeGreaterThan(220 * 1024)
    expect(fixtures.payloadBytes).toBeLessThan(300 * 1024)
    const parsedSample = JSON.parse(fixtures.stickyBufs[0].toString('utf8'))
    expect(parsedSample.messages).toHaveLength(40)
    expect(parsedSample.tools).toHaveLength(12)

    // 2) Simulated 0.4ms network RTT charges 1 RTT per standalone cmd and 1 RTT for an entire pipeline
    const netClient = new InMemoryRedisClient({ simulatedRttMs: 0.4 })
    const t0 = process.hrtime.bigint()
    await netClient.set('net:k1', 'hello')
    const pipe = netClient.pipeline()
    for (let i = 0; i < 10; i++) {
      pipe.hincrby('net:hash', `f${i}`, 1)
    }
    await pipe.exec()
    const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6
    expect(elapsedMs).toBeGreaterThanOrEqual(0.6)
    expect(netClient.stats.commands).toBe(11)
    expect(netClient.stats.roundTrips).toBe(2)

    // 3) Native HTTP SSE relay with pause/drain backpressure
    const upstream = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(Buffer.from('data: {"seq":1}\n\n'))
        res.write(Buffer.from('data: {"seq":2}\n\n'))
        res.end()
      })
    })
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const { port } = upstream.address()
    const agent = new http.Agent({ keepAlive: true, maxSockets: 4 })

    try {
      const mockRes = new EventEmitter()
      const received = []
      let writeCalls = 0
      mockRes.writableEnded = false
      mockRes.destroyed = false
      mockRes.writeHead = jest.fn()
      mockRes.write = jest.fn((chunk) => {
        writeCalls++
        received.push(chunk)
        if (writeCalls === 1) {
          // Simulate backpressure on first chunk, then emit drain asynchronously
          setImmediate(() => mockRes.emit('drain'))
          return false
        }
        return true
      })
      mockRes.end = jest.fn(() => {
        mockRes.writableEnded = true
      })

      await forwardNativeHttpSSE({
        port,
        headers: { 'content-type': 'application/json' },
        bodyBuf: Buffer.from('{"stream":true}'),
        agent,
        res: mockRes
      })

      expect(mockRes.writeHead).toHaveBeenCalledWith(
        200,
        expect.objectContaining({ 'Content-Type': 'text/event-stream' })
      )
      expect(Buffer.concat(received).toString('utf8')).toBe(
        'data: {"seq":1}\n\ndata: {"seq":2}\n\n'
      )
      expect(mockRes.end).toHaveBeenCalledTimes(1)
    } finally {
      agent.destroy()
      await new Promise((resolve) => upstream.close(resolve))
    }
  })
})

describe('dateHelper per-second memoization & historical timestamp accuracy', () => {
  const dateHelper = require('../src/utils/dateHelper')
  const originalTzOffset = config.system.timezoneOffset

  afterEach(() => {
    config.system.timezoneOffset = originalTzOffset
  })

  it('memoizes same-second plain, timezone, and ISO outputs and accepts undefined without new Date()', () => {
    config.system.timezoneOffset = 8
    // 2026-06-15T04:30:45.120Z -> 2026-06-15 12:30:45 (UTC+8)
    const baseMs = Date.UTC(2026, 5, 15, 4, 30, 45, 120)

    const plainA = dateHelper.formatDateWithTimezone(baseMs, false)
    const plainB = dateHelper.formatDateWithTimezone(baseMs + 777, false)
    const withTz = dateHelper.formatDateWithTimezone(new Date(baseMs + 879), true)
    const iso = dateHelper.getISOStringWithTimezone(baseMs + 500)

    expect(plainA).toBe('2026-06-15 12:30:45')
    expect(plainB).toBe('2026-06-15 12:30:45')
    expect(withTz).toBe('2026-06-15 12:30:45 (UTC+8)')
    expect(iso).toBe('2026-06-15T12:30:45+08:00')

    // Advancing to the next second updates the memoized slot immediately
    expect(dateHelper.formatDateWithTimezone(baseMs + 1000, false)).toBe('2026-06-15 12:30:46')

    // undefined input uses Date.now() directly
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseMs + 250)
    try {
      expect(dateHelper.formatDateWithTimezone(undefined, false)).toBe('2026-06-15 12:30:45')
      expect(dateHelper.formatDateWithTimezone()).toBe('2026-06-15 12:30:45 (UTC+8)')
      expect(dateHelper.getISOStringWithTimezone()).toBe('2026-06-15T12:30:45+08:00')
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('accurately formats historical/future timestamps in seconds, milliseconds, strings, and negative/fractional timezones', () => {
    config.system.timezoneOffset = 8
    // Unix seconds (< 10^10): 2020-01-01T00:00:00Z -> 2020-01-01 08:00:00 (UTC+8)
    expect(dateHelper.formatDateWithTimezone(1577836800, true)).toBe('2020-01-01 08:00:00 (UTC+8)')
    // Future timestamp in ms: 2035-12-31T20:05:09Z -> 2036-01-01 04:05:09
    const futureMs = Date.UTC(2035, 11, 31, 20, 5, 9)
    expect(dateHelper.formatDateWithTimezone(futureMs, false)).toBe('2036-01-01 04:05:09')
    // ISO string input
    expect(dateHelper.formatDateWithTimezone('2024-02-29T18:15:30Z', false)).toBe(
      '2024-03-01 02:15:30'
    )

    // Negative timezone offset (UTC-5) and fractional timezone offset (UTC+5.5)
    config.system.timezoneOffset = -5
    expect(dateHelper.formatDateWithTimezone(1577836800, true)).toBe('2019-12-31 19:00:00 (UTC-5)')
    expect(dateHelper.getISOStringWithTimezone(1577836800)).toBe('2019-12-31T19:00:00-05:00')

    config.system.timezoneOffset = 5.5
    expect(dateHelper.getISOStringWithTimezone(1577836800)).toBe('2020-01-01T05:30:00+05:30')

    // Invalid date input does not poison subsequent valid memoized calls
    expect(dateHelper.formatDateWithTimezone('not-a-valid-date', false)).toContain('NaN')
    config.system.timezoneOffset = 8
    expect(dateHelper.formatDateWithTimezone(1577836800, false)).toBe('2020-01-01 08:00:00')
  })
})

describe('logger safeStringify zero-regex fast path & sanitization safety', () => {
  const realLogger = jest.requireActual('../src/utils/logger')
  const { safeStringify, needsStringSanitization } = realLogger

  it('fast-paths clean printable/emoji UTF-16 strings without regex and flags control chars & lone surrogates', () => {
    expect(needsStringSanitization('')).toBe(false)
    expect(needsStringSanitization('🟢 POST /v1/messages - 200 (12ms) 你好🚀\t\n\r')).toBe(false)
    expect(needsStringSanitization('nul\u0000byte')).toBe(true)
    expect(needsStringSanitization('bell\u0007char')).toBe(true)
    expect(needsStringSanitization('del\u007fchar')).toBe(true)
    expect(needsStringSanitization('lone-high-\uD800-end')).toBe(true)
    expect(needsStringSanitization('lone-low-\uDC00-end')).toBe(true)

    const cleanEntry = {
      ts: '2026-12-26 22:00:00',
      lvl: 'info',
      msg: '🟢 POST /v1/messages - 200 (12ms)',
      status: 200,
      ok: true,
      nested: { model: 'claude-sonnet-5-6', tags: ['fast', '🚀'] }
    }
    expect(JSON.parse(safeStringify(cleanEntry))).toEqual(cleanEntry)
  })

  it('strips control chars & lone surrogates, guards circular refs & Sockets, enforces maxDepth and >50KB truncation', () => {
    const dirty = {
      'bad\u0000key\u001f': 'hello\u0000\u0007world\u007f!\uD800🚀\uDC00'
    }
    expect(JSON.parse(safeStringify(dirty))).toEqual({
      badkey: 'helloworld!🚀'
    })

    // Circular reference at depth 1 & depth 2
    const circ = { name: 'root' }
    circ.self = circ
    circ.child = { back: circ }
    expect(JSON.parse(safeStringify(circ))).toEqual({
      name: 'root',
      self: '[Circular Reference]',
      child: { back: '[Circular Reference]' }
    })

    // Network socket / IncomingMessage filtering
    class Socket {}
    class IncomingMessage {}
    const withSockets = { sock: new Socket(), req: new IncomingMessage() }
    expect(JSON.parse(safeStringify(withSockets))).toEqual({
      sock: '[Socket Object]',
      req: '[IncomingMessage Object]'
    })

    // maxDepth enforcement
    expect(JSON.parse(safeStringify({ a: { b: { c: 1 } } }, 1))).toEqual({
      a: { b: '[Max Depth Reached]' }
    })

    // >50KB truncation protection on fast-path clean object
    const huge = {
      small: 'keep-me',
      bigField: 'x'.repeat(60000)
    }
    const truncatedJson = safeStringify(huge)
    expect(truncatedJson.length).toBeLessThan(20000)
    const parsedHuge = JSON.parse(truncatedJson)
    expect(parsedHuge._truncated).toBe(true)
    expect(parsedHuge._totalChars).toBeGreaterThan(50000)
    expect(parsedHuge.small).toBe('keep-me')
    expect(parsedHuge.bigField.endsWith('...[truncated]')).toBe(true)
  })

  it('fast-gates logger.debug / logger.api / logger.database before touching metadata or Winston and updates on level / LOG_VERBOSE_API changes', () => {
    const winston = require('winston')
    const prevLevel = realLogger.level
    const prevVerboseEnv = process.env.LOG_VERBOSE_API
    delete process.env.LOG_VERBOSE_API

    const captured = []
    class CaptureTransport extends winston.Transport {
      log(info, callback) {
        captured.push(info)
        callback()
      }
    }
    const captureTransport = new CaptureTransport({ level: 'silly' })
    realLogger.add(captureTransport)

    try {
      realLogger.level = 'info'
      realLogger.resetStats()
      expect(realLogger.isDebugEnabled()).toBe(false)
      expect(realLogger.isApiTraceEnabled()).toBe(false)

      // Metadata getter trap proves fast-gated calls return BEFORE touching metadata properties
      const poisonMeta = Object.defineProperty({}, 'expensive', {
        enumerable: true,
        get() {
          throw new Error('Metadata must not be evaluated when trace/debug is gated off')
        }
      })

      realLogger.debug('dropped debug', poisonMeta)
      realLogger.api('dropped api', poisonMeta)
      realLogger.database('dropped db', poisonMeta)

      expect(captured).toHaveLength(0)
      expect(realLogger.getStats()).toMatchObject({
        debug: 1,
        api: 1,
        database: 1,
        errors: 0,
        warnings: 0,
        requests: 0
      })

      // Dynamic logger.level = 'debug' immediately opens all three gates
      realLogger.level = 'debug'
      expect(realLogger.isDebugEnabled()).toBe(true)
      expect(realLogger.isApiTraceEnabled()).toBe(true)

      realLogger.debug('live debug', { step: 1 })
      realLogger.api('live api', { step: 2 })
      realLogger.database('live db', { step: 3 })

      expect(captured).toHaveLength(3)
      expect(captured[0].message).toBe('live debug')
      expect(captured[1].message).toBe('🔗 live api')
      expect(captured[1].type).toBe('api')
      expect(captured[2].message).toBe('💾 live db')
      expect(captured[2].type).toBe('database')

      // LOG_VERBOSE_API=true at info level emits api & database traces while keeping debug gated off
      captured.length = 0
      realLogger.level = 'info'
      process.env.LOG_VERBOSE_API = 'true'
      realLogger.syncLevelFlags()
      expect(realLogger.isDebugEnabled()).toBe(false)
      expect(realLogger.isApiTraceEnabled()).toBe(true)

      realLogger.debug('still gated debug', poisonMeta)
      realLogger.api('verbose api enabled', { ok: true })
      realLogger.database('verbose db enabled', { ok: true })

      expect(captured).toHaveLength(2)
      expect(captured[0].message).toBe('🔗 verbose api enabled')
      expect(captured[1].message).toBe('💾 verbose db enabled')
      expect(realLogger.healthCheck().healthy).toBe(true)
    } finally {
      realLogger.remove(captureTransport)
      if (prevVerboseEnv === undefined) {
        delete process.env.LOG_VERBOSE_API
      } else {
        process.env.LOG_VERBOSE_API = prevVerboseEnv
      }
      realLogger.level = prevLevel
    }
  })

  it('fast-paths createConsoleFormat and createFileFormat without Object.entries and configures 64KB file buffers + LOG_CONSOLE=false', () => {
    const winston = require('winston')
    const DailyRotateFile = require('winston-daily-rotate-file')
    const MESSAGE_SYM = Symbol.for('message')

    // 1) Verify 64KB highWaterMark on DailyRotateFile transports
    expect(realLogger.FILE_STREAM_BUFFER_SIZE).toBe(64 * 1024)
    const rotateTransports = realLogger.transports.filter((t) => t instanceof DailyRotateFile)
    expect(rotateTransports.length).toBeGreaterThanOrEqual(2)
    for (const t of rotateTransports) {
      expect(t.options.options).toEqual({
        flags: 'a',
        highWaterMark: 64 * 1024
      })
    }

    // 2) Verify zero Object.entries calls on plain & typed console/file formatters
    const consoleFmt = realLogger.createConsoleFormat()
    const fileFmt = realLogger.createFileFormat()
    const entriesSpy = jest.spyOn(Object, 'entries')
    try {
      entriesSpy.mockClear()
      const plainConsole = consoleFmt.transform({
        level: 'info',
        message: '🚀 Ready',
        timestamp: '2026-12-26 22:30:45',
        type: 'startup'
      })
      const plainFile = fileFmt.transform({
        level: 'info',
        message: '🚀 Ready "quoted"',
        timestamp: '2026-12-26 22:30:45'
      })
      const typedFile = fileFmt.transform({
        level: 'info',
        message: '✅ Connected',
        timestamp: '2026-12-26 22:30:45',
        type: 'success'
      })

      expect(entriesSpy).not.toHaveBeenCalled()
      expect(plainConsole[MESSAGE_SYM]).toBe('22:30:45 🚀 Ready')
      expect(plainFile[MESSAGE_SYM]).toBe(
        '{"ts":"2026-12-26 22:30:45","lvl":"info","msg":"🚀 Ready \\"quoted\\""}'
      )
      expect(JSON.parse(typedFile[MESSAGE_SYM])).toEqual({
        ts: '2026-12-26 22:30:45',
        lvl: 'info',
        msg: '✅ Connected',
        type: 'success'
      })
    } finally {
      entriesSpy.mockRestore()
    }

    // Extra metadata & dirty control chars still render tree / sanitized NDJSON accurately
    const richConsole = consoleFmt.transform({
      level: 'info',
      message: 'Req done',
      timestamp: '2026-12-26 22:30:45',
      keyId: 'k1',
      detail: { ok: true }
    })
    expect(richConsole[MESSAGE_SYM]).toContain('├─ keyId: k1')
    expect(richConsole[MESSAGE_SYM]).toContain('└─ detail: {"ok":true}')

    const dirtyFile = fileFmt.transform({
      level: 'warn',
      message: 'dirty\u0000msg',
      timestamp: '2026-12-26 22:30:45',
      extra: 'v1'
    })
    expect(JSON.parse(dirtyFile[MESSAGE_SYM])).toEqual({
      ts: '2026-12-26 22:30:45',
      lvl: 'warn',
      msg: 'dirtymsg',
      extra: 'v1'
    })

    // 3) Verify LOG_CONSOLE=false disables Console transport while default enables it
    const prevLogConsole = process.env.LOG_CONSOLE
    try {
      process.env.LOG_CONSOLE = 'false'
      let quietLogger
      jest.isolateModules(() => {
        quietLogger = jest.requireActual('../src/utils/logger')
      })
      expect(quietLogger.consoleTransport).toBeNull()
      expect(quietLogger.transports.some((t) => t instanceof winston.transports.Console)).toBe(
        false
      )
      quietLogger.close()
    } finally {
      if (prevLogConsole === undefined) {
        delete process.env.LOG_CONSOLE
      } else {
        process.env.LOG_CONSOLE = prevLogConsole
      }
    }
  })
})

describe('performanceOptimizer LIFO keep-alive socket pools & config cache', () => {
  const performanceOptimizer = require('../src/utils/performanceOptimizer')

  afterAll(() => {
    performanceOptimizer.getHttpsAgentForStream().destroy()
    performanceOptimizer.getHttpsAgentForNonStream().destroy()
    performanceOptimizer.getHttpAgent().destroy()
  })

  it('configures right-sized LIFO keep-alive agents (maxFreeSockets=32, freeSocketTimeout=15000) and LRUCache.delete', () => {
    const streamAgent = performanceOptimizer.getHttpsAgentForStream()
    const nonStreamAgent = performanceOptimizer.getHttpsAgentForNonStream()
    const httpAgent = performanceOptimizer.getHttpAgent()

    expect(streamAgent.keepAlive).toBe(true)
    expect(streamAgent.keepAliveMsecs).toBe(30000)
    expect(streamAgent.maxSockets).toBe(1024)
    expect(streamAgent.maxFreeSockets).toBe(32)
    expect(streamAgent.scheduling).toBe('lifo')
    expect(streamAgent.options.freeSocketTimeout).toBe(15000)

    expect(nonStreamAgent.keepAlive).toBe(true)
    expect(nonStreamAgent.keepAliveMsecs).toBe(30000)
    expect(nonStreamAgent.maxSockets).toBe(512)
    expect(nonStreamAgent.maxFreeSockets).toBe(32)
    expect(nonStreamAgent.scheduling).toBe('lifo')
    expect(nonStreamAgent.options.freeSocketTimeout).toBe(15000)

    expect(httpAgent.keepAlive).toBe(true)
    expect(httpAgent.keepAliveMsecs).toBe(30000)
    expect(httpAgent.maxSockets).toBe(512)
    expect(httpAgent.maxFreeSockets).toBe(32)
    expect(httpAgent.scheduling).toBe('lifo')
    expect(httpAgent.options.freeSocketTimeout).toBe(15000)

    performanceOptimizer.setCachedConfig('k-opt', { enabled: true })
    expect(performanceOptimizer.getCachedConfig('k-opt')).toEqual({ enabled: true })
    expect(performanceOptimizer.deleteCachedConfig('k-opt')).toBe(true)
    expect(performanceOptimizer.getCachedConfig('k-opt')).toBeUndefined()
  })
})

describe('cacheMonitor lazy .unref()ed timers & non-destructive expired cleanup', () => {
  it('starts 0 timers on bare require, lazily starts .unref()ed timers on registerCache, and preserves live entries', () => {
    const unrefMock = jest.fn()
    const setIntervalSpy = jest.spyOn(global, 'setInterval').mockImplementation((fn, ms) => ({
      fn,
      ms,
      unref: unrefMock
    }))
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval').mockImplementation(() => {})

    try {
      let isolatedMonitor
      jest.isolateModules(() => {
        isolatedMonitor = require('../src/utils/cacheMonitor')
      })

      // 0 active timers on bare require
      expect(isolatedMonitor._timersStarted).toBe(false)
      expect(isolatedMonitor._timers).toHaveLength(0)
      expect(setIntervalSpy).not.toHaveBeenCalled()

      const decryptCache = new LRUCache(10)
      decryptCache.set('live-key', 'plaintext-token', 600000)
      decryptCache.set('expired-key', 'old-token', 1)
      decryptCache.cache.get('expired-key').expiry = Date.now() - 100

      // First registerCache lazily starts the 4 .unref()ed timers
      isolatedMonitor.registerCache('claude_decrypt', decryptCache)
      expect(isolatedMonitor._timersStarted).toBe(true)
      expect(isolatedMonitor._timers).toHaveLength(4)
      expect(setIntervalSpy).toHaveBeenCalledTimes(4)
      expect(unrefMock).toHaveBeenCalledTimes(4)

      // Second registerCache does NOT allocate duplicate intervals
      isolatedMonitor.registerCache('openai_decrypt', new LRUCache(10))
      expect(setIntervalSpy).toHaveBeenCalledTimes(4)

      // Simulate cache registered > 2 hours ago: performSecurityCleanup & 30-min callback must NOT wipe live entries
      isolatedMonitor.monitors.get('claude_decrypt').registeredAt = Date.now() - 2 * 3600 * 1000
      const clearSpy = jest.spyOn(decryptCache, 'clear')

      isolatedMonitor.performSecurityCleanup()
      // Invoke the 30-minute cleanup interval callback directly as well
      const thirtyMinTimer = isolatedMonitor._timers[1]
      thirtyMinTimer.fn()

      expect(clearSpy).not.toHaveBeenCalled()
      expect(decryptCache.get('expired-key')).toBeUndefined()
      expect(decryptCache.get('live-key')).toBe('plaintext-token')

      // stopMonitoring clears all interval handles cleanly
      isolatedMonitor.stopMonitoring()
      expect(clearIntervalSpy).toHaveBeenCalledTimes(4)
      expect(isolatedMonitor._timers).toHaveLength(0)
      expect(isolatedMonitor._timersStarted).toBe(false)
    } finally {
      setIntervalSpy.mockRestore()
      clearIntervalSpy.mockRestore()
    }
  })
})
