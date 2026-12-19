const redis = require('../../models/redis')

// 请求内的调度快照。只读取决策字段，凭据和代理留到转发阶段再取。
const commonFields = [
  'id',
  'name',
  'isActive',
  'status',
  'accountType',
  'schedulable',
  'priority',
  'lastUsedAt',
  'createdAt',
  'rateLimitStatus',
  'rateLimitedAt'
]
const consoleFields = [
  ...commonFields,
  'supportedModels',
  'maxConcurrentTasks',
  'rateLimitDuration',
  'subscriptionExpiresAt',
  'dailyQuota',
  'lastResetDate',
  'quotaResetTime',
  'quotaStoppedAt',
  'blockedStatus',
  'blockedAt',
  'overloadStatus',
  'overloadedAt'
]
const officialFields = [
  ...commonFields,
  'subscriptionInfo',
  'rateLimitAutoStopped',
  'rateLimitEndAt'
]

async function readBatch(ids, enqueue) {
  const rows = []
  for (let start = 0; start < ids.length; start += 500) {
    const batch = ids.slice(start, start + 500)
    const pipeline = redis.getClientSafe().pipeline()
    for (const id of batch) {
      enqueue(pipeline, id)
    }
    const result = await pipeline.exec()
    for (const [error, value] of result) {
      if (error) {
        throw error
      }
      rows.push(value)
    }
  }
  return rows
}

async function readAccounts(ids, prefix, fields) {
  const rows = await readBatch(ids, (pipeline, id) => pipeline.hmget(`${prefix}${id}`, ...fields))
  const accounts = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!row) {
      continue
    }
    const account = {}
    for (let j = 0; j < fields.length; j++) {
      account[fields[j]] = row[j]
    }
    // 索引中可能残留已删除的账号。绝不把不匹配的 ID 当作分组成员。
    if (!account.isActive || (account.id && account.id !== ids[i])) {
      continue
    }
    account.id = ids[i]
    accounts.push(account)
  }
  return accounts
}

async function getOfficialAccounts(memberIds, family) {
  const ids =
    memberIds ||
    (await redis.getAllIdsByIndex(
      'claude:account:index',
      'claude:account:*',
      /^claude:account:(.+)$/
    ))
  const fields = family ? [...officialFields, `${family}RateLimitEndAt`] : officialFields
  return readAccounts(ids, 'claude:account:', fields)
}

async function getConsoleAccounts(memberIds) {
  const ids =
    memberIds ||
    (await redis.getAllIdsByIndex(
      'claude_console_account:index',
      'claude_console_account:*',
      /^claude_console_account:(.+)$/
    ))
  const accounts = await readAccounts(ids, 'claude_console_account:', consoleFields)
  for (const account of accounts) {
    account.isActive = account.isActive === 'true'
    account.status = account.status || 'active'
    account.accountType = account.accountType || 'shared'
    account.maxConcurrentTasks = parseInt(account.maxConcurrentTasks, 10) || 0
    const duration = parseInt(account.rateLimitDuration, 10)
    account.rateLimitDuration = Number.isNaN(duration) ? 60 : duration
    account.supportedModels = JSON.parse(account.supportedModels || '[]')
  }
  return accounts
}

// 仅读取尚未过期的租约。真正的清理、抢占与超限回滚仍由转发层原子执行。
async function getFullConsoleIds(accounts) {
  const limited = accounts.filter((account) => account.maxConcurrentTasks > 0)
  const now = Date.now()
  const counts = await readBatch(limited, (pipeline, account) =>
    pipeline.zcount(`concurrency:console_account:${account.id}`, `(${now}`, '+inf')
  )
  return new Set(
    limited.filter((account, i) => counts[i] >= account.maxConcurrentTasks).map((a) => a.id)
  )
}

module.exports = { getOfficialAccounts, getConsoleAccounts, getFullConsoleIds }
