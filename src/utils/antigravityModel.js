const { parseClaudeModelVersion } = require('./modelHelper')

const DEFAULT_ANTIGRAVITY_MODEL = 'gemini-2.5-flash'

// 上游 ID → 对外暴露的别名；空字符串表示该上游模型不对外展示
const UPSTREAM_TO_ALIAS = {
  'rev19-uic3-1p': 'gemini-2.5-computer-use-preview-10-2025',
  'gemini-3-pro-image': 'gemini-3-pro-image-preview',
  'gemini-3-pro-high': 'gemini-3-pro-preview',
  'gemini-3.1-pro-high': 'gemini-3.1-pro-preview',
  'gemini-3-flash': 'gemini-3-flash-preview',
  'claude-sonnet-4-5': 'gemini-claude-sonnet-4-5',
  'claude-sonnet-4-5-thinking': 'gemini-claude-sonnet-4-5-thinking',
  'claude-opus-4-5-thinking': 'gemini-claude-opus-4-5-thinking',
  'claude-opus-4-6-thinking': 'gemini-claude-opus-4-6-thinking',
  'claude-sonnet-4-6': 'gemini-claude-sonnet-4-6',
  'claude-sonnet-4-6-thinking': 'gemini-claude-sonnet-4-6-thinking',
  chat_20706: '',
  chat_23310: '',
  'gemini-2.5-flash-thinking': '',
  'gemini-3-pro-low': '',
  'gemini-3.1-pro-low': '',
  'gemini-2.5-pro': ''
}

// 对外别名 → 上游 ID
const ALIAS_TO_UPSTREAM = {
  'gemini-2.5-computer-use-preview-10-2025': 'rev19-uic3-1p',
  'gemini-3-pro-image-preview': 'gemini-3-pro-image',
  'gemini-3-pro-preview': 'gemini-3-pro-high',
  'gemini-3.1-pro-preview': 'gemini-3.1-pro-high',
  'gemini-3-flash-preview': 'gemini-3-flash',
  'gemini-claude-sonnet-4-5': 'claude-sonnet-4-5',
  'gemini-claude-sonnet-4-5-thinking': 'claude-sonnet-4-5-thinking',
  'gemini-claude-opus-4-5-thinking': 'claude-opus-4-5-thinking',
  'gemini-claude-opus-4-6-thinking': 'claude-opus-4-6-thinking',
  'gemini-claude-sonnet-4-6': 'claude-sonnet-4-6',
  'gemini-claude-sonnet-4-6-thinking': 'claude-sonnet-4-6-thinking'
}

// 思考等级后缀（客户端可写作 gemini-3.1-pro-preview-low / gemini-3.5-flash-high 等）
const THINKING_LEVEL_SUFFIXES = ['minimal', 'low', 'medium', 'high', 'xhigh']
const THINKING_LEVEL_SUFFIX_RE = new RegExp(`^(.+)-(${THINKING_LEVEL_SUFFIXES.join('|')})$`)

const GEMINI_PRO_THINKING = Object.freeze({
  min: 128,
  max: 32768,
  zeroAllowed: false,
  dynamicAllowed: true,
  levels: ['low', 'high']
})

const GEMINI_FLASH_THINKING = Object.freeze({
  min: 128,
  max: 32768,
  zeroAllowed: false,
  dynamicAllowed: true,
  levels: ['minimal', 'low', 'medium', 'high']
})

const CLAUDE_THINKING_METADATA = Object.freeze({
  thinking: { min: 1024, max: 200000, zeroAllowed: false, dynamicAllowed: true },
  maxCompletionTokens: 64000
})

const ANTIGRAVITY_MODEL_METADATA = {
  'gemini-2.5-flash': {
    thinking: { min: 0, max: 24576, zeroAllowed: true, dynamicAllowed: true },
    name: 'models/gemini-2.5-flash'
  },
  'gemini-2.5-flash-lite': {
    thinking: { min: 0, max: 24576, zeroAllowed: true, dynamicAllowed: true },
    name: 'models/gemini-2.5-flash-lite'
  },
  'gemini-2.5-computer-use-preview-10-2025': {
    name: 'models/gemini-2.5-computer-use-preview-10-2025'
  },
  'gemini-3-pro-preview': {
    thinking: { ...GEMINI_PRO_THINKING },
    name: 'models/gemini-3-pro-preview'
  },
  'gemini-3-pro-image-preview': {
    thinking: { ...GEMINI_PRO_THINKING },
    name: 'models/gemini-3-pro-image-preview'
  },
  'gemini-3.1-pro-preview': {
    thinking: { ...GEMINI_PRO_THINKING },
    name: 'models/gemini-3.1-pro-preview'
  },
  'gemini-3-flash-preview': {
    thinking: { ...GEMINI_FLASH_THINKING },
    name: 'models/gemini-3-flash-preview'
  },
  'gemini-claude-sonnet-4-5-thinking': CLAUDE_THINKING_METADATA,
  'gemini-claude-opus-4-5-thinking': CLAUDE_THINKING_METADATA,
  'gemini-claude-opus-4-6-thinking': CLAUDE_THINKING_METADATA,
  'gemini-claude-sonnet-4-6-thinking': CLAUDE_THINKING_METADATA
}

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

function normalizeAntigravityModelInput(model, defaultModel = DEFAULT_ANTIGRAVITY_MODEL) {
  if (!model || typeof model !== 'string') {
    return defaultModel
  }
  const trimmed = model.trim()
  if (!trimmed) {
    return defaultModel
  }
  return trimmed.startsWith('models/') ? trimmed.slice('models/'.length) : trimmed
}

/**
 * 拆分思考等级后缀：gemini-3.1-pro-preview-low → { baseModel: 'gemini-3.1-pro-preview', level: 'low' }
 * 没有后缀时 level 为 null。
 */
function parseAntigravityThinkingLevelSuffix(modelName) {
  const normalized = normalizeAntigravityModelInput(modelName)
  const match = normalized.match(THINKING_LEVEL_SUFFIX_RE)
  if (!match) {
    return { baseModel: normalized, level: null }
  }
  return { baseModel: match[1], level: match[2] }
}

/**
 * 解析 Gemini 版本与档位：gemini-3.5-flash-lite → { major: 3, minor: 5, tier: 'flash-lite' }
 * Gemini 4 代号命名（gemini-4-carbon / neon / hydrogen）视为 pro 档位。
 */
function parseGeminiModel(modelName) {
  const match = /^gemini-(\d+)(?:\.(\d+))?-([a-z][a-z0-9-]*)$/.exec(modelName || '')
  if (!match) {
    return null
  }
  const major = parseInt(match[1], 10)
  const minor = match[2] ? parseInt(match[2], 10) : 0
  const rest = match[3]
  let tier = 'pro'
  if (/^flash-lite(?:-|$)/.test(rest)) {
    tier = 'flash-lite'
  } else if (/^flash(?:-|$)/.test(rest)) {
    tier = 'flash'
  } else if (/^pro(?:-|$)/.test(rest)) {
    tier = 'pro'
  } else if (major < 4) {
    // 3.x 的其他变体（image / computer-use 等）不做推断
    tier = null
  }
  return { major, minor, tier, rest }
}

/**
 * 判断模型是否支持 generationConfig.thinkingConfig.thinkingLevel（Gemini 3 及更新）。
 * 注意：gemini-3.1-* / gemini-3.5-* / gemini-4-* 均支持，不能只判断 'gemini-3-' 前缀。
 */
function supportsAntigravityThinkingLevel(modelName) {
  const { baseModel } = parseAntigravityThinkingLevelSuffix(modelName)
  const parsed = parseGeminiModel(baseModel)
  return Boolean(parsed && parsed.major >= 3)
}

function getAntigravityModelAlias(modelName) {
  const normalized = normalizeAntigravityModelInput(modelName)
  if (hasOwn(UPSTREAM_TO_ALIAS, normalized)) {
    return UPSTREAM_TO_ALIAS[normalized]
  }

  // 通用规则：上游 gemini-{ver}-pro-high → gemini-{ver}-pro-preview；-low 变体不对外展示
  const proLevel = /^gemini-(\d+(?:\.\d+)?)-pro-(high|low)$/.exec(normalized)
  if (proLevel) {
    return proLevel[2] === 'high' ? `gemini-${proLevel[1]}-pro-preview` : ''
  }

  // 通用规则：上游 Claude 模型以 gemini-claude-* 别名暴露（与既有映射表保持一致）
  if (/^claude-(opus|sonnet|haiku|fable)-/.test(normalized)) {
    return `gemini-${normalized}`
  }

  return normalized
}

function isModernClaude(modelName) {
  const parsed = parseClaudeModelVersion(modelName)
  if (!parsed || parsed.major === null) {
    return false
  }
  return parsed.major > 4 || (parsed.major === 4 && parsed.minor >= 5)
}

function getAntigravityModelMetadata(modelName) {
  const normalized = normalizeAntigravityModelInput(modelName)
  if (hasOwn(ANTIGRAVITY_MODEL_METADATA, normalized)) {
    return ANTIGRAVITY_MODEL_METADATA[normalized]
  }

  const { baseModel, level } = parseAntigravityThinkingLevelSuffix(normalized)
  if (level && hasOwn(ANTIGRAVITY_MODEL_METADATA, baseModel)) {
    return ANTIGRAVITY_MODEL_METADATA[baseModel]
  }

  if (baseModel.startsWith('claude-') || baseModel.startsWith('gemini-claude-')) {
    const claudeId = baseModel.replace(/^gemini-/, '')
    const prefixed = `gemini-${claudeId}`
    if (hasOwn(ANTIGRAVITY_MODEL_METADATA, prefixed)) {
      return ANTIGRAVITY_MODEL_METADATA[prefixed]
    }
    const thinkingAlias = `${prefixed.replace(/-thinking$/, '')}-thinking`
    if (hasOwn(ANTIGRAVITY_MODEL_METADATA, thinkingAlias)) {
      return ANTIGRAVITY_MODEL_METADATA[thinkingAlias]
    }
    // Claude 4.5+ / 5.x（含 Fable）在 Antigravity 上统一走 thinking 预算
    if (isModernClaude(claudeId)) {
      return CLAUDE_THINKING_METADATA
    }
    return null
  }

  // Gemini 3.x 后续版本 / Gemini 4：按档位推断思考配置
  const gemini = parseGeminiModel(baseModel)
  if (gemini && (gemini.major > 3 || (gemini.major === 3 && gemini.minor > 1))) {
    if (gemini.tier === 'pro') {
      return { thinking: { ...GEMINI_PRO_THINKING }, name: `models/${baseModel}` }
    }
    if (gemini.tier === 'flash' || gemini.tier === 'flash-lite') {
      return { thinking: { ...GEMINI_FLASH_THINKING }, name: `models/${baseModel}` }
    }
  }

  return null
}

// 上游 pro 模型只区分 low / high 两档
function toUpstreamProLevel(level) {
  return level === 'minimal' || level === 'low' ? 'low' : 'high'
}

function mapAntigravityUpstreamModel(model) {
  const normalized = normalizeAntigravityModelInput(model)
  if (hasOwn(ALIAS_TO_UPSTREAM, normalized)) {
    return ALIAS_TO_UPSTREAM[normalized]
  }

  let upstream = normalized

  // 思考等级后缀：gemini-{ver}-pro[-preview]-{level} → gemini-{ver}-pro-{low|high}
  const { baseModel, level } = parseAntigravityThinkingLevelSuffix(normalized)
  if (level) {
    const proMatch = /^gemini-(\d+(?:\.\d+)?)-pro(?:-preview)?$/.exec(baseModel)
    if (proMatch) {
      return `gemini-${proMatch[1]}-pro-${toUpstreamProLevel(level)}`
    }
    // 其他模型（flash / claude）不支持在模型名里携带等级，去掉后缀交由 thinkingConfig 控制
    if (baseModel.startsWith('gemini-') || baseModel.includes('claude-')) {
      upstream = hasOwn(ALIAS_TO_UPSTREAM, baseModel) ? ALIAS_TO_UPSTREAM[baseModel] : baseModel
    }
  } else {
    // 通用规则：gemini-{ver}-pro-preview → gemini-{ver}-pro-high（与 3 / 3.1 的既有映射一致）
    const proPreview = /^gemini-(\d+(?:\.\d+)?)-pro-preview$/.exec(normalized)
    if (proPreview) {
      return `gemini-${proPreview[1]}-pro-high`
    }
  }

  if (upstream.startsWith('gemini-claude-')) {
    upstream = upstream.replace(/^gemini-/, '')
  }

  const mapping = {
    // Opus：上游更常见的是 thinking 变体（CLIProxyAPI 也按此处理）
    'claude-opus-4-5': 'claude-opus-4-5-thinking',
    'claude-opus-4-6': 'claude-opus-4-6-thinking',
    // Gemini thinking 变体回退
    'gemini-2.5-flash-thinking': 'gemini-2.5-flash'
  }

  if (hasOwn(mapping, upstream)) {
    return mapping[upstream]
  }

  // Opus 5.x 沿用 4.5 / 4.6 的规则：裸 ID 映射到 thinking 变体
  if (/^claude-opus-(\d+)-(\d{1,2})$/.test(upstream) && isModernClaude(upstream)) {
    return `${upstream}-thinking`
  }

  return upstream
}

module.exports = {
  DEFAULT_ANTIGRAVITY_MODEL,
  THINKING_LEVEL_SUFFIXES,
  normalizeAntigravityModelInput,
  parseAntigravityThinkingLevelSuffix,
  supportsAntigravityThinkingLevel,
  getAntigravityModelAlias,
  getAntigravityModelMetadata,
  mapAntigravityUpstreamModel
}
