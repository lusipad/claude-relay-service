const logger = require('../../utils/logger')
const { CLIENT_DEFINITIONS } = require('../clientDefinitions')
const {
  detectCodexClient,
  isOriginatorCompatible,
  isCodexInstructions,
  isCodexFamilyModel
} = require('../../utils/codexInstructions')

/**
 * Codex CLI 验证器
 * 验证请求是否来自官方 Codex 客户端（CLI / VS Code / exec / Desktop / TUI / SDK）
 *
 * UA / originator / instructions 规则统一由 utils/codexInstructions.js 提供，
 * 与 routes/openaiRoutes.js 的 Codex 客户端识别保持一致。
 */
class CodexCliValidator {
  /**
   * 获取客户端ID
   */
  static getId() {
    return CLIENT_DEFINITIONS.CODEX_CLI.id
  }

  /**
   * 获取客户端名称
   */
  static getName() {
    return CLIENT_DEFINITIONS.CODEX_CLI.name
  }

  /**
   * 获取客户端描述
   */
  static getDescription() {
    return CLIENT_DEFINITIONS.CODEX_CLI.description
  }

  /**
   * 验证请求是否来自 Codex 客户端
   * @param {Object} req - Express 请求对象
   * @returns {boolean} 验证结果
   */
  static validate(req) {
    try {
      const headers = req.headers || {}
      const userAgent = headers['user-agent'] || ''
      const originator = headers['originator'] || ''
      const sessionId = headers['session_id'] || headers['x-session-id']

      // 1. 基础 User-Agent 检查
      // Codex 客户端的 UA 格式:
      // - codex_vscode/0.35.0 (Windows 10.0.26100; x86_64) unknown (Cursor; 0.4.10)
      // - codex_cli_rs/0.38.0 (Ubuntu 22.4.0; x86_64) WindowsTerminal
      // - codex_exec/0.89.0 (Mac OS 26.2.0; arm64) xterm-256color (非交互式/脚本模式)
      // - codex_desktop/0.144.5 ... / Codex Desktop/0.144.5 ... / Codex Desktop/web-gateway
      // - codex-tui/0.144.5 ... / codex_app/... / codex_sdk_ts/...
      const codexClient = detectCodexClient(userAgent)

      if (!codexClient) {
        logger.debug(`Codex CLI validation failed - UA mismatch: ${userAgent}`)
        return false
      }

      // 2. 对于特定路径，进行额外的严格验证
      // 对于 /openai 和 /azure 路径需要完整验证
      const strictValidationPaths = ['/openai', '/azure']
      const needsStrictValidation =
        req.path && strictValidationPaths.some((path) => req.path.startsWith(path))

      if (!needsStrictValidation) {
        // 其他路径，只要 User-Agent 匹配就认为是 Codex 客户端
        logger.debug(`Codex CLI detected for path: ${req.path}, allowing access`)
        return true
      }

      // 3. 验证 originator 头必须与 UA 中的客户端类型兼容
      // Codex Desktop 的 originator 可能是 codex_desktop / "Codex Desktop" / codex_cli_rs，
      // 经 web-gateway 转发时可能缺省
      if (!isOriginatorCompatible(codexClient.clientType, originator)) {
        logger.debug(
          `Codex CLI validation failed - originator mismatch. UA: ${codexClient.clientType}, originator: ${originator}`
        )
        return false
      }

      // 4. 检查 session_id - 必须存在且长度大于20
      if (!sessionId || String(sessionId).length <= 20) {
        logger.debug(`Codex CLI validation failed - session_id missing or too short: ${sessionId}`)
        return false
      }

      // 5. 对于 /openai/responses、/openai/v1/responses 和 /azure/response 路径，额外检查 body 中的 instructions 字段
      if (
        req.path &&
        (req.path.includes('/openai/responses') ||
          req.path.includes('/openai/v1/responses') ||
          req.path.includes('/azure/response'))
      ) {
        const instructions = req.body?.instructions
        if (!instructions || typeof instructions !== 'string') {
          logger.debug(`Codex CLI validation failed - missing instructions in body for ${req.path}`)
          return false
        }

        // 官方 Codex 提示词均以 "You are Codex" 开头（GPT-5 / GPT-5.x / GPT-6 及 Desktop 各版本措辞不同）
        // Codex Desktop 可能携带自身的内置 instructions，只要求非空
        if (!codexClient.isDesktop && !isCodexInstructions(instructions)) {
          logger.debug(`Codex CLI validation failed - invalid instructions prefix for ${req.path}`)
          logger.debug(`Received: "${instructions.substring(0, 100)}..."`)
          return false
        }

        // 模型不属于 Codex 支持的系列时仅记录，不拒绝请求
        if (req.body.model && !isCodexFamilyModel(req.body.model)) {
          logger.debug(`Codex CLI validation warning - unexpected model: ${req.body.model}`)
        }
      }

      // 所有必要检查通过
      logger.debug(`Codex CLI validation passed for UA: ${userAgent}`)
      return true
    } catch (error) {
      logger.error('Error in CodexCliValidator:', error)
      // 验证出错时默认拒绝
      return false
    }
  }

  /**
   * 比较版本号
   * @returns {number} -1: v1 < v2, 0: v1 = v2, 1: v1 > v2
   */
  static compareVersions(v1, v2) {
    // 忽略预发布/构建后缀（0.145.0-alpha.2 -> 0.145.0），避免 Number('alpha') 产生 NaN
    const toParts = (version) =>
      String(version || '')
        .split(/[-+]/)[0]
        .split('.')
        .map((part) => parseInt(part, 10) || 0)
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
      icon: CLIENT_DEFINITIONS.CODEX_CLI.icon
    }
  }
}

module.exports = CodexCliValidator
