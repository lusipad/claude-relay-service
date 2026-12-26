const http = require('http')
const https = require('https')
const { SocksProxyAgent } = require('socks-proxy-agent')
const { HttpsProxyAgent } = require('https-proxy-agent')
const logger = require('./logger')
const config = require('../../config/config')

// 代理 Agent 缓存上限：动态代理配置（如按账户轮换的代理）也不会无限增长导致内存泄漏
const AGENT_CACHE_MAX_SIZE = 500

// 连接池默认值（Keep-Alive 复用 TCP/TLS 连接，LIFO + 15s 空闲回收避免囤积多余空闲 TLS socket）
const DEFAULT_KEEP_ALIVE_MSECS = 30000
const DEFAULT_MAX_SOCKETS = 256
const DEFAULT_MAX_FREE_SOCKETS = 32
const DEFAULT_FREE_SOCKET_TIMEOUT = 15000
const DEFAULT_SCHEDULING = 'lifo'

const KEY_SEP = '\u0000'

const isPositiveNumber = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0
const isNonNegativeNumber = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/**
 * 统一的代理创建工具
 * 支持 SOCKS5 和 HTTP/HTTPS 代理，可配置 IPv4/IPv6 与持久 Keep-Alive 连接池
 */
class ProxyHelper {
  // 缓存代理 Agent，避免重复创建浪费连接（有界，按最久未使用淘汰）
  static _agentCache = new Map()
  static _agentCacheMaxSize = AGENT_CACHE_MAX_SIZE
  static _defaultHttpAgent = null
  static _defaultHttpsAgent = null

  /**
   * 解析连接池配置（Keep-Alive 默认开启，仅当 keepAlive === false 时关闭）
   * @param {object} [callOptions] - createProxyAgent 调用方传入的覆盖选项
   * @returns {object} 传给 Agent 构造函数的公共选项
   * @private
   */
  static _resolveAgentPoolOptions(callOptions = {}) {
    const proxySettings = config.proxy || {}
    const rawKeepAlive =
      callOptions && typeof callOptions.keepAlive === 'boolean'
        ? callOptions.keepAlive
        : proxySettings.keepAlive
    const keepAlive = rawKeepAlive !== false
    const options = { keepAlive }

    if (keepAlive) {
      options.keepAliveMsecs = DEFAULT_KEEP_ALIVE_MSECS
      options.maxSockets = DEFAULT_MAX_SOCKETS
      options.maxFreeSockets = DEFAULT_MAX_FREE_SOCKETS
      options.freeSocketTimeout = DEFAULT_FREE_SOCKET_TIMEOUT
      options.scheduling = DEFAULT_SCHEDULING
    }

    if (isPositiveNumber(proxySettings.maxSockets)) {
      options.maxSockets = proxySettings.maxSockets
    }

    if (isNonNegativeNumber(proxySettings.maxFreeSockets)) {
      options.maxFreeSockets = proxySettings.maxFreeSockets
    }

    if (isPositiveNumber(proxySettings.freeSocketTimeout)) {
      options.freeSocketTimeout = proxySettings.freeSocketTimeout
    }

    if (isPositiveNumber(proxySettings.timeout)) {
      options.timeout = proxySettings.timeout
    }

    return options
  }

  /**
   * 构造确定性的缓存键（字符串拼接，避免每个请求 JSON.stringify 一个临时对象）
   * @private
   */
  static _buildCacheKey(proxy, family, poolOptions) {
    return `${proxy.type}${KEY_SEP}${proxy.host}${KEY_SEP}${proxy.port}${KEY_SEP}${
      proxy.username || ''
    }${KEY_SEP}${proxy.password || ''}${KEY_SEP}${family}${KEY_SEP}${
      poolOptions.keepAlive
    }${KEY_SEP}${poolOptions.maxSockets}${KEY_SEP}${poolOptions.maxFreeSockets}${KEY_SEP}${
      poolOptions.freeSocketTimeout
    }${KEY_SEP}${poolOptions.timeout}`
  }

  /**
   * 仅销毁 Agent 的空闲 socket（被淘汰的 Agent 可能仍有进行中的请求，不能 destroy() 整个 Agent）
   * @private
   */
  static _destroyFreeSockets(agent) {
    const freeSockets = agent && agent.freeSockets
    if (!freeSockets) {
      return
    }
    for (const name of Object.keys(freeSockets)) {
      const sockets = freeSockets[name]
      if (!sockets) {
        continue
      }
      for (const socket of sockets.slice()) {
        try {
          socket.destroy()
        } catch (_) {
          // ignore
        }
      }
    }
  }

  /**
   * 写入有界缓存，超出上限时淘汰最久未使用的条目
   * @private
   */
  static _cacheAgent(cacheKey, agent) {
    const cache = ProxyHelper._agentCache
    while (cache.size >= ProxyHelper._agentCacheMaxSize && cache.size > 0) {
      const oldestKey = cache.keys().next().value
      const oldestAgent = cache.get(oldestKey)
      cache.delete(oldestKey)
      ProxyHelper._destroyFreeSockets(oldestAgent)
    }
    cache.set(cacheKey, agent)
  }

  /**
   * 创建代理 Agent
   * @param {object|string|null} proxyConfig - 代理配置对象或 JSON 字符串
   * @param {object} options - 额外选项
   * @param {boolean|number} options.useIPv4 - 是否使用 IPv4 (true=IPv4, false=IPv6, undefined=auto)
   * @param {boolean} [options.keepAlive] - 可选覆盖 Keep-Alive 开关
   * @returns {Agent|null} 代理 Agent 实例或 null
   */
  static createProxyAgent(proxyConfig, options = {}) {
    if (!proxyConfig) {
      return null
    }

    try {
      // 解析代理配置
      const proxy = typeof proxyConfig === 'string' ? JSON.parse(proxyConfig) : proxyConfig

      // 验证必要字段
      if (!proxy || !proxy.type || !proxy.host || !proxy.port) {
        logger.warn('⚠️ Invalid proxy configuration: missing required fields (type, host, port)')
        return null
      }

      // 获取 IPv4/IPv6 配置
      const useIPv4 = ProxyHelper._getIPFamilyPreference(options && options.useIPv4)

      // 配置连接池与 Keep-Alive
      const agentCommonOptions = ProxyHelper._resolveAgentPoolOptions(options)

      // 缓存键：保证相同配置的代理可复用
      const cacheKey = ProxyHelper._buildCacheKey(proxy, useIPv4, agentCommonOptions)

      const cache = ProxyHelper._agentCache
      const cached = cache.get(cacheKey)
      if (cached !== undefined) {
        // 刷新 LRU 位置
        cache.delete(cacheKey)
        cache.set(cacheKey, cached)
        return cached
      }

      // 构建认证信息
      const auth = proxy.username && proxy.password ? `${proxy.username}:${proxy.password}@` : ''
      let agent = null

      // 根据代理类型创建 Agent
      if (proxy.type === 'socks5') {
        const socksUrl = `socks5h://${auth}${proxy.host}:${proxy.port}`
        const socksOptions = { ...agentCommonOptions }

        // 设置 IP 协议族（如果指定）
        if (useIPv4 !== null) {
          socksOptions.family = useIPv4 ? 4 : 6
        }

        agent = new SocksProxyAgent(socksUrl, socksOptions)
      } else if (proxy.type === 'http' || proxy.type === 'https') {
        const proxyUrl = `${proxy.type}://${auth}${proxy.host}:${proxy.port}`
        const httpOptions = { ...agentCommonOptions }

        // HttpsProxyAgent 支持 family 参数（通过底层的 agent-base）
        if (useIPv4 !== null) {
          httpOptions.family = useIPv4 ? 4 : 6
        }

        agent = new HttpsProxyAgent(proxyUrl, httpOptions)
      } else {
        logger.warn(`⚠️ Unsupported proxy type: ${proxy.type}`)
        return null
      }

      if (agent) {
        ProxyHelper._cacheAgent(cacheKey, agent)
      }

      return agent
    } catch (error) {
      logger.warn('⚠️ Failed to create proxy agent:', error.message)
      return null
    }
  }

  /**
   * 直连上游时使用的共享 Keep-Alive 选项
   * @private
   */
  static _directAgentOptions() {
    const proxySettings = config.proxy || {}
    const options = {
      keepAlive: true,
      keepAliveMsecs: DEFAULT_KEEP_ALIVE_MSECS,
      maxSockets: isPositiveNumber(proxySettings.maxSockets)
        ? proxySettings.maxSockets
        : DEFAULT_MAX_SOCKETS,
      maxFreeSockets: isNonNegativeNumber(proxySettings.maxFreeSockets)
        ? proxySettings.maxFreeSockets
        : DEFAULT_MAX_FREE_SOCKETS,
      freeSocketTimeout: isPositiveNumber(proxySettings.freeSocketTimeout)
        ? proxySettings.freeSocketTimeout
        : DEFAULT_FREE_SOCKET_TIMEOUT,
      scheduling: DEFAULT_SCHEDULING
    }
    return options
  }

  /**
   * 获取直连 HTTP 上游的共享 Keep-Alive Agent（单例）
   * @returns {http.Agent}
   */
  static getDefaultHttpAgent() {
    if (!ProxyHelper._defaultHttpAgent) {
      ProxyHelper._defaultHttpAgent = new http.Agent(ProxyHelper._directAgentOptions())
    }
    return ProxyHelper._defaultHttpAgent
  }

  /**
   * 获取直连 HTTPS 上游的共享 Keep-Alive Agent（单例，复用 TLS 会话与连接）
   * @returns {https.Agent}
   */
  static getDefaultHttpsAgent() {
    if (!ProxyHelper._defaultHttpsAgent) {
      ProxyHelper._defaultHttpsAgent = new https.Agent(ProxyHelper._directAgentOptions())
    }
    return ProxyHelper._defaultHttpsAgent
  }

  /**
   * 获取 axios 请求使用的 Agent 配置（代理与直连均复用持久 Keep-Alive 连接池）
   * @param {object|string|null} proxyConfig - 代理配置
   * @param {object} options - 透传给 createProxyAgent 的选项
   * @returns {{httpAgent: object, httpsAgent: object, proxy: false}}
   */
  static getAxiosAgentConfig(proxyConfig, options = {}) {
    const proxyAgent = proxyConfig ? ProxyHelper.createProxyAgent(proxyConfig, options) : null
    if (proxyAgent) {
      return { httpAgent: proxyAgent, httpsAgent: proxyAgent, proxy: false }
    }
    return {
      httpAgent: ProxyHelper.getDefaultHttpAgent(),
      httpsAgent: ProxyHelper.getDefaultHttpsAgent(),
      proxy: false
    }
  }

  /**
   * 连接池诊断信息
   * @returns {{cachedProxyAgents: number, maxCachedProxyAgents: number}}
   */
  static getAgentCacheStats() {
    return {
      cachedProxyAgents: ProxyHelper._agentCache.size,
      maxCachedProxyAgents: ProxyHelper._agentCacheMaxSize
    }
  }

  /**
   * 销毁所有缓存的 Agent（用于优雅关闭与测试）
   */
  static destroyAgents() {
    for (const agent of ProxyHelper._agentCache.values()) {
      try {
        agent.destroy()
      } catch (_) {
        // ignore
      }
    }
    ProxyHelper._agentCache.clear()
    for (const key of ['_defaultHttpAgent', '_defaultHttpsAgent']) {
      if (ProxyHelper[key]) {
        try {
          ProxyHelper[key].destroy()
        } catch (_) {
          // ignore
        }
        ProxyHelper[key] = null
      }
    }
  }

  /**
   * 获取 IP 协议族偏好设置
   * @param {boolean|number|string} preference - 用户偏好设置
   * @returns {boolean|null} true=IPv4, false=IPv6, null=auto
   * @private
   */
  static _getIPFamilyPreference(preference) {
    // 如果没有指定偏好，使用配置文件或默认值
    if (preference === undefined) {
      // 从配置文件读取默认设置，默认使用 IPv4
      const defaultUseIPv4 = config.proxy?.useIPv4
      if (defaultUseIPv4 !== undefined) {
        return defaultUseIPv4
      }
      // 默认值：IPv4（兼容性更好）
      return true
    }

    // 处理各种输入格式
    if (typeof preference === 'boolean') {
      return preference
    }
    if (typeof preference === 'number') {
      return preference === 4 ? true : preference === 6 ? false : null
    }
    if (typeof preference === 'string') {
      const lower = preference.toLowerCase()
      if (lower === 'ipv4' || lower === '4') {
        return true
      }
      if (lower === 'ipv6' || lower === '6') {
        return false
      }
      if (lower === 'auto' || lower === 'both') {
        return null
      }
    }

    // 无法识别的值，返回默认（IPv4）
    return true
  }

  /**
   * 验证代理配置
   * @param {object|string} proxyConfig - 代理配置
   * @returns {boolean} 是否有效
   */
  static validateProxyConfig(proxyConfig) {
    if (!proxyConfig) {
      return false
    }

    try {
      const proxy = typeof proxyConfig === 'string' ? JSON.parse(proxyConfig) : proxyConfig

      // 检查必要字段
      if (!proxy.type || !proxy.host || !proxy.port) {
        return false
      }

      // 检查支持的类型
      if (!['socks5', 'http', 'https'].includes(proxy.type)) {
        return false
      }

      // 检查端口范围
      const port = parseInt(proxy.port)
      if (isNaN(port) || port < 1 || port > 65535) {
        return false
      }

      return true
    } catch (error) {
      return false
    }
  }

  /**
   * 获取代理配置的描述信息
   * @param {object|string} proxyConfig - 代理配置
   * @returns {string} 代理描述
   */
  static getProxyDescription(proxyConfig) {
    if (!proxyConfig) {
      return 'No proxy'
    }

    try {
      const proxy = typeof proxyConfig === 'string' ? JSON.parse(proxyConfig) : proxyConfig
      const hasAuth = proxy.username && proxy.password
      return `${proxy.type}://${proxy.host}:${proxy.port}${hasAuth ? ' (with auth)' : ''}`
    } catch (error) {
      return 'Invalid proxy config'
    }
  }

  /**
   * 脱敏代理配置信息用于日志记录
   * @param {object|string} proxyConfig - 代理配置
   * @returns {string} 脱敏后的代理信息
   */
  static maskProxyInfo(proxyConfig) {
    if (!proxyConfig) {
      return 'No proxy'
    }

    try {
      const proxy = typeof proxyConfig === 'string' ? JSON.parse(proxyConfig) : proxyConfig

      let proxyDesc = `${proxy.type}://${proxy.host}:${proxy.port}`

      // 如果有认证信息，进行脱敏处理
      if (proxy.username && proxy.password) {
        const maskedUsername =
          proxy.username.length <= 2
            ? proxy.username
            : proxy.username[0] +
              '*'.repeat(Math.max(1, proxy.username.length - 2)) +
              proxy.username.slice(-1)
        const maskedPassword = '*'.repeat(Math.min(8, proxy.password.length))
        proxyDesc += ` (auth: ${maskedUsername}:${maskedPassword})`
      }

      return proxyDesc
    } catch (error) {
      return 'Invalid proxy config'
    }
  }

  /**
   * 创建代理 Agent（兼容旧的函数接口）
   * @param {object|string|null} proxyConfig - 代理配置
   * @param {boolean} useIPv4 - 是否使用 IPv4
   * @returns {Agent|null} 代理 Agent 实例或 null
   * @deprecated 使用 createProxyAgent 替代
   */
  static createProxy(proxyConfig, useIPv4 = true) {
    logger.warn('⚠️ ProxyHelper.createProxy is deprecated, use createProxyAgent instead')
    return ProxyHelper.createProxyAgent(proxyConfig, { useIPv4 })
  }
}

module.exports = ProxyHelper
