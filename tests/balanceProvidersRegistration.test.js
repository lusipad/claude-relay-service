jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}))
jest.mock('../src/utils/tokenRefreshLogger', () => ({}))

// The account service installs a periodic cache cleanup at import time.
jest.useFakeTimers()
const { AccountBalanceService } = require('../src/services/account/accountBalanceService')
const { registerAllProviders } = require('../src/services/balanceProviders')
const claudeAccountService = require('../src/services/account/claudeAccountService')

afterAll(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

test('the production balance registry loads all four providers and delegates Claude OAuth usage', async () => {
  const service = new AccountBalanceService()
  registerAllProviders(service)
  expect([...service.providers.keys()].sort()).toEqual([
    'claude',
    'claude-console',
    'openai',
    'openai-responses'
  ])
  for (const [platform, provider] of service.providers) {
    expect(provider.platform).toBe(platform)
  }

  const usage = { five_hour: { utilization: 12 } }
  const fetchUsage = jest.spyOn(claudeAccountService, 'fetchOAuthUsage').mockResolvedValue(usage)
  const result = await service.providers.get('claude').queryBalance({ id: 'test-account' })
  expect(fetchUsage).toHaveBeenCalledWith('test-account')
  expect(result).toMatchObject({ queryMethod: 'api', rawData: usage })
})
