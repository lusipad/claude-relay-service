const {
  CLAUDE_MODELS,
  GEMINI_MODELS,
  OPENAI_MODELS,
  GROK_MODELS,
  BEDROCK_MODELS,
  PLATFORM_TEST_MODELS,
  getModelsByService,
  getAllModels
} = require('../config/models')

describe('models config', () => {
  it('places Claude 5.x models at the top with Claude Sonnet 5.6 second and preserves 4.6/4.5 models', () => {
    expect(CLAUDE_MODELS.slice(0, 6)).toEqual([
      { value: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
      { value: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
      { value: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
      { value: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
      { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { value: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' }
    ])

    const values = CLAUDE_MODELS.map((m) => m.value)
    expect(values).toContain('claude-opus-4-6')
    expect(values).toContain('claude-sonnet-4-6')
    expect(values).toContain('claude-opus-4-5-20251101')
    expect(values).toContain('claude-sonnet-4-5-20250929')
    expect(values).toContain('claude-haiku-4-5-20251001')
    expect(values.indexOf('claude-sonnet-4-6')).toBe(values.indexOf('claude-opus-4-6') + 1)
  })

  it('includes late-2026 OpenAI, Gemini, Grok, and Bedrock model lineups without duplicates', () => {
    const openaiValues = OPENAI_MODELS.map((m) => m.value)
    expect(openaiValues).toEqual(
      expect.arrayContaining([
        'gpt-5.6',
        'gpt-5.5',
        'gpt-5.4',
        'gpt-5.4-pro',
        'gpt-5.3-codex',
        'gpt-5.3-codex-spark',
        'gpt-5.2',
        'gpt-5.2-codex',
        'gpt-5.1',
        'gpt-5.1-codex',
        'gpt-5.1-codex-max',
        'gpt-5.1-codex-mini',
        'gpt-5',
        'gpt-5-mini',
        'gpt-5-nano',
        'codex-mini'
      ])
    )

    const geminiValues = GEMINI_MODELS.map((m) => m.value)
    expect(geminiValues).toEqual(
      expect.arrayContaining([
        'gemini-4-carbon',
        'gemini-4-neon',
        'gemini-4-hydrogen',
        'gemini-3.8-flash',
        'gemini-3.5-flash',
        'gemini-3.5-flash-lite',
        'gemini-3.1-pro-preview',
        'gemini-3-pro-preview',
        'gemini-3-flash-preview',
        'gemini-2.5-pro',
        'gemini-2.5-flash'
      ])
    )

    const bedrockValues = BEDROCK_MODELS.map((m) => m.value)
    expect(bedrockValues).toEqual(
      expect.arrayContaining([
        'us.anthropic.claude-opus-5-6-v1:0',
        'us.anthropic.claude-sonnet-5-6-v1:0',
        'us.anthropic.claude-sonnet-4-6-v1:0'
      ])
    )

    for (const list of [CLAUDE_MODELS, GEMINI_MODELS, OPENAI_MODELS, GROK_MODELS, BEDROCK_MODELS]) {
      const ids = list.map((item) => item.value)
      expect(new Set(ids).size).toBe(ids.length)
    }

    expect(getModelsByService('claude')).toBe(CLAUDE_MODELS)
    expect(getModelsByService('gemini')).toBe(GEMINI_MODELS)
    expect(getModelsByService('openai')).toBe(OPENAI_MODELS)
    expect(getModelsByService('grok')).toBe(GROK_MODELS)
    expect(getModelsByService('bedrock')).toBe(BEDROCK_MODELS)
    expect(PLATFORM_TEST_MODELS.bedrock).toBe(BEDROCK_MODELS)
    expect(getAllModels().length).toBeGreaterThan(40)
  })
})
