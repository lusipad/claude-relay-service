#!/usr/bin/env node
/**
 * Self-Contained Reproducible Hot-Path Benchmark Suite (`scripts/bench-hotpath.js`)
 *
 * Runs deterministically in <15s on Windows/Linux/macOS with NO external Redis daemon:
 *   node scripts/bench-hotpath.js          # Crisp Markdown summary table
 *   node scripts/bench-hotpath.js --json   # Machine-readable JSON report for before/after diffs
 *
 * Benchmarks:
 *   1. LRUCache throughput (100,000 mixed get/set ops with hits, updates & evictions)
 *   2. SSEParser / stream chunk parsing throughput (MB/s & chunks/sec across fragmented Claude & OpenAI SSE)
 *   3. headerFilter request header filtering throughput (ops/sec across Claude & OpenAI header filters)
 *   4. ClientValidators pure protocol/header validation throughput (ops/sec & ns/op across ClaudeCode & CodexCli)
 *   5. pricingService / costCalculator cost calculation throughput (ops/sec across Claude & OpenAI models)
 *   6. dateHelper + logger.safeStringify hot-path formatting & serialization throughput (100,000 ops)
 *   7. Local HTTP SSE relay Keep-Alive vs Non-Keep-Alive throughput, P50/P95 latency & CPU µs/req
 *   8. Full Hot-Path E2E SSE Relay (Auth + Account Scheduler + Header Filter + Upstream SSE + Usage Recording)
 *      with CPU µs/req, Redis commands/req & RTTs/req, and Startup / In-Flight Heap & RSS memory profiling
 */

'use strict'

const STARTUP_BASELINE_MEMORY_RAW = process.memoryUsage()

process.env.NODE_ENV = process.env.BENCH_NODE_ENV || 'production'
process.env.LOG_LEVEL = 'error'

// Auto-unref background service cleanup timers so the benchmark exits cleanly without hanging
const _realSetInterval = global.setInterval
global.setInterval = function patchedSetInterval(...args) {
  const timer = _realSetInterval.apply(this, args)
  if (timer && typeof timer.unref === 'function') {
    timer.unref()
  }
  return timer
}

const fs = require('fs')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const { EventEmitter } = require('events')
const axios = require('axios')

// Silence logger & winston-daily-rotate-file console.log banner so stdout stays pure for Markdown & --json
const _realConsoleLog = console.log
console.log = (...args) => {
  if (typeof args[0] === 'string' && args[0].includes('New log file created:')) {
    return
  }
  _realConsoleLog(...args)
}
const logger = require('../src/utils/logger')
for (const method of [
  'info',
  'warn',
  'error',
  'debug',
  'api',
  'success',
  'security',
  'database',
  'verbose'
]) {
  if (typeof logger[method] === 'function') {
    logger[method] = () => {}
  }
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
const redis = require('../src/models/redis')

// ---------------------------------------------------------------------------
// In-Memory Command-Counting Redis Harness (ioredis-compatible subset)
// ---------------------------------------------------------------------------

function globToRegExp(pattern) {
  const escaped = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

class InMemoryRedisClient extends EventEmitter {
  constructor() {
    super()
    this.status = 'ready'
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
  'lindex',
  'keys',
  'scan',
  'eval'
]) {
  InMemoryRedisClient.prototype[cmd] = async function redisCmd(...args) {
    return this._execSync(cmd, args, false)
  }
}

// ---------------------------------------------------------------------------
// Helpers: Timing & Percentiles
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
    require('../src/app')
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
  // Realistic interleaved Claude Messages SSE + OpenAI Responses SSE payloads
  // including large multi-chunk JSON tool/thinking deltas and multi-byte UTF-8 text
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
  // Slice into 64-byte network chunks so multi-KB SSE events span ~16 chunks before '\n\n'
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
// Benchmark 6: dateHelper + logger.safeStringify Throughput (100,000 ops)
// ---------------------------------------------------------------------------

function benchDateAndLogger() {
  const safeStringify =
    typeof logger.safeStringify === 'function' ? logger.safeStringify : (v) => JSON.stringify(v)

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

  // Warmup: 10,000 combined calls
  for (let i = 0; i < 10000; i++) {
    sampleEntry.ts = formatDateWithTimezone(undefined, false)
    safeStringify(sampleEntry)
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

  return {
    name: 'DateHelper + Logger safeStringify (100k log entries)',
    ops: totalOps,
    warmupOps: 10000,
    durationMs: round(durationMs, 2),
    opsPerSec: Math.round((totalOps / durationMs) * 1000),
    nsPerOp: round((durationMs * 1e6) / totalOps, 1),
    dateFormatOpsPerSec: Math.round((totalOps / Math.max(0.001, dateDurationMs)) * 1000),
    dateFormatNsPerOp: round((dateDurationMs * 1e6) / totalOps, 1),
    safeStringifyOpsPerSec: Math.round((totalOps / Math.max(0.001, strDurationMs)) * 1000),
    safeStringifyNsPerOp: round((strDurationMs * 1e6) / totalOps, 1),
    checksum: dateChars + jsonChars + combinedChars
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

  const sendOne = () =>
    new Promise((resolve, reject) => {
      const t0 = process.hrtime.bigint()
      const req = http.request(
        url,
        {
          method: 'POST',
          headers: {
            ...headers,
            'content-length': bodyBuf.length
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
      req.end(bodyBuf)
    })

  const workers = Array.from({ length: concurrency }, async () => {
    for (let idx = cursor++; idx < count; idx = cursor++) {
      latencies[idx] = await sendOne()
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
// Benchmark 6: HTTP Keep-Alive vs Non-Keep-Alive Local SSE Relay
// (Warmup 20 reqs, Measure 200 reqs @ concurrency 8)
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
  const upstreamUrl = `http://127.0.0.1:${upstreamPort}/v1/messages`

  const noKeepAliveAgent = new http.Agent({ keepAlive: false })
  const pooledAgentConfig =
    typeof ProxyHelper.getAxiosAgentConfig === 'function'
      ? ProxyHelper.getAxiosAgentConfig(null)
      : {
          httpAgent: new http.Agent({
            keepAlive: true,
            keepAliveMsecs: 30000,
            maxSockets: 256,
            maxFreeSockets: 64,
            scheduling: 'lifo'
          }),
          proxy: false
        }

  let activeAgentMode = 'no-keepalive'
  const relayServer = http.createServer(async (req, res) => {
    const bodyChunks = []
    req.on('data', (c) => bodyChunks.push(c))
    req.on('end', async () => {
      try {
        const filteredHeaders = filterForClaude(req.headers)
        const agentCfg =
          activeAgentMode === 'keepalive'
            ? pooledAgentConfig
            : { httpAgent: noKeepAliveAgent, proxy: false }

        const upstreamRes = await axios({
          method: 'POST',
          url: upstreamUrl,
          headers: filteredHeaders,
          data: Buffer.concat(bodyChunks),
          responseType: 'stream',
          ...agentCfg
        })

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })

        const splitter = SSELineSplitter ? new SSELineSplitter() : null
        let fallbackBuf = ''
        upstreamRes.data.on('data', (chunk) => {
          if (splitter) {
            splitter.push(chunk)
          } else {
            fallbackBuf += chunk.toString('utf8')
            const lines = fallbackBuf.split('\n')
            fallbackBuf = lines.pop() || ''
          }
          res.write(chunk)
        })
        upstreamRes.data.on('end', () => {
          if (splitter) {
            splitter.flush()
          }
          res.end()
        })
      } catch (err) {
        res.statusCode = 502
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
        name: 'Local SSE Relay (Non-Keep-Alive Upstream)',
        ...noKeepAliveStats
      },
      keepAlive: {
        name: 'Local SSE Relay (Keep-Alive Pooled Upstream)',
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
// Benchmark 7: Full Hot-Path E2E Relay (In-Memory Command-Counting Redis)
// Exercises real authenticateApiKey + unifiedClaudeScheduler + SSE Relay + recordUsage
// ---------------------------------------------------------------------------

async function seedHotPathRedis(mockClient, rawApiKey) {
  const apiKeyService = require('../src/services/apiKeyService')
  const hashedKey = apiKeyService._hashApiKey(rawApiKey)
  const keyId = 'bench-key-001'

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
    weeklyOpusCostLimit: '1000',
    permissions: '["claude","openai"]',
    enableModelRestriction: 'false',
    restrictedModels: '[]',
    enableClientRestriction: 'false',
    allowedClients: '[]',
    createdAt: new Date().toISOString()
  })

  // Seed 8 active shared Claude accounts so scheduler pool scanning & status checks are realistic
  for (let i = 1; i <= 8; i++) {
    const accId = `bench-claude-acc-${i}`
    await mockClient.sadd('claude:account:index', accId)
    await mockClient.hset(`claude:account:${accId}`, {
      id: accId,
      name: `Bench Claude Account ${i}`,
      isActive: 'true',
      status: 'active',
      schedulable: 'true',
      accountType: 'shared',
      priority: String(50 + (i % 3) * 10),
      maxConcurrentTasks: '0',
      platform: 'claude',
      createdAt: new Date().toISOString()
    })
  }

  return { keyId, hashedKey }
}

async function benchFullHotPathE2E() {
  const mockClient = new InMemoryRedisClient()
  const prevClient = redis.client
  const prevConnected = redis.isConnected
  redis.client = mockClient
  redis.isConnected = true

  const rawApiKey = `cr_${crypto.createHash('sha256').update('bench-hotpath-seed').digest('hex')}`
  await seedHotPathRedis(mockClient, rawApiKey)

  const { authenticateApiKey } = require('../src/middleware/auth')
  const unifiedClaudeScheduler = require('../src/services/scheduler/unifiedClaudeScheduler')
  const apiKeyService = require('../src/services/apiKeyService')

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
  const upstreamUrl = `http://127.0.0.1:${upstreamPort}/v1/messages`

  // Uses ProxyHelper.getAxiosAgentConfig when available (post-optimization), or default axios on baseline
  const relayServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      try {
        const rawBuf = Buffer.concat(chunks)
        req.body = JSON.parse(rawBuf.toString('utf8'))
        req.path = '/v1/messages'
        req.originalUrl = '/v1/messages'
        req.ip = '127.0.0.1'

        // Adapt Node ServerResponse with Express-compatible helpers used by authenticateApiKey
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

        await unifiedClaudeScheduler.selectAccountForApiKey(
          req.apiKey,
          null,
          req.body.model || 'claude-sonnet-4-5-20250929'
        )

        const agentCfg =
          typeof ProxyHelper.getAxiosAgentConfig === 'function'
            ? ProxyHelper.getAxiosAgentConfig(null)
            : {}

        const upstreamRes = await axios({
          method: 'POST',
          url: upstreamUrl,
          headers: filterForClaude(req.headers),
          data: rawBuf,
          responseType: 'stream',
          ...agentCfg
        })

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })

        upstreamRes.data.on('data', (chunk) => {
          res.write(chunk)
        })
        upstreamRes.data.on('end', async () => {
          await apiKeyService.recordUsage(
            req.apiKey.id,
            512,
            96,
            0,
            256,
            'claude-sonnet-4-5-20250929',
            'bench-claude-acc-1'
          )
          res.end()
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
  const bodyBuf = Buffer.from(
    JSON.stringify({
      model: 'claude-sonnet-4-5-20250929',
      stream: true,
      messages: [{ role: 'user', content: 'Hot-path end-to-end benchmark' }]
    })
  )
  const headers = {
    'content-type': 'application/json',
    'x-api-key': rawApiKey,
    'user-agent': 'claude-cli/2.1.12',
    'anthropic-version': '2023-06-01'
  }

  try {
    // Warmup: 20 requests @ concurrency 8
    await runConcurrentRequests({
      url: relayUrl,
      headers,
      bodyBuf,
      clientAgent,
      count: 20,
      concurrency: 8
    })

    mockClient.resetCounts()
    maybeRunGC()
    const memBefore = process.memoryUsage()

    // Measure: 200 requests @ concurrency 8 with in-flight heap & CPU tracking
    const perf = await runConcurrentRequests({
      url: relayUrl,
      headers,
      bodyBuf,
      clientAgent,
      count: 200,
      concurrency: 8,
      trackMemory: true
    })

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
      name: 'Full Hot-Path E2E SSE Relay (Auth + Scheduler + Usage)',
      warmupRequests: 20,
      ...perf,
      redisCommandsTotal: mockClient.stats.commands,
      redisCommandsPerReq: round(mockClient.stats.commands / perf.requests, 2),
      redisRoundTripsTotal: mockClient.stats.roundTrips,
      redisRoundTripsPerReq: round(mockClient.stats.roundTrips / perf.requests, 2),
      redisPipelineExecsPerReq: round(mockClient.stats.pipelineExecs / perf.requests, 2),
      memory: e2eMemory
    }
  } finally {
    clientAgent.destroy()
    await closeServer(relayServer)
    await closeServer(upstreamServer)
    redis.client = prevClient
    redis.isConnected = prevConnected
  }
}

// ---------------------------------------------------------------------------
// Reporting (Markdown Table & --json)
// ---------------------------------------------------------------------------

function formatInt(n) {
  return Number(n).toLocaleString('en-US')
}

function renderMarkdownReport(report) {
  const { meta, memoryProfile, microbenchmarks, relayComparison, hotPathE2E } = report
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
    `| ${microbenchmarks.dateAndLogger.name} | ${formatInt(microbenchmarks.dateAndLogger.ops)} (${formatInt(microbenchmarks.dateAndLogger.warmupOps)}) | **${formatInt(microbenchmarks.dateAndLogger.opsPerSec)} ops/s** | **${microbenchmarks.dateAndLogger.nsPerOp} ns/op** (date ${microbenchmarks.dateAndLogger.dateFormatNsPerOp} ns, stringify ${microbenchmarks.dateAndLogger.safeStringifyNsPerOp} ns) |`
  )
  lines.push('')
  lines.push(
    '## 2. Simulated End-to-End Local HTTP SSE Relay (Warmup 20, Measure 200 @ Concurrency 8)'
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
    `| ${hotPathE2E.name} | ${hotPathE2E.requests} (warmup ${hotPathE2E.warmupRequests}) | **${hotPathE2E.reqPerSec} req/s** | **${hotPathE2E.cpuUsPerReq} µs/req** | **${hotPathE2E.p50Ms}** / **${hotPathE2E.p95Ms}** / ${hotPathE2E.p99Ms} ms | **${hotPathE2E.redisCommandsPerReq} cmds/req** (${hotPathE2E.redisRoundTripsPerReq} RTTs/req) |`
  )
  lines.push('')
  lines.push('## 3. Startup, Idle & In-Flight Memory Profile')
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
      hotPathE2E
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

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`Benchmark failed: ${err && err.stack ? err.stack : err}\n`)
    process.exitCode = 1
  })
}

module.exports = {
  InMemoryRedisClient,
  measureAppMemoryProfile,
  benchLRUCache,
  benchSSEParser,
  benchHeaderFilter,
  benchClientValidators,
  benchCostCalculator,
  benchDateAndLogger,
  benchHttpKeepAliveRelay,
  benchFullHotPathE2E
}
