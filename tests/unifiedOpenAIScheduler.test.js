jest.mock('../src/services/account/openaiAccountService', () => ({
  getAllAccounts: jest.fn(),
  getAccount: jest.fn(),
  isTokenExpired: jest.fn(() => false),
  recordUsage: jest.fn(),
  setAccountRateLimited: jest.fn(),
  markAccountUnauthorized: jest.fn()
}))

jest.mock('../src/services/account/openaiResponsesAccountService', () => ({
  getAllAccounts: jest.fn(),
  getAccount: jest.fn(),
  isSubscriptionExpired: jest.fn(() => false),
  recordUsage: jest.fn(),
  markAccountRateLimited: jest.fn(),
  markAccountUnauthorized: jest.fn(),
  updateAccount: jest.fn()
}))

jest.mock('../src/services/accountGroupService', () => ({
  getGroup: jest.fn(),
  getGroupMembers: jest.fn()
}))

const mockRedisClient = {
  get: jest.fn(),
  setex: jest.fn(),
  del: jest.fn(),
  ttl: jest.fn(),
  expire: jest.fn()
}

jest.mock('../src/models/redis', () => ({
  getClientSafe: jest.fn(() => mockRedisClient),
  batchIsTempUnavailable: jest.fn(async (ids) => {
    const map = new Map()
    ids.forEach((id) => map.set(id, false))
    return map
  })
}))

jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn()
}))

jest.mock('../src/utils/commonHelper', () => ({
  isSchedulable: jest.fn((value) => value !== false && value !== 'false'),
  sortAccountsByPriority: jest.fn((accounts) =>
    [...accounts].sort((a, b) => (a.priority || 50) - (b.priority || 50))
  )
}))

jest.mock('../src/utils/upstreamErrorHelper', () => ({
  isTempUnavailable: jest.fn().mockResolvedValue(false)
}))

const openaiAccountService = require('../src/services/account/openaiAccountService')
const openaiResponsesAccountService = require('../src/services/account/openaiResponsesAccountService')
const redis = require('../src/models/redis')
const unifiedOpenAIScheduler = require('../src/services/scheduler/unifiedOpenAIScheduler')

describe('UnifiedOpenAIScheduler', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('supported account types (strictly openai & openai-responses)', () => {
    it('supports only openai and openai-responses and rejects legacy azure-openai types', async () => {
      expect(Array.from(unifiedOpenAIScheduler.SUPPORTED_ACCOUNT_TYPES)).toEqual([
        'openai',
        'openai-responses'
      ])

      expect(await unifiedOpenAIScheduler._isAccountAvailable('az-1', 'azure-openai')).toBe(false)
      expect(
        await unifiedOpenAIScheduler.markAccountRateLimited('az-1', 'azure-openai', 'hash-1', 60)
      ).toEqual({ success: false })
      expect(
        await unifiedOpenAIScheduler.markAccountUnauthorized('az-1', 'azure-openai', 'hash-1')
      ).toEqual({ success: false })
      expect(mockRedisClient.del).not.toHaveBeenCalled()
    })

    it('evicts stale sticky session pointing to unsupported accountType and selects from openai / openai-responses pool using batched temp-unavailable checks', async () => {
      mockRedisClient.get.mockResolvedValueOnce(
        JSON.stringify({ accountId: 'legacy-az-1', accountType: 'azure-openai' })
      )

      openaiAccountService.getAllAccounts.mockResolvedValue([
        {
          id: 'oa-1',
          name: 'Codex-OAuth-1',
          isActive: true,
          status: 'active',
          accountType: 'shared',
          schedulable: true,
          priority: 20,
          supportedModels: ['gpt-5.6'],
          rateLimitStatus: { status: 'normal', isRateLimited: false }
        }
      ])
      openaiResponsesAccountService.getAllAccounts.mockResolvedValue([
        {
          id: 'resp-1',
          name: 'Responses-1',
          isActive: true,
          status: 'active',
          accountType: 'shared',
          schedulable: true,
          priority: 30,
          rateLimitStatus: { status: 'normal', isRateLimited: false }
        }
      ])

      const selected = await unifiedOpenAIScheduler.selectAccountForApiKey(
        { id: 'key-1', name: 'TestKey' },
        'session-hash-1',
        'gpt-5.6'
      )

      expect(mockRedisClient.del).toHaveBeenCalledWith(
        'unified_openai_session_mapping:session-hash-1'
      )
      expect(redis.batchIsTempUnavailable).toHaveBeenCalledTimes(2)
      expect(selected).toEqual({
        accountId: 'oa-1',
        accountType: 'openai'
      })
    })
  })

  describe('markAccountRateLimited', () => {
    it('does not disable scheduling again when OpenAI-Responses auto protection is disabled', async () => {
      openaiResponsesAccountService.getAccount.mockResolvedValue({
        id: 'account-1',
        disableAutoProtection: 'true'
      })

      await unifiedOpenAIScheduler.markAccountRateLimited(
        'account-1',
        'openai-responses',
        null,
        120
      )

      expect(openaiResponsesAccountService.markAccountRateLimited).toHaveBeenCalledWith(
        'account-1',
        2
      )
      expect(openaiResponsesAccountService.updateAccount).not.toHaveBeenCalled()
    })

    it('keeps disabling scheduling for protected OpenAI-Responses accounts', async () => {
      openaiResponsesAccountService.getAccount.mockResolvedValue({
        id: 'account-1',
        disableAutoProtection: 'false'
      })

      await unifiedOpenAIScheduler.markAccountRateLimited(
        'account-1',
        'openai-responses',
        null,
        120
      )

      expect(openaiResponsesAccountService.updateAccount).toHaveBeenCalledWith(
        'account-1',
        expect.objectContaining({
          schedulable: 'false'
        })
      )
    })
  })
})
