const logger = require('../../utils/logger')
const { CLIENT_DEFINITIONS } = require('../clientDefinitions')

// factory-cli/{major}.{minor}.{patch}[-prerelease]，例如 factory-cli/0.32.1、factory-cli/1.4.0-beta.2
const FACTORY_CLI_UA_PATTERN = /factory-cli\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/i
const FACTORY_CLIENT_HEADER_KEYWORDS = ['droid', 'factory-cli']

/**
 * 读取请求头为字符串（兼容数组形式的重复请求头）
 */
function headerToString(value) {
  if (Array.isArray(value)) {
    return value.join(',')
  }
  if (value === undefined || value === null) {
    return ''
  }
  return String(value)
}

/**
 * Droid CLI 验证器
 * 检查请求是否来自 Factory Droid CLI
 */
class DroidCliValidator {
  static getId() {
    return CLIENT_DEFINITIONS.DROID_CLI.id
  }

  static getName() {
    return CLIENT_DEFINITIONS.DROID_CLI.name
  }

  static getDescription() {
    return CLIENT_DEFINITIONS.DROID_CLI.description
  }

  /**
   * 从 User-Agent 中解析 factory-cli 版本
   * @param {string} userAgent
   * @returns {string|null}
   */
  static parseVersion(userAgent) {
    const match = FACTORY_CLI_UA_PATTERN.exec(headerToString(userAgent))
    return match ? match[1] : null
  }

  static validate(req) {
    try {
      const headers = req.headers || {}
      const userAgent = headerToString(headers['user-agent'])
      const factoryClientHeader = headerToString(headers['x-factory-client']).toLowerCase()

      const version = this.parseVersion(userAgent)
      const hasFactoryClientHeader = FACTORY_CLIENT_HEADER_KEYWORDS.some((keyword) =>
        factoryClientHeader.includes(keyword)
      )

      if (!version && !hasFactoryClientHeader) {
        logger.debug(`Droid CLI validation failed - UA mismatch: ${userAgent}`)
        return false
      }

      // 允许，通过基础验证
      logger.debug(
        `Droid CLI validation passed (UA: ${userAgent || 'N/A'}, version: ${version || 'N/A'}, header: ${factoryClientHeader || 'N/A'})`
      )
      return true
    } catch (error) {
      logger.error('Error in DroidCliValidator:', error)
      return false
    }
  }

  static getInfo() {
    return {
      id: this.getId(),
      name: this.getName(),
      description: this.getDescription(),
      icon: CLIENT_DEFINITIONS.DROID_CLI.icon
    }
  }
}

module.exports = DroidCliValidator
