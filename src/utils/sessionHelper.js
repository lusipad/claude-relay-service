const crypto = require('crypto')
const logger = require('./logger')
const metadataUserIdHelper = require('./metadataUserIdHelper')

const USER_ID_SESSION_CACHE_MAX = 1024

class SessionHelper {
  constructor() {
    this._userIdSessionCache = new Map()
  }

  /**
   * 从 metadata.user_id 提取 sessionId，带 1024 条上限的 LRU Map 缓存，避免重复正则/JSON 解析
   * @param {*} userId
   * @returns {string|null}
   */
  _extractCachedSessionId(userId) {
    if (typeof userId !== 'string' || !userId) {
      return null
    }
    if (userId.length > 512) {
      return metadataUserIdHelper.extractSessionId(userId)
    }

    if (this._userIdSessionCache.has(userId)) {
      const cached = this._userIdSessionCache.get(userId)
      this._userIdSessionCache.delete(userId)
      this._userIdSessionCache.set(userId, cached)
      return cached
    }

    const sessionId = metadataUserIdHelper.extractSessionId(userId)
    if (this._userIdSessionCache.size >= USER_ID_SESSION_CACHE_MAX) {
      const oldestKey = this._userIdSessionCache.keys().next().value
      this._userIdSessionCache.delete(oldestKey)
    }
    this._userIdSessionCache.set(userId, sessionId)
    return sessionId
  }

  /**
   * 基于 fastJsonEnvelope 扫描结果直接生成会话哈希，避免触发整包 JSON.parse
   * @param {Object} envelope - scanJsonEnvelope 返回的信封摘要
   * @param {Buffer|Function|null} [rawBufOrFallback] - 原始 Buffer 或惰性获取 req.body 的回调
   * @param {Function|null} [fallbackBodyGetter] - 当存在 cache_control 时的惰性回退回调
   * @returns {string|null}
   */
  generateSessionHashFromEnvelope(envelope, rawBufOrFallback = null, fallbackBodyGetter = null) {
    if (!envelope || typeof envelope !== 'object') {
      return null
    }

    // 1. 最高优先级：metadata.user_id 中的 session UUID（零 JSON.parse + 1024 条 Map 缓存）
    if (envelope.userId) {
      const sessionId = this._extractCachedSessionId(envelope.userId)
      if (sessionId) {
        logger.debug(`📋 Session ID extracted from envelope metadata.user_id: ${sessionId}`)
        return sessionId
      }
    }

    const rawBuf = Buffer.isBuffer(rawBufOrFallback) ? rawBufOrFallback : null
    const getBody =
      typeof fallbackBodyGetter === 'function'
        ? fallbackBodyGetter
        : typeof rawBufOrFallback === 'function'
          ? rawBufOrFallback
          : null

    // 2. 无 cache_control 且有原始 Buffer 时，仅解码 system 或 messages[0] 切片，跳过多 MB 消息数组
    if (rawBuf && !envelope.hasCacheControl) {
      if (
        envelope.hasSystem &&
        envelope.systemValueStart >= 0 &&
        envelope.systemValueEnd > envelope.systemValueStart
      ) {
        try {
          const system = JSON.parse(
            rawBuf.toString('utf8', envelope.systemValueStart, envelope.systemValueEnd)
          )
          let systemText = ''
          if (typeof system === 'string') {
            systemText = system
          } else if (Array.isArray(system)) {
            systemText = system.map((part) => part?.text || '').join('')
          }
          if (systemText) {
            const hash = crypto
              .createHash('sha256')
              .update(systemText)
              .digest('hex')
              .substring(0, 32)
            logger.debug(`📋 Session hash generated from envelope system slice: ${hash}`)
            return hash
          }
        } catch {
          // 切片解析异常时继续回退
        }
      }

      if (
        envelope.firstMessageStart >= 0 &&
        envelope.firstMessageEnd > envelope.firstMessageStart
      ) {
        try {
          const firstMessage = JSON.parse(
            rawBuf.toString('utf8', envelope.firstMessageStart, envelope.firstMessageEnd)
          )
          if (firstMessage && typeof firstMessage === 'object') {
            let firstMessageText = ''
            if (typeof firstMessage.content === 'string') {
              firstMessageText = firstMessage.content
            } else if (Array.isArray(firstMessage.content)) {
              firstMessageText = firstMessage.content
                .filter((part) => part && part.type === 'text')
                .map((part) => part.text || '')
                .join('')
            }
            if (firstMessageText) {
              const hash = crypto
                .createHash('sha256')
                .update(firstMessageText)
                .digest('hex')
                .substring(0, 32)
              logger.debug(`📋 Session hash generated from envelope first message slice: ${hash}`)
              return hash
            }
          }
        } catch {
          // 切片解析异常时继续回退
        }
      }

      return null
    }

    if (getBody) {
      return this.generateSessionHash(getBody())
    }

    return null
  }

  /**
   * 生成会话哈希，用于sticky会话保持
   * 基于Anthropic的prompt caching机制，优先使用metadata中的session ID
   * @param {Object} requestBody - 请求体（或 fastJsonEnvelope 信封对象）
   * @returns {string|null} - 32字符的会话哈希，如果无法生成则返回null
   */
  generateSessionHash(requestBody) {
    if (!requestBody || typeof requestBody !== 'object') {
      return null
    }

    if (requestBody._isFastJsonEnvelope === true) {
      return this.generateSessionHashFromEnvelope(requestBody)
    }

    // 1. 最高优先级：使用metadata中的session ID（直接使用，无需hash）
    if (requestBody.metadata && requestBody.metadata.user_id) {
      const sessionId = this._extractCachedSessionId(requestBody.metadata.user_id)
      if (sessionId) {
        logger.debug(`📋 Session ID extracted from metadata.user_id: ${sessionId}`)
        return sessionId
      }
    }

    let cacheableContent = ''
    const system = requestBody.system || ''
    const messages = requestBody.messages || []

    // 2. 提取带有cache_control: {"type": "ephemeral"}的内容
    // 检查system中的cacheable内容
    if (Array.isArray(system)) {
      for (const part of system) {
        if (part && part.cache_control && part.cache_control.type === 'ephemeral') {
          cacheableContent += part.text || ''
        }
      }
    }

    // 检查messages中的cacheable内容
    for (const msg of messages) {
      const content = msg.content || ''
      let hasCacheControl = false

      if (Array.isArray(content)) {
        for (const part of content) {
          if (part && part.cache_control && part.cache_control.type === 'ephemeral') {
            hasCacheControl = true
            break
          }
        }
      } else if (
        typeof content === 'string' &&
        msg.cache_control &&
        msg.cache_control.type === 'ephemeral'
      ) {
        hasCacheControl = true
      }

      if (hasCacheControl) {
        for (const message of messages) {
          let messageText = ''
          if (typeof message.content === 'string') {
            messageText = message.content
          } else if (Array.isArray(message.content)) {
            messageText = message.content
              .filter((part) => part.type === 'text')
              .map((part) => part.text || '')
              .join('')
          }

          if (messageText) {
            cacheableContent += messageText
            break
          }
        }
        break
      }
    }

    // 3. 如果有cacheable内容，直接使用
    if (cacheableContent) {
      const hash = crypto
        .createHash('sha256')
        .update(cacheableContent)
        .digest('hex')
        .substring(0, 32)
      logger.debug(`📋 Session hash generated from cacheable content: ${hash}`)
      return hash
    }

    // 4. Fallback: 使用system内容
    if (system) {
      let systemText = ''
      if (typeof system === 'string') {
        systemText = system
      } else if (Array.isArray(system)) {
        systemText = system.map((part) => part.text || '').join('')
      }

      if (systemText) {
        const hash = crypto.createHash('sha256').update(systemText).digest('hex').substring(0, 32)
        logger.debug(`📋 Session hash generated from system content: ${hash}`)
        return hash
      }
    }

    // 5. 最后fallback: 使用第一条消息内容
    if (messages.length > 0) {
      const firstMessage = messages[0]
      let firstMessageText = ''

      if (typeof firstMessage.content === 'string') {
        firstMessageText = firstMessage.content
      } else if (Array.isArray(firstMessage.content)) {
        if (!firstMessage.content) {
          logger.error('📋 Session hash generated from first message failed: ', firstMessage)
        }

        firstMessageText = firstMessage.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text || '')
          .join('')
      }

      if (firstMessageText) {
        const hash = crypto
          .createHash('sha256')
          .update(firstMessageText)
          .digest('hex')
          .substring(0, 32)
        logger.debug(`📋 Session hash generated from first message: ${hash}`)
        return hash
      }
    }

    // 无法生成会话哈希
    logger.debug('📋 Unable to generate session hash - no suitable content found')
    return null
  }

  /**
   * 获取会话的Redis键名
   * @param {string} sessionHash - 会话哈希
   * @returns {string} - Redis键名
   */
  getSessionRedisKey(sessionHash) {
    return `sticky_session:${sessionHash}`
  }

  /**
   * 验证会话哈希格式
   * @param {string} sessionHash - 会话哈希
   * @returns {boolean} - 是否有效
   */
  isValidSessionHash(sessionHash) {
    return (
      typeof sessionHash === 'string' &&
      sessionHash.length === 32 &&
      /^[a-f0-9]{32}$/.test(sessionHash)
    )
  }
}

module.exports = new SessionHelper()
