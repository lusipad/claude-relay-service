// REDIS_SERVER_BIN=/path/to/redis-server npx jest --runInBand tests/authFastPath.test.js
const { EventEmitter } = require('events')
const { startRedis } = require('../scripts/bench-redis')

jest.mock('../config/config', () => ({
  security: { apiKeyPrefix: 'cr_', encryptionKey: 'test' },
  system: { timezoneOffset: 8 }
}))
jest.mock('../src/utils/logger', () => ({
  info: jest.fn(),
  debug: jest.fn(),
  api: jest.fn(),
  database: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  security: jest.fn()
}))
jest.mock('../src/services/claudeRelayConfigService', () => ({}))
jest.mock('../src/services/userService', () => ({ getUserById: jest.fn() }))
jest.mock('../src/services/requestDetailService', () => ({ captureRequestDetail: jest.fn() }))
jest.mock('../src/services/billingEventPublisher', () => ({ publishBillingEvent: jest.fn() }))
jest.mock('../src/utils/costCalculator', () => ({ calculateCost: () => ({ costs: { total: 2 } }) }))

const { authenticateApiKey, requestLogger } = require('../src/middleware/auth')
const redis = require('../src/models/redis')
const store = require('../src/models/apiKeyHotPath')
const service = require('../src/services/apiKeyService')
const serviceRates = require('../src/services/serviceRatesService')
const userService = require('../src/services/userService')
const logger = require('../src/utils/logger')
const { publishBillingEvent } = require('../src/services/billingEventPublisher')

afterEach(() => {
  jest.clearAllMocks()
  jest.restoreAllMocks()
})

test('access log keeps correlation and length without reading request/response bodies or query', () => {
  const req = {
    originalUrl: '/openai/responses?key=private',
    method: 'POST',
    get: (key) => (key === 'Content-Length' ? '524288' : 'agent'),
    get body() {
      throw new Error('must not inspect body')
    }
  }
  const json = jest.fn()
  const res = Object.assign(new EventEmitter(), {
    json,
    statusCode: 200,
    setHeader: jest.fn(),
    get: () => '100'
  })
  requestLogger(req, res, () => {})
  expect(res.json).toBe(json)
  res.json({ secret: 'private' })
  res.emit('finish')
  expect(res.setHeader).toHaveBeenCalledWith('X-Request-ID', req.requestId)
  expect(logger.info).toHaveBeenCalledWith(
    expect.stringContaining('/openai/responses'),
    expect.objectContaining({ requestId: req.requestId, requestBytes: '524288' })
  )
  expect(JSON.stringify(logger.info.mock.calls)).not.toContain('private')
})

test('a key with no quota skips cost reads, and user suspension or key revocation takes effect immediately', async () => {
  const key = { id: 'k', userId: 'u', isActive: 'true', permissions: '["openai"]' }
  const lookup = jest.spyOn(redis, 'findApiKeyByHash').mockResolvedValue(key)
  const quota = jest.spyOn(store, 'getQuotaCosts')
  userService.getUserById
    .mockResolvedValueOnce({ isActive: true })
    .mockResolvedValueOnce({ isActive: false })
  const validate = () => service.validateApiKey('cr_test_key')
  await expect(validate()).resolves.toMatchObject({
    valid: true,
    keyData: { permissions: ['openai'] }
  })
  await expect(validate()).resolves.toMatchObject({
    valid: false,
    error: 'User account is disabled'
  })
  lookup.mockResolvedValueOnce(null)
  await expect(validate()).resolves.toMatchObject({ valid: false, error: 'API key not found' })
  expect(lookup).toHaveBeenCalledTimes(3)
  expect(quota).not.toHaveBeenCalled()
})

test.each(['claude', 'codex'])(
  '%s billing reuses a single field lookup and preserves rated and real costs',
  async (provider) => {
    const billing = jest.spyOn(store, 'getBillingKey').mockResolvedValue({
      name: 'test',
      userId: 'owner',
      serviceRates: '{"claude":0.5,"codex":0.25}',
      weeklyResetDay: '3',
      weeklyResetHour: '10'
    })
    const touch = jest.spyOn(store, 'touchBillingKey').mockResolvedValue(1)
    const allFields = jest.spyOn(redis, 'getApiKey')
    jest.spyOn(serviceRates, 'getServiceRate').mockResolvedValue(3)
    for (const method of [
      'incrementTokenUsage',
      'incrementAccountUsage',
      'incrementDailyCost',
      'incrementWeeklyOpusCost',
      'addUsageRecord'
    ]) {
      jest.spyOn(redis, method).mockResolvedValue()
    }
    const claude = provider === 'claude'
    const result = claude
      ? await service.recordUsageWithDetails(
          'k',
          { input_tokens: 9, output_tokens: 4 },
          'claude-sonnet-4',
          'a',
          'claude-official'
        )
      : await service.recordUsage('k', 9, 4, 0, 0, 'gpt-5-codex', 'a', 'openai')
    expect(result).toEqual({ realCost: 2, ratedCost: claude ? 3 : 1.5 })
    expect(billing).toHaveBeenCalledTimes(1)
    expect(allFields).not.toHaveBeenCalled()
    expect(touch).toHaveBeenCalledWith('k', 'apikey:idx:lastUsedAt')
    expect(redis.incrementAccountUsage).toHaveBeenCalledTimes(1)
    expect(redis.incrementDailyCost).toHaveBeenCalledWith('k', result.ratedCost, result.realCost)
    if (claude) {
      expect(redis.incrementWeeklyOpusCost).toHaveBeenCalledWith('k', 3, 2, 3, 10)
      expect(publishBillingEvent).toHaveBeenCalledWith(
        expect.objectContaining({ keyName: 'test', userId: 'owner' })
      )
    } else {
      expect(redis.incrementWeeklyOpusCost).not.toHaveBeenCalled()
    }
  }
)

const withRedis = process.env.REDIS_SERVER_BIN ? describe : describe.skip
withRedis('dedicated Redis instance', () => {
  let instance
  let client
  beforeAll(async () => {
    instance = await startRedis()
    ;({ client } = instance)
    redis.client = client
    redis.isConnected = true
  })
  afterAll(async () => {
    redis.client = null
    redis.isConnected = false
    await instance?.stop()
  })

  test('64 simultaneous requests on a fresh window admit exactly 7 and perform one command per check', async () => {
    const key = { id: 'limited', rateLimitRequests: 7 }
    const now = Date.now()
    const send = jest.spyOn(client, 'sendCommand')
    const results = await Promise.all(
      Array.from({ length: 64 }, () => store.reserveRequest(key, now, 60000))
    )
    expect(send).toHaveBeenCalledTimes(64)
    expect(results.filter((r) => r.status === 'ok')).toHaveLength(7)
    expect(results.filter((r) => r.status === 'requests')).toHaveLength(57)
    expect(await client.get(results[0].requestCountKey)).toBe('7')
    const renewed = await store.reserveRequest(key, now + 60000, 60000)
    expect(renewed).toMatchObject({ status: 'ok', currentRequests: 0, windowStart: now + 60000 })
    expect(await client.pttl(renewed.requestCountKey)).toBeGreaterThan(0)
  })

  test('fractional cost and legacy token limits keep their priority and 429 response shape', async () => {
    const apiKey = 'cr_test_key'
    const hash = service._hashApiKey(apiKey)
    const key = {
      id: 'limits',
      apiKey: hash,
      isActive: 'true',
      rateLimitWindow: '2',
      rateLimitCost: '0.15'
    }
    await redis.setApiKey(key.id, key, hash)
    const invoke = async () => {
      const req = {
        headers: { 'x-api-key': apiKey },
        originalUrl: '/openai/responses',
        get: jest.fn()
      }
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
      const next = jest.fn()
      await authenticateApiKey(req, res, next)
      return { req, res, next }
    }
    const first = await invoke()
    expect(first.next).toHaveBeenCalledTimes(1)
    const { costCountKey, tokenCountKey, requestCountKey } = first.req.rateLimitInfo
    await client.incrbyfloat(costCountKey, 0.15)
    const costRejected = await invoke()
    expect(costRejected.res.status).toHaveBeenCalledWith(429)
    expect(costRejected.res.json).toHaveBeenCalledWith(
      expect.objectContaining({ currentCost: 0.15, costLimit: 0.15 })
    )
    await client.hset('apikey:limits', 'tokenLimit', '10')
    expect((await invoke()).next).toHaveBeenCalledTimes(1)
    await client.incrby(tokenCountKey, 10)
    const tokenRejected = await invoke()
    expect(tokenRejected.res.status).toHaveBeenCalledWith(429)
    expect(tokenRejected.res.json).toHaveBeenCalledWith(
      expect.objectContaining({ currentTokens: 10, tokenLimit: 10 })
    )
    expect(await client.get(requestCountKey)).toBe('2')
  })

  test('all three enabled quota checks use one pipeline with three reads and fail closed on wrong type', async () => {
    const key = { id: 'quota', weeklyResetDay: '5', weeklyResetHour: '11' }
    await client.set(`usage:cost:daily:quota:${redis.getDateStringInTimezone()}`, '1.5')
    await client.set('usage:cost:total:quota', '4')
    await client.set(`usage:opus:weekly:quota:${redis.getPeriodString(5, 11)}`, '2.5')
    const pipeline = jest.spyOn(client, 'pipeline')
    await expect(store.getQuotaCosts(key, true, true, true)).resolves.toEqual({
      dailyCost: 1.5,
      totalCost: 4,
      weeklyOpusCost: 2.5
    })
    expect(pipeline).toHaveBeenCalledTimes(1)
    expect(pipeline.mock.results[0].value.length).toBe(3)
    await client.del('usage:cost:total:quota')
    await client.sadd('usage:cost:total:quota', 'invalid')
    await expect(store.getQuotaCosts(key, false, true, false)).rejects.toThrow('WRONGTYPE')
  })

  test('billing cannot restore stale permissions or recreate a hard-deleted key', async () => {
    const index = 'apikey:idx:lastUsedAt'
    await client.hset('apikey:bill', {
      name: 'Bill',
      isActive: 'true',
      serviceRates: '{}',
      icon: 'large'
    })
    const snapshot = await store.getBillingKey('bill')
    expect(snapshot).toMatchObject({ name: 'Bill', serviceRates: '{}' })
    expect(snapshot).not.toHaveProperty('icon')
    await client.hset('apikey:bill', 'isActive', 'false')
    expect(await store.touchBillingKey('bill', index)).toBe(1)
    expect(await client.hget('apikey:bill', 'isActive')).toBe('false')
    const ts = await client.hget('apikey:bill', 'lastUsedAt')
    expect(Number(await client.zscore(index, 'bill'))).toBe(Date.parse(ts))
    expect(await client.ttl('apikey:bill')).toBeGreaterThan(31535000)
    await client.del('apikey:bill', index)
    expect(await store.touchBillingKey('bill', index)).toBe(0)
    expect(await client.exists('apikey:bill', index)).toBe(0)
  })
})
