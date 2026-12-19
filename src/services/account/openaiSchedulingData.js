const redis = require('../../models/redis')
const { TEMP_UNAVAILABLE_PREFIX, isTempUnavailable } = require('../../utils/upstreamErrorHelper')

const prefixes = {
  openai: 'openai:account:',
  'openai-responses': 'openai_responses_account:'
}

// Do not fetch (or decrypt) OAuth credentials, API keys, proxy settings or profile data
// for every candidate. The route reads the full record for the selected account.
const fields = [
  'id',
  'name',
  'accountType',
  'isActive',
  'schedulable',
  'status',
  'priority',
  'lastUsedAt',
  'createdAt',
  'supportedModels',
  'expiresAt',
  'subscriptionExpiresAt',
  'rateLimitStatus',
  'rateLimitResetAt',
  'rateLimitedAt',
  'rateLimitDuration',
  'dailyQuota',
  'dailyUsage',
  'lastResetDate'
]

async function readCandidates(candidates) {
  const client = redis.getClientSafe()
  const accounts = []
  // Bound the size of each Redis reply. No cache is shared between requests.
  const batchSize = 256
  for (let start = 0; start < candidates.length; start += batchSize) {
    const batch = candidates.slice(start, start + batchSize)
    const pipeline = client.pipeline()
    for (const { id, platform } of batch) {
      pipeline.hmget(`${prefixes[platform]}${id}`, ...fields)
      pipeline.ttl(`${TEMP_UNAVAILABLE_PREFIX}:${platform}:${id}`)
    }
    const results = await pipeline.exec()
    for (let i = 0; i < batch.length; i++) {
      const [readError, values] = results[2 * i]
      const [ttlError, ttl] = results[2 * i + 1]
      if (readError || ttlError) {
        throw readError || ttlError
      }
      const { id, platform } = batch[i]
      if (!values || values[0] !== id) {
        continue // deleted account or stale index member
      }
      const account = { platform }
      for (let j = 0; j < fields.length; j++) {
        account[fields[j]] = values[j]
      }
      // Keep the existing repair path for old temp_unavailable keys without an expiry.
      account.temporarilyUnavailable = ttl === -1 ? await isTempUnavailable(id, platform) : ttl > 0
      accounts.push(account)
    }
  }
  return accounts
}

async function readPool(memberIds) {
  if (memberIds) {
    // Group membership stores only IDs. Preserve OAuth-first resolution and member order.
    const accounts = await readCandidates(
      memberIds.flatMap((id) => [
        { id, platform: 'openai' },
        { id, platform: 'openai-responses' }
      ])
    )
    return accounts.filter((account, i) => !i || account.id !== accounts[i - 1].id)
  }
  const [oauthIds, responsesIds] = await Promise.all([
    redis.getAllIdsByIndex('openai:account:index', 'openai:account:*', /^openai:account:(.+)$/),
    redis.getAllIdsByIndex(
      'openai_responses_account:index',
      'openai_responses_account:*',
      /^openai_responses_account:(.+)$/
    )
  ])
  return readCandidates([
    ...oauthIds.map((id) => ({ id, platform: 'openai' })),
    ...responsesIds.map((id) => ({ id, platform: 'openai-responses' }))
  ])
}

async function readCandidate(id, platform) {
  if (!id || !Object.hasOwn(prefixes, platform)) {
    return null
  }
  const [account] = await readCandidates([{ id, platform }])
  return account || null
}

// A single atomic operation avoids losing concurrent increments and never recreates
// an account deleted between selection and billing. Field names match the legacy hashes.
const updateUsageScript = `
  if redis.call('hexists', KEYS[1], 'id') == 0 then return 0 end
  if tonumber(ARGV[2]) > 0 then
    redis.call('hincrby', KEYS[1], ARGV[3], ARGV[2])
  end
  redis.call('hset', KEYS[1], 'lastUsedAt', ARGV[1])
  if ARGV[3] == 'totalUsage' then
    redis.call('hset', KEYS[1], 'updatedAt', ARGV[1])
  end
  return 1
`

async function updateUsage(id, platform, tokens) {
  const count = Number(tokens)
  await redis
    .getClientSafe()
    .eval(
      updateUsageScript,
      1,
      `${prefixes[platform]}${id}`,
      new Date().toISOString(),
      Number.isSafeInteger(count) && count > 0 ? count : 0,
      platform === 'openai' ? 'totalUsage' : 'totalUsedTokens'
    )
}

module.exports = { readCandidate, readPool, updateUsage }
