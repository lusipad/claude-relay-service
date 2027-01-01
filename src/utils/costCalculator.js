const pricingService = require('../services/pricingService')
const logger = require('./logger')
const {
  getEffectiveModel,
  getModelProvider,
  isClaudeFamilyModel,
  parseClaudeModelVersion
} = require('./modelHelper')

const warnedDetailedPricingFallbackModels = new Set()
const staticPricingCache = new Map()
const MAX_STATIC_PRICING_CACHE_SIZE = 2048
const hasOwn = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)

const TIER_PRICING = {
  // Claude 5.x（Anthropic 官方 2026 年底定价）
  claudeOpus5: { input: 4.0, output: 20.0, cacheWrite: 5.0, cacheRead: 0.2 },
  claudeFable5: { input: 8.0, output: 40.0, cacheWrite: 10.0, cacheRead: 0.2 },
  claudeSonnet5: { input: 2.0, output: 10.0, cacheWrite: 2.5, cacheRead: 0.1 },
  claudeHaiku5: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  // Claude 4.x / 3.x
  claudeOpus45: { input: 5.0, output: 25.0, cacheWrite: 6.25, cacheRead: 0.5 },
  claudeSonnet4: { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 },
  claudeHaiku45: { input: 1.0, output: 5.0, cacheWrite: 1.25, cacheRead: 0.1 },
  claudeOpusLegacy: { input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5 },
  claudeHaiku35: { input: 0.8, output: 4.0, cacheWrite: 1.0, cacheRead: 0.08 },
  claudeHaiku3: { input: 0.25, output: 1.25, cacheWrite: 0.3, cacheRead: 0.03 },
  // OpenAI GPT-6.x（Astra / Sol / Terra / Luna）
  gpt6Astra: { input: 8.0, output: 40.0, cacheWrite: 10.0, cacheRead: 0.4 },
  gpt6AstraBase: { input: 10.0, output: 50.0, cacheWrite: 12.5, cacheRead: 1.0 },
  gpt6Sol: { input: 2.0, output: 10.0, cacheWrite: 2.5, cacheRead: 0.1 },
  gpt6Terra: { input: 1.0, output: 5.0, cacheWrite: 1.25, cacheRead: 0.05 },
  gpt6Luna: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  gpt6Cyber: { input: 20.0, output: 100.0, cacheWrite: 25.0, cacheRead: 2.0 },
  gpt62Cyber: { input: 40.0, output: 200.0, cacheWrite: 50.0, cacheRead: 2.0 },
  // OpenAI GPT-5.6 / 5.5 / 5.4 / 5.x & Codex
  gpt56Sol: { input: 5.0, output: 30.0, cacheWrite: 6.25, cacheRead: 0.5 },
  gpt56Terra: { input: 2.0, output: 12.0, cacheWrite: 2.5, cacheRead: 0.2 },
  gpt56Luna: { input: 0.2, output: 1.2, cacheWrite: 0.25, cacheRead: 0.02 },
  gpt54Base: { input: 2.5, output: 15.0, cacheWrite: 2.5, cacheRead: 0.25 },
  gpt54Pro: { input: 30.0, output: 180.0, cacheWrite: 30.0, cacheRead: 3.0 },
  gpt54Mini: { input: 0.75, output: 4.5, cacheWrite: 0.75, cacheRead: 0.075 },
  gpt54Nano: { input: 0.2, output: 1.25, cacheWrite: 0.2, cacheRead: 0.02 },
  gpt5Modern: { input: 1.75, output: 14.0, cacheWrite: 1.75, cacheRead: 0.175 },
  gpt5Base: { input: 1.25, output: 10.0, cacheWrite: 1.25, cacheRead: 0.125 },
  gpt5Pro: { input: 21.0, output: 168.0, cacheWrite: 21.0, cacheRead: 2.1 },
  gpt5Mini: { input: 0.25, output: 2.0, cacheWrite: 0.25, cacheRead: 0.025 },
  gpt5Nano: { input: 0.05, output: 0.4, cacheWrite: 0.05, cacheRead: 0.005 },
  // Multimodal Image / Realtime / Audio
  gptImage: { input: 5.0, output: 30.0, cacheWrite: 5.0, cacheRead: 1.25 },
  gptImageMini: { input: 2.0, output: 8.0, cacheWrite: 2.0, cacheRead: 0.2 },
  gptRealtime2: { input: 4.0, output: 24.0, cacheWrite: 4.0, cacheRead: 0.4 },
  gptRealtime2Mini: { input: 0.6, output: 2.4, cacheWrite: 0.6, cacheRead: 0.06 },
  gptRealtime: { input: 32.0, output: 64.0, cacheWrite: 32.0, cacheRead: 0.4 },
  gptRealtimeMini: { input: 10.0, output: 20.0, cacheWrite: 10.0, cacheRead: 0.3 },
  gptAudio: { input: 2.5, output: 10.0, cacheWrite: 2.5, cacheRead: 0.25 },
  gptTranscribe: { input: 2.5, output: 10.0, cacheWrite: 2.5, cacheRead: 0.25 },
  gptTts: { input: 0.6, output: 12.0, cacheWrite: 0.6, cacheRead: 0.06 }
}

// 静态备用价格配置 (USD per 1M tokens)
const MODEL_PRICING = {
  // Claude 5.x
  'claude-opus-5-6': TIER_PRICING.claudeOpus5,
  'claude-sonnet-5-6': TIER_PRICING.claudeSonnet5,
  'claude-fable-5-2': TIER_PRICING.claudeFable5,
  'claude-mythos-5-2': TIER_PRICING.claudeFable5,
  'claude-opus-5-5': TIER_PRICING.claudeOpus5,
  'claude-sonnet-5-5': TIER_PRICING.claudeSonnet5,
  'claude-haiku-5-5': TIER_PRICING.claudeHaiku5,
  'claude-opus-5': TIER_PRICING.claudeOpus5,
  'claude-sonnet-5': TIER_PRICING.claudeSonnet5,
  'claude-fable-5-1': TIER_PRICING.claudeFable5,
  'claude-fable-5': TIER_PRICING.claudeFable5,
  'claude-mythos-5-1': TIER_PRICING.claudeFable5,
  'claude-mythos-5': TIER_PRICING.claudeFable5,

  // Claude 4.x
  'claude-opus-4-8': TIER_PRICING.claudeOpus45,
  'claude-opus-4-7': TIER_PRICING.claudeOpus45,
  'claude-opus-4-6': TIER_PRICING.claudeOpus45,
  'claude-sonnet-4-6': TIER_PRICING.claudeSonnet4,
  'claude-opus-4-5-20251101': TIER_PRICING.claudeOpus45,
  'claude-sonnet-4-5-20250929': TIER_PRICING.claudeSonnet4,
  'claude-haiku-4-5-20251001': TIER_PRICING.claudeHaiku45,
  'claude-opus-4-1-20250805': TIER_PRICING.claudeOpusLegacy,
  'claude-opus-4-20250514': TIER_PRICING.claudeOpusLegacy,
  'claude-sonnet-4-20250514': TIER_PRICING.claudeSonnet4,

  // Claude 3.x
  'claude-3-7-sonnet-20250219': TIER_PRICING.claudeSonnet4,
  'claude-3-5-sonnet-20241022': TIER_PRICING.claudeSonnet4,
  'claude-3-5-haiku-20241022': TIER_PRICING.claudeHaiku35,
  'claude-3-opus-20240229': TIER_PRICING.claudeOpusLegacy,
  'claude-3-sonnet-20240229': TIER_PRICING.claudeSonnet4,
  'claude-3-haiku-20240307': TIER_PRICING.claudeHaiku3,

  // OpenAI GPT-6.x
  'gpt-6.3-astra': TIER_PRICING.gpt6Astra,
  'gpt-6.2-astra': TIER_PRICING.gpt6Astra,
  'gpt-6.2-sol': TIER_PRICING.gpt6Sol,
  'gpt-6.2-cyber': TIER_PRICING.gpt62Cyber,
  'gpt-6.1-sol': TIER_PRICING.gpt6Sol,
  'gpt-6.1-terra': TIER_PRICING.gpt6Terra,
  'gpt-6-astra': TIER_PRICING.gpt6AstraBase,
  'gpt-6-sol': TIER_PRICING.gpt6Sol,
  'gpt-6-luna': TIER_PRICING.gpt6Luna,
  'gpt-6-cyber': TIER_PRICING.gpt6Cyber,
  'gpt-6-rosalind': TIER_PRICING.gpt6AstraBase,

  // OpenAI GPT-5.x & Codex
  'gpt-5.6': TIER_PRICING.gpt56Sol,
  'gpt-5.6-sol': TIER_PRICING.gpt56Sol,
  'gpt-5.6-terra': TIER_PRICING.gpt56Terra,
  'gpt-5.6-luna': TIER_PRICING.gpt56Luna,
  'gpt-5.6-cyber': TIER_PRICING.gpt6Cyber,
  'gpt-5.5': TIER_PRICING.gpt56Sol,
  'gpt-5.5-pro': TIER_PRICING.gpt54Pro,
  'gpt-5.4': TIER_PRICING.gpt54Base,
  'gpt-5.4-pro': TIER_PRICING.gpt54Pro,
  'gpt-5.4-mini': TIER_PRICING.gpt54Mini,
  'gpt-5.4-nano': TIER_PRICING.gpt54Nano,
  'gpt-5.3-codex': TIER_PRICING.gpt5Modern,
  'gpt-5.3-codex-spark': TIER_PRICING.gpt5Modern,
  'gpt-5.2': TIER_PRICING.gpt5Modern,
  'gpt-5.2-codex': TIER_PRICING.gpt5Modern,
  'gpt-5.2-pro': TIER_PRICING.gpt5Pro,
  'gpt-5.1': TIER_PRICING.gpt5Base,
  'gpt-5.1-codex': TIER_PRICING.gpt5Base,
  'gpt-5.1-codex-max': TIER_PRICING.gpt5Base,
  'gpt-5.1-codex-mini': TIER_PRICING.gpt5Mini,
  'gpt-5': TIER_PRICING.gpt5Base,
  'gpt-5-mini': TIER_PRICING.gpt5Mini,
  'gpt-5-nano': TIER_PRICING.gpt5Nano,
  'codex-mini': TIER_PRICING.gpt5Mini,

  // 默认定价（用于完全未知的模型）
  unknown: {
    input: 3.0,
    output: 15.0,
    cacheWrite: 3.75,
    cacheRead: 0.3
  }
}

function normalizeStaticModelCandidate(model) {
  if (!model || typeof model !== 'string') {
    return ''
  }
  let normalized = getEffectiveModel(model)
    .replace(/\[1m\]/gi, '')
    .trim()
  if (normalized.includes('@')) {
    normalized = normalized.split('@')[0]
  }
  normalized = normalized.replace(/^(?:models|openai|anthropic)\//i, '')
  if (
    normalized.includes('.anthropic.') ||
    normalized.includes('.claude') ||
    normalized.includes(':')
  ) {
    normalized = normalized
      .replace(/^(?:us|eu|apac|global)\./i, '')
      .replace(/^anthropic\./i, '')
      .replace(/-v\d+:\d+$/i, '')
  }
  normalized = normalized
    .replace(/-(minimal|low|medium|high|xhigh)$/i, '')
    .replace(/-thinking$/i, '')
    .replace(/-(?:latest|\d{8}|\d{4}-\d{2}-\d{2})$/i, '')
  return normalized.toLowerCase()
}

function matchFamilyTierPricing(canonical) {
  if (!canonical) {
    return null
  }

  if (isClaudeFamilyModel(canonical)) {
    const parsed = parseClaudeModelVersion(canonical)
    const family = parsed?.family
    const major = parsed?.major ?? null
    const minor = parsed?.minor ?? 0
    if (family === 'fable' || family === 'mythos') {
      return TIER_PRICING.claudeFable5
    }
    if (family === 'opus') {
      if (major === null || major >= 5) {
        return TIER_PRICING.claudeOpus5
      }
      return major === 4 && minor >= 5 ? TIER_PRICING.claudeOpus45 : TIER_PRICING.claudeOpusLegacy
    }
    if (family === 'sonnet') {
      return major === null || major >= 5 ? TIER_PRICING.claudeSonnet5 : TIER_PRICING.claudeSonnet4
    }
    if (family === 'haiku') {
      if (major === null || major >= 5) {
        return TIER_PRICING.claudeHaiku5
      }
      if (major < 4) {
        return minor >= 5 ? TIER_PRICING.claudeHaiku35 : TIER_PRICING.claudeHaiku3
      }
      return TIER_PRICING.claudeHaiku45
    }
  }

  if (/^(?:gpt-image|chatgpt-image|dall-e)(?:[.-]|$)/.test(canonical)) {
    return /(?:^|-)mini(?:-|$)/.test(canonical) ? TIER_PRICING.gptImageMini : TIER_PRICING.gptImage
  }
  if (/(?:^|-)realtime(?:-|$)/.test(canonical)) {
    const isRealtime2 = /realtime-2(?:\.\d+)?(?:-|$)/.test(canonical)
    if (/(?:^|-)mini(?:-|$)/.test(canonical)) {
      return isRealtime2 ? TIER_PRICING.gptRealtime2Mini : TIER_PRICING.gptRealtimeMini
    }
    return isRealtime2 ? TIER_PRICING.gptRealtime2 : TIER_PRICING.gptRealtime
  }
  if (/(?:^|-)transcribe(?:-|$)/.test(canonical) || /^whisper(?:-|$)/.test(canonical)) {
    return TIER_PRICING.gptTranscribe
  }
  if (/(?:^|-)tts(?:-|$)/.test(canonical)) {
    return TIER_PRICING.gptTts
  }
  if (/(?:^|-)audio(?:-|$)/.test(canonical)) {
    return TIER_PRICING.gptAudio
  }

  if (/^gpt-6(?:[.-]|$)/.test(canonical)) {
    if (/(?:^|-)cyber(?:-|$)/.test(canonical)) {
      return /^gpt-6\.(?:[2-9]|\d{2,})(?:-|$)/.test(canonical)
        ? TIER_PRICING.gpt62Cyber
        : TIER_PRICING.gpt6Cyber
    }
    if (/(?:^|-)rosalind(?:-|$)/.test(canonical)) {
      return TIER_PRICING.gpt6AstraBase
    }
    if (/(?:^|-)astra(?:-|$)/.test(canonical)) {
      return /^gpt-6\.(?:[2-9]|\d{2,})(?:-|$)/.test(canonical)
        ? TIER_PRICING.gpt6Astra
        : TIER_PRICING.gpt6AstraBase
    }
    if (/(?:^|-)luna(?:-|$)/.test(canonical)) {
      return TIER_PRICING.gpt6Luna
    }
    if (/(?:^|-)terra(?:-|$)/.test(canonical)) {
      return TIER_PRICING.gpt6Terra
    }
    return TIER_PRICING.gpt6Sol
  }

  if (/^gpt-5(?:[.-]|$)/.test(canonical) || /^codex-mini(?:[.-]|$)/.test(canonical)) {
    if (/^gpt-5\.6(?:-|$)/.test(canonical)) {
      if (/(?:^|-)luna(?:-|$)/.test(canonical)) {
        return TIER_PRICING.gpt56Luna
      }
      if (/(?:^|-)terra(?:-|$)/.test(canonical)) {
        return TIER_PRICING.gpt56Terra
      }
      if (/(?:^|-)cyber(?:-|$)/.test(canonical)) {
        return TIER_PRICING.gpt6Cyber
      }
      return TIER_PRICING.gpt56Sol
    }
    if (/^gpt-5\.5(?:-|$)/.test(canonical)) {
      if (/(?:^|-)pro(?:-|$)/.test(canonical)) {
        return TIER_PRICING.gpt54Pro
      }
      return TIER_PRICING.gpt56Sol
    }
    if (/^gpt-5\.4(?:-|$)/.test(canonical)) {
      if (/(?:^|-)pro(?:-|$)/.test(canonical)) {
        return TIER_PRICING.gpt54Pro
      }
      if (/(?:^|-)mini(?:-|$)/.test(canonical)) {
        return TIER_PRICING.gpt54Mini
      }
      if (/(?:^|-)nano(?:-|$)/.test(canonical)) {
        return TIER_PRICING.gpt54Nano
      }
      return TIER_PRICING.gpt54Base
    }
    if (/(?:^|-)nano(?:-|$)/.test(canonical)) {
      return TIER_PRICING.gpt5Nano
    }
    if (/(?:^|-)mini(?:-|$)/.test(canonical)) {
      return TIER_PRICING.gpt5Mini
    }
    if (/(?:^|-)pro(?:-|$)/.test(canonical)) {
      return TIER_PRICING.gpt5Pro
    }
    if (/^gpt-5\.(?:[2-9]|\d{2,})(?:-|$)/.test(canonical)) {
      return TIER_PRICING.gpt5Modern
    }
    return TIER_PRICING.gpt5Base
  }

  return null
}

class CostCalculator {
  static isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value)
  }

  static isDetailedPricingRequest(usage, model = 'unknown') {
    return (
      (usage.cache_creation && typeof usage.cache_creation === 'object') ||
      (typeof model === 'string' && model.includes('[1m]'))
    )
  }

  static isValidPricingServiceResult(result) {
    return (
      result &&
      result.hasPricing === true &&
      result.pricing &&
      this.isFiniteNumber(result.pricing.input) &&
      this.isFiniteNumber(result.pricing.output) &&
      this.isFiniteNumber(result.pricing.cacheCreate) &&
      this.isFiniteNumber(result.pricing.cacheRead) &&
      this.isFiniteNumber(result.inputCost) &&
      this.isFiniteNumber(result.outputCost) &&
      this.isFiniteNumber(result.cacheCreateCost) &&
      this.isFiniteNumber(result.cacheReadCost) &&
      this.isFiniteNumber(result.totalCost)
    )
  }

  static isOpenAIModel(model, pricingData = null) {
    if (pricingData?.litellm_provider === 'openai') {
      return true
    }
    if (typeof model === 'string') {
      if (getModelProvider(model) === 'openai') {
        return true
      }
      return model.includes('gpt') || /(?:^|[/-])o[1-9](?:-|$)/i.test(model)
    }
    return false
  }

  /**
   * 解析静态备用价格（带 Map 记忆化）
   * @param {string} model
   * @returns {{pricing: Object, source: 'static'|'unknown-fallback'}}
   */
  static resolveStaticPricing(model) {
    const safeModel = typeof model === 'string' && model ? model : 'unknown'
    if (safeModel === 'unknown') {
      return { pricing: MODEL_PRICING.unknown, source: 'unknown-fallback' }
    }
    if (hasOwn(MODEL_PRICING, safeModel)) {
      return { pricing: MODEL_PRICING[safeModel], source: 'static' }
    }
    if (staticPricingCache.has(safeModel)) {
      return staticPricingCache.get(safeModel)
    }

    const canonical = normalizeStaticModelCandidate(safeModel)
    let resolved
    if (canonical && canonical !== 'unknown' && hasOwn(MODEL_PRICING, canonical)) {
      resolved = { pricing: MODEL_PRICING[canonical], source: 'static' }
    } else {
      const familyPricing = matchFamilyTierPricing(canonical)
      resolved = familyPricing
        ? { pricing: familyPricing, source: 'static' }
        : { pricing: MODEL_PRICING.unknown, source: 'unknown-fallback' }
    }

    if (staticPricingCache.size >= MAX_STATIC_PRICING_CACHE_SIZE) {
      const oldestKey = staticPricingCache.keys().next().value
      if (oldestKey !== undefined) {
        staticPricingCache.delete(oldestKey)
      }
    }
    staticPricingCache.set(safeModel, resolved)
    return resolved
  }

  static getPricingSource(model, pricingData) {
    if (pricingData) {
      return 'dynamic'
    }
    return this.resolveStaticPricing(model).source
  }

  static logDetailedPricingFallback(model, usage, result) {
    const warnKey = typeof model === 'string' && model ? model : 'unknown'

    if (warnedDetailedPricingFallbackModels.has(warnKey)) {
      return
    }

    warnedDetailedPricingFallbackModels.add(warnKey)

    const hasDetailedCache = !!(usage.cache_creation && typeof usage.cache_creation === 'object')
    const isLongContextModel = typeof model === 'string' && model.includes('[1m]')

    logger.warn(
      `💰 Missing detailed pricing for model ${warnKey}; using fallback pricing ` +
        `(hasPricing=${result?.hasPricing === true}, cacheCreation=${hasDetailedCache}, longContext=${isLongContextModel})`
    )
  }

  static buildDetailedPricingResult(usage, model, result) {
    return {
      model,
      pricing: {
        input: result.pricing.input * 1000000, // 转换为 per 1M tokens
        output: result.pricing.output * 1000000,
        cacheWrite: result.pricing.cacheCreate * 1000000,
        cacheRead: result.pricing.cacheRead * 1000000
      },
      usingDynamicPricing: true,
      isLongContextRequest: result.isLongContextRequest || false,
      usage: {
        inputTokens: usage.input_tokens || 0,
        outputTokens: usage.output_tokens || 0,
        cacheCreateTokens: usage.cache_creation_input_tokens || 0,
        cacheReadTokens: usage.cache_read_input_tokens || 0,
        totalTokens:
          (usage.input_tokens || 0) +
          (usage.output_tokens || 0) +
          (usage.cache_creation_input_tokens || 0) +
          (usage.cache_read_input_tokens || 0)
      },
      costs: {
        input: result.inputCost,
        output: result.outputCost,
        cacheCreate: result.cacheCreateCost,
        cacheWrite: result.cacheCreateCost,
        cacheRead: result.cacheReadCost,
        ephemeral5m: result.ephemeral5mCost || 0,
        ephemeral1h: result.ephemeral1hCost || 0,
        total: result.totalCost
      },
      formatted: {
        input: this.formatCost(result.inputCost),
        output: this.formatCost(result.outputCost),
        cacheCreate: this.formatCost(result.cacheCreateCost),
        cacheWrite: this.formatCost(result.cacheCreateCost),
        cacheRead: this.formatCost(result.cacheReadCost),
        ephemeral5m: this.formatCost(result.ephemeral5mCost || 0),
        ephemeral1h: this.formatCost(result.ephemeral1hCost || 0),
        total: this.formatCost(result.totalCost)
      },
      debug: {
        isOpenAIModel: this.isOpenAIModel(model),
        hasCacheCreatePrice: !!result.pricing.cacheCreate,
        cacheCreateTokens: usage.cache_creation_input_tokens || 0,
        cacheWritePriceUsed: result.pricing.cacheCreate * 1000000,
        isLongContextModel: typeof model === 'string' && model.includes('[1m]'),
        isLongContextRequest: result.isLongContextRequest || false,
        usedFallbackPricing: false,
        pricingSource: 'dynamic'
      }
    }
  }

  static buildLegacyCostResult(usage, model = 'unknown', serviceTier = null, options = {}) {
    const safeModel = typeof model === 'string' && model ? model : 'unknown'

    const inputTokens = usage.input_tokens || 0
    const outputTokens = usage.output_tokens || 0
    const cacheCreateTokens = usage.cache_creation_input_tokens || 0
    const cacheReadTokens = usage.cache_read_input_tokens || 0

    const pricingData = pricingService.getModelPricing(safeModel)
    let pricing
    let pricingSource
    let usingDynamicPricing = false

    if (pricingData) {
      const usePriority =
        serviceTier === 'priority' &&
        (pricingData.supports_service_tier ||
          Boolean(
            pricingData.input_cost_per_token_priority || pricingData.output_cost_per_token_priority
          ))

      const inputPrice =
        ((usePriority && pricingData.input_cost_per_token_priority) ||
          pricingData.input_cost_per_token ||
          0) * 1000000
      const outputPrice =
        ((usePriority && pricingData.output_cost_per_token_priority) ||
          pricingData.output_cost_per_token ||
          pricingData.output_cost_per_image_token ||
          0) * 1000000
      const cacheReadPrice =
        ((usePriority && pricingData.cache_read_input_token_cost_priority) ||
          pricingData.cache_read_input_token_cost ||
          0) * 1000000

      let cacheWritePrice = (pricingData.cache_creation_input_token_cost || 0) * 1000000

      if (
        this.isOpenAIModel(safeModel, pricingData) &&
        !pricingData.cache_creation_input_token_cost &&
        cacheCreateTokens > 0
      ) {
        cacheWritePrice = inputPrice
      }

      pricing = {
        input: inputPrice,
        output: outputPrice,
        cacheWrite: cacheWritePrice,
        cacheRead: cacheReadPrice
      }
      pricingSource = 'dynamic'
      usingDynamicPricing = true
    } else {
      ;({ pricing, source: pricingSource } = this.resolveStaticPricing(safeModel))
    }

    const inputCost = (inputTokens / 1000000) * pricing.input
    const outputCost = (outputTokens / 1000000) * pricing.output
    const cacheWriteCost = (cacheCreateTokens / 1000000) * pricing.cacheWrite
    const cacheReadCost = (cacheReadTokens / 1000000) * pricing.cacheRead

    const totalCost = inputCost + outputCost + cacheWriteCost + cacheReadCost

    return {
      model: safeModel,
      pricing,
      usingDynamicPricing,
      usage: {
        inputTokens,
        outputTokens,
        cacheCreateTokens,
        cacheReadTokens,
        totalTokens: inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens
      },
      costs: {
        input: inputCost,
        output: outputCost,
        cacheCreate: cacheWriteCost,
        cacheWrite: cacheWriteCost,
        cacheRead: cacheReadCost,
        ephemeral5m: 0,
        ephemeral1h: 0,
        total: totalCost
      },
      formatted: {
        input: this.formatCost(inputCost),
        output: this.formatCost(outputCost),
        cacheCreate: this.formatCost(cacheWriteCost),
        cacheWrite: this.formatCost(cacheWriteCost),
        cacheRead: this.formatCost(cacheReadCost),
        ephemeral5m: this.formatCost(0),
        ephemeral1h: this.formatCost(0),
        total: this.formatCost(totalCost)
      },
      debug: {
        isOpenAIModel: this.isOpenAIModel(safeModel, pricingData),
        hasCacheCreatePrice: !!pricingData?.cache_creation_input_token_cost,
        cacheCreateTokens,
        cacheWritePriceUsed: pricing.cacheWrite,
        isLongContextModel: typeof safeModel === 'string' && safeModel.includes('[1m]'),
        isLongContextRequest: false,
        usedFallbackPricing:
          options.usedFallbackPricing === true || pricingSource === 'unknown-fallback',
        pricingSource
      }
    }
  }

  /**
   * 计算单次请求的费用
   * @param {Object} usage - 使用量数据
   * @param {number} usage.input_tokens - 输入token数量
   * @param {number} usage.output_tokens - 输出token数量
   * @param {number} usage.cache_creation_input_tokens - 缓存创建token数量
   * @param {number} usage.cache_read_input_tokens - 缓存读取token数量
   * @param {string} model - 模型名称
   * @returns {Object} 费用详情
   */
  static calculateCost(usage, model = 'unknown', serviceTier = null) {
    // 如果 usage 包含详细的 cache_creation 对象或是 1M 模型，优先使用 pricingService
    if (this.isDetailedPricingRequest(usage, model)) {
      const result = pricingService.calculateCost(usage, model)
      if (this.isValidPricingServiceResult(result)) {
        return this.buildDetailedPricingResult(usage, model, result)
      }

      this.logDetailedPricingFallback(model, usage, result)

      return this.buildLegacyCostResult(usage, model, serviceTier, {
        usedFallbackPricing: true
      })
    }

    return this.buildLegacyCostResult(usage, model, serviceTier)
  }

  /**
   * 计算聚合使用量的费用
   * @param {Object} aggregatedUsage - 聚合使用量数据
   * @param {string} model - 模型名称
   * @returns {Object} 费用详情
   */
  static calculateAggregatedCost(aggregatedUsage, model = 'unknown') {
    const usage = {
      input_tokens: aggregatedUsage.inputTokens || aggregatedUsage.totalInputTokens || 0,
      output_tokens: aggregatedUsage.outputTokens || aggregatedUsage.totalOutputTokens || 0,
      cache_creation_input_tokens:
        aggregatedUsage.cacheCreateTokens || aggregatedUsage.totalCacheCreateTokens || 0,
      cache_read_input_tokens:
        aggregatedUsage.cacheReadTokens || aggregatedUsage.totalCacheReadTokens || 0
    }

    // 如果有 ephemeral 拆分数据，构建 cache_creation 子对象
    const eph5m = aggregatedUsage.ephemeral5mTokens || aggregatedUsage.totalEphemeral5mTokens || 0
    const eph1h = aggregatedUsage.ephemeral1hTokens || aggregatedUsage.totalEphemeral1hTokens || 0
    if (eph5m > 0 || eph1h > 0) {
      usage.cache_creation = {
        ephemeral_5m_input_tokens: eph5m,
        ephemeral_1h_input_tokens: eph1h
      }
    }

    return this.calculateCost(usage, model)
  }

  /**
   * 获取模型静态/家族兜底定价信息（USD per 1M tokens）
   * @param {string} model - 模型名称
   * @returns {Object} 定价信息
   */
  static getModelPricing(model = 'unknown') {
    return this.resolveStaticPricing(model).pricing
  }

  /**
   * 获取所有预置模型和定价
   * @returns {Object} 所有模型定价
   */
  static getAllModelPricing() {
    return { ...MODEL_PRICING }
  }

  /**
   * 验证模型是否在静态/家族兜底表中受支持
   * @param {string} model - 模型名称
   * @returns {boolean} 是否支持
   */
  static isModelSupported(model) {
    if (!model || typeof model !== 'string' || model === 'unknown') {
      return false
    }
    return this.resolveStaticPricing(model).source === 'static'
  }

  /**
   * 格式化费用显示
   * @param {number} cost - 费用金额
   * @param {number} decimals - 小数位数
   * @returns {string} 格式化的费用字符串
   */
  static formatCost(cost, decimals = 6) {
    if (cost >= 1) {
      return `$${cost.toFixed(2)}`
    } else if (cost >= 0.001) {
      return `$${cost.toFixed(4)}`
    }
    return `$${cost.toFixed(decimals)}`
  }

  /**
   * 计算费用节省（使用缓存的节省）
   * @param {Object} usage - 使用量数据
   * @param {string} model - 模型名称
   * @returns {Object} 节省信息
   */
  static calculateCacheSavings(usage, model = 'unknown') {
    const pricing = this.getModelPricing(model)
    const cacheReadTokens = usage.cache_read_input_tokens || 0

    // 如果这些token不使用缓存，需要按正常input价格计费
    const normalCost = (cacheReadTokens / 1000000) * pricing.input
    const cacheCost = (cacheReadTokens / 1000000) * pricing.cacheRead
    const savings = normalCost - cacheCost
    const savingsPercentage = normalCost > 0 ? (savings / normalCost) * 100 : 0

    return {
      normalCost,
      cacheCost,
      savings,
      savingsPercentage,
      formatted: {
        normalCost: this.formatCost(normalCost),
        cacheCost: this.formatCost(cacheCost),
        savings: this.formatCost(savings),
        savingsPercentage: `${savingsPercentage.toFixed(1)}%`
      }
    }
  }
}

module.exports = CostCalculator
