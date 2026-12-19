const logger = require('../utils/logger')
const { CLAUDE_MODELS, OPENAI_MODELS } = require('../../config/models')

// 列表来自管理端同一份配置。路由允许同系列新版本/自定义后缀，不将未知前缀回退到 Claude。
const CLAUDE_ID =
  /^(?:claude-[a-z0-9][a-z0-9._-]*|(?:opus|haiku|sonnet)(?:-[a-z0-9._-]+)?)(?:\[1m\])?$/i
const OPENAI_ID = /^(?:(?:gpt-|o)\d[a-z0-9._-]*|codex(?:-[a-z0-9._-]+)?)$/i

class ModelService {
  constructor() {
    this.supportedModels = this.getDefaultModels()
    this.catalog = new Map()
    const created = Math.floor(Date.now() / 1000)
    for (const { provider, models } of Object.values(this.supportedModels)) {
      for (const id of [...models].sort()) {
        this.catalog.set(id, Object.freeze({ id, object: 'model', created, owned_by: provider }))
      }
    }
  }

  async initialize() {
    logger.success(`Model service initialized with ${this.catalog.size} models`)
  }

  getDefaultModels() {
    return {
      claude: {
        provider: 'anthropic',
        description: 'Claude models from Anthropic',
        models: CLAUDE_MODELS.map(({ value }) => value)
      },
      openai: {
        provider: 'openai',
        description: 'OpenAI Codex and Responses models',
        models: OPENAI_MODELS.map(({ value }) => value)
      }
    }
  }

  detectBackendFromModel(model) {
    if (typeof model !== 'string') {
      return null
    }
    if (CLAUDE_ID.test(model)) {
      return 'claude'
    }
    return OPENAI_ID.test(model) ? 'openai' : null
  }

  isRestricted(apiKey, model) {
    if (
      !apiKey?.enableModelRestriction ||
      !Array.isArray(apiKey.restrictedModels) ||
      typeof model !== 'string'
    ) {
      return false
    }
    const id = model.toLowerCase()
    const base = id.endsWith('[1m]') ? id.slice(0, -4) : id
    return apiKey.restrictedModels.some((entry) => {
      if (typeof entry !== 'string') {
        return false
      }
      const blocked = entry.toLowerCase()
      return blocked === id || blocked === base
    })
  }

  getAllModels() {
    return [...this.catalog.values()]
  }

  getModelsByProvider(provider) {
    return this.getAllModels().filter((m) => m.owned_by === provider)
  }

  getVisibleModels(apiKey, providers) {
    return this.getAllModels().filter(
      (m) => providers[m.owned_by] && !this.isRestricted(apiKey, m.id)
    )
  }

  isModelSupported(modelId) {
    return this.catalog.has(modelId)
  }

  getModelProvider(modelId) {
    return this.catalog.get(modelId)?.owned_by || null
  }

  getStatus() {
    return {
      initialized: true,
      totalModels: this.catalog.size,
      providers: Object.keys(this.supportedModels)
    }
  }

  cleanup() {
    logger.debug('📋 Model service cleanup (no-op)')
  }
}

module.exports = new ModelService()
