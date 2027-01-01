const modelsConfig = require('../config/models')
const { CLAUDE_MODELS, OPENAI_MODELS, PLATFORM_TEST_MODELS, getModelsByService, getAllModels } =
  modelsConfig

describe('models config', () => {
  it('places Claude 5.x models at the top with Claude Sonnet 5.6 second and preserves 4.x models', () => {
    expect(CLAUDE_MODELS.slice(0, 7)).toEqual([
      { value: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
      { value: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
      { value: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
      { value: 'claude-mythos-5-2', label: 'Claude Mythos 5.2' },
      { value: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
      { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { value: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' }
    ])

    const values = CLAUDE_MODELS.map((m) => m.value)
    expect(values).toContain('claude-opus-4-8')
    expect(values).toContain('claude-opus-4-7')
    expect(values).toContain('claude-opus-4-6')
    expect(values).toContain('claude-sonnet-4-6')
    expect(values).toContain('claude-opus-4-5-20251101')
    expect(values).toContain('claude-sonnet-4-5-20250929')
    expect(values).toContain('claude-haiku-4-5-20251001')
    expect(values.indexOf('claude-sonnet-4-6')).toBe(values.indexOf('claude-opus-4-6') + 1)
  })

  it('scopes catalogs exclusively to Claude and OpenAI without duplicates or removed providers', () => {
    const openaiValues = OPENAI_MODELS.map((m) => m.value)
    expect(openaiValues.slice(0, 8)).toEqual([
      'gpt-6.3-astra',
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6.1-sol',
      'gpt-6.1-terra',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna'
    ])
    expect(openaiValues).toEqual(
      expect.arrayContaining([
        'gpt-6.3-astra',
        'gpt-6.2-sol',
        'gpt-6.1-terra',
        'gpt-6-luna',
        'gpt-5.6',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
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

    for (const list of [CLAUDE_MODELS, OPENAI_MODELS]) {
      const ids = list.map((item) => item.value)
      expect(new Set(ids).size).toBe(ids.length)
    }

    expect(modelsConfig.GEMINI_MODELS).toBeUndefined()
    expect(modelsConfig.GROK_MODELS).toBeUndefined()
    expect(modelsConfig.BEDROCK_MODELS).toBeUndefined()
    expect(modelsConfig.OTHER_MODELS).toBeUndefined()

    expect(Object.keys(PLATFORM_TEST_MODELS).sort()).toEqual([
      'claude',
      'claude-console',
      'openai',
      'openai-responses'
    ])
    expect(getModelsByService('claude')).toBe(CLAUDE_MODELS)
    expect(getModelsByService('claude-console')).toBe(CLAUDE_MODELS)
    expect(getModelsByService('openai')).toBe(OPENAI_MODELS)
    expect(getModelsByService('openai-responses')).toBe(OPENAI_MODELS)
    expect(getModelsByService('gemini')).toEqual([])
    expect(getModelsByService('bedrock')).toEqual([])
    expect(getAllModels()).toHaveLength(CLAUDE_MODELS.length + OPENAI_MODELS.length)
  })
})
