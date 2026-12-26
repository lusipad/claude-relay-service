const fs = require('fs')
const path = require('path')

jest.mock('../src/utils/logger', () => ({
  api: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  success: jest.fn(),
  database: jest.fn(),
  security: jest.fn()
}))

const modelsConfig = require('../config/models')
const modelService = require('../src/services/modelService')
const {
  isOpus45OrNewer,
  isClaudeFamilyModel,
  parseClaudeModelVersion,
  getModelProvider,
  getRateLimitModelFamily
} = require('../src/utils/modelHelper')
const {
  normalizeAntigravityModelInput,
  parseAntigravityThinkingLevelSuffix,
  supportsAntigravityThinkingLevel,
  getAntigravityModelAlias,
  getAntigravityModelMetadata,
  mapAntigravityUpstreamModel
} = require('../src/utils/antigravityModel')
const grokHelper = require('../src/utils/grokHelper')
const GeminiCliValidator = require('../src/validators/clients/geminiCliValidator')
const DroidCliValidator = require('../src/validators/clients/droidCliValidator')
const pricingService = require('../src/services/pricingService')
const CostCalculator = require('../src/utils/costCalculator')

const fallbackPricingPath = path.join(
  process.cwd(),
  'resources',
  'model-pricing',
  'model_prices_and_context_window.json'
)
const bundledPricingData = JSON.parse(fs.readFileSync(fallbackPricingPath, 'utf8'))

describe('Late-2026 Models Modernization Suite', () => {
  describe('modelService catalog & indexed lookup', () => {
    it('supports Claude 5.x, GPT-5.6/5.5/5.4, and Gemini 4 / 3.8 / 3.5 models', () => {
      const expectedByProvider = {
        anthropic: [
          'claude-opus-5-6',
          'claude-sonnet-5-6',
          'claude-fable-5-2',
          'claude-opus-5-5',
          'claude-sonnet-5-5',
          'claude-haiku-5-5',
          'claude-opus-4-6',
          'claude-sonnet-4-6'
        ],
        openai: [
          'gpt-5.6',
          'gpt-5.6-sol',
          'gpt-5.5',
          'gpt-5.4',
          'gpt-5.4-pro',
          'gpt-5.3-codex',
          'gpt-5.3-codex-spark',
          'gpt-5.2',
          'gpt-5.2-codex',
          'codex-mini'
        ],
        google: [
          'gemini-4-carbon',
          'gemini-4-neon',
          'gemini-4-hydrogen',
          'gemini-3.8-flash',
          'gemini-3.5-flash',
          'gemini-3.5-flash-lite',
          'gemini-3.1-pro-preview',
          'gemini-2.5-pro'
        ]
      }

      for (const [provider, ids] of Object.entries(expectedByProvider)) {
        for (const id of ids) {
          expect(modelService.isModelSupported(id)).toBe(true)
          expect(modelService.getModelProvider(id)).toBe(provider)
        }
      }

      expect(modelService.isModelSupported('')).toBe(false)
      expect(modelService.getModelProvider('nonexistent-model')).toBeNull()
    })
  })

  describe('modelHelper classification & version parsing', () => {
    it('accurately identifies Opus 4.5+ and 5.x across Anthropic, Bedrock, Antigravity, and [1m] formats', () => {
      expect(isOpus45OrNewer('claude-opus-5-6')).toBe(true)
      expect(isOpus45OrNewer('claude-opus-5-5')).toBe(true)
      expect(isOpus45OrNewer('claude-opus-5.6')).toBe(true)
      expect(isOpus45OrNewer('claude-opus-4-6')).toBe(true)
      expect(isOpus45OrNewer('claude-opus-4-5-20251101')).toBe(true)
      expect(isOpus45OrNewer('us.anthropic.claude-opus-5-6-v1:0')).toBe(true)
      expect(isOpus45OrNewer('us.anthropic.claude-opus-4-6-v1:0')).toBe(true)
      expect(isOpus45OrNewer('gemini-claude-opus-4-6-thinking')).toBe(true)
      expect(isOpus45OrNewer('claude-opus-5-6[1m]')).toBe(true)

      expect(isOpus45OrNewer('claude-opus-4-1-20250805')).toBe(false)
      expect(isOpus45OrNewer('claude-opus-4-20250514')).toBe(false)
      expect(isOpus45OrNewer('claude-3-opus-20240229')).toBe(false)
      expect(isOpus45OrNewer('claude-sonnet-5-6')).toBe(false)
    })

    it('recognizes Fable and Claude 5.x in isClaudeFamilyModel and getRateLimitModelFamily', () => {
      expect(isClaudeFamilyModel('claude-fable-5-2')).toBe(true)
      expect(isClaudeFamilyModel('fable-5-2')).toBe(true)
      expect(isClaudeFamilyModel('ccr,claude-fable-5-2')).toBe(true)
      expect(isClaudeFamilyModel('us.anthropic.claude-opus-5-6-v1:0')).toBe(true)
      expect(isClaudeFamilyModel('gpt-5.6')).toBe(false)
      expect(isClaudeFamilyModel('gemini-4-carbon')).toBe(false)
      expect(isClaudeFamilyModel('grok-4.7')).toBe(false)

      expect(getRateLimitModelFamily('claude-opus-5-6')).toBe('opus')
      expect(getRateLimitModelFamily('claude-sonnet-5-6')).toBe('sonnet')
      expect(getRateLimitModelFamily('claude-haiku-5-5')).toBe('haiku')
      expect(getRateLimitModelFamily('claude-fable-5-2')).toBe('fable')
      expect(getRateLimitModelFamily('us.anthropic.claude-opus-5-6-v1:0')).toBe('opus')
      expect(getRateLimitModelFamily('gemini-4-carbon')).toBeNull()
      expect(getRateLimitModelFamily('gpt-5.6')).toBeNull()
      expect(getRateLimitModelFamily('grok-4.7')).toBeNull()
    })

    it('parses Claude versions and detects upstream providers accurately', () => {
      expect(parseClaudeModelVersion('claude-opus-5-6')).toEqual({
        family: 'opus',
        major: 5,
        minor: 6
      })
      expect(parseClaudeModelVersion('claude-fable-5-2')).toEqual({
        family: 'fable',
        major: 5,
        minor: 2
      })
      expect(parseClaudeModelVersion('us.anthropic.claude-sonnet-5-6-v1:0')).toEqual({
        family: 'sonnet',
        major: 5,
        minor: 6
      })
      expect(parseClaudeModelVersion('claude-3-5-haiku-20241022')).toEqual({
        family: 'haiku',
        major: 3,
        minor: 5
      })

      expect(getModelProvider('claude-opus-5-6')).toBe('anthropic')
      expect(getModelProvider('claude-fable-5-2')).toBe('anthropic')
      expect(getModelProvider('gemini-claude-opus-5-6-thinking')).toBe('anthropic')
      expect(getModelProvider('gpt-5.6')).toBe('openai')
      expect(getModelProvider('codex-mini')).toBe('openai')
      expect(getModelProvider('gemini-4-carbon')).toBe('google')
      expect(getModelProvider('models/gemini-3.8-flash')).toBe('google')
      expect(getModelProvider('grok-4.7')).toBe('xai')
      expect(getModelProvider('xai/grok-4.7')).toBe('xai')
    })
  })

  describe('Antigravity model mappings, metadata, and thinking suffixes', () => {
    it('maps Claude 5.x, Gemini 4, and thinking-level suffixed models cleanly', () => {
      expect(normalizeAntigravityModelInput('models/gemini-4-carbon')).toBe('gemini-4-carbon')
      expect(parseAntigravityThinkingLevelSuffix('gemini-3.1-pro-preview-low')).toEqual({
        baseModel: 'gemini-3.1-pro-preview',
        level: 'low'
      })
      expect(parseAntigravityThinkingLevelSuffix('gemini-4-carbon-xhigh')).toEqual({
        baseModel: 'gemini-4-carbon',
        level: 'xhigh'
      })

      expect(mapAntigravityUpstreamModel('claude-opus-5-6')).toBe('claude-opus-5-6-thinking')
      expect(mapAntigravityUpstreamModel('gemini-claude-opus-5-6')).toBe('claude-opus-5-6-thinking')
      expect(mapAntigravityUpstreamModel('gemini-claude-sonnet-5-6')).toBe('claude-sonnet-5-6')
      expect(mapAntigravityUpstreamModel('gemini-3.1-pro-preview-low')).toBe('gemini-3.1-pro-low')
      expect(mapAntigravityUpstreamModel('gemini-3.1-pro-preview-xhigh')).toBe(
        'gemini-3.1-pro-high'
      )

      expect(getAntigravityModelAlias('claude-opus-5-6-thinking')).toBe(
        'gemini-claude-opus-5-6-thinking'
      )
      expect(getAntigravityModelAlias('claude-fable-5-2')).toBe('gemini-claude-fable-5-2')

      expect(getAntigravityModelMetadata('claude-opus-5-6')).toMatchObject({
        maxCompletionTokens: 64000,
        thinking: { min: 1024, max: 200000 }
      })
      expect(getAntigravityModelMetadata('claude-fable-5-2')).toMatchObject({
        maxCompletionTokens: 64000
      })
      expect(getAntigravityModelMetadata('gemini-4-carbon')).toMatchObject({
        name: 'models/gemini-4-carbon',
        thinking: { min: 128, max: 32768 }
      })
      expect(getAntigravityModelMetadata('gemini-3.8-flash')).toMatchObject({
        name: 'models/gemini-3.8-flash',
        thinking: { levels: ['minimal', 'low', 'medium', 'high'] }
      })

      expect(supportsAntigravityThinkingLevel('gemini-4-carbon')).toBe(true)
      expect(supportsAntigravityThinkingLevel('gemini-3.5-flash')).toBe(true)
      expect(supportsAntigravityThinkingLevel('gemini-2.5-flash')).toBe(false)
    })
  })

  describe('Grok, Gemini CLI, and Droid CLI validators', () => {
    it('supports dated snapshot suffixes for Grok 4.7/4.6/4.5 reasoning_effort', () => {
      expect(grokHelper.supportsReasoningEffort('grok-4.7-20261105')).toBe(true)
      expect(grokHelper.supportsXHighReasoningEffort('grok-4.7-2026-11-05')).toBe(true)
      expect(grokHelper.supportsXHighReasoningEffort('xai/grok-4.6-0915')).toBe(true)
      expect(grokHelper.supportsReasoningEffort('grok-4.5-20260801')).toBe(true)
      expect(grokHelper.supportsXHighReasoningEffort('grok-4.5-20260801')).toBe(false)
      expect(grokHelper.supportsReasoningEffort('grok-4')).toBe(false)

      expect(
        grokHelper.normalizeChatCompletionsBody({
          model: 'grok-4.7-20261105',
          reasoning_effort: 'x-high'
        }).reasoning_effort
      ).toBe('xhigh')
    })

    it('validates @google/gemini-cli 0.7x User-Agent strings including model suffixes and prereleases', () => {
      const makeReq = (
        ua,
        originalUrl = '/gemini/v1beta/models/gemini-4-carbon:generateContent'
      ) => ({
        headers: { 'user-agent': ua },
        originalUrl
      })

      expect(
        GeminiCliValidator.validate(
          makeReq('GeminiCLI/0.75.2/gemini-3.5-flash (linux; x64) google-api-nodejs-client/10.1.0')
        )
      ).toBe(true)
      expect(
        GeminiCliValidator.validate(
          makeReq('GeminiCLI/0.76.0-nightly.20261201.abc123/gemini-4-carbon (win32; x64)')
        )
      ).toBe(true)
      expect(GeminiCliValidator.validate(makeReq('GeminiCLI/v0.72.0 (darwin; arm64)'))).toBe(true)

      expect(GeminiCliValidator.validate(makeReq('GeminiCLI/.'))).toBe(false)
      expect(GeminiCliValidator.validate(makeReq('curl/8.7.1'))).toBe(false)
      expect(GeminiCliValidator.compareVersions('0.76.0-nightly.1', '0.75.2')).toBe(1)
    })

    it('validates Factory Droid CLI stable/prerelease UAs and x-factory-client headers', () => {
      expect(
        DroidCliValidator.validate({
          headers: { 'user-agent': 'factory-cli/0.32.1' }
        })
      ).toBe(true)
      expect(
        DroidCliValidator.validate({
          headers: { 'user-agent': 'factory-cli/1.4.0-beta.2 (darwin; arm64)' }
        })
      ).toBe(true)
      expect(
        DroidCliValidator.validate({
          headers: { 'user-agent': 'axios/1.7.0', 'x-factory-client': ['droid-desktop'] }
        })
      ).toBe(true)
      expect(
        DroidCliValidator.validate({
          headers: { 'user-agent': 'curl/8.7.1' }
        })
      ).toBe(false)
    })
  })

  describe('Pricing fallbacks & memoized hot-path lookup', () => {
    beforeEach(() => {
      pricingService.pricingData = bundledPricingData
    })

    afterEach(() => {
      pricingService.cleanup()
    })

    it('resolves non-zero, finite pricing for every model in config/models.js', () => {
      const allCatalogModels = [
        ...modelsConfig.CLAUDE_MODELS,
        ...modelsConfig.GEMINI_MODELS,
        ...modelsConfig.OPENAI_MODELS,
        ...modelsConfig.GROK_MODELS,
        ...modelsConfig.BEDROCK_MODELS
      ].map((entry) => entry.value)

      const usage = {
        input_tokens: 10000,
        output_tokens: 2000,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 5000
      }

      for (const modelId of allCatalogModels) {
        const pricing = pricingService.getModelPricing(modelId)
        expect(pricing).not.toBeNull()
        expect(pricing.input_cost_per_token).toBeGreaterThan(0)
        expect(pricing.output_cost_per_token).toBeGreaterThan(0)

        const costResult = CostCalculator.calculateCost(usage, modelId)
        expect(costResult.usingDynamicPricing).toBe(true)
        expect(costResult.costs.total).toBeGreaterThan(0)
        expect(Number.isFinite(costResult.costs.total)).toBe(true)
      }
    })

    it('applies flat 1M context pricing and Fast Mode 6x correctly to Claude 5.x models', () => {
      const usage = {
        input_tokens: 250000,
        output_tokens: 5000,
        cache_creation_input_tokens: 10000,
        cache_read_input_tokens: 20000,
        request_anthropic_beta: 'fast-mode-2026-02-01,context-1m-2025-08-07',
        speed: 'fast'
      }

      const opus56 = pricingService.calculateCost(usage, 'claude-opus-5-6[1m]')
      expect(opus56.hasPricing).toBe(true)
      expect(opus56.isLongContextRequest).toBe(false)
      // Base $5/$25 * 6x fast mode = $30/$150 per 1M tokens
      expect(opus56.pricing.input).toBeCloseTo(0.00003, 12)
      expect(opus56.pricing.output).toBeCloseTo(0.00015, 12)

      // Gemini 4 Carbon [1m] above 200K still applies tiered 200K+ pricing ($4/$18 per 1M)
      const gemini4 = pricingService.calculateCost(
        { input_tokens: 250000, output_tokens: 2000 },
        'gemini-4-carbon[1m]'
      )
      expect(gemini4.hasPricing).toBe(true)
      expect(gemini4.isLongContextRequest).toBe(true)
      expect(gemini4.pricing.input).toBeCloseTo(0.000004, 12)
      expect(gemini4.pricing.output).toBeCloseTo(0.000018, 12)
    })

    it('memoizes resolved lookups in a Map and invalidates automatically on pricingData reload', () => {
      const spy = jest.spyOn(pricingService, '_buildExactLookupCandidates')

      const first = pricingService.getModelPricing('us.anthropic.claude-opus-5-6-v1:0')
      const second = pricingService.getModelPricing('us.anthropic.claude-opus-5-6-v1:0')
      const third = pricingService.getModelPricing('us.anthropic.claude-opus-5-6-v1:0')

      expect(first).toBe(second)
      expect(second).toBe(third)
      expect(spy).toHaveBeenCalledTimes(1)

      // Also memoizes null misses
      expect(pricingService.getModelPricing('totally-unknown-xyz')).toBeNull()
      expect(pricingService.getModelPricing('totally-unknown-xyz')).toBeNull()
      expect(spy).toHaveBeenCalledTimes(2)

      // Reassigning pricingData clears the memoization cache
      pricingService.pricingData = {
        ...bundledPricingData,
        'totally-unknown-xyz': {
          input_cost_per_token: 0.000009,
          output_cost_per_token: 0.000018,
          litellm_provider: 'custom'
        }
      }
      expect(pricingService.getModelPricing('totally-unknown-xyz')?.input_cost_per_token).toBe(
        0.000009
      )

      spy.mockRestore()
    })

    it('falls back to accurate static tier pricing when pricingService is uninitialized', () => {
      pricingService.pricingData = null

      const opus = CostCalculator.calculateCost(
        { input_tokens: 1000000, output_tokens: 1000000 },
        'claude-opus-5-6'
      )
      expect(opus.usingDynamicPricing).toBe(false)
      expect(opus.pricing.input).toBe(5)
      expect(opus.pricing.output).toBe(25)
      expect(opus.debug.pricingSource).toBe('static')
      expect(opus.debug.usedFallbackPricing).toBe(false)

      const gptPro = CostCalculator.calculateCost(
        { input_tokens: 1000000, output_tokens: 1000000 },
        'gpt-5.4-pro'
      )
      expect(gptPro.pricing.input).toBe(21)
      expect(gptPro.pricing.output).toBe(168)

      const grok = CostCalculator.calculateCost(
        { input_tokens: 1000000, output_tokens: 1000000 },
        'xai/grok-4.7-latest'
      )
      expect(grok.pricing.input).toBe(3)
      expect(grok.pricing.output).toBe(15)

      const unknown = CostCalculator.calculateCost(
        { input_tokens: 1000000, output_tokens: 1000000 },
        'mystery-custom-llm'
      )
      expect(unknown.debug.pricingSource).toBe('unknown-fallback')
      expect(unknown.debug.usedFallbackPricing).toBe(true)
    })
  })
})
