/**
 * Model Helper Utility
 *
 * Provides utilities for parsing vendor-prefixed model names.
 * Supports parsing model strings like "ccr,model_name" to extract vendor type and base model.
 */

// 仅保留原仓库既有的模型前缀：CCR 路由
// Gemini/Antigravity 采用“路径分流”，避免在 model 字段里混入 vendor 前缀造成混乱
const SUPPORTED_VENDOR_PREFIXES = ['ccr']

/**
 * Claude 模型家族关键词（含 2026 年新增的 Fable 家族）。
 */
const CLAUDE_FAMILY_KEYWORDS = ['opus', 'sonnet', 'haiku', 'fable']

/**
 * Parse vendor-prefixed model string
 * @param {string} modelStr - Model string, potentially with vendor prefix (e.g., "ccr,gemini-2.5-pro")
 * @returns {{vendor: string|null, baseModel: string}} - Parsed vendor and base model
 */
function parseVendorPrefixedModel(modelStr) {
  if (!modelStr || typeof modelStr !== 'string') {
    return { vendor: null, baseModel: modelStr || '' }
  }

  // Trim whitespace and convert to lowercase for comparison
  const trimmed = modelStr.trim()
  const lowerTrimmed = trimmed.toLowerCase()

  for (const vendorPrefix of SUPPORTED_VENDOR_PREFIXES) {
    if (!lowerTrimmed.startsWith(`${vendorPrefix},`)) {
      continue
    }

    const parts = trimmed.split(',')
    if (parts.length < 2) {
      break
    }

    // Extract base model (everything after the first comma, rejoined in case model name contains commas)
    const baseModel = parts.slice(1).join(',').trim()
    return {
      vendor: vendorPrefix,
      baseModel
    }
  }

  // No recognized vendor prefix found
  return {
    vendor: null,
    baseModel: trimmed
  }
}

/**
 * Check if a model string has a vendor prefix
 * @param {string} modelStr - Model string to check
 * @returns {boolean} - True if the model has a vendor prefix
 */
function hasVendorPrefix(modelStr) {
  const { vendor } = parseVendorPrefixedModel(modelStr)
  return vendor !== null
}

/**
 * Get the effective model name for scheduling and processing
 * This removes vendor prefixes to get the actual model name used for API calls
 * @param {string} modelStr - Original model string
 * @returns {string} - Effective model name without vendor prefix
 */
function getEffectiveModel(modelStr) {
  const { baseModel } = parseVendorPrefixedModel(modelStr)
  return baseModel
}

/**
 * Get the vendor type from a model string
 * @param {string} modelStr - Model string to parse
 * @returns {string|null} - Vendor type ('ccr') or null if no prefix
 */
function getVendorType(modelStr) {
  const { vendor } = parseVendorPrefixedModel(modelStr)
  return vendor
}

/**
 * Check if the model is Opus 4.5 or newer.
 *
 * VERSION LOGIC (as of 2025-12-05):
 * - Opus 4.5+ (including 5.0, 6.0, etc.) → returns true (Pro account eligible)
 * - Opus 4.4 and below (including 3.x, 4.0, 4.1) → returns false (Max account only)
 *
 * Supported naming formats:
 *   - New format: claude-opus-{major}[-{minor}][-date], e.g., claude-opus-4-5-20251101
 *   - New format: claude-opus-{major}.{minor}, e.g., claude-opus-4.5
 *   - Old format: claude-{version}-opus[-date], e.g., claude-3-opus-20240229
 *   - Special: opus-latest, claude-opus-latest → always returns true
 *
 * @param {string} modelName - Model name
 * @returns {boolean} - Whether the model is Opus 4.5 or newer
 */
function isOpus45OrNewer(modelName) {
  if (!modelName) {
    return false
  }

  const lowerModel = modelName.toLowerCase()
  if (!lowerModel.includes('opus')) {
    return false
  }

  // Handle 'latest' special case
  if (lowerModel.includes('opus-latest') || lowerModel.includes('opus_latest')) {
    return true
  }

  // Old format: claude-{version}-opus (version before opus)
  // e.g., claude-3-opus-20240229, claude-3.5-opus
  const oldFormatMatch = lowerModel.match(/claude[- ](\d+)(?:[.-](\d+))?[- ]opus/)
  if (oldFormatMatch) {
    const majorVersion = parseInt(oldFormatMatch[1], 10)
    const minorVersion = oldFormatMatch[2] ? parseInt(oldFormatMatch[2], 10) : 0

    // Old format version refers to Claude major version
    // majorVersion > 4: 5.x, 6.x, ... → true
    // majorVersion === 4 && minorVersion >= 5: 4.5, 4.6, ... → true
    // Others (3.x, 4.0-4.4): → false
    if (majorVersion > 4) {
      return true
    }
    if (majorVersion === 4 && minorVersion >= 5) {
      return true
    }
    return false
  }

  // New format 1: opus-{major}.{minor} (dot-separated)
  // e.g., claude-opus-4.5, opus-4.5
  const dotFormatMatch = lowerModel.match(/opus[- ]?(\d+)\.(\d+)/)
  if (dotFormatMatch) {
    const majorVersion = parseInt(dotFormatMatch[1], 10)
    const minorVersion = parseInt(dotFormatMatch[2], 10)

    // Same version logic as old format
    // opus-5.0, opus-6.0 → true
    // opus-4.5, opus-4.6 → true
    // opus-4.0, opus-4.4 → false
    if (majorVersion > 4) {
      return true
    }
    if (majorVersion === 4 && minorVersion >= 5) {
      return true
    }
    return false
  }

  // New format 2: opus-{major}[-{minor}][-date] (hyphen-separated)
  // e.g., claude-opus-4-5-20251101, claude-opus-4-20250514, claude-opus-4-1-20250805
  // If opus-{major} is followed by 8-digit date, there's no minor version

  // Extract content after 'opus'
  const opusIndex = lowerModel.indexOf('opus')
  const afterOpus = lowerModel.substring(opusIndex + 4)

  // Match: -{major}-{minor}-{date} or -{major}-{date} or -{major}
  // IMPORTANT: Minor version regex is (\d{1,2})(?!\d) not (\d+)
  // This prevents matching 8-digit dates as minor version
  // Example: opus-4-20250514 → major=4, minor=undefined (not 20250514)
  // Example: opus-4-5-20251101 → major=4, minor=5
  // The minor may be followed by any non-digit suffix, so Bedrock / Antigravity / 1M
  // variants are parsed correctly as well:
  //   opus-4-6-v1:0 / opus-4-5-thinking / opus-4-6[1m] / opus-4-6@20260205 → 4.5+ (true)
  // Future-proof: Supports up to 2-digit minor versions (0-99)
  const versionMatch = afterOpus.match(/^[- ](\d+)(?:[- ](\d{1,2})(?!\d))?/)

  if (versionMatch) {
    const majorVersion = parseInt(versionMatch[1], 10)
    const minorVersion = versionMatch[2] ? parseInt(versionMatch[2], 10) : 0

    // Same version logic: >= 4.5 returns true
    // opus-5-0-date, opus-6-date → true
    // opus-4-5-date, opus-4-10-date → true (supports 2-digit minor)
    // opus-4-date (no minor, treated as 4.0) → false
    // opus-4-1-date, opus-4-4-date → false
    if (majorVersion > 4) {
      return true
    }
    if (majorVersion === 4 && minorVersion >= 5) {
      return true
    }
    return false
  }

  // Other cases containing 'opus' but cannot parse version, assume legacy
  return false
}

/**
 * 判断某个 model 名称是否属于 Anthropic Claude 系列模型。
 *
 * 用于 API Key 维度的限额/统计（Claude 周费用）。这里刻意覆盖以下命名：
 * - 标准 Anthropic 模型：claude-*，包括 claude-3-opus、claude-sonnet-*、claude-haiku-* 等
 * - Bedrock 模型：{region}.anthropic.claude-... / anthropic.claude-...
 * - 少数情况下 model 字段可能只包含家族关键词（sonnet/haiku/opus），也视为 Claude 系列
 *
 * 注意：会先去掉支持的 vendor 前缀（例如 "ccr,"）。
 */
function isClaudeFamilyModel(modelName) {
  if (!modelName || typeof modelName !== 'string') {
    return false
  }

  const { baseModel } = parseVendorPrefixedModel(modelName)
  const m = (baseModel || '').trim().toLowerCase()
  if (!m) {
    return false
  }

  // Bedrock 模型格式
  if (
    m.includes('.anthropic.claude-') ||
    m.startsWith('anthropic.claude-') ||
    m.includes('.claude-')
  ) {
    return true
  }

  // 标准 Anthropic 模型 ID
  if (m.startsWith('claude-') || m.includes('claude-')) {
    return true
  }

  // 兜底：某些下游链路里 model 字段可能不带 "claude-" 前缀，但仍包含家族关键词。
  if (CLAUDE_FAMILY_KEYWORDS.some((family) => m.includes(family))) {
    return true
  }

  return false
}

// 新命名：claude-{family}-{major}[-{minor}][-date|-v1:0|-thinking|[1m]|@date]
// minor 限定 1~2 位且后面不能紧跟数字，避免把 8 位日期误识别为 minor。
const CLAUDE_NEW_FORMAT_RE = /(opus|sonnet|haiku|fable)[-. ]?(\d+)(?:[-.](\d{1,2})(?!\d))?/
// 旧命名：claude-{major}[-{minor}]-{family}，例如 claude-3-5-haiku-20241022
const CLAUDE_OLD_FORMAT_RE = /claude[- ](\d+)(?:[-.](\d{1,2})(?!\d))?[- ](opus|sonnet|haiku|fable)/

/**
 * 解析 Claude 模型名中的家族与版本号（会先去除 vendor 前缀）。
 *
 * 支持：
 *   - claude-opus-5-6 / claude-sonnet-4-5-20250929 / claude-fable-5-2
 *   - claude-opus-4.6 / claude-haiku-5-5[1m] / claude-opus-4-6-thinking
 *   - us.anthropic.claude-opus-5-6-v1:0（Bedrock）/ claude-opus-4-6@20260205（Vertex）
 *   - claude-3-5-haiku-20241022 / claude-3-opus-20240229（旧命名）
 *   - opus-latest 等无版本号命名 → major/minor 为 null
 *
 * @param {string} modelName
 * @returns {{family: string, major: number|null, minor: number}|null}
 */
function parseClaudeModelVersion(modelName) {
  if (!modelName || typeof modelName !== 'string') {
    return null
  }

  const m = (getEffectiveModel(modelName) || '').toLowerCase()
  if (!m) {
    return null
  }

  const oldMatch = m.match(CLAUDE_OLD_FORMAT_RE)
  if (oldMatch) {
    return {
      family: oldMatch[3],
      major: parseInt(oldMatch[1], 10),
      minor: oldMatch[2] ? parseInt(oldMatch[2], 10) : 0
    }
  }

  const newMatch = m.match(CLAUDE_NEW_FORMAT_RE)
  if (newMatch) {
    return {
      family: newMatch[1],
      major: parseInt(newMatch[2], 10),
      minor: newMatch[3] ? parseInt(newMatch[3], 10) : 0
    }
  }

  const family = CLAUDE_FAMILY_KEYWORDS.find((keyword) => m.includes(keyword))
  if (family) {
    return { family, major: null, minor: 0 }
  }

  return null
}

/**
 * 推断模型所属的上游厂商（会先去除 vendor 前缀）。
 *
 * @param {string} modelName
 * @returns {'anthropic'|'openai'|'google'|'xai'|null}
 */
function getModelProvider(modelName) {
  if (!modelName || typeof modelName !== 'string') {
    return null
  }

  const m = (getEffectiveModel(modelName) || '').trim().toLowerCase()
  if (!m) {
    return null
  }

  // Antigravity 的 gemini-claude-* 实际是 Claude 模型，因此先判断 Claude
  if (isClaudeFamilyModel(m)) {
    return 'anthropic'
  }
  if (/(^|[/.])(grok-|grok$)/.test(m) || m.startsWith('xai/') || m.startsWith('x-ai/')) {
    return 'xai'
  }
  if (/(^|[/.])gemini-/.test(m) || m.startsWith('models/gemini')) {
    return 'google'
  }
  if (/(^|[/.])(gpt-|chatgpt-|codex-|o[1-9](-|$))/.test(m)) {
    return 'openai'
  }

  return null
}

/**
 * 参与「按模型独立限流」的模型家族。
 *
 * Anthropic 对这些模型分别下发独立的（通常是周级）限额：命中其中一个的 429，
 * 只代表该模型不可用，不代表整个账号耗尽配额。因此必须记入该家族专属的限流桶，
 * 而不能改写为账号级限流（那会把账号上的其它模型一并停掉）。
 */
const RATE_LIMITED_MODEL_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable']

/**
 * 解析模型名所属的限流家族（会先去除 vendor 前缀）。
 * @param {string} modelName - 模型名，如 claude-sonnet-4-5
 * @returns {string|null} - 'opus' | 'sonnet' | 'haiku' | 'fable'，无法识别时返回 null
 */
function getRateLimitModelFamily(modelName) {
  if (!modelName || typeof modelName !== 'string') {
    return null
  }

  const baseModel = (getEffectiveModel(modelName) || '').toLowerCase()
  if (!baseModel) {
    return null
  }

  return RATE_LIMITED_MODEL_FAMILIES.find((family) => baseModel.includes(family)) || null
}

module.exports = {
  parseVendorPrefixedModel,
  hasVendorPrefix,
  getEffectiveModel,
  getVendorType,
  isOpus45OrNewer,
  isClaudeFamilyModel,
  CLAUDE_FAMILY_KEYWORDS,
  parseClaudeModelVersion,
  getModelProvider,
  RATE_LIMITED_MODEL_FAMILIES,
  getRateLimitModelFamily
}
