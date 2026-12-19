jest.mock('../config/config', () => ({ session: { renewalThresholdMinutes: 0 } }))
jest.mock('../src/services/account/openaiAccountService', () => ({
  getAccount: jest.fn(),
  recordUsage: jest.fn(),
  isTokenExpired: (candidate) => Date.parse(candidate.expiresAt) < Date.now(),
  refreshAccountToken: jest.fn(),
  setAccountRateLimited: jest.fn()
}))
jest.mock('../src/services/account/openaiResponsesAccountService', () => ({
  getAccount: jest.fn(),
  recordUsage: jest.fn(),
  checkAndClearRateLimit: jest.fn()
}))
jest.mock('../src/services/accountGroupService', () => ({
  getGroup: jest.fn(),
  getGroupMembers: jest.fn()
}))
jest.mock('../src/models/redis', () => ({
  getClientSafe: jest.fn(),
  getAllIdsByIndex: jest.fn(),
  getDateStringInTimezone: () => '2026-01-01'
}))
jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}))

const redis = require('../src/models/redis')
const oauth = require('../src/services/account/openaiAccountService')
const responses = require('../src/services/account/openaiResponsesAccountService')
const groups = require('../src/services/accountGroupService')
const scheduler = require('../src/services/scheduler/unifiedOpenAIScheduler')

const active = { isActive: 'true', status: 'active', schedulable: 'true' }
const past = '2020-01-01T00:00:00Z'
const future = '2099-01-01T00:00:00Z'

function pool(oauthRecords, responseRecords = [], ttl = {}) {
  const rows = new Map()
  for (const entry of oauthRecords) {
    rows.set(`openai:account:${entry.id}`, { ...active, ...entry })
  }
  for (const entry of responseRecords) {
    rows.set(`openai_responses_account:${entry.id}`, { ...active, ...entry })
  }
  redis.getAllIdsByIndex.mockImplementation(async (key) =>
    (key.startsWith('openai:') ? oauthRecords : responseRecords).map((row) => row.id)
  )
  const calls = { projections: [], ttl: [], batchSizes: [] }
  const client = {
    pipeline: jest.fn(() => {
      const results = []
      return {
        hmget: (key, ...fields) => {
          calls.projections.push(fields)
          results.push([null, fields.map((field) => rows.get(key)?.[field] ?? null)])
        },
        ttl: (key) => {
          calls.ttl.push(key)
          results.push([null, ttl[key] ?? -2])
        },
        exec: async () => {
          calls.batchSizes.push(results.length)
          return results
        }
      }
    }),
    get: jest.fn(),
    del: jest.fn(),
    ttl: jest.fn(),
    setex: jest.fn()
  }
  redis.getClientSafe.mockReturnValue(client)
  return { rows, client, calls }
}

beforeEach(() => jest.clearAllMocks())

test('512 candidates use two bounded pipeline flushes with no credentials, per-account reads or decrypts', async () => {
  const { calls } = pool(
    Array.from({ length: 511 }, (_, i) => ({ id: `id-${i}`, priority: '30' })),
    [{ id: 'winner', priority: '1' }]
  )
  await expect(scheduler.selectAccountForApiKey({})).resolves.toEqual({
    accountId: 'winner',
    accountType: 'openai-responses'
  })
  expect(calls.batchSizes).toEqual([512, 512])
  expect(calls.projections).toHaveLength(512)
  expect(calls.ttl).toHaveLength(512)
  const fields = new Set(calls.projections.flat())
  for (const sensitive of ['apiKey', 'accessToken', 'refreshToken', 'openaiOauth', 'idToken']) {
    expect(fields.has(sensitive)).toBe(false)
  }
  expect(oauth.getAccount).not.toHaveBeenCalled()
  expect(responses.getAccount).not.toHaveBeenCalled()
  expect(responses.recordUsage).toHaveBeenCalledWith('winner', 0)
})

test('pool filters disabled, scoped, stale, cooled-down, model-limited and quota-limited accounts on every request', async () => {
  const { rows } = pool(
    [
      { id: 'off', isActive: 'false' },
      { id: 'suspended', schedulable: 'false' },
      { id: 'bad', status: 'unauthorized' },
      { id: 'assigned', accountType: 'dedicated' },
      { id: 'model', supportedModels: '["gpt-5.4"]' },
      { id: 'cooldown' },
      { id: 'expired', subscriptionExpiresAt: past },
      { id: 'limited', rateLimitStatus: 'limited', rateLimitResetAt: future },
      { id: 'older', lastUsedAt: past },
      { id: 'newer', lastUsedAt: future }
    ],
    [{ id: 'quota', dailyQuota: '1', dailyUsage: '1', lastResetDate: '2026-01-01' }],
    { 'temp_unavailable:openai:cooldown': 60 }
  )
  await expect(scheduler.selectAccountForApiKey({}, null, 'gpt-5')).resolves.toMatchObject({
    accountId: 'older'
  })
  rows.get('openai:account:older').isActive = 'false'
  await expect(scheduler.selectAccountForApiKey({}, null, 'gpt-5')).resolves.toMatchObject({
    accountId: 'newer'
  })
  expect(oauth.getAccount).not.toHaveBeenCalled()
})

test('prioritizes group scope and uses the right rate-limit state for Responses accounts', async () => {
  const { calls } = pool(
    [{ id: 'outside', priority: '1' }],
    [
      {
        id: 'blocked',
        accountType: 'dedicated',
        rateLimitStatus: 'limited',
        rateLimitResetAt: future
      },
      {
        id: 'restored',
        accountType: 'dedicated',
        schedulable: 'false',
        rateLimitStatus: 'limited',
        rateLimitResetAt: past
      }
    ]
  )
  groups.getGroup.mockResolvedValue({ name: 'one', platform: 'openai' })
  groups.getGroupMembers.mockResolvedValue(['blocked', 'restored'])
  responses.checkAndClearRateLimit.mockResolvedValue(true)
  await expect(scheduler.selectAccountForApiKey({ openaiAccountId: 'group:one' })).resolves.toEqual(
    { accountId: 'restored', accountType: 'openai-responses' }
  )
  expect(responses.checkAndClearRateLimit).toHaveBeenCalledTimes(1)
  expect(responses.checkAndClearRateLimit).toHaveBeenCalledWith('restored')
  expect(oauth.getAccount).not.toHaveBeenCalled()
  expect(redis.getAllIdsByIndex).not.toHaveBeenCalled()
  expect(calls.batchSizes).toEqual([8])
})

test('validates a sticky ID in one pipeline and rejects stale mappings from other account scopes', async () => {
  const { client, rows } = pool([{ id: 'bound' }, { id: 'shared' }])
  client.get.mockResolvedValue(JSON.stringify({ accountId: 'bound', accountType: 'openai' }))
  await expect(scheduler.selectAccountForApiKey({}, 'session')).resolves.toMatchObject({
    accountId: 'bound'
  })
  expect(client.pipeline).toHaveBeenCalledTimes(1)
  expect(client.ttl).not.toHaveBeenCalled()
  expect(redis.getAllIdsByIndex).not.toHaveBeenCalled()
  rows.get('openai:account:bound').accountType = 'dedicated'
  await expect(scheduler.selectAccountForApiKey({}, 'session')).resolves.toMatchObject({
    accountId: 'shared'
  })
  expect(client.del).toHaveBeenCalledWith('unified_openai_session_mapping:session')
  expect(client.setex).toHaveBeenCalledTimes(1)
})

test('dedicated accounts fail closed and do not silently enter the shared pool', async () => {
  pool(
    [{ id: 'disabled', isActive: 'false' }, { id: 'shared' }],
    [{ id: 'blocked', rateLimitStatus: 'limited', rateLimitResetAt: future }]
  )
  await expect(
    scheduler.selectAccountForApiKey({ openaiAccountId: 'disabled' })
  ).rejects.toMatchObject({ statusCode: 403 })
  await expect(
    scheduler.selectAccountForApiKey({ openaiAccountId: 'responses:blocked' })
  ).rejects.toMatchObject({ statusCode: 429 })
  await expect(
    scheduler.selectAccountForApiKey({ openaiAccountId: 'absent' })
  ).rejects.toMatchObject({ statusCode: 404 })
  expect(redis.getAllIdsByIndex).not.toHaveBeenCalled()
})

test('refreshes only ranked candidates that need it, falls through on failure', async () => {
  pool([
    { id: 'a', priority: 1, expiresAt: past },
    { id: 'b', priority: 2, expiresAt: future },
    { id: 'c', priority: 3, expiresAt: past }
  ])
  oauth.refreshAccountToken.mockRejectedValueOnce(new Error('expired'))
  await expect(scheduler.selectAccountForApiKey({})).resolves.toMatchObject({ accountId: 'b' })
  expect(oauth.refreshAccountToken).toHaveBeenCalledTimes(1)
  expect(oauth.refreshAccountToken).toHaveBeenCalledWith('a')
})
