const redis = require('./redis')

// 相同时间点计算日/周边界。仅查询启用的限额；逐项校验 pipeline 错误，
// 避免 MGET 遇到类型错误时静默返回 nil、把损坏的限额当作零。
async function getQuotaCosts(keyData, daily, total, weekly) {
  const now = new Date()
  const pipeline = redis.getClientSafe().pipeline()
  const fields = []
  if (daily) {
    pipeline.get(`usage:cost:daily:${keyData.id}:${redis.getDateStringInTimezone(now)}`)
    fields.push('dailyCost')
  }
  if (total) {
    pipeline.get(`usage:cost:total:${keyData.id}`)
    fields.push('totalCost')
  }
  if (weekly) {
    const period = redis.getPeriodString(
      parseInt(keyData.weeklyResetDay || 1),
      parseInt(keyData.weeklyResetHour || 0),
      now
    )
    pipeline.get(`usage:opus:weekly:${keyData.id}:${period}`)
    fields.push('weeklyOpusCost')
  }
  const results = await pipeline.exec()
  const costs = {}
  for (let i = 0; i < fields.length; i++) {
    const [error, value] = results[i]
    if (error) {
      throw error
    }
    const cost = Number(value)
    if (!Number.isFinite(cost)) {
      throw new Error(`Invalid ${fields[i]} counter`)
    }
    costs[fields[i]] = cost
  }
  return costs
}

// 仅取计费必需的字段，不回读头像、规则、凭据等。结果只在本次结算中复用。
async function getBillingKey(keyId) {
  const [name, userId, serviceRates, weeklyResetDay, weeklyResetHour] = await redis
    .getClientSafe()
    .hmget(`apikey:${keyId}`, 'name', 'userId', 'serviceRates', 'weeklyResetDay', 'weeklyResetHour')
  return { name, userId, serviceRates, weeklyResetDay, weeklyResetHour }
}

// 只更新时间戳，不把结算前读到的旧权限、限额、启用状态写回，也不重建已硬删除的 Key。
// 与原 updateLastUsedAt 一致，索引故障不影响计费主流程。
const TOUCH_KEY = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
redis.call('HSET', KEYS[1], 'lastUsedAt', ARGV[1])
redis.call('EXPIRE', KEYS[1], 31536000)
local indexed = redis.pcall('ZADD', KEYS[2], ARGV[2], ARGV[3])
if type(indexed) == 'table' and indexed.err then return -1 end
return 1
`

async function touchBillingKey(keyId, indexKey) {
  const client = redis.getClientSafe()
  if (!client.touchBillingKey) {
    client.defineCommand('touchBillingKey', { numberOfKeys: 2, lua: TOUCH_KEY })
  }
  const now = new Date()
  return client.touchBillingKey(
    `apikey:${keyId}`,
    indexKey,
    now.toISOString(),
    now.getTime(),
    keyId
  )
}

// 窗口创建、检查和占位须原子完成。Token 限制优先于费用限制，拒绝时不增加请求数。
// 返回占位前的计数；费用保留 Redis 原始十进制字符串，避免 Lua 返回浮点数被截断。
const RESERVE_REQUEST = `
local now, duration = tonumber(ARGV[1]), tonumber(ARGV[2])
local start = tonumber(redis.call('GET', KEYS[1]))
if not start or now - start >= duration then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  redis.call('SET', KEYS[2], 1, 'PX', ARGV[2])
  redis.call('SET', KEYS[3], 0, 'PX', ARGV[2])
  redis.call('SET', KEYS[4], 0, 'PX', ARGV[2])
  return {'ok', now, 0, 0, '0'}
end

local requests = tonumber(redis.call('GET', KEYS[2]) or '0')
local tokens = tonumber(redis.call('GET', KEYS[3]) or '0')
local cost = redis.call('GET', KEYS[4]) or '0'
if not requests or not tokens or not tonumber(cost) then
  return redis.error_reply('invalid rate limit counter')
end
local maxRequests, maxTokens, maxCost = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
local status = 'ok'
if maxRequests > 0 and requests >= maxRequests then
  status = 'requests'
elseif maxTokens > 0 and tokens >= maxTokens then
  status = 'tokens'
elseif maxTokens <= 0 and maxCost > 0 and tonumber(cost) >= maxCost then
  status = 'cost'
else
  redis.call('INCR', KEYS[2])
end
return {status, start, requests, tokens, cost}
`

async function reserveRequest(keyData, now, windowDuration) {
  const client = redis.getClientSafe()
  if (!client.reserveRateLimitRequest) {
    client.defineCommand('reserveRateLimitRequest', { numberOfKeys: 4, lua: RESERVE_REQUEST })
  }
  const requestCountKey = `rate_limit:requests:${keyData.id}`
  const tokenCountKey = `rate_limit:tokens:${keyData.id}`
  const costCountKey = `rate_limit:cost:${keyData.id}`
  const [status, windowStart, currentRequests, currentTokens, cost] =
    await client.reserveRateLimitRequest(
      `rate_limit:window_start:${keyData.id}`,
      requestCountKey,
      tokenCountKey,
      costCountKey,
      now,
      windowDuration,
      keyData.rateLimitRequests || 0,
      keyData.tokenLimit || 0,
      keyData.rateLimitCost || 0
    )
  return {
    status,
    windowStart,
    requestCountKey,
    tokenCountKey,
    costCountKey,
    currentRequests,
    currentTokens,
    currentCost: Number(cost)
  }
}

module.exports = { getQuotaCosts, getBillingKey, touchBillingKey, reserveRequest }
