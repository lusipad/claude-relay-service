const logger = require('../../utils/logger')
const { CLIENT_DEFINITIONS, isPathAllowedForClient } = require('../clientDefinitions')

// Matches Claude Code CLI & Agent SDK User-Agent strings (e.g. claude-cli/2.1.x, claude-code/x.y.z)
const CLAUDE_CODE_UA_PATTERN = /^claude-(?:cli|code)\/[\d.]+/i
const CLAUDE_CODE_X_APP_VALUES = new Set(['cli', 'cli-bg'])

/**
 * Case-insensitive header reader (Express lowercases req.headers, while synthetic
 * unit test objects may supply mixed-case header names or string arrays).
 * @param {Record<string, unknown>|undefined} headers
 * @param {string} lowerName
 * @returns {string}
 */
function getHeaderString(headers, lowerName) {
  if (!headers || typeof headers !== 'object') {
    return ''
  }
  const direct = headers[lowerName]
  if (typeof direct === 'string') {
    return direct
  }
  if (Array.isArray(direct) && typeof direct[0] === 'string') {
    return direct[0]
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) {
      const val = headers[key]
      if (typeof val === 'string') {
        return val
      }
      if (Array.isArray(val) && typeof val[0] === 'string') {
        return val[0]
      }
    }
  }
  return ''
}

function extractRequestPath(req) {
  const combined = req.originalUrl || `${req.baseUrl || ''}${req.path || ''}`
  return combined ? combined.split('?')[0] : ''
}

/**
 * Claude Code CLI / SDK 验证器（纯协议与请求头校验，无系统提示词相似度扫描）
 */
class ClaudeCodeValidator {
  static getId() {
    return CLIENT_DEFINITIONS.CLAUDE_CODE.id
  }

  static getName() {
    return CLIENT_DEFINITIONS.CLAUDE_CODE.name
  }

  static getDescription() {
    return CLIENT_DEFINITIONS.CLAUDE_CODE.description
  }

  static getIcon() {
    return CLIENT_DEFINITIONS.CLAUDE_CODE.icon || '🤖'
  }

  static isClaudeCodeUserAgent(userAgent) {
    return typeof userAgent === 'string' && CLAUDE_CODE_UA_PATTERN.test(userAgent.trim())
  }

  /**
   * 验证请求是否来自 Claude Code CLI / SDK
   * - 纯协议/头部校验：检查 User-Agent (`claude-cli/<ver>` / `claude-code/<ver>`)
   *   或 `x-app: cli` / `cli-bg`，加上合法的 Anthropic 端点与协议头
   * - 不做任何 system prompt 文本匹配或请求体改写
   * @param {Object} req - Express 请求对象
   * @returns {boolean}
   */
  static validate(req) {
    try {
      if (!req || typeof req !== 'object') {
        return false
      }

      const rawPath = extractRequestPath(req)
      if (rawPath && rawPath !== '/health') {
        if (!isPathAllowedForClient(CLIENT_DEFINITIONS.CLAUDE_CODE.id, rawPath)) {
          logger.debug(`Claude Code validation failed - disallowed path: ${rawPath}`)
          return false
        }
      }

      const userAgent = getHeaderString(req.headers, 'user-agent').trim()
      const xApp = getHeaderString(req.headers, 'x-app').trim().toLowerCase()
      const anthropicVersion = getHeaderString(req.headers, 'anthropic-version').trim()
      const anthropicBeta = getHeaderString(req.headers, 'anthropic-beta').trim()

      const hasClaudeCodeUa = CLAUDE_CODE_UA_PATTERN.test(userAgent)
      const hasClaudeCodeXApp = CLAUDE_CODE_X_APP_VALUES.has(xApp)

      if (!hasClaudeCodeUa && !hasClaudeCodeXApp) {
        logger.debug(`Claude Code validation failed - unrecognized client UA: "${userAgent}"`)
        return false
      }

      const lowerPath = rawPath.toLowerCase()
      const isMessagesEndpoint =
        lowerPath.includes('/messages') && !lowerPath.endsWith('/count_tokens')

      if (isMessagesEndpoint) {
        // /v1/messages 请求需携带 Anthropic 协议头（anthropic-version / anthropic-beta）或 x-app: cli/cli-bg
        const hasAnthropicProtocolHeader = Boolean(anthropicVersion || anthropicBeta)
        if (!hasAnthropicProtocolHeader && !(hasClaudeCodeUa && hasClaudeCodeXApp)) {
          logger.debug(
            'Claude Code validation failed - missing Anthropic protocol headers on /v1/messages'
          )
          return false
        }

        // 若已解析出 JSON body 且包含 messages 字段，校验其为标准 Anthropic messages 数组
        if (
          req.body &&
          typeof req.body === 'object' &&
          Object.prototype.hasOwnProperty.call(req.body, 'messages') &&
          !Array.isArray(req.body.messages)
        ) {
          logger.debug('Claude Code validation failed - body.messages is not an array')
          return false
        }
      }

      logger.debug(`Claude Code validation passed - UA: "${userAgent}", x-app: "${xApp}"`)
      return true
    } catch (error) {
      logger.error('Error in ClaudeCodeValidator:', error)
      return false
    }
  }

  static getInfo() {
    return {
      id: this.getId(),
      name: this.getName(),
      description: this.getDescription(),
      icon: this.getIcon()
    }
  }
}

module.exports = ClaudeCodeValidator
