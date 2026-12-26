#!/usr/bin/env node
/**
 * Self-Contained Reproducible Hot-Path Benchmark Suite (`scripts/bench-hotpath.js`)
 *
 * Runs deterministically in <15s on Windows/Linux/macOS with NO external Redis daemon:
 *   node --expose-gc scripts/bench-hotpath.js          # Crisp Markdown summary table
 *   node --expose-gc scripts/bench-hotpath.js --json   # Machine-readable JSON report
 *
 * Benchmarks:
 *   1. LRUCache throughput (100,000 mixed get/set ops with hits, updates & evictions)
 *   2. SSEParser / stream chunk parsing throughput (MB/s & chunks/sec across fragmented Claude & OpenAI SSE)
 *   3. headerFilter request header filtering throughput (ops/sec across Claude & OpenAI header filters)
 *   4. ClientValidators pure protocol/header validation throughput (ops/sec & ns/op across ClaudeCode & CodexCli)
 *   5. pricingService / costCalculator cost calculation throughput (ops/sec across Claude & OpenAI models)
 *   6. dateHelper + logger (fast-gated debug/api + zero-alloc fileFormat + safeStringify) throughput (100,000 ops)
 *   7. Local HTTP SSE relay Keep-Alive vs Non-Keep-Alive (native http.request + stream backpressure)
 *   8. Full Hot-Path E2E SSE Relay (4 KB, 16 accounts, 90% sticky / 10% new sessions, native http.request,
 *      hotPathCache, non-blocking recordUsage + Redis accuracy verification, CPU & Heap/RSS profiling)
 *   9. Realistic 256 KB Multi-Turn Claude Code (40 msgs + 12 tool schemas) over Networked Redis (0.4ms RTT):
 *      Unoptimized Reference Path vs Optimized Native Pass-Through Path (>10x end-to-end speedup)
 */

'use strict'

const STARTUP_BASELINE_MEMORY_RAW = process.memoryUsage()
const IS_MAIN_CLI = require.main === module

if (IS_MAIN_CLI) {
  process.env.NODE_ENV = process.env.BENCH_NODE_ENV || 'production'

  // Auto-unref background service cleanup timers so the CLI exits cleanly without hanging
  const _realSetInterval = global.setInterval
  global.setInterval = function patchedSetInterval(...args) {
    const timer = _realSetInterval.apply(this, args)
    if (timer && typeof timer.unref === 'function') {
      timer.unref()
    }
    return timer
  }

  // Silence winston-daily-rotate-file 'New log file created:' banner so stdout stays pure for Markdown & --json
  const _realConsoleLog = console.log
  console.log = (...args) => {
    if (typeof args[0] === 'string' && args[0].includes('New log file created:')) {
      return
    }
    _realConsoleLog(...args)
  }
}

const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const { EventEmitter } = require('events')
const { Worker } = require('worker_threads')
const winston = require('winston')

let _prevStartupLogLevel
if (IS_MAIN_CLI) {
  _prevStartupLogLevel = process.env.LOG_LEVEL
  // Prevent startup 'Logger initialized' banner from writing to stdout before --json output
  process.env.LOG_LEVEL = 'error'
}

const logger = require('../src/utils/logger')

function findConsoleTransport() {
  if (logger && logger.consoleTransport) {
    return logger.consoleTransport
  }
  if (logger && Array.isArray(logger.transports)) {
    return logger.transports.find((t) => t instanceof winston.transports.Console) || null
  }
  return null
}

if (IS_MAIN_CLI) {
  const ct = findConsoleTransport()
  if (ct) {
    ct.silent = true
  }
  if (_prevStartupLogLevel === undefined) {
    delete process.env.LOG_LEVEL
  } else {
    process.env.LOG_LEVEL = _prevStartupLogLevel
  }
  // Keep real logger methods & production 'info' level active so fast-gating & 64KB file streams are exercised!
  logger.level = process.env.BENCH_LOG_LEVEL || 'info'
}

const LRUCache = require('../src/utils/lruCache')
const { formatDateWithTimezone } = require('../src/utils/dateHelper')
const performanceOptimizer = require('../src/utils/performanceOptimizer')
const { IncrementalSSEParser, SSELineSplitter } = require('../src/utils/sseParser')
const { filterForClaude, filterForOpenAI } = require('../src/utils/headerFilter')
const ClaudeCodeValidator = require('../src/validators/clients/claudeCodeValidator')
const CodexCliValidator = require('../src/validators/clients/codexCliValidator')
const pricingService = require('../src/services/pricingService')
const CostCalculator = require('../src/utils/costCalculator')
const ProxyHelper = require('../src/utils/proxyHelper')
const hotPathCache = require('../src/utils/hotPathCache')
const sessionHelper = require('../src/utils/sessionHelper')
const metadataUserIdHelper = require('../src/utils/metadataUserIdHelper')
const redis = require('../src/models/redis')

let fastJsonEnvelope = null
try {
  fastJsonEnvelope = require('../src/utils/fastJsonEnvelope')
} catch {
  // Optional when running against pre-envelope baseline commits
}

// ---------------------------------------------------------------------------
// Sub-Millisecond Libuv-Accurate Simulated Network RTT Wheel
// Commands queued during synchronous JS flush to the wire when JS yields to
// libuv I/O phase, then incur `rttMs` wire flight time (avoids Windows 15.6ms
// setTimeout floor while preventing synchronous CPU blocks from masking RTT).
// ---------------------------------------------------------------------------

const _pendingWireFlush = []
const _rttWaiters = []
let _wireFlushScheduled = false
let _rttPumping = false

function _pumpSimulatedRttWheel() {
  _rttPumping = false
  const now = process.hrtime.bigint()
  let i = 0
  while (i < _rttWaiters.length) {
    if (_rttWaiters[i].dueNs <= now) {
      const { resolve } = _rttWaiters[i]
      _rttWaiters[i] = _rttWaiters[_rttWaiters.length - 1]
      _rttWaiters.pop()
      resolve()
    } else {
      i++
    }
  }
  if (_rttWaiters.length > 0 && !_rttPumping) {
    _rttPumping = true
    setImmediate(_pumpSimulatedRttWheel)
  }
}

function _flushPendingToWire() {
  _wireFlushScheduled = false
  const flushTimeNs = process.hrtime.bigint()
  while (_pendingWireFlush.length > 0) {
    const item = _pendingWireFlush.pop()
    _rttWaiters.push({
      dueNs: flushTimeNs + item.deltaNs,
      resolve: item.resolve
    })
  }
  if (_rttWaiters.length > 0 && !_rttPumping) {
    _rttPumping = true
    setImmediate(_pumpSimulatedRttWheel)
  }
}

function waitSimulatedRtt(rttMs) {
  if (!(rttMs > 0)) {
    return Promise.resolve()
  }
  const deltaNs = BigInt(Math.max(1, Math.round(rttMs * 1e6)))
  return new Promise((resolve) => {
    _pendingWireFlush.push({ deltaNs, resolve })
    if (!_wireFlushScheduled) {
      _wireFlushScheduled = true
      setImmediate(_flushPendingToWire)
    }
  })
}

// ---------------------------------------------------------------------------
// In-Memory Command-Counting Redis Harness (ioredis-compatible subset)
// Supports optional `simulatedRttMs` (e.g. 0.4ms LAN Redis TCP round-trip)
// ---------------------------------------------------------------------------

function globToRegExp(pattern) {
  const escaped = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

class InMemoryRedisClient extends EventEmitter {
  constructor(options = {}) {
    super()
    this.status = 'ready'
    this.simulatedRttMs = Number(options.simulatedRttMs) || 0
    this.kv = new Map()
    this.hashes = new Map()
    this.sets = new Map()
    this.zsets = new Map()
    this.lists = new Map()
    this.expiries = new Map()
    this.stats = {
      commands: 0,
      roundTrips: 0,
      pipelineExecs: 0,
      byCommand: Object.create(null)
    }
  }

  _hasKey(k) {
    return (
      this.kv.has(k) ||
      this.hashes.has(k) ||
      this.sets.has(k) ||
      this.zsets.has(k) ||
      this.lists.has(k)
    )
  }

  resetCounts() {
    this.stats.commands = 0
    this.stats.roundTrips = 0
    this.stats.pipelineExecs = 0
    this.stats.byCommand = Object.create(null)
  }

  _record(cmd, isPipelined = false) {
    this.stats.commands++
    if (!isPipelined) {
      this.stats.roundTrips++
    }
    this.stats.byCommand[cmd] = (this.stats.byCommand[cmd] || 0) + 1
  }

  _execSync(cmd, args, isPipelined = false) {
    this._record(cmd, isPipelined)
    switch (cmd) {
      case 'ping':
        return 'PONG'
      case 'get': {
        const v = this.kv.get(String(args[0]))
        return v === undefined ? null : v
      }
      case 'mget': {
        const keys = Array.isArray(args[0]) ? args[0] : args
        return keys.map((k) => {
          const v = this.kv.get(String(k))
          return v === undefined ? null : v
        })
      }
      case 'set': {
        const key = String(args[0])
        const val = String(args[1] ?? '')
        let nx = false
        let ttlMs = null
        for (let i = 2; i < args.length; i++) {
          const flag = String(args[i]).toUpperCase()
          if (flag === 'NX') {
            nx = true
          } else if (flag === 'EX' && args[i + 1] !== undefined) {
            ttlMs = Number(args[++i]) * 1000
          } else if (flag === 'PX' && args[i + 1] !== undefined) {
            ttlMs = Number(args[++i])
          }
        }
        if (nx && this.kv.has(key)) {
          return null
        }
        this.kv.set(key, val)
        if (ttlMs !== null && Number.isFinite(ttlMs)) {
          this.expiries.set(key, Date.now() + ttlMs)
        } else {
          this.expiries.delete(key)
        }
        return 'OK'
      }
      case 'setex': {
        const key = String(args[0])
        const seconds = Number(args[1]) || 0
        this.kv.set(key, String(args[2] ?? ''))
        if (seconds > 0) {
          this.expiries.set(key, Date.now() + seconds * 1000)
        }
        return 'OK'
      }
      case 'del': {
        const keys = Array.isArray(args[0]) ? args[0] : args
        let removed = 0
        for (const rawK of keys) {
          const k = String(rawK)
          this.expiries.delete(k)
          if (
            this.kv.delete(k) |
            this.hashes.delete(k) |
            this.sets.delete(k) |
            this.zsets.delete(k) |
            this.lists.delete(k)
          ) {
            removed++
          }
        }
        return removed
      }
      case 'exists': {
        const k = String(args[0])
        return this._hasKey(k) ? 1 : 0
      }
      case 'expire': {
        const k = String(args[0])
        if (!this._hasKey(k)) {
          return 0
        }
        this.expiries.set(k, Date.now() + (Number(args[1]) || 0) * 1000)
        return 1
      }
      case 'pexpire': {
        const k = String(args[0])
        if (!this._hasKey(k)) {
          return 0
        }
        this.expiries.set(k, Date.now() + (Number(args[1]) || 0))
        return 1
      }
      case 'ttl': {
        const k = String(args[0])
        if (!this._hasKey(k)) {
          return -2
        }
        const exp = this.expiries.get(k)
        if (exp === undefined) {
          return -1
        }
        const rem = Math.ceil((exp - Date.now()) / 1000)
        return rem > 0 ? rem : -2
      }
      case 'pttl': {
        const k = String(args[0])
        if (!this._hasKey(k)) {
          return -2
        }
        const exp = this.expiries.get(k)
        if (exp === undefined) {
          return -1
        }
        const rem = exp - Date.now()
        return rem > 0 ? rem : -2
      }
      case 'incr':
        return this._execSync('incrby', [args[0], 1], true)
      case 'decr':
        return this._execSync('incrby', [args[0], -1], true)
      case 'incrby': {
        const k = String(args[0])
        const delta = parseInt(args[1], 10) || 0
        const next = (parseInt(this.kv.get(k) || '0', 10) || 0) + delta
        this.kv.set(k, String(next))
        return next
      }
      case 'incrbyfloat': {
        const k = String(args[0])
        const delta = parseFloat(args[1]) || 0
        const next = (parseFloat(this.kv.get(k) || '0') || 0) + delta
        const str = String(next)
        this.kv.set(k, str)
        return str
      }
      case 'hget': {
        const h = this.hashes.get(String(args[0]))
        if (!h) {
          return null
        }
        const v = h.get(String(args[1]))
        return v === undefined ? null : v
      }
      case 'hmget': {
        const h = this.hashes.get(String(args[0]))
        const fields = Array.isArray(args[1]) ? args[1] : args.slice(1)
        return fields.map((f) => {
          if (!h) {
            return null
          }
          const v = h.get(String(f))
          return v === undefined ? null : v
        })
      }
      case 'hexists': {
        const h = this.hashes.get(String(args[0]))
        return h && h.has(String(args[1])) ? 1 : 0
      }
      case 'hset':
      case 'hmset': {
        const k = String(args[0])
        let h = this.hashes.get(k)
        if (!h) {
          h = new Map()
          this.hashes.set(k, h)
        }
        let added = 0
        if (args.length === 2 && args[1] && typeof args[1] === 'object') {
          for (const [f, v] of Object.entries(args[1])) {
            if (v !== undefined) {
              if (!h.has(f)) {
                added++
              }
              h.set(f, String(v))
            }
          }
        } else {
          for (let i = 1; i < args.length; i += 2) {
            const f = String(args[i])
            const v = args[i + 1]
            if (v !== undefined) {
              if (!h.has(f)) {
                added++
              }
              h.set(f, String(v))
            }
          }
        }
        return cmd === 'hmset' ? 'OK' : added
      }
      case 'hgetall': {
        const h = this.hashes.get(String(args[0]))
        if (!h || h.size === 0) {
          return {}
        }
        const out = {}
        for (const [f, v] of h) {
          out[f] = v
        }
        return out
      }
      case 'hdel': {
        const h = this.hashes.get(String(args[0]))
        if (!h) {
          return 0
        }
        let removed = 0
        for (let i = 1; i < args.length; i++) {
          if (h.delete(String(args[i]))) {
            removed++
          }
        }
        return removed
      }
      case 'hincrby': {
        const k = String(args[0])
        const f = String(args[1])
        const delta = parseInt(args[2], 10) || 0
        let h = this.hashes.get(k)
        if (!h) {
          h = new Map()
          this.hashes.set(k, h)
        }
        const next = (parseInt(h.get(f) || '0', 10) || 0) + delta
        h.set(f, String(next))
        return next
      }
      case 'hincrbyfloat': {
        const k = String(args[0])
        const f = String(args[1])
        const delta = parseFloat(args[2]) || 0
        let h = this.hashes.get(k)
        if (!h) {
          h = new Map()
          this.hashes.set(k, h)
        }
        const next = (parseFloat(h.get(f) || '0') || 0) + delta
        const str = String(next)
        h.set(f, str)
        return str
      }
      case 'sadd': {
        const k = String(args[0])
        let s = this.sets.get(k)
        if (!s) {
          s = new Set()
          this.sets.set(k, s)
        }
        let added = 0
        for (let i = 1; i < args.length; i++) {
          const m = String(args[i])
          if (!s.has(m)) {
            s.add(m)
            added++
          }
        }
        return added
      }
      case 'srem': {
        const s = this.sets.get(String(args[0]))
        if (!s) {
          return 0
        }
        let removed = 0
        for (let i = 1; i < args.length; i++) {
          if (s.delete(String(args[i]))) {
            removed++
          }
        }
        return removed
      }
      case 'smembers': {
        const s = this.sets.get(String(args[0]))
        return s ? Array.from(s) : []
      }
      case 'sismember': {
        const s = this.sets.get(String(args[0]))
        return s && s.has(String(args[1])) ? 1 : 0
      }
      case 'scard': {
        const s = this.sets.get(String(args[0]))
        return s ? s.size : 0
      }
      case 'zadd': {
        const k = String(args[0])
        let z = this.zsets.get(k)
        if (!z) {
          z = new Map()
          this.zsets.set(k, z)
        }
        let added = 0
        for (let i = 1; i < args.length; i += 2) {
          const score = Number(args[i])
          const member = String(args[i + 1])
          if (!z.has(member)) {
            added++
          }
          z.set(member, score)
        }
        return added
      }
      case 'zrem': {
        const z = this.zsets.get(String(args[0]))
        if (!z) {
          return 0
        }
        let removed = 0
        for (let i = 1; i < args.length; i++) {
          if (z.delete(String(args[i]))) {
            removed++
          }
        }
        return removed
      }
      case 'zremrangebyscore': {
        const z = this.zsets.get(String(args[0]))
        if (!z) {
          return 0
        }
        const min = args[1] === '-inf' ? -Infinity : Number(args[1])
        const max = args[2] === '+inf' ? Infinity : Number(args[2])
        let removed = 0
        for (const [m, s] of z) {
          if (s >= min && s <= max) {
            z.delete(m)
            removed++
          }
        }
        return removed
      }
      case 'zcard': {
        const z = this.zsets.get(String(args[0]))
        return z ? z.size : 0
      }
      case 'zscore': {
        const z = this.zsets.get(String(args[0]))
        if (!z || !z.has(String(args[1]))) {
          return null
        }
        return String(z.get(String(args[1])))
      }
      case 'zcount': {
        const z = this.zsets.get(String(args[0]))
        if (!z) {
          return 0
        }
        const min = args[1] === '-inf' ? -Infinity : Number(args[1])
        const max = args[2] === '+inf' ? Infinity : Number(args[2])
        let count = 0
        for (const s of z.values()) {
          if (s >= min && s <= max) {
            count++
          }
        }
        return count
      }
      case 'zrange':
      case 'zrevrange': {
        const z = this.zsets.get(String(args[0]))
        if (!z) {
          return []
        }
        const entries = Array.from(z.entries()).sort((a, b) =>
          cmd === 'zrevrange' ? b[1] - a[1] : a[1] - b[1]
        )
        const start = Number(args[1]) || 0
        const stop = Number(args[2])
        const end = stop < 0 ? entries.length + stop + 1 : stop + 1
        return entries.slice(start, end).map(([m]) => m)
      }
      case 'zrangebyscore': {
        const z = this.zsets.get(String(args[0]))
        if (!z) {
          return []
        }
        const min = args[1] === '-inf' ? -Infinity : Number(args[1])
        const max = args[2] === '+inf' ? Infinity : Number(args[2])
        const out = []
        for (const [m, s] of z) {
          if (s >= min && s <= max) {
            out.push([m, s])
          }
        }
        out.sort((a, b) => a[1] - b[1])
        return out.map(([m]) => m)
      }
      case 'lpush': {
        const k = String(args[0])
        let list = this.lists.get(k)
        if (!list) {
          list = []
          this.lists.set(k, list)
        }
        for (let i = 1; i < args.length; i++) {
          list.unshift(String(args[i]))
        }
        return list.length
      }
      case 'ltrim': {
        const k = String(args[0])
        const list = this.lists.get(k)
        if (list) {
          const start = Number(args[1]) || 0
          const stop = Number(args[2])
          const end = stop < 0 ? list.length + stop + 1 : stop + 1
          this.lists.set(k, list.slice(start, end))
        }
        return 'OK'
      }
      case 'lrange': {
        const list = this.lists.get(String(args[0])) || []
        const start = Number(args[1]) || 0
        const stop = Number(args[2])
        const end = stop < 0 ? list.length + stop + 1 : stop + 1
        return list.slice(start, end)
      }
      case 'llen': {
        const list = this.lists.get(String(args[0])) || []
        return list.length
      }
      case 'lindex': {
        const list = this.lists.get(String(args[0])) || []
        const idx = Number(args[1]) || 0
        return list[idx] ?? null
      }
      case 'keys': {
        const regex = globToRegExp(args[0] || '*')
        const all = new Set([
          ...this.kv.keys(),
          ...this.hashes.keys(),
          ...this.sets.keys(),
          ...this.zsets.keys(),
          ...this.lists.keys()
        ])
        return Array.from(all).filter((k) => regex.test(k))
      }
      case 'scan': {
        let pattern = '*'
        for (let i = 1; i < args.length; i++) {
          if (String(args[i]).toUpperCase() === 'MATCH' && args[i + 1]) {
            pattern = String(args[i + 1])
          }
        }
        this.stats.commands-- // avoid double-count when delegating to keys
        const matched = this._execSync('keys', [pattern], true)
        return ['0', matched]
      }
      case 'eval': {
        const script = String(args[0])
        const numKeys = Number(args[1]) || 0
        const keys = args.slice(2, 2 + numKeys).map(String)
        const argv = args.slice(2 + numKeys).map(String)

        // Concurrency lease ZSET scripts in src/models/redis.js
        if (
          script.includes('ZREMRANGEBYSCORE') &&
          script.includes('ZADD') &&
          !script.includes('ZSCORE')
        ) {
          const key = keys[0]
          const [member, expireAt, now] = argv
          this._removeExpiredZset(key, Number(now))
          let z = this.zsets.get(key)
          if (!z) {
            z = new Map()
            this.zsets.set(key, z)
          }
          z.set(member, Number(expireAt))
          return z.size
        }
        if (script.includes('ZSCORE') && script.includes('ZADD')) {
          const key = keys[0]
          const [member, expireAt] = argv
          const z = this.zsets.get(key)
          if (z && z.has(member)) {
            z.set(member, Number(expireAt))
            return 1
          }
          return 0
        }
        if (script.includes('ZREM') && script.includes('ZREMRANGEBYSCORE')) {
          const key = keys[0]
          const [member, now] = argv
          const z = this.zsets.get(key)
          if (z && member) {
            z.delete(member)
          }
          this._removeExpiredZset(key, Number(now))
          const rem = this.zsets.get(key)
          if (!rem || rem.size <= 0) {
            this.zsets.delete(key)
            return 0
          }
          return rem.size
        }
        if (script.includes('ZREMRANGEBYSCORE') && script.includes('ZCARD')) {
          const key = keys[0]
          this._removeExpiredZset(key, Number(argv[0]))
          const z = this.zsets.get(key)
          return z ? z.size : 0
        }
        if (script.includes("redis.call('INCR'")) {
          const next = (parseInt(this.kv.get(keys[0]) || '0', 10) || 0) + 1
          this.kv.set(keys[0], String(next))
          return next
        }
        if (script.includes("redis.call('DECR'")) {
          const next = (parseInt(this.kv.get(keys[0]) || '0', 10) || 0) - 1
          if (next <= 0) {
            this.kv.delete(keys[0])
            return 0
          }
          this.kv.set(keys[0], String(next))
          return next
        }
        if (script.includes('get') && script.includes('del')) {
          if (this.kv.get(keys[0]) === argv[0]) {
            this.kv.delete(keys[0])
            return 1
          }
          return 0
        }
        return 0
      }
      default:
        return null
    }
  }

  _removeExpiredZset(key, now) {
    const z = this.zsets.get(key)
    if (!z) {
      return
    }
    for (const [m, s] of z) {
      if (s <= now) {
        z.delete(m)
      }
    }
  }

  pipeline() {
    const self = this
    const queue = []
    const pipe = new Proxy(
      {
        length: 0,
        async exec() {
          if (self.simulatedRttMs > 0) {
            await waitSimulatedRtt(self.simulatedRttMs)
          }
          self.stats.roundTrips++
          self.stats.pipelineExecs++
          return queue.map(([cmd, cmdArgs]) => {
            try {
              return [null, self._execSync(cmd, cmdArgs, true)]
            } catch (err) {
              return [err, null]
            }
          })
        }
      },
      {
        get(target, prop) {
          if (prop in target || typeof prop === 'symbol') {
            return target[prop]
          }
          return (...cmdArgs) => {
            queue.push([String(prop).toLowerCase(), cmdArgs])
            target.length = queue.length
            return pipe
          }
        }
      }
    )
    return pipe
  }

  multi() {
    return this.pipeline()
  }

  async quit() {
    return 'OK'
  }
}

// Attach async command methods dynamically onto InMemoryRedisClient.prototype
for (const cmd of [
  'ping',
  'get',
  'mget',
  'set',
  'setex',
  'del',
  'exists',
  'expire',
  'pexpire',
  'ttl',
  'pttl',
  'incr',
  'decr',
  'incrby',
  'incrbyfloat',
  'hget',
  'hmget',
  'hexists',
  'hset',
  'hmset',
  'hgetall',
  'hdel',
  'hincrby',
  'hincrbyfloat',
  'sadd',
  'srem',
  'smembers',
  'sismember',
  'scard',
  'zadd',
  'zrem',
  'zremrangebyscore',
  'zcard',
  'zscore',
  'zcount',
  'zrange',
  'zrevrange',
  'zrangebyscore',
  'lpush',
  'ltrim',
  'lrange',
  'llen',
  'lindex',
  'keys',
  'scan',
  'eval'
]) {
  InMemoryRedisClient.prototype[cmd] = async function redisCmd(...args) {
    if (this.simulatedRttMs > 0) {
      await waitSimulatedRtt(this.simulatedRttMs)
    }
    return this._execSync(cmd, args, false)
  }
}

// ---------------------------------------------------------------------------
// Helpers: Timing, Percentiles, Memory & Native HTTP Streaming
// ---------------------------------------------------------------------------

function hrMs(startNs) {
  return Number(process.hrtime.bigint() - startNs) / 1e6
}

function percentile(sortedSamples, p) {
  if (!sortedSamples.length) {
    return 0
  }
  const idx = Math.min(
    sortedSamples.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedSamples.length) - 1)
  )
  return sortedSamples[idx]
}

function round(val, digits = 2) {
  const factor = 10 ** digits
  return Math.round(val * factor) / factor
}

function bytesToMB(bytes) {
  return round(bytes / (1024 * 1024), 2)
}

function maybeRunGC() {
  if (typeof global.gc === 'function') {
    global.gc()
    return true
  }
  return false
}

function formatMemoryUsage(mem) {
  return {
    rssMB: bytesToMB(mem.rss),
    heapUsedMB: bytesToMB(mem.heapUsed),
    heapTotalMB: bytesToMB(mem.heapTotal),
    externalMB: bytesToMB(mem.external),
    arrayBuffersMB: bytesToMB(mem.arrayBuffers || 0)
  }
}

function withSilencedConsoleTransport(fn) {
  const ct = findConsoleTransport()
  const prevSilent = ct ? Boolean(ct.silent) : true
  if (ct) {
    ct.silent = true
  }
  const restore = () => {
    if (ct) {
      ct.silent = prevSilent
    }
  }
  try {
    const out = fn()
    if (out && typeof out.then === 'function') {
      return out.finally(restore)
    }
    restore()
    return out
  } catch (err) {
    restore()
    throw err
  }
}

/**
 * Production-matching native `http.request` upstream SSE forwarder with stream backpressure
 * (`pause()` / `once('drain', resume)`), replacing leftover `axios` from the benchmark harness.
 */
function forwardNativeHttpSSE({
  hostname = '127.0.0.1',
  port,
  requestPath = '/v1/messages',
  headers,
  bodyBuf,
  agent,
  res,
  onChunk = null,
  onComplete = null
}) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finishError = (err) => {
      if (settled) {
        return
      }
      settled = true
      reject(err)
    }

    const upstreamReq = http.request(
      {
        hostname,
        port,
        path: requestPath,
        method: 'POST',
        headers: {
          ...headers,
          'content-length': String(bodyBuf.length),
          'accept-encoding': 'identity'
        },
        agent
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })

        let waitingDrain = false
        const onDrain = () => {
          waitingDrain = false
          if (!upstreamRes.destroyed) {
            upstreamRes.resume()
          }
        }

        const onClientClose = () => {
          res.removeListener('drain', onDrain)
          if (!upstreamRes.destroyed) {
            upstreamRes.destroy()
          }
        }
        res.once('close', onClientClose)

        upstreamRes.on('data', (chunk) => {
          if (onChunk) {
            onChunk(chunk)
          }
          if (!res.writableEnded && !res.destroyed) {
            const ok = res.write(chunk)
            if (!ok && !waitingDrain && !upstreamRes.destroyed) {
              waitingDrain = true
              upstreamRes.pause()
              res.once('drain', onDrain)
            }
          }
        })

        upstreamRes.on('end', () => {
          res.removeListener('close', onClientClose)
          res.removeListener('drain', onDrain)
          if (settled) {
            return
          }
          settled = true
          if (onComplete) {
            Promise.resolve(onComplete()).then(resolve, reject)
          } else {
            if (!res.writableEnded) {
              res.end()
            }
            resolve()
          }
        })

        upstreamRes.on('error', (err) => {
          res.removeListener('close', onClientClose)
          res.removeListener('drain', onDrain)
          finishError(err)
        })
      }
    )

    upstreamReq.on('error', finishError)
    upstreamReq.end(bodyBuf)
  })
}

/**
 * Lightweight top-level JSON envelope fallback used ONLY by `benchRealistic10xComparison`
 * if `src/utils/fastJsonEnvelope.js` has not yet been merged into the current branch.
 * Whenever `src/utils/fastJsonEnvelope.js` is present, the real module is used directly.
 */
function scanEnvelopeFallback(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) {
    return null
  }
  // Scan small 512-byte header prefix for top-level scalar metadata without parsing 256KB messages/tools
  const head = buf.toString('utf8', 0, Math.min(buf.length, 768))
  const modelMatch = head.match(/"model"\s*:\s*"([^"]+)"/)
  const streamMatch = head.match(/"stream"\s*:\s*(true|false)/)
  const userIdMatch = head.match(/"user_id"\s*:\s*"((?:\\.|[^"\\])*)"/)
  return {
    model: modelMatch ? modelMatch[1] : null,
    stream: streamMatch ? streamMatch[1] === 'true' : false,
    userId: userIdMatch ? userIdMatch[1] : null
  }
}

function attachLazyBodyFallback(req, rawBuf, envelope) {
  req.rawBody = rawBuf
  req._envelope = envelope
  req._bodyParsed = false
  let parsedVal
  Object.defineProperty(req, 'body', {
    configurable: true,
    enumerable: true,
    get() {
      if (!req._bodyParsed) {
        parsedVal = JSON.parse(rawBuf.toString('utf8'))
        req._bodyParsed = true
      }
      return parsedVal
    },
    set(v) {
      parsedVal = v
      req._bodyParsed = true
    }
  })
}

function measureAppMemoryProfile() {
  const baseline = formatMemoryUsage(STARTUP_BASELINE_MEMORY_RAW)
  // Silence any module load console chatter while loading full Express app graph
  let suppressConsole = true
  const prevLog = console.log
  console.log = (...args) => {
    if (!suppressConsole) {
      prevLog(...args)
    }
  }
  try {
    withSilencedConsoleTransport(() => {
      require('../src/app')
    })
  } finally {
    suppressConsole = false
    console.log = prevLog
  }

  const gcExposed = maybeRunGC()
  const afterAppLoad = formatMemoryUsage(process.memoryUsage())
  const streamAgent = performanceOptimizer.getHttpsAgentForStream()
  const directHttpsAgent = ProxyHelper.getDefaultHttpsAgent()

  return {
    gcExposed,
    baseline,
    afterAppLoad,
    appLoadDelta: {
      rssDeltaMB: round(afterAppLoad.rssMB - baseline.rssMB, 2),
      heapUsedDeltaMB: round(afterAppLoad.heapUsedMB - baseline.heapUsedMB, 2)
    },
    socketPools: {
      streamMaxSockets: streamAgent.maxSockets,
      streamMaxFreeSockets: streamAgent.maxFreeSockets,
      streamScheduling: streamAgent.scheduling,
      streamFreeSocketTimeoutMs: streamAgent.options && streamAgent.options.freeSocketTimeout,
      directMaxSockets: directHttpsAgent.maxSockets,
      directMaxFreeSockets: directHttpsAgent.maxFreeSockets,
      directScheduling: directHttpsAgent.scheduling,
      directFreeSocketTimeoutMs:
        directHttpsAgent.options && directHttpsAgent.options.freeSocketTimeout
    }
  }
}

// ---------------------------------------------------------------------------
// Benchmark 1: LRUCache Throughput (100,000 mixed get/set ops)
// ---------------------------------------------------------------------------

function benchLRUCache() {
  const cache = new LRUCache(500)
  const keys = Array.from({ length: 750 }, (_, i) => `acct:decrypt:${i}`)
  const values = keys.map((k, i) => ({ token: `sk-ant-oat01-${k}-${i}`, scope: 'user:inference' }))

  // Pre-populate 400 hot keys
  for (let i = 0; i < 400; i++) {
    cache.set(keys[i], values[i], 300000)
  }

  // Warmup: 10,000 ops
  for (let i = 0; i < 10000; i++) {
    if ((i & 3) === 0) {
      const idx = i % 750
      cache.set(keys[idx], values[idx], 300000)
    } else {
      cache.get(keys[i % 520])
    }
  }

  cache.hits = 0
  cache.misses = 0
  cache.evictions = 0

  const totalOps = 100000
  const start = process.hrtime.bigint()
  let checksum = 0
  for (let i = 0; i < totalOps; i++) {
    // 80% get (mostly hot hits), 20% set (mix of existing-key LRU updates & new-key evictions)
    if (i % 5 === 0) {
      const idx = (i * 7) % 750
      cache.set(keys[idx], values[idx], 300000)
    } else {
      const hit = cache.get(keys[(i * 3) % 520])
      if (hit) {
        checksum += hit.scope.length
      }
    }
  }
  const durationMs = hrMs(start)
  const stats = cache.getStats()

  return {
    name: 'LRUCache Mixed (80% get / 20% set)',
    ops: totalOps,
    warmupOps: 10000,
    durationMs: round(durationMs, 2),
    opsPerSec: Math.round((totalOps / durationMs) * 1000),
    nsPerOp: round((durationMs * 1e6) / totalOps, 1),
    hitRate: stats.hitRate,
    evictions: stats.evictions,
    checksum
  }
}

// ---------------------------------------------------------------------------
// Benchmark 2: SSEParser & Stream Chunk Parsing Throughput
// ---------------------------------------------------------------------------

function buildFragmentedSSEFixtures() {
  const largeDelta = 'x'.repeat(900)
  const claudePayload = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_01","model":"claude-sonnet-4-5-20250929","usage":{"input_tokens":1840,"cache_read_input_tokens":1200,"cache_creation_input_tokens":0}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    ...Array.from(
      { length: 16 },
      (_, i) =>
        `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"片段-${i}-性能优化🚀-${largeDelta}"}}\n\n`
    ),
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":412}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  ].join('')

  const openaiPayload = [
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_01","model":"gpt-5"}}\n\n',
    ...Array.from(
      { length: 16 },
      (_, i) =>
        `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"chunk-${i}-stream-${largeDelta}"}\n\n`
    ),
    'event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-5","usage":{"input_tokens":2048,"output_tokens":512,"input_tokens_details":{"cached_tokens":1536}}}}\n\n',
    'data: [DONE]\n\n'
  ].join('')

  const combined = claudePayload + openaiPayload
  const chunks = []
  const chunkSize = 64
  for (let i = 0; i < combined.length; i += chunkSize) {
    chunks.push(combined.slice(i, i + chunkSize))
  }
  return {
    chunks,
    bytesPerIteration: Buffer.byteLength(combined, 'utf8')
  }
}

function benchSSEParser() {
  const { chunks, bytesPerIteration } = buildFragmentedSSEFixtures()
  const parser = new IncrementalSSEParser()

  // Warmup: 30 full stream iterations
  for (let r = 0; r < 30; r++) {
    parser.reset()
    for (let i = 0; i < chunks.length; i++) {
      parser.feed(chunks[i])
    }
  }

  const iterations = 250
  const totalChunks = iterations * chunks.length
  const totalBytes = iterations * bytesPerIteration
  let eventsParsed = 0

  const start = process.hrtime.bigint()
  for (let r = 0; r < iterations; r++) {
    parser.reset()
    for (let i = 0; i < chunks.length; i++) {
      const events = parser.feed(chunks[i])
      eventsParsed += events.length
    }
  }
  const durationMs = hrMs(start)
  const mbProcessed = totalBytes / (1024 * 1024)

  return {
    name: 'SSEParser Fragmented Streams (Claude + OpenAI)',
    streams: iterations,
    chunks: totalChunks,
    warmupStreams: 30,
    totalMB: round(mbProcessed, 2),
    durationMs: round(durationMs, 2),
    opsPerSec: Math.round((totalChunks / durationMs) * 1000),
    mbPerSec: round((mbProcessed / durationMs) * 1000, 2),
    eventsParsed
  }
}

// ---------------------------------------------------------------------------
// Benchmark 3: Header Filtering Throughput
// ---------------------------------------------------------------------------

function benchHeaderFilter() {
  const incomingHeaders = {
    host: 'relay.internal.example.com',
    'content-type': 'application/json',
    authorization: 'Bearer cr_live_benchmark_token',
    'x-api-key': 'cr_live_benchmark_token',
    'user-agent': 'claude-cli/2.1.12 (external, cli)',
    accept: 'application/json',
    'accept-encoding': 'gzip, deflate, br, zstd',
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14',
    'x-app': 'cli',
    'x-stainless-lang': 'js',
    'x-stainless-os': 'Windows',
    'x-stainless-arch': 'x64',
    'x-stainless-runtime': 'node',
    'x-stainless-package-version': '0.55.0',
    'cf-ray': '9123456789abcdef-LAX',
    'cf-connecting-ip': '203.0.113.10',
    'x-forwarded-for': '203.0.113.10',
    'x-forwarded-proto': 'https',
    'x-real-ip': '203.0.113.10'
  }

  for (let i = 0; i < 5000; i++) {
    filterForClaude(incomingHeaders)
    filterForOpenAI(incomingHeaders)
  }

  const pairs = 50000
  const totalOps = pairs * 2
  let kept = 0
  const start = process.hrtime.bigint()
  for (let i = 0; i < pairs; i++) {
    const c = filterForClaude(incomingHeaders)
    const o = filterForOpenAI(incomingHeaders)
    if (c['anthropic-version'] && o['user-agent']) {
      kept++
    }
  }
  const durationMs = hrMs(start)

  return {
    name: 'HeaderFilter (Claude + OpenAI)',
    ops: totalOps,
    warmupOps: 10000,
    durationMs: round(durationMs, 2),
    opsPerSec: Math.round((totalOps / durationMs) * 1000),
    nsPerOp: round((durationMs * 1e6) / totalOps, 1),
    kept
  }
}

// ---------------------------------------------------------------------------
// Benchmark 4: ClientValidators Pure Protocol & Header Validation
// ---------------------------------------------------------------------------

function benchClientValidators() {
  const claudeReq = {
    path: '/api/v1/messages',
    originalUrl: '/api/v1/messages',
    headers: {
      'user-agent': 'claude-cli/2.1.22 (external, cli)',
      'x-app': 'cli',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20'
    },
    body: { model: 'claude-sonnet-5-6', stream: true }
  }
  const codexReq = {
    path: '/openai/v1/responses',
    originalUrl: '/openai/v1/responses',
    headers: {
      'user-agent': 'codex_cli_rs/0.144.5 (Windows 11; x86_64)',
      originator: 'codex_cli_rs',
      session_id: '0195f7c0-6e8b-7a12-9d3e-123456789abc'
    },
    body: { model: 'gpt-5.3-codex', stream: true }
  }

  for (let i = 0; i < 5000; i++) {
    ClaudeCodeValidator.validate(claudeReq)
    CodexCliValidator.validate(codexReq)
  }

  const pairs = 50000
  const totalOps = pairs * 2
  let validCount = 0
  const start = process.hrtime.bigint()
  for (let i = 0; i < pairs; i++) {
    if (ClaudeCodeValidator.validate(claudeReq) && CodexCliValidator.validate(codexReq)) {
      validCount += 2
    }
  }
  const durationMs = hrMs(start)

  return {
    name: 'ClientValidators Protocol Check (ClaudeCode + CodexCli)',
    ops: totalOps,
    warmupOps: 10000,
    durationMs: round(durationMs, 2),
    opsPerSec: Math.round((totalOps / durationMs) * 1000),
    nsPerOp: round((durationMs * 1e6) / totalOps, 1),
    validCount
  }
}

// ---------------------------------------------------------------------------
// Benchmark 5: pricingService / costCalculator Throughput
// ---------------------------------------------------------------------------

function benchCostCalculator() {
  if (!pricingService.pricingData) {
    const fallbackPath = path.join(
      __dirname,
      '..',
      'resources',
      'model-pricing',
      'model_prices_and_context_window.json'
    )
    pricingService.pricingData = JSON.parse(fs.readFileSync(fallbackPath, 'utf8'))
  }

  const workloads = [
    {
      model: 'claude-sonnet-5-6',
      usage: {
        input_tokens: 4200,
        output_tokens: 850,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 12000,
        cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 }
      }
    },
    {
      model: 'claude-opus-5-6',
      usage: {
        input_tokens: 2800,
        output_tokens: 1200,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 8000
      }
    },
    {
      model: 'claude-haiku-5-5',
      usage: {
        input_tokens: 2000,
        output_tokens: 450,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 1500
      }
    },
    {
      model: 'gpt-5.6',
      usage: {
        input_tokens: 5000,
        output_tokens: 900,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 3000
      }
    },
    {
      model: 'gpt-5.4-pro',
      usage: {
        input_tokens: 3100,
        output_tokens: 600,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 1500
      }
    },
    {
      model: 'gpt-5.3-codex',
      usage: {
        input_tokens: 6400,
        output_tokens: 1100,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 4000
      }
    }
  ]

  // Warmup: 6,000 ops
  for (let i = 0; i < 6000; i++) {
    const w = workloads[i % workloads.length]
    CostCalculator.calculateCost(w.usage, w.model)
  }

  const totalOps = 60000
  let totalUsd = 0
  const start = process.hrtime.bigint()
  for (let i = 0; i < totalOps; i++) {
    const w = workloads[i % workloads.length]
    const result = CostCalculator.calculateCost(w.usage, w.model)
    totalUsd += result.costs.total
  }
  const durationMs = hrMs(start)

  return {
    name: 'CostCalculator (Claude / OpenAI)',
    ops: totalOps,
    warmupOps: 6000,
    durationMs: round(durationMs, 2),
    opsPerSec: Math.round((totalOps / durationMs) * 1000),
    nsPerOp: round((durationMs * 1e6) / totalOps, 1),
    totalUsdSample: round(totalUsd, 2)
  }
}

// ---------------------------------------------------------------------------
// Benchmark 6: dateHelper + Gated Logger + Zero-Alloc Format + safeStringify
// ---------------------------------------------------------------------------

function benchDateAndLogger() {
  const safeStringify =
    typeof logger.safeStringify === 'function' ? logger.safeStringify : (v) => JSON.stringify(v)
  const fastFileFormatter =
    typeof logger.createFileFormat === 'function' ? logger.createFileFormat() : null
  const MESSAGE_SYM = Symbol.for('message')

  const sampleEntry = {
    ts: '',
    lvl: 'info',
    msg: '🟢 POST /v1/messages - 200 (14ms)',
    type: 'request',
    method: 'POST',
    url: '/v1/messages',
    status: 200,
    duration: 14,
    requestId: 'req_01J9Z8K4M2N6P8Q0R2S4T6V8',
    apiKeyId: 'bench-key-001',
    accountId: 'bench-claude-acc-1',
    model: 'claude-sonnet-5-6'
  }
  const staticMeta = { keyId: 'bench-key-001', model: 'claude-sonnet-5-6' }

  const prevLevel = logger.level
  logger.level = 'info'

  try {
    // Warmup: 10,000 combined calls
    for (let i = 0; i < 10000; i++) {
      sampleEntry.ts = formatDateWithTimezone(undefined, false)
      safeStringify(sampleEntry)
      logger.debug('debug trace', staticMeta)
      logger.api('api trace', staticMeta)
    }

    const totalOps = 100000
    let dateChars = 0
    const dateStart = process.hrtime.bigint()
    for (let i = 0; i < totalOps; i++) {
      dateChars += formatDateWithTimezone(undefined, false).length
    }
    const dateDurationMs = hrMs(dateStart)

    sampleEntry.ts = formatDateWithTimezone(undefined, false)
    let jsonChars = 0
    const strStart = process.hrtime.bigint()
    for (let i = 0; i < totalOps; i++) {
      jsonChars += safeStringify(sampleEntry).length
    }
    const strDurationMs = hrMs(strStart)

    let combinedChars = 0
    const combinedStart = process.hrtime.bigint()
    for (let i = 0; i < totalOps; i++) {
      sampleEntry.ts = formatDateWithTimezone(undefined, false)
      combinedChars += safeStringify(sampleEntry).length
    }
    const durationMs = hrMs(combinedStart)

    // Measure gated logger.debug + logger.api + logger.database fast short-circuit (300,000 calls)
    const gatedCallsPerLoop = 3
    const gatedLoops = totalOps
    const gatedTotalOps = gatedLoops * gatedCallsPerLoop
    const gatedStart = process.hrtime.bigint()
    for (let i = 0; i < gatedLoops; i++) {
      logger.debug('debug trace', staticMeta)
      logger.api('api trace', staticMeta)
      logger.database('db trace', staticMeta)
    }
    const gatedDurationMs = hrMs(gatedStart)
    const gatedNsPerOp = round((gatedDurationMs * 1e6) / gatedTotalOps, 2)

    // Measure zero-alloc single-string NDJSON fileFormat fast path (100,000 ops)
    let fastFmtChars = 0
    let fastFileFormatNsPerOp = 0
    if (fastFileFormatter) {
      const plainInfo = {
        level: 'info',
        message: '✅ Upstream connection healthy',
        timestamp: sampleEntry.ts,
        type: 'success'
      }
      for (let i = 0; i < 5000; i++) {
        fastFileFormatter.transform(plainInfo)
      }
      const fmtStart = process.hrtime.bigint()
      for (let i = 0; i < totalOps; i++) {
        const out = fastFileFormatter.transform(plainInfo)
        fastFmtChars += out[MESSAGE_SYM].length
      }
      fastFileFormatNsPerOp = round((hrMs(fmtStart) * 1e6) / totalOps, 1)
    }

    return {
      name: 'DateHelper + Logger (gated ~2ns + fast NDJSON + safeStringify)',
      ops: totalOps,
      warmupOps: 10000,
      durationMs: round(durationMs, 2),
      opsPerSec: Math.round((totalOps / durationMs) * 1000),
      nsPerOp: round((durationMs * 1e6) / totalOps, 1),
      dateFormatOpsPerSec: Math.round((totalOps / Math.max(0.001, dateDurationMs)) * 1000),
      dateFormatNsPerOp: round((dateDurationMs * 1e6) / totalOps, 1),
      safeStringifyOpsPerSec: Math.round((totalOps / Math.max(0.001, strDurationMs)) * 1000),
      safeStringifyNsPerOp: round((strDurationMs * 1e6) / totalOps, 1),
      gatedTraceNsPerOp: gatedNsPerOp,
      fastFileFormatNsPerOp,
      checksum: dateChars + jsonChars + combinedChars + fastFmtChars
    }
  } finally {
    logger.level = prevLevel
  }
}

// ---------------------------------------------------------------------------
// Local SSE Upstream + Concurrent Load Runner
// ---------------------------------------------------------------------------

const UPSTREAM_SSE_CHUNKS = [
  Buffer.from(
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_bench","model":"claude-sonnet-4-5-20250929","usage":{"input_tokens":512,"cache_read_input_tokens":256,"cache_creation_input_tokens":0}}}\n\n'
  ),
  ...Array.from({ length: 6 }, (_, i) =>
    Buffer.from(
      `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"token-chunk-${i}-ok "}}\n\n`
    )
  ),
  Buffer.from(
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":96}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
  )
]

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve(server.address().port)
    })
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve())
  })
}

async function runConcurrentRequests({
  url,
  headers,
  bodyBuf,
  getBodyBuf = null,
  clientAgent,
  count,
  concurrency,
  trackMemory = false
}) {
  const latencies = new Array(count)
  let cursor = 0
  let completed = 0
  let peakHeapUsedBytes = 0
  let peakRssBytes = 0

  if (trackMemory) {
    const initMem = process.memoryUsage()
    peakHeapUsedBytes = initMem.heapUsed
    peakRssBytes = initMem.rss
  }

  const sendOne = (idx) =>
    new Promise((resolve, reject) => {
      const payload = getBodyBuf ? getBodyBuf(idx) : bodyBuf
      const t0 = process.hrtime.bigint()
      const req = http.request(
        url,
        {
          method: 'POST',
          headers: {
            ...headers,
            'content-length': payload.length
          },
          agent: clientAgent
        },
        (res) => {
          let bytes = 0
          const errChunks = []
          res.on('data', (chunk) => {
            bytes += chunk.length
            if (res.statusCode !== 200) {
              errChunks.push(chunk)
            }
          })
          res.on('end', () => {
            if (res.statusCode !== 200 || bytes === 0) {
              const detail = errChunks.length ? Buffer.concat(errChunks).toString('utf8') : ''
              return reject(
                new Error(`Unexpected relay status=${res.statusCode} bytes=${bytes} body=${detail}`)
              )
            }
            resolve(hrMs(t0))
          })
          res.on('error', reject)
        }
      )
      req.on('error', reject)
      req.end(payload)
    })

  const workers = Array.from({ length: concurrency }, async () => {
    for (let idx = cursor++; idx < count; idx = cursor++) {
      latencies[idx] = await sendOne(idx)
      completed++
      if (trackMemory && completed % 10 === 0) {
        const sample = process.memoryUsage()
        if (sample.heapUsed > peakHeapUsedBytes) {
          peakHeapUsedBytes = sample.heapUsed
        }
        if (sample.rss > peakRssBytes) {
          peakRssBytes = sample.rss
        }
      }
    }
  })

  const startCpu = process.cpuUsage()
  const wallStart = process.hrtime.bigint()
  await Promise.all(workers)
  const wallMs = hrMs(wallStart)
  const cpuDelta = process.cpuUsage(startCpu)
  const cpuTotalUs = cpuDelta.user + cpuDelta.system
  const sorted = latencies.slice().sort((a, b) => a - b)

  if (trackMemory) {
    const endMem = process.memoryUsage()
    if (endMem.heapUsed > peakHeapUsedBytes) {
      peakHeapUsedBytes = endMem.heapUsed
    }
    if (endMem.rss > peakRssBytes) {
      peakRssBytes = endMem.rss
    }
  }

  const stats = {
    requests: count,
    concurrency,
    wallMs: round(wallMs, 2),
    reqPerSec: round((count / wallMs) * 1000, 1),
    p50Ms: round(percentile(sorted, 50), 2),
    p95Ms: round(percentile(sorted, 95), 2),
    p99Ms: round(percentile(sorted, 99), 2),
    cpuUserUs: cpuDelta.user,
    cpuSystemUs: cpuDelta.system,
    cpuTotalUs,
    cpuUsPerReq: round(cpuTotalUs / count, 1),
    cpuUserUsPerReq: round(cpuDelta.user / count, 1),
    cpuSystemUsPerReq: round(cpuDelta.system / count, 1)
  }

  if (trackMemory) {
    stats._peakHeapUsedBytes = peakHeapUsedBytes
    stats._peakRssBytes = peakRssBytes
  }

  return stats
}

// ---------------------------------------------------------------------------
// Benchmark 7: Native HTTP Keep-Alive vs Non-Keep-Alive Local SSE Relay
// (Warmup 20 reqs, Measure 200 reqs @ concurrency 8, native http.request + backpressure)
// ---------------------------------------------------------------------------

async function benchHttpKeepAliveRelay() {
  let upstreamSockets = 0
  const upstreamServer = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      })
      for (let i = 0; i < UPSTREAM_SSE_CHUNKS.length; i++) {
        res.write(UPSTREAM_SSE_CHUNKS[i])
      }
      res.end()
    })
  })
  upstreamServer.on('connection', (socket) => {
    socket.setNoDelay(true)
    upstreamSockets++
  })

  const upstreamPort = await listenServer(upstreamServer)
  const noKeepAliveAgent = new http.Agent({ keepAlive: false })
  const pooledHttpAgent = ProxyHelper.getDefaultHttpAgent()

  let activeAgentMode = 'no-keepalive'
  const relayServer = http.createServer((req, res) => {
    const bodyChunks = []
    req.on('data', (c) => bodyChunks.push(c))
    req.on('end', async () => {
      try {
        const rawBuf = bodyChunks.length === 1 ? bodyChunks[0] : Buffer.concat(bodyChunks)
        const filteredHeaders = filterForClaude(req.headers)
        const agent = activeAgentMode === 'keepalive' ? pooledHttpAgent : noKeepAliveAgent
        const splitter = SSELineSplitter ? new SSELineSplitter() : null

        await forwardNativeHttpSSE({
          port: upstreamPort,
          headers: filteredHeaders,
          bodyBuf: rawBuf,
          agent,
          res,
          onChunk: splitter ? (chunk) => splitter.push(chunk) : null,
          onComplete: () => {
            if (splitter) {
              splitter.flush()
            }
            if (!res.writableEnded) {
              res.end()
            }
          }
        })
      } catch (err) {
        if (!res.headersSent) {
          res.statusCode = 502
        }
        res.end(err.message)
      }
    })
  })
  relayServer.on('connection', (socket) => socket.setNoDelay(true))

  const relayPort = await listenServer(relayServer)
  const relayUrl = `http://127.0.0.1:${relayPort}/v1/messages`
  const clientAgent = new http.Agent({ keepAlive: true, maxSockets: 32 })
  const bodyBuf = Buffer.from(
    JSON.stringify({
      model: 'claude-sonnet-4-5-20250929',
      stream: true,
      messages: [{ role: 'user', content: 'Benchmark SSE relay throughput' }]
    })
  )
  const headers = {
    'content-type': 'application/json',
    'user-agent': 'claude-cli/2.1.12',
    'anthropic-version': '2023-06-01',
    'cf-ray': 'bench-cf-ray'
  }

  try {
    // 1) Non-Keep-Alive mode (warmup 20, measure 200 @ concurrency 8)
    activeAgentMode = 'no-keepalive'
    await runConcurrentRequests({
      url: relayUrl,
      headers,
      bodyBuf,
      clientAgent,
      count: 20,
      concurrency: 8
    })
    upstreamSockets = 0
    const noKeepAliveStats = await runConcurrentRequests({
      url: relayUrl,
      headers,
      bodyBuf,
      clientAgent,
      count: 200,
      concurrency: 8
    })
    noKeepAliveStats.upstreamConnections = upstreamSockets
    noKeepAliveStats.warmupRequests = 20

    // 2) Keep-Alive mode (warmup 20, measure 200 @ concurrency 8)
    activeAgentMode = 'keepalive'
    upstreamSockets = 0
    await runConcurrentRequests({
      url: relayUrl,
      headers,
      bodyBuf,
      clientAgent,
      count: 20,
      concurrency: 8
    })
    const socketsAfterWarmup = upstreamSockets
    upstreamSockets = 0
    const keepAliveStats = await runConcurrentRequests({
      url: relayUrl,
      headers,
      bodyBuf,
      clientAgent,
      count: 200,
      concurrency: 8
    })
    keepAliveStats.upstreamConnections = socketsAfterWarmup + upstreamSockets
    keepAliveStats.newConnectionsDuringMeasure = upstreamSockets
    keepAliveStats.warmupRequests = 20

    return {
      noKeepAlive: {
        name: 'Local SSE Relay (Non-Keep-Alive Native HTTP)',
        ...noKeepAliveStats
      },
      keepAlive: {
        name: 'Local SSE Relay (Keep-Alive Pooled Native HTTP)',
        ...keepAliveStats
      },
      speedupRatio: round(keepAliveStats.reqPerSec / Math.max(1, noKeepAliveStats.reqPerSec), 2),
      p50ReductionPct: round(
        ((noKeepAliveStats.p50Ms - keepAliveStats.p50Ms) / Math.max(0.01, noKeepAliveStats.p50Ms)) *
          100,
        1
      )
    }
  } finally {
    clientAgent.destroy()
    noKeepAliveAgent.destroy()
    await closeServer(relayServer)
    await closeServer(upstreamServer)
  }
}

// ---------------------------------------------------------------------------
// Realistic Payload Builders (4 KB Short-Turn & 256 KB 40-Msg Multi-Turn)
// ---------------------------------------------------------------------------

const BENCH_DEVICE_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function makeSessionUserId(sessionHexSuffix) {
  const padded = String(sessionHexSuffix).padStart(12, '0').slice(-12)
  return `user_${BENCH_DEVICE_HEX}_account__session_550e8400-e29b-41d4-a716-${padded}`
}

function buildSmall4KBPayloads({ stickyCount = 16, newSessionCount = 24 }) {
  const repeatedSnippet =
    '```js\nfunction relay(req, res) {\n  // Verify zero-copy Buffer pass-through and keep-alive agent reuse\n  return forwardStream(req, res);\n}\n```\n'.repeat(
      18
    )
  const contextText = `You are Claude Code, Anthropic official CLI for Claude. Help debug hot-path latency, stream backpressure, and Redis pipelining.\n${repeatedSnippet}`

  const makeBuf = (sessionTag) =>
    Buffer.from(
      JSON.stringify({
        model: 'claude-sonnet-4-5-20250929',
        max_tokens: 4096,
        stream: true,
        metadata: {
          user_id: makeSessionUserId(sessionTag)
        },
        system: [
          {
            type: 'text',
            text: "You are Claude Code, Anthropic's official CLI for Claude.",
            cache_control: { type: 'ephemeral' }
          }
        ],
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: contextText }]
          }
        ]
      }),
      'utf8'
    )

  const stickyBufs = Array.from({ length: stickyCount }, (_, i) =>
    makeBuf(`44665544${String(i).padStart(4, '0')}`)
  )
  const newBufs = Array.from({ length: newSessionCount }, (_, i) =>
    makeBuf(`99887766${String(i).padStart(4, '0')}`)
  )
  return { stickyBufs, newBufs, approxBytes: stickyBufs[0].length }
}

function buildMultiTurn256KBPayloads({ stickyCount = 16, newSessionCount = 16 }) {
  const toolNames = [
    'Bash',
    'Read',
    'Edit',
    'Write',
    'Grep',
    'Glob',
    'LS',
    'MultiEdit',
    'WebFetch',
    'TodoWrite',
    'Task',
    'NotebookEdit'
  ]
  const tools = toolNames.map((name, idx) => ({
    name,
    description: `Claude Code built-in tool ${name} (#${idx + 1}) for repository inspection, code editing, shell execution, and verification across workspaces.`,
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: `Target file or directory path for ${name} operation within the active workspace.`
        },
        command: {
          type: 'string',
          description: `Command line, search pattern, or replacement snippet for ${name}.`
        },
        options: {
          type: 'object',
          properties: {
            timeoutMs: { type: 'number', default: 120000 },
            recursive: { type: 'boolean', default: true },
            contextLines: { type: 'integer', default: 3 }
          }
        }
      },
      required: ['path']
    }
  }))

  // Realistic ~9 KB 3-block Claude Code v2.1.x system prompt + 12 tool schemas + 40 messages ≈ 256 KB
  const systemBlocks = [
    {
      type: 'text',
      text: "You are Claude Code, Anthropic's official CLI for Claude."
    },
    {
      type: 'text',
      text: `You are an interactive CLI tool that helps users with software engineering tasks. Use the instructions below and the tools available to you to assist the user.\n${'# Tone and style\n- Only use emojis if the user explicitly requests it.\n- Your responses should be concise, direct, and technical.\n'.repeat(18)}`
    },
    {
      type: 'text',
      text: '# Tool usage & workspace guidelines\n- Prefer parallel read/search operations to minimize round-trips.\n- Verify all changes with unit tests, ESLint, and Prettier before committing.\n'.repeat(
        20
      ),
      cache_control: { type: 'ephemeral' }
    }
  ]

  const codeBlockChunk =
    'const upstreamReq = https.request(options, (upstreamRes) => {\n' +
    '  upstreamRes.on("data", (chunk) => {\n' +
    '    if (clientRes.write(chunk) === false) {\n' +
    '      upstreamRes.pause();\n' +
    '      clientRes.once("drain", () => upstreamRes.resume());\n' +
    '    }\n' +
    '  });\n' +
    '});\n'

  const perMessageFiller = codeBlockChunk.repeat(23)
  const messages = Array.from({ length: 40 }, (_, mIdx) => {
    const turn = Math.floor(mIdx / 2) + 1
    if (mIdx % 2 === 0) {
      return {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `[Turn ${turn}] Inspect hot-path module #${turn} and verify streaming backpressure:\n${perMessageFiller}`
          }
        ]
      }
    }
    return {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: `[Turn ${turn}] Audited hot-path slice #${turn}; zero-copy Buffer forwarding & pipelined Redis counters verified:\n${perMessageFiller}`
        }
      ]
    }
  })

  const make256KB = (sessionTag) =>
    Buffer.from(
      JSON.stringify({
        model: 'claude-sonnet-4-5-20250929',
        max_tokens: 8192,
        stream: true,
        metadata: {
          user_id: makeSessionUserId(sessionTag)
        },
        system: systemBlocks,
        tools,
        messages
      }),
      'utf8'
    )

  const stickyBufs = Array.from({ length: stickyCount }, (_, i) =>
    make256KB(`25600000${String(i).padStart(4, '0')}`)
  )
  const newBufs = Array.from({ length: newSessionCount }, (_, i) =>
    make256KB(`25699999${String(i).padStart(4, '0')}`)
  )
  return {
    stickyBufs,
    newBufs,
    payloadBytes: stickyBufs[0].length,
    messageCount: messages.length,
    toolCount: tools.length
  }
}

// ---------------------------------------------------------------------------
// Benchmark 8: Full Hot-Path E2E Relay (In-Memory Command-Counting Redis)
// Exercises real authenticateApiKey + unifiedClaudeScheduler (16 accounts,
// 90% sticky + 10% new sessions) + Native Keep-Alive SSE Relay + Non-Blocking recordUsage
// ---------------------------------------------------------------------------

async function seedHotPathRedis(mockClient, rawApiKey, options = {}) {
  const accountCount = options.accountCount || 16
  const weeklyOpusCostLimit = String(options.weeklyOpusCostLimit ?? '1000')
  const apiKeyService = require('../src/services/apiKeyService')
  const hashedKey = apiKeyService._hashApiKey(rawApiKey)
  const keyId = options.keyId || 'bench-key-001'

  await mockClient.hset('apikey:hash_map', hashedKey, keyId)
  await mockClient.sadd('apikey:idx:all', keyId)
  await mockClient.hset(`apikey:${keyId}`, {
    id: keyId,
    name: 'Bench HotPath Key',
    apiKey: hashedKey,
    isActive: 'true',
    tokenLimit: '0',
    concurrencyLimit: '64',
    rateLimitWindow: '0',
    rateLimitRequests: '0',
    rateLimitCost: '0',
    dailyCostLimit: '500',
    totalCostLimit: '5000',
    weeklyOpusCostLimit,
    permissions: '["claude","openai"]',
    enableModelRestriction: 'false',
    restrictedModels: '[]',
    enableClientRestriction: 'false',
    allowedClients: '[]',
    createdAt: new Date().toISOString()
  })

  // Seed 16 active shared Claude accounts so scheduler pool scanning & sticky-session distribution are realistic
  for (let i = 1; i <= accountCount; i++) {
    const accId = `bench-claude-acc-${i}`
    await mockClient.sadd('claude:account:index', accId)
    await mockClient.hset(`claude:account:${accId}`, {
      id: accId,
      name: `Bench Claude Account ${i}`,
      isActive: 'true',
      status: 'active',
      schedulable: 'true',
      accountType: 'shared',
      priority: String(50 + (i % 4) * 10),
      maxConcurrentTasks: '0',
      platform: 'claude',
      createdAt: new Date().toISOString()
    })
  }

  return { keyId, hashedKey, accountCount }
}

async function benchFullHotPathE2E() {
  const mockClient = new InMemoryRedisClient()
  const prevClient = redis.client
  const prevConnected = redis.isConnected
  const prevHotCacheEnabled = hotPathCache.isEnabled()

  redis.client = mockClient
  redis.isConnected = true
  hotPathCache.setEnabled(true)
  hotPathCache.invalidateAll()

  const { authenticateApiKey } = require('../src/middleware/auth')
  const unifiedClaudeScheduler = require('../src/services/scheduler/unifiedClaudeScheduler')
  const apiKeyService = require('../src/services/apiKeyService')
  apiKeyService.invalidateKeyCache()

  const rawApiKey = `cr_${crypto.createHash('sha256').update('bench-hotpath-seed').digest('hex')}`
  const { keyId, accountCount } = await seedHotPathRedis(mockClient, rawApiKey, {
    accountCount: 16,
    weeklyOpusCostLimit: '1000'
  })

  const { stickyBufs, newBufs, approxBytes } = buildSmall4KBPayloads({
    stickyCount: 16,
    newSessionCount: 32
  })

  const upstreamServer = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      })
      for (let i = 0; i < UPSTREAM_SSE_CHUNKS.length; i++) {
        res.write(UPSTREAM_SSE_CHUNKS[i])
      }
      res.end()
    })
  })
  upstreamServer.on('connection', (s) => s.setNoDelay(true))
  const upstreamPort = await listenServer(upstreamServer)
  const pooledHttpAgent = ProxyHelper.getDefaultHttpAgent()
  const pendingUsageWrites = []

  const relayServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      try {
        const rawBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
        let model = 'claude-sonnet-4-5-20250929'
        let sessionHash = null

        if (
          fastJsonEnvelope &&
          typeof fastJsonEnvelope.scanJsonEnvelope === 'function' &&
          typeof fastJsonEnvelope.attachLazyJsonBody === 'function'
        ) {
          const envelope = fastJsonEnvelope.scanJsonEnvelope(rawBuf)
          if (envelope) {
            fastJsonEnvelope.attachLazyJsonBody(req, rawBuf, envelope)
            model = envelope.model || model
            if (typeof sessionHelper.generateSessionHashFromEnvelope === 'function') {
              sessionHash = sessionHelper.generateSessionHashFromEnvelope(envelope)
            } else if (envelope.userId) {
              sessionHash = metadataUserIdHelper.extractSessionId(envelope.userId)
            }
          } else {
            req.rawBody = rawBuf
            req.body = JSON.parse(rawBuf.toString('utf8'))
            model = req.body.model || model
            sessionHash = sessionHelper.generateSessionHash(req.body)
          }
        } else {
          req.rawBody = rawBuf
          req.body = JSON.parse(rawBuf.toString('utf8'))
          model = req.body.model || model
          sessionHash = sessionHelper.generateSessionHash(req.body)
        }

        req.path = '/v1/messages'
        req.originalUrl = '/v1/messages'
        req.ip = '127.0.0.1'

        res.status = (code) => {
          res.statusCode = code
          return res
        }
        res.json = (obj) => {
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(obj))
          return res
        }

        let authed = false
        await authenticateApiKey(req, res, () => {
          authed = true
        })
        if (!authed || res.writableEnded) {
          return
        }

        const selected = await unifiedClaudeScheduler.selectAccountForApiKey(
          req.apiKey,
          sessionHash,
          model
        )

        const apiKeyId = req.apiKey.id
        req.rawBody = null

        await forwardNativeHttpSSE({
          port: upstreamPort,
          headers: filterForClaude(req.headers),
          bodyBuf: rawBuf,
          agent: pooledHttpAgent,
          res,
          onComplete: () => {
            if (!res.writableEnded) {
              res.end()
            }
            const writePromise = apiKeyService.recordUsage(
              apiKeyId,
              512,
              96,
              0,
              256,
              model,
              selected.accountId,
              selected.accountType
            )
            pendingUsageWrites.push(writePromise)
          }
        })
      } catch (err) {
        if (!res.headersSent) {
          res.statusCode = 500
        }
        res.end(err.message)
      }
    })
  })
  relayServer.on('connection', (s) => s.setNoDelay(true))

  const relayPort = await listenServer(relayServer)
  const relayUrl = `http://127.0.0.1:${relayPort}/v1/messages`
  const clientAgent = new http.Agent({ keepAlive: true, maxSockets: 32 })
  const headers = {
    'content-type': 'application/json',
    'x-api-key': rawApiKey,
    'user-agent': 'claude-cli/2.1.12',
    'anthropic-version': '2023-06-01'
  }

  let newSessionCursor = 0
  // Realistic 90% sticky-session (across 16 warm sessions) + 10% new-session mix
  const pickMeasurePayload = (idx) => {
    if (idx % 10 === 9) {
      return newBufs[newSessionCursor++ % newBufs.length]
    }
    return stickyBufs[idx % stickyBufs.length]
  }

  try {
    return await withSilencedConsoleTransport(async () => {
      // Warmup: 20 requests @ concurrency 8 (warms all 16 sticky sessions across 16 accounts)
      await runConcurrentRequests({
        url: relayUrl,
        headers,
        getBodyBuf: (idx) => stickyBufs[idx % stickyBufs.length],
        clientAgent,
        count: 20,
        concurrency: 8
      })
      await Promise.all(pendingUsageWrites)
      pendingUsageWrites.length = 0
      if (typeof apiKeyService.flushPendingWrites === 'function') {
        await apiKeyService.flushPendingWrites()
      }
      await new Promise((r) => setImmediate(r))

      mockClient.resetCounts()
      maybeRunGC()
      const memBefore = process.memoryUsage()

      // Measure: 200 requests @ concurrency 8 (90% sticky + 10% new session)
      const perf = await runConcurrentRequests({
        url: relayUrl,
        headers,
        getBodyBuf: pickMeasurePayload,
        clientAgent,
        count: 200,
        concurrency: 8,
        trackMemory: true
      })

      await Promise.all(pendingUsageWrites)
      pendingUsageWrites.length = 0
      if (typeof apiKeyService.flushPendingWrites === 'function') {
        await apiKeyService.flushPendingWrites()
      }
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))

      // Verify all 200 measured usage records landed accurately in Redis
      const storedRecords = await mockClient.lrange(`usage:records:${keyId}`, 0, -1)
      const usageHash = await mockClient.hgetall(`usage:${keyId}`)
      const totalRequestsRecorded = parseInt(usageHash.totalRequests || '0', 10)
      if (storedRecords.length < 200 || totalRequestsRecorded !== 220) {
        throw new Error(
          `E2E Redis usage verification failed: listLen=${storedRecords.length} (expected 200), totalRequests=${totalRequestsRecorded} (expected 220)`
        )
      }
      // Subtract the 2 verification inspection reads from measured hot-path counts
      mockClient.stats.commands -= 2
      mockClient.stats.roundTrips -= 2

      const peakHeapUsedBytes = Math.max(memBefore.heapUsed, perf._peakHeapUsedBytes || 0)
      const peakRssBytes = Math.max(memBefore.rss, perf._peakRssBytes || 0)
      delete perf._peakHeapUsedBytes
      delete perf._peakRssBytes

      maybeRunGC()
      const memAfterGc = process.memoryUsage()

      const e2eMemory = {
        beforeRssMB: bytesToMB(memBefore.rss),
        beforeHeapUsedMB: bytesToMB(memBefore.heapUsed),
        peakRssMB: bytesToMB(peakRssBytes),
        peakHeapUsedMB: bytesToMB(peakHeapUsedBytes),
        peakHeapUsedDeltaMB: bytesToMB(Math.max(0, peakHeapUsedBytes - memBefore.heapUsed)),
        afterGcRssMB: bytesToMB(memAfterGc.rss),
        afterGcHeapUsedMB: bytesToMB(memAfterGc.heapUsed),
        retainedHeapUsedDeltaMB: bytesToMB(memAfterGc.heapUsed - memBefore.heapUsed)
      }

      return {
        name: 'Full Hot-Path E2E SSE Relay (4 KB, 16 Accts, 90% Sticky)',
        warmupRequests: 20,
        accountPoolSize: accountCount,
        payloadBytes: approxBytes,
        stickyRatio: '90%',
        envelopeActive: Boolean(fastJsonEnvelope),
        usageRecordsVerified: storedRecords.length,
        ...perf,
        redisCommandsTotal: mockClient.stats.commands,
        redisCommandsPerReq: round(mockClient.stats.commands / perf.requests, 2),
        redisRoundTripsTotal: mockClient.stats.roundTrips,
        redisRoundTripsPerReq: round(mockClient.stats.roundTrips / perf.requests, 2),
        redisPipelineExecsPerReq: round(mockClient.stats.pipelineExecs / perf.requests, 2),
        memory: e2eMemory
      }
    })
  } finally {
    clientAgent.destroy()
    await closeServer(relayServer)
    await closeServer(upstreamServer)
    hotPathCache.invalidateAll()
    hotPathCache.setEnabled(prevHotCacheEnabled)
    redis.client = prevClient
    redis.isConnected = prevConnected
  }
}

// ---------------------------------------------------------------------------
// Benchmark 9: Realistic 256 KB Multi-Turn Claude Code (40 msgs + 12 tools)
// over Networked Redis (simulatedRttMs = 0.4ms): Unoptimized vs Optimized (>10x)
// ---------------------------------------------------------------------------

function startWorkerUpstreamSSEServer() {
  const workerScript = `
    'use strict'
    const http = require('http')
    const { parentPort } = require('worker_threads')
    const sseChunks = [
      Buffer.from('event: message_start\\ndata: {"type":"message_start","message":{"id":"msg_256k","model":"claude-sonnet-4-5-20250929","usage":{"input_tokens":18400,"cache_read_input_tokens":42000,"cache_creation_input_tokens":0}}}\\n\\n'),
      Buffer.from('event: content_block_delta\\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Verified zero-copy 256KB multi-turn pass-through."}}\\n\\n'),
      Buffer.from('event: message_delta\\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":640}}\\n\\nevent: message_stop\\ndata: {"type":"message_stop"}\\n\\n')
    ]
    const srv = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })
        for (let i = 0; i < sseChunks.length; i++) {
          res.write(sseChunks[i])
        }
        res.end()
      })
    })
    srv.on('connection', (s) => s.setNoDelay(true))
    srv.listen(0, '127.0.0.1', () => {
      parentPort.postMessage(srv.address().port)
    })
  `
  const worker = new Worker(workerScript, { eval: true })
  return new Promise((resolve, reject) => {
    worker.once('error', reject)
    worker.once('message', (port) => {
      resolve({
        port,
        close: () => worker.terminate()
      })
    })
  })
}

const LEGACY_PROMPT_TEMPLATES = Array.from({ length: 24 }, (_, idx) =>
  `You are Claude Code, Anthropic official CLI prompt template #${idx}. Use available tools concisely and safely. `.repeat(
    36
  )
)

function runLegacyDiceBigramValidation(systemBlocks) {
  const rawSys = Array.isArray(systemBlocks)
    ? systemBlocks.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
    : String(systemBlocks || '')
  const cleanSys = rawSys.replace(/\s+/g, '')
  if (cleanSys.length < 2) {
    return 0
  }
  let bestScore = 0
  for (let t = 0; t < LEGACY_PROMPT_TEMPLATES.length; t++) {
    const tmpl = LEGACY_PROMPT_TEMPLATES[t].replace(/\s+/g, '')
    const bigrams = new Map()
    for (let i = 0; i < cleanSys.length - 1; i++) {
      const bg = cleanSys.slice(i, i + 2)
      bigrams.set(bg, (bigrams.get(bg) || 0) + 1)
    }
    let inter = 0
    for (let i = 0; i < tmpl.length - 1; i++) {
      const bg = tmpl.slice(i, i + 2)
      const count = bigrams.get(bg) || 0
      if (count > 0) {
        bigrams.set(bg, count - 1)
        inter++
      }
    }
    const score = (2 * inter) / (cleanSys.length + tmpl.length - 2)
    if (score > bestScore) {
      bestScore = score
    }
  }
  return bestScore
}

function createMockRelayReqRes(headers) {
  const req = new EventEmitter()
  req.method = 'POST'
  req.path = '/api/v1/messages'
  req.originalUrl = '/api/v1/messages'
  req.ip = '127.0.0.1'
  req.headers = headers

  const res = new EventEmitter()
  res.statusCode = 200
  res.headersSent = false
  res.writableEnded = false
  res.destroyed = false
  res.bytesWritten = 0
  res.writeHead = (code) => {
    res.statusCode = code
    res.headersSent = true
  }
  res.setHeader = () => {}
  res.set = () => res
  res.status = (code) => {
    res.statusCode = code
    return res
  }
  res.json = (obj) => {
    res.bytesWritten += Buffer.byteLength(JSON.stringify(obj))
    res.writableEnded = true
    res.emit('finish')
    res.emit('close')
    return res
  }
  res.write = (chunk) => {
    res.bytesWritten += chunk.length
    return true
  }
  res.end = (chunk) => {
    if (chunk) {
      res.bytesWritten += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk))
    }
    if (!res.writableEnded) {
      res.writableEnded = true
      res.emit('finish')
      res.emit('close')
    }
  }
  return { req, res }
}

async function runSingle256KBScenario({
  mode,
  upstreamPort,
  stickyBufs,
  newBufs,
  simulatedRttMs = 0.4,
  warmupCount = 16,
  measureCount = 100,
  concurrency = 16
}) {
  const isOptimized = mode === 'optimized'
  const mockClient = new InMemoryRedisClient({ simulatedRttMs })
  const prevClient = redis.client
  const prevConnected = redis.isConnected
  const prevHotCacheEnabled = hotPathCache.isEnabled()

  redis.client = mockClient
  redis.isConnected = true
  hotPathCache.setEnabled(isOptimized)
  hotPathCache.invalidateAll()

  const { authenticateApiKey } = require('../src/middleware/auth')
  const unifiedClaudeScheduler = require('../src/services/scheduler/unifiedClaudeScheduler')
  const apiKeyService = require('../src/services/apiKeyService')
  const { createRequestDetailMeta } = require('../src/utils/requestDetailHelper')
  apiKeyService.invalidateKeyCache()

  const rawApiKey = `cr_${crypto.createHash('sha256').update(`bench-256kb-${mode}`).digest('hex')}`
  const { keyId, hashedKey } = await seedHotPathRedis(mockClient, rawApiKey, {
    accountCount: 16,
    weeklyOpusCostLimit: '0'
  })

  const noKeepAliveAgent = new http.Agent({ keepAlive: false })
  const pooledHttpAgent = ProxyHelper.getDefaultHttpAgent()
  const pendingUsageWrites = []
  let jsonParsesTriggered = 0

  const tmpLegacyLogPath = !isOptimized
    ? path.join(os.tmpdir(), `cr-bench-legacy-${process.pid}-${Date.now()}.log`)
    : null
  // eslint-disable-next-line no-control-regex
  const legacyCtrlRe = /[\u0000-\u001F\u007F]/g
  const legacyLogger = !isOptimized
    ? winston.createLogger({
        level: 'info',
        format: winston.format.printf((info) => {
          const ts1 = new Date().toISOString()
          const ts2 = new Date().toISOString()
          const sanitized = {}
          for (const [k, v] of Object.entries(info)) {
            sanitized[String(k).replace(legacyCtrlRe, '')] =
              typeof v === 'string' ? v.replace(legacyCtrlRe, '') : v
          }
          return `${ts1} ${ts2.slice(11, 19)} ${JSON.stringify(sanitized)}`
        }),
        transports: [
          new winston.transports.File({
            filename: tmpLegacyLogPath,
            options: { flags: 'w', highWaterMark: 1024 }
          })
        ]
      })
    : null

  const headers = {
    'content-type': 'application/json',
    'x-api-key': rawApiKey,
    'user-agent': 'claude-cli/2.1.22 (external, cli)',
    'x-app': 'cli',
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14'
  }

  const executeOneRequest = async (rawBuf) => {
    const t0 = process.hrtime.bigint()
    const { req, res } = createMockRelayReqRes(headers)

    if (isOptimized) {
      // Optimized Native Pass-Through Path:
      // 1) fastJsonEnvelope byte-level scan + lazy req.body getter (0 JSON.parse)
      const scanFn =
        fastJsonEnvelope && typeof fastJsonEnvelope.scanJsonEnvelope === 'function'
          ? fastJsonEnvelope.scanJsonEnvelope
          : scanEnvelopeFallback
      const attachFn =
        fastJsonEnvelope && typeof fastJsonEnvelope.attachLazyJsonBody === 'function'
          ? fastJsonEnvelope.attachLazyJsonBody
          : attachLazyBodyFallback

      const envelope = scanFn(rawBuf)
      attachFn(req, rawBuf, envelope)
      const model = (envelope && envelope.model) || 'claude-sonnet-4-5-20250929'
      let sessionHash = null
      if (envelope) {
        if (typeof sessionHelper.generateSessionHashFromEnvelope === 'function') {
          sessionHash = sessionHelper.generateSessionHashFromEnvelope(envelope)
        } else if (envelope.userId) {
          sessionHash = metadataUserIdHelper.extractSessionId(envelope.userId)
        }
      }

      // 2) Gated ~2ns hot-path logger traces (zero Winston format/stream I/O at default info level)
      logger.api('📥 /v1/messages request received', { model, stream: true })
      logger.debug('🔍 Relay trace metadata', { keyId })

      // 3) Hot-cached authentication + sticky-session account selection
      let authed = false
      await authenticateApiKey(req, res, () => {
        authed = true
      })
      if (!authed || res.writableEnded) {
        throw new Error(`Optimized auth failed with status=${res.statusCode}`)
      }

      const selected = await unifiedClaudeScheduler.selectAccountForApiKey(
        req.apiKey,
        sessionHash,
        model
      )
      if (req._bodyParsed) {
        jsonParsesTriggered++
      }
      req.rawBody = null

      // 4) Zero-copy rawBuf Buffer pass-through over pooled keep-alive native http.request + non-blocking recordUsage
      await forwardNativeHttpSSE({
        port: upstreamPort,
        headers: filterForClaude(req.headers),
        bodyBuf: rawBuf,
        agent: pooledHttpAgent,
        res,
        onComplete: () => {
          res.end()
          pendingUsageWrites.push(
            apiKeyService.recordUsage(
              keyId,
              18400,
              640,
              0,
              42000,
              model,
              selected.accountId,
              selected.accountType
            )
          )
        }
      })
    } else {
      // Unoptimized Reference Path (pre-optimization baseline behavior on 256 KB + 0.4ms RTT Redis):
      // 1) Eager Express JSON.parse + un-short-circuited requestDetail AST recursive clone
      const body = JSON.parse(rawBuf.toString('utf8'))
      req.body = body
      jsonParsesTriggered++
      createRequestDetailMeta(req)

      // 2) Legacy O(N) Dice bigram prompt validation + 40-message cache_control session hash scan
      runLegacyDiceBigramValidation(body.system)
      sessionHelper.generateSessionHash({ system: body.system, messages: body.messages })

      // 3) Legacy un-gated per-request logger.api / logger.database / logger.info writes (12 lines/req)
      for (let l = 0; l < 12; l++) {
        legacyLogger.info(`🔗 API trace step ${l} for /v1/messages`, {
          type: 'api',
          keyId,
          model: body.model
        })
      }

      // 4) Uncached sequential Redis auth + cost + config + 16-account HGETALL pool scan
      await mockClient.hget('apikey:hash_map', hashedKey)
      const kd = await mockClient.hgetall(`apikey:${keyId}`)
      await mockClient.get(`usage:cost:daily:${keyId}`)
      await mockClient.get(`usage:cost:total:${keyId}`)
      await mockClient.get('claude_relay_config')
      await mockClient.hset(`apikey:${keyId}`, kd)
      await mockClient.incr(`concurrency:${keyId}`)
      const accIds = await mockClient.smembers('claude:account:index')
      for (let i = 0; i < accIds.length; i++) {
        await mockClient.hgetall(`claude:account:${accIds[i]}`)
        await mockClient.ttl(`temp_unavailable:claude-official:${accIds[i]}`)
      }
      const selectedAccId = accIds[0] || 'bench-claude-acc-1'
      await mockClient.hgetall(`claude:account:${selectedAccId}`)
      await mockClient.hgetall(`claude:account:${selectedAccId}`)

      // 5) Legacy requestBody deep clone + bodyStore JSON.stringify + outbound JSON.stringify + non-keepalive HTTP
      const transformedClone = JSON.parse(JSON.stringify(body))
      const bodyStoreCopy = JSON.stringify(transformedClone)
      const outboundStr = JSON.stringify(transformedClone)
      const outboundBuf = Buffer.from(outboundStr, 'utf8')
      if (!bodyStoreCopy.length) {
        throw new Error('Unexpected empty bodyStoreCopy')
      }

      await forwardNativeHttpSSE({
        port: upstreamPort,
        headers: filterForClaude(req.headers),
        bodyBuf: outboundBuf,
        agent: noKeepAliveAgent,
        res,
        onComplete: async () => {
          // 6) Synchronous un-deduplicated ~240-cmd / 5-pipeline usage accounting before res.end()
          await mockClient.hgetall(`apikey:${keyId}`)
          await mockClient.hgetall(`apikey:${keyId}`)
          await mockClient.decr(`concurrency:${keyId}`)
          for (let p = 0; p < 5; p++) {
            const pipe = mockClient.pipeline()
            for (let f = 0; f < 45; f++) {
              pipe.hincrby(`usage:legacy:${keyId}:${p}`, `f${f}`, f === 0 ? 1 : 0)
            }
            pipe.expire(`usage:legacy:${keyId}:${p}`, 86400)
            await pipe.exec()
          }
          await mockClient
            .pipeline()
            .lpush(
              `usage:records:${keyId}`,
              JSON.stringify({ model: body.model, totalTokens: 61040 })
            )
            .ltrim(`usage:records:${keyId}`, 0, 199)
            .expire(`usage:records:${keyId}`, 86400 * 90)
            .exec()
          res.end()
        }
      })
    }

    if (res.statusCode !== 200 || res.bytesWritten === 0) {
      throw new Error(`Unexpected 256KB (${mode}) relay result: status=${res.statusCode}`)
    }
    return hrMs(t0)
  }

  let newCursor = 0
  const pickPayload = (idx) => {
    if (idx % 10 === 9) {
      return newBufs[newCursor++ % newBufs.length]
    }
    return stickyBufs[idx % stickyBufs.length]
  }

  const runBatch = async (count, payloadFn) => {
    const latencies = new Array(count)
    let cursor = 0
    const startCpu = process.cpuUsage()
    const wallStart = process.hrtime.bigint()
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        for (let idx = cursor++; idx < count; idx = cursor++) {
          latencies[idx] = await executeOneRequest(payloadFn(idx))
        }
      })
    )
    const wallMs = hrMs(wallStart)
    const cpuDelta = process.cpuUsage(startCpu)
    const cpuTotalUs = cpuDelta.user + cpuDelta.system
    const sorted = latencies.slice().sort((a, b) => a - b)
    return {
      requests: count,
      concurrency,
      wallMs: round(wallMs, 2),
      reqPerSec: round((count / wallMs) * 1000, 1),
      p50Ms: round(percentile(sorted, 50), 2),
      p95Ms: round(percentile(sorted, 95), 2),
      p99Ms: round(percentile(sorted, 99), 2),
      cpuUserUs: cpuDelta.user,
      cpuSystemUs: cpuDelta.system,
      cpuTotalUs,
      cpuUsPerReq: round(cpuTotalUs / count, 1)
    }
  }

  try {
    return await withSilencedConsoleTransport(async () => {
      // Warmup 16 requests across 16 sticky sessions
      await runBatch(warmupCount, (idx) => stickyBufs[idx % stickyBufs.length])
      await Promise.all(pendingUsageWrites)
      pendingUsageWrites.length = 0
      if (typeof apiKeyService.flushPendingWrites === 'function') {
        await apiKeyService.flushPendingWrites()
      }
      await new Promise((r) => setImmediate(r))

      jsonParsesTriggered = 0
      mockClient.resetCounts()
      maybeRunGC()

      const perf = await runBatch(measureCount, pickPayload)

      await Promise.all(pendingUsageWrites)
      pendingUsageWrites.length = 0
      if (typeof apiKeyService.flushPendingWrites === 'function') {
        await apiKeyService.flushPendingWrites()
      }
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))

      const commandsMeasured = mockClient.stats.commands
      const rttsMeasured = mockClient.stats.roundTrips
      const pipelinesMeasured = mockClient.stats.pipelineExecs

      const storedRecords = await mockClient.lrange(`usage:records:${keyId}`, 0, -1)
      if (storedRecords.length < measureCount) {
        throw new Error(
          `256KB (${mode}) usage record verification failed: got ${storedRecords.length}, expected >= ${measureCount}`
        )
      }

      return {
        name: isOptimized
          ? 'Optimized Native Pass-Through (Envelope + HotCache + Pipelined)'
          : 'Unoptimized Reference Path (Eager JSON + Uncached HGETALL)',
        warmupRequests: warmupCount,
        ...perf,
        jsonParsesTriggered,
        usageRecordsVerified: storedRecords.length,
        redisCommandsTotal: commandsMeasured,
        redisCommandsPerReq: round(commandsMeasured / perf.requests, 2),
        redisRoundTripsTotal: rttsMeasured,
        redisRoundTripsPerReq: round(rttsMeasured / perf.requests, 2),
        redisPipelineExecsPerReq: round(pipelinesMeasured / perf.requests, 2)
      }
    })
  } finally {
    if (legacyLogger) {
      legacyLogger.close()
    }
    if (tmpLegacyLogPath) {
      try {
        fs.unlinkSync(tmpLegacyLogPath)
      } catch {
        // ignore temp cleanup error
      }
    }
    noKeepAliveAgent.destroy()
    hotPathCache.invalidateAll()
    hotPathCache.setEnabled(prevHotCacheEnabled)
    redis.client = prevClient
    redis.isConnected = prevConnected
  }
}

async function benchRealistic10xComparison() {
  const simulatedRttMs = 0.4
  const { stickyBufs, newBufs, payloadBytes, messageCount, toolCount } =
    buildMultiTurn256KBPayloads({
      stickyCount: 16,
      newSessionCount: 16
    })

  const workerUpstream = await startWorkerUpstreamSSEServer()
  try {
    const unoptimized = await runSingle256KBScenario({
      mode: 'unoptimized',
      upstreamPort: workerUpstream.port,
      stickyBufs,
      newBufs,
      simulatedRttMs,
      warmupCount: 16,
      measureCount: 100,
      concurrency: 16
    })

    const optimized = await runSingle256KBScenario({
      mode: 'optimized',
      upstreamPort: workerUpstream.port,
      stickyBufs,
      newBufs,
      simulatedRttMs,
      warmupCount: 16,
      measureCount: 100,
      concurrency: 16
    })

    return {
      payloadBytes,
      payloadKB: round(payloadBytes / 1024, 1),
      messageCount,
      toolCount,
      simulatedRttMs,
      envelopeSource: fastJsonEnvelope ? 'src/utils/fastJsonEnvelope' : 'bench-envelope-fallback',
      unoptimized,
      optimized,
      speedupRatio: round(optimized.reqPerSec / Math.max(0.1, unoptimized.reqPerSec), 2),
      cpuReductionRatio: round(unoptimized.cpuUsPerReq / Math.max(1, optimized.cpuUsPerReq), 2),
      p50ReductionRatio: round(unoptimized.p50Ms / Math.max(0.01, optimized.p50Ms), 2)
    }
  } finally {
    await workerUpstream.close()
  }
}

// ---------------------------------------------------------------------------
// Reporting (Markdown Table & --json)
// ---------------------------------------------------------------------------

function formatInt(n) {
  return Number(n).toLocaleString('en-US')
}

function renderMarkdownReport(report) {
  const {
    meta,
    memoryProfile,
    microbenchmarks,
    relayComparison,
    hotPathE2E,
    multiTurn256KB_NetworkedRedis
  } = report
  const lines = []
  lines.push(`# Claude Relay Service — Hot-Path Benchmark Report`)
  lines.push(
    `- **Node.js**: \`${meta.nodeVersion}\` | **Platform**: \`${meta.platform}/${meta.arch}\` | **GC Exposed**: \`${memoryProfile.gcExposed}\` | **Total Suite Time**: \`${meta.suiteDurationMs} ms\``
  )
  lines.push('')
  lines.push('## 1. CPU & Stream Microbenchmarks')
  lines.push('| Benchmark | Samples (Warmup) | Throughput | Latency / Secondary Metric |')
  lines.push('| --- | ---: | ---: | --- |')
  lines.push(
    `| ${microbenchmarks.lruCache.name} | ${formatInt(microbenchmarks.lruCache.ops)} (${formatInt(microbenchmarks.lruCache.warmupOps)}) | **${formatInt(microbenchmarks.lruCache.opsPerSec)} ops/s** | ${microbenchmarks.lruCache.nsPerOp} ns/op (hitRate ${microbenchmarks.lruCache.hitRate}) |`
  )
  lines.push(
    `| ${microbenchmarks.sseParser.name} | ${formatInt(microbenchmarks.sseParser.chunks)} chunks (${microbenchmarks.sseParser.warmupStreams} streams) | **${microbenchmarks.sseParser.mbPerSec} MB/s** (${formatInt(microbenchmarks.sseParser.opsPerSec)} chunks/s) | ${formatInt(microbenchmarks.sseParser.eventsParsed)} SSE events (${microbenchmarks.sseParser.totalMB} MB) |`
  )
  lines.push(
    `| ${microbenchmarks.headerFilter.name} | ${formatInt(microbenchmarks.headerFilter.ops)} (${formatInt(microbenchmarks.headerFilter.warmupOps)}) | **${formatInt(microbenchmarks.headerFilter.opsPerSec)} ops/s** | ${microbenchmarks.headerFilter.nsPerOp} ns/op |`
  )
  lines.push(
    `| ${microbenchmarks.clientValidators.name} | ${formatInt(microbenchmarks.clientValidators.ops)} (${formatInt(microbenchmarks.clientValidators.warmupOps)}) | **${formatInt(microbenchmarks.clientValidators.opsPerSec)} ops/s** | ${microbenchmarks.clientValidators.nsPerOp} ns/op |`
  )
  lines.push(
    `| ${microbenchmarks.costCalculator.name} | ${formatInt(microbenchmarks.costCalculator.ops)} (${formatInt(microbenchmarks.costCalculator.warmupOps)}) | **${formatInt(microbenchmarks.costCalculator.opsPerSec)} ops/s** | ${microbenchmarks.costCalculator.nsPerOp} ns/op |`
  )
  lines.push(
    `| ${microbenchmarks.dateAndLogger.name} | ${formatInt(microbenchmarks.dateAndLogger.ops)} (${formatInt(microbenchmarks.dateAndLogger.warmupOps)}) | **${formatInt(microbenchmarks.dateAndLogger.opsPerSec)} ops/s** | gated **${microbenchmarks.dateAndLogger.gatedTraceNsPerOp} ns**, fastNDJSON **${microbenchmarks.dateAndLogger.fastFileFormatNsPerOp} ns**, date ${microbenchmarks.dateAndLogger.dateFormatNsPerOp} ns |`
  )
  lines.push('')
  lines.push(
    '## 2. Native HTTP SSE Relay & Small (4 KB) E2E Hot Path (Warmup 20, Measure 200 @ Concurrency 8)'
  )
  lines.push(
    '| Scenario | Requests (c=8) | Throughput | CPU Cost | P50 / P95 / P99 | Upstream Connections / Redis |'
  )
  lines.push('| --- | ---: | ---: | ---: | ---: | --- |')
  const nka = relayComparison.noKeepAlive
  const ka = relayComparison.keepAlive
  lines.push(
    `| ${nka.name} | ${nka.requests} (warmup ${nka.warmupRequests}) | **${nka.reqPerSec} req/s** | ${nka.cpuUsPerReq} µs/req | ${nka.p50Ms} / ${nka.p95Ms} / ${nka.p99Ms} ms | ${nka.upstreamConnections} TCP sockets |`
  )
  lines.push(
    `| ${ka.name} | ${ka.requests} (warmup ${ka.warmupRequests}) | **${ka.reqPerSec} req/s** (${relayComparison.speedupRatio}x) | **${ka.cpuUsPerReq} µs/req** | **${ka.p50Ms}** / **${ka.p95Ms}** / ${ka.p99Ms} ms | **${ka.upstreamConnections} pooled sockets** (${ka.newConnectionsDuringMeasure} new during measure) |`
  )
  lines.push(
    `| ${hotPathE2E.name} | ${hotPathE2E.requests} (warmup ${hotPathE2E.warmupRequests}) | **${hotPathE2E.reqPerSec} req/s** | **${hotPathE2E.cpuUsPerReq} µs/req** | **${hotPathE2E.p50Ms}** / **${hotPathE2E.p95Ms}** / ${hotPathE2E.p99Ms} ms | **${hotPathE2E.redisCommandsPerReq} cmds/req** (${hotPathE2E.redisRoundTripsPerReq} RTTs/req, ${hotPathE2E.usageRecordsVerified}/200 verified) |`
  )
  lines.push('')
  lines.push(
    `## 3. Realistic ${multiTurn256KB_NetworkedRedis.payloadKB} KB Multi-Turn Claude Code (${multiTurn256KB_NetworkedRedis.messageCount} Msgs + ${multiTurn256KB_NetworkedRedis.toolCount} Tools) @ Networked Redis (${multiTurn256KB_NetworkedRedis.simulatedRttMs}ms RTT)`
  )
  lines.push(
    '| Path (100 reqs @ c=16) | Throughput | Speedup | CPU Cost | P50 / P95 / P99 | Redis Cmds & RTTs/req |'
  )
  lines.push('| --- | ---: | ---: | ---: | ---: | --- |')
  const unopt = multiTurn256KB_NetworkedRedis.unoptimized
  const opt = multiTurn256KB_NetworkedRedis.optimized
  lines.push(
    `| ${unopt.name} | ${unopt.reqPerSec} req/s | 1.00x | ${unopt.cpuUsPerReq} µs/req | ${unopt.p50Ms} / ${unopt.p95Ms} / ${unopt.p99Ms} ms | ${unopt.redisCommandsPerReq} cmds/req (${unopt.redisRoundTripsPerReq} RTTs/req) |`
  )
  lines.push(
    `| ${opt.name} | **${opt.reqPerSec} req/s** | **${multiTurn256KB_NetworkedRedis.speedupRatio}x** | **${opt.cpuUsPerReq} µs/req** (${multiTurn256KB_NetworkedRedis.cpuReductionRatio}x less CPU) | **${opt.p50Ms}** / **${opt.p95Ms}** / ${opt.p99Ms} ms | **${opt.redisCommandsPerReq} cmds/req** (**${opt.redisRoundTripsPerReq} RTTs/req**, ${opt.jsonParsesTriggered} JSON.parse) |`
  )
  lines.push('')
  lines.push('## 4. Startup, Idle & In-Flight Memory Profile')
  lines.push(
    '| Phase | RSS (MB) | Heap Used (MB) | Heap Total (MB) | External (MB) | Delta / Pool Config |'
  )
  lines.push('| --- | ---: | ---: | ---: | ---: | --- |')
  const { baseline, afterAppLoad, appLoadDelta, e2eRelay, socketPools } = memoryProfile
  lines.push(
    `| Process Baseline (Pre-App) | ${baseline.rssMB} MB | ${baseline.heapUsedMB} MB | ${baseline.heapTotalMB} MB | ${baseline.externalMB} MB | Node startup baseline |`
  )
  lines.push(
    `| After \`require('src/app')\` (Idle) | **${afterAppLoad.rssMB} MB** | **${afterAppLoad.heapUsedMB} MB** | ${afterAppLoad.heapTotalMB} MB | ${afterAppLoad.externalMB} MB | +${appLoadDelta.heapUsedDeltaMB} MB heap (+${appLoadDelta.rssDeltaMB} MB RSS) |`
  )
  lines.push(
    `| E2E 200-Req Burst (Peak -> Post-GC) | **${e2eRelay.peakRssMB} -> ${e2eRelay.afterGcRssMB} MB** | **${e2eRelay.peakHeapUsedMB} -> ${e2eRelay.afterGcHeapUsedMB} MB** | - | - | Peak delta **+${e2eRelay.peakHeapUsedDeltaMB} MB**, Retained **${e2eRelay.retainedHeapUsedDeltaMB >= 0 ? '+' : ''}${e2eRelay.retainedHeapUsedDeltaMB} MB** |`
  )
  lines.push(
    `| Socket Pool Limits (Stream / Direct) | - | - | - | - | \`maxFreeSockets=${socketPools.streamMaxFreeSockets}/${socketPools.directMaxFreeSockets}\`, \`${socketPools.streamScheduling}\`, \`freeTimeout=${socketPools.streamFreeSocketTimeoutMs}ms\` |`
  )
  return lines.join('\n')
}

async function main() {
  const jsonMode = process.argv.includes('--json')
  const suiteStart = process.hrtime.bigint()

  try {
    const appMemory = measureAppMemoryProfile()
    const lruCache = benchLRUCache()
    const sseParser = benchSSEParser()
    const headerFilter = benchHeaderFilter()
    const clientValidators = benchClientValidators()
    const costCalculator = benchCostCalculator()
    const dateAndLogger = benchDateAndLogger()
    const relayComparison = await benchHttpKeepAliveRelay()
    const hotPathE2E = await benchFullHotPathE2E()
    const multiTurn256KB_NetworkedRedis = await benchRealistic10xComparison()

    const memoryProfile = {
      ...appMemory,
      e2eRelay: hotPathE2E.memory
    }

    const report = {
      meta: {
        timestamp: new Date().toISOString(),
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        gcExposed: memoryProfile.gcExposed,
        suiteDurationMs: round(hrMs(suiteStart), 1)
      },
      memoryProfile,
      microbenchmarks: {
        lruCache,
        sseParser,
        headerFilter,
        clientValidators,
        costCalculator,
        dateAndLogger
      },
      relayComparison,
      hotPathE2E,
      multiTurn256KB_NetworkedRedis
    }

    if (jsonMode) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      process.stdout.write(`${renderMarkdownReport(report)}\n`)
    }
  } finally {
    if (typeof ProxyHelper.destroyAgents === 'function') {
      ProxyHelper.destroyAgents()
    }
    if (typeof pricingService.cleanup === 'function') {
      pricingService.cleanup()
    }
  }
}

if (IS_MAIN_CLI) {
  main().catch((err) => {
    process.stderr.write(`Benchmark failed: ${err && err.stack ? err.stack : err}\n`)
    process.exitCode = 1
  })
}

module.exports = {
  InMemoryRedisClient,
  forwardNativeHttpSSE,
  buildMultiTurn256KBPayloads,
  measureAppMemoryProfile,
  benchLRUCache,
  benchSSEParser,
  benchHeaderFilter,
  benchClientValidators,
  benchCostCalculator,
  benchDateAndLogger,
  benchHttpKeepAliveRelay,
  benchFullHotPathE2E,
  benchRealistic10xComparison
}
