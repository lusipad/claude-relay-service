const logger = require('../utils/logger')

/**
 * 模型服务
 * 管理系统支持的 AI 模型列表
 * 与 pricingService 独立，专注于"支持哪些模型"而不是"如何计费"
 */
class ModelService {
  constructor() {
    this.supportedModels = this.getDefaultModels()
    this._modelIndex = null
    this._modelIndexSource = null
  }

  /**
   * 初始化模型服务
   */
  async initialize() {
    const totalModels = Object.values(this.supportedModels).reduce(
      (sum, config) => sum + config.models.length,
      0
    )
    logger.success(`Model service initialized with ${totalModels} models`)
  }

  /**
   * 获取支持的模型配置
   */
  getDefaultModels() {
    return {
      claude: {
        provider: 'anthropic',
        description: 'Claude models from Anthropic',
        models: [
          // Claude 5.x
          'claude-opus-5-6',
          'claude-sonnet-5-6',
          'claude-fable-5-2',
          'claude-mythos-5-2',
          'claude-opus-5-5',
          'claude-sonnet-5-5',
          'claude-haiku-5-5',
          'claude-opus-5',
          'claude-sonnet-5',
          'claude-fable-5-1',
          'claude-fable-5',
          'claude-mythos-5-1',
          'claude-mythos-5',
          // Claude 4.x
          'claude-opus-4-8',
          'claude-opus-4-7',
          'claude-opus-4-6',
          'claude-sonnet-4-6',
          'claude-opus-4-5-20251101',
          'claude-haiku-4-5-20251001',
          'claude-sonnet-4-5-20250929',
          'claude-opus-4-1-20250805',
          'claude-sonnet-4-20250514',
          'claude-opus-4-20250514',
          // Claude 3.x（旧版，兼容）
          'claude-3-7-sonnet-20250219',
          'claude-3-5-sonnet-20241022',
          'claude-3-5-haiku-20241022',
          'claude-3-opus-20240229',
          'claude-3-haiku-20240307'
        ]
      },
      openai: {
        provider: 'openai',
        description: 'OpenAI GPT models',
        models: [
          // GPT-6.x
          'gpt-6.3-astra',
          'gpt-6.2-astra',
          'gpt-6.2-sol',
          'gpt-6.1-sol',
          'gpt-6.1-terra',
          'gpt-6-astra',
          'gpt-6-sol',
          'gpt-6-luna',
          'gpt-6.2-cyber',
          'gpt-6-cyber',
          'gpt-6-rosalind',
          // GPT-5.x & Codex
          'gpt-5.6',
          'gpt-5.6-sol',
          'gpt-5.6-terra',
          'gpt-5.6-luna',
          'gpt-5.6-cyber',
          'gpt-5.5',
          'gpt-5.5-pro',
          'gpt-5.4',
          'gpt-5.4-pro',
          'gpt-5.4-mini',
          'gpt-5.4-nano',
          'gpt-5.3-codex',
          'gpt-5.3-codex-spark',
          'gpt-5.2',
          'gpt-5.2-codex',
          'gpt-5.2-pro',
          'gpt-5.1',
          'gpt-5.1-2025-11-13',
          'gpt-5.1-codex',
          'gpt-5.1-codex-max',
          'gpt-5.1-codex-mini',
          'gpt-5',
          'gpt-5-2025-08-07',
          'gpt-5-mini',
          'gpt-5-nano',
          'codex-mini',
          // Multimodal Image / Realtime / Audio
          'gpt-image-2.6-flare',
          'gpt-image-2.6-sunburst',
          'gpt-image-2.5-flare',
          'gpt-image-2.5-sunburst',
          'gpt-image-2',
          'gpt-image-1.5',
          'gpt-image-1',
          'gpt-image-1-mini',
          'gpt-realtime-2.1',
          'gpt-realtime-2.1-mini',
          'gpt-realtime-2',
          'gpt-realtime-1.5',
          'gpt-realtime',
          'gpt-realtime-mini',
          'gpt-audio-1.5',
          'gpt-audio',
          'gpt-audio-mini',
          'gpt-4o-transcribe',
          'gpt-4o-mini-tts'
        ]
      }
    }
  }

  /**
   * 构建（或复用）模型索引：排序后的列表 + id → provider 映射
   * supportedModels 被整体替换时自动重建
   */
  _getModelIndex() {
    if (this._modelIndex && this._modelIndexSource === this.supportedModels) {
      return this._modelIndex
    }

    const entries = []
    const providerById = new Map()
    for (const config of Object.values(this.supportedModels)) {
      for (const modelId of config.models) {
        if (providerById.has(modelId)) {
          continue
        }
        providerById.set(modelId, config.provider)
        entries.push({ id: modelId, owned_by: config.provider })
      }
    }

    entries.sort((a, b) => {
      // 先按 provider 排序，再按 model id 排序
      if (a.owned_by !== b.owned_by) {
        return a.owned_by.localeCompare(b.owned_by)
      }
      return a.id.localeCompare(b.id)
    })

    this._modelIndex = { entries, providerById }
    this._modelIndexSource = this.supportedModels
    return this._modelIndex
  }

  /**
   * 获取所有支持的模型（OpenAI API 格式）
   */
  getAllModels() {
    const now = Math.floor(Date.now() / 1000)
    return this._getModelIndex().entries.map((entry) => ({
      id: entry.id,
      object: 'model',
      created: now,
      owned_by: entry.owned_by
    }))
  }

  /**
   * 按 provider 获取模型
   * @param {string} provider - 'anthropic', 'openai', 'google' 等
   */
  getModelsByProvider(provider) {
    return this.getAllModels().filter((m) => m.owned_by === provider)
  }

  /**
   * 检查模型是否被支持
   * @param {string} modelId - 模型 ID
   */
  isModelSupported(modelId) {
    if (!modelId) {
      return false
    }
    return this._getModelIndex().providerById.has(modelId)
  }

  /**
   * 获取模型的 provider
   * @param {string} modelId - 模型 ID
   */
  getModelProvider(modelId) {
    if (!modelId) {
      return null
    }
    return this._getModelIndex().providerById.get(modelId) || null
  }

  /**
   * 获取服务状态
   */
  getStatus() {
    const totalModels = Object.values(this.supportedModels).reduce(
      (sum, config) => sum + config.models.length,
      0
    )

    return {
      initialized: true,
      totalModels,
      providers: Object.keys(this.supportedModels)
    }
  }

  /**
   * 清理资源（保留接口兼容性）
   */
  cleanup() {
    logger.debug('📋 Model service cleanup (no-op)')
  }
}

module.exports = new ModelService()
