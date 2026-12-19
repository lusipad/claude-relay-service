const { startRedis } = require('../scripts/bench-redis')
const redis = require('../src/models/redis')
const { getTempUnavailableIds } = require('../src/utils/upstreamErrorHelper')
const describeRedis = process.env.REDIS_SERVER_BIN ? describe : describe.skip

describeRedis('Redis storage in Claude/Codex edition', () => {
  let db
  let client
  beforeAll(async () => {
    db = await startRedis()
    client = db.client
    redis.client = client
    redis.isConnected = true
  }, 15000)
  afterAll(async () => {
    redis.isConnected = false
    redis.client = null
    await db?.stop()
  })
  test('hash lookup supports lazy migration, revocation, stale references and script reload', async () => {
    expect(await redis.findApiKeyByHash('missing')).toBeNull()
    await client.hset('apikey_hash:abc', 'id', 'old')
    await client.hset('apikey:old', { apiKey: 'abc', isActive: 'true' })
    expect(await redis.findApiKeyByHash('abc')).toEqual({
      id: 'old',
      apiKey: 'abc',
      isActive: 'true'
    })
    expect(await client.hget('apikey:hash_map', 'abc')).toBe('old')
    await client.script('FLUSH')
    await client.hset('apikey:old', 'isActive', 'false')
    expect((await redis.findApiKeyByHash('abc')).isActive).toBe('false')
    await client.hset('apikey:old', 'apiKey', 'new')
    expect(await redis.findApiKeyByHash('abc')).toBeNull()
    expect(await client.hget('apikey:hash_map', 'abc')).toBeNull()
    await client.hset('apikey:hash_map', 'other', 'gone')
    expect(await redis.findApiKeyByHash('other')).toBeNull()
    expect(await client.hget('apikey:hash_map', 'other')).toBeNull()
  })
  test('concurrent cold starts cannot treat markers as IDs, even for previously polluted indices', async () => {
    const index = 'openai:account:index'
    const read = () => redis.getAllIdsByIndex(index, 'openai:account:*', /^openai:account:(.+)$/)
    const cold = await Promise.all(Array.from({ length: 24 }, read))
    expect(cold.every((list) => list.length === 0)).toBe(true)
    await client.sadd(index, 'index', 'index:empty', 'live')
    expect(await read()).toEqual(['live'])
    await client.del(index, index + ':empty')
    await client.hset('openai:account:legacy', 'id', 'legacy')
    expect(await read()).toEqual(['legacy'])
  })
  test('temporary blocks are read in bounded batches, deduplicated, and refreshed per call', async () => {
    const ids = Array.from({ length: 257 }, (_, i) => String(i))
    const prefix = 'temp_unavailable:claude-console:'
    await client.set(prefix + '2', '1', 'EX', 60)
    await client.set(prefix + '256', '1', 'EX', 60)
    const spy = jest.spyOn(client, 'pipeline')
    expect(await getTempUnavailableIds([...ids, '2'], 'claude-console')).toEqual(
      new Set(['2', '256'])
    )
    expect(spy).toHaveBeenCalledTimes(2)
    spy.mockRestore()
    await client.del(prefix + '2')
    expect(await getTempUnavailableIds(['2'], 'claude-console')).toEqual(new Set())
  })
  test('fixed-sized usage scripts preserve hashes, cost units, index markers, TTLs and long contexts', async () => {
    const day = redis.getDateStringInTimezone()
    const marker = 'usage:daily:index:' + day + ':empty'
    await client.set(marker, '1')
    const model = 'claude-sonnet-4-6'
    const writes = () =>
      Promise.all([
        redis.incrementTokenUsage('k', 45, 20, 5, 12, 8, model, 7, 5, true, 0.000235, 0.00047),
        redis.incrementAccountUsage('a', 45, 20, 5, 12, 8, 7, 5, model, true)
      ])
    await Promise.all(Array.from({ length: 10 }, writes))
    const totals = {
      totalTokens: '250',
      totalInputTokens: '200',
      totalOutputTokens: '50',
      totalCacheCreateTokens: '120',
      totalCacheReadTokens: '80',
      totalAllTokens: '450',
      totalEphemeral5mTokens: '70',
      totalEphemeral1hTokens: '50',
      totalLongContextInputTokens: '200',
      totalLongContextOutputTokens: '50',
      totalLongContextRequests: '10',
      totalRequests: '10'
    }
    expect(await client.hgetall('usage:k')).toEqual(totals)
    expect(await client.hgetall('account_usage:a')).toEqual(totals)
    const alltime = 'usage:k:model:alltime:' + model
    expect(await client.hgetall(alltime)).toEqual({
      requests: '10',
      inputTokens: '200',
      outputTokens: '50',
      cacheCreateTokens: '120',
      cacheReadTokens: '80',
      ephemeral5mTokens: '70',
      ephemeral1hTokens: '50',
      realCostMicro: '2350',
      ratedCostMicro: '4700'
    })
    expect(await client.ttl(alltime)).toBe(-1)
    expect(await client.ttl('usage:daily:k:' + day)).toBeGreaterThan(31 * 86400)
    expect(await client.exists(marker)).toBe(0)
    expect(await client.smembers('account_usage:model:daily:index:' + day)).toEqual(['a:' + model])
    expect(await client.hget('usage:global:total', 'allTokens')).toBe('450')
    await expect(redis.incrementTokenUsage('bad', 0, 1.1, 0)).rejects.toThrow('Invalid token count')
    expect(await client.exists('usage:bad')).toBe(0)
  })
})
