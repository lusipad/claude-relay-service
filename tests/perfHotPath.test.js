jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  success: jest.fn(),
  api: jest.fn(),
  security: jest.fn(),
  database: jest.fn(),
  isLevelEnabled: jest.fn(() => false)
}))

jest.mock('../src/utils/webhookNotifier', () => ({
  sendAccountAnomalyNotification: jest.fn().mockResolvedValue()
}))

jest.mock('../src/services/requestDetailService', () => ({
  captureRequestDetail: jest.fn().mockResolvedValue({ captured: false })
}))

const hotPathCache = require('../src/utils/hotPathCache')

/**
 * 构建带精确命令与网络往返计数的内存假 Redis 客户端（支持 string / hash / set / list / ttl / eval / pipeline / multi）
 */
function createInstrumentedRedisClient() {
  const kv = new Map()
  const hashes = new Map()
  const sets = new Map()
  const lists = new Map()
  const zsets = new Map()
  const ttls = new Map()

  const stats = {
    totalCommands: 0,
    roundTrips: 0,
    pipelineExecs: 0,
    byCommand: {}
  }

  const recordCmd = (name, isDirect = true) => {
    stats.totalCommands++
    stats.byCommand[name] = (stats.byCommand[name] || 0) + 1
    if (isDirect) {
      stats.roundTrips++
    }
  }

  const resetStats = () => {
    stats.totalCommands = 0
    stats.roundTrips = 0
    stats.pipelineExecs = 0
    stats.byCommand = {}
  }

  const rawOps = {
    get: (key) => (kv.has(key) ? kv.get(key) : null),
    mget: (keys) => {
      const list = Array.isArray(keys) ? keys : [keys]
      return list.map((k) => (kv.has(k) ? kv.get(k) : null))
    },
    set: (key, value, ...args) => {
      kv.set(key, String(value))
      for (let i = 0; i < args.length; i++) {
        const flag = String(args[i]).toUpperCase()
        if (flag === 'PX' && args[i + 1] !== undefined) {
          ttls.set(key, Math.ceil(Number(args[i + 1]) / 1000))
          i++
        } else if (flag === 'EX' && args[i + 1] !== undefined) {
          ttls.set(key, Number(args[i + 1]))
          i++
        }
      }
      return 'OK'
    },
    setex: (key, seconds, value) => {
      kv.set(key, String(value))
      ttls.set(key, Number(seconds))
      return 'OK'
    },
    incr: (key) => {
      const next = (parseInt(kv.get(key) || '0', 10) || 0) + 1
      kv.set(key, String(next))
      return next
    },
    incrby: (key, delta) => {
      const next = (parseInt(kv.get(key) || '0', 10) || 0) + Number(delta)
      kv.set(key, String(next))
      return next
    },
    incrbyfloat: (key, amount) => {
      const next = (parseFloat(kv.get(key) || '0') || 0) + Number(amount)
      const str = String(next)
      kv.set(key, str)
      return str
    },
    del: (...keys) => {
      let removed = 0
      for (const key of keys) {
        if (
          kv.delete(key) ||
          hashes.delete(key) ||
          sets.delete(key) ||
          lists.delete(key) ||
          zsets.delete(key)
        ) {
          removed++
        }
        ttls.delete(key)
      }
      return removed
    },
    exists: (key) =>
      kv.has(key) || hashes.has(key) || sets.has(key) || lists.has(key) || zsets.has(key) ? 1 : 0,
    expire: (key, seconds) => {
      if (!rawOps.exists(key)) {
        return 0
      }
      ttls.set(key, Number(seconds))
      return 1
    },
    ttl: (key) => {
      if (!rawOps.exists(key) && !ttls.has(key)) {
        return -2
      }
      return ttls.has(key) ? ttls.get(key) : -1
    },
    hset: (key, ...args) => {
      const prev = hashes.get(key) || {}
      const next = { ...prev }
      let added = 0
      if (args.length === 1 && args[0] && typeof args[0] === 'object') {
        for (const [f, v] of Object.entries(args[0])) {
          next[f] = v === null || v === undefined ? '' : String(v)
          added++
        }
      } else {
        for (let i = 0; i < args.length; i += 2) {
          const f = args[i]
          const v = args[i + 1]
          if (f !== undefined) {
            next[f] = v === null || v === undefined ? '' : String(v)
            added++
          }
        }
      }
      hashes.set(key, next)
      return added
    },
    hget: (key, field) => {
      const h = hashes.get(key)
      return h && Object.prototype.hasOwnProperty.call(h, field) ? h[field] : null
    },
    hmget: (key, ...fields) => {
      const flat = fields.length === 1 && Array.isArray(fields[0]) ? fields[0] : fields
      const h = hashes.get(key) || {}
      return flat.map((f) => (Object.prototype.hasOwnProperty.call(h, f) ? h[f] : null))
    },
    hgetall: (key) => {
      const h = hashes.get(key)
      return h ? { ...h } : {}
    },
    hdel: (key, ...fields) => {
      const h = hashes.get(key)
      if (!h) {
        return 0
      }
      let removed = 0
      for (const f of fields) {
        if (Object.prototype.hasOwnProperty.call(h, f)) {
          delete h[f]
          removed++
        }
      }
      return removed
    },
    hincrby: (key, field, increment) => {
      const h = hashes.get(key) || {}
      const next = (parseInt(h[field] || '0', 10) || 0) + Number(increment)
      h[field] = String(next)
      hashes.set(key, h)
      return next
    },
    hincrbyfloat: (key, field, increment) => {
      const h = hashes.get(key) || {}
      const next = (parseFloat(h[field] || '0') || 0) + Number(increment)
      const str = String(next)
      h[field] = str
      hashes.set(key, h)
      return str
    },
    sadd: (key, ...members) => {
      let s = sets.get(key)
      if (!s) {
        s = new Set()
        sets.set(key, s)
      }
      let added = 0
      for (const m of members) {
        const str = String(m)
        if (!s.has(str)) {
          s.add(str)
          added++
        }
      }
      return added
    },
    srem: (key, ...members) => {
      const s = sets.get(key)
      if (!s) {
        return 0
      }
      let removed = 0
      for (const m of members) {
        if (s.delete(String(m))) {
          removed++
        }
      }
      return removed
    },
    smembers: (key) => {
      const s = sets.get(key)
      return s ? Array.from(s) : []
    },
    lpush: (key, ...values) => {
      const list = lists.get(key) || []
      for (const v of values) {
        list.unshift(String(v))
      }
      lists.set(key, list)
      return list.length
    },
    ltrim: (key, start, stop) => {
      const list = lists.get(key) || []
      lists.set(key, list.slice(start, stop + 1))
      return 'OK'
    },
    lrange: (key, start, stop) => {
      const list = lists.get(key) || []
      return list.slice(start, stop + 1)
    },
    zadd: (key, score, member) => {
      const z = zsets.get(key) || new Map()
      z.set(String(member), Number(score))
      zsets.set(key, z)
      return 1
    },
    eval: (_script, _numKeys, key, nowArg) => {
      // 模拟 CONCURRENCY_COUNT_LUA：清理 <= now 的过期成员并返回 ZCARD
      const z = zsets.get(key)
      if (!z) {
        return 0
      }
      const now = Number(nowArg)
      for (const [member, score] of z.entries()) {
        if (score <= now) {
          z.delete(member)
        }
      }
      return z.size
    },
    scan: (_cursor, _matchLit, pattern) => {
      const regex = new RegExp(`^${String(pattern).replace(/\*/g, '.*')}$`)
      const allKeys = new Set([
        ...kv.keys(),
        ...hashes.keys(),
        ...sets.keys(),
        ...lists.keys(),
        ...zsets.keys()
      ])
      const matched = Array.from(allKeys).filter((k) => regex.test(k))
      return ['0', matched]
    }
  }

  const makeBatch = () => {
    const queued = []
    const batch = {
      exec: async () => {
        stats.pipelineExecs++
        stats.roundTrips++
        return queued.map(([cmdName, args]) => {
          recordCmd(cmdName, false)
          return [null, rawOps[cmdName](...args)]
        })
      }
    }
    for (const cmdName of Object.keys(rawOps)) {
      batch[cmdName] = (...args) => {
        queued.push([cmdName, args])
        return batch
      }
    }
    return batch
  }

  const client = {
    pipeline: jest.fn(() => makeBatch()),
    multi: jest.fn(() => makeBatch()),
    _stores: { kv, hashes, sets, lists, zsets, ttls },
    _stats: stats,
    _resetStats: resetStats
  }

  for (const cmdName of Object.keys(rawOps)) {
    client[cmdName] = jest.fn(async (...args) => {
      recordCmd(cmdName, true)
      return rawOps[cmdName](...args)
    })
  }

  return client
}

describe('Core Hot-Path Performance & Correctness Suite', () => {
  afterEach(() => {
    hotPathCache.setEnabled(null)
    hotPathCache.invalidateAll()
    jest.restoreAllMocks()
  })

  describe('1. Express JSON verify & HotPathCache primitives (src/utils/hotPathCache.js)', () => {
    it('isWhitespaceOnlyBuffer matches String.trim() semantics with O(1) zero-string scan on JSON payloads', () => {
      const { isWhitespaceOnlyBuffer } = hotPathCache
      const samples = [
        Buffer.alloc(0),
        Buffer.from('   \t\r\n  '),
        Buffer.from('\uFEFF   \n\t '), // UTF-8 BOM + ASCII whitespace
        Buffer.from('\u00A0\u00A0 '), // NBSP + space
        Buffer.from('{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"hi"}]}'),
        Buffer.from('   \n  [{"ok":true}]'),
        Buffer.from('   x   '),
        Buffer.from('   中文   ')
      ]

      for (const buf of samples) {
        const legacy = buf.toString('utf8').trim() === ''
        expect(isWhitespaceOnlyBuffer(buf, 'utf8')).toBe(legacy)
      }

      // 4 MiB JSON 请求体：首字节即 '{'，应 O(1) 返回且 0 次调用 Buffer.toString（零字符串分配、无并行负载抖动）
      const largePayload = Buffer.alloc(4 * 1024 * 1024, 0x61)
      largePayload[0] = 0x7b // '{'
      largePayload[largePayload.length - 1] = 0x7d // '}'
      const toStringSpy = jest.spyOn(largePayload, 'toString')

      for (let i = 0; i < 1000; i++) {
        if (isWhitespaceOnlyBuffer(largePayload, 'utf8') !== false) {
          throw new Error('Expected non-whitespace result')
        }
      }
      expect(toStringSpy).not.toHaveBeenCalled()
    })

    it('coalesces concurrent loads (singleflight), prevents stale writeback on mid-flight invalidation, and scopes entries', async () => {
      hotPathCache.setEnabled(true)
      const cache = new hotPathCache.HotPathCache('unit:test', { ttlMs: 2000, maxEntries: 3 })

      let loaderCalls = 0
      const scopeA = { id: 'client-a' }
      const results = await Promise.all(
        Array.from({ length: 24 }, () =>
          cache.getOrLoad(
            'k1',
            async () => {
              loaderCalls++
              await new Promise((r) => setTimeout(r, 10))
              return { count: loaderCalls }
            },
            { scope: scopeA }
          )
        )
      )

      expect(loaderCalls).toBe(1)
      expect(cache.getStats().coalesced).toBe(23)
      expect(results.every((r) => r.count === 1)).toBe(true)

      // scope 切换自动视为未命中
      const scopeB = { id: 'client-b' }
      await cache.getOrLoad(
        'k1',
        async () => {
          loaderCalls++
          return { count: loaderCalls }
        },
        { scope: scopeB }
      )
      expect(loaderCalls).toBe(2)

      // 加载途中发生 delete(key) 失效时，旧加载结果绝不能回填缓存
      let releaseSlowLoad
      const slowPromise = cache.getOrLoad(
        'race-key',
        () =>
          new Promise((resolve) => {
            releaseSlowLoad = () => resolve('stale-value')
          }),
        { scope: scopeB }
      )
      cache.delete('race-key')
      releaseSlowLoad()
      expect(await slowPromise).toBe('stale-value')
      expect(cache.get('race-key', scopeB)).toBeUndefined()

      // maxEntries 淘汰最旧条目
      cache.set('a', 1)
      cache.set('b', 2)
      cache.set('c', 3)
      cache.set('d', 4)
      expect(cache.get('a')).toBeUndefined()
      expect(cache.get('d')).toBe(4)
    })
  })

  describe('2. API Key Auth, Cost Snapshot, Rate-Limit Pipelining & Usage Debouncing', () => {
    let client
    let redis
    let apiKeyService
    let authMiddleware

    beforeEach(() => {
      jest.resetModules()
      client = createInstrumentedRedisClient()
      redis = require('../src/models/redis')
      redis.client = client
      redis.isConnected = true

      const localHotCache = require('../src/utils/hotPathCache')
      localHotCache.setEnabled(true)
      localHotCache.invalidateAll()

      apiKeyService = require('../src/services/apiKeyService')
      authMiddleware = require('../src/middleware/auth')
    })

    afterEach(async () => {
      if (apiKeyService && typeof apiKeyService.flushPendingWrites === 'function') {
        await apiKeyService.flushPendingWrites()
      }
      const localHotCache = require('../src/utils/hotPathCache')
      localHotCache.setEnabled(null)
      localHotCache.invalidateAll()
    })

    it('coalesces 16 concurrent validateApiKey calls to 1 lookup + 1 MGET, isolates mutations, and invalidates immediately on key/cost updates', async () => {
      const created = await apiKeyService.generateApiKey({
        name: 'Perf-Hot-Key',
        dailyCostLimit: 50,
        totalCostLimit: 500,
        weeklyOpusCostLimit: 200,
        enableModelRestriction: true,
        restrictedModels: ['claude-3-opus'],
        enableClientRestriction: true,
        allowedClients: ['claude_code'],
        enableOpenAIResponsesPayloadRules: true,
        openaiResponsesPayloadRules: [{ path: 'service_tier', valueType: 'string', value: 'auto' }]
      })

      await redis.incrementDailyCost(created.id, 12.5, 10.0)
      await redis.incrementWeeklyOpusCost(created.id, 20.0, 16.0, 1, 0)

      const localHotCache = require('../src/utils/hotPathCache')
      localHotCache.invalidateAll()
      client._resetStats()

      // 16 并发鉴权：旧版需 16 × (2 + 8) = 160 条 Redis 命令；新版 singleflight 合并后仅需 3 条（HGET + HGETALL + MGET）
      const validations = await Promise.all(
        Array.from({ length: 16 }, () => apiKeyService.validateApiKey(created.apiKey))
      )

      expect(validations.every((v) => v.valid === true)).toBe(true)
      expect(validations[0].keyData.dailyCost).toBeCloseTo(12.5, 5)
      expect(validations[0].keyData.totalCost).toBeCloseTo(12.5, 5)
      expect(validations[0].keyData.weeklyOpusCost).toBeCloseTo(20.0, 5)
      expect(client._stats.totalCommands).toBe(3)

      // 污染返回对象不得影响后续热缓存命中，且热命中为 0 条 Redis 命令
      validations[0].keyData.restrictedModels.push('mutated-model')
      validations[0].keyData.allowedClients.push('mutated-client')
      client._resetStats()

      const warmHit = await apiKeyService.validateApiKey(created.apiKey)
      expect(warmHit.valid).toBe(true)
      expect(warmHit.keyData.restrictedModels).toEqual(['claude-3-opus'])
      expect(warmHit.keyData.allowedClients).toEqual(['claude_code'])
      expect(client._stats.totalCommands).toBe(0)

      // 费用更新必须即时失效费用缓存：紧接着的请求立刻感知超额
      await redis.incrementDailyCost(created.id, 45.0, 45.0)
      const afterCostJump = await apiKeyService.validateApiKey(created.apiKey)
      expect(afterCostJump.keyData.dailyCost).toBeCloseTo(57.5, 5)

      // 禁用或删除 API Key 必须即时失效解析缓存
      await apiKeyService.updateApiKey(created.id, { isActive: false })
      const afterDisable = await apiKeyService.validateApiKey(created.apiKey)
      expect(afterDisable).toEqual({ valid: false, error: 'API key is disabled' })

      await apiKeyService.updateApiKey(created.id, { isActive: true, name: 'ReEnabled-Key' })
      const afterReEnable = await apiKeyService.validateApiKey(created.apiKey)
      expect(afterReEnable.valid).toBe(true)
      expect(afterReEnable.keyData.name).toBe('ReEnabled-Key')

      await apiKeyService.deleteApiKey(created.id, 'tester', 'admin')
      const afterDelete = await apiKeyService.validateApiKey(created.apiKey)
      expect(afterDelete.valid).toBe(false)
    })

    it('debounces lastUsedAt writes across rapid usage recordings and pipelines account/cost counters', async () => {
      const created = await apiKeyService.generateApiKey({ name: 'Usage-Debounce-Key' })
      client._resetStats()

      for (let i = 0; i < 6; i++) {
        await apiKeyService.recordUsageWithDetails(
          created.id,
          {
            input_tokens: 100,
            output_tokens: 50,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0
          },
          'claude-sonnet-4-5-20250929',
          'acct-perf-1',
          'claude-console'
        )
      }
      await apiKeyService.flushPendingWrites()

      // 6 次计费中：lastUsedAt 只触发 1 次轻量 HSET（而非旧版 6 次全量 setApiKey HSET），且所有统计均走 pipeline/multi
      const hsetCallsOnApiKey = client.hset.mock.calls.filter(
        ([k]) => k === `apikey:${created.id}`
      ).length
      expect(hsetCallsOnApiKey).toBe(0) // 全部经由 pipeline 发送，0 次裸 hset 往返
      expect(client.hincrby).not.toHaveBeenCalled() // incrementAccountUsage 已全部并入 pipeline
      expect(client.incrbyfloat).not.toHaveBeenCalled() // incrementDailyCost 已全部并入 pipeline

      const storedKey = await redis.getApiKey(created.id)
      expect(storedKey.lastUsedAt).toBeTruthy()
      const accountStats = client._stores.hashes.get('account_usage:acct-perf-1')
      expect(accountStats.totalRequests).toBe('6')
      expect(accountStats.totalInputTokens).toBe('600')
      expect(accountStats.totalOutputTokens).toBe('300')
    })

    it('pipelines window rate-limit checks in authenticateApiKey (9 sequential RTTs -> 2 RTTs) and avoids body cloning in requestLogger', async () => {
      const created = await apiKeyService.generateApiKey({
        name: 'Window-Rate-Key',
        rateLimitWindow: 5,
        rateLimitRequests: 2
      })

      // 预热 key 解析缓存以单独观测窗口限流在 Redis 层的往返次数
      await apiKeyService.validateApiKey(created.apiKey)
      client._resetStats()

      const makeReqRes = () => {
        const req = {
          method: 'POST',
          path: '/v1/messages',
          originalUrl: '/v1/messages',
          ip: '127.0.0.1',
          headers: { 'x-api-key': created.apiKey, 'user-agent': 'perf-test/1.0' },
          body: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hello' }] },
          get(h) {
            return this.headers[h.toLowerCase()]
          },
          once: jest.fn()
        }
        const res = {
          statusCode: 200,
          headers: {},
          bodyPayload: null,
          setHeader(k, v) {
            this.headers[k.toLowerCase()] = v
          },
          set(k, v) {
            this.headers[k.toLowerCase()] = v
          },
          get(k) {
            return this.headers[k.toLowerCase()]
          },
          status(code) {
            this.statusCode = code
            return this
          },
          json(payload) {
            this.bodyPayload = payload
            return this
          },
          once: jest.fn(),
          on: jest.fn()
        }
        return { req, res }
      }

      // 第 1 次请求（初始化新窗口）：仅 2 次 Redis 往返（1 次读取 pipeline + 1 次重置并置 1 pipeline），旧版为 9 次串行往返
      const turn1 = makeReqRes()
      let nextCalled1 = false
      await authMiddleware.authenticateApiKey(turn1.req, turn1.res, () => {
        nextCalled1 = true
      })
      expect(nextCalled1).toBe(true)
      expect(turn1.req.rateLimitInfo.currentRequests).toBe(1)
      expect(client._stats.roundTrips).toBe(2)

      // 第 2 次请求（窗口内放行）：单次 pipeline 同时执行 4×GET + 1×INCR = 仅 1 次往返（对比旧版 2 次往返）
      client._resetStats()
      const turn2 = makeReqRes()
      let nextCalled2 = false
      await authMiddleware.authenticateApiKey(turn2.req, turn2.res, () => {
        nextCalled2 = true
      })
      expect(nextCalled2).toBe(true)
      expect(turn2.req.rateLimitInfo.currentRequests).toBe(2)
      expect(client._stats.roundTrips).toBe(1)

      // 第 3 次请求（达到上限 2 -> 429）：拒绝并精确回滚推测性 INCR，确保 Redis 计数严格维持在 2
      client._resetStats()
      const turn3 = makeReqRes()
      let nextCalled3 = false
      await authMiddleware.authenticateApiKey(turn3.req, turn3.res, () => {
        nextCalled3 = true
      })
      expect(nextCalled3).toBe(false)
      expect(turn3.res.statusCode).toBe(429)
      expect(client._stores.kv.get(`rate_limit:requests:${created.id}`)).toBe('2')
      expect(client._stats.roundTrips).toBeLessThanOrEqual(2)

      // 验证 requestLogger 默认不劫持 res.json 持有响应体，且对 /health 与 /metrics 零开销快速跳过
      const logTurn = makeReqRes()
      const origJson = logTurn.res.json
      authMiddleware.requestLogger(logTurn.req, logTurn.res, () => {})
      expect(logTurn.res.json).toBe(origJson)

      for (const fastSkipPath of ['/health', '/metrics']) {
        const probeTurn = makeReqRes()
        probeTurn.req.path = fastSkipPath
        probeTurn.req.originalUrl = fastSkipPath
        probeTurn.res.setHeader = jest.fn()
        let probeNext = false
        authMiddleware.requestLogger(probeTurn.req, probeTurn.res, () => {
          probeNext = true
        })
        expect(probeNext).toBe(true)
        expect(probeTurn.res.setHeader).not.toHaveBeenCalled()
        expect(probeTurn.res.on).not.toHaveBeenCalled()
      }
    })

    it('uses zero per-request timers via shared lease wheel, supports fake-timer maxRefreshCount expiry, and avoids parsing lazy req.body when req._envelope.model exists', async () => {
      jest.useFakeTimers()
      const prevMaxLifetime = process.env.CONCURRENCY_MAX_LIFETIME_MINUTES
      process.env.CONCURRENCY_MAX_LIFETIME_MINUTES = '1' // 60s -> maxRefreshCount = 2 at 30s interval

      try {
        const created = await apiKeyService.generateApiKey({
          name: 'Zero-Timer-Lease-Key',
          concurrencyLimit: 64,
          weeklyOpusCostLimit: 100
        })

        // 注入 ZSET 版 eval 支持（覆盖 incrConcurrency / refreshConcurrencyLease / decrConcurrency）
        client.eval.mockImplementation(async (script, _numKeys, key, ...argv) => {
          client._stats.totalCommands++
          client._stats.roundTrips++
          let z = client._stores.zsets.get(key)
          if (script.includes('ZSCORE')) {
            const [member, expireAt, now] = argv
            if (!z) {
              return 0
            }
            for (const [m, s] of z.entries()) {
              if (s <= Number(now)) {
                z.delete(m)
              }
            }
            if (!z.has(String(member))) {
              return 0
            }
            z.set(String(member), Number(expireAt))
            return 1
          }
          if (script.includes('ZADD')) {
            const [member, expireAt, now] = argv
            if (!z) {
              z = new Map()
              client._stores.zsets.set(key, z)
            }
            for (const [m, s] of z.entries()) {
              if (s <= Number(now)) {
                z.delete(m)
              }
            }
            z.set(String(member), Number(expireAt))
            return z.size
          }
          if (script.includes('ZREM')) {
            const [member, now] = argv
            if (z && member) {
              z.delete(String(member))
              for (const [m, s] of z.entries()) {
                if (s <= Number(now)) {
                  z.delete(m)
                }
              }
              if (z.size === 0) {
                client._stores.zsets.delete(key)
              }
              return z.size
            }
            return 0
          }
          return z ? z.size : 0
        })

        const setIntervalSpy = jest.spyOn(global, 'setInterval')
        const activeHandles = []
        const seenRequestIds = new Set()

        // 16 个并发请求：全部共用唯一个进程级租约时间轮定时器（setInterval 仅调用 1 次而非 16 次），且不触发惰性 req.body getter
        for (let i = 0; i < 16; i++) {
          const finishHandlers = []
          const req = {
            method: 'POST',
            path: '/v1/messages',
            originalUrl: '/v1/messages',
            ip: '127.0.0.1',
            headers: { 'x-api-key': created.apiKey, 'user-agent': 'perf-lease/1.0' },
            _envelope: { model: 'claude-opus-4-6' },
            get(h) {
              return this.headers[h.toLowerCase()]
            },
            once: jest.fn(),
            removeListener: jest.fn()
          }
          Object.defineProperty(req, 'body', {
            configurable: true,
            get() {
              throw new Error(
                'Lazy req.body getter must NOT be triggered when req._envelope.model is present'
              )
            }
          })
          const res = {
            statusCode: 200,
            setHeader: jest.fn(),
            set: jest.fn(),
            status(c) {
              this.statusCode = c
              return this
            },
            json: jest.fn(),
            once: jest.fn((evt, fn) => {
              if (evt === 'finish') {
                finishHandlers.push(fn)
              }
            }),
            removeListener: jest.fn()
          }

          let authed = false
          await authMiddleware.authenticateApiKey(req, res, () => {
            authed = true
          })
          expect(authed).toBe(true)
          expect(req.concurrencyInfo.requestId).toMatch(/^[0-9a-f]{12}-[0-9a-z]+$/)
          seenRequestIds.add(req.concurrencyInfo.requestId)
          activeHandles.push({ req, res, finishHandlers })
        }

        expect(seenRequestIds.size).toBe(16)
        expect(setIntervalSpy).toHaveBeenCalledTimes(1)
        expect(authMiddleware._getActiveLeaseCount()).toBe(16)
        expect(authMiddleware._hasActiveLeaseTimer()).toBe(true)

        // 先结束前 15 个请求，仅保留 1 个长连接验证续期与超时强制回收
        for (let i = 0; i < 15; i++) {
          activeHandles[i].finishHandlers.forEach((fn) => fn())
        }
        await Promise.resolve()
        expect(authMiddleware._getActiveLeaseCount()).toBe(1)
        expect(authMiddleware._hasActiveLeaseTimer()).toBe(true)

        const refreshSpy = jest.spyOn(redis, 'refreshConcurrencyLease')
        jest.advanceTimersByTime(30000)
        await Promise.resolve()
        expect(refreshSpy).toHaveBeenCalledTimes(1)

        jest.advanceTimersByTime(30000)
        await Promise.resolve()
        expect(refreshSpy).toHaveBeenCalledTimes(2)

        // 第 3 次触发超过 maxRefreshCount=2，自动强制释放租约并停止全局定时器（空闲 0 定时器）
        jest.advanceTimersByTime(30000)
        await Promise.resolve()
        expect(authMiddleware._getActiveLeaseCount()).toBe(0)
        expect(authMiddleware._hasActiveLeaseTimer()).toBe(false)
        expect(client._stores.zsets.has(`concurrency:${created.id}`)).toBe(false)
      } finally {
        if (prevMaxLifetime === undefined) {
          delete process.env.CONCURRENCY_MAX_LIFETIME_MINUTES
        } else {
          process.env.CONCURRENCY_MAX_LIFETIME_MINUTES = prevMaxLifetime
        }
        jest.useRealTimers()
      }
    })
  })

  describe('3. Claude Pool & Sticky-Session Scheduler (32-account pool Redis command reduction)', () => {
    let client
    let redis
    let claudeAccountService
    let claudeConsoleAccountService
    let scheduler

    beforeEach(() => {
      jest.resetModules()
      client = createInstrumentedRedisClient()

      jest.doMock(
        '../src/services/account/bedrockAccountService',
        () => ({
          getAllAccounts: jest.fn().mockResolvedValue({ success: true, data: [] }),
          getAccount: jest.fn().mockResolvedValue({ success: false })
        }),
        { virtual: true }
      )
      jest.doMock(
        '../src/services/account/ccrAccountService',
        () => ({
          getAllAccounts: jest.fn().mockResolvedValue([]),
          getAccount: jest.fn().mockResolvedValue(null)
        }),
        { virtual: true }
      )

      redis = require('../src/models/redis')
      redis.client = client
      redis.isConnected = true

      const localHotCache = require('../src/utils/hotPathCache')
      localHotCache.setEnabled(true)
      localHotCache.invalidateAll()

      claudeAccountService = require('../src/services/account/claudeAccountService')
      claudeConsoleAccountService = require('../src/services/account/claudeConsoleAccountService')
      scheduler = require('../src/services/scheduler/unifiedClaudeScheduler')
    })

    afterEach(() => {
      const localHotCache = require('../src/utils/hotPathCache')
      localHotCache.setEnabled(null)
      localHotCache.invalidateAll()
    })

    it('schedules across a 32-account Claude Console pool in 3 RTTs on warm cache (vs ~400+ sequential RTTs baseline) and 2 RTTs on sticky sessions, with instant invalidation', async () => {
      const consoleIds = []
      for (let i = 0; i < 32; i++) {
        const created = await claudeConsoleAccountService.createAccount({
          name: `Console-Pool-${i + 1}`,
          apiUrl: 'https://api.example.com',
          apiKey: `sk-console-secret-${i + 1}`,
          priority: 20 + i,
          accountType: 'shared',
          maxConcurrentTasks: i < 4 ? 2 : 0
        })
        consoleIds.push(created.id)
      }

      // 将最高优先级的账号 1 置为 temp_unavailable，账号 2 置为限流，验证过滤与优先级选择完全正确
      await client.setex(`temp_unavailable:claude-console:${consoleIds[0]}`, 120, '1')
      await claudeConsoleAccountService.markAccountRateLimited(consoleIds[1])

      // 首次冷启动加载并建立缓存
      const coldPick = await scheduler.selectAccountForApiKey(
        { id: 'k-claude', name: 'ClaudeKey' },
        'sess-cold',
        'claude-sonnet-4-5-20250929'
      )
      expect(coldPick).toEqual({
        accountId: consoleIds[2],
        accountType: 'claude-console'
      })

      // 稳态新会话调度（32 个账号）：0 次 HGETALL，仅需 1 次 claude:index EXISTS + 1 次 TTL pipeline + 1 次并发 pipeline + 1 次 SETEX 映射（<= 5 次往返，对比旧版 ~750+ 命令 / ~400+ 次串行往返）
      client._resetStats()
      const warmPick = await scheduler.selectAccountForApiKey(
        { id: 'k-claude', name: 'ClaudeKey' },
        'sess-warm',
        'claude-sonnet-4-5-20250929'
      )
      expect(warmPick).toEqual({
        accountId: consoleIds[2],
        accountType: 'claude-console'
      })
      expect(client._stats.byCommand.hgetall || 0).toBe(0)
      expect(client._stats.roundTrips).toBeLessThanOrEqual(5)
      expect(client._stats.totalCommands).toBeLessThan(45)

      // 稳态同会话粘性复用（无并发上限账号）：首次读取映射仅需 1 次 GET（temp_unavailable 已命中内存缓存 = 0 TTL），热命中后为 0 条 Redis 命令 / 0 次往返
      const unlimitedAcctId = consoleIds[5]
      await scheduler._setSessionMapping('sess-sticky-fast', unlimitedAcctId, 'claude-console')
      client._resetStats()
      const stickyPickColdMapping = await scheduler.selectAccountForApiKey(
        { id: 'k-claude', name: 'ClaudeKey' },
        'sess-sticky-fast',
        'claude-sonnet-4-5-20250929'
      )
      expect(stickyPickColdMapping).toEqual({
        accountId: unlimitedAcctId,
        accountType: 'claude-console'
      })
      expect(client._stats.totalCommands).toBe(1)
      expect(client._stats.roundTrips).toBe(1)

      // 热缓存命中（即使开启 renewalThresholdMinutes 续期阈值，60s 节流门也抑制重复 TTL 查询）：严格 0 命令 / 0 往返
      const appConfig = require('../config/config')
      const prevSessionCfg = appConfig.session
      appConfig.session = {
        ...(prevSessionCfg || {}),
        stickyTtlHours: 1,
        renewalThresholdMinutes: 30
      }
      try {
        await scheduler._extendSessionMappingTTL('sess-sticky-fast')
        client._resetStats()
        const stickyPickWarmZeroRtt = await scheduler.selectAccountForApiKey(
          { id: 'k-claude', name: 'ClaudeKey' },
          'sess-sticky-fast',
          'claude-sonnet-4-5-20250929'
        )
        expect(stickyPickWarmZeroRtt).toEqual({
          accountId: unlimitedAcctId,
          accountType: 'claude-console'
        })
        expect(client._stats.totalCommands).toBe(0)
        expect(client._stats.roundTrips).toBe(0)
      } finally {
        appConfig.session = prevSessionCfg
      }

      // 粘性映射即时失效验证：重设映射与 clearSessionMapping 立即驱逐旧缓存
      await scheduler._setSessionMapping('sess-sticky-fast', consoleIds[6], 'claude-console')
      const stickyRemapped = await scheduler.selectAccountForApiKey(
        { id: 'k-claude', name: 'ClaudeKey' },
        'sess-sticky-fast',
        'claude-sonnet-4-5-20250929'
      )
      expect(stickyRemapped).toEqual({
        accountId: consoleIds[6],
        accountType: 'claude-console'
      })
      await scheduler.clearSessionMapping('sess-sticky-fast')
      expect(await scheduler._getSessionMapping('sess-sticky-fast')).toBeNull()

      // 即时失效验证：将 consoleIds[2] 标记为 unauthorized 后，下一次新会话立刻跳过它选择 consoleIds[3]
      await claudeConsoleAccountService.markAccountUnauthorized(consoleIds[2])
      const afterUnauthPick = await scheduler.selectAccountForApiKey(
        { id: 'k-claude', name: 'ClaudeKey' },
        'sess-after-unauth',
        'claude-sonnet-4-5-20250929'
      )
      expect(afterUnauthPick).toEqual({
        accountId: consoleIds[3],
        accountType: 'claude-console'
      })

      // 官方 Claude OAuth 账号缓存与模型家族限流即时失效验证
      await redis.setClaudeAccount('oauth-1', {
        id: 'oauth-1',
        name: 'Official-1',
        isActive: 'true',
        status: 'active',
        accountType: 'shared',
        schedulable: 'true',
        priority: '5'
      })
      const officialPick = await scheduler.selectAccountForApiKey(
        { id: 'k-claude', name: 'ClaudeKey' },
        null,
        'claude-opus-4-6'
      )
      expect(officialPick).toEqual({ accountId: 'oauth-1', accountType: 'claude-official' })

      await claudeAccountService.markAccountModelRateLimited(
        'oauth-1',
        'opus',
        Math.floor((Date.now() + 300000) / 1000)
      )
      const afterOpusLimitPick = await scheduler.selectAccountForApiKey(
        { id: 'k-claude', name: 'ClaudeKey' },
        null,
        'claude-opus-4-6'
      )
      expect(afterOpusLimitPick).toEqual({
        accountId: consoleIds[3],
        accountType: 'claude-console'
      })
    })
  })

  describe('4. OpenAI / Codex Account Cache & Batched Scheduler', () => {
    let client
    let fakeRedis
    let openaiAccountServiceMock
    let openaiResponsesAccountService
    let accountGroupServiceMock
    let upstreamErrorHelperMock
    let scheduler

    beforeEach(() => {
      jest.resetModules()
      client = createInstrumentedRedisClient()

      let currentClient = client
      let currentDate = '2026-12-26'

      fakeRedis = {
        get client() {
          return currentClient
        },
        getClientSafe: jest.fn(() => currentClient),
        setClient(next) {
          currentClient = next
        },
        setDateString(nextDate) {
          currentDate = nextDate
        },
        getDateStringInTimezone: jest.fn(() => currentDate),
        addToIndex: jest.fn(async (indexKey, id) => currentClient.sadd(indexKey, id)),
        removeFromIndex: jest.fn(async (indexKey, id) => currentClient.srem(indexKey, id)),
        getAllIdsByIndex: jest.fn(async (indexKey) => currentClient.smembers(indexKey)),
        batchIsTempUnavailable: jest.fn(async (accountIds, accountType) => {
          const map = new Map()
          if (!Array.isArray(accountIds) || accountIds.length === 0) {
            return map
          }
          const pipe = currentClient.pipeline()
          const keys = accountIds.map((id) => `temp_unavailable:${accountType}:${id}`)
          keys.forEach((k) => pipe.ttl(k))
          const res = await pipe.exec()
          accountIds.forEach((id, idx) => {
            const [, ttl] = res[idx]
            map.set(id, ttl > 0)
          })
          return map
        })
      }

      openaiAccountServiceMock = {
        getAllAccounts: jest.fn().mockResolvedValue([]),
        getAccount: jest.fn().mockResolvedValue(null),
        isTokenExpired: jest.fn(() => false),
        refreshAccountToken: jest.fn().mockResolvedValue(),
        setAccountRateLimited: jest.fn().mockResolvedValue(),
        markAccountUnauthorized: jest.fn().mockResolvedValue(),
        recordUsage: jest.fn().mockResolvedValue()
      }

      accountGroupServiceMock = {
        getGroup: jest.fn(),
        getGroupMembers: jest.fn()
      }

      upstreamErrorHelperMock = {
        isTempUnavailable: jest.fn(async (accountId, accountType) => {
          const ttl = await fakeRedis.client.ttl(`temp_unavailable:${accountType}:${accountId}`)
          return ttl > 0
        }),
        recordErrorHistory: jest.fn().mockResolvedValue(),
        clearTempUnavailable: jest.fn().mockResolvedValue()
      }

      jest.doMock('../src/models/redis', () => fakeRedis)
      jest.doMock('../src/services/account/openaiAccountService', () => openaiAccountServiceMock)
      jest.doMock('../src/services/accountGroupService', () => accountGroupServiceMock)
      jest.doMock('../src/utils/upstreamErrorHelper', () => upstreamErrorHelperMock)

      const localHotPathCache = require('../src/utils/hotPathCache')
      localHotPathCache.setEnabled(true)
      localHotPathCache.invalidateAll()

      openaiResponsesAccountService = require('../src/services/account/openaiResponsesAccountService')
      scheduler = require('../src/services/scheduler/unifiedOpenAIScheduler')
    })

    afterEach(() => {
      const localHotPathCache = require('../src/utils/hotPathCache')
      localHotPathCache.setEnabled(null)
      localHotPathCache.invalidateAll()
    })

    it('coalesces concurrent getAllAccounts/getAccount loads, keeps secrets encrypted in cache, and invalidates on writes', async () => {
      const localHotPathCache = require('../src/utils/hotPathCache')
      const cache = localHotPathCache.getCache('openai-responses:accounts')

      const created1 = await openaiResponsesAccountService.createAccount({
        name: 'Resp-1',
        baseApi: 'https://api.example.com/v1',
        apiKey: 'sk-plain-secret-1',
        priority: 20,
        dailyQuota: 10,
        proxy: { host: '127.0.0.1', port: 7890 }
      })

      cache.clear()
      cache.resetStats()
      client._resetStats()

      const concurrentLists = await Promise.all(
        Array.from({ length: 8 }, () => openaiResponsesAccountService.getAllAccounts())
      )
      expect(concurrentLists).toHaveLength(8)
      expect(cache.getStats().loads).toBe(1)
      expect(cache.getStats().coalesced).toBe(7)

      // 修改返回对象不污染缓存
      concurrentLists[0][0].schedulable = false
      concurrentLists[0][0].proxy.port = 9999
      const warmList = await openaiResponsesAccountService.getAllAccounts()
      expect(warmList[0].schedulable).toBe(true)
      expect(warmList[0].proxy.port).toBe(7890)

      // getAccount 缓存中秘钥保持密文形态
      const acct = await openaiResponsesAccountService.getAccount(created1.id)
      expect(acct.apiKey).toBe('sk-plain-secret-1')
      const rawCached = cache.get(`account:${created1.id}`, fakeRedis.getClientSafe())
      expect(rawCached.apiKey).not.toBe('sk-plain-secret-1')

      // 各类写路径即时失效缓存
      await openaiResponsesAccountService.markAccountRateLimited(created1.id, 30)
      expect((await openaiResponsesAccountService.getAllAccounts())[0].schedulable).toBe(false)

      await openaiResponsesAccountService.resetAccountStatus(created1.id)
      expect((await openaiResponsesAccountService.getAllAccounts())[0].schedulable).toBe(true)

      await openaiResponsesAccountService.toggleSchedulable(created1.id)
      expect((await openaiResponsesAccountService.getAllAccounts())[0].schedulable).toBe(false)
    })

    it('batches temp-unavailable checks into ONE call per pool and matches fallback selection exactly', async () => {
      const openaiAccounts = Array.from({ length: 6 }, (_, i) => ({
        id: `oa-${i + 1}`,
        name: `OpenAI-${i + 1}`,
        isActive: true,
        status: 'active',
        accountType: 'shared',
        schedulable: true,
        priority: 30 + i,
        lastUsedAt: `2026-12-26T00:0${i}:00.000Z`,
        rateLimitStatus: { status: 'normal', isRateLimited: false }
      }))
      openaiAccountServiceMock.getAllAccounts.mockResolvedValue(openaiAccounts)

      const respIds = []
      for (let i = 0; i < 6; i++) {
        const acc = await openaiResponsesAccountService.createAccount({
          name: `Resp-${i + 1}`,
          baseApi: 'https://api.example.com/v1',
          apiKey: `sk-resp-${i + 1}`,
          priority: 20 + i
        })
        respIds.push(acc.id)
      }

      await client.setex(`temp_unavailable:openai-responses:${respIds[0]}`, 120, '1')
      await client.setex('temp_unavailable:openai:oa-1', 120, '1')

      await openaiResponsesAccountService.getAllAccounts()
      fakeRedis.batchIsTempUnavailable.mockClear()
      upstreamErrorHelperMock.isTempUnavailable.mockClear()

      const selected = await scheduler.selectAccountForApiKey(
        { id: 'key-1', name: 'HotKey' },
        'sess-openai-1',
        'gpt-5'
      )

      expect(selected).toEqual({
        accountId: respIds[1],
        accountType: 'openai-responses'
      })
      expect(fakeRedis.batchIsTempUnavailable).toHaveBeenCalledTimes(2)
      expect(upstreamErrorHelperMock.isTempUnavailable).not.toHaveBeenCalled()
      expect(openaiAccountServiceMock.getAccount).not.toHaveBeenCalled()

      // 分组批量调度验证
      accountGroupServiceMock.getGroup.mockResolvedValue({
        id: 'grp-1',
        name: 'OpenAI-Group',
        platform: 'openai'
      })
      accountGroupServiceMock.getGroupMembers.mockResolvedValue([respIds[0], respIds[2]])
      fakeRedis.batchIsTempUnavailable.mockClear()

      const groupSelected = await scheduler.selectAccountFromGroup('grp-1', null, 'gpt-5')
      expect(groupSelected).toEqual({
        accountId: respIds[2],
        accountType: 'openai-responses'
      })
      expect(fakeRedis.batchIsTempUnavailable).toHaveBeenCalledTimes(1)
    })
  })

  describe('5. Redis Usage Command Deduplication, Micro-Batching & Rate-Limit Pipelining', () => {
    let redis
    let rateLimitHelper

    /**
     * 执行未去重的旧版全量命令序列（作为黄金参考基准，用于逐键逐字段校验 100% 等价性）
     */
    async function applyReferenceUsageCall(refRedis, refClient, call) {
      // 每次重置初始化集合，强制走「首次全量字段 + 全量 EXPIRE/SADD/DEL」路径以模拟旧版每请求全量写入
      refRedis.resetUsageInitCache(refClient)
      await refRedis.incrementTokenUsage(
        call.keyId,
        call.tokens,
        call.inputTokens,
        call.outputTokens,
        call.cacheCreateTokens,
        call.cacheReadTokens,
        call.model,
        call.ephemeral5mTokens,
        call.ephemeral1hTokens,
        call.isLongContextRequest,
        call.realCost,
        call.ratedCost
      )
      refRedis.resetUsageInitCache(refClient)
      await refRedis.incrementAccountUsage(
        call.accountId,
        call.tokens,
        call.inputTokens,
        call.outputTokens,
        call.cacheCreateTokens,
        call.cacheReadTokens,
        call.ephemeral5mTokens,
        call.ephemeral1hTokens,
        call.model,
        call.isLongContextRequest
      )
    }

    beforeEach(() => {
      jest.resetModules()
      jest.dontMock('../src/models/redis')
      redis = require('../src/models/redis')
      rateLimitHelper = require('../src/utils/rateLimitHelper')
    })

    it('produces 100% identical Redis hashes, index sets, and TTLs while dropping 2nd+ call commands by >70%', async () => {
      const optClient = createInstrumentedRedisClient()
      redis.client = optClient
      redis.isConnected = true

      // 预置 :empty 标记以验证首次写入正确删除空标记、后续写入不再重复发送 DEL
      const today = redis.getDateStringInTimezone()
      optClient._stores.kv.set(`usage:daily:index:${today}:empty`, '1')
      optClient._stores.kv.set(`account_usage:daily:index:${today}:empty`, '1')

      // 第 1 次调用：初始化全部 22 个 Hash（含 0 值基线字段）、全部 SADD 索引、DEL :empty 与 EXPIRE
      await Promise.all([
        redis.incrementTokenUsage(
          'key-diet-1',
          0,
          0,
          0,
          0,
          200,
          'claude-sonnet-4-5-20250929',
          0,
          0,
          false,
          0,
          0
        ),
        redis.incrementAccountUsage(
          'acc-diet-1',
          200,
          0,
          0,
          0,
          200,
          0,
          0,
          'claude-sonnet-4-5-20250929',
          false
        )
      ])
      const firstCallCmds = optClient._stats.totalCommands
      expect(firstCallCmds).toBeGreaterThanOrEqual(235)
      expect(optClient._stats.roundTrips).toBe(1) // 同轮写入自动合并为单次 pipeline RTT
      expect(optClient._stores.kv.has(`usage:daily:index:${today}:empty`)).toBe(false)
      expect(optClient._stores.kv.has(`account_usage:daily:index:${today}:empty`)).toBe(false)

      // 第 2 次顺序调用：跳过全部重复 EXPIRE / SADD / DEL :empty 与 0 增量字段，单次顺序调用命令数即下降 >70%（241 -> 66，-72.6%）
      optClient._resetStats()
      await Promise.all([
        redis.incrementTokenUsage(
          'key-diet-1',
          0,
          0,
          0,
          0,
          200,
          'claude-sonnet-4-5-20250929',
          0,
          0,
          false,
          0,
          0
        ),
        redis.incrementAccountUsage(
          'acc-diet-1',
          200,
          0,
          0,
          0,
          200,
          0,
          0,
          'claude-sonnet-4-5-20250929',
          false
        )
      ])
      const secondCallCmds = optClient._stats.totalCommands
      expect(secondCallCmds).toBeLessThan(firstCallCmds * 0.3)
      expect(optClient._stats.byCommand.expire || 0).toBe(0)
      expect(optClient._stats.byCommand.sadd || 0).toBe(0)
      expect(optClient._stats.byCommand.del || 0).toBe(0)
      expect(optClient._stats.roundTrips).toBe(1)

      // 并发稳态批次（含 input + output + cache + 费用 + 多模型 + 多 Key + 1M 长上下文）：每请求命令数进一步降至 <40（>83% 削减），且与全量参考结果逐字节 100% 一致
      const workload = [
        {
          keyId: 'key-diet-1',
          accountId: 'acc-diet-1',
          tokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheCreateTokens: 0,
          cacheReadTokens: 200,
          ephemeral5mTokens: 0,
          ephemeral1hTokens: 0,
          model: 'claude-sonnet-4-5-20250929',
          isLongContextRequest: false,
          realCost: 0,
          ratedCost: 0
        },
        {
          keyId: 'key-diet-1',
          accountId: 'acc-diet-1',
          tokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheCreateTokens: 0,
          cacheReadTokens: 200,
          ephemeral5mTokens: 0,
          ephemeral1hTokens: 0,
          model: 'claude-sonnet-4-5-20250929',
          isLongContextRequest: false,
          realCost: 0,
          ratedCost: 0
        },
        ...Array.from({ length: 6 }, (_, idx) => ({
          keyId: idx === 5 ? 'key-diet-2' : 'key-diet-1',
          accountId: 'acc-diet-1',
          tokens: 450,
          inputTokens: 250,
          outputTokens: 80,
          cacheCreateTokens: idx % 2 === 0 ? 40 : 0,
          cacheReadTokens: 80,
          ephemeral5mTokens: idx % 2 === 0 ? 40 : 0,
          ephemeral1hTokens: 0,
          model: idx === 4 ? 'claude-opus-4-6' : 'claude-sonnet-4-5-20250929',
          isLongContextRequest: idx === 3,
          realCost: 0.0045,
          ratedCost: 0.006
        }))
      ]

      optClient._resetStats()
      await Promise.all(
        workload
          .slice(2)
          .map((call) =>
            Promise.all([
              redis.incrementTokenUsage(
                call.keyId,
                call.tokens,
                call.inputTokens,
                call.outputTokens,
                call.cacheCreateTokens,
                call.cacheReadTokens,
                call.model,
                call.ephemeral5mTokens,
                call.ephemeral1hTokens,
                call.isLongContextRequest,
                call.realCost,
                call.ratedCost
              ),
              redis.incrementAccountUsage(
                call.accountId,
                call.tokens,
                call.inputTokens,
                call.outputTokens,
                call.cacheCreateTokens,
                call.cacheReadTokens,
                call.ephemeral5mTokens,
                call.ephemeral1hTokens,
                call.model,
                call.isLongContextRequest
              )
            ])
          )
      )

      const burstCmdsPerReq = optClient._stats.totalCommands / 6
      expect(burstCmdsPerReq).toBeLessThan(firstCallCmds * 0.3)

      // 构造独立参考客户端执行每轮全量未去重命令，验证所有 Hash 字段/值、Set 索引成员和 TTL 100% 完全一致
      const refClient = createInstrumentedRedisClient()
      refClient._stores.kv.set(`usage:daily:index:${today}:empty`, '1')
      refClient._stores.kv.set(`account_usage:daily:index:${today}:empty`, '1')
      redis.client = refClient
      for (const call of workload) {
        await applyReferenceUsageCall(redis, refClient, call)
      }

      expect(optClient._stores.hashes).toEqual(refClient._stores.hashes)
      expect(optClient._stores.sets).toEqual(refClient._stores.sets)
      expect(optClient._stores.ttls).toEqual(refClient._stores.ttls)
      expect(optClient._stores.kv).toEqual(refClient._stores.kv)
    })

    it('deduplicates EXPIRE in incrementDailyCost/incrementWeeklyOpusCost and pipelines updateRateLimitCounters in 1 RTT', async () => {
      const client = createInstrumentedRedisClient()
      redis.client = client
      redis.isConnected = true

      await redis.incrementDailyCost('k-cost', 1.25, 1.0)
      expect(client._stats.byCommand.expire).toBe(4)

      client._resetStats()
      await redis.incrementDailyCost('k-cost', 0.75, 0.5)
      expect(client._stats.byCommand.expire || 0).toBe(0)
      expect(client._stats.byCommand.incrbyfloat).toBe(6)
      expect(parseFloat(client._stores.kv.get('usage:cost:total:k-cost'))).toBeCloseTo(2.0, 6)

      client._resetStats()
      await redis.incrementWeeklyOpusCost('k-cost', 3.0, 2.5, 1, 0)
      expect(client._stats.byCommand.expire).toBe(2)

      client._resetStats()
      await redis.incrementWeeklyOpusCost('k-cost', 1.5, 1.25, 1, 0)
      expect(client._stats.byCommand.expire || 0).toBe(0)
      expect(parseFloat(client._stores.kv.get('usage:opus:total:k-cost'))).toBeCloseTo(4.5, 6)

      // updateRateLimitCounters 将 token INCRBY 与 cost INCRBYFLOAT 合并为单次 pipeline RTT
      client._resetStats()
      const rlResult = await rateLimitHelper.updateRateLimitCounters(
        {
          tokenCountKey: 'rate_limit:tokens:k-cost',
          costCountKey: 'rate_limit:cost:k-cost'
        },
        {
          inputTokens: 300,
          outputTokens: 120,
          cacheCreateTokens: 50,
          cacheReadTokens: 30
        },
        'claude-sonnet-4-5',
        'k-cost',
        'claude-official',
        { realCost: 0.012, ratedCost: 0.015 }
      )
      expect(rlResult).toEqual({ totalTokens: 500, totalCost: 0.012, ratedCost: 0.015 })
      expect(client._stats.roundTrips).toBe(1)
      expect(client._stores.kv.get('rate_limit:tokens:k-cost')).toBe('500')
      expect(parseFloat(client._stores.kv.get('rate_limit:cost:k-cost'))).toBeCloseTo(0.015, 6)
    })
  })

  describe('6. Express Zero-Copy req.rawBody & Relay Route Compression Bypass (src/app.js)', () => {
    const http = require('http')
    const zlib = require('zlib')
    const express = require('express')

    afterAll(() => {
      try {
        const cacheMonitor = require('../src/utils/cacheMonitor')
        if (cacheMonitor && typeof cacheMonitor.stopMonitoring === 'function') {
          cacheMonitor.stopMonitoring()
        }
      } catch (_err) {
        // ignore
      }
    })

    function sendHttpRequest(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: reqPath,
            method,
            headers
          },
          (res) => {
            const chunks = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () => {
              resolve({
                statusCode: res.statusCode,
                headers: res.headers,
                rawBuffer: Buffer.concat(chunks)
              })
            })
          }
        )
        req.on('error', reject)
        if (body !== null) {
          req.write(body)
        }
        req.end()
      })
    }

    it('attaches zero-copy req.rawBody Buffer, rejects whitespace-only JSON, bypasses compression on relay routes, and keeps gzip on admin/UI routes', async () => {
      const Application = require('../src/app')

      expect(Application.shouldBypassCompression('/api/v1/messages')).toBe(true)
      expect(Application.shouldBypassCompression('/claude/v1/messages')).toBe(true)
      expect(Application.shouldBypassCompression('/openai/v1/responses')).toBe(true)
      expect(Application.shouldBypassCompression('/v1/messages')).toBe(true)
      expect(Application.shouldBypassCompression('/api/event_logging/batch')).toBe(true)
      expect(Application.shouldBypassCompression('/admin/dashboard')).toBe(false)
      expect(Application.shouldBypassCompression('/admin-next/assets/app.js')).toBe(false)
      expect(Application.shouldBypassCompression('/apiStats/api/user-stats')).toBe(false)
      expect(Application.shouldBypassCompression('/web/auth')).toBe(false)
      expect(Application.shouldBypassCompression('/users/profile')).toBe(false)

      const app = express()
      app.use(Application.createCompressionMiddleware())
      app.use(Application.createJsonBodyMiddleware())

      const largeText = 'claude-relay-payload-'.repeat(200)
      let capturedRawBody = null
      let relayWritePatched = null

      app.post('/api/v1/messages', (req, res) => {
        capturedRawBody = req.rawBody
        // 若跳过 compression()，res.write 保持原生 http.OutgoingMessage.prototype.write，未被包装
        relayWritePatched = res.write !== http.ServerResponse.prototype.write
        res.setHeader('Content-Type', 'application/json')
        res.send(JSON.stringify({ echoedModel: req.body.model, text: largeText }))
      })

      app.get('/admin/dashboard', (_req, res) => {
        res.setHeader('Content-Type', 'application/json')
        res.send(JSON.stringify({ status: 'ok', payload: largeText }))
      })

      app.use((err, _req, res, _next) => {
        res.status(err.status || 400).json({ error: err.message })
      })

      const server = await new Promise((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv))
      })
      const { port } = server.address()

      try {
        const rawJsonStr = JSON.stringify({
          model: 'claude-opus-4-6',
          stream: true,
          messages: [{ role: 'user', content: 'zero-copy rawBody check' }]
        })

        // 1) Relay route: skips compression() completely + attaches exact req.rawBody Buffer
        const relayRes = await sendHttpRequest(port, '/api/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept-Encoding': 'gzip'
          },
          body: rawJsonStr
        })
        expect(relayRes.statusCode).toBe(200)
        expect(relayRes.headers['content-encoding']).toBeUndefined()
        expect(relayWritePatched).toBe(false)
        expect(Buffer.isBuffer(capturedRawBody)).toBe(true)
        expect(capturedRawBody.toString('utf8')).toBe(rawJsonStr)

        // 2) Whitespace-only body: rejected cleanly by body-parser verify hook (entity.verify.failed -> 403)
        const wsRes = await sendHttpRequest(port, '/api/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '   \n\t  '
        })
        expect(wsRes.statusCode).toBe(403)
        expect(JSON.parse(wsRes.rawBuffer.toString('utf8')).error).toContain('empty body')

        // 3) Admin route: keeps gzip compression active
        const adminRes = await sendHttpRequest(port, '/admin/dashboard', {
          method: 'GET',
          headers: { 'Accept-Encoding': 'gzip' }
        })
        expect(adminRes.statusCode).toBe(200)
        expect(adminRes.headers['content-encoding']).toBe('gzip')
        const decompressed = JSON.parse(zlib.gunzipSync(adminRes.rawBuffer).toString('utf8'))
        expect(decompressed.status).toBe('ok')
      } finally {
        await new Promise((resolve) => server.close(resolve))
        try {
          require('../src/utils/cacheMonitor').stopMonitoring?.()
        } catch (_err) {
          // ignore
        }
      }
    })
  })

  describe('7. Lazy Cold Module Loading (/admin, ldapjs, nodemailer) & Pricing Heap Diet', () => {
    it('does not load ldapjs, nodemailer, or admin sub-routers on cold require and dispatches lazily on demand', async () => {
      let ldapLoadedOnRequire = true
      let nodemailerLoadedOnRequire = true
      let dashboardLoadedOnRequire = true
      let openaiAccountsLoadedOnRequire = true

      jest.isolateModules(() => {
        require('../src/services/ldapService')
        require('../src/services/webhookService')
        require('../src/routes/admin')

        ldapLoadedOnRequire = Boolean(require.cache[require.resolve('ldapjs')])
        nodemailerLoadedOnRequire = Boolean(require.cache[require.resolve('nodemailer')])
        dashboardLoadedOnRequire = Boolean(
          require.cache[require.resolve('../src/routes/admin/dashboard')]
        )
        openaiAccountsLoadedOnRequire = Boolean(
          require.cache[require.resolve('../src/routes/admin/openaiAccounts')]
        )
      })

      expect(ldapLoadedOnRequire).toBe(false)
      expect(nodemailerLoadedOnRequire).toBe(false)
      expect(dashboardLoadedOnRequire).toBe(false)
      expect(openaiAccountsLoadedOnRequire).toBe(false)

      // 验证 /admin 惰性子路由挂载在首次请求时才按需 require 并正常分发
      let mockOpenaiAdminLoads = 0
      let adminRouter
      jest.isolateModules(() => {
        const express = require('express')
        const emptySubRouter = () => express.Router()
        for (const sub of [
          './apiKeys',
          './claudeAccounts',
          './claudeConsoleAccounts',
          './openaiResponsesAccounts',
          './dashboard',
          './usageStats',
          './accountBalance',
          './system',
          './concurrency',
          './claudeRelayConfig',
          './sync',
          './serviceRates',
          './quotaCards',
          './errorHistory',
          './requestDetails',
          './accountGroups'
        ]) {
          jest.doMock(`../src/routes/admin/${sub.slice(2)}`, () => emptySubRouter())
        }
        jest.doMock('../src/routes/admin/openaiAccounts', () => {
          mockOpenaiAdminLoads++
          const r = express.Router()
          r.get('/ping', (_req, res) => res.json({ lazyDispatched: true }))
          return r
        })

        adminRouter = require('../src/routes/admin')
        expect(mockOpenaiAdminLoads).toBe(0)
      })

      const express = require('express')
      const http = require('http')
      const app = express()
      app.use('/admin', adminRouter)
      const server = await new Promise((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv))
      })
      const { port } = server.address()
      try {
        const body = await new Promise((resolve, reject) => {
          http
            .get(`http://127.0.0.1:${port}/admin/openai-accounts/ping`, (res) => {
              const chunks = []
              res.on('data', (c) => chunks.push(c))
              res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
            })
            .on('error', reject)
        })
        expect(body).toEqual({ lazyDispatched: true })
        expect(mockOpenaiAdminLoads).toBe(1)
      } finally {
        await new Promise((resolve) => server.close(resolve))
        try {
          require('../src/utils/cacheMonitor').stopMonitoring?.()
        } catch (_err) {
          // ignore
        }
      }

      // 验证 ldapService.createClient 与 webhookService.sendToSMTP 在实际调用时才按需加载底层模块
      let ldapCreateCalls = 0
      jest.isolateModules(() => {
        jest.doMock('ldapjs', () => ({
          createClient: jest.fn(() => {
            ldapCreateCalls++
            return { on: jest.fn(), unbind: jest.fn() }
          })
        }))
        const ldapService = require('../src/services/ldapService')
        expect(ldapCreateCalls).toBe(0)
        ldapService.config = { server: { url: 'ldap://127.0.0.1:389' } }
        ldapService.createClient()
        expect(ldapCreateCalls).toBe(1)
      })

      let smtpSendCalls = 0
      await new Promise((resolve, reject) => {
        jest.isolateModules(() => {
          jest.doMock('nodemailer', () => ({
            createTransport: jest.fn(() => ({
              sendMail: jest.fn(async () => {
                smtpSendCalls++
                return { messageId: 'lazy-msg-1' }
              })
            }))
          }))
          const webhookService = require('../src/services/webhookService')
          expect(smtpSendCalls).toBe(0)
          webhookService
            .sendToSMTP({ host: 'smtp.example.com', user: 'a@b.com', to: 'c@d.com' }, 'test', {
              message: 'hi'
            })
            .then(() => {
              expect(smtpSendCalls).toBe(1)
              resolve()
            })
            .catch(reject)
        })
      })
    })

    it('compacts disk/remote pricingData by >80% while preserving 100% identical costs across Claude & OpenAI models', () => {
      const fs = require('fs')
      const path = require('path')
      const v8 = require('v8')
      const pricingService = require('../src/services/pricingService')
      const CostCalculator = require('../src/utils/costCalculator')
      const modelsConfig = require('../config/models')

      const fallbackPath = path.join(
        process.cwd(),
        'resources',
        'model-pricing',
        'model_prices_and_context_window.json'
      )
      const bundledRaw = JSON.parse(fs.readFileSync(fallbackPath, 'utf8'))

      // 构造模拟远端 LiteLLM 全量目录（附带大量无关第三方渠道与 supported_openai_params 大数组）
      const simulatedRemoteCatalog = { ...bundledRaw }
      const verboseParams = [
        'temperature',
        'top_p',
        'max_tokens',
        'max_completion_tokens',
        'stream',
        'stream_options',
        'tools',
        'tool_choice',
        'parallel_tool_calls',
        'response_format',
        'reasoning_effort',
        'seed',
        'stop',
        'presence_penalty',
        'frequency_penalty',
        'logit_bias',
        'logprobs',
        'top_logprobs',
        'user',
        'extra_headers'
      ]
      for (const entry of Object.values(simulatedRemoteCatalog)) {
        if (entry && typeof entry === 'object') {
          entry.supported_openai_params = [...verboseParams]
          entry.source = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices.json'
        }
      }
      for (let i = 0; i < 400; i++) {
        simulatedRemoteCatalog[`replicate/sdxl-variant-${i}`] = {
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
          litellm_provider: 'replicate',
          mode: 'image_generation',
          supported_openai_params: [...verboseParams],
          source: 'https://replicate.com/pricing'
        }
        simulatedRemoteCatalog[`sagemaker/llama-custom-${i}`] = {
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
          litellm_provider: 'sagemaker',
          mode: 'chat',
          supported_openai_params: [...verboseParams]
        }
      }

      const compacted = pricingService._compactPricingData(simulatedRemoteCatalog)
      const rawBytes = v8.serialize(simulatedRemoteCatalog).length
      const compactedBytes = v8.serialize(compacted).length

      expect(compactedBytes).toBeLessThan(rawBytes * 0.2) // >80% 体积/堆结构削减
      expect(compacted['replicate/sdxl-variant-0']).toBeUndefined()
      expect(compacted['sagemaker/llama-custom-0']).toBeUndefined()
      expect(compacted['claude-opus-4-6'].supported_openai_params).toBeUndefined()
      expect(compacted['claude-opus-4-6'].source).toBeUndefined()
      expect(compacted['claude-opus-4-6'].provider_specific_entry).toEqual({ fast: 6 })

      // 验证全部受支持模型的计费结果在原始字典与压缩字典下 100% 一致
      const sampleUsage = {
        input_tokens: 12000,
        output_tokens: 3000,
        cache_creation_input_tokens: 2000,
        cache_read_input_tokens: 8000,
        cache_creation: {
          ephemeral_5m_input_tokens: 1500,
          ephemeral_1h_input_tokens: 500
        }
      }
      const catalogModels = [...modelsConfig.CLAUDE_MODELS, ...modelsConfig.OPENAI_MODELS].map(
        (m) => m.value
      )

      pricingService.pricingData = simulatedRemoteCatalog
      const baselineCosts = catalogModels.map((m) => ({
        std: CostCalculator.calculateCost(sampleUsage, m, 'priority').costs.total,
        svc: pricingService.calculateCost(sampleUsage, m).totalCost
      }))

      pricingService.pricingData = compacted
      const compactedCosts = catalogModels.map((m) => ({
        std: CostCalculator.calculateCost(sampleUsage, m, 'priority').costs.total,
        svc: pricingService.calculateCost(sampleUsage, m).totalCost
      }))

      expect(compactedCosts).toEqual(baselineCosts)
      pricingService.cleanup()
    })
  })

  describe('8. True (hashKey, field) Delta-Folding @ c=64 & 0-RTT temp_unavailable / OpenAI Sticky / OAuth AccessToken Caches', () => {
    beforeEach(() => {
      jest.resetModules()
      jest.dontMock('../src/models/redis')
      jest.dontMock('../src/utils/upstreamErrorHelper')
      jest.dontMock('../src/services/accountGroupService')
      jest.dontMock('../src/services/account/openaiAccountService')
    })

    it('folds c=8 and c=64 concurrent usage calls into 1 HINCRBY per unique (hashKey, field) (<1 cmd/req @ c=64) with 100% bit-for-bit identical Redis data and rollback on error', async () => {
      const redis = require('../src/models/redis')
      const batchClient = createInstrumentedRedisClient()
      redis.client = batchClient
      redis.isConnected = true

      // 先执行 1 次预热初始化，再测单次稳态命令数作为 1x 基准
      await redis.incrementTokenUsage(
        'fold-key-1',
        100,
        60,
        40,
        0,
        20,
        'claude-sonnet-4-5-20250929',
        0,
        0,
        false,
        0,
        0
      )
      batchClient._resetStats()
      await redis.incrementTokenUsage(
        'fold-key-1',
        100,
        60,
        40,
        0,
        20,
        'claude-sonnet-4-5-20250929',
        0,
        0,
        false,
        0,
        0
      )
      const singleSteadyCmds = batchClient._stats.totalCommands

      // c=8 同轮微批折叠：8 个并发请求的总 HINCRBY 命令数与 1 个请求完全相等（精确 8x 压缩，每个唯一 (hashKey, field) 仅 1 条命令），1 RTT
      batchClient._resetStats()
      await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          redis.incrementTokenUsage(
            'fold-key-1',
            100 + idx,
            60 + idx,
            40,
            0,
            20,
            'claude-sonnet-4-5-20250929',
            0,
            0,
            false,
            0,
            0
          )
        )
      )
      expect(batchClient._stats.roundTrips).toBe(1)
      expect(batchClient._stats.totalCommands).toBe(singleSteadyCmds)

      // 缓存命中型请求（input=0, output=0, cacheRead=200）：15 个统计 Hash 共 44 个非零 (hashKey, field)
      // c=8 折叠为 44/8 = 5.5 cmds/req（精确 8x 压缩），c=64 折叠为 44/64 = 0.6875 cmds/req (<1 cmd/req!)
      batchClient._resetStats()
      await Promise.all(
        Array.from({ length: 8 }, () =>
          redis.incrementTokenUsage(
            'fold-key-1',
            0,
            0,
            0,
            0,
            200,
            'claude-sonnet-4-5-20250929',
            0,
            0,
            false,
            0,
            0
          )
        )
      )
      expect(batchClient._stats.totalCommands).toBe(44)
      expect(batchClient._stats.totalCommands / 8).toBeLessThanOrEqual(5.5)

      batchClient._resetStats()
      await Promise.all(
        Array.from({ length: 64 }, () =>
          redis.incrementTokenUsage(
            'fold-key-1',
            0,
            0,
            0,
            0,
            200,
            'claude-sonnet-4-5-20250929',
            0,
            0,
            false,
            0,
            0
          )
        )
      )
      expect(batchClient._stats.roundTrips).toBe(1)
      expect(batchClient._stats.totalCommands / 64).toBeLessThan(1)

      // c=64 同轮微批折叠：<1 cmd/req，且与逐条顺序执行的参考客户端 100% 逐字段一致
      const optClient = createInstrumentedRedisClient()
      const refClient = createInstrumentedRedisClient()

      const calls64 = Array.from({ length: 64 }, (_, i) => ({
        keyId: 'fold-64-key',
        accountId: 'fold-64-acc',
        tokens: 200 + (i % 5) * 10,
        inputTokens: 120 + (i % 5) * 10,
        outputTokens: 80,
        cacheCreateTokens: i % 4 === 0 ? 50 : 0,
        cacheReadTokens: 100,
        ephemeral5mTokens: i % 4 === 0 ? 50 : 0,
        ephemeral1hTokens: 0,
        model: 'claude-opus-4-6',
        isLongContextRequest: i === 7 || i === 31,
        realCost: 0.0025,
        ratedCost: 0.0035,
        hashFloatDelta: 0.125
      }))

      // 预热第 0 条后再测量 64 并发同轮折叠命令数
      redis.client = optClient
      const seed = calls64[0]
      await Promise.all([
        redis.incrementTokenUsage(
          seed.keyId,
          seed.tokens,
          seed.inputTokens,
          seed.outputTokens,
          seed.cacheCreateTokens,
          seed.cacheReadTokens,
          seed.model,
          seed.ephemeral5mTokens,
          seed.ephemeral1hTokens,
          true,
          seed.realCost,
          seed.ratedCost
        ),
        redis.incrementAccountUsage(
          seed.accountId,
          seed.tokens,
          seed.inputTokens,
          seed.outputTokens,
          seed.cacheCreateTokens,
          seed.cacheReadTokens,
          seed.ephemeral5mTokens,
          seed.ephemeral1hTokens,
          seed.model,
          true
        ),
        redis.incrementDailyCost(seed.keyId, seed.ratedCost, seed.realCost),
        redis.incrementWeeklyOpusCost(seed.keyId, seed.ratedCost, seed.realCost, 1, 0),
        redis.incrementHashFloatCounter('custom:float:hash', 'score', seed.hashFloatDelta, 3600),
        redis.addUsageRecord(seed.keyId, { seq: -1, tokens: seed.tokens }, 200)
      ])

      // 单独验证全字段（含 input + output + cacheCreate + 5m + 1M 长上下文 + real/rated 微美元费用，共 121 个唯一 (hashKey, field)）
      // c=64 incrementTokenUsage 折叠率：7744 条未折叠命令精确折叠为 121 条（64x 压缩，< 2 cmds/req），1 RTT
      optClient._resetStats()
      await Promise.all(
        calls64.map((c) =>
          redis.incrementTokenUsage(
            c.keyId,
            c.tokens,
            c.inputTokens,
            c.outputTokens,
            c.cacheCreateTokens,
            c.cacheReadTokens,
            c.model,
            c.ephemeral5mTokens,
            c.ephemeral1hTokens,
            c.isLongContextRequest,
            c.realCost,
            c.ratedCost
          )
        )
      )
      expect(optClient._stats.roundTrips).toBe(1)
      expect(optClient._stats.totalCommands).toBe(121)
      expect(optClient._stats.totalCommands / 64).toBeLessThan(2)

      // 再并发折叠 accountUsage + dailyCost + weeklyOpusCost + hashFloat + addUsageRecord
      await Promise.all(
        calls64.map((c, idx) =>
          Promise.all([
            redis.incrementAccountUsage(
              c.accountId,
              c.tokens,
              c.inputTokens,
              c.outputTokens,
              c.cacheCreateTokens,
              c.cacheReadTokens,
              c.ephemeral5mTokens,
              c.ephemeral1hTokens,
              c.model,
              c.isLongContextRequest
            ),
            redis.incrementDailyCost(c.keyId, c.ratedCost, c.realCost),
            redis.incrementWeeklyOpusCost(c.keyId, c.ratedCost, c.realCost, 1, 0),
            redis.incrementHashFloatCounter('custom:float:hash', 'score', c.hashFloatDelta, 7200),
            redis.addUsageRecord(c.keyId, { seq: idx, tokens: c.tokens }, 200)
          ])
        )
      )

      // 参考客户端逐条顺序执行（每轮独立 flush），校验 Hash / Set / List / TTL / Float 100% 等价
      redis.client = refClient
      const allSeq = [
        { ...seed, isLongContextRequest: true, seq: -1 },
        ...calls64.map((c, i) => ({ ...c, seq: i }))
      ]
      for (const c of allSeq) {
        await redis.incrementTokenUsage(
          c.keyId,
          c.tokens,
          c.inputTokens,
          c.outputTokens,
          c.cacheCreateTokens,
          c.cacheReadTokens,
          c.model,
          c.ephemeral5mTokens,
          c.ephemeral1hTokens,
          c.isLongContextRequest,
          c.realCost,
          c.ratedCost
        )
        await redis.incrementAccountUsage(
          c.accountId,
          c.tokens,
          c.inputTokens,
          c.outputTokens,
          c.cacheCreateTokens,
          c.cacheReadTokens,
          c.ephemeral5mTokens,
          c.ephemeral1hTokens,
          c.model,
          c.isLongContextRequest
        )
        await redis.incrementDailyCost(c.keyId, c.ratedCost, c.realCost)
        await redis.incrementWeeklyOpusCost(c.keyId, c.ratedCost, c.realCost, 1, 0)
        await redis.incrementHashFloatCounter(
          'custom:float:hash',
          'score',
          c.hashFloatDelta,
          c.seq === -1 ? 3600 : 7200
        )
        await redis.addUsageRecord(c.keyId, { seq: c.seq, tokens: c.tokens }, 200)
      }

      expect(optClient._stores.hashes).toEqual(refClient._stores.hashes)
      expect(optClient._stores.sets).toEqual(refClient._stores.sets)
      expect(optClient._stores.lists).toEqual(refClient._stores.lists)
      for (const [k, v] of refClient._stores.kv.entries()) {
        expect(parseFloat(optClient._stores.kv.get(k))).toBeCloseTo(parseFloat(v), 9)
      }

      // 验证 pipeline.exec() 抛错时正确回滚 _initializedUsageKeysByClient，后续重试仍补全 EXPIRE 与基线字段
      const errClient = createInstrumentedRedisClient()
      redis.client = errClient
      errClient.pipeline.mockImplementationOnce(() => {
        const failing = {
          exec: async () => {
            throw new Error('simulated pipeline failure')
          }
        }
        return new Proxy(failing, {
          get(target, prop) {
            return prop in target ? target[prop] : () => failing
          }
        })
      })
      await expect(
        redis.incrementTokenUsage('rollback-key', 50, 30, 20, 0, 0, 'claude-sonnet-4-5')
      ).rejects.toThrow('simulated pipeline failure')

      await redis.incrementTokenUsage('rollback-key', 50, 30, 20, 0, 0, 'claude-sonnet-4-5')
      expect(errClient._stores.hashes.get('usage:rollback-key').totalCacheCreateTokens).toBe('0')
      expect(errClient._stats.byCommand.expire).toBeGreaterThan(0)
    })

    it('achieves 0-RTT warm hits and immediate invalidation for temp_unavailable, OpenAI sticky sessions, and Claude getValidAccessToken', async () => {
      const localHotCache = require('../src/utils/hotPathCache')
      localHotCache.setEnabled(true)
      localHotCache.invalidateAll()

      const client = createInstrumentedRedisClient()
      const redis = require('../src/models/redis')
      redis.client = client
      redis.isConnected = true

      const upstreamErrorHelper = require('../src/utils/upstreamErrorHelper')
      const claudeAccountService = require('../src/services/account/claudeAccountService')
      const openaiResponsesAccountService = require('../src/services/account/openaiResponsesAccountService')
      const openaiScheduler = require('../src/services/scheduler/unifiedOpenAIScheduler')

      // 1) temp_unavailable 0-RTT 热命中 + mark / clear / reset 即时失效
      const coldMap = await redis.batchIsTempUnavailable(['a1', 'a2', 'a3'], 'claude-official')
      expect(Array.from(coldMap.values())).toEqual([false, false, false])
      client._resetStats()

      const warmMap = await redis.batchIsTempUnavailable(['a1', 'a2', 'a3'], 'claude-official')
      expect(Array.from(warmMap.values())).toEqual([false, false, false])
      expect(await upstreamErrorHelper.isTempUnavailable('a1', 'claude-official')).toBe(false)
      expect(client._stats.totalCommands).toBe(0)
      expect(client._stats.roundTrips).toBe(0)

      await upstreamErrorHelper.markTempUnavailable('a2', 'claude-official', 503, 60)
      expect(await upstreamErrorHelper.isTempUnavailable('a2', 'claude-official')).toBe(true)
      expect((await redis.batchIsTempUnavailable(['a1', 'a2'], 'claude-official')).get('a2')).toBe(
        true
      )

      await upstreamErrorHelper.clearTempUnavailable('a2', 'claude-official')
      expect(await upstreamErrorHelper.isTempUnavailable('a2', 'claude-official')).toBe(false)

      await upstreamErrorHelper.markTempUnavailable('a3', 'claude-official', 529, 120)
      expect(await upstreamErrorHelper.isTempUnavailable('a3', 'claude-official')).toBe(true)
      await upstreamErrorHelper.resetTempUnavailable()
      expect(await upstreamErrorHelper.isTempUnavailable('a3', 'claude-official')).toBe(false)

      // 2) OpenAI 粘性会话 0-RTT 热命中与即时失效
      const oaResp = await openaiResponsesAccountService.createAccount({
        name: 'OA-Sticky-ZeroRTT',
        baseApi: 'https://api.example.com/v1',
        apiKey: 'sk-oa-sticky-1',
        priority: 10
      })
      await openaiScheduler.selectAccountForApiKey(
        { id: 'k-oa', name: 'OAKey' },
        'oa-sess-1',
        'gpt-5'
      )
      // 预热粘性映射读取缓存后，连续命中应为 0 命令 / 0 往返
      await openaiScheduler.selectAccountForApiKey(
        { id: 'k-oa', name: 'OAKey' },
        'oa-sess-1',
        'gpt-5'
      )
      client._resetStats()
      const warmOaSticky = await openaiScheduler.selectAccountForApiKey(
        { id: 'k-oa', name: 'OAKey' },
        'oa-sess-1',
        'gpt-5'
      )
      expect(warmOaSticky).toEqual({ accountId: oaResp.id, accountType: 'openai-responses' })
      expect(client._stats.totalCommands).toBe(0)
      expect(client._stats.roundTrips).toBe(0)

      await openaiScheduler.clearSessionMapping('oa-sess-1')
      expect(await openaiScheduler._getSessionMapping('oa-sess-1')).toBeNull()

      // 3) Claude OAuth getValidAccessToken 0-RTT 热命中、60s 临期不缓存、以及 update/unauthorized/delete 即时失效
      const futureExpiry = Date.now() + 3600 * 1000
      const createdOAuth = await claudeAccountService.createAccount({
        name: 'OAuth-FastToken',
        claudeAiOauth: {
          accessToken: 'oat-initial-token-123',
          refreshToken: 'ort-refresh-token-123',
          expiresAt: futureExpiry,
          scopes: ['user:inference']
        }
      })

      // 16 并发获取有效 accessToken -> singleflight 合并，随后热命中 0 Redis 命令 / 0 往返
      const coldTokens = await Promise.all(
        Array.from({ length: 16 }, () => claudeAccountService.getValidAccessToken(createdOAuth.id))
      )
      expect(coldTokens.every((t) => t === 'oat-initial-token-123')).toBe(true)

      client._resetStats()
      const warmToken = await claudeAccountService.getValidAccessToken(createdOAuth.id)
      expect(warmToken).toBe('oat-initial-token-123')
      expect(client._stats.totalCommands).toBe(0)
      expect(client._stats.roundTrips).toBe(0)

      // updateAccount 更新 OAuth 凭证后必须即时失效旧 token 缓存
      await claudeAccountService.updateAccount(createdOAuth.id, {
        claudeAiOauth: {
          accessToken: 'oat-updated-token-456',
          refreshToken: 'ort-refresh-token-456',
          expiresAt: Date.now() + 7200 * 1000,
          scopes: ['user:inference']
        }
      })
      const afterUpdateToken = await claudeAccountService.getValidAccessToken(createdOAuth.id)
      expect(afterUpdateToken).toBe('oat-updated-token-456')

      // deleteAccount 后必须即时失效，立刻抛出 Account not found
      await claudeAccountService.deleteAccount(createdOAuth.id)
      await expect(claudeAccountService.getValidAccessToken(createdOAuth.id)).rejects.toThrow(
        'Account not found'
      )
    })
  })
})
