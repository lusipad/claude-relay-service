/**
 * Claude Code Headers & Beta Flags 管理服务
 * 负责维护现代 Claude Code CLI (v2.1.x) 默认请求头、按账号捕获最新客户端请求头，
 * 以及合并/规范化 anthropic-version 与 anthropic-beta 标志。
 */

const redis = require('../models/redis')
const logger = require('../utils/logger')
const {
  getCachedConfig,
  setCachedConfig,
  deleteCachedConfig
} = require('../utils/performanceOptimizer')

const DEFAULT_CLAUDE_CODE_VERSION = '2.1.92'
const DEFAULT_CLAUDE_CODE_USER_AGENT = `claude-cli/${DEFAULT_CLAUDE_CODE_VERSION} (external, cli)`
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01'

const ANTHROPIC_BETA_FLAGS = Object.freeze({
  CLAUDE_CODE: 'claude-code-20250219',
  OAUTH: 'oauth-2025-04-20',
  INTERLEAVED_THINKING: 'interleaved-thinking-2025-05-14',
  FINE_GRAINED_TOOL_STREAMING: 'fine-grained-tool-streaming-2025-05-14',
  TOKEN_EFFICIENT_TOOLS: 'token-efficient-tools-2025-02-19',
  CONTEXT_1M: 'context-1m-2025-08-07',
  MESSAGE_THREADS: 'message-threads-2026-08-12',
  PROMPT_CACHING_SCOPE: 'prompt-caching-scope-2026-01-05',
  EFFORT: 'effort-2025-11-24',
  FAST_MODE: 'fast-mode-2026-02-01',
  EXTENDED_CACHE_TTL: 'extended-cache-ttl-2025-04-11',
  OUTPUT_128K: 'output-128k-2025-02-19',
  FILES_API: 'files-api-2025-04-14',
  MCP_CLIENT: 'mcp-client-2025-04-04',
  CODE_EXECUTION: 'code-execution-2025-05-22'
})

const CLAUDE_CLI_UA_CAPTURE_REGEX = /^claude-cli\/([\d.]+(?:[-.][a-zA-Z0-9.-]+)?)\s+\(/i
const CLAUDE_CLI_VERSION_REGEX = /claude-cli\/([\d.]+(?:[-.][a-zA-Z0-9.-]+)?)/i
const LEGACY_HAIKU_3_REGEX = /claude-3(?:[-.]5)?-haiku/i

const MAX_LOCAL_HEADER_CACHE_ENTRIES = 2048

/**
 * Deduplicate and merge comma-separated or array anthropic-beta header values in order,
 * preserving valid client-supplied beta flags without stripping them.
 * @param  {...(string|string[]|null|undefined)} sources
 * @returns {string}
 */
function mergeBetaHeaders(...sources) {
  const merged = []
  const seen = new Set()

  for (let i = 0; i < sources.length; i++) {
    const src = sources[i]
    if (!src) {
      continue
    }
    if (Array.isArray(src)) {
      for (let j = 0; j < src.length; j++) {
        const item = typeof src[j] === 'string' ? src[j].trim() : ''
        if (item && !seen.has(item)) {
          seen.add(item)
          merged.push(item)
        }
      }
      continue
    }
    if (typeof src === 'string') {
      const parts = src.split(',')
      for (let j = 0; j < parts.length; j++) {
        const item = parts[j].trim()
        if (item && !seen.has(item)) {
          seen.add(item)
          merged.push(item)
        }
      }
    }
  }

  return merged.join(',')
}

/**
 * Build the upstream anthropic-beta header for Claude OAuth / Claude Code requests
 * based on target model family/generation while preserving client-supplied beta flags.
 * @param {string|null|undefined} modelId
 * @param  {...(string|string[]|null|undefined)} extraBetaSources
 * @returns {string}
 */
function buildClaudeBetaHeader(modelId, ...extraBetaSources) {
  const lowerModel = typeof modelId === 'string' ? modelId.toLowerCase() : ''
  const isHaiku = lowerModel.includes('haiku')

  let baseBetas
  if (isHaiku) {
    // Legacy Haiku 3 / 3.5 rejects claude-code-20250219 and fine-grained-tool-streaming;
    // Modern Haiku 4.5+ / 5.x supports interleaved thinking + fine-grained tool streaming.
    baseBetas = LEGACY_HAIKU_3_REGEX.test(lowerModel)
      ? [ANTHROPIC_BETA_FLAGS.OAUTH, ANTHROPIC_BETA_FLAGS.INTERLEAVED_THINKING]
      : [
          ANTHROPIC_BETA_FLAGS.OAUTH,
          ANTHROPIC_BETA_FLAGS.INTERLEAVED_THINKING,
          ANTHROPIC_BETA_FLAGS.FINE_GRAINED_TOOL_STREAMING
        ]
  } else {
    baseBetas = [
      ANTHROPIC_BETA_FLAGS.CLAUDE_CODE,
      ANTHROPIC_BETA_FLAGS.OAUTH,
      ANTHROPIC_BETA_FLAGS.INTERLEAVED_THINKING,
      ANTHROPIC_BETA_FLAGS.FINE_GRAINED_TOOL_STREAMING
    ]
  }

  return mergeBetaHeaders(baseBetas, ...extraBetaSources)
}

/**
 * Parse a version string like "2.1.92" or "2.1.92-beta.1" into numeric core + optional prerelease.
 * @param {string} version
 * @returns {{ numbers: number[], prerelease: string }}
 */
function parseVersionSegments(version) {
  const [corePart, ...preParts] = String(version).trim().split('-')
  const numbers = corePart.split('.').map((seg) => {
    const n = parseInt(seg, 10)
    return Number.isFinite(n) ? n : 0
  })
  return {
    numbers,
    prerelease: preParts.join('-')
  }
}

class ClaudeCodeHeadersService {
  constructor() {
    this.defaultVersion = DEFAULT_CLAUDE_CODE_VERSION
    this.defaultUserAgent = DEFAULT_CLAUDE_CODE_USER_AGENT
    this.defaultAnthropicVersion = DEFAULT_ANTHROPIC_VERSION
    this.betaFlags = ANTHROPIC_BETA_FLAGS

    this.defaultHeaders = {
      'x-stainless-retry-count': '0',
      'x-stainless-timeout': '600',
      'x-stainless-lang': 'js',
      'x-stainless-package-version': '0.74.0',
      'x-stainless-os': 'Windows',
      'x-stainless-arch': 'x64',
      'x-stainless-runtime': 'node',
      'x-stainless-runtime-version': 'v22.14.0',
      'anthropic-dangerous-direct-browser-access': 'true',
      'x-app': 'cli',
      'user-agent': DEFAULT_CLAUDE_CODE_USER_AGENT,
      'accept-language': '*',
      'sec-fetch-mode': 'cors'
    }

    // 需要捕获的 Claude Code 特定 headers
    // 注意：不捕获 accept-encoding（避免 zstd 破坏上游响应解压）与请求级 anthropic-beta
    // （避免单次请求的 context-1m 等标志污染账号级默认头）
    this.claudeCodeHeaderKeys = [
      'x-stainless-retry-count',
      'x-stainless-timeout',
      'x-stainless-lang',
      'x-stainless-package-version',
      'x-stainless-os',
      'x-stainless-arch',
      'x-stainless-runtime',
      'x-stainless-runtime-version',
      'x-stainless-helper-method',
      'anthropic-dangerous-direct-browser-access',
      'x-app',
      'user-agent',
      'accept-language',
      'sec-fetch-mode'
    ]

    /** @type {Map<string, string>} */
    this._headerKeyLookup = new Map(this.claudeCodeHeaderKeys.map((k) => [k.toLowerCase(), k]))

    // Headers 缓存 TTL（60秒）
    this.headersCacheTtl = 60000

    /**
     * Bounded local cache storing both positive hits and default-fallback misses
     * so non-Claude-Code traffic does not hit Redis GET on every request.
     * @type {Map<string, { headers: Record<string, string>, version: string|null, isDefault: boolean, expiresAt: number }>}
     */
    this._localCache = new Map()
  }

  mergeBetaHeaders(...sources) {
    return mergeBetaHeaders(...sources)
  }

  buildClaudeBetaHeader(modelId, ...extraBetaSources) {
    return buildClaudeBetaHeader(modelId, ...extraBetaSources)
  }

  _getLocalCache(cacheKey) {
    const entry = this._localCache.get(cacheKey)
    if (!entry) {
      return null
    }
    if (Date.now() > entry.expiresAt) {
      this._localCache.delete(cacheKey)
      return null
    }
    // Refresh LRU order
    this._localCache.delete(cacheKey)
    this._localCache.set(cacheKey, entry)
    return entry
  }

  _setLocalCache(cacheKey, headers, version, isDefault = false) {
    if (this._localCache.has(cacheKey)) {
      this._localCache.delete(cacheKey)
    } else if (this._localCache.size >= MAX_LOCAL_HEADER_CACHE_ENTRIES) {
      const oldestKey = this._localCache.keys().next().value
      if (oldestKey !== undefined) {
        this._localCache.delete(oldestKey)
      }
    }
    this._localCache.set(cacheKey, {
      headers,
      version,
      isDefault,
      expiresAt: Date.now() + this.headersCacheTtl
    })
    setCachedConfig(cacheKey, headers, this.headersCacheTtl)
  }

  /**
   * 从 user-agent 中提取版本号
   */
  extractVersionFromUserAgent(userAgent) {
    if (!userAgent || typeof userAgent !== 'string') {
      return null
    }
    const match = userAgent.match(CLAUDE_CLI_VERSION_REGEX)
    return match ? match[1] : null
  }

  /**
   * 比较版本号（兼容多段版本号与 -beta / -rc 预发布标签）
   * @returns {number} 1 if v1 > v2, -1 if v1 < v2, 0 if equal
   */
  compareVersions(v1, v2) {
    if (!v1 || !v2) {
      return 0
    }
    if (v1 === v2) {
      return 0
    }

    const parsed1 = parseVersionSegments(v1)
    const parsed2 = parseVersionSegments(v2)
    const maxLen = Math.max(parsed1.numbers.length, parsed2.numbers.length)

    for (let i = 0; i < maxLen; i++) {
      const p1 = parsed1.numbers[i] || 0
      const p2 = parsed2.numbers[i] || 0
      if (p1 > p2) {
        return 1
      }
      if (p1 < p2) {
        return -1
      }
    }

    // Release version > prerelease of same core version (e.g. 2.1.92 > 2.1.92-beta.1)
    if (!parsed1.prerelease && parsed2.prerelease) {
      return 1
    }
    if (parsed1.prerelease && !parsed2.prerelease) {
      return -1
    }
    if (parsed1.prerelease !== parsed2.prerelease) {
      return parsed1.prerelease.localeCompare(parsed2.prerelease, undefined, { numeric: true }) > 0
        ? 1
        : -1
    }

    return 0
  }

  /**
   * 从客户端 headers 中单次扫描提取 Claude Code 相关的 headers（无中间对象分配）
   */
  extractClaudeCodeHeaders(clientHeaders) {
    const headers = {}
    if (!clientHeaders || typeof clientHeaders !== 'object') {
      return headers
    }

    const keys = Object.keys(clientHeaders)
    for (let i = 0; i < keys.length; i++) {
      const rawKey = keys[i]
      const value = clientHeaders[rawKey]
      if (!value) {
        continue
      }
      const canonical =
        this._headerKeyLookup.get(rawKey) || this._headerKeyLookup.get(rawKey.toLowerCase())
      if (canonical) {
        headers[canonical] = value
      }
    }

    return headers
  }

  /**
   * 存储账号的 Claude Code headers
   */
  async storeAccountHeaders(accountId, clientHeaders) {
    try {
      if (!accountId) {
        return
      }
      const extractedHeaders = this.extractClaudeCodeHeaders(clientHeaders)

      const userAgent = extractedHeaders['user-agent']
      if (!userAgent || !CLAUDE_CLI_UA_CAPTURE_REGEX.test(userAgent)) {
        return
      }

      const version = this.extractVersionFromUserAgent(userAgent)
      if (!version) {
        logger.warn(`⚠️ Failed to extract version from user-agent: ${userAgent}`)
        return
      }

      const key = `claude_code_headers:${accountId}`

      // Fast path: skip Redis GET when local cache already knows stored version >= incoming version
      const localEntry = this._getLocalCache(key)
      if (localEntry && !localEntry.isDefault && localEntry.version) {
        if (this.compareVersions(version, localEntry.version) <= 0) {
          return
        }
      }

      const redisClient = typeof redis.getClient === 'function' ? redis.getClient() : null
      if (!redisClient) {
        return
      }

      const currentData = await redisClient.get(key)
      if (currentData) {
        const current = JSON.parse(currentData)
        const currentVersion =
          current.version || this.extractVersionFromUserAgent(current.headers?.['user-agent'])

        if (currentVersion && this.compareVersions(version, currentVersion) <= 0) {
          this._setLocalCache(key, current.headers, currentVersion, false)
          return
        }
      }

      const data = {
        headers: extractedHeaders,
        version,
        updatedAt: new Date().toISOString()
      }

      await redisClient.setex(key, 86400 * 7, JSON.stringify(data))
      this._setLocalCache(key, extractedHeaders, version, false)

      logger.info(`✅ Stored Claude Code headers for account ${accountId}, version: ${version}`)
    } catch (error) {
      logger.error(`❌ Failed to store Claude Code headers for account ${accountId}:`, error)
    }
  }

  /**
   * 获取账号的 Claude Code headers（带正/负向内存缓存）
   */
  async getAccountHeaders(accountId) {
    const cacheKey = `claude_code_headers:${accountId}`

    const localHit = this._getLocalCache(cacheKey)
    if (localHit) {
      return localHit.headers
    }

    const cached = getCachedConfig(cacheKey)
    if (cached) {
      return cached
    }

    try {
      const redisClient = typeof redis.getClient === 'function' ? redis.getClient() : null
      const data = redisClient ? await redisClient.get(cacheKey) : null

      if (data) {
        const parsed = JSON.parse(data)
        const storedVersion =
          parsed.version || this.extractVersionFromUserAgent(parsed.headers?.['user-agent'])
        logger.debug(
          `📋 Retrieved Claude Code headers for account ${accountId}, version: ${storedVersion}`
        )
        this._setLocalCache(cacheKey, parsed.headers, storedVersion, false)
        return parsed.headers
      }

      // Cache fallback miss in memory too so non-Claude-Code requests avoid per-request Redis GET
      logger.debug(`📋 Using default Claude Code headers for account ${accountId}`)
      this._setLocalCache(cacheKey, this.defaultHeaders, this.defaultVersion, true)
      return this.defaultHeaders
    } catch (error) {
      logger.error(`❌ Failed to get Claude Code headers for account ${accountId}:`, error)
      return this.defaultHeaders
    }
  }

  /**
   * 清除账号的 Claude Code headers
   */
  async clearAccountHeaders(accountId) {
    try {
      const cacheKey = `claude_code_headers:${accountId}`
      this._localCache.delete(cacheKey)
      deleteCachedConfig(cacheKey)
      const redisClient = typeof redis.getClient === 'function' ? redis.getClient() : null
      if (redisClient) {
        await redisClient.del(cacheKey)
      }
      logger.info(`🗑️ Cleared Claude Code headers for account ${accountId}`)
    } catch (error) {
      logger.error(`❌ Failed to clear Claude Code headers for account ${accountId}:`, error)
    }
  }

  /**
   * 清空本地内存缓存（供测试或热重载使用）
   */
  clearMemoryCache() {
    for (const key of this._localCache.keys()) {
      deleteCachedConfig(key)
    }
    this._localCache.clear()
  }

  /**
   * 获取所有账号的 headers 信息（优先使用 mget 批量读取替代逐条 get）
   */
  async getAllAccountHeaders() {
    try {
      const pattern = 'claude_code_headers:*'
      const keys = await redis.scanKeys(pattern)
      if (!Array.isArray(keys) || keys.length === 0) {
        return {}
      }

      const redisClient = typeof redis.getClient === 'function' ? redis.getClient() : null
      if (!redisClient) {
        return {}
      }

      const results = {}
      if (typeof redisClient.mget === 'function') {
        const values = await redisClient.mget(keys)
        for (let i = 0; i < keys.length; i++) {
          const raw = values[i]
          if (raw) {
            const accountId = keys[i].replace('claude_code_headers:', '')
            results[accountId] = JSON.parse(raw)
          }
        }
        return results
      }

      for (const key of keys) {
        const accountId = key.replace('claude_code_headers:', '')
        const data = await redisClient.get(key)
        if (data) {
          results[accountId] = JSON.parse(data)
        }
      }

      return results
    } catch (error) {
      logger.error('❌ Failed to get all account headers:', error)
      return {}
    }
  }
}

const instance = new ClaudeCodeHeadersService()
instance.ClaudeCodeHeadersService = ClaudeCodeHeadersService
instance.DEFAULT_CLAUDE_CODE_VERSION = DEFAULT_CLAUDE_CODE_VERSION
instance.DEFAULT_CLAUDE_CODE_USER_AGENT = DEFAULT_CLAUDE_CODE_USER_AGENT
instance.DEFAULT_ANTHROPIC_VERSION = DEFAULT_ANTHROPIC_VERSION
instance.ANTHROPIC_BETA_FLAGS = ANTHROPIC_BETA_FLAGS
instance.mergeBetaHeaders = mergeBetaHeaders
instance.buildClaudeBetaHeader = buildClaudeBetaHeader

module.exports = instance
