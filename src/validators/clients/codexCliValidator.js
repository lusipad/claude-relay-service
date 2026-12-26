const logger = require('../../utils/logger')
const { CLIENT_DEFINITIONS, isPathAllowedForClient } = require('../clientDefinitions')

const CODEX_CLIENT_TYPES = Object.freeze({
  CLI: 'codex_cli_rs',
  VSCODE: 'codex_vscode',
  EXEC: 'codex_exec',
  DESKTOP: 'codex_desktop',
  TUI: 'codex_tui',
  APP: 'codex_app',
  SDK_TS: 'codex_sdk_ts',
  OPENAI_CODEX: 'openai_codex'
})

// Official Codex client User-Agent formats:
//   codex_cli_rs/0.144.5 (Ubuntu 24.04; x86_64) WindowsTerminal
//   codex_vscode/0.35.0 (Windows 10.0.26100; x86_64) unknown (Cursor; 0.4.10)
//   codex_exec/0.89.0 (Mac OS 26.2.0; arm64) xterm-256color
//   codex_desktop/0.144.5 ... | Codex Desktop/0.144.5 ... | Codex Desktop/web-gateway
//   codex-tui/0.144.5 ... | codex_app/0.144.5 ... | codex_sdk_ts/0.144.5 ...
//   @openai/codex/0.144.5 ... | @openai/codex 0.144.5 | @openai/codex
const CODEX_CLIENT_UA_PATTERN =
  /^(?:(codex_cli_rs|codex_vscode|codex_exec|codex[ _-]desktop|codex[_-]tui|codex[_-]app|codex_sdk_ts)\/(\S*)|(@openai\/codex(?:-[a-z0-9_]+)?)(?:[/ ](\S*))?)/i

// Originators accepted for each UA client type ('' means header may be omitted)
const CODEX_ORIGINATOR_ALIASES = Object.freeze({
  [CODEX_CLIENT_TYPES.CLI]: [CODEX_CLIENT_TYPES.CLI],
  [CODEX_CLIENT_TYPES.VSCODE]: [CODEX_CLIENT_TYPES.VSCODE],
  [CODEX_CLIENT_TYPES.EXEC]: [CODEX_CLIENT_TYPES.EXEC, CODEX_CLIENT_TYPES.CLI],
  [CODEX_CLIENT_TYPES.DESKTOP]: [CODEX_CLIENT_TYPES.DESKTOP, CODEX_CLIENT_TYPES.CLI, ''],
  [CODEX_CLIENT_TYPES.TUI]: [CODEX_CLIENT_TYPES.TUI, CODEX_CLIENT_TYPES.CLI],
  [CODEX_CLIENT_TYPES.APP]: [CODEX_CLIENT_TYPES.APP, CODEX_CLIENT_TYPES.DESKTOP],
  [CODEX_CLIENT_TYPES.SDK_TS]: [CODEX_CLIENT_TYPES.SDK_TS, CODEX_CLIENT_TYPES.EXEC, ''],
  [CODEX_CLIENT_TYPES.OPENAI_CODEX]: [
    CODEX_CLIENT_TYPES.OPENAI_CODEX,
    CODEX_CLIENT_TYPES.SDK_TS,
    CODEX_CLIENT_TYPES.EXEC,
    CODEX_CLIENT_TYPES.CLI,
    ''
  ]
})

function getHeaderString(headers, lowerName) {
  if (!headers || typeof headers !== 'object') {
    return undefined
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
  return undefined
}

function canonicalizeCodexClientName(name) {
  if (typeof name !== 'string') {
    return ''
  }
  const trimmed = name.trim().toLowerCase()
  if (!trimmed) {
    return ''
  }
  if (/^@openai\/codex(?:-[a-z0-9_]+)?$/.test(trimmed)) {
    return CODEX_CLIENT_TYPES.OPENAI_CODEX
  }
  return trimmed.replace(/[\s-]+/g, '_')
}

function detectCodexClient(userAgent) {
  if (typeof userAgent !== 'string' || !userAgent) {
    return null
  }
  const match = userAgent.trim().match(CODEX_CLIENT_UA_PATTERN)
  if (!match) {
    return null
  }

  const rawClient = match[1] || match[3]
  const version = (match[1] ? match[2] : match[4]) || ''
  const clientType = canonicalizeCodexClientName(rawClient)
  const isDesktop = clientType === CODEX_CLIENT_TYPES.DESKTOP
  const isOpenAICodexPackage = clientType === CODEX_CLIENT_TYPES.OPENAI_CODEX

  if (isOpenAICodexPackage) {
    if (version && !/^v?\d/i.test(version) && !/^\(/.test(version)) {
      return null
    }
  } else if (!isDesktop && !/^\d/.test(version)) {
    return null
  }

  const normalizedVersion = isOpenAICodexPackage && /^\(/.test(version) ? '' : version

  return {
    clientType,
    rawClient,
    version: normalizedVersion,
    isDesktop,
    isWebGateway: isDesktop && /gateway/i.test(normalizedVersion)
  }
}

function isOriginatorCompatible(clientType, originator) {
  const canonicalType = canonicalizeCodexClientName(clientType)
  const canonicalOriginator = canonicalizeCodexClientName(originator || '')
  const allowed = CODEX_ORIGINATOR_ALIASES[canonicalType] || [canonicalType]
  return allowed.includes(canonicalOriginator)
}

function extractRequestPath(req) {
  const combined = req.originalUrl || `${req.baseUrl || ''}${req.path || ''}`
  return combined ? combined.split('?')[0] : ''
}

/**
 * Codex CLI / Desktop / SDK 验证器（纯协议与请求头校验，无 instructions 提示词匹配与模型锁定）
 */
class CodexCliValidator {
  static getId() {
    return CLIENT_DEFINITIONS.CODEX_CLI.id
  }

  static getName() {
    return CLIENT_DEFINITIONS.CODEX_CLI.name
  }

  static getDescription() {
    return CLIENT_DEFINITIONS.CODEX_CLI.description
  }

  static getIcon() {
    return CLIENT_DEFINITIONS.CODEX_CLI.icon || '🔷'
  }

  static detectCodexClient(userAgent) {
    return detectCodexClient(userAgent)
  }

  static isOriginatorCompatible(clientType, originator) {
    return isOriginatorCompatible(clientType, originator)
  }

  /**
   * 验证请求是否来自官方 Codex 客户端
   * - 纯协议/头部校验：User-Agent + 兼容 originator（允许 Codex Desktop/web-gateway 省略 originator）
   * - 不做 instructions 提示词文本匹配，不锁定模型列表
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
        if (!isPathAllowedForClient(CLIENT_DEFINITIONS.CODEX_CLI.id, rawPath)) {
          logger.debug(`Codex CLI validation failed - disallowed path: ${rawPath}`)
          return false
        }
      }

      const headers = req.headers || {}
      const userAgent = getHeaderString(headers, 'user-agent') || ''
      const originator = getHeaderString(headers, 'originator') || ''
      const sessionId =
        getHeaderString(headers, 'session_id') ?? getHeaderString(headers, 'x-session-id')

      const codexClient = detectCodexClient(userAgent)
      if (!codexClient) {
        logger.debug(`Codex CLI validation failed - UA mismatch: "${userAgent}"`)
        return false
      }

      const lowerPath = rawPath.toLowerCase()
      const isResponsesPath =
        !lowerPath || lowerPath.startsWith('/openai') || lowerPath.includes('/responses')

      if (!isResponsesPath) {
        logger.debug(`Codex CLI detected for path: ${rawPath}, allowing access`)
        return true
      }

      if (!isOriginatorCompatible(codexClient.clientType, originator)) {
        logger.debug(
          `Codex CLI validation failed - originator mismatch. UA: ${codexClient.clientType}, originator: "${originator}"`
        )
        return false
      }

      // 若请求携带了 session_id / x-session-id 头，校验其长度合法（拒绝伪造短 ID）
      if (sessionId !== undefined && String(sessionId).trim().length <= 20) {
        logger.debug(`Codex CLI validation failed - session_id too short: "${sessionId}"`)
        return false
      }

      logger.debug(`Codex CLI validation passed for UA: "${userAgent}"`)
      return true
    } catch (error) {
      logger.error('Error in CodexCliValidator:', error)
      return false
    }
  }

  /**
   * 比较版本号（忽略预发布与构建后缀）
   * @returns {number} -1: v1 < v2, 0: v1 = v2, 1: v1 > v2
   */
  static compareVersions(v1, v2) {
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

  static getInfo() {
    return {
      id: this.getId(),
      name: this.getName(),
      description: this.getDescription(),
      icon: this.getIcon()
    }
  }
}

module.exports = CodexCliValidator
