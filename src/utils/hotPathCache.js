/**
 * hotPathCache - 请求热路径使用的进程内短 TTL 缓存 + singleflight 合并
 *
 * 设计要点：
 * - 每个命名缓存（createCache）都是一个独立的 Map，条目带过期时间，超过 maxEntries 时淘汰最旧条目
 * - getOrLoad(key, loader) 对同一 key 的并发加载只执行一次 loader（singleflight），
 *   其余调用方共享同一个 Promise
 * - delete/clear 会提升 key 的版本号：加载过程中发生失效时，加载结果不会写回缓存，
 *   避免「失效 -> 旧加载结果回填」导致的脏读
 * - scope：可选的作用域对象（例如 Redis client 引用）。作用域变化时条目自动视为未命中，
 *   用于测试中替换 mock client 或重连后自动失效
 * - 全局开关：
 *     HOT_PATH_CACHE=false              完全禁用（只保留直通调用）
 *     NODE_ENV=test                     默认禁用缓存，避免跨用例的 mock 状态串扰；
 *                                       测试可通过 HOT_PATH_CACHE=true 或 setEnabled(true) 显式开启
 * - createThrottle：按 key 节流的门（用于 lastUsedAt 等低价值写入的去抖）
 */

const registry = new Map()
let enabledOverride = null

function isEnabled() {
  if (enabledOverride !== null) {
    return enabledOverride
  }
  const flag = process.env.HOT_PATH_CACHE
  if (flag === 'false' || flag === '0') {
    return false
  }
  if (flag === 'true' || flag === '1') {
    return true
  }
  return process.env.NODE_ENV !== 'test'
}

/**
 * 显式覆盖全局开关（主要用于测试）。传入 null 恢复按环境变量判断。
 */
function setEnabled(value) {
  enabledOverride = value === null || value === undefined ? null : Boolean(value)
  if (!isEnabled()) {
    invalidateAll()
  }
}

function readTtlFromEnv(envName, fallbackMs) {
  if (!envName) {
    return fallbackMs
  }
  const raw = process.env[envName]
  if (raw === undefined || raw === '') {
    return fallbackMs
  }
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackMs
}

class HotPathCache {
  constructor(name, options = {}) {
    this.name = name
    this.defaultTtlMs = options.ttlMs ?? 3000
    this.ttlEnv = options.ttlEnv || null
    this.maxEntries = options.maxEntries ?? 10000
    this.entries = new Map()
    this.inflight = new Map()
    this.versions = new Map()
    this.globalVersion = 0
    this.stats = { hits: 0, misses: 0, loads: 0, coalesced: 0, invalidations: 0 }
  }

  get ttlMs() {
    return readTtlFromEnv(this.ttlEnv, this.defaultTtlMs)
  }

  isActive() {
    return isEnabled() && this.ttlMs > 0
  }

  _version(key) {
    return `${this.globalVersion}:${this.versions.get(key) || 0}`
  }

  get(key, scope = undefined) {
    if (!this.isActive()) {
      return undefined
    }
    const entry = this.entries.get(key)
    if (!entry) {
      return undefined
    }
    if (entry.expiresAt <= Date.now() || entry.scope !== scope) {
      this.entries.delete(key)
      return undefined
    }
    return entry.value
  }

  has(key, scope = undefined) {
    return this.get(key, scope) !== undefined
  }

  set(key, value, options = {}) {
    if (!this.isActive() || value === undefined) {
      return
    }
    const ttlMs = options.ttlMs ?? this.ttlMs
    if (ttlMs <= 0) {
      return
    }
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      // Map 保持插入顺序，删除最早插入的条目
      const oldestKey = this.entries.keys().next().value
      this.entries.delete(oldestKey)
    }
    this.entries.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
      scope: options.scope
    })
  }

  delete(key) {
    this.entries.delete(key)
    this.inflight.delete(key)
    this.versions.set(key, (this.versions.get(key) || 0) + 1)
    this.stats.invalidations++
  }

  clear() {
    this.entries.clear()
    this.inflight.clear()
    this.versions.clear()
    this.globalVersion++
    this.stats.invalidations++
  }

  /**
   * 读取缓存；未命中时通过 loader 加载（并发合并）。
   * @param {string} key
   * @param {Function} loader - 返回 Promise 的加载函数
   * @param {Object} options
   * @param {*} options.scope - 作用域对象，变化时视为未命中
   * @param {number} options.ttlMs - 覆盖默认 TTL
   * @param {Function} options.shouldCache - (value) => boolean，决定是否缓存结果（默认缓存非 null/undefined）
   */
  async getOrLoad(key, loader, options = {}) {
    if (!this.isActive()) {
      return loader()
    }

    const { scope } = options
    const cached = this.get(key, scope)
    if (cached !== undefined) {
      this.stats.hits++
      return cached
    }

    const pending = this.inflight.get(key)
    if (pending && pending.scope === scope) {
      this.stats.coalesced++
      return pending.promise
    }

    this.stats.misses++
    this.stats.loads++
    const versionAtStart = this._version(key)
    const shouldCache =
      typeof options.shouldCache === 'function'
        ? options.shouldCache
        : (value) => value !== null && value !== undefined

    const promise = (async () => {
      try {
        const value = await loader()
        if (shouldCache(value) && this._version(key) === versionAtStart) {
          this.set(key, value, { scope, ttlMs: options.ttlMs })
        }
        return value
      } finally {
        const current = this.inflight.get(key)
        if (current && current.promise === promise) {
          this.inflight.delete(key)
        }
      }
    })()

    this.inflight.set(key, { promise, scope })
    return promise
  }

  getStats() {
    return { name: this.name, size: this.entries.size, ttlMs: this.ttlMs, ...this.stats }
  }

  resetStats() {
    this.stats = { hits: 0, misses: 0, loads: 0, coalesced: 0, invalidations: 0 }
  }
}

/**
 * 获取（或创建）命名缓存
 */
function createCache(name, options = {}) {
  if (registry.has(name)) {
    return registry.get(name)
  }
  const cache = new HotPathCache(name, options)
  registry.set(name, cache)
  return cache
}

function getCache(name) {
  return registry.get(name) || null
}

function invalidateAll() {
  for (const cache of registry.values()) {
    cache.clear()
  }
  for (const throttle of throttles.values()) {
    throttle.reset()
  }
}

function getAllStats() {
  return Array.from(registry.values()).map((cache) => cache.getStats())
}

/**
 * 按 key 的节流门：intervalMs 内只允许一次 tryAcquire 成功。
 * 禁用缓存时（例如测试环境）每次都放行，保持原有「每次写入」语义。
 */
class Throttle {
  constructor(name, options = {}) {
    this.name = name
    this.defaultIntervalMs = options.intervalMs ?? 15000
    this.intervalEnv = options.intervalEnv || null
    this.maxEntries = options.maxEntries ?? 50000
    this.lastAt = new Map()
  }

  get intervalMs() {
    return readTtlFromEnv(this.intervalEnv, this.defaultIntervalMs)
  }

  tryAcquire(key, now = Date.now()) {
    const { intervalMs } = this
    if (!isEnabled() || intervalMs <= 0) {
      return true
    }
    const last = this.lastAt.get(key)
    if (last !== undefined && now - last < intervalMs) {
      return false
    }
    if (this.lastAt.size >= this.maxEntries && last === undefined) {
      const oldestKey = this.lastAt.keys().next().value
      this.lastAt.delete(oldestKey)
    }
    // 重新插入以维持近似 LRU 顺序
    this.lastAt.delete(key)
    this.lastAt.set(key, now)
    return true
  }

  release(key) {
    this.lastAt.delete(key)
  }

  reset() {
    this.lastAt.clear()
  }
}

const throttles = new Map()

function createThrottle(name, options = {}) {
  if (throttles.has(name)) {
    return throttles.get(name)
  }
  const throttle = new Throttle(name, options)
  throttles.set(name, throttle)
  return throttle
}

/**
 * 判断 Buffer 解码后是否只包含空白（与 `buf.toString(encoding).trim() === ''` 语义完全一致），
 * 但在常见情况下不分配任何字符串：
 * - 逐字节扫描 ASCII 空白（\t \n \v \f \r 空格），遇到第一个 ASCII 非空白字节立即返回 false
 *   （JSON 请求体通常第一个字节就是 `{` / `[`，因此是 O(1)）
 * - 只有遇到非 ASCII 字节（可能是 NBSP、BOM 等 Unicode 空白）时，才从该偏移处解码剩余部分并 trim，
 *   保证与旧实现结果一致
 * - 非 UTF-8 编码（如 utf-16）直接回退旧实现
 */
function isWhitespaceOnlyBuffer(buf, encoding = 'utf8') {
  if (!buf || buf.length === 0) {
    return true
  }
  const enc = (encoding || 'utf8').toLowerCase()
  if (enc !== 'utf8' && enc !== 'utf-8') {
    return buf.toString(encoding).trim() === ''
  }
  const len = buf.length
  for (let i = 0; i < len; i++) {
    const byte = buf[i]
    if (byte === 0x20 || (byte >= 0x09 && byte <= 0x0d)) {
      continue
    }
    if (byte < 0x80) {
      return false
    }
    // 非 ASCII：前面的字节都是 ASCII，i 一定位于字符边界
    return buf.toString('utf8', i).trim() === ''
  }
  return true
}

module.exports = {
  HotPathCache,
  Throttle,
  createCache,
  getCache,
  createThrottle,
  invalidateAll,
  getAllStats,
  isEnabled,
  setEnabled,
  isWhitespaceOnlyBuffer
}
