const claudeAccountService = require('../account/claudeAccountService')
const claudeConsoleAccountService = require('../account/claudeConsoleAccountService')
const accountGroupService = require('../accountGroupService')
const redis = require('../../models/redis')
const logger = require('../../utils/logger')
const { isOpus45OrNewer, getRateLimitModelFamily } = require('../../utils/modelHelper')
const { isSchedulable, sortAccountsByPriority } = require('../../utils/commonHelper')
const upstreamErrorHelper = require('../../utils/upstreamErrorHelper')
const hotPathCache = require('../../utils/hotPathCache')
const config = require('../../../config/config')

// 🚀 Claude 粘性会话映射进程内热缓存（默认 2s TTL，写/删/限流/封禁/401 即时失效）与 60s 续期节流
const claudeStickySessionCache = hotPathCache.createCache('scheduler:claude:sticky_session', {
  ttlMs: 2000,
  ttlEnv: 'HOT_CACHE_STICKY_SESSION_TTL_MS',
  maxEntries: 50000
})
const claudeStickyExtendThrottle = hotPathCache.createThrottle('scheduler:claude:sticky_extend', {
  intervalMs: 60000,
  intervalEnv: 'HOT_CACHE_STICKY_EXTEND_INTERVAL_MS',
  maxEntries: 50000
})

/**
 * Check if account is Pro (not Max)
 *
 * Pro accounts can be identified by either:
 *   1. API real-time data: hasClaudePro=true && hasClaudeMax=false
 *   2. Local config data: accountType='claude_pro'
 *
 * Account type restrictions for Opus models:
 *   - Free account: No Opus access at all
 *   - Pro account: Only Opus 4.5+ (new versions)
 *   - Max account: All Opus versions (legacy 3.x, 4.0, 4.1 and new 4.5+)
 *
 * @param {Object} info - Subscription info object
 * @returns {boolean} - true if Pro account (not Free, not Max)
 */
function isProAccount(info) {
  if (info.hasClaudePro === true && info.hasClaudeMax !== true) {
    return true
  }
  return info.accountType === 'claude_pro'
}

class UnifiedClaudeScheduler {
  constructor() {
    this.SESSION_MAPPING_PREFIX = 'unified_claude_session_mapping:'
  }

  // 🔍 检查账户是否支持请求的模型（仅支持 claude-official 与 claude-console）
  _isModelSupportedByAccount(account, accountType, requestedModel, context = '') {
    if (!requestedModel) {
      return true
    }

    if (accountType === 'claude-official') {
      const lowerModel = requestedModel.toLowerCase()
      const isClaudeOfficialModel =
        lowerModel.startsWith('claude-') ||
        lowerModel.includes('claude') ||
        lowerModel.includes('sonnet') ||
        lowerModel.includes('opus') ||
        lowerModel.includes('haiku') ||
        lowerModel.includes('fable')

      if (!isClaudeOfficialModel) {
        logger.info(
          `🚫 Claude official account ${account.name} does not support non-Claude model ${requestedModel}${context ? ` ${context}` : ''}`
        )
        return false
      }

      if (lowerModel.includes('opus')) {
        const isNewOpus = isOpus45OrNewer(requestedModel)

        if (account.subscriptionInfo) {
          try {
            const info =
              typeof account.subscriptionInfo === 'string'
                ? JSON.parse(account.subscriptionInfo)
                : account.subscriptionInfo

            if (info.accountType === 'free') {
              logger.info(
                `🚫 Claude account ${account.name} (Free) does not support Opus model${context ? ` ${context}` : ''}`
              )
              return false
            }

            if (isProAccount(info)) {
              if (!isNewOpus) {
                logger.info(
                  `🚫 Claude account ${account.name} (Pro) does not support legacy Opus model${context ? ` ${context}` : ''}`
                )
                return false
              }
              return true
            }
          } catch {
            logger.debug(
              `Account ${account.name} has invalid subscriptionInfo${context ? ` ${context}` : ''}, assuming Max`
            )
          }
        }
      }
    }

    if (accountType === 'claude-console' && account.supportedModels) {
      if (Array.isArray(account.supportedModels)) {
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

  // 🚀 热路径读取辅助方法（在测试桩未覆盖时走短 TTL + singleflight 缓存与 pipeline 批处理）
  async _getClaudeAccountFast(accountId) {
    if (
      typeof redis.getClaudeAccountCached === 'function' &&
      !redis.getClaudeAccount?._isMockFunction
    ) {
      return redis.getClaudeAccountCached(accountId)
    }
    return redis.getClaudeAccount(accountId)
  }

  async _getAllClaudeAccountsFast() {
    if (
      typeof claudeAccountService.getAccountsForScheduling === 'function' &&
      !claudeAccountService.getAccountsForScheduling?._isMockFunction &&
      !redis.getAllClaudeAccounts?._isMockFunction
    ) {
      return claudeAccountService.getAccountsForScheduling()
    }
    if (
      typeof redis.getAllClaudeAccountsCached === 'function' &&
      !redis.getAllClaudeAccounts?._isMockFunction
    ) {
      return redis.getAllClaudeAccountsCached()
    }
    return redis.getAllClaudeAccounts()
  }

  async _getConsoleAccountFast(accountId) {
    if (
      typeof claudeConsoleAccountService.getAccountForScheduling === 'function' &&
      !claudeConsoleAccountService.getAccount?._isMockFunction
    ) {
      return claudeConsoleAccountService.getAccountForScheduling(accountId)
    }
    return claudeConsoleAccountService.getAccount(accountId)
  }

  async _getAllConsoleAccountsFast() {
    if (
      typeof claudeConsoleAccountService.getAccountsForScheduling === 'function' &&
      !claudeConsoleAccountService.getAllAccounts?._isMockFunction
    ) {
      return claudeConsoleAccountService.getAccountsForScheduling()
    }
    return claudeConsoleAccountService.getAllAccounts()
  }

  async _batchCheckTempUnavailable(accountIds, accountType) {
    const map = new Map()
    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      return map
    }
    const isSpied =
      this.isAccountTemporarilyUnavailable !==
        UnifiedClaudeScheduler.prototype.isAccountTemporarilyUnavailable ||
      Boolean(this.isAccountTemporarilyUnavailable?._isMockFunction) ||
      Boolean(upstreamErrorHelper.isTempUnavailable?._isMockFunction)

    if (!isSpied && typeof redis.batchIsTempUnavailable === 'function') {
      return redis.batchIsTempUnavailable(accountIds, accountType)
    }

    const results = await Promise.all(
      accountIds.map((id) => this.isAccountTemporarilyUnavailable(id, accountType))
    )
    accountIds.forEach((id, idx) => map.set(id, Boolean(results[idx])))
    return map
  }

  async _batchGetConsoleConcurrency(accountIds) {
    const map = new Map()
    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      return map
    }
    if (
      typeof redis.batchGetConsoleAccountConcurrency === 'function' &&
      !redis.getConsoleAccountConcurrency?._isMockFunction
    ) {
      return redis.batchGetConsoleAccountConcurrency(accountIds)
    }
    const counts = await Promise.all(accountIds.map((id) => redis.getConsoleAccountConcurrency(id)))
    accountIds.forEach((id, idx) => map.set(id, counts[idx] || 0))
    return map
  }

  // 🎯 统一调度 Claude 账号（仅 claude-official 与 claude-console）
  async selectAccountForApiKey(
    apiKeyData,
    sessionHash = null,
    requestedModel = null,
    forcedAccount = null
  ) {
    try {
      // 🔒 全局会话绑定：仅 claude-official 类型受强制绑定限制
      if (forcedAccount && forcedAccount.accountId && forcedAccount.accountType) {
        if (forcedAccount.accountType !== 'claude-official') {
          logger.debug(
            `🔗 Session binding ignored for non-official account type: ${forcedAccount.accountType}, proceeding with normal scheduling`
          )
        } else {
          logger.debug(
            `🔗 Forced session binding detected: ${forcedAccount.accountId} (${forcedAccount.accountType})`
          )

          const isAvailable = await this._isAccountAvailableForSessionBinding(
            forcedAccount.accountId,
            forcedAccount.accountType,
            requestedModel
          )

          if (isAvailable) {
            logger.debug(
              `✅ Using forced session binding account: ${forcedAccount.accountId} (${forcedAccount.accountType})`
            )
            return {
              accountId: forcedAccount.accountId,
              accountType: forcedAccount.accountType
            }
          }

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

      const effectiveModel =
        typeof requestedModel === 'string' ? requestedModel.trim() || null : requestedModel
      const requestedModelFamily = getRateLimitModelFamily(effectiveModel)

      // 1. 检查 Claude OAuth 专属账户或分组绑定
      if (apiKeyData.claudeAccountId) {
        if (apiKeyData.claudeAccountId.startsWith('group:')) {
          const groupId = apiKeyData.claudeAccountId.replace('group:', '')
          logger.debug(
            `🎯 API key ${apiKeyData.name} is bound to group ${groupId}, selecting from group`
          )
          return await this.selectAccountFromGroup(groupId, sessionHash, effectiveModel)
        }

        const boundAccount = await this._getClaudeAccountFast(apiKeyData.claudeAccountId)
        const allowDedicatedFallback = config.claude?.dedicatedAccountFallback === true

        const dedicatedUnavailableError = (reason) => {
          const error = new Error(`Dedicated Claude account is unavailable (${reason})`)
          error.code = 'CLAUDE_DEDICATED_UNAVAILABLE'
          error.accountId = apiKeyData.claudeAccountId
          error.reason = reason
          return error
        }

        if (!boundAccount || boundAccount.isActive !== 'true' || boundAccount.status === 'error') {
          logger.warn(
            `⚠️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} is not available (isActive: ${boundAccount?.isActive}, status: ${boundAccount?.status})`
          )
          if (!allowDedicatedFallback) {
            throw dedicatedUnavailableError('inactive_or_error')
          }
        } else {
          // 1) 账号级限流优先判断（早于 temp_unavailable / schedulable）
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

          // 2) 请求模型所属家族独立限流（opus/sonnet/haiku/fable）
          if (requestedModelFamily) {
            await claudeAccountService.clearExpiredModelRateLimit(
              boundAccount.id,
              requestedModelFamily,
              boundAccount
            )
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

          // 3) 临时不可用或不可调度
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
            logger.debug(
              `🎯 Using bound dedicated Claude OAuth account: ${boundAccount.name} (${apiKeyData.claudeAccountId}) for API key ${apiKeyData.name}`
            )
            return {
              accountId: apiKeyData.claudeAccountId,
              accountType: 'claude-official'
            }
          }
        }
      }

      // 2. 检查 Claude Console 专属账户绑定
      if (apiKeyData.claudeConsoleAccountId) {
        const boundConsoleAccount = await this._getConsoleAccountFast(
          apiKeyData.claudeConsoleAccountId
        )
        if (
          boundConsoleAccount &&
          boundConsoleAccount.isActive === true &&
          boundConsoleAccount.status === 'active' &&
          isSchedulable(boundConsoleAccount.schedulable)
        ) {
          const isTempUnavailable = await this.isAccountTemporarilyUnavailable(
            boundConsoleAccount.id,
            'claude-console'
          )
          if (isTempUnavailable) {
            logger.warn(
              `⏱️ Bound Claude Console account ${boundConsoleAccount.id} is temporarily unavailable, falling back to pool`
            )
          } else {
            logger.debug(
              `🎯 Using bound dedicated Claude Console account: ${boundConsoleAccount.name} (${apiKeyData.claudeConsoleAccountId}) for API key ${apiKeyData.name}`
            )
            return {
              accountId: apiKeyData.claudeConsoleAccountId,
              accountType: 'claude-console'
            }
          }
        } else {
          logger.warn(
            `⚠️ Bound Claude Console account ${apiKeyData.claudeConsoleAccountId} is not available (isActive: ${boundConsoleAccount?.isActive}, status: ${boundConsoleAccount?.status}, schedulable: ${boundConsoleAccount?.schedulable}), falling back to pool`
          )
        }
      }

      // 3. 粘性会话映射检查
      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash)
        if (mappedAccount) {
          const isAvailable = await this._isAccountAvailable(
            mappedAccount.accountId,
            mappedAccount.accountType,
            effectiveModel
          )
          if (isAvailable) {
            await this._extendSessionMappingTTL(sessionHash)
            logger.debug(
              `🎯 Using sticky session account: ${mappedAccount.accountId} (${mappedAccount.accountType}) for session ${sessionHash}`
            )
            return mappedAccount
          }
          logger.warn(
            `⚠️ Mapped account ${mappedAccount.accountId} is no longer available, selecting new account`
          )
          await this._deleteSessionMapping(sessionHash)
        }
      }

      // 4. 从共享账户池中选择最优可用账户
      const availableAccounts = await this._getAllAvailableAccounts(apiKeyData, effectiveModel)

      if (availableAccounts.length === 0) {
        if (effectiveModel) {
          throw new Error(
            `No available Claude accounts support the requested model: ${effectiveModel}`
          )
        }
        throw new Error('No available Claude accounts (neither official nor console)')
      }

      const sortedAccounts = sortAccountsByPriority(availableAccounts)
      const selectedAccount = sortedAccounts[0]

      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType
        )
        logger.debug(
          `🎯 Created new sticky session mapping: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) for session ${sessionHash}`
        )
      }

      logger.debug(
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

  // 📋 获取所有可用账户（仅合并 claude-official 和 claude-console）
  async _getAllAvailableAccounts(apiKeyData, requestedModel = null) {
    const availableAccounts = []
    const requestedModelFamily = getRateLimitModelFamily(requestedModel)

    // 1. 检查 Claude OAuth 账户绑定
    if (apiKeyData.claudeAccountId) {
      const boundAccount = await this._getClaudeAccountFast(apiKeyData.claudeAccountId)
      if (
        boundAccount &&
        boundAccount.isActive === 'true' &&
        boundAccount.status !== 'error' &&
        boundAccount.status !== 'blocked' &&
        boundAccount.status !== 'temp_error'
      ) {
        if (await this.isAccountTemporarilyUnavailable(boundAccount.id, 'claude-official')) {
          logger.warn(
            `⏱️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} is temporarily unavailable in pool selection, falling back to shared pool`
          )
        } else {
          const isRateLimited = await claudeAccountService.isAccountRateLimited(
            boundAccount.id,
            boundAccount
          )
          if (isRateLimited) {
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

          const boundModelRateLimited = requestedModelFamily
            ? await claudeAccountService.isAccountModelRateLimited(
                boundAccount.id,
                requestedModelFamily,
                boundAccount
              )
            : false

          if (boundModelRateLimited) {
            logger.warn(
              `⏱️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} hit its ${requestedModelFamily} limit in pool selection, falling back to shared pool`
            )
          } else if (!isSchedulable(boundAccount.schedulable)) {
            logger.warn(
              `⚠️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} is not schedulable (schedulable: ${boundAccount?.schedulable})`
            )
          } else {
            logger.debug(
              `🎯 Using bound dedicated Claude OAuth account: ${boundAccount.name} (${apiKeyData.claudeAccountId})`
            )
            return [
              {
                ...boundAccount,
                accountId: boundAccount.id,
                accountType: 'claude-official',
                priority: parseInt(boundAccount.priority) || 50,
                lastUsedAt: boundAccount.lastUsedAt || '0'
              }
            ]
          }
        }
      } else {
        logger.warn(
          `⚠️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} is not available (isActive: ${boundAccount?.isActive}, status: ${boundAccount?.status})`
        )
      }
    }

    // 2. 检查 Claude Console 账户绑定
    if (apiKeyData.claudeConsoleAccountId) {
      const boundConsoleAccount = await this._getConsoleAccountFast(
        apiKeyData.claudeConsoleAccountId
      )
      if (
        boundConsoleAccount &&
        boundConsoleAccount.isActive === true &&
        boundConsoleAccount.status === 'active' &&
        isSchedulable(boundConsoleAccount.schedulable)
      ) {
        try {
          await claudeConsoleAccountService.checkQuotaUsage(
            boundConsoleAccount.id,
            boundConsoleAccount
          )
        } catch (e) {
          logger.warn(
            `Failed to check quota for bound Claude Console account ${boundConsoleAccount.name}: ${e.message}`
          )
        }

        const [isTempUnavailable, isRateLimited, isQuotaExceeded] = await Promise.all([
          this.isAccountTemporarilyUnavailable(boundConsoleAccount.id, 'claude-console'),
          claudeConsoleAccountService.isAccountRateLimited(
            boundConsoleAccount.id,
            boundConsoleAccount
          ),
          claudeConsoleAccountService.isAccountQuotaExceeded(
            boundConsoleAccount.id,
            boundConsoleAccount
          )
        ])

        if (!isTempUnavailable && !isRateLimited && !isQuotaExceeded) {
          logger.debug(
            `🎯 Using bound dedicated Claude Console account: ${boundConsoleAccount.name} (${apiKeyData.claudeConsoleAccountId})`
          )
          return [
            {
              ...boundConsoleAccount,
              accountId: boundConsoleAccount.id,
              accountType: 'claude-console',
              priority: parseInt(boundConsoleAccount.priority) || 50,
              lastUsedAt: boundConsoleAccount.lastUsedAt || '0'
            }
          ]
        }
      } else {
        logger.warn(
          `⚠️ Bound Claude Console account ${apiKeyData.claudeConsoleAccountId} is not available (isActive: ${boundConsoleAccount?.isActive}, status: ${boundConsoleAccount?.status}, schedulable: ${boundConsoleAccount?.schedulable})`
        )
      }
    }

    // 3. 获取官方 Claude OAuth 共享池账户（短 TTL 缓存 + 批量 TTL pipeline）
    const claudeAccounts = await this._getAllClaudeAccountsFast()
    const claudeCandidates = []
    for (const account of claudeAccounts) {
      if (
        account.isActive === 'true' &&
        account.status !== 'error' &&
        account.status !== 'blocked' &&
        account.status !== 'temp_error' &&
        (account.accountType === 'shared' || !account.accountType) &&
        isSchedulable(account.schedulable) &&
        this._isModelSupportedByAccount(account, 'claude-official', requestedModel)
      ) {
        claudeCandidates.push(account)
      }
    }

    if (claudeCandidates.length > 0) {
      const claudeTempMap = await this._batchCheckTempUnavailable(
        claudeCandidates.map((a) => a.id),
        'claude-official'
      )
      for (const account of claudeCandidates) {
        if (claudeTempMap.get(account.id)) {
          logger.debug(
            `⏭️ Skipping Claude Official account ${account.name} - temporarily unavailable`
          )
          continue
        }

        const isRateLimited = await claudeAccountService.isAccountRateLimited(account.id, account)
        if (isRateLimited) {
          continue
        }

        if (requestedModelFamily) {
          const isModelRateLimited = await claudeAccountService.isAccountModelRateLimited(
            account.id,
            requestedModelFamily,
            account
          )
          if (isModelRateLimited) {
            logger.info(
              `🚫 Skipping account ${account.name} (${account.id}) due to active ${requestedModelFamily} limit`
            )
            continue
          }
        }

        availableAccounts.push({
          ...account,
          accountId: account.id,
          accountType: 'claude-official',
          priority: parseInt(account.priority) || 50,
          lastUsedAt: account.lastUsedAt || '0'
        })
      }
    }

    // 4. 获取 Claude Console 共享池账户（短 TTL 缓存 + 批量状态/费用/并发 pipeline）
    const consoleAccounts = await this._getAllConsoleAccountsFast()
    logger.debug(`📋 Found ${consoleAccounts.length} total Claude Console accounts`)

    let consoleAccountsEligibleCount = 0
    let consoleAccountsExcludedByConcurrency = 0
    const accountsNeedingConcurrencyCheck = []
    const eligibleConsoleCandidates = []

    for (const account of consoleAccounts) {
      const wasBlocked = await claudeConsoleAccountService.isAccountBlocked(account.id, account)

      let currentAccount = account
      if (wasBlocked === false && account.status === 'account_blocked') {
        const freshAccount = await this._getConsoleAccountFast(account.id)
        if (freshAccount) {
          currentAccount = freshAccount
          logger.info(`🔄 Account ${account.name} was recovered from blocked status`)
        }
      }

      if (currentAccount.status === 'quota_exceeded') {
        const isStillExceeded = await claudeConsoleAccountService.isAccountQuotaExceeded(
          currentAccount.id,
          currentAccount
        )
        if (!isStillExceeded) {
          const refreshedAccount = await this._getConsoleAccountFast(currentAccount.id)
          if (refreshedAccount) {
            currentAccount = refreshedAccount
            logger.info(`✅ Account ${currentAccount.name} recovered from quota_exceeded status`)
          }
        }
      }

      logger.debug(
        `🔍 Checking Claude Console account: ${currentAccount.name} - isActive: ${currentAccount.isActive}, status: ${currentAccount.status}, accountType: ${currentAccount.accountType}, schedulable: ${currentAccount.schedulable}`
      )

      if (
        currentAccount.isActive === true &&
        currentAccount.status === 'active' &&
        currentAccount.accountType === 'shared' &&
        isSchedulable(currentAccount.schedulable)
      ) {
        if (!this._isModelSupportedByAccount(currentAccount, 'claude-console', requestedModel)) {
          continue
        }

        if (claudeConsoleAccountService.isSubscriptionExpired(currentAccount)) {
          logger.debug(
            `⏰ Claude Console account ${currentAccount.name} (${currentAccount.id}) expired at ${currentAccount.subscriptionExpiresAt}`
          )
          continue
        }

        eligibleConsoleCandidates.push(currentAccount)
      } else {
        logger.debug(
          `❌ Claude Console account ${currentAccount.name} not eligible - isActive: ${currentAccount.isActive}, status: ${currentAccount.status}, accountType: ${currentAccount.accountType}, schedulable: ${currentAccount.schedulable}`
        )
      }
    }

    if (eligibleConsoleCandidates.length > 0) {
      const quotaCandidateIds = eligibleConsoleCandidates
        .filter((acc) => parseFloat(acc.dailyQuota || '0') > 0 && !acc.quotaStoppedAt)
        .map((acc) => acc.id)

      const [dailyCostMap, consoleTempMap] = await Promise.all([
        quotaCandidateIds.length > 0 && typeof redis.batchGetAccountDailyCost === 'function'
          ? redis.batchGetAccountDailyCost(quotaCandidateIds).catch(() => null)
          : Promise.resolve(null),
        this._batchCheckTempUnavailable(
          eligibleConsoleCandidates.map((acc) => acc.id),
          'claude-console'
        )
      ])

      for (const candidate of eligibleConsoleCandidates) {
        let currentAccount = candidate
        try {
          const preloadedCost = dailyCostMap ? dailyCostMap.get(currentAccount.id) : undefined
          await claudeConsoleAccountService.checkQuotaUsage(
            currentAccount.id,
            currentAccount,
            preloadedCost
          )
          if (
            preloadedCost !== undefined &&
            parseFloat(currentAccount.dailyQuota || '0') > 0 &&
            preloadedCost >= parseFloat(currentAccount.dailyQuota || '0')
          ) {
            const updated = await this._getConsoleAccountFast(currentAccount.id)
            if (updated) {
              currentAccount = updated
            }
          }
        } catch (e) {
          logger.warn(
            `Failed to check quota for Claude Console account ${currentAccount.name}: ${e.message}`
          )
        }

        if (!isSchedulable(currentAccount.schedulable)) {
          continue
        }

        if (consoleTempMap.get(currentAccount.id)) {
          logger.debug(
            `⏭️ Skipping Claude Console account ${currentAccount.name} - temporarily unavailable`
          )
          continue
        }

        const isRateLimited = await claudeConsoleAccountService.isAccountRateLimited(
          currentAccount.id,
          currentAccount
        )
        const isQuotaExceeded = await claudeConsoleAccountService.isAccountQuotaExceeded(
          currentAccount.id,
          currentAccount
        )

        if (!isRateLimited && !isQuotaExceeded) {
          consoleAccountsEligibleCount++
          if (currentAccount.maxConcurrentTasks > 0) {
            accountsNeedingConcurrencyCheck.push(currentAccount)
          } else {
            availableAccounts.push({
              ...currentAccount,
              accountId: currentAccount.id,
              accountType: 'claude-console',
              priority: parseInt(currentAccount.priority) || 50,
              lastUsedAt: currentAccount.lastUsedAt || '0'
            })
            logger.debug(
              `✅ Added Claude Console account to available pool: ${currentAccount.name} (priority: ${currentAccount.priority}, no concurrency limit)`
            )
          }
        } else {
          if (isRateLimited) {
            logger.warn(`⚠️ Claude Console account ${currentAccount.name} is rate limited`)
          }
          if (isQuotaExceeded) {
            logger.warn(`💰 Claude Console account ${currentAccount.name} quota exceeded`)
          }
        }
      }
    }

    if (accountsNeedingConcurrencyCheck.length > 0) {
      logger.debug(
        `🚀 Batch checking concurrency for ${accountsNeedingConcurrencyCheck.length} accounts`
      )

      const concurrencyMap = await this._batchGetConsoleConcurrency(
        accountsNeedingConcurrencyCheck.map((account) => account.id)
      )

      for (const account of accountsNeedingConcurrencyCheck) {
        const currentConcurrency = concurrencyMap.get(account.id) || 0
        const isConcurrencyFull = currentConcurrency >= account.maxConcurrentTasks

        if (!isConcurrencyFull) {
          availableAccounts.push({
            ...account,
            accountId: account.id,
            accountType: 'claude-console',
            priority: parseInt(account.priority) || 50,
            lastUsedAt: account.lastUsedAt || '0'
          })
          logger.debug(
            `✅ Added Claude Console account to available pool: ${account.name} (priority: ${account.priority}, concurrency: ${currentConcurrency}/${account.maxConcurrentTasks})`
          )
        } else {
          consoleAccountsExcludedByConcurrency++
          logger.warn(
            `⚠️ Claude Console account ${account.name} reached concurrency limit: ${currentConcurrency}/${account.maxConcurrentTasks}`
          )
        }
      }
    }

    if (!logger.isLevelEnabled || logger.isLevelEnabled('debug')) {
      logger.debug(
        `📊 Total available accounts: ${availableAccounts.length} (Claude: ${availableAccounts.filter((a) => a.accountType === 'claude-official').length}, Console: ${availableAccounts.filter((a) => a.accountType === 'claude-console').length})`
      )
    }

    if (availableAccounts.length === 0) {
      if (
        consoleAccountsEligibleCount > 0 &&
        consoleAccountsExcludedByConcurrency === consoleAccountsEligibleCount
      ) {
        logger.error(
          `❌ All ${consoleAccountsEligibleCount} eligible Console accounts are at concurrency limit (no other account types available)`
        )
        const error = new Error(
          'All available Claude Console accounts have reached their concurrency limit'
        )
        error.code = 'CONSOLE_ACCOUNT_CONCURRENCY_FULL'
        throw error
      }
    }

    return availableAccounts
  }

  // 🔍 检查账户是否可用（仅 claude-official 与 claude-console）
  async _isAccountAvailable(accountId, accountType, requestedModel = null) {
    try {
      if (accountType === 'claude-official') {
        const account = await this._getClaudeAccountFast(accountId)
        if (
          !account ||
          account.isActive !== 'true' ||
          account.status === 'error' ||
          account.status === 'temp_error'
        ) {
          return false
        }
        if (!isSchedulable(account.schedulable)) {
          logger.info(`🚫 Account ${accountId} is not schedulable`)
          return false
        }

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

        const sessionModelFamily = getRateLimitModelFamily(requestedModel)
        const [isTempUnavailable, isRateLimited, isOverloaded, isModelRateLimited] =
          await Promise.all([
            this.isAccountTemporarilyUnavailable(accountId, 'claude-official'),
            claudeAccountService.isAccountRateLimited(accountId, account),
            claudeAccountService.isAccountOverloaded(accountId),
            sessionModelFamily
              ? claudeAccountService.isAccountModelRateLimited(
                  accountId,
                  sessionModelFamily,
                  account
                )
              : Promise.resolve(false)
          ])

        if (isTempUnavailable || isRateLimited || isOverloaded) {
          return false
        }

        if (isModelRateLimited) {
          logger.info(
            `🚫 Account ${accountId} skipped due to active ${sessionModelFamily} limit (session check)`
          )
          return false
        }

        return true
      }

      if (accountType === 'claude-console') {
        let account = await this._getConsoleAccountFast(accountId)
        if (!account || !account.isActive) {
          return false
        }
        if (
          account.status !== 'active' &&
          account.status !== 'unauthorized' &&
          account.status !== 'overloaded'
        ) {
          return false
        }
        if (account.status === 'unauthorized') {
          return false
        }
        if (!isSchedulable(account.schedulable)) {
          logger.info(`🚫 Claude Console account ${accountId} is not schedulable`)
          return false
        }
        if (
          !this._isModelSupportedByAccount(
            account,
            'claude-console',
            requestedModel,
            'in session check'
          )
        ) {
          return false
        }
        if (claudeConsoleAccountService.isSubscriptionExpired(account)) {
          logger.debug(
            `⏰ Claude Console account ${account.name} (${accountId}) expired at ${account.subscriptionExpiresAt} (session check)`
          )
          return false
        }
        try {
          await claudeConsoleAccountService.checkQuotaUsage(accountId, account)
          if (parseFloat(account.dailyQuota || '0') > 0 && !account.quotaStoppedAt) {
            const refreshed = await this._getConsoleAccountFast(accountId)
            if (refreshed) {
              account = refreshed
            }
          }
        } catch (e) {
          logger.warn(`Failed to check quota for Claude Console account ${accountId}: ${e.message}`)
        }

        if (!isSchedulable(account.schedulable)) {
          return false
        }

        const [
          isTempUnavailable,
          isRateLimited,
          isQuotaExceeded,
          isOverloaded,
          currentConcurrency
        ] = await Promise.all([
          this.isAccountTemporarilyUnavailable(accountId, 'claude-console'),
          claudeConsoleAccountService.isAccountRateLimited(accountId, account),
          claudeConsoleAccountService.isAccountQuotaExceeded(accountId, account),
          claudeConsoleAccountService.isAccountOverloaded(accountId, account),
          account.maxConcurrentTasks > 0
            ? redis.getConsoleAccountConcurrency(accountId)
            : Promise.resolve(0)
        ])

        if (isTempUnavailable || isRateLimited || isQuotaExceeded || isOverloaded) {
          return false
        }

        if (account.maxConcurrentTasks > 0 && currentConcurrency >= account.maxConcurrentTasks) {
          logger.info(
            `🚫 Claude Console account ${accountId} reached concurrency limit: ${currentConcurrency}/${account.maxConcurrentTasks} (pre-check)`
          )
          return false
        }

        return true
      }

      return false
    } catch (error) {
      logger.warn(`⚠️ Failed to check account availability: ${accountId}`, error)
      return false
    }
  }

  // 🚀 失效粘性会话缓存（支持按 sessionHash、按 accountId 或全量清空）
  _invalidateStickySessionCache(sessionHash = null, accountId = null) {
    if (sessionHash) {
      claudeStickySessionCache.delete(sessionHash)
      claudeStickyExtendThrottle.release(sessionHash)
    }
    if (accountId) {
      for (const [hash, entry] of Array.from(claudeStickySessionCache.entries.entries())) {
        if (entry?.value?.accountId === accountId) {
          claudeStickySessionCache.delete(hash)
          claudeStickyExtendThrottle.release(hash)
        }
      }
    }
    if (!sessionHash && !accountId) {
      claudeStickySessionCache.clear()
      claudeStickyExtendThrottle.reset()
    }
  }

  // 🔗 获取会话映射（进程内 2s 热缓存 + singleflight，命中时 0 Redis 命令）
  async _getSessionMapping(sessionHash) {
    const client = redis.getClientSafe()
    if (claudeStickySessionCache.isActive()) {
      const cached = await claudeStickySessionCache.getOrLoad(
        sessionHash,
        async () => {
          const mappingData = await client.get(`${this.SESSION_MAPPING_PREFIX}${sessionHash}`)
          if (!mappingData) {
            return null
          }
          try {
            const parsed = JSON.parse(mappingData)
            return parsed && typeof parsed === 'object' ? Object.freeze({ ...parsed }) : null
          } catch (error) {
            logger.warn('⚠️ Failed to parse session mapping:', error)
            return null
          }
        },
        {
          scope: client,
          shouldCache: (val) => val !== null && val !== undefined
        }
      )
      return cached ? { ...cached } : null
    }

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

  // 💾 设置会话映射（写入前后即时失效热缓存并重置续期节流计时）
  async _setSessionMapping(sessionHash, accountId, accountType) {
    this._invalidateStickySessionCache(sessionHash)
    const client = redis.getClientSafe()
    const mappingData = JSON.stringify({ accountId, accountType })
    const appConfig = require('../../../config/config')
    const ttlHours = appConfig.session?.stickyTtlHours || 1
    const ttlSeconds = Math.max(1, Math.floor(ttlHours * 60 * 60))
    await client.setex(`${this.SESSION_MAPPING_PREFIX}${sessionHash}`, ttlSeconds, mappingData)
    this._invalidateStickySessionCache(sessionHash)
    claudeStickyExtendThrottle.tryAcquire(sessionHash)
  }

  // 🗑️ 删除会话映射
  async _deleteSessionMapping(sessionHash) {
    this._invalidateStickySessionCache(sessionHash)
    const client = redis.getClientSafe()
    await client.del(`${this.SESSION_MAPPING_PREFIX}${sessionHash}`)
    this._invalidateStickySessionCache(sessionHash)
  }

  /**
   * 🧹 公共方法：清理粘性会话映射（用于并发满额时的降级处理）
   * @param {string} sessionHash - 会话哈希值
   */
  async clearSessionMapping(sessionHash) {
    if (!sessionHash || typeof sessionHash !== 'string') {
      logger.debug('⚠️ Skipping session mapping clear - invalid sessionHash')
      return
    }

    this._invalidateStickySessionCache(sessionHash)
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

  // 🔁 续期统一调度会话映射 TTL（按 sessionHash 内存节流至最多每 60s 检查一次）
  async _extendSessionMappingTTL(sessionHash) {
    try {
      const appConfig = require('../../../config/config')
      const ttlHours = appConfig.session?.stickyTtlHours || 1
      const renewalThresholdMinutes = appConfig.session?.renewalThresholdMinutes || 0

      if (!renewalThresholdMinutes) {
        return true
      }

      if (!claudeStickyExtendThrottle.tryAcquire(sessionHash)) {
        return true
      }

      const client = redis.getClientSafe()
      const key = `${this.SESSION_MAPPING_PREFIX}${sessionHash}`
      const remainingTTL = await client.ttl(key)

      if (remainingTTL === -2) {
        claudeStickyExtendThrottle.release(sessionHash)
        return false
      }
      if (remainingTTL === -1) {
        return true
      }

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
      claudeStickyExtendThrottle.release(sessionHash)
      logger.error('❌ Failed to extend unified session TTL:', error)
      return false
    }
  }

  // ⏱️ 标记账户为临时不可用状态
  async markAccountTemporarilyUnavailable(
    accountId,
    accountType,
    sessionHash = null,
    ttlSeconds = null,
    statusCode = 500
  ) {
    try {
      this._invalidateStickySessionCache(sessionHash, accountId)
      await upstreamErrorHelper.markTempUnavailable(accountId, accountType, statusCode, ttlSeconds)
      if (sessionHash) {
        await this._deleteSessionMapping(sessionHash)
      } else {
        this._invalidateStickySessionCache(null, accountId)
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
      this._invalidateStickySessionCache(sessionHash, accountId)
      if (accountType === 'claude-official') {
        await claudeAccountService.markAccountRateLimited(
          accountId,
          sessionHash,
          rateLimitResetTimestamp
        )
      } else if (accountType === 'claude-console') {
        await claudeConsoleAccountService.markAccountRateLimited(accountId)
      }

      if (sessionHash) {
        await this._deleteSessionMapping(sessionHash)
      } else {
        this._invalidateStickySessionCache(null, accountId)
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
      this._invalidateStickySessionCache(null, accountId)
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
      }
      if (accountType === 'claude-console') {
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
      this._invalidateStickySessionCache(sessionHash, accountId)
      if (accountType === 'claude-official') {
        await claudeAccountService.markAccountUnauthorized(accountId, sessionHash)

        if (sessionHash) {
          await this._deleteSessionMapping(sessionHash)
        } else {
          this._invalidateStickySessionCache(null, accountId)
        }

        logger.warn(`🚫 Account ${accountId} marked as unauthorized due to consecutive 401 errors`)
      } else {
        if (sessionHash) {
          await this._deleteSessionMapping(sessionHash)
        }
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
      this._invalidateStickySessionCache(sessionHash, accountId)
      if (accountType === 'claude-official') {
        await claudeAccountService.markAccountBlocked(accountId, sessionHash)

        if (sessionHash) {
          await this._deleteSessionMapping(sessionHash)
        } else {
          this._invalidateStickySessionCache(null, accountId)
        }

        logger.warn(`🚫 Account ${accountId} marked as blocked due to 403 error`)
      } else {
        if (sessionHash) {
          await this._deleteSessionMapping(sessionHash)
        }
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

  // 🚫 标记 Claude Console 账户为封锁状态
  async blockConsoleAccount(accountId, reason) {
    try {
      this._invalidateStickySessionCache(null, accountId)
      await claudeConsoleAccountService.blockAccount(accountId, reason)
      this._invalidateStickySessionCache(null, accountId)
      return { success: true }
    } catch (error) {
      logger.error(`❌ Failed to block console account: ${accountId}`, error)
      throw error
    }
  }

  // 👥 从 Claude 分组中选择账户（仅支持 claude-official 与 claude-console）
  async selectAccountFromGroup(groupId, sessionHash = null, requestedModel = null) {
    try {
      const group = await accountGroupService.getGroup(groupId)
      if (!group) {
        throw new Error(`Group ${groupId} not found`)
      }

      logger.debug(`👥 Selecting account from group: ${group.name} (${group.platform})`)

      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash)
        if (mappedAccount) {
          const memberIds = await accountGroupService.getGroupMembers(groupId)
          if (memberIds.includes(mappedAccount.accountId)) {
            const isAvailable = await this._isAccountAvailable(
              mappedAccount.accountId,
              mappedAccount.accountType,
              requestedModel
            )
            if (isAvailable) {
              await this._extendSessionMappingTTL(sessionHash)
              logger.debug(
                `🎯 Using sticky session account from group: ${mappedAccount.accountId} (${mappedAccount.accountType}) for session ${sessionHash}`
              )
              return mappedAccount
            }
          }
          await this._deleteSessionMapping(sessionHash)
        }
      }

      const memberIds = await accountGroupService.getGroupMembers(groupId)
      if (memberIds.length === 0) {
        throw new Error(`Group ${group.name} has no members`)
      }

      const availableAccounts = []
      const requestedModelFamily = getRateLimitModelFamily(requestedModel)

      const resolvedMembers =
        group.platform === 'claude'
          ? await Promise.all(
              memberIds.map(async (memberId) => {
                let account = await this._getClaudeAccountFast(memberId)
                if (account?.id) {
                  return { memberId, account, accountType: 'claude-official' }
                }
                account = await this._getConsoleAccountFast(memberId)
                if (account) {
                  return { memberId, account, accountType: 'claude-console' }
                }
                return { memberId, account: null, accountType: null }
              })
            )
          : memberIds.map((memberId) => ({ memberId, account: null, accountType: null }))

      const prefilteredMembers = []
      for (const { memberId, account, accountType } of resolvedMembers) {
        if (group.platform !== 'claude') {
          continue
        }
        if (!account) {
          logger.warn(`⚠️ Account ${memberId} not found in group ${group.name}`)
          continue
        }

        const isActive =
          accountType === 'claude-official'
            ? account.isActive === 'true'
            : account.isActive === true

        const status =
          accountType === 'claude-official'
            ? account.status !== 'error' && account.status !== 'blocked'
            : account.status === 'active'

        if (
          isActive &&
          status &&
          isSchedulable(account.schedulable) &&
          this._isModelSupportedByAccount(account, accountType, requestedModel, 'in group')
        ) {
          prefilteredMembers.push({ account, accountType })
        }
      }

      const idsByType = {
        'claude-official': [],
        'claude-console': []
      }
      const consoleConcurrencyIds = []
      for (const { account, accountType } of prefilteredMembers) {
        if (idsByType[accountType]) {
          idsByType[accountType].push(account.id)
        }
        if (accountType === 'claude-console' && account.maxConcurrentTasks > 0) {
          consoleConcurrencyIds.push(account.id)
        }
      }

      const [officialTempMap, consoleTempMap, groupConcurrencyMap] = await Promise.all([
        this._batchCheckTempUnavailable(idsByType['claude-official'], 'claude-official'),
        this._batchCheckTempUnavailable(idsByType['claude-console'], 'claude-console'),
        this._batchGetConsoleConcurrency(consoleConcurrencyIds)
      ])
      const tempMapByType = {
        'claude-official': officialTempMap,
        'claude-console': consoleTempMap
      }

      for (const { account, accountType } of prefilteredMembers) {
        if (tempMapByType[accountType]?.get(account.id)) {
          continue
        }

        const isRateLimited =
          accountType === 'claude-official'
            ? await claudeAccountService.isAccountRateLimited(account.id, account)
            : await claudeConsoleAccountService.isAccountRateLimited(account.id, account)
        if (isRateLimited) {
          continue
        }

        if (accountType === 'claude-official' && requestedModelFamily) {
          const isModelRateLimited = await claudeAccountService.isAccountModelRateLimited(
            account.id,
            requestedModelFamily,
            account
          )
          if (isModelRateLimited) {
            logger.info(
              `🚫 Skipping group member ${account.name} (${account.id}) due to active ${requestedModelFamily} limit`
            )
            continue
          }
        }

        if (accountType === 'claude-console' && account.maxConcurrentTasks > 0) {
          const currentConcurrency = groupConcurrencyMap.get(account.id) || 0
          if (currentConcurrency >= account.maxConcurrentTasks) {
            logger.info(
              `🚫 Skipping group member ${account.name} (${account.id}) due to concurrency limit: ${currentConcurrency}/${account.maxConcurrentTasks}`
            )
            continue
          }
        }

        availableAccounts.push({
          ...account,
          accountId: account.id,
          accountType,
          priority: parseInt(account.priority) || 50,
          lastUsedAt: account.lastUsedAt || '0'
        })
      }

      if (availableAccounts.length === 0) {
        throw new Error(`No available accounts in group ${group.name}`)
      }

      const sortedAccounts = sortAccountsByPriority(availableAccounts)
      const selectedAccount = sortedAccounts[0]

      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType
        )
        logger.debug(
          `🎯 Created new sticky session mapping in group: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) for session ${sessionHash}`
        )
      }

      logger.debug(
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

  /**
   * 🔒 检查 claude-official 账户是否可用于会话绑定
   * @param {string} accountId - 账户ID
   * @param {string} accountType - 账户类型（应为 'claude-official'）
   * @param {string} _requestedModel - 请求的模型（保留参数）
   * @returns {Promise<boolean>}
   */
  async _isAccountAvailableForSessionBinding(accountId, accountType, _requestedModel = null) {
    try {
      if (accountType !== 'claude-official') {
        logger.warn(
          `Session binding: _isAccountAvailableForSessionBinding called for non-official type: ${accountType}`
        )
        return true
      }

      const account = await this._getClaudeAccountFast(accountId)
      if (!account) {
        logger.warn(`Session binding: Claude OAuth account ${accountId} not found`)
        return false
      }

      const isActive = account.isActive === 'true' || account.isActive === true
      const { status } = account

      if (!isActive) {
        logger.warn(`Session binding: Claude OAuth account ${accountId} is not active`)
        return false
      }

      if (status === 'error' || status === 'temp_error') {
        logger.warn(
          `Session binding: Claude OAuth account ${accountId} has error status: ${status}`
        )
        return false
      }

      if (await claudeAccountService.isAccountRateLimited(accountId, account)) {
        logger.warn(`Session binding: Claude OAuth account ${accountId} is rate limited`)
        return false
      }

      if (await this.isAccountTemporarilyUnavailable(accountId, accountType)) {
        logger.warn(`Session binding: Claude OAuth account ${accountId} is temporarily unavailable`)
        return false
      }

      return true
    } catch (error) {
      logger.error(
        `❌ Error checking account availability for session binding: ${accountId} (${accountType})`,
        error
      )
      return false
    }
  }
}

module.exports = new UnifiedClaudeScheduler()
