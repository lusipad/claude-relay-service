// One bounded command per accounting scope. All counter values stay decimal integers through
// Redis HINCRBY. Keep zero-valued fields, retention periods and index keys for existing reports.
// KEYS[1..7] are total, day/month/hour and model day/month/hour in both scripts.
// ARGV[1..9] are input, output, cache write/read, 5m/1h writes, core, all, long context.
const common = `
local day, month, hour = 86400 * 32, 86400 * 365, 86400 * 7
local function inc(key, field, n)
  redis.call('HINCRBY', key, field, n)
end
local function bucket(key, ttl, prefix, omitAll)
  prefix = prefix or ''
  inc(key, prefix .. 'inputTokens', ARGV[1])
  inc(key, prefix .. 'outputTokens', ARGV[2])
  inc(key, prefix .. 'cacheCreateTokens', ARGV[3])
  inc(key, prefix .. 'cacheReadTokens', ARGV[4])
  inc(key, prefix .. 'ephemeral5mTokens', ARGV[5])
  inc(key, prefix .. 'ephemeral1hTokens', ARGV[6])
  if not omitAll then inc(key, prefix .. 'allTokens', ARGV[8]) end
  inc(key, prefix .. 'requests', 1)
  if ttl then redis.call('EXPIRE', key, ttl) end
end
local function index(key, value, ttl)
  redis.call('SADD', key, value)
  redis.call('EXPIRE', key, ttl)
  redis.call('DEL', key .. ':empty')
end

inc(KEYS[1], 'totalInputTokens', ARGV[1])
inc(KEYS[1], 'totalOutputTokens', ARGV[2])
inc(KEYS[1], 'totalCacheCreateTokens', ARGV[3])
inc(KEYS[1], 'totalCacheReadTokens', ARGV[4])
inc(KEYS[1], 'totalEphemeral5mTokens', ARGV[5])
inc(KEYS[1], 'totalEphemeral1hTokens', ARGV[6])
inc(KEYS[1], 'totalTokens', ARGV[7])
inc(KEYS[1], 'totalAllTokens', ARGV[8])
inc(KEYS[1], 'totalRequests', 1)
if ARGV[9] == '1' then
  inc(KEYS[1], 'totalLongContextInputTokens', ARGV[1])
  inc(KEYS[1], 'totalLongContextOutputTokens', ARGV[2])
  inc(KEYS[1], 'totalLongContextRequests', 1)
  inc(KEYS[2], 'longContextInputTokens', ARGV[1])
  inc(KEYS[2], 'longContextOutputTokens', ARGV[2])
  inc(KEYS[2], 'longContextRequests', 1)
end
for i, ttl in ipairs({day, month, hour}) do
  inc(KEYS[i+1], 'tokens', ARGV[7])
  bucket(KEYS[i+1], ttl)
  bucket(KEYS[i+4], ttl)
end
`

const keyUsage = `${common}
local id, model, currentMonth = ARGV[10], ARGV[11], ARGV[12]
local member = id .. ':' .. model
bucket(KEYS[8], day)
bucket(KEYS[9], month)
bucket(KEYS[10], hour)
-- The all-time model hash historically has neither an allTokens field nor a TTL.
bucket(KEYS[11], nil, '', true)
for i = 8, 11 do
  if ARGV[13] ~= '' then inc(KEYS[i], 'realCostMicro', ARGV[13]) end
  if ARGV[14] ~= '' then inc(KEYS[i], 'ratedCostMicro', ARGV[14]) end
end
bucket(KEYS[12])
bucket(KEYS[13], day)
bucket(KEYS[14], month)
inc(KEYS[15], 'requests', 1)
inc(KEYS[15], 'totalTokens', ARGV[8])
inc(KEYS[15], 'inputTokens', ARGV[1])
inc(KEYS[15], 'outputTokens', ARGV[2])
inc(KEYS[15], 'cacheCreateTokens', ARGV[3])
inc(KEYS[15], 'cacheReadTokens', ARGV[4])
redis.call('EXPIRE', KEYS[15], ARGV[15])
index(KEYS[16], id, day)
index(KEYS[17], id, hour)
index(KEYS[18], model, day)
index(KEYS[19], model, hour)
index(KEYS[20], model, month)
index(KEYS[21], member, day)
index(KEYS[22], member, hour)
redis.call('SADD', KEYS[23], currentMonth)
return 1
`

const accountUsage = `${common}
local id, model = ARGV[10], ARGV[11]
bucket(KEYS[4], nil, 'model:' .. model .. ':')
index(KEYS[8], id, day)
index(KEYS[9], id, hour)
index(KEYS[10], id .. ':' .. model, day)
index(KEYS[11], id .. ':' .. model, hour)
return 1
`

// Validate before issuing any writes. Redis scripts do not roll back on a runtime error.
function writeUsage(client, scope, keys, counts, longContext, ...extra) {
  const name = scope === 'key' ? 'recordKeyCounters' : 'recordAccountCounters'
  if (!client[name]) {
    client.defineCommand(name, {
      numberOfKeys: scope === 'key' ? 23 : 11,
      lua: scope === 'key' ? keyUsage : accountUsage
    })
  }
  const values = counts.map(Number)
  const core = values[0] + values[1]
  values.push(core, core + values[2] + values[3])
  if (!values.every(Number.isSafeInteger)) {
    throw new RangeError('Invalid token count')
  }
  return client[name](...keys, ...values, longContext ? 1 : 0, ...extra)
}

function microCost(value) {
  if (!(value > 0)) {
    return ''
  }
  const micro = Math.round(value * 1000000)
  if (!Number.isSafeInteger(micro)) {
    throw new RangeError('Invalid usage cost')
  }
  return micro
}

module.exports = { writeUsage, microCost }
