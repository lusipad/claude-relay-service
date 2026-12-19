jest.mock('../config/config', () => ({ claude: {}, session: {} }))
jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  success: jest.fn()
}))
jest.mock('../src/services/tokenRefreshService', () => ({}))
jest.mock('../src/utils/tokenRefreshLogger', () => ({}))
jest.mock('../src/utils/webhookNotifier', () => ({ sendAccountAnomalyNotification: jest.fn() }))
jest.mock('../src/services/accountGroupService', () => ({
  getGroup: jest.fn(),
  getGroupMembers: jest.fn()
}))
jest.mock('../src/models/redis', () => ({
  getAllIdsByIndex: jest.fn(),
  getClaudeAccount: jest.fn(),
  getClientSafe: jest.fn(),
  getAccountUsageStats: jest.fn(),
  getAccountDailyCost: jest.fn(),
  batchGetAccountDailyCost: jest.fn()
}))

jest.useFakeTimers()
const scheduler = require('../src/services/scheduler/unifiedClaudeScheduler')
const consoleService = require('../src/services/account/claudeConsoleAccountService')
const groups = require('../src/services/accountGroupService')
const redis = require('../src/models/redis')
jest.clearAllTimers()
jest.useRealTimers()

const official = 'claude:account:'
const consolePrefix = 'claude_console_account:'
const model = 'claude-sonnet-4-5'
const rows = new Map()
const ttls = new Map()
const leases = new Map()
const commands = []
const client = {
  get: jest.fn(),
  hget: jest.fn(),
  ttl: jest.fn(),
  del: jest.fn(),
  setex: jest.fn(),
  pipeline: jest.fn(() => {
    const result = []
    return {
      hmget(key, ...fields) {
        commands.push(['hmget', key, fields])
        const row = rows.get(key) || {}
        result.push([null, fields.map((field) => row[field] ?? null)])
      },
      ttl(key) {
        commands.push(['ttl', key])
        result.push([null, ttls.get(key) ?? -2])
      },
      zcount(key, from, to) {
        commands.push(['zcount', key, from, to])
        result.push([null, leases.get(key) ?? 0])
      },
      async exec() {
        return result
      }
    }
  })
}

function add(prefix, id, extra = {}) {
  rows.set(`${prefix}${id}`, {
    id,
    isActive: 'true',
    status: 'active',
    schedulable: 'true',
    accountType: 'shared',
    priority: '10',
    name: id,
    ...extra
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  rows.clear()
  ttls.clear()
  leases.clear()
  commands.length = 0
  redis.getClientSafe.mockReturnValue(client)
  redis.getAllIdsByIndex.mockImplementation(async (index) => {
    const prefix = index.slice(0, -'index'.length)
    return [...rows.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
  })
  redis.getClaudeAccount.mockImplementation(async (id) => rows.get(`${official}${id}`))
  client.get.mockResolvedValue(null)
  client.ttl.mockResolvedValue(-2)
})
afterEach(() => jest.restoreAllMocks())

test('100 official + 100 console accounts use four pipelines with no credential reads or per-account stats', async () => {
  for (let i = 0; i < 100; i++) {
    add(official, `o${i}`)
    add(consolePrefix, `c${i}`, { priority: i === 47 ? '1' : '10' })
  }
  await expect(scheduler.selectAccountForApiKey({}, null, model)).resolves.toEqual({
    accountType: 'claude-console',
    accountId: 'c47'
  })
  expect(client.pipeline).toHaveBeenCalledTimes(4)
  expect(commands.filter(([op]) => op === 'hmget')).toHaveLength(200)
  expect(commands.filter(([op]) => op === 'ttl')).toHaveLength(200)
  expect(commands.filter(([op]) => op === 'zcount')).toHaveLength(0)
  expect(JSON.stringify(commands)).not.toMatch(/apiKey|accessToken|refreshToken|proxy/)
  expect(redis.getClaudeAccount).not.toHaveBeenCalled()
  expect(redis.getAccountUsageStats).not.toHaveBeenCalled()
  expect(redis.batchGetAccountDailyCost).not.toHaveBeenCalled()
  expect(redis.getAccountDailyCost).not.toHaveBeenCalled()
})

test('account, family and TTL limits apply even after changes between requests', async () => {
  add(official, 'limited', { rateLimitStatus: 'limited', rateLimitedAt: new Date().toISOString() })
  add(official, 'o', { sonnetRateLimitEndAt: new Date(Date.now() + 60000).toISOString() })
  add(consolePrefix, 'c', { subscriptionExpiresAt: new Date(Date.now() - 10000).toISOString() })
  add(consolePrefix, 'temp')
  ttls.set('temp_unavailable:claude-console:temp', 25)
  await expect(scheduler.selectAccountForApiKey({}, null, model)).rejects.toThrow(/No available/)
  await expect(
    scheduler.selectAccountForApiKey({}, null, 'claude-opus-4-8')
  ).resolves.toMatchObject({ accountId: 'o' })
  rows.get(`${official}o`).isActive = 'false'
  ttls.clear()
  await expect(scheduler.selectAccountForApiKey({}, null, model)).resolves.toMatchObject({
    accountId: 'temp'
  })
})

test('quota costs are batched for capped accounts only and capacity errors are preserved', async () => {
  add(consolePrefix, 'metered', { dailyQuota: '50' })
  add(consolePrefix, 'busy', { maxConcurrentTasks: '2' })
  leases.set('concurrency:console_account:busy', 2)
  redis.batchGetAccountDailyCost.mockResolvedValue(new Map([['metered', 50]]))
  const update = jest.spyOn(consoleService, 'updateAccount').mockResolvedValue({})
  await expect(scheduler.selectAccountForApiKey({}, null, model)).rejects.toMatchObject({
    code: 'CONSOLE_ACCOUNT_CONCURRENCY_FULL'
  })
  expect(redis.batchGetAccountDailyCost).toHaveBeenCalledWith(['metered'], {
    allowScanFallback: false
  })
  expect(update).toHaveBeenCalledWith('metered', expect.objectContaining({ schedulable: false }))
  expect(commands.filter(([op]) => op === 'zcount')).toEqual([
    ['zcount', 'concurrency:console_account:busy', expect.stringMatching(/^\(\d+$/), '+inf']
  ])
})

test.each(['bedrock', 'ccr'])('ignores old %s sticky mappings in Claude groups', async (type) => {
  add(consolePrefix, 'group-id', { accountType: 'dedicated' })
  add(official, 'outside', { priority: '1' })
  groups.getGroup.mockResolvedValue({ name: 'g', platform: 'claude' })
  groups.getGroupMembers.mockResolvedValue(['gone', 'group-id'])
  client.get.mockResolvedValue(JSON.stringify({ accountId: 'gone', accountType: type }))
  const selection = await scheduler.selectAccountForApiKey(
    { claudeAccountId: 'group:g' },
    'hash',
    model
  )
  expect(selection).toEqual({ accountId: 'group-id', accountType: 'claude-console' })
  expect(client.del).toHaveBeenCalledTimes(1)
  expect(groups.getGroupMembers).toHaveBeenCalledTimes(1)
  expect(redis.getAllIdsByIndex).not.toHaveBeenCalled()
  expect(client.setex).toHaveBeenCalledWith(expect.any(String), 3600, JSON.stringify(selection))
})

test('removed providers cannot fall through to the pool even when a stale forced session exists', async () => {
  add(official, 'fallback')
  await expect(
    scheduler.selectAccountForApiKey({ bedrockAccountId: 'legacy' }, null, model, {
      accountId: 'fallback',
      accountType: 'claude-official'
    })
  ).rejects.toMatchObject({ reason: 'provider_disabled' })
  await expect(scheduler.selectAccountForApiKey({}, null, 'ccr,claude-sonnet-4-5')).rejects.toThrow(
    /Vendor/
  )
  expect(redis.getAllIdsByIndex).not.toHaveBeenCalled()
})

test('dedicated and sticky OAuth reads are each reused for all limit checks', async () => {
  add(official, 'o')
  const account = { accountId: 'o', accountType: 'claude-official' }
  await expect(
    scheduler.selectAccountForApiKey({ claudeAccountId: 'o' }, null, model)
  ).resolves.toEqual(account)
  client.get.mockResolvedValue(JSON.stringify(account))
  await expect(scheduler.selectAccountForApiKey({}, 'sticky', model)).resolves.toEqual(account)
  expect(redis.getClaudeAccount).toHaveBeenCalledTimes(2)
  expect(client.ttl).toHaveBeenCalledTimes(2)
  expect(redis.getAllIdsByIndex).not.toHaveBeenCalled()
})

test.each([
  ['claude-official', 'dedicated'],
  ['claude-official', 'group'],
  ['claude-console', 'dedicated'],
  ['claude-console', 'group']
])('shared sticky mapping cannot escape to %s with scope %s', async (accountType, scope) => {
  add(accountType === 'claude-official' ? official : consolePrefix, 'private', {
    accountType: scope
  })
  add(official, 'public')
  const stale = { accountId: 'private', accountType }
  client.get.mockResolvedValue(JSON.stringify(stale))
  await expect(scheduler.selectAccountForApiKey({}, 'same', model)).resolves.toMatchObject({
    accountId: 'public'
  })
  expect(client.del).toHaveBeenCalledTimes(1)
  if (accountType === 'claude-official') {
    await expect(scheduler.selectAccountForApiKey({}, 'same', model, stale)).rejects.toMatchObject({
      code: 'SESSION_BINDING_ACCOUNT_UNAVAILABLE'
    })
  }
})

test('forced account and sticky selection must satisfy the key binding and current Claude group membership', async () => {
  const mapped = { accountId: 'member', accountType: 'claude-official' }
  const key = { claudeAccountId: 'group:one' }
  add(official, 'member', { accountType: 'group' })
  groups.getGroup.mockResolvedValue({ name: 'one', platform: 'claude' })
  groups.getGroupMembers.mockResolvedValue(['member'])
  client.get.mockResolvedValue(JSON.stringify(mapped))
  await expect(scheduler.selectAccountForApiKey(key, 'same', model)).resolves.toEqual(mapped)
  await expect(scheduler.selectAccountForApiKey(key, 'same', model, mapped)).resolves.toEqual(
    mapped
  )
  groups.getGroupMembers.mockResolvedValue(['other'])
  await expect(scheduler.selectAccountForApiKey(key, 'same', model, mapped)).rejects.toMatchObject({
    code: 'SESSION_BINDING_ACCOUNT_UNAVAILABLE'
  })
  groups.getGroup.mockResolvedValue({ name: 'one', platform: 'openai' })
  groups.getGroupMembers.mockResolvedValue(['member'])
  await expect(scheduler.selectAccountForApiKey(key, 'same', model, mapped)).rejects.toMatchObject({
    code: 'SESSION_BINDING_ACCOUNT_UNAVAILABLE'
  })
  await expect(
    scheduler.selectAccountForApiKey({ claudeAccountId: 'other' }, 'same', model, mapped)
  ).rejects.toMatchObject({ code: 'SESSION_BINDING_ACCOUNT_UNAVAILABLE' })
})
