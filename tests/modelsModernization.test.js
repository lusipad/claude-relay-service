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
const { CLIENT_IDS } = require('../src/validators/clientDefinitions')
const ClientValidator = require('../src/validators/clientValidator')
const ClaudeCodeValidator = require('../src/validators/clients/claudeCodeValidator')
const CodexCliValidator = require('../src/validators/clients/codexCliValidator')
const pricingService = require('../src/services/pricingService')
const CostCalculator = require('../src/utils/costCalculator')

const fallbackPricingPath = path.join(
  process.cwd(),
  'resources',
  'model-pricing',
  'model_prices_and_context_window.json'
)
const bundledPricingData = JSON.parse(fs.readFileSync(fallbackPricingPath, 'utf8'))

describe('Late-2026 Models & Protocol Validators Suite', () => {
  describe('modelService catalog & indexed lookup', () => {
    it('supports Claude 5.x/4.x and GPT-6.x/5.x/Codex models while rejecting pruned providers', () => {
      const expectedByProvider = {
        anthropic: [
          'claude-opus-5-6',
          'claude-sonnet-5-6',
          'claude-fable-5-2',
          'claude-mythos-5-2',
          'claude-opus-5-5',
          'claude-sonnet-5-5',
          'claude-haiku-5-5',
          'claude-opus-4-8',
          'claude-opus-4-7',
          'claude-opus-4-6',
          'claude-sonnet-4-6'
        ],
        openai: [
          'gpt-6.3-astra',
          'gpt-6.2-astra',
          'gpt-6.2-sol',
          'gpt-6.1-terra',
          'gpt-6-luna',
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
        ]
      }

      for (const [provider, ids] of Object.entries(expectedByProvider)) {
        for (const id of ids) {
          expect(modelService.isModelSupported(id)).toBe(true)
          expect(modelService.getModelProvider(id)).toBe(provider)
        }
      }

      expect(modelService.isModelSupported('gemini-4-carbon')).toBe(false)
      expect(modelService.isModelSupported('grok-4.7')).toBe(false)
      expect(modelService.isModelSupported('')).toBe(false)
      expect(modelService.getModelProvider('nonexistent-model')).toBeNull()
    })
  })

  describe('modelHelper classification & version parsing', () => {
    it('accurately identifies Opus 4.5+ and 5.x across Anthropic and [1m] formats', () => {
      expect(isOpus45OrNewer('claude-opus-5-6')).toBe(true)
      expect(isOpus45OrNewer('claude-opus-5-5')).toBe(true)
      expect(isOpus45OrNewer('claude-opus-5.6')).toBe(true)
      expect(isOpus45OrNewer('claude-opus-4-6')).toBe(true)
      expect(isOpus45OrNewer('claude-opus-4-5-20251101')).toBe(true)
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
      expect(isClaudeFamilyModel('gpt-5.6')).toBe(false)
      expect(isClaudeFamilyModel('gemini-4-carbon')).toBe(false)
      expect(isClaudeFamilyModel('grok-4.7')).toBe(false)

      expect(getRateLimitModelFamily('claude-opus-5-6')).toBe('opus')
      expect(getRateLimitModelFamily('claude-sonnet-5-6')).toBe('sonnet')
      expect(getRateLimitModelFamily('claude-haiku-5-5')).toBe('haiku')
      expect(getRateLimitModelFamily('claude-fable-5-2')).toBe('fable')
      expect(getRateLimitModelFamily('gemini-4-carbon')).toBeNull()
      expect(getRateLimitModelFamily('gpt-5.6')).toBeNull()
      expect(getRateLimitModelFamily('grok-4.7')).toBeNull()
    })

    it('parses Claude versions and scopes getModelProvider strictly to anthropic and openai', () => {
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
      expect(parseClaudeModelVersion('claude-3-5-haiku-20241022')).toEqual({
        family: 'haiku',
        major: 3,
        minor: 5
      })

      expect(getModelProvider('claude-opus-5-6')).toBe('anthropic')
      expect(getModelProvider('claude-fable-5-2')).toBe('anthropic')
      expect(getModelProvider('gpt-5.6')).toBe('openai')
      expect(getModelProvider('codex-mini')).toBe('openai')
      expect(getModelProvider('gemini-4-carbon')).toBeNull()
      expect(getModelProvider('grok-4.7')).toBeNull()
    })
  })

  describe('Pure protocol/header client validators (Claude Code & Codex CLI)', () => {
    it('registers only claude_code and codex_cli in ClientValidator', () => {
      expect(CLIENT_IDS).toEqual({
        CLAUDE_CODE: 'claude_code',
        CODEX_CLI: 'codex_cli'
      })
      expect(ClientValidator.getSupportedClients()).toEqual(['claude_code', 'codex_cli'])
      expect(ClientValidator.getAvailableClients().map((c) => c.id)).toEqual([
        'claude_code',
        'codex_cli'
      ])
    })

    it('validates Claude Code via pure protocol headers without system-prompt scanning', () => {
      expect(
        ClaudeCodeValidator.validate({
          path: '/api/v1/messages',
          headers: {
            'user-agent': 'claude-cli/2.1.22 (external, cli)',
            'anthropic-version': '2023-06-01'
          },
          body: { model: 'claude-sonnet-5-6', messages: [{ role: 'user', content: 'hi' }] }
        })
      ).toBe(true)

      expect(
        ClaudeCodeValidator.validate({
          path: '/claude/v1/messages',
          headers: {
            'user-agent': 'claude-code/1.0.12',
            'anthropic-beta': 'claude-code-20250219'
          },
          body: {}
        })
      ).toBe(true)

      expect(
        ClaudeCodeValidator.validate({
          path: '/api/v1/messages/count_tokens',
          headers: {
            'user-agent': 'node-fetch',
            'x-app': 'cli-bg'
          }
        })
      ).toBe(true)

      // Rejects /v1/messages when missing both anthropic-version and anthropic-beta
      expect(
        ClaudeCodeValidator.validate({
          path: '/api/v1/messages',
          headers: {
            'user-agent': 'claude-cli/2.1.22'
          }
        })
      ).toBe(false)

      // Rejects non-Claude endpoints and generic User-Agents
      expect(
        ClaudeCodeValidator.validate({
          path: '/openai/v1/responses',
          headers: {
            'user-agent': 'claude-cli/2.1.22',
            'anthropic-version': '2023-06-01'
          }
        })
      ).toBe(false)
      expect(
        ClaudeCodeValidator.validate({
          path: '/api/v1/messages',
          headers: {
            'user-agent': 'curl/8.7.1',
            'anthropic-version': '2023-06-01'
          }
        })
      ).toBe(false)
    })

    it('validates Codex CLI/Desktop/SDK via pure protocol headers without prompt or model locks', () => {
      expect(
        CodexCliValidator.validate({
          path: '/openai/v1/responses',
          headers: {
            'user-agent': 'codex_cli_rs/0.144.5 (Windows 11; x86_64)',
            originator: 'codex_cli_rs',
            session_id: '0195f7c0-6e8b-7a12-9d3e-123456789abc'
          },
          body: { model: 'gpt-5.6', instructions: 'Custom instructions' }
        })
      ).toBe(true)

      // Allows Codex Desktop / web-gateway without originator header
      expect(
        CodexCliValidator.validate({
          path: '/api/v1/responses/compact',
          headers: {
            'user-agent': 'Codex Desktop/web-gateway (macOS; arm64)'
          },
          body: { model: 'gpt-5.4-pro' }
        })
      ).toBe(true)

      // Allows @openai/codex SDK without originator
      expect(
        CodexCliValidator.validate({
          path: '/v1/responses',
          headers: {
            'user-agent': '@openai/codex/0.144.0'
          }
        })
      ).toBe(true)

      // Rejects incompatible originator, short session_id, wrong path, or generic UA
      expect(
        CodexCliValidator.validate({
          path: '/openai/v1/responses',
          headers: {
            'user-agent': 'codex_cli_rs/0.144.5',
            originator: 'codex_vscode'
          }
        })
      ).toBe(false)
      expect(
        CodexCliValidator.validate({
          path: '/openai/v1/responses',
          headers: {
            'user-agent': 'codex_cli_rs/0.144.5',
            originator: 'codex_cli_rs',
            session_id: 'too-short'
          }
        })
      ).toBe(false)
      expect(
        CodexCliValidator.validate({
          path: '/api/v1/messages',
          headers: {
            'user-agent': 'codex_cli_rs/0.144.5',
            originator: 'codex_cli_rs'
          }
        })
      ).toBe(false)
      expect(
        CodexCliValidator.validate({
          path: '/openai/v1/responses',
          headers: { 'user-agent': 'curl/8.7.1' }
        })
      ).toBe(false)
      expect(CodexCliValidator.compareVersions('0.145.0-alpha.1', '0.144.5')).toBe(1)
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
      const allCatalogModels = [...modelsConfig.CLAUDE_MODELS, ...modelsConfig.OPENAI_MODELS].map(
        (entry) => entry.value
      )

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

    it('applies flat 1M context pricing and Fast Mode 6x to Claude models and 2x priority tier to OpenAI models', () => {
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
      // Base $4/$20 * 6x fast mode = $24/$120 per 1M tokens
      expect(opus56.pricing.input).toBeCloseTo(0.000024, 12)
      expect(opus56.pricing.output).toBeCloseTo(0.00012, 12)

      // Claude Sonnet 4.5 [1m] above 200K also uses flat official pricing ($3/$15 per 1M)
      const sonnet45 = pricingService.calculateCost(
        { input_tokens: 250000, output_tokens: 2000 },
        'claude-sonnet-4-5-20250929[1m]'
      )
      expect(sonnet45.hasPricing).toBe(true)
      expect(sonnet45.isLongContextRequest).toBe(false)
      expect(sonnet45.pricing.input).toBeCloseTo(0.000003, 12)
      expect(sonnet45.pricing.output).toBeCloseTo(0.000015, 12)

      // OpenAI GPT-6.2 Sol priority serviceTier applies 2x pricing ($4/$20 vs standard $2/$10 per 1M)
      const gpt6Priority = CostCalculator.calculateCost(
        { input_tokens: 1000000, output_tokens: 1000000 },
        'gpt-6.2-sol',
        'priority'
      )
      expect(gpt6Priority.costs.input).toBeCloseTo(4, 6)
      expect(gpt6Priority.costs.output).toBeCloseTo(20, 6)

      // OpenAI GPT-5.6 priority serviceTier applies 2x pricing ($10/$60 vs standard $5/$30 per 1M)
      const gptPriority = CostCalculator.calculateCost(
        { input_tokens: 1000000, output_tokens: 1000000 },
        'gpt-5.6',
        'priority'
      )
      expect(gptPriority.costs.input).toBeCloseTo(10, 6)
      expect(gptPriority.costs.output).toBeCloseTo(60, 6)
    })

    it('memoizes resolved lookups in a Map and invalidates automatically on pricingData reload', () => {
      const spy = jest.spyOn(pricingService, '_buildExactLookupCandidates')

      const first = pricingService.getModelPricing('claude-opus-5-6-20261221')
      const second = pricingService.getModelPricing('claude-opus-5-6-20261221')
      const third = pricingService.getModelPricing('claude-opus-5-6-20261221')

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
      expect(opus.pricing.input).toBe(4)
      expect(opus.pricing.output).toBe(20)
      expect(opus.debug.pricingSource).toBe('static')
      expect(opus.debug.usedFallbackPricing).toBe(false)

      const gpt6Luna = CostCalculator.calculateCost(
        { input_tokens: 1000000, output_tokens: 1000000 },
        'gpt-6-luna'
      )
      expect(gpt6Luna.pricing.input).toBe(0.1)
      expect(gpt6Luna.pricing.output).toBe(0.5)
      expect(gpt6Luna.debug.pricingSource).toBe('static')

      const gpt6Astra = CostCalculator.calculateCost(
        { input_tokens: 1000000, output_tokens: 1000000 },
        'gpt-6.3-astra'
      )
      expect(gpt6Astra.pricing.input).toBe(8)
      expect(gpt6Astra.pricing.output).toBe(40)
      expect(gpt6Astra.debug.pricingSource).toBe('static')

      const gptPro = CostCalculator.calculateCost(
        { input_tokens: 1000000, output_tokens: 1000000 },
        'gpt-5.4-pro'
      )
      expect(gptPro.pricing.input).toBe(30)
      expect(gptPro.pricing.output).toBe(180)

      const unknown = CostCalculator.calculateCost(
        { input_tokens: 1000000, output_tokens: 1000000 },
        'mystery-custom-llm'
      )
      expect(unknown.debug.pricingSource).toBe('unknown-fallback')
      expect(unknown.debug.usedFallbackPricing).toBe(true)
    })
  })
})
