const { CLAUDE_MODELS } = require('../config/models')

describe('models config', () => {
  it('places Claude Sonnet 4.6 as the second Claude model option', () => {
    expect(CLAUDE_MODELS[1]).toEqual({
      value: 'claude-sonnet-4-6',
      label: 'Claude Sonnet 4.6'
    })
  })
})

jest.mock('../src/utils/logger', () => ({ success: jest.fn(), debug: jest.fn() }))
const models = require('../config/models')
const modelService = require('../src/services/modelService')

it('uses one catalog for the API and admin and exposes only the four supported account types', () => {
  expect(Object.keys(models.PLATFORM_TEST_MODELS).sort()).toEqual([
    'claude',
    'claude-console',
    'openai',
    'openai-responses'
  ])
  const apiIds = modelService.getAllModels().map(({ id }) => id)
  expect([...apiIds].sort()).toEqual(
    models
      .getAllModels()
      .map(({ value }) => value)
      .sort()
  )
  expect(modelService.getStatus().providers).toEqual(['claude', 'openai'])
  expect(models.getModelsByService('gemini')).toEqual([])
  expect(models.getModelsByService('constructor')).toEqual([])
  for (const model of apiIds) {
    expect(modelService.isModelSupported(model)).toBe(true)
    expect(modelService.detectBackendFromModel(model)).toBe(
      modelService.getModelProvider(model) === 'openai' ? 'openai' : 'claude'
    )
  }
})

it('keeps restrictions and per-user filtering request-local', () => {
  const providers = { anthropic: true }
  const hidden = 'claude-sonnet-4-6'
  const restricted = modelService.getVisibleModels(
    { enableModelRestriction: true, restrictedModels: [hidden.toUpperCase()] },
    providers
  )
  expect(restricted.find(({ id }) => id === hidden)).toBeUndefined()
  expect(modelService.getVisibleModels({}, providers).find(({ id }) => id === hidden)).toBeDefined()
  expect(modelService.getModelProvider('gemini-2.5-pro')).toBeNull()
})
