const logger = require('../../utils/logger')
const { CLIENT_DEFINITIONS } = require('../clientDefinitions')

// GeminiCLI/{semver[-prerelease]}[/{model}] ...
// 版本号必须以数字开头（旧实现的 [\d.]+ 会放行 "GeminiCLI/." 这类无效 UA）
const GEMINI_CLI_UA_PATTERN =
  /^GeminiCLI\/v?(\d+(?:\.\d+)*(?:-[0-9A-Za-z.]+)?)(?:\/([A-Za-z0-9._:-]+))?(?=[\s/(;,]|$)/i

/**
 * Gemini CLI 验证器
 * 验证请求是否来自 Gemini CLI
 */
class GeminiCliValidator {
  /**
   * 获取客户端ID
   */
  static getId() {
    return CLIENT_DEFINITIONS.GEMINI_CLI.id
  }

  /**
   * 获取客户端名称
   */
  static getName() {
    return CLIENT_DEFINITIONS.GEMINI_CLI.name
  }

  /**
   * 获取客户端描述
   */
  static getDescription() {
    return CLIENT_DEFINITIONS.GEMINI_CLI.description
  }

  /**
   * 获取客户端图标
   */
  static getIcon() {
    return CLIENT_DEFINITIONS.GEMINI_CLI.icon || '💎'
  }

  /**
   * 解析 Gemini CLI 的 User-Agent
   *
   * 已知格式（@google/gemini-cli 0.1x ~ 0.7x）：
   *   GeminiCLI/0.1.5 (darwin; arm64)
   *   GeminiCLI/0.21.0/gemini-3-pro-preview (darwin; arm64)
   *   GeminiCLI/0.75.2/gemini-3.5-flash (linux; x64) google-api-nodejs-client/10.1.0
   *   GeminiCLI/0.76.0-nightly.20261201.abc123/gemini-4-carbon (win32; x64)
   *
   * @param {string} userAgent
   * @returns {{version: string, model: string|null}|null}
   */
  static parseUserAgent(userAgent) {
    if (!userAgent || typeof userAgent !== 'string') {
      return null
    }
    const match = GEMINI_CLI_UA_PATTERN.exec(userAgent.trim())
    if (!match) {
      return null
    }
    return {
      version: match[1],
      model: match[2] || null
    }
  }

  /**
   * 验证请求是否来自 Gemini CLI
   * @param {Object} req - Express 请求对象
   * @returns {boolean} 验证结果
   */
  static validate(req) {
    try {
      const rawUserAgent = req.headers['user-agent'] || ''
      const userAgent = Array.isArray(rawUserAgent) ? rawUserAgent[0] || '' : String(rawUserAgent)
      const path = req.originalUrl || ''

      // 1. 必须是 /gemini 开头的路径
      if (!path.startsWith('/gemini')) {
        // 非 /gemini 路径不属于 Gemini
        return false
      }

      // 2. 对于 /gemini 路径，检查是否包含 generateContent（含 streamGenerateContent）
      if (path.includes('generateContent')) {
        // 包含 generateContent 的路径需要验证 User-Agent
        const parsed = this.parseUserAgent(userAgent)
        if (!parsed) {
          logger.debug(
            `Gemini CLI validation failed - UA mismatch for generateContent: ${userAgent}`
          )
          return false
        }
        logger.debug(
          `Gemini CLI UA detected: version=${parsed.version}${parsed.model ? `, model=${parsed.model}` : ''}`
        )
      }

      // 所有必要检查通过
      logger.debug(`Gemini CLI validation passed for path: ${path}`)
      return true
    } catch (error) {
      logger.error('Error in GeminiCliValidator:', error)
      // 验证出错时默认拒绝
      return false
    }
  }

  /**
   * 比较版本号（忽略 -nightly / -preview 等预发布后缀，非数字段按 0 处理）
   * @returns {number} -1: v1 < v2, 0: v1 = v2, 1: v1 > v2
   */
  static compareVersions(v1, v2) {
    const toParts = (version) =>
      String(version || '')
        .replace(/^v/i, '')
        .split(/[-+]/)[0]
        .split('.')
        .map((part) => {
          const num = parseInt(part, 10)
          return Number.isFinite(num) ? num : 0
        })
    const parts1 = toParts(v1)
    const parts2 = toParts(v2)

    for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
      const part1 = parts1[i] || 0
      const part2 = parts2[i] || 0

      if (part1 < part2) {
        return -1
      }
      if (part1 > part2) {
        return 1
      }
    }

    return 0
  }

  /**
   * 获取验证器信息
   */
  static getInfo() {
    return {
      id: this.getId(),
      name: this.getName(),
      description: this.getDescription(),
      icon: CLIENT_DEFINITIONS.GEMINI_CLI.icon
    }
  }
}

module.exports = GeminiCliValidator
