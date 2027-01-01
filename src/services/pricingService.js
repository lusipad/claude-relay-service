const fs = require('fs')
const path = require('path')
const https = require('https')
const crypto = require('crypto')
const pricingSource = require('../../config/pricingSource')
const logger = require('../utils/logger')
const {
  getEffectiveModel,
  isClaudeFamilyModel,
  parseClaudeModelVersion
} = require('../utils/modelHelper')

const MAX_RESOLVED_PRICING_CACHE_SIZE = 4096
const THINKING_LEVEL_SUFFIX_RE = /-(minimal|low|medium|high|xhigh)$/i
const DATED_SNAPSHOT_SUFFIX_RE = /-(?:latest|\d{8}|\d{4}-\d{2}-\d{2}|v\d+:\d+)$/i
const hasOwn = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)

// 仅保留 pricingService 与 costCalculator 实际读取的模型价格/上下文元数据字段
const COMPACT_PRICING_FIELDS = [
  'input_cost_per_token',
  'output_cost_per_token',
  'input_cost_per_token_above_200k_tokens',
  'output_cost_per_token_above_200k_tokens',
  'input_cost_per_token_above_128k_tokens',
  'output_cost_per_token_above_128k_tokens',
  'cache_creation_input_token_cost',
  'cache_read_input_token_cost',
  'cache_creation_input_token_cost_above_200k_tokens',
  'cache_read_input_token_cost_above_200k_tokens',
  'cache_creation_input_token_cost_above_1hr',
  'cache_creation_input_token_cost_above_1hr_above_200k_tokens',
  'input_cost_per_token_priority',
  'output_cost_per_token_priority',
  'cache_read_input_token_cost_priority',
  'input_cost_per_audio_token',
  'output_cost_per_audio_token',
  'input_cost_per_image_token',
  'output_cost_per_image_token',
  'input_cost_per_second',
  'output_cost_per_second',
  'input_cost_per_character',
  'output_cost_per_image',
  'ephemeral_1h_cost_per_token',
  'supports_service_tier',
  'max_tokens',
  'max_input_tokens',
  'max_output_tokens',
  'litellm_provider',
  'mode'
]
const NON_TEXT_RELAY_MODEL_RE = /(?:^|[-_/])(?:embedding|moderation|babbage|davinci)(?:$|[-_/.])/i
const ALLOWED_PRICING_MODES = new Set([
  'chat',
  'responses',
  'completion',
  'image_generation',
  'audio_transcription',
  'audio_speech',
  'realtime'
])

function flattenV8String(str) {
  return typeof str === 'string' ? ` ${str}`.slice(1) : str
}

// 当 LiteLLM model_pricing.json 尚未收录新一代模型时的内置家族级兜底单价（USD / token）
const SYNTHETIC_FAMILY_PRICING = {
  claudeOpus5: {
    input_cost_per_token: 0.000004,
    output_cost_per_token: 0.00002,
    cache_creation_input_token_cost: 0.000005,
    cache_creation_input_token_cost_above_1hr: 0.000008,
    cache_read_input_token_cost: 0.0000002,
    litellm_provider: 'anthropic',
    mode: 'chat',
    provider_specific_entry: { fast: 2 }
  },
  claudeFable5: {
    input_cost_per_token: 0.000008,
    output_cost_per_token: 0.00004,
    cache_creation_input_token_cost: 0.00001,
    cache_creation_input_token_cost_above_1hr: 0.000016,
    cache_read_input_token_cost: 0.0000002,
    litellm_provider: 'anthropic',
    mode: 'chat',
    provider_specific_entry: { fast: 2 }
  },
  claudeSonnet5: {
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
    cache_creation_input_token_cost: 0.0000025,
    cache_creation_input_token_cost_above_1hr: 0.000004,
    cache_read_input_token_cost: 0.0000001,
    litellm_provider: 'anthropic',
    mode: 'chat'
  },
  claudeHaiku5: {
    input_cost_per_token: 0.0000001,
    output_cost_per_token: 0.0000005,
    cache_creation_input_token_cost: 0.000000125,
    cache_creation_input_token_cost_above_1hr: 0.0000002,
    cache_read_input_token_cost: 0.00000001,
    litellm_provider: 'anthropic',
    mode: 'chat'
  },
  claudeOpus45: {
    input_cost_per_token: 0.000005,
    output_cost_per_token: 0.000025,
    cache_creation_input_token_cost: 0.00000625,
    cache_creation_input_token_cost_above_1hr: 0.00001,
    cache_read_input_token_cost: 0.0000005,
    litellm_provider: 'anthropic',
    mode: 'chat',
    provider_specific_entry: { fast: 6 }
  },
  claudeSonnet4: {
    input_cost_per_token: 0.000003,
    output_cost_per_token: 0.000015,
    cache_creation_input_token_cost: 0.00000375,
    cache_creation_input_token_cost_above_1hr: 0.000006,
    cache_read_input_token_cost: 0.0000003,
    litellm_provider: 'anthropic',
    mode: 'chat'
  },
  claudeHaiku45: {
    input_cost_per_token: 0.000001,
    output_cost_per_token: 0.000005,
    cache_creation_input_token_cost: 0.00000125,
    cache_creation_input_token_cost_above_1hr: 0.000002,
    cache_read_input_token_cost: 0.0000001,
    litellm_provider: 'anthropic',
    mode: 'chat'
  },
  claudeOpusLegacy: {
    input_cost_per_token: 0.000015,
    output_cost_per_token: 0.000075,
    cache_creation_input_token_cost: 0.00001875,
    cache_creation_input_token_cost_above_1hr: 0.00003,
    cache_read_input_token_cost: 0.0000015,
    litellm_provider: 'anthropic',
    mode: 'chat'
  },
  claudeHaiku35: {
    input_cost_per_token: 0.0000008,
    output_cost_per_token: 0.000004,
    cache_creation_input_token_cost: 0.000001,
    cache_creation_input_token_cost_above_1hr: 0.0000016,
    cache_read_input_token_cost: 0.00000008,
    litellm_provider: 'anthropic',
    mode: 'chat'
  },
  claudeHaiku3: {
    input_cost_per_token: 0.00000025,
    output_cost_per_token: 0.00000125,
    cache_creation_input_token_cost: 0.0000003,
    cache_creation_input_token_cost_above_1hr: 0.0000005,
    cache_read_input_token_cost: 0.00000003,
    litellm_provider: 'anthropic',
    mode: 'chat'
  },
  gpt6Astra: {
    input_cost_per_token: 0.000008,
    output_cost_per_token: 0.00004,
    cache_creation_input_token_cost: 0.00001,
    cache_read_input_token_cost: 0.0000004,
    input_cost_per_token_priority: 0.000016,
    output_cost_per_token_priority: 0.00008,
    cache_read_input_token_cost_priority: 0.0000008,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt6AstraBase: {
    input_cost_per_token: 0.00001,
    output_cost_per_token: 0.00005,
    cache_creation_input_token_cost: 0.0000125,
    cache_read_input_token_cost: 0.000001,
    input_cost_per_token_priority: 0.00002,
    output_cost_per_token_priority: 0.0001,
    cache_read_input_token_cost_priority: 0.000002,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt6Sol: {
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
    cache_creation_input_token_cost: 0.0000025,
    cache_read_input_token_cost: 0.0000001,
    input_cost_per_token_priority: 0.000004,
    output_cost_per_token_priority: 0.00002,
    cache_read_input_token_cost_priority: 0.0000002,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt6Terra: {
    input_cost_per_token: 0.000001,
    output_cost_per_token: 0.000005,
    cache_creation_input_token_cost: 0.00000125,
    cache_read_input_token_cost: 0.00000005,
    input_cost_per_token_priority: 0.000002,
    output_cost_per_token_priority: 0.00001,
    cache_read_input_token_cost_priority: 0.0000001,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt6Luna: {
    input_cost_per_token: 0.0000001,
    output_cost_per_token: 0.0000005,
    cache_creation_input_token_cost: 0.000000125,
    cache_read_input_token_cost: 0.00000001,
    input_cost_per_token_priority: 0.0000002,
    output_cost_per_token_priority: 0.000001,
    cache_read_input_token_cost_priority: 0.00000002,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt6Cyber: {
    input_cost_per_token: 0.00002,
    output_cost_per_token: 0.0001,
    cache_creation_input_token_cost: 0.000025,
    cache_read_input_token_cost: 0.000002,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt62Cyber: {
    input_cost_per_token: 0.00004,
    output_cost_per_token: 0.0002,
    cache_creation_input_token_cost: 0.00005,
    cache_read_input_token_cost: 0.000002,
    litellm_provider: 'openai',
    mode: 'responses'
  },
  gpt56Sol: {
    input_cost_per_token: 0.000005,
    output_cost_per_token: 0.00003,
    cache_creation_input_token_cost: 0.00000625,
    cache_read_input_token_cost: 0.0000005,
    input_cost_per_token_priority: 0.00001,
    output_cost_per_token_priority: 0.00006,
    cache_read_input_token_cost_priority: 0.000001,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt56Terra: {
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.000012,
    cache_creation_input_token_cost: 0.0000025,
    cache_read_input_token_cost: 0.0000002,
    input_cost_per_token_priority: 0.000004,
    output_cost_per_token_priority: 0.000024,
    cache_read_input_token_cost_priority: 0.0000004,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt56Luna: {
    input_cost_per_token: 0.0000002,
    output_cost_per_token: 0.0000012,
    cache_creation_input_token_cost: 0.00000025,
    cache_read_input_token_cost: 0.00000002,
    input_cost_per_token_priority: 0.0000004,
    output_cost_per_token_priority: 0.0000024,
    cache_read_input_token_cost_priority: 0.00000004,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt54Base: {
    input_cost_per_token: 0.0000025,
    output_cost_per_token: 0.000015,
    cache_read_input_token_cost: 0.00000025,
    input_cost_per_token_priority: 0.000005,
    output_cost_per_token_priority: 0.00003,
    cache_read_input_token_cost_priority: 0.0000005,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt54Pro: {
    input_cost_per_token: 0.00003,
    output_cost_per_token: 0.00018,
    cache_read_input_token_cost: 0.000003,
    litellm_provider: 'openai',
    mode: 'responses'
  },
  gpt54Mini: {
    input_cost_per_token: 0.00000075,
    output_cost_per_token: 0.0000045,
    cache_read_input_token_cost: 0.000000075,
    input_cost_per_token_priority: 0.0000015,
    output_cost_per_token_priority: 0.000009,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt54Nano: {
    input_cost_per_token: 0.0000002,
    output_cost_per_token: 0.00000125,
    cache_read_input_token_cost: 0.00000002,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt5Modern: {
    input_cost_per_token: 0.00000175,
    output_cost_per_token: 0.000014,
    cache_read_input_token_cost: 0.000000175,
    input_cost_per_token_priority: 0.0000035,
    output_cost_per_token_priority: 0.000028,
    cache_read_input_token_cost_priority: 0.00000035,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt5Base: {
    input_cost_per_token: 0.00000125,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 0.000000125,
    input_cost_per_token_priority: 0.0000025,
    output_cost_per_token_priority: 0.00002,
    cache_read_input_token_cost_priority: 0.00000025,
    supports_service_tier: true,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt5Pro: {
    input_cost_per_token: 0.000021,
    output_cost_per_token: 0.000168,
    cache_read_input_token_cost: 0.0000021,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt5Mini: {
    input_cost_per_token: 0.00000025,
    output_cost_per_token: 0.000002,
    cache_read_input_token_cost: 0.000000025,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gpt5Nano: {
    input_cost_per_token: 0.00000005,
    output_cost_per_token: 0.0000004,
    cache_read_input_token_cost: 0.000000005,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gptImage: {
    input_cost_per_token: 0.000005,
    output_cost_per_token: 0.00003,
    cache_read_input_token_cost: 0.00000125,
    litellm_provider: 'openai',
    mode: 'image_generation'
  },
  gptImageMini: {
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.000008,
    cache_read_input_token_cost: 0.0000002,
    litellm_provider: 'openai',
    mode: 'image_generation'
  },
  gptRealtime2: {
    input_cost_per_token: 0.000004,
    output_cost_per_token: 0.000024,
    cache_read_input_token_cost: 0.0000004,
    input_cost_per_audio_token: 0.000032,
    output_cost_per_audio_token: 0.000064,
    litellm_provider: 'openai',
    mode: 'realtime'
  },
  gptRealtime2Mini: {
    input_cost_per_token: 0.0000006,
    output_cost_per_token: 0.0000024,
    cache_read_input_token_cost: 0.00000006,
    input_cost_per_audio_token: 0.00001,
    output_cost_per_audio_token: 0.00002,
    litellm_provider: 'openai',
    mode: 'realtime'
  },
  gptRealtime: {
    input_cost_per_token: 0.000032,
    output_cost_per_token: 0.000064,
    cache_read_input_token_cost: 0.0000004,
    input_cost_per_audio_token: 0.000032,
    output_cost_per_audio_token: 0.000064,
    litellm_provider: 'openai',
    mode: 'realtime'
  },
  gptRealtimeMini: {
    input_cost_per_token: 0.00001,
    output_cost_per_token: 0.00002,
    cache_read_input_token_cost: 0.0000003,
    input_cost_per_audio_token: 0.00001,
    output_cost_per_audio_token: 0.00002,
    litellm_provider: 'openai',
    mode: 'realtime'
  },
  gptAudio: {
    input_cost_per_token: 0.0000025,
    output_cost_per_token: 0.00001,
    input_cost_per_audio_token: 0.00004,
    output_cost_per_audio_token: 0.00008,
    litellm_provider: 'openai',
    mode: 'chat'
  },
  gptTranscribe: {
    input_cost_per_token: 0.0000025,
    output_cost_per_token: 0.00001,
    input_cost_per_audio_token: 0.000006,
    litellm_provider: 'openai',
    mode: 'audio_transcription'
  },
  gptTts: {
    input_cost_per_token: 0.0000006,
    output_cost_per_token: 0.000012,
    output_cost_per_audio_token: 0.000012,
    litellm_provider: 'openai',
    mode: 'audio_speech'
  }
}

class PricingService {
  constructor() {
    this.dataDir = path.join(process.cwd(), 'data')
    this.pricingFile = path.join(this.dataDir, 'model_pricing.json')
    this.pricingUrl = pricingSource.pricingUrl
    this.hashUrl = pricingSource.hashUrl
    this.fallbackFile = path.join(
      process.cwd(),
      'resources',
      'model-pricing',
      'model_prices_and_context_window.json'
    )
    this.localHashFile = path.join(this.dataDir, 'model_pricing.sha256')
    this._pricingData = null
    this._resolvedPricingCache = new Map()
    this._normalizedPricingEntries = null
    this.lastUpdated = null
    this.updateInterval = 24 * 60 * 60 * 1000 // 24小时
    this.hashCheckInterval = 10 * 60 * 1000 // 10分钟哈希校验
    this.fileWatcher = null // 文件监听器
    this.reloadDebounceTimer = null // 防抖定时器
    this.hashCheckTimer = null // 哈希轮询定时器
    this.updateTimer = null // 定时更新任务句柄
    this.hashSyncInProgress = false // 哈希同步状态

    // Claude Prompt Caching 官方倍率（基于输入价格）— 仅作为 model_pricing.json 缺失字段时的兜底
    this.claudeCacheMultipliers = {
      write5m: 1.25,
      write1h: 2,
      read: 0.1
    }

    // Claude 扩展计费特性
    this.claudeFeatureFlags = {
      context1mBeta: 'context-1m-2025-08-07',
      fastModeBeta: 'fast-mode-2026-02-01',
      fastModeSpeed: 'fast'
    }
  }

  get pricingData() {
    return this._pricingData
  }

  set pricingData(value) {
    this._pricingData = value
    this.clearPricingLookupCache()
  }

  // 清空模型价格解析缓存（每次 pricingData 重新加载或被赋值时自动触发）
  clearPricingLookupCache() {
    if (this._resolvedPricingCache) {
      this._resolvedPricingCache.clear()
    }
    this._normalizedPricingEntries = null
  }

  _shouldRetainCatalogModel(modelKey, entry) {
    if (!modelKey || typeof modelKey !== 'string' || !entry || typeof entry !== 'object') {
      return false
    }
    const lowerKey = modelKey.toLowerCase()
    if (NON_TEXT_RELAY_MODEL_RE.test(lowerKey)) {
      return false
    }
    if (entry.mode && !ALLOWED_PRICING_MODES.has(entry.mode)) {
      return false
    }

    const provider =
      typeof entry.litellm_provider === 'string' ? entry.litellm_provider.toLowerCase() : ''

    const isClaudeEntry =
      provider === 'anthropic' ||
      ((!provider || provider === 'bedrock' || provider.startsWith('vertex_ai')) &&
        (lowerKey.includes('claude') || isClaudeFamilyModel(lowerKey)))

    if (isClaudeEntry) {
      return true
    }

    const isOpenAIProvider =
      !provider || provider === 'openai' || provider === 'text-completion-openai'

    if (
      isOpenAIProvider &&
      (lowerKey.includes('gpt') ||
        lowerKey.includes('codex') ||
        lowerKey.includes('chatgpt') ||
        lowerKey.includes('whisper') ||
        lowerKey.includes('tts') ||
        lowerKey.includes('dall-e') ||
        /(?:^|[/-])o[1-9](?:[-.]|$)/.test(lowerKey))
    ) {
      return true
    }

    return false
  }

  _compactPricingEntry(entry) {
    const compacted = {}
    for (let i = 0; i < COMPACT_PRICING_FIELDS.length; i++) {
      const field = COMPACT_PRICING_FIELDS[i]
      const val = entry[field]
      if (val !== undefined && val !== null) {
        compacted[field] = typeof val === 'string' ? flattenV8String(val) : val
      }
    }
    if (
      compacted.output_cost_per_token === undefined &&
      typeof entry.output_cost_per_image_token === 'number'
    ) {
      compacted.output_cost_per_token = entry.output_cost_per_image_token
    }
    if (
      entry.provider_specific_entry &&
      typeof entry.provider_specific_entry === 'object' &&
      entry.provider_specific_entry.fast !== undefined &&
      entry.provider_specific_entry.fast !== null
    ) {
      compacted.provider_specific_entry = { fast: entry.provider_specific_entry.fast }
    }
    return compacted
  }

  // 压缩从磁盘/远端加载的原始价格字典：剔除无关渠道与冗余数组字段，合并同价快照对象以大幅削减 V8 堆占用
  _compactPricingData(rawData) {
    if (!rawData || typeof rawData !== 'object') {
      return {}
    }

    const compactedData = {}
    const profilePool = new Map()
    const rawEntries = Object.entries(rawData)
    let retainedCount = 0

    for (let i = 0; i < rawEntries.length; i++) {
      const [modelKey, entry] = rawEntries[i]
      if (!this._shouldRetainCatalogModel(modelKey, entry)) {
        continue
      }
      const compactedEntry = this._compactPricingEntry(entry)
      const signature = JSON.stringify(compactedEntry)
      let sharedEntry = profilePool.get(signature)
      if (!sharedEntry) {
        sharedEntry = compactedEntry
        profilePool.set(signature, sharedEntry)
      }
      compactedData[flattenV8String(modelKey)] = sharedEntry
      retainedCount++
    }

    // 兼容自定义单测/私有模型价格文件（若全为自定义模型名则仅裁剪冗余字段，不丢弃条目）
    if (retainedCount === 0 && rawEntries.length > 0) {
      for (let i = 0; i < rawEntries.length; i++) {
        const [modelKey, entry] = rawEntries[i]
        if (entry && typeof entry === 'object') {
          compactedData[flattenV8String(modelKey)] = this._compactPricingEntry(entry)
        }
      }
    }

    return compactedData
  }

  // 初始化价格服务
  async initialize() {
    try {
      // 确保data目录存在
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true })
        logger.info('📁 Created data directory')
      }

      // 检查是否需要下载或更新价格数据
      await this.checkAndUpdatePricing()

      // 初次启动时执行一次哈希校验，确保与远端保持一致
      await this.syncWithRemoteHash()

      // 设置定时更新
      if (this.updateTimer) {
        clearInterval(this.updateTimer)
      }
      this.updateTimer = setInterval(() => {
        this.checkAndUpdatePricing()
      }, this.updateInterval)
      this.updateTimer.unref?.()

      // 设置哈希轮询
      this.setupHashCheck()

      // 设置文件监听器
      this.setupFileWatcher()

      logger.success('Pricing service initialized successfully')
    } catch (error) {
      logger.error('❌ Failed to initialize pricing service:', error)
    }
  }

  // 检查并更新价格数据
  async checkAndUpdatePricing() {
    try {
      const needsUpdate = this.needsUpdate()

      if (needsUpdate) {
        logger.info('🔄 Updating model pricing data...')
        await this.downloadPricingData()
      } else {
        // 如果不需要更新，加载现有数据
        await this.loadPricingData()
      }
    } catch (error) {
      logger.error('❌ Failed to check/update pricing:', error)
      // 如果更新失败，尝试使用fallback
      await this.useFallbackPricing()
    }
  }

  // 检查是否需要更新
  needsUpdate() {
    if (!fs.existsSync(this.pricingFile)) {
      logger.info('📋 Pricing file not found, will download')
      return true
    }

    const stats = fs.statSync(this.pricingFile)
    const fileAge = Date.now() - stats.mtime.getTime()

    if (fileAge > this.updateInterval) {
      logger.info(
        `📋 Pricing file is ${Math.round(fileAge / (60 * 60 * 1000))} hours old, will update`
      )
      return true
    }

    return false
  }

  // 下载价格数据
  async downloadPricingData() {
    try {
      await this._downloadFromRemote()
    } catch (downloadError) {
      logger.warn(`⚠️  Failed to download pricing data: ${downloadError.message}`)
      logger.info('📋 Using local fallback pricing data...')
      await this.useFallbackPricing()
    }
  }

  // 哈希轮询设置
  setupHashCheck() {
    if (this.hashCheckTimer) {
      clearInterval(this.hashCheckTimer)
    }

    this.hashCheckTimer = setInterval(() => {
      this.syncWithRemoteHash()
    }, this.hashCheckInterval)
    this.hashCheckTimer.unref?.()

    logger.info('🕒 已启用价格文件哈希轮询（每10分钟校验一次）')
  }

  // 与远端哈希对比
  async syncWithRemoteHash() {
    if (this.hashSyncInProgress) {
      return
    }

    this.hashSyncInProgress = true
    try {
      const remoteHash = await this.fetchRemoteHash()

      if (!remoteHash) {
        return
      }

      const localHash = this.computeLocalHash()

      if (!localHash) {
        logger.info('📄 本地价格文件缺失，尝试下载最新版本')
        await this.downloadPricingData()
        return
      }

      if (remoteHash !== localHash) {
        logger.info('🔁 检测到远端价格文件更新，开始下载最新数据')
        await this.downloadPricingData()
      }
    } catch (error) {
      logger.warn(`⚠️  哈希校验失败：${error.message}`)
    } finally {
      this.hashSyncInProgress = false
    }
  }

  // 获取远端哈希值
  fetchRemoteHash() {
    return new Promise((resolve, reject) => {
      const request = https.get(this.hashUrl, (response) => {
        if (response.statusCode !== 200) {
          reject(new Error(`哈希文件获取失败：HTTP ${response.statusCode}`))
          return
        }

        let data = ''
        response.on('data', (chunk) => {
          data += chunk
        })

        response.on('end', () => {
          const hash = data.trim().split(/\s+/)[0]

          if (!hash) {
            reject(new Error('哈希文件内容为空'))
            return
          }

          resolve(hash)
        })
      })

      request.on('error', (error) => {
        reject(new Error(`网络错误：${error.message}`))
      })

      request.setTimeout(30000, () => {
        request.destroy()
        reject(new Error('获取哈希超时（30秒）'))
      })
    })
  }

  // 计算本地文件哈希
  computeLocalHash() {
    if (!fs.existsSync(this.pricingFile)) {
      return null
    }

    if (fs.existsSync(this.localHashFile)) {
      const cached = fs.readFileSync(this.localHashFile, 'utf8').trim()
      if (cached) {
        return cached
      }
    }

    const fileBuffer = fs.readFileSync(this.pricingFile)
    return this.persistLocalHash(fileBuffer)
  }

  // 写入本地哈希文件
  persistLocalHash(content) {
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const hash = crypto.createHash('sha256').update(buffer).digest('hex')
    fs.writeFileSync(this.localHashFile, `${hash}\n`)
    return hash
  }

  // 实际的下载逻辑
  _downloadFromRemote() {
    return new Promise((resolve, reject) => {
      const request = https.get(this.pricingUrl, (response) => {
        if (response.statusCode !== 200) {
          reject(new Error(`HTTP ${response.statusCode}: ${response.statusMessage}`))
          return
        }

        const chunks = []
        response.on('data', (chunk) => {
          const bufferChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          chunks.push(bufferChunk)
        })

        response.on('end', () => {
          try {
            const buffer = Buffer.concat(chunks)
            const rawContent = buffer.toString('utf8')
            const jsonData = JSON.parse(rawContent)

            // 保存到文件并更新哈希
            if (!fs.existsSync(this.dataDir)) {
              fs.mkdirSync(this.dataDir, { recursive: true })
            }
            fs.writeFileSync(this.pricingFile, rawContent)
            this.persistLocalHash(buffer)

            // 更新内存中的数据（裁剪无关渠道与冗余元数据，降低 V8 堆内存）
            this.pricingData = this._compactPricingData(jsonData)
            this.lastUpdated = new Date()

            logger.success(
              `Downloaded pricing data (${Object.keys(this.pricingData).length}/${Object.keys(jsonData).length} models retained in heap)`
            )

            // 设置或重新设置文件监听器
            this.setupFileWatcher()

            resolve()
          } catch (error) {
            reject(new Error(`Failed to parse pricing data: ${error.message}`))
          }
        })
      })

      request.on('error', (error) => {
        reject(new Error(`Network error: ${error.message}`))
      })

      request.setTimeout(30000, () => {
        request.destroy()
        reject(new Error('Download timeout after 30 seconds'))
      })
    })
  }

  // 加载本地价格数据
  async loadPricingData() {
    try {
      if (fs.existsSync(this.pricingFile)) {
        const data = fs.readFileSync(this.pricingFile, 'utf8')
        const rawJson = JSON.parse(data)
        this.pricingData = this._compactPricingData(rawJson)

        const stats = fs.statSync(this.pricingFile)
        this.lastUpdated = stats.mtime

        logger.info(
          `💰 Loaded pricing data for ${Object.keys(this.pricingData).length} models from cache`
        )
      } else {
        logger.warn('💰 No pricing data file found, will use fallback')
        await this.useFallbackPricing()
      }
    } catch (error) {
      logger.error('❌ Failed to load pricing data:', error)
      await this.useFallbackPricing()
    }
  }

  // 使用fallback价格数据
  async useFallbackPricing() {
    try {
      if (fs.existsSync(this.fallbackFile)) {
        logger.info('📋 Copying fallback pricing data to data directory...')

        // 读取fallback文件
        const fallbackData = fs.readFileSync(this.fallbackFile, 'utf8')
        const jsonData = JSON.parse(fallbackData)

        const formattedJson = JSON.stringify(jsonData, null, 2)

        // 保存到data目录
        if (!fs.existsSync(this.dataDir)) {
          fs.mkdirSync(this.dataDir, { recursive: true })
        }
        fs.writeFileSync(this.pricingFile, formattedJson)
        this.persistLocalHash(formattedJson)

        // 更新内存中的数据（裁剪无关渠道与冗余元数据）
        this.pricingData = this._compactPricingData(jsonData)
        this.lastUpdated = new Date()

        // 设置或重新设置文件监听器
        this.setupFileWatcher()

        logger.warn(
          `⚠️  Using fallback pricing data (${Object.keys(this.pricingData).length}/${Object.keys(jsonData).length} models retained in heap)`
        )
        logger.info(
          '💡 Note: This fallback data may be outdated. The system will try to update from the remote source on next check.'
        )
      } else {
        logger.error('❌ Fallback pricing file not found at:', this.fallbackFile)
        logger.error(
          '❌ Please ensure the resources/model-pricing directory exists with the pricing file'
        )
        this.pricingData = {}
      }
    } catch (error) {
      logger.error('❌ Failed to use fallback pricing data:', error)
      this.pricingData = {}
    }
  }

  // 惰性构建预归一化索引，仅在需要模糊扫描时为当前 pricingData 计算一次
  _getNormalizedPricingEntries() {
    if (this._normalizedPricingEntries) {
      return this._normalizedPricingEntries
    }
    const entries = []
    for (const [key, value] of Object.entries(this._pricingData || {})) {
      entries.push({
        key,
        lowerKey: key.toLowerCase(),
        keyWithoutAnthropic: key.replace('anthropic.', ''),
        normalizedKey: key.toLowerCase().replace(/[_-]/g, ''),
        value
      })
    }
    this._normalizedPricingEntries = entries
    return entries
  }

  _cacheResolvedPricing(cacheKey, value) {
    if (this._resolvedPricingCache.size >= MAX_RESOLVED_PRICING_CACHE_SIZE) {
      const oldestKey = this._resolvedPricingCache.keys().next().value
      if (oldestKey !== undefined) {
        this._resolvedPricingCache.delete(oldestKey)
      }
    }
    this._resolvedPricingCache.set(cacheKey, value)
    return value
  }

  // 生成用于 O(1) 哈希查找的规范化候选模型名（去 [1m]、vendor 前缀、区域前缀、日期快照等）
  _buildExactLookupCandidates(modelName) {
    const candidates = []
    const push = (candidate) => {
      if (candidate && !candidates.includes(candidate)) {
        candidates.push(candidate)
      }
    }

    let current = this.stripLongContextSuffix(getEffectiveModel(modelName)).trim()
    push(current)
    push(current.toLowerCase())

    // 去掉 Vertex @YYYYMMDD 后缀
    if (current.includes('@')) {
      current = current.split('@')[0]
      push(current)
    }

    // 去掉 models/、openai/ 或 anthropic/ 等上游前缀
    current = current.replace(/^(?:models|openai|anthropic)\//i, '')
    push(current)

    // 兼容区域前缀与 anthropic. 前缀
    if (current.includes('.anthropic.') || current.includes('.claude') || current.includes(':')) {
      const withoutRegion = current.replace(/^(?:us|eu|apac|global)\./i, '')
      push(withoutRegion)
      const withoutAnthropic = withoutRegion.replace(/^anthropic\./i, '')
      push(withoutAnthropic)
      const withoutBedrockVersion = withoutAnthropic.replace(/-v\d+:\d+$/i, '')
      push(withoutBedrockVersion)
      current = withoutBedrockVersion
    }

    if (THINKING_LEVEL_SUFFIX_RE.test(current)) {
      const withoutLevel = current.replace(THINKING_LEVEL_SUFFIX_RE, '')
      push(withoutLevel)
      current = withoutLevel
    }

    if (current.toLowerCase().endsWith('-thinking')) {
      const withoutThinking = current.slice(0, -'-thinking'.length)
      push(withoutThinking)
    }

    // 去掉末尾日期快照或 -latest 后缀（如 claude-opus-4-6-20260501 -> claude-opus-4-6）
    const withoutSnapshot = current.replace(DATED_SNAPSHOT_SUFFIX_RE, '')
    if (withoutSnapshot && withoutSnapshot !== current) {
      push(withoutSnapshot)
    }

    return { candidates, canonical: (withoutSnapshot || current).toLowerCase() }
  }

  _pickReferenceOrSynthetic(referenceKeys, syntheticTemplate) {
    for (const refKey of referenceKeys) {
      if (hasOwn(this._pricingData, refKey)) {
        return this._pricingData[refKey]
      }
    }
    return { ...syntheticTemplate }
  }

  // 新一代模型（Claude 5.x / Fable、GPT-5.4~5.6、Gemini 3.5/3.8/4.x、Grok 4.x）在
  // LiteLLM 收录前的家族级兜底解析，避免旗舰模型返回 null / $0 或误命中短前缀键。
  _resolveModernFamilyPricing(canonical) {
    if (!canonical) {
      return null
    }

    // 1. Claude 家族（opus / sonnet / haiku / fable / mythos）
    if (isClaudeFamilyModel(canonical)) {
      const parsed = parseClaudeModelVersion(canonical)
      const family = parsed?.family
      const major = parsed?.major ?? null
      const minor = parsed?.minor ?? 0

      if (family === 'fable' || family === 'mythos') {
        return this._pickReferenceOrSynthetic(
          ['claude-fable-5-2', 'claude-mythos-5-2'],
          SYNTHETIC_FAMILY_PRICING.claudeFable5
        )
      }
      if (family === 'opus') {
        if (major === null || major >= 5) {
          return this._pickReferenceOrSynthetic(
            ['claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5'],
            SYNTHETIC_FAMILY_PRICING.claudeOpus5
          )
        }
        const isOpus45Plus = major === 4 && minor >= 5
        return isOpus45Plus
          ? this._pickReferenceOrSynthetic(
              ['claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5'],
              SYNTHETIC_FAMILY_PRICING.claudeOpus45
            )
          : this._pickReferenceOrSynthetic(
              ['claude-opus-4-1', 'claude-opus-4-1-20250805', 'claude-3-opus-20240229'],
              SYNTHETIC_FAMILY_PRICING.claudeOpusLegacy
            )
      }
      if (family === 'sonnet') {
        if (major === null || major >= 5) {
          return this._pickReferenceOrSynthetic(
            ['claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5'],
            SYNTHETIC_FAMILY_PRICING.claudeSonnet5
          )
        }
        return this._pickReferenceOrSynthetic(
          ['claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'],
          SYNTHETIC_FAMILY_PRICING.claudeSonnet4
        )
      }
      if (family === 'haiku') {
        if (major === null || major >= 5) {
          return this._pickReferenceOrSynthetic(
            ['claude-haiku-5-5'],
            SYNTHETIC_FAMILY_PRICING.claudeHaiku5
          )
        }
        if (major < 4) {
          return minor >= 5
            ? this._pickReferenceOrSynthetic(
                ['claude-3-5-haiku-20241022'],
                SYNTHETIC_FAMILY_PRICING.claudeHaiku35
              )
            : this._pickReferenceOrSynthetic(
                ['claude-3-haiku-20240307'],
                SYNTHETIC_FAMILY_PRICING.claudeHaiku3
              )
        }
        return this._pickReferenceOrSynthetic(
          ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
          SYNTHETIC_FAMILY_PRICING.claudeHaiku45
        )
      }
    }

    // 2. OpenAI 生图 / 实时语音 / 音频转写与合成系列（优先于通用 GPT 分支匹配）
    if (/^(?:gpt-image|chatgpt-image|dall-e)(?:[.-]|$)/.test(canonical)) {
      if (/(?:^|-)mini(?:-|$)/.test(canonical)) {
        return this._pickReferenceOrSynthetic(
          ['gpt-image-1-mini'],
          SYNTHETIC_FAMILY_PRICING.gptImageMini
        )
      }
      return this._pickReferenceOrSynthetic(
        ['gpt-image-2.6-flare', 'gpt-image-2', 'gpt-image-1.5', 'gpt-image-1'],
        SYNTHETIC_FAMILY_PRICING.gptImage
      )
    }
    if (/(?:^|-)realtime(?:-|$)/.test(canonical)) {
      const isRealtime2 = /realtime-2(?:\.\d+)?(?:-|$)/.test(canonical)
      if (/(?:^|-)mini(?:-|$)/.test(canonical)) {
        return isRealtime2
          ? this._pickReferenceOrSynthetic(
              ['gpt-realtime-2.1-mini'],
              SYNTHETIC_FAMILY_PRICING.gptRealtime2Mini
            )
          : this._pickReferenceOrSynthetic(
              ['gpt-realtime-mini', 'gpt-4o-mini-realtime-preview'],
              SYNTHETIC_FAMILY_PRICING.gptRealtimeMini
            )
      }
      return isRealtime2
        ? this._pickReferenceOrSynthetic(
            ['gpt-realtime-2.1', 'gpt-realtime-2'],
            SYNTHETIC_FAMILY_PRICING.gptRealtime2
          )
        : this._pickReferenceOrSynthetic(
            ['gpt-realtime', 'gpt-4o-realtime-preview'],
            SYNTHETIC_FAMILY_PRICING.gptRealtime
          )
    }
    if (/(?:^|-)transcribe(?:-|$)/.test(canonical) || /^whisper(?:-|$)/.test(canonical)) {
      return this._pickReferenceOrSynthetic(
        ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1'],
        SYNTHETIC_FAMILY_PRICING.gptTranscribe
      )
    }
    if (/(?:^|-)tts(?:-|$)/.test(canonical)) {
      return this._pickReferenceOrSynthetic(
        ['gpt-4o-mini-tts', 'tts-1-hd', 'tts-1'],
        SYNTHETIC_FAMILY_PRICING.gptTts
      )
    }
    if (/(?:^|-)audio(?:-|$)/.test(canonical)) {
      return this._pickReferenceOrSynthetic(
        ['gpt-audio-1.5', 'gpt-audio', 'gpt-4o-audio-preview'],
        SYNTHETIC_FAMILY_PRICING.gptAudio
      )
    }

    // 3. OpenAI GPT-6.x 系列（Astra / Sol / Terra / Luna / Cyber / Rosalind）
    if (/^gpt-6(?:[.-]|$)/.test(canonical)) {
      if (/(?:^|-)cyber(?:-|$)/.test(canonical)) {
        return /^gpt-6\.(?:[2-9]|\d{2,})(?:-|$)/.test(canonical)
          ? this._pickReferenceOrSynthetic(['gpt-6.2-cyber'], SYNTHETIC_FAMILY_PRICING.gpt62Cyber)
          : this._pickReferenceOrSynthetic(['gpt-6-cyber'], SYNTHETIC_FAMILY_PRICING.gpt6Cyber)
      }
      if (/(?:^|-)rosalind(?:-|$)/.test(canonical)) {
        return this._pickReferenceOrSynthetic(
          ['gpt-6-rosalind', 'gpt-6-astra'],
          SYNTHETIC_FAMILY_PRICING.gpt6AstraBase
        )
      }
      if (/(?:^|-)astra(?:-|$)/.test(canonical)) {
        return /^gpt-6\.(?:[2-9]|\d{2,})(?:-|$)/.test(canonical)
          ? this._pickReferenceOrSynthetic(
              ['gpt-6.3-astra', 'gpt-6.2-astra'],
              SYNTHETIC_FAMILY_PRICING.gpt6Astra
            )
          : this._pickReferenceOrSynthetic(['gpt-6-astra'], SYNTHETIC_FAMILY_PRICING.gpt6AstraBase)
      }
      if (/(?:^|-)luna(?:-|$)/.test(canonical)) {
        return this._pickReferenceOrSynthetic(['gpt-6-luna'], SYNTHETIC_FAMILY_PRICING.gpt6Luna)
      }
      if (/(?:^|-)terra(?:-|$)/.test(canonical)) {
        return this._pickReferenceOrSynthetic(['gpt-6.1-terra'], SYNTHETIC_FAMILY_PRICING.gpt6Terra)
      }
      return this._pickReferenceOrSynthetic(
        ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol'],
        SYNTHETIC_FAMILY_PRICING.gpt6Sol
      )
    }

    // 4. OpenAI GPT-5.x & Codex Mini 系列
    if (/^gpt-5(?:[.-]|$)/.test(canonical) || /^codex-mini(?:[.-]|$)/.test(canonical)) {
      if (/^gpt-5\.6(?:-|$)/.test(canonical)) {
        if (/(?:^|-)luna(?:-|$)/.test(canonical)) {
          return this._pickReferenceOrSynthetic(
            ['gpt-5.6-luna'],
            SYNTHETIC_FAMILY_PRICING.gpt56Luna
          )
        }
        if (/(?:^|-)terra(?:-|$)/.test(canonical)) {
          return this._pickReferenceOrSynthetic(
            ['gpt-5.6-terra'],
            SYNTHETIC_FAMILY_PRICING.gpt56Terra
          )
        }
        if (/(?:^|-)cyber(?:-|$)/.test(canonical)) {
          return this._pickReferenceOrSynthetic(
            ['gpt-5.6-cyber', 'gpt-6-cyber'],
            SYNTHETIC_FAMILY_PRICING.gpt6Cyber
          )
        }
        return this._pickReferenceOrSynthetic(
          ['gpt-5.6-sol', 'gpt-5.6'],
          SYNTHETIC_FAMILY_PRICING.gpt56Sol
        )
      }
      if (/^gpt-5\.5(?:-|$)/.test(canonical)) {
        if (/(?:^|-)pro(?:-|$)/.test(canonical)) {
          return this._pickReferenceOrSynthetic(
            ['gpt-5.5-pro', 'gpt-5.4-pro'],
            SYNTHETIC_FAMILY_PRICING.gpt54Pro
          )
        }
        return this._pickReferenceOrSynthetic(
          ['gpt-5.5', 'gpt-5.6'],
          SYNTHETIC_FAMILY_PRICING.gpt56Sol
        )
      }
      if (/^gpt-5\.4(?:-|$)/.test(canonical)) {
        if (/(?:^|-)pro(?:-|$)/.test(canonical)) {
          return this._pickReferenceOrSynthetic(['gpt-5.4-pro'], SYNTHETIC_FAMILY_PRICING.gpt54Pro)
        }
        if (/(?:^|-)mini(?:-|$)/.test(canonical)) {
          return this._pickReferenceOrSynthetic(
            ['gpt-5.4-mini'],
            SYNTHETIC_FAMILY_PRICING.gpt54Mini
          )
        }
        if (/(?:^|-)nano(?:-|$)/.test(canonical)) {
          return this._pickReferenceOrSynthetic(
            ['gpt-5.4-nano'],
            SYNTHETIC_FAMILY_PRICING.gpt54Nano
          )
        }
        return this._pickReferenceOrSynthetic(['gpt-5.4'], SYNTHETIC_FAMILY_PRICING.gpt54Base)
      }
      if (/(?:^|-)nano(?:-|$)/.test(canonical)) {
        return this._pickReferenceOrSynthetic(
          ['gpt-5-nano', 'gpt-5-nano-2025-08-07'],
          SYNTHETIC_FAMILY_PRICING.gpt5Nano
        )
      }
      if (/(?:^|-)mini(?:-|$)/.test(canonical)) {
        return this._pickReferenceOrSynthetic(
          ['gpt-5-mini', 'gpt-5.1-codex-mini', 'gpt-5-mini-2025-08-07'],
          SYNTHETIC_FAMILY_PRICING.gpt5Mini
        )
      }
      if (/(?:^|-)pro(?:-|$)/.test(canonical)) {
        return this._pickReferenceOrSynthetic(
          ['gpt-5.2-pro', 'gpt-5-pro'],
          SYNTHETIC_FAMILY_PRICING.gpt5Pro
        )
      }
      if (/^gpt-5\.(?:[2-9]|\d{2,})(?:-|$)/.test(canonical)) {
        return this._pickReferenceOrSynthetic(
          ['gpt-5.2', 'gpt-5.3-codex', 'gpt-5'],
          SYNTHETIC_FAMILY_PRICING.gpt5Modern
        )
      }
      return this._pickReferenceOrSynthetic(
        ['gpt-5', 'gpt-5.1', 'gpt-5-2025-08-07'],
        SYNTHETIC_FAMILY_PRICING.gpt5Base
      )
    }

    return null
  }

  // 获取模型价格信息（热路径：精确匹配 + Map 记忆化，仅在 pricingData 重载时失效）
  getModelPricing(modelName) {
    if (!this._pricingData || !modelName || typeof modelName !== 'string') {
      return null
    }

    // 1. O(1) 精确匹配（同时也保证对 pricingData 的原地新增键即时可见）
    if (hasOwn(this._pricingData, modelName)) {
      logger.debug(`💰 Found exact pricing match for ${modelName}`)
      return this._pricingData[modelName]
    }

    // 2. O(1) 记忆化缓存命中（同时缓存解析结果与 null 未命中结果）
    if (this._resolvedPricingCache.has(modelName)) {
      return this._resolvedPricingCache.get(modelName)
    }

    // 3. 规范化候选精确匹配（[1m]、Bedrock 区域前缀、Antigravity 别名、日期后缀等）
    const { candidates, canonical } = this._buildExactLookupCandidates(modelName)
    for (const candidate of candidates) {
      if (hasOwn(this._pricingData, candidate)) {
        logger.debug(`💰 Found pricing for ${modelName} via normalized candidate: ${candidate}`)
        return this._cacheResolvedPricing(modelName, this._pricingData[candidate])
      }
    }

    // 4. 若 pricingData 中存在同一模型版本的带日期快照键（如 xxx-20261015），优先使用真实数据
    const entries = this._getNormalizedPricingEntries()
    if (canonical) {
      const datedPrefix = `${canonical}-20`
      const datedEntry = entries.find((entry) => entry.lowerKey.startsWith(datedPrefix))
      if (datedEntry) {
        logger.debug(`💰 Found pricing for ${modelName} via dated snapshot key: ${datedEntry.key}`)
        return this._cacheResolvedPricing(modelName, datedEntry.value)
      }
    }

    // 5. 新一代模型家族级兜底（Claude 5.x/Fable、GPT-5.4~5.6、Gemini 3.5/3.8/4.x、Grok 4.x）
    const familyFallback = this._resolveModernFamilyPricing(canonical)
    if (familyFallback) {
      logger.debug(`💰 Using family fallback pricing for ${modelName} (canonical=${canonical})`)
      return this._cacheResolvedPricing(modelName, familyFallback)
    }

    // 6. 预索引模糊匹配（兼容旧版版本号变化）
    const normalizedModel = (canonical || modelName).toLowerCase().replace(/[_-]/g, '')
    for (const entry of entries) {
      if (
        entry.normalizedKey.includes(normalizedModel) ||
        normalizedModel.includes(entry.normalizedKey)
      ) {
        logger.debug(`💰 Found pricing for ${modelName} using fuzzy match: ${entry.key}`)
        return this._cacheResolvedPricing(modelName, entry.value)
      }
    }

    // 7. Bedrock 核心模型兜底匹配
    if (modelName.includes('anthropic.claude')) {
      const coreModel = modelName.replace(/^(?:us|eu|apac|global)\./i, '').replace('anthropic.', '')
      for (const entry of entries) {
        if (entry.key.includes(coreModel) || entry.keyWithoutAnthropic.includes(coreModel)) {
          logger.debug(
            `💰 Found pricing for ${modelName} using Bedrock core model match: ${entry.key}`
          )
          return this._cacheResolvedPricing(modelName, entry.value)
        }
      }
    }

    logger.debug(`💰 No pricing found for model: ${modelName}`)
    return this._cacheResolvedPricing(modelName, null)
  }

  // 确保价格对象包含缓存价格
  ensureCachePricing(pricing) {
    if (!pricing) {
      return pricing
    }

    // 如果缺少缓存价格，根据输入价格计算（缓存创建价格通常是输入价格的1.25倍，缓存读取是0.1倍）
    if (!pricing.cache_creation_input_token_cost && pricing.input_cost_per_token) {
      pricing.cache_creation_input_token_cost = pricing.input_cost_per_token * 1.25
    }
    if (!pricing.cache_read_input_token_cost && pricing.input_cost_per_token) {
      pricing.cache_read_input_token_cost = pricing.input_cost_per_token * 0.1
    }
    return pricing
  }

  // 从 usage 对象中提取 beta 特性列表（小写）
  extractBetaFeatures(usage) {
    const features = new Set()
    if (!usage || typeof usage !== 'object') {
      return features
    }

    const requestHeaders = usage.request_headers || usage.requestHeaders || null
    const headerBeta =
      requestHeaders && typeof requestHeaders === 'object'
        ? requestHeaders['anthropic-beta'] ||
          requestHeaders['Anthropic-Beta'] ||
          requestHeaders['ANTHROPIC-BETA']
        : null

    const candidates = [
      usage.anthropic_beta,
      usage.anthropicBeta,
      usage.request_anthropic_beta,
      usage.requestAnthropicBeta,
      usage.beta_header,
      usage.betaHeader,
      usage.beta_features,
      headerBeta
    ]

    const addFeature = (value) => {
      if (!value || typeof value !== 'string') {
        return
      }
      value
        .split(',')
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean)
        .forEach((item) => features.add(item))
    }

    for (const candidate of candidates) {
      if (Array.isArray(candidate)) {
        candidate.forEach(addFeature)
      } else {
        addFeature(candidate)
      }
    }

    return features
  }

  // 提取请求/响应中的 speed 字段（小写）
  extractSpeedSignal(usage) {
    if (!usage || typeof usage !== 'object') {
      return { responseSpeed: '', requestSpeed: '' }
    }

    const normalize = (value) =>
      typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : ''

    return {
      responseSpeed: normalize(usage.speed),
      requestSpeed: normalize(usage.request_speed || usage.requestSpeed)
    }
  }

  // 去掉模型名中的 [1m] 后缀，便于价格查找
  stripLongContextSuffix(modelName) {
    if (typeof modelName !== 'string') {
      return modelName
    }
    return modelName.replace(/\[1m\]/gi, '').trim()
  }

  // 计算使用费用
  calculateCost(usage, modelName) {
    const normalizedModelName = this.stripLongContextSuffix(modelName)

    // 检查是否为 1M 上下文模型（用户通过 [1m] 后缀主动选择长上下文模式）
    const isLongContextModel = typeof modelName === 'string' && modelName.includes('[1m]')
    let isLongContextRequest = false
    let useLongContextPricing = false

    // 计算总输入 tokens（用于判断是否超过 200K 阈值）
    const inputTokens = usage.input_tokens || 0
    const cacheCreationTokens = usage.cache_creation_input_tokens || 0
    const cacheReadTokens = usage.cache_read_input_tokens || 0
    const totalInputTokens = inputTokens + cacheCreationTokens + cacheReadTokens

    // 识别 Claude 特性标识
    const betaFeatures = this.extractBetaFeatures(usage)
    const hasContext1mBeta = betaFeatures.has(this.claudeFeatureFlags.context1mBeta)
    const hasFastModeBeta = betaFeatures.has(this.claudeFeatureFlags.fastModeBeta)
    const { responseSpeed, requestSpeed } = this.extractSpeedSignal(usage)
    const hasFastSpeedSignal =
      responseSpeed === this.claudeFeatureFlags.fastModeSpeed ||
      requestSpeed === this.claudeFeatureFlags.fastModeSpeed
    const isFastModeRequest = hasFastModeBeta && hasFastSpeedSignal
    const standardPricing =
      this.getModelPricing(normalizedModelName) || this.getModelPricing(modelName)
    const pricing = standardPricing
    const isLongContextModeEnabled = isLongContextModel || hasContext1mBeta
    // Per official Anthropic pricing: all Claude models have flat pricing with no 200K+ premium
    // https://platform.claude.com/docs/en/about-claude/pricing
    const ignores200kLongContextPricing =
      isClaudeFamilyModel(normalizedModelName) ||
      (typeof normalizedModelName === 'string' &&
        normalizedModelName.toLowerCase().includes('claude')) ||
      (typeof standardPricing?.litellm_provider === 'string' &&
        standardPricing.litellm_provider.toLowerCase().includes('anthropic'))

    // Fast Mode 倍率：优先从 provider_specific_entry.fast 读取，默认 6 倍
    const fastMultiplier = isFastModeRequest ? pricing?.provider_specific_entry?.fast || 6 : 1

    // 当 [1m] 模型总输入超过 200K 时，进入 200K+ 计费逻辑
    // 根据 Anthropic 官方文档：当总输入超过 200K 时，整个请求所有 token 类型都使用高档价格
    if (isLongContextModeEnabled && totalInputTokens > 200000) {
      if (ignores200kLongContextPricing) {
        logger.info(
          `💰 Skipping 200K+ pricing for ${modelName}: Claude models use flat pricing regardless of context length`
        )
      } else {
        isLongContextRequest = true
        useLongContextPricing = true
        logger.info(
          `💰 Using 200K+ pricing for ${modelName}: total input tokens = ${totalInputTokens.toLocaleString()}`
        )
      }
    }

    if (!pricing) {
      return {
        inputCost: 0,
        outputCost: 0,
        cacheCreateCost: 0,
        cacheReadCost: 0,
        ephemeral5mCost: 0,
        ephemeral1hCost: 0,
        totalCost: 0,
        hasPricing: false,
        isLongContextRequest: false
      }
    }

    const isClaudeModel =
      isClaudeFamilyModel(normalizedModelName) ||
      (modelName && modelName.toLowerCase().includes('claude')) ||
      (typeof pricing?.litellm_provider === 'string' &&
        pricing.litellm_provider.toLowerCase().includes('anthropic'))

    if (isFastModeRequest && fastMultiplier > 1) {
      logger.info(
        `🚀 Fast mode ${fastMultiplier}x multiplier applied for ${normalizedModelName} (from provider_specific_entry)`
      )
    } else if (isFastModeRequest) {
      logger.warn(
        `⚠️ Fast mode request detected but no fast pricing found for ${normalizedModelName}; fallback to standard profile`
      )
    }

    const baseInputPrice = pricing.input_cost_per_token || 0
    const hasInput200kPrice =
      pricing.input_cost_per_token_above_200k_tokens !== null &&
      pricing.input_cost_per_token_above_200k_tokens !== undefined

    // 确定实际使用的输入价格（普通或 200K+ 高档价格）
    // Claude 模型在 200K+ 场景下如果缺少官方字段，按 2 倍输入价兜底
    let actualInputPrice = useLongContextPricing
      ? hasInput200kPrice
        ? pricing.input_cost_per_token_above_200k_tokens
        : isClaudeModel
          ? baseInputPrice * 2
          : baseInputPrice
      : baseInputPrice

    const baseOutputPrice = pricing.output_cost_per_token || 0
    const hasOutput200kPrice =
      pricing.output_cost_per_token_above_200k_tokens !== null &&
      pricing.output_cost_per_token_above_200k_tokens !== undefined
    let actualOutputPrice = useLongContextPricing
      ? hasOutput200kPrice
        ? pricing.output_cost_per_token_above_200k_tokens
        : baseOutputPrice
      : baseOutputPrice

    // 缓存价格：优先从 model_pricing.json 取，Claude 缺失时用倍率兜底
    let actualCacheCreatePrice = 0
    let actualCacheReadPrice = 0
    let actualEphemeral1hPrice = 0

    if (useLongContextPricing) {
      // 200K+：Claude 仅用 above_200k 专用字段，缺失留 0 让下方兜底从 actualInputPrice 推导
      actualCacheCreatePrice = isClaudeModel
        ? pricing.cache_creation_input_token_cost_above_200k_tokens || 0
        : pricing.cache_creation_input_token_cost_above_200k_tokens ||
          pricing.cache_creation_input_token_cost ||
          0
      actualCacheReadPrice = isClaudeModel
        ? pricing.cache_read_input_token_cost_above_200k_tokens || 0
        : pricing.cache_read_input_token_cost_above_200k_tokens ||
          pricing.cache_read_input_token_cost ||
          0
      const has1h200k =
        pricing.cache_creation_input_token_cost_above_1hr_above_200k_tokens !== null &&
        pricing.cache_creation_input_token_cost_above_1hr_above_200k_tokens !== undefined
      actualEphemeral1hPrice = has1h200k
        ? pricing.cache_creation_input_token_cost_above_1hr_above_200k_tokens
        : isClaudeModel
          ? 0
          : pricing.cache_creation_input_token_cost_above_1hr || 0
    } else {
      actualCacheCreatePrice = pricing.cache_creation_input_token_cost || 0
      actualCacheReadPrice = pricing.cache_read_input_token_cost || 0
      actualEphemeral1hPrice = pricing.cache_creation_input_token_cost_above_1hr || 0
    }

    // Claude 兜底：pricing 字段缺失时用倍率从 actualInputPrice 推导
    // 此时 actualInputPrice 尚未含 fastMultiplier，下方统一应用
    if (isClaudeModel) {
      if (!actualCacheCreatePrice) {
        actualCacheCreatePrice = actualInputPrice * this.claudeCacheMultipliers.write5m
      }
      if (!actualCacheReadPrice) {
        actualCacheReadPrice = actualInputPrice * this.claudeCacheMultipliers.read
      }
      if (!actualEphemeral1hPrice) {
        actualEphemeral1hPrice = actualInputPrice * this.claudeCacheMultipliers.write1h
      }
    }

    // Fast Mode 倍率：统一一次性应用于所有价格
    if (fastMultiplier > 1) {
      actualInputPrice *= fastMultiplier
      actualOutputPrice *= fastMultiplier
      actualCacheCreatePrice *= fastMultiplier
      actualCacheReadPrice *= fastMultiplier
      actualEphemeral1hPrice *= fastMultiplier
    }

    // 计算各项费用
    const inputCost = inputTokens * actualInputPrice
    const outputCost = (usage.output_tokens || 0) * actualOutputPrice

    // 处理缓存费用
    let ephemeral5mCost = 0
    let ephemeral1hCost = 0
    let cacheCreateCost = 0
    let cacheReadCost = 0

    if (usage.cache_creation && typeof usage.cache_creation === 'object') {
      // 有详细的缓存创建数据
      const ephemeral5mTokens = usage.cache_creation.ephemeral_5m_input_tokens || 0
      const ephemeral1hTokens = usage.cache_creation.ephemeral_1h_input_tokens || 0

      // 5分钟缓存使用 cache_creation 价格
      ephemeral5mCost = ephemeral5mTokens * actualCacheCreatePrice

      // 1小时缓存使用 ephemeral_1h 价格
      ephemeral1hCost = ephemeral1hTokens * actualEphemeral1hPrice

      // 总的缓存创建费用
      cacheCreateCost = ephemeral5mCost + ephemeral1hCost
    } else if (cacheCreationTokens) {
      // 旧格式，所有缓存创建 tokens 都按 5 分钟价格计算（向后兼容）
      cacheCreateCost = cacheCreationTokens * actualCacheCreatePrice
      ephemeral5mCost = cacheCreateCost
    }

    // 缓存读取费用
    cacheReadCost = cacheReadTokens * actualCacheReadPrice

    return {
      inputCost,
      outputCost,
      cacheCreateCost,
      cacheReadCost,
      ephemeral5mCost,
      ephemeral1hCost,
      totalCost: inputCost + outputCost + cacheCreateCost + cacheReadCost,
      hasPricing: true,
      isLongContextRequest,
      pricing: {
        input: actualInputPrice,
        output: actualOutputPrice,
        cacheCreate: actualCacheCreatePrice,
        cacheRead: actualCacheReadPrice,
        ephemeral1h: actualEphemeral1hPrice
      }
    }
  }

  // 格式化价格显示
  formatCost(cost) {
    if (cost === 0) {
      return '$0.000000'
    }
    if (cost < 0.000001) {
      return `$${cost.toExponential(2)}`
    }
    if (cost < 0.01) {
      return `$${cost.toFixed(6)}`
    }
    if (cost < 1) {
      return `$${cost.toFixed(4)}`
    }
    return `$${cost.toFixed(2)}`
  }

  // 获取服务状态
  getStatus() {
    return {
      initialized: this.pricingData !== null,
      lastUpdated: this.lastUpdated,
      modelCount: this.pricingData ? Object.keys(this.pricingData).length : 0,
      nextUpdate: this.lastUpdated
        ? new Date(this.lastUpdated.getTime() + this.updateInterval)
        : null
    }
  }

  // 强制更新价格数据
  async forceUpdate() {
    try {
      await this._downloadFromRemote()
      return { success: true, message: 'Pricing data updated successfully' }
    } catch (error) {
      logger.error('❌ Force update failed:', error)
      logger.info('📋 Force update failed, using fallback pricing data...')
      await this.useFallbackPricing()
      return {
        success: false,
        message: `Download failed: ${error.message}. Using fallback pricing data instead.`
      }
    }
  }

  // 设置文件监听器
  setupFileWatcher() {
    try {
      // 如果已有监听器，先关闭
      if (this.fileWatcher) {
        this.fileWatcher.close()
        this.fileWatcher = null
      }

      // 只有文件存在时才设置监听器
      if (!fs.existsSync(this.pricingFile)) {
        logger.debug('💰 Pricing file does not exist yet, skipping file watcher setup')
        return
      }

      // 使用 fs.watchFile 作为更可靠的文件监听方式
      // 它使用轮询，虽然性能稍差，但更可靠
      const watchOptions = {
        persistent: true,
        interval: 60000 // 每60秒检查一次
      }

      // 记录初始的修改时间
      let lastMtime = fs.statSync(this.pricingFile).mtimeMs

      fs.watchFile(this.pricingFile, watchOptions, (curr, _prev) => {
        // 检查文件是否真的被修改了（不仅仅是访问）
        if (curr.mtimeMs !== lastMtime) {
          lastMtime = curr.mtimeMs
          logger.debug(
            `💰 Detected change in pricing file (mtime: ${new Date(curr.mtime).toISOString()})`
          )
          this.handleFileChange()
        }
      })

      // 保存引用以便清理
      this.fileWatcher = {
        close: () => fs.unwatchFile(this.pricingFile)
      }

      logger.info('👁️  File watcher set up for model_pricing.json (polling every 60s)')
    } catch (error) {
      logger.error('❌ Failed to setup file watcher:', error)
    }
  }

  // 处理文件变化（带防抖）
  handleFileChange() {
    // 清除之前的定时器
    if (this.reloadDebounceTimer) {
      clearTimeout(this.reloadDebounceTimer)
    }

    // 设置新的定时器（防抖500ms）
    this.reloadDebounceTimer = setTimeout(async () => {
      logger.info('🔄 Reloading pricing data due to file change...')
      await this.reloadPricingData()
    }, 500)
    this.reloadDebounceTimer.unref?.()
  }

  // 重新加载价格数据
  async reloadPricingData() {
    try {
      // 验证文件是否存在
      if (!fs.existsSync(this.pricingFile)) {
        logger.warn('💰 Pricing file was deleted, using fallback')
        await this.useFallbackPricing()
        // 重新设置文件监听器（fallback会创建新文件）
        this.setupFileWatcher()
        return
      }

      // 读取文件内容
      const data = fs.readFileSync(this.pricingFile, 'utf8')

      // 尝试解析JSON
      const jsonData = JSON.parse(data)

      // 验证数据结构
      if (typeof jsonData !== 'object' || Object.keys(jsonData).length === 0) {
        throw new Error('Invalid pricing data structure')
      }

      // 更新内存中的数据（裁剪无关渠道与冗余元数据）
      const compactedData = this._compactPricingData(jsonData)
      this.pricingData = compactedData
      this.lastUpdated = new Date()

      const modelCount = Object.keys(compactedData).length
      logger.success(`Reloaded pricing data for ${modelCount} models from file`)

      // 显示一些统计信息
      const claudeModels = Object.keys(compactedData).filter((k) => k.includes('claude')).length
      const gptModels = Object.keys(compactedData).filter((k) => k.includes('gpt')).length

      logger.debug(`💰 Model breakdown: Claude=${claudeModels}, GPT=${gptModels}`)
    } catch (error) {
      logger.error('❌ Failed to reload pricing data:', error)
      logger.warn('💰 Keeping existing pricing data in memory')
    }
  }

  // 清理资源
  cleanup() {
    if (this.updateTimer) {
      clearInterval(this.updateTimer)
      this.updateTimer = null
      logger.debug('💰 Pricing update timer cleared')
    }
    if (this.fileWatcher) {
      this.fileWatcher.close()
      this.fileWatcher = null
      logger.debug('💰 File watcher closed')
    }
    if (this.reloadDebounceTimer) {
      clearTimeout(this.reloadDebounceTimer)
      this.reloadDebounceTimer = null
    }
    if (this.hashCheckTimer) {
      clearInterval(this.hashCheckTimer)
      this.hashCheckTimer = null
      logger.debug('💰 Hash check timer cleared')
    }
  }
}

module.exports = new PricingService()
