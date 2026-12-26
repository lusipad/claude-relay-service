/**
 * LRU (Least Recently Used) 缓存实现
 * 用于缓存解密结果，提高性能同时控制内存使用
 *
 * 基于 Map 的插入顺序实现 O(1) 的 get/set/delete：
 * - 命中时原地更新条目并重新插入（零对象分配）
 * - 覆盖已有键时刷新其 LRU 位置
 * - 保持 cacheMonitor 依赖的 `cache`（Map）、`maxSize`、getStats()/cleanup()/clear()/printStats() 接口
 */

let cachedLogger = null
function getLogger() {
  if (cachedLogger === null) {
    try {
      cachedLogger = require('./logger')
    } catch (_) {
      cachedLogger = false
    }
  }
  return cachedLogger || null
}

function logDebug(message) {
  const logger = getLogger()
  if (logger && typeof logger.debug === 'function') {
    logger.debug(message)
  }
}

class LRUCache {
  constructor(maxSize = 500) {
    this.maxSize = maxSize
    this.cache = new Map()
    this.hits = 0
    this.misses = 0
    this.evictions = 0
    this.lastCleanup = Date.now()
    this.cleanupInterval = 5 * 60 * 1000 // 5分钟清理一次过期项
  }

  /**
   * 当前缓存条目数
   */
  get size() {
    return this.cache.size
  }

  /**
   * 获取缓存值
   * @param {string} key - 缓存键
   * @returns {*} 缓存的值，如果不存在则返回 undefined
   */
  get(key) {
    const now = Date.now()

    // 定期清理
    if (now - this.lastCleanup > this.cleanupInterval) {
      this.cleanup(now)
    }

    const item = this.cache.get(key)
    if (item === undefined) {
      this.misses++
      return undefined
    }

    // 检查是否过期
    if (item.expiry && now > item.expiry) {
      this.cache.delete(key)
      this.misses++
      return undefined
    }

    // 原地更新访问时间并移到最后（最近使用），不分配新对象
    item.lastAccessed = now
    this.cache.delete(key)
    this.cache.set(key, item)

    this.hits++
    return item.value
  }

  /**
   * 设置缓存值
   * @param {string} key - 缓存键
   * @param {*} value - 要缓存的值
   * @param {number} ttl - 生存时间（毫秒），默认5分钟
   */
  set(key, value, ttl = 5 * 60 * 1000) {
    const now = Date.now()
    const expiry = ttl ? now + ttl : null
    const existing = this.cache.get(key)

    if (existing !== undefined) {
      // 覆盖已有键：刷新 LRU 位置（先删除再插入），复用条目对象
      this.cache.delete(key)
      existing.value = value
      existing.createdAt = now
      existing.lastAccessed = now
      existing.expiry = expiry
      this.cache.set(key, existing)
      return
    }

    // 如果缓存已满，删除最少使用的项
    while (this.cache.size >= this.maxSize && this.cache.size > 0) {
      const firstKey = this.cache.keys().next().value
      this.cache.delete(firstKey)
      this.evictions++
    }

    this.cache.set(key, {
      value,
      createdAt: now,
      lastAccessed: now,
      expiry
    })
  }

  /**
   * 判断键是否存在且未过期（不影响命中统计与 LRU 顺序）
   * @param {string} key - 缓存键
   * @returns {boolean}
   */
  has(key) {
    const item = this.cache.get(key)
    if (item === undefined) {
      return false
    }
    if (item.expiry && Date.now() > item.expiry) {
      this.cache.delete(key)
      return false
    }
    return true
  }

  /**
   * 删除指定键
   * @param {string} key - 缓存键
   * @returns {boolean} 是否删除了条目
   */
  delete(key) {
    return this.cache.delete(key)
  }

  /**
   * 清理过期项
   * @param {number} [now] - 当前时间戳（可选，避免重复调用 Date.now()）
   */
  cleanup(now = Date.now()) {
    let cleanedCount = 0

    for (const [key, item] of this.cache) {
      if (item.expiry && now > item.expiry) {
        this.cache.delete(key)
        cleanedCount++
      }
    }

    this.lastCleanup = now
    if (cleanedCount > 0) {
      logDebug(`🧹 LRU Cache: Cleaned ${cleanedCount} expired items`)
    }
    return cleanedCount
  }

  /**
   * 清空缓存
   */
  clear() {
    const { size } = this.cache
    this.cache.clear()
    this.hits = 0
    this.misses = 0
    this.evictions = 0
    logDebug(`🗑️ LRU Cache: Cleared ${size} items`)
  }

  /**
   * 获取缓存统计信息
   */
  getStats() {
    const total = this.hits + this.misses
    const hitRate = total > 0 ? ((this.hits / total) * 100).toFixed(2) : 0

    return {
      size: this.cache.size,
      maxSize: this.maxSize,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      hitRate: `${hitRate}%`,
      total
    }
  }

  /**
   * 打印缓存统计信息
   */
  printStats() {
    const stats = this.getStats()
    const message = `📊 LRU Cache Stats: Size: ${stats.size}/${stats.maxSize}, Hit Rate: ${stats.hitRate}, Hits: ${stats.hits}, Misses: ${stats.misses}, Evictions: ${stats.evictions}`
    const logger = getLogger()
    if (logger && typeof logger.info === 'function') {
      logger.info(message)
    } else {
      console.log(message)
    }
  }
}

module.exports = LRUCache
