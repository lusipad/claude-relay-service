const claudeAccountService = require('../account/claudeAccountService')
const claudeConsoleAccountService = require('../account/claudeConsoleAccountService')
const {
  getOfficialAccounts,
  getConsoleAccounts,
  getFullConsoleIds
} = require('../account/claudeSchedulingAccounts')
const accountGroupService = require('../accountGroupService')
const modelService = require('../modelService')
const redis = require('../../models/redis')
const logger = require('../../utils/logger')
const {
  parseVendorPrefixedModel,
  isOpus45OrNewer,
  getRateLimitModelFamily
} = require('../../utils/modelHelper')
const { isSchedulable, sortAccountsByPriority } = require('../../utils/commonHelper')
const upstreamErrorHelper = require('../../utils/upstreamErrorHelper')
const config = require('../../../config/config')

/**
 * Check if account is Pro (not Max)
 *
 * ACCOUNT TYPE LOGIC (as of 2025-12-05):
 * Pro accounts can be identified by either:
 *   1. API real-time data: hasClaudePro=true && hasClaudeMax=false
 *   2. Local config data: accountType='claude_pro'
 *
 * Account type restrictions for Opus models:
 *   - Free account: No Opus access at all
 *   - Pro account: Only Opus 4.5+ (new versions)
 *   - Max account: All Opus versions (legacy 3.x, 4.0, 4.1 and new 4.5+)
 *
 * Compatible with both API real-time data (hasClaudePro) and local config (accountType)
 * @param {Object} info - Subscription info object
 * @returns {boolean} - true if Pro account (not Free, not Max)
 */
function isProAccount(info) {
  // API real-time status takes priority
  if (info.hasClaudePro === true && info.hasClaudeMax !== true) {
    return true
  }
  // Local configured account type
  return info.accountType === 'claude_pro'
}

// 绝大多数检查只读请求快照。少量需要回写的过期状态按批执行，避免同时触发大量 Redis 操作。
async function mapInBatches(accounts, fn) {
  const results = []
  for (let i = 0; i < accounts.length; i += 32) {
    results.push(...(await Promise.all(accounts.slice(i, i + 32).map(fn))))
  }
  return results
}

function asCandidate(account, accountType) {
  return {
    accountId: account.id,
    accountType,
    name: account.name,
    priority: parseInt(account.priority, 10) || 50,
    lastUsedAt: account.lastUsedAt || '0',
    createdAt: account.createdAt
  }
}

class UnifiedClaudeScheduler {
  constructor() {
    this.SESSION_MAPPING_PREFIX = 'unified_claude_session_mapping:'
  }

  // 🔍 检查账户是否支持请求的模型
  _isModelSupportedByAccount(account, accountType, requestedModel, context = '') {
    if (accountType !== 'claude-official' && accountType !== 'claude-console') {
      return false
    }
    if (!requestedModel) {
      return true // 没有指定模型时，默认支持
    }

    if (modelService.detectBackendFromModel(requestedModel) !== 'claude') {
      return false
    }
    // Claude OAuth 账户的模型检查
    if (accountType === 'claude-official') {
      // 2. Opus model subscription level check
      // VERSION RESTRICTION LOGIC:
      // - Free: No Opus models
      // - Pro: Only Opus 4.5+ (isOpus45OrNewer = true)
      // - Max: All Opus versions
      if (requestedModel.toLowerCase().includes('opus')) {
        const isNewOpus = isOpus45OrNewer(requestedModel)

        if (account.subscriptionInfo) {
          try {
            const info =
              typeof account.subscriptionInfo === 'string'
                ? JSON.parse(account.subscriptionInfo)
                : account.subscriptionInfo

            // Free account: does not support any Opus model
            if (info.accountType === 'free') {
              logger.info(
                `🚫 Claude account ${account.name} (Free) does not support Opus model${context ? ` ${context}` : ''}`
              )
              return false
            }

            // Pro account: only supports Opus 4.5+
            // Reject legacy Opus (3.x, 4.0-4.4) but allow new Opus (4.5+)
            if (isProAccount(info)) {
              if (!isNewOpus) {
                logger.info(
                  `🚫 Claude account ${account.name} (Pro) does not support legacy Opus model${context ? ` ${context}` : ''}`
                )
                return false
              }
              // Opus 4.5+ supported
              return true
            }

            // Max account: supports all Opus versions (no restriction)
          } catch (e) {
            // Parse failed, assume legacy data (Max), default support
            logger.debug(
              `Account ${account.name} has invalid subscriptionInfo${context ? ` ${context}` : ''}, assuming Max`
            )
          }
        }
        // Account without subscription info, default to supported (legacy data compatibility)
      }
    }

    // Claude Console 账户的模型支持检查
    if (accountType === 'claude-console' && account.supportedModels) {
      // 兼容旧格式（数组）和新格式（对象）
      if (Array.isArray(account.supportedModels)) {
        // 旧格式：数组
        if (
          account.supportedModels.length > 0 &&
          !account.supportedModels.includes(requestedModel)
        ) {
          logger.info(
            `🚫 Claude Console account ${account.name} does not support model ${requestedModel}${context ? ` ${context}` : ''}`
          )
          return false
        }
      } else if (typeof account.supportedModels === 'object') {
        // 新格式：映射表
        if (
          Object.keys(account.supportedModels).length > 0 &&
          !claudeConsoleAccountService.isModelSupported(account.supportedModels, requestedModel)
        ) {
          logger.info(
            `🚫 Claude Console account ${account.name} does not support model ${requestedModel}${context ? ` ${context}` : ''}`
          )
          return false
        }
      }
    }

    return true
  }

  // 🎯 统一调度Claude账号（官方和Console）
  async selectAccountForApiKey(
    apiKeyData,
    sessionHash = null,
    requestedModel = null,
    forcedAccount = null
  ) {
    try {
      const { vendor } = parseVendorPrefixedModel(requestedModel)
      if (vendor) {
        throw new Error('Vendor-prefixed models are not supported')
      }
      if (
        requestedModel &&
        (modelService.detectBackendFromModel(requestedModel) !== 'claude' ||
          modelService.isRestricted(apiKeyData, requestedModel))
      ) {
        const error = new Error('Claude model not allowed')
        error.code = 'CLAUDE_MODEL_NOT_ALLOWED'
        throw error
      }
      const effectiveModel = requestedModel
      const requestedModelFamily = getRateLimitModelFamily(effectiveModel)
      if (
        !apiKeyData.claudeAccountId &&
        !apiKeyData.claudeConsoleAccountId &&
        (apiKeyData.bedrockAccountId || apiKeyData.ccrAccountId)
      ) {
        const error = new Error('Dedicated Claude provider is disabled')
        error.code = 'CLAUDE_DEDICATED_UNAVAILABLE'
        error.accountId = apiKeyData.bedrockAccountId || apiKeyData.ccrAccountId
        error.reason = 'provider_disabled'
        throw error
      }

      // 只有官方账户支持全局强制绑定，旧供应商的绑定不得参与调度。
      if (forcedAccount?.accountId && forcedAccount.accountType === 'claude-official') {
        // claude-official 类型需要检查可用性并强制使用
        logger.info(
          `🔗 Forced session binding detected: ${forcedAccount.accountId} (${forcedAccount.accountType})`
        )

        const isAvailable = await this._isAccountAvailableForSessionBinding(
          forcedAccount.accountId,
          forcedAccount.accountType,
          requestedModel,
          apiKeyData
        )

        if (isAvailable) {
          logger.info(
            `✅ Using forced session binding account: ${forcedAccount.accountId} (${forcedAccount.accountType})`
          )
          return {
            accountId: forcedAccount.accountId,
            accountType: forcedAccount.accountType
          }
        } else {
          // 绑定账户不可用，抛出特定错误（不 fallback）
          logger.warn(
            `❌ Forced session binding account unavailable: ${forcedAccount.accountId} (${forcedAccount.accountType})`
          )
          const error = new Error('Session binding account unavailable')
          error.code = 'SESSION_BINDING_ACCOUNT_UNAVAILABLE'
          error.accountId = forcedAccount.accountId
          error.accountType = forcedAccount.accountType
          throw error
        }
      }

      // 如果API Key绑定了专属账户或分组，优先使用
      if (apiKeyData.claudeAccountId) {
        // 检查是否是分组
        if (apiKeyData.claudeAccountId.startsWith('group:')) {
          const groupId = apiKeyData.claudeAccountId.replace('group:', '')
          logger.info(
            `🎯 API key ${apiKeyData.name} is bound to group ${groupId}, selecting from group`
          )
          return await this.selectAccountFromGroup(groupId, sessionHash, effectiveModel)
        }

        // 普通专属账户
        //
        // 专属账号一旦不可用，必须显式报错，绝不能静默回退到共享池，否则
        // 「把 API Key 限定到某个账号」的语义会被破坏（请求会用到别的账号）。
        //
        // 历史 bug：markAccountRateLimited 会同时置 schedulable=false 并写入 temp_unavailable，
        // 而旧代码先判断 temp_unavailable 且仅打日志后继续向下执行，导致
        // CLAUDE_DEDICATED_RATE_LIMITED 永远不会抛出，专属 Key 被静默回退到共享池。
        const boundAccount = await redis.getClaudeAccount(apiKeyData.claudeAccountId)
        const allowDedicatedFallback = config.claude?.dedicatedAccountFallback === true

        const dedicatedUnavailableError = (reason) => {
          const error = new Error(`Dedicated Claude account is unavailable (${reason})`)
          error.code = 'CLAUDE_DEDICATED_UNAVAILABLE'
          error.accountId = apiKeyData.claudeAccountId
          error.reason = reason
          return error
        }

        if (
          !boundAccount ||
          boundAccount.isActive !== 'true' ||
          ['error', 'blocked', 'temp_error'].includes(boundAccount.status)
        ) {
          logger.warn(
            `⚠️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} is not available (isActive: ${boundAccount?.isActive}, status: ${boundAccount?.status})`
          )
          if (!allowDedicatedFallback) {
            throw dedicatedUnavailableError('inactive_or_error')
          }
        } else {
          // 1) 限流优先判断（必须早于 temp_unavailable / schedulable 判断）
          const rateLimitAutoStopped = boundAccount.rateLimitAutoStopped === 'true'
          const isRateLimited = await claudeAccountService.isAccountRateLimited(
            boundAccount.id,
            boundAccount
          )
          if (isRateLimited || (rateLimitAutoStopped && !isSchedulable(boundAccount.schedulable))) {
            const rateInfo = await claudeAccountService.getAccountRateLimitInfo(
              boundAccount.id,
              boundAccount
            )
            const error = new Error('Dedicated Claude account is rate limited')
            error.code = 'CLAUDE_DEDICATED_RATE_LIMITED'
            error.accountId = boundAccount.id
            error.rateLimitEndAt = rateInfo?.rateLimitEndAt || boundAccount.rateLimitEndAt || null
            throw error
          }

          // 2) 请求模型所属家族的独立限流（opus/sonnet/haiku/fable）
          if (requestedModelFamily) {
            // isAccountModelRateLimited 同时清理过期限流，无需先查一次。
            const isModelRateLimited = await claudeAccountService.isAccountModelRateLimited(
              boundAccount.id,
              requestedModelFamily,
              boundAccount
            )
            if (isModelRateLimited) {
              const info = await claudeAccountService.getAccountModelRateLimitInfo(
                boundAccount.id,
                requestedModelFamily,
                boundAccount
              )
              const error = new Error(
                `Dedicated Claude account reached its ${requestedModelFamily} model limit`
              )
              error.code = 'CLAUDE_DEDICATED_RATE_LIMITED'
              error.accountId = boundAccount.id
              error.rateLimitEndAt = info?.resetAt || null
              error.modelFamily = requestedModelFamily
              throw error
            }
          }

          // 3) 临时不可用（5xx / 529 / 超时等短暂抖动）
          const isTempUnavailable = await this.isAccountTemporarilyUnavailable(
            boundAccount.id,
            'claude-official'
          )
          if (isTempUnavailable) {
            logger.warn(
              `⏱️ Bound Claude OAuth account ${boundAccount.id} is temporarily unavailable`
            )
            if (!allowDedicatedFallback) {
              throw dedicatedUnavailableError('temporarily_unavailable')
            }
          } else if (!isSchedulable(boundAccount.schedulable)) {
            logger.warn(
              `⚠️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} is not schedulable (schedulable: ${boundAccount?.schedulable})`
            )
            if (!allowDedicatedFallback) {
              throw dedicatedUnavailableError('not_schedulable')
            }
          } else {
            logger.info(
              `🎯 Using bound dedicated Claude OAuth account: ${boundAccount.name} (${apiKeyData.claudeAccountId}) for API key ${apiKeyData.name}`
            )
            return {
              accountId: apiKeyData.claudeAccountId,
              accountType: 'claude-official'
            }
          }
        }
      }

      if (apiKeyData.claudeConsoleAccountId) {
        const accountId = apiKeyData.claudeConsoleAccountId
        if (await this._isAccountAvailable(accountId, 'claude-console', effectiveModel, false)) {
          return { accountId, accountType: 'claude-console' }
        }
        // 保留 Console 的共享池降级策略。
        logger.warn(`Bound Claude Console account ${accountId} unavailable, falling back to pool`)
      }

      if (sessionHash) {
        const mapped = await this._getSessionMapping(sessionHash)
        if (mapped) {
          if (
            await this._isAccountAvailable(mapped.accountId, mapped.accountType, effectiveModel)
          ) {
            await this._extendSessionMappingTTL(sessionHash)
            return mapped
          }
          await this._deleteSessionMapping(sessionHash)
        }
      }

      const availableAccounts = await this._getAllAvailableAccounts(apiKeyData, effectiveModel)
      if (availableAccounts.length === 0) {
        // 提供更详细的错误信息
        if (effectiveModel) {
          throw new Error(
            `No available Claude accounts support the requested model: ${effectiveModel}`
          )
        } else {
          throw new Error('No available Claude accounts (neither official nor console)')
        }
      }

      // 按优先级和最后使用时间排序
      const sortedAccounts = sortAccountsByPriority(availableAccounts)

      // 选择第一个账户
      const selectedAccount = sortedAccounts[0]

      // 如果有会话哈希，建立新的映射
      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType
        )
        logger.info(
          `🎯 Created new sticky session mapping: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) for session ${sessionHash}`
        )
      }

      logger.info(
        `🎯 Selected account: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) with priority ${selectedAccount.priority} for API key ${apiKeyData.name}`
      )

      return {
        accountId: selectedAccount.accountId,
        accountType: selectedAccount.accountType
      }
    } catch (error) {
      logger.error('❌ Failed to select account for API key:', error)
      throw error
    }
  }

  // 绑定账号只在入口检查一次。共享池、分组都按请求读取最新调度字段，不缓存账号状态。
  async _getAllAvailableAccounts(_apiKeyData, requestedModel = null, memberIds = null) {
    const family = getRateLimitModelFamily(requestedModel)
    const [official, consoles] = await Promise.all([
      getOfficialAccounts(memberIds, family),
      getConsoleAccounts(memberIds)
    ])
    // 分组中同一 ID 优先视为官方账号，与原先逐个查询的顺序一致。
    const officialIds = memberIds && new Set(official.map((a) => a.id))
    const officialPool = official.filter(
      (account) =>
        account.isActive === 'true' &&
        !['error', 'blocked', 'temp_error'].includes(account.status) &&
        (memberIds || !account.accountType || account.accountType === 'shared') &&
        isSchedulable(account.schedulable) &&
        this._isModelSupportedByAccount(account, 'claude-official', requestedModel)
    )
    const consolePool = consoles.filter((a) =>
      memberIds ? !officialIds.has(a.id) : a.accountType === 'shared'
    )
    const [officialCandidates, consoleCandidates] = await Promise.all([
      this._checkOfficialPool(officialPool, family),
      this._checkConsolePool(consolePool, requestedModel)
    ])
    const available = officialCandidates.concat(consoleCandidates.available)
    if (!available.length && consoleCandidates.full) {
      const error = new Error(
        'All available Claude Console accounts have reached their concurrency limit'
      )
      error.code = 'CONSOLE_ACCOUNT_CONCURRENCY_FULL'
      throw error
    }
    return available
  }

  async _checkOfficialPool(accounts, family) {
    if (!accounts.length) {
      return []
    }
    const unavailable = await upstreamErrorHelper.getTempUnavailableIds(
      accounts.map((a) => a.id),
      'claude-official'
    )
    const checked = await mapInBatches(accounts, async (account) => {
      if (
        unavailable.has(account.id) ||
        (await claudeAccountService.isAccountRateLimited(account.id, account)) ||
        (family &&
          (await claudeAccountService.isAccountModelRateLimited(account.id, family, account)))
      ) {
        return null
      }
      return asCandidate(account, 'claude-official')
    })
    return checked.filter(Boolean)
  }

  async _recoverConsoleAccount(account) {
    // 仅潜在恢复时回读，不能按已过期的快照把已停用的账号重新加入调度。
    if (account.blockedStatus === 'blocked' || account.status === 'account_blocked') {
      if (await claudeConsoleAccountService.isAccountBlocked(account.id, account)) {
        return null
      }
      ;[account] = await getConsoleAccounts([account.id])
    }
    if (account?.quotaStoppedAt || account?.status === 'quota_exceeded') {
      if (await claudeConsoleAccountService.isAccountQuotaExceeded(account.id, account)) {
        return null
      }
      ;[account] = await getConsoleAccounts([account.id])
    }
    return account
  }

  async _checkConsolePool(accounts, requestedModel) {
    const recovered = await mapInBatches(accounts, (account) =>
      this._recoverConsoleAccount(account)
    )
    const pool = recovered.filter(
      (account) =>
        account?.isActive &&
        account.status === 'active' &&
        isSchedulable(account.schedulable) &&
        !claudeConsoleAccountService.isSubscriptionExpired(account) &&
        this._isModelSupportedByAccount(account, 'claude-console', requestedModel)
    )
    if (!pool.length) {
      return { available: [], full: false }
    }

    // 无日限额的账号无需查询统计；有限额的账号共用一次当日费用索引。
    const quotaIds = pool.filter((a) => parseFloat(a.dailyQuota) > 0).map((a) => a.id)
    const [unavailable, costs, full] = await Promise.all([
      upstreamErrorHelper.getTempUnavailableIds(
        pool.map((a) => a.id),
        'claude-console'
      ),
      quotaIds.length
        ? redis.batchGetAccountDailyCost(quotaIds, { allowScanFallback: false })
        : null,
      getFullConsoleIds(pool)
    ])
    const checked = await mapInBatches(pool, async (account) => {
      if (
        parseFloat(account.dailyQuota) > 0 &&
        (await claudeConsoleAccountService.checkQuotaUsage(
          account.id,
          account,
          costs.get(account.id)
        ))
      ) {
        return null
      }
      if (
        unavailable.has(account.id) ||
        (await claudeConsoleAccountService.isAccountRateLimited(account.id, account))
      ) {
        return null
      }
      return account
    })
    const eligible = checked.filter(Boolean)
    const available = eligible
      .filter((a) => !full.has(a.id))
      .map((a) => asCandidate(a, 'claude-console'))
    return { available, full: eligible.length > 0 && !available.length }
  }

  // 🔍 检查账户是否可用
  // 只有已验证过专属 ID 或分组成员关系的路径可以检查非共享账号。
  async _isAccountAvailable(accountId, accountType, requestedModel = null, requireShared = true) {
    try {
      if (accountType === 'claude-official') {
        const account = await redis.getClaudeAccount(accountId)
        if (
          !account ||
          (requireShared && account.accountType && account.accountType !== 'shared') ||
          account.isActive !== 'true' ||
          account.status === 'error' ||
          account.status === 'blocked' ||
          account.status === 'temp_error'
        ) {
          return false
        }
        // 检查是否可调度
        if (!isSchedulable(account.schedulable)) {
          logger.info(`🚫 Account ${accountId} is not schedulable`)
          return false
        }

        // 检查模型兼容性
        if (
          !this._isModelSupportedByAccount(
            account,
            'claude-official',
            requestedModel,
            'in session check'
          )
        ) {
          return false
        }

        // 检查是否临时不可用
        if (await this.isAccountTemporarilyUnavailable(accountId, 'claude-official')) {
          return false
        }

        // 检查是否限流或过载
        const isRateLimited = await claudeAccountService.isAccountRateLimited(accountId, account)
        const isOverloaded = await claudeAccountService.isAccountOverloaded(accountId)
        if (isRateLimited || isOverloaded) {
          return false
        }

        const sessionModelFamily = getRateLimitModelFamily(requestedModel)
        if (sessionModelFamily) {
          const isModelRateLimited = await claudeAccountService.isAccountModelRateLimited(
            accountId,
            sessionModelFamily,
            account
          )
          if (isModelRateLimited) {
            logger.info(
              `🚫 Account ${accountId} skipped due to active ${sessionModelFamily} limit (session check)`
            )
            return false
          }
        }

        return true
      } else if (accountType === 'claude-console') {
        const [account] = await getConsoleAccounts([accountId])
        if (
          !account?.isActive ||
          (requireShared && account.accountType !== 'shared') ||
          !['active', 'overloaded'].includes(account.status) ||
          !isSchedulable(account.schedulable) ||
          !this._isModelSupportedByAccount(
            account,
            accountType,
            requestedModel,
            'in session check'
          ) ||
          claudeConsoleAccountService.isSubscriptionExpired(account) ||
          (await claudeConsoleAccountService.isAccountBlocked(accountId, account)) ||
          (await claudeConsoleAccountService.checkQuotaUsage(accountId, account)) ||
          (await this.isAccountTemporarilyUnavailable(accountId, accountType)) ||
          (await claudeConsoleAccountService.isAccountRateLimited(accountId, account)) ||
          (await claudeConsoleAccountService.isAccountQuotaExceeded(accountId, account)) ||
          (await claudeConsoleAccountService.isAccountOverloaded(accountId, account))
        ) {
          return false
        }
        return (
          account.maxConcurrentTasks <= 0 ||
          (await redis.getConsoleAccountConcurrency(accountId)) < account.maxConcurrentTasks
        )
      }
      return false
    } catch (error) {
      logger.warn(`⚠️ Failed to check account availability: ${accountId}`, error)
      return false
    }
  }

  // 🔗 获取会话映射
  async _getSessionMapping(sessionHash) {
    const client = redis.getClientSafe()
    const mappingData = await client.get(`${this.SESSION_MAPPING_PREFIX}${sessionHash}`)

    if (mappingData) {
      try {
        return JSON.parse(mappingData)
      } catch (error) {
        logger.warn('⚠️ Failed to parse session mapping:', error)
        return null
      }
    }

    return null
  }

  // 💾 设置会话映射
  async _setSessionMapping(sessionHash, accountId, accountType) {
    const client = redis.getClientSafe()
    const mappingData = JSON.stringify({ accountId, accountType })
    // 依据配置设置TTL（小时）
    const appConfig = require('../../../config/config')
    const ttlHours = appConfig.session?.stickyTtlHours || 1
    const ttlSeconds = Math.max(1, Math.floor(ttlHours * 60 * 60))
    await client.setex(`${this.SESSION_MAPPING_PREFIX}${sessionHash}`, ttlSeconds, mappingData)
  }

  // 🗑️ 删除会话映射
  async _deleteSessionMapping(sessionHash) {
    const client = redis.getClientSafe()
    await client.del(`${this.SESSION_MAPPING_PREFIX}${sessionHash}`)
  }

  /**
   * 🧹 公共方法：清理粘性会话映射（用于并发满额时的降级处理）
   * @param {string} sessionHash - 会话哈希值
   */
  async clearSessionMapping(sessionHash) {
    // 防御空会话哈希
    if (!sessionHash || typeof sessionHash !== 'string') {
      logger.debug('⚠️ Skipping session mapping clear - invalid sessionHash')
      return
    }

    try {
      await this._deleteSessionMapping(sessionHash)
      logger.info(
        `🧹 Cleared sticky session mapping for session: ${sessionHash.substring(0, 8)}...`
      )
    } catch (error) {
      logger.error(`❌ Failed to clear session mapping for ${sessionHash}:`, error)
      throw error
    }
  }

  // 🔁 续期统一调度会话映射TTL（针对 unified_claude_session_mapping:* 键），遵循会话配置
  async _extendSessionMappingTTL(sessionHash) {
    try {
      const renewalThresholdMinutes = config.session?.renewalThresholdMinutes || 0
      if (!renewalThresholdMinutes) {
        return true
      }
      const client = redis.getClientSafe()
      const key = `${this.SESSION_MAPPING_PREFIX}${sessionHash}`
      const remainingTTL = await client.ttl(key)

      // -2: key 不存在；-1: 无过期时间
      if (remainingTTL === -2) {
        return false
      }
      if (remainingTTL === -1) {
        return true
      }

      const ttlHours = config.session?.stickyTtlHours || 1
      const fullTTL = Math.max(1, Math.floor(ttlHours * 60 * 60))
      const threshold = Math.max(0, Math.floor(renewalThresholdMinutes * 60))

      if (remainingTTL < threshold) {
        await client.expire(key, fullTTL)
        logger.debug(
          `🔄 Renewed unified session TTL: ${sessionHash} (was ${Math.round(remainingTTL / 60)}m, renewed to ${ttlHours}h)`
        )
      } else {
        logger.debug(
          `✅ Unified session TTL sufficient: ${sessionHash} (remaining ${Math.round(remainingTTL / 60)}m)`
        )
      }
      return true
    } catch (error) {
      logger.error('❌ Failed to extend unified session TTL:', error)
      return false
    }
  }

  // ⏱️ 标记账户为临时不可用状态（用于5xx等临时故障，默认5分钟后自动恢复）
  async markAccountTemporarilyUnavailable(
    accountId,
    accountType,
    sessionHash = null,
    ttlSeconds = null,
    statusCode = 500
  ) {
    try {
      await upstreamErrorHelper.markTempUnavailable(accountId, accountType, statusCode, ttlSeconds)
      if (sessionHash) {
        await this._deleteSessionMapping(sessionHash)
      }
      return { success: true }
    } catch (error) {
      logger.error(`❌ Failed to mark account temporarily unavailable: ${accountId}`, error)
      return { success: false }
    }
  }

  // 🔍 检查账户是否临时不可用
  async isAccountTemporarilyUnavailable(accountId, accountType) {
    return upstreamErrorHelper.isTempUnavailable(accountId, accountType)
  }

  // 🚫 标记账户为限流状态
  async markAccountRateLimited(
    accountId,
    accountType,
    sessionHash = null,
    rateLimitResetTimestamp = null
  ) {
    try {
      if (accountType === 'claude-official') {
        await claudeAccountService.markAccountRateLimited(
          accountId,
          sessionHash,
          rateLimitResetTimestamp
        )
      } else if (accountType === 'claude-console') {
        await claudeConsoleAccountService.markAccountRateLimited(accountId)
      }

      // 删除会话映射
      if (sessionHash) {
        await this._deleteSessionMapping(sessionHash)
      }

      return { success: true }
    } catch (error) {
      logger.error(
        `❌ Failed to mark account as rate limited: ${accountId} (${accountType})`,
        error
      )
      throw error
    }
  }

  // ✅ 移除账户的限流状态
  async removeAccountRateLimit(accountId, accountType) {
    try {
      if (accountType === 'claude-official') {
        await claudeAccountService.removeAccountRateLimit(accountId)
      } else if (accountType === 'claude-console') {
        await claudeConsoleAccountService.removeAccountRateLimit(accountId)
      }

      return { success: true }
    } catch (error) {
      logger.error(
        `❌ Failed to remove rate limit for account: ${accountId} (${accountType})`,
        error
      )
      throw error
    }
  }

  // 🔍 检查账户是否处于限流状态
  async isAccountRateLimited(accountId, accountType) {
    try {
      if (accountType === 'claude-official') {
        return await claudeAccountService.isAccountRateLimited(accountId)
      } else if (accountType === 'claude-console') {
        return await claudeConsoleAccountService.isAccountRateLimited(accountId)
      }
      return false
    } catch (error) {
      logger.error(`❌ Failed to check rate limit status: ${accountId} (${accountType})`, error)
      return false
    }
  }

  // 🚫 标记账户为未授权状态（401错误）
  async markAccountUnauthorized(accountId, accountType, sessionHash = null) {
    try {
      // 只处理 claude-official 账户
      if (accountType === 'claude-official') {
        await claudeAccountService.markAccountUnauthorized(accountId, sessionHash)

        // 删除会话映射
        if (sessionHash) {
          await this._deleteSessionMapping(sessionHash)
        }

        logger.warn(`🚫 Account ${accountId} marked as unauthorized due to consecutive 401 errors`)
      } else {
        logger.info(
          `ℹ️ Skipping unauthorized marking for non-Claude OAuth account: ${accountId} (${accountType})`
        )
      }

      return { success: true }
    } catch (error) {
      logger.error(
        `❌ Failed to mark account as unauthorized: ${accountId} (${accountType})`,
        error
      )
      throw error
    }
  }

  // 🚫 标记账户为被封锁状态（403错误）
  async markAccountBlocked(accountId, accountType, sessionHash = null) {
    try {
      // 只处理 claude-official 账户
      if (accountType === 'claude-official') {
        await claudeAccountService.markAccountBlocked(accountId, sessionHash)

        // 删除会话映射
        if (sessionHash) {
          await this._deleteSessionMapping(sessionHash)
        }

        logger.warn(`🚫 Account ${accountId} marked as blocked due to 403 error`)
      } else {
        logger.info(
          `ℹ️ Skipping blocked marking for non-Claude OAuth account: ${accountId} (${accountType})`
        )
      }

      return { success: true }
    } catch (error) {
      logger.error(`❌ Failed to mark account as blocked: ${accountId} (${accountType})`, error)
      throw error
    }
  }

  // 🚫 标记Claude Console账户为封锁状态（模型不支持）
  async blockConsoleAccount(accountId, reason) {
    try {
      await claudeConsoleAccountService.blockAccount(accountId, reason)
      return { success: true }
    } catch (error) {
      logger.error(`❌ Failed to block console account: ${accountId}`, error)
      throw error
    }
  }

  // 👥 从分组中选择账户
  async selectAccountFromGroup(groupId, sessionHash = null, requestedModel = null) {
    try {
      const group = await accountGroupService.getGroup(groupId)
      if (!group || group.platform !== 'claude') {
        throw new Error(`Claude group ${groupId} not found`)
      }
      const [memberIds, mapped] = await Promise.all([
        accountGroupService.getGroupMembers(groupId),
        sessionHash ? this._getSessionMapping(sessionHash) : null
      ])
      if (mapped) {
        if (
          memberIds.includes(mapped.accountId) &&
          (await this._isAccountAvailable(
            mapped.accountId,
            mapped.accountType,
            requestedModel,
            false
          ))
        ) {
          await this._extendSessionMappingTTL(sessionHash)
          return mapped
        }
        await this._deleteSessionMapping(sessionHash)
      }
      if (!memberIds.length) {
        throw new Error(`Group ${group.name} has no members`)
      }

      const availableAccounts = await this._getAllAvailableAccounts(null, requestedModel, memberIds)
      if (availableAccounts.length === 0) {
        throw new Error(`No available accounts in group ${group.name}`)
      }

      // 使用现有的优先级排序逻辑
      const sortedAccounts = sortAccountsByPriority(availableAccounts)

      // 选择第一个账户
      const selectedAccount = sortedAccounts[0]

      // 如果有会话哈希，建立新的映射
      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType
        )
        logger.info(
          `🎯 Created new sticky session mapping in group: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) for session ${sessionHash}`
        )
      }

      logger.info(
        `🎯 Selected account from group ${group.name}: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) with priority ${selectedAccount.priority}`
      )

      return {
        accountId: selectedAccount.accountId,
        accountType: selectedAccount.accountType
      }
    } catch (error) {
      logger.error(`❌ Failed to select account from group ${groupId}:`, error)
      throw error
    }
  }

  // 强制绑定也必须满足当前 Key 的账户范围和模型、限流检查。
  async _isAccountAvailableForSessionBinding(
    accountId,
    accountType,
    requestedModel = null,
    apiKeyData = {}
  ) {
    if (accountType !== 'claude-official') {
      return false
    }
    const boundId = apiKeyData.claudeAccountId
    if (boundId?.startsWith('group:')) {
      const groupId = boundId.slice('group:'.length)
      const group = await accountGroupService.getGroup(groupId)
      if (
        group?.platform !== 'claude' ||
        !(await accountGroupService.getGroupMembers(groupId)).includes(accountId)
      ) {
        return false
      }
    } else if (boundId ? boundId !== accountId : apiKeyData.claudeConsoleAccountId) {
      return false
    }
    return this._isAccountAvailable(accountId, accountType, requestedModel, !boundId)
  }
}

module.exports = new UnifiedClaudeScheduler()
