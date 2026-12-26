/**
 * 模型列表配置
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

const GEMINI_MODELS = [
  // Gemini 4 / 3.x
  { value: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
  { value: 'gemini-4-neon', label: 'Gemini 4 Neon' },
  { value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
  { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
  { value: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
  { value: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite' },
  { value: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview' },
  { value: 'gemini-3-pro-preview', label: 'Gemini 3 Pro Preview' },
  { value: 'gemini-3-flash-preview', label: 'Gemini 3 Flash Preview' },
  // Gemini 2.5（稳定版，兼容）
  { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }
]

const GROK_MODELS = [
  { value: 'grok-4.7', label: 'Grok 4.7' },
  { value: 'grok-4.6', label: 'Grok 4.6' },
  { value: 'grok-4.5', label: 'Grok 4.5' },
  { value: 'grok-4.3', label: 'Grok 4.3' },
  { value: 'grok-build-0.1', label: 'Grok Build 0.1' },
  { value: 'grok-composer-2.5-fast', label: 'Grok Composer 2.5 Fast' }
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
  { value: 'codex-mini', label: 'Codex Mini' }
]

// AWS Bedrock 跨区域推理配置文件（cross-region inference profile）ID
const BEDROCK_MODELS = [
  { value: 'us.anthropic.claude-opus-5-6-v1:0', label: 'Claude Opus 5.6' },
  { value: 'us.anthropic.claude-sonnet-5-6-v1:0', label: 'Claude Sonnet 5.6' },
  { value: 'us.anthropic.claude-haiku-5-5-v1:0', label: 'Claude Haiku 5.5' },
  { value: 'us.anthropic.claude-opus-4-6-v1:0', label: 'Claude Opus 4.6' },
  { value: 'us.anthropic.claude-sonnet-4-6-v1:0', label: 'Claude Sonnet 4.6' },
  { value: 'us.anthropic.claude-opus-4-6-20250610-v1:0', label: 'Claude Opus 4.6 (Legacy ID)' },
  { value: 'us.anthropic.claude-opus-4-5-20251101-v1:0', label: 'Claude Opus 4.5' },
  { value: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', label: 'Claude Sonnet 4.5' },
  { value: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', label: 'Claude Haiku 4.5' },
  { value: 'us.anthropic.claude-sonnet-4-20250514-v1:0', label: 'Claude Sonnet 4' },
  { value: 'us.anthropic.claude-3-5-haiku-20241022-v1:0', label: 'Claude 3.5 Haiku' }
]

// 其他模型（用于账户编辑的模型映射）
const OTHER_MODELS = [
  { value: 'deepseek-chat', label: 'DeepSeek Chat' },
  { value: 'Qwen', label: 'Qwen' },
  { value: 'Kimi', label: 'Kimi' },
  { value: 'GLM', label: 'GLM' }
]

// 各平台测试可用模型
const PLATFORM_TEST_MODELS = {
  claude: CLAUDE_MODELS,
  'claude-console': CLAUDE_MODELS,
  bedrock: BEDROCK_MODELS,
  gemini: GEMINI_MODELS,
  'gemini-api': GEMINI_MODELS,
  'openai-responses': OPENAI_MODELS,
  'azure-openai': [],
  droid: CLAUDE_MODELS,
  grok: GROK_MODELS,
  ccr: CLAUDE_MODELS
}

module.exports = {
  CLAUDE_MODELS,
  GEMINI_MODELS,
  OPENAI_MODELS,
  GROK_MODELS,
  BEDROCK_MODELS,
  OTHER_MODELS,
  PLATFORM_TEST_MODELS,
  // 按服务分组
  getModelsByService: (service) => {
    switch (service) {
      case 'claude':
        return CLAUDE_MODELS
      case 'gemini':
        return GEMINI_MODELS
      case 'openai':
        return OPENAI_MODELS
      case 'grok':
        return GROK_MODELS
      case 'bedrock':
        return BEDROCK_MODELS
      default:
        return []
    }
  },
  // 获取所有模型（用于账户编辑）
  getAllModels: () => [
    ...CLAUDE_MODELS,
    ...GEMINI_MODELS,
    ...OPENAI_MODELS,
    ...GROK_MODELS,
    ...OTHER_MODELS
  ]
}
