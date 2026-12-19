// REDIS_SERVER_BIN points at a local redis-server binary. This test starts a
// disposable, authenticated server and never connects to the application DB.
const integration = process.env.REDIS_SERVER_BIN ? test : test.skip

jest.mock('../config/config', () => ({ session: {} }))
jest.mock('../src/models/redis', () => ({
  getClientSafe: jest.fn(),
  getDateStringInTimezone: () => '2026-01-01'
}))
jest.mock('../src/utils/logger', () => ({
  warn: jest.fn(),
  info: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}))

integration(
  'concurrent Redis increments preserve quota, status and account deletion',
  async () => {
    const { startRedis } = require('../scripts/bench-redis')
    const redis = require('../src/models/redis')
    const schedulingData = require('../src/services/account/openaiSchedulingData')
    // Avoid installing the account-service periodic cache-cleanup timer.
    const timer = jest.spyOn(global, 'setInterval').mockImplementation(() => ({}))
    let responses
    try {
      responses = require('../src/services/account/openaiResponsesAccountService')
    } finally {
      timer.mockRestore()
    }
    const { client, stop } = await startRedis()
    redis.getClientSafe.mockReturnValue(client)
    const key = 'openai_responses_account:acc'
    const oauthKey = 'openai:account:oauth'
    try {
      await client.hset(key, {
        id: 'acc',
        dailyQuota: '5',
        dailyUsage: '100',
        lastResetDate: '2025-12-31',
        status: 'active'
      })
      await client.hset(oauthKey, 'id', 'oauth')
      await Promise.all(
        Array.from({ length: 100 }, () =>
          Promise.all([
            responses.updateAccountUsage('acc', 7),
            responses.updateUsageQuota('acc', 0.125),
            schedulingData.updateUsage('oauth', 'openai', 5)
          ])
        )
      )
      expect(await client.hgetall(key)).toMatchObject({
        status: 'quotaExceeded',
        dailyUsage: '12.5',
        totalUsedTokens: '700',
        lastResetDate: '2026-01-01'
      })
      expect(await client.hget(oauthKey, 'totalUsage')).toBe('500')
      await client.hset(key, 'lastResetDate', '2025-12-31')
      await responses.updateUsageQuota('acc', 0.5)
      expect(await client.hgetall(key)).toMatchObject({ dailyUsage: '0.5', status: 'active' })
      await client.hset(key, 'status', 'unauthorized')
      await responses.updateUsageQuota('acc', 10)
      expect(await client.hget(key, 'status')).toBe('unauthorized')
      await client.del(key, oauthKey)
      await responses.updateUsageQuota('acc', 1)
      await responses.updateAccountUsage('acc', 100)
      await schedulingData.updateUsage('oauth', 'openai', 100)
      expect(await client.exists(key, oauthKey)).toBe(0)
    } finally {
      await stop()
    }
  },
  20000
)
