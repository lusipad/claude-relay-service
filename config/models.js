/**
 * 模型列表配置（仅保留原生 Claude 与 OpenAI / Codex 模型）
 * 用于前端展示和测试功能
 *
 * 排序约定：每个列表内按「新 → 旧」排列，列表第一项会被测试弹窗用作默认模型。
 */

const CLAUDE_MODELS = [
  // Claude 5.x（2026 下半年）
  { value: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
  { value: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
  { value: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
  { value: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { value: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  // Claude 4.x（保留以兼容既有账户与模型映射）
  { value: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
  { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
  { value: 'claude-opus-4-5-20251101', label: 'Claude Opus 4.5' },
  { value: 'claude-sonnet-4-5-20250929', label: 'Claude Sonnet 4.5' },
  { value: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' },
  { value: 'claude-opus-4-1-20250805', label: 'Claude Opus 4.1' },
  { value: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4' },
  { value: 'claude-opus-4-20250514', label: 'Claude Opus 4' },
  { value: 'claude-3-5-haiku-20241022', label: 'Claude 3.5 Haiku' }
]

const OPENAI_MODELS = [
  { value: 'gpt-5.6', label: 'GPT-5.6' },
  { value: 'gpt-5.5', label: 'GPT-5.5' },
  { value: 'gpt-5.4', label: 'GPT-5.4' },
  { value: 'gpt-5.4-pro', label: 'GPT-5.4 Pro' },
  { value: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
  { value: 'gpt-5.3-codex-spark', label: 'GPT-5.3 Codex Spark' },
  { value: 'gpt-5.2', label: 'GPT-5.2' },
  { value: 'gpt-5.2-codex', label: 'GPT-5.2 Codex' },
  { value: 'gpt-5.1', label: 'GPT-5.1' },
  { value: 'gpt-5.1-codex', label: 'GPT-5.1 Codex' },
  { value: 'gpt-5.1-codex-max', label: 'GPT-5.1 Codex Max' },
  { value: 'gpt-5.1-codex-mini', label: 'GPT-5.1 Codex Mini' },
  { value: 'gpt-5', label: 'GPT-5' },
  { value: 'gpt-5-mini', label: 'GPT-5 Mini' },
  { value: 'gpt-5-nano', label: 'GPT-5 Nano' },
  { value: 'codex-mini', label: 'Codex Mini' },
  // 多模态生图与实时语音/转写模型
  { value: 'gpt-image-2', label: 'GPT Image 2' },
  { value: 'gpt-image-1.5', label: 'GPT Image 1.5' },
  { value: 'gpt-realtime', label: 'GPT Realtime' },
  { value: 'gpt-realtime-mini', label: 'GPT Realtime Mini' },
  { value: 'gpt-4o-transcribe', label: 'GPT-4o Transcribe' },
  { value: 'gpt-4o-mini-tts', label: 'GPT-4o Mini TTS' }
]

// 各平台测试可用模型
const PLATFORM_TEST_MODELS = {
  claude: CLAUDE_MODELS,
  'claude-console': CLAUDE_MODELS,
  openai: OPENAI_MODELS,
  'openai-responses': OPENAI_MODELS
}

module.exports = {
  CLAUDE_MODELS,
  OPENAI_MODELS,
  PLATFORM_TEST_MODELS,
  // 按服务分组
  getModelsByService: (service) => {
    switch (service) {
      case 'claude':
      case 'claude-console':
        return CLAUDE_MODELS
      case 'openai':
      case 'openai-responses':
        return OPENAI_MODELS
      default:
        return []
    }
  },
  // 获取所有模型
  getAllModels: () => [...CLAUDE_MODELS, ...OPENAI_MODELS]
}
