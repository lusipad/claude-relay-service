const logger = require('../../utils/logger')
const { CLIENT_DEFINITIONS } = require('../clientDefinitions')
const { bestSimilarityByTemplates, SYSTEM_PROMPT_THRESHOLD } = require('../../utils/contents')
const metadataUserIdHelper = require('../../utils/metadataUserIdHelper')

// 0 = strict mode (all blocks must be recognized Claude Code blocks, or accompany a full
// multi-block Claude Code core prompt signature), N > 0 = at least N blocks match (with >= 1 core)
const parsedMinMatches = parseInt(process.env.CLAUDE_CODE_MIN_SYSTEM_PROMPT_MATCHES, 10)
const MIN_SYSTEM_PROMPT_MATCHES =
  Number.isInteger(parsedMinMatches) && parsedMinMatches >= 0 ? parsedMinMatches : 0

// Matches modern claude-cli/2.1.x (cli, sdk-cli, sdk-ts, sdk-py, vscode, pre-release tags)
// as well as claude-code/x.y.z User-Agent headers.
const CLAUDE_CODE_UA_PATTERN = /^claude-(?:cli|code)\/\d+\.\d+\.\d+/i

// Minimum raw character length for a matched core prompt to count as a substantial
// main/subagent instruction block (vs. the 57-char 1-line identity header).
const SUBSTANTIAL_CORE_PROMPT_MIN_LENGTH = 400

/**
 * Case-insensitive header reader (Express lowercases req.headers, but unit tests or
 * synthetic request objects may supply mixed-case header names).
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
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName && typeof headers[key] === 'string') {
      return headers[key]
    }
  }
  return ''
}

/**
 * Normalize body.system (array of blocks or string) into an array of raw text strings.
 * Returns null if body.system is absent, invalid, or empty.
 * @param {unknown} system
 * @returns {string[]|null}
 */
function extractSystemEntries(system) {
  if (typeof system === 'string') {
    const trimmed = system.trim()
    return trimmed ? [system] : null
  }
  if (!Array.isArray(system) || system.length === 0) {
    return null
  }
  const texts = []
  for (let i = 0; i < system.length; i++) {
    const entry = system[i]
    if (typeof entry === 'string') {
      if (entry.trim()) {
        texts.push(entry)
      }
    } else if (entry && typeof entry === 'object' && typeof entry.text === 'string') {
      if (entry.text.trim()) {
        texts.push(entry.text)
      } else {
        // Keep empty text blocks visible to strict mode rather than collapsing to empty pass
        texts.push('')
      }
    } else {
      texts.push('')
    }
  }
  return texts.length > 0 ? texts : null
}

/**
 * Claude Code CLI 验证器
 * 验证请求是否来自 Claude Code CLI / Claude Agent SDK CLI
 */
class ClaudeCodeValidator {
  /**
   * 获取客户端ID
   */
  static getId() {
    return CLIENT_DEFINITIONS.CLAUDE_CODE.id
  }

  /**
   * 获取客户端名称
   */
  static getName() {
    return CLIENT_DEFINITIONS.CLAUDE_CODE.name
  }

  /**
   * 获取客户端描述
   */
  static getDescription() {
    return CLIENT_DEFINITIONS.CLAUDE_CODE.description
  }

  /**
   * 获取客户端图标
   */
  static getIcon() {
    return CLIENT_DEFINITIONS.CLAUDE_CODE.icon || '🤖'
  }

  /**
   * 检查请求中 system 条目的系统提示词匹配情况
   * @param {Object} body - 请求体
   * @param {number} [customThreshold] - 自定义相似度阈值
   * @param {number} [minMatchCount] - 最少需要匹配的条目数；0 表示严格模式
   * @returns {boolean}
   */
  static hasClaudeCodeSystemPrompt(body, customThreshold, minMatchCount) {
    if (!body || typeof body !== 'object') {
      return false
    }

    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if (!model) {
      return false
    }

    const systemTexts = extractSystemEntries(body.system)
    if (!systemTexts) {
      return false
    }

    const threshold =
      typeof customThreshold === 'number' && Number.isFinite(customThreshold)
        ? customThreshold
        : SYSTEM_PROMPT_THRESHOLD

    // minRequired: 0 = strict mode; N > 0 = at least N matched Claude Code blocks (with >= 1 core)
    const minRequired =
      typeof minMatchCount === 'number' && Number.isInteger(minMatchCount) && minMatchCount > 0
        ? minMatchCount
        : 0

    let coreMatchCount = 0
    let companionMatchCount = 0
    let hasSubstantialCorePrompt = false
    let firstUnmatched = null

    for (let i = 0; i < systemTexts.length; i++) {
      const rawText = systemTexts[i]
      const match = bestSimilarityByTemplates(rawText)

      if (match.bestScore >= threshold) {
        const kind = match.kind || 'core'
        if (kind === 'core') {
          coreMatchCount++
          if (rawText.length >= SUBSTANTIAL_CORE_PROMPT_MIN_LENGTH) {
            hasSubstantialCorePrompt = true
          }
        } else {
          // 'billing' or 'context' block (valid companion block, never standalone proof)
          companionMatchCount++
        }

        if (minRequired > 0 && coreMatchCount >= 1) {
          if (coreMatchCount + companionMatchCount >= minRequired) {
            return true
          }
        }
      } else if (!firstUnmatched) {
        firstUnmatched = match
      }
    }

    // Must always match at least one genuine core Claude Code / Agent SDK prompt.
    // Prevents empty arrays, billing-header-only spoofing, or context-only blocks from passing.
    if (coreMatchCount === 0) {
      logger.debug(
        `Claude system prompt not detected: coreMatchCount=0, companionMatchCount=${companionMatchCount}`
      )
      return false
    }

    if (minRequired > 0) {
      const totalMatches = coreMatchCount + companionMatchCount
      if (totalMatches < minRequired) {
        logger.debug(
          `Claude system prompt below minRequired: totalMatches=${totalMatches}, minRequired=${minRequired}`
        )
      }
      return totalMatches >= minRequired
    }

    // Strict mode (minRequired === 0):
    // 1. Pass if every block matched a core, billing, or dynamic context Claude Code template.
    if (!firstUnmatched) {
      return true
    }

    // 2. Also pass if the request carries a full multi-block Claude Code signature
    //    (e.g. identity block + full >=400-char main/subagent prompt) alongside extra
    //    dynamic blocks from --append-system-prompt, custom hooks, skills, or plugins.
    //    Single-liner spoofing ([57-char identity, arbitrary third-party prompt]) only has
    //    coreMatchCount === 1 and !hasSubstantialCorePrompt, so it is still rejected.
    if (coreMatchCount >= 2 && hasSubstantialCorePrompt) {
      return true
    }

    const preview =
      typeof firstUnmatched.maskedRaw === 'string' ? firstUnmatched.maskedRaw.slice(0, 200) : ''
    logger.warn(
      `Claude system prompt similarity below threshold in strict mode: score=${firstUnmatched.bestScore.toFixed(4)}, threshold=${threshold}, templateId=${firstUnmatched.templateId || 'unknown'}, preview=${preview}${
        firstUnmatched.maskedRaw && firstUnmatched.maskedRaw.length > 200 ? '…' : ''
      }`
    )
    return false
  }

  /**
   * 判断是否存在 Claude Code 系统提示词（至少一条核心提示词匹配即返回 true）
   * @param {Object} body - 请求体
   * @param {number} [customThreshold] - 自定义阈值
   * @returns {boolean}
   */
  static includesClaudeCodeSystemPrompt(body, customThreshold) {
    return this.hasClaudeCodeSystemPrompt(body, customThreshold, 1)
  }

  /**
   * 验证请求是否来自 Claude Code CLI
   * @param {Object} req - Express 请求对象
   * @returns {boolean} 验证结果
   */
  static validate(req) {
    try {
      if (!req || typeof req !== 'object') {
        return false
      }

      const userAgent = getHeaderString(req.headers, 'user-agent')
      const path = req.path || ''

      if (!CLAUDE_CODE_UA_PATTERN.test(userAgent)) {
        return false
      }

      // 非 messages 路径（如 count_tokens / models / health），User-Agent 匹配即可放行
      if (!path.includes('messages')) {
        logger.debug(`Claude Code detected for path: ${path}, allowing access`)
        return true
      }

      // 检查系统提示词匹配（由 CLAUDE_CODE_MIN_SYSTEM_PROMPT_MATCHES 控制匹配策略）
      if (!this.hasClaudeCodeSystemPrompt(req.body, undefined, MIN_SYSTEM_PROMPT_MATCHES)) {
        logger.debug('Claude Code validation failed - missing or invalid Claude Code system prompt')
        return false
      }

      // 检查必需的头部（大小写不敏感，值不为空即可）
      const xApp = getHeaderString(req.headers, 'x-app')
      const anthropicBeta = getHeaderString(req.headers, 'anthropic-beta')
      const anthropicVersion = getHeaderString(req.headers, 'anthropic-version')

      if (!xApp.trim()) {
        logger.debug('Claude Code validation failed - missing or empty x-app header')
        return false
      }

      if (!anthropicBeta.trim()) {
        logger.debug('Claude Code validation failed - missing or empty anthropic-beta header')
        return false
      }

      if (!anthropicVersion.trim()) {
        logger.debug('Claude Code validation failed - missing or empty anthropic-version header')
        return false
      }

      // 验证 body 中的 metadata.user_id（兼容旧格式与 v2.1.78+ JSON 新格式）
      const userId = req.body?.metadata?.user_id
      if (!userId) {
        logger.debug('Claude Code validation failed - missing metadata.user_id in body')
        return false
      }

      if (!metadataUserIdHelper.isValid(userId)) {
        logger.debug(
          `Claude Code validation failed - invalid user_id format: ${typeof userId === 'string' ? userId.slice(0, 80) : typeof userId}`
        )
        return false
      }

      logger.debug(`Claude Code validation passed - UA: ${userAgent}`)
      return true
    } catch (error) {
      logger.error('Error in ClaudeCodeValidator:', error)
      return false
    }
  }

  /**
   * 获取验证器信息
   */
  static getInfo() {
    return {
      id: this.getId(),
      name: this.getName(),
      description: this.getDescription(),
      icon: CLIENT_DEFINITIONS.CLAUDE_CODE.icon
    }
  }
}

module.exports = ClaudeCodeValidator
