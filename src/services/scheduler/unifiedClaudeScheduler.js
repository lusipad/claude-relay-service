const claudeAccountService = require('../account/claudeAccountService')
const claudeConsoleAccountService = require('../account/claudeConsoleAccountService')
const bedrockAccountService = require('../account/bedrockAccountService')
const ccrAccountService = require('../account/ccrAccountService')
const accountGroupService = require('../accountGroupService')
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

class UnifiedClaudeScheduler {
  constructor() {
    this.SESSION_MAPPING_PREFIX = 'unified_claude_session_mapping:'
  }

  // 🔍 检查账户是否支持请求的模型
  _isModelSupportedByAccount(account, accountType, requestedModel, context = '') {
    if (!requestedModel) {
      return true // 没有指定模型时，默认支持
    }

    // Claude OAuth 账户的模型检查
    if (accountType === 'claude-official') {
      // 1. 首先检查是否为 Claude 官方支持的模型
      // Claude Official API 只支持 Anthropic 自己的模型,不支持第三方模型(如 deepseek-chat)
      const isClaudeOfficialModel =
        requestedModel.startsWith('claude-') ||
        requestedModel.includes('claude') ||
        requestedModel.includes('sonnet') ||
        requestedModel.includes('opus') ||
        requestedModel.includes('haiku')

      if (!isClaudeOfficialModel) {
        logger.info(
          `🚫 Claude official account ${account.name} does not support non-Claude model ${requestedModel}${context ? ` ${context}` : ''}`
        )
        return false
      }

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

    // CCR 账户的模型支持检查
    if (accountType === 'ccr' && account.supportedModels) {
      // 兼容旧格式（数组）和新格式（对象）
      if (Array.isArray(account.supportedModels)) {
        // 旧格式：数组
        if (
          account.supportedModels.length > 0 &&
          !account.supportedModels.includes(requestedModel)
        ) {
          logger.info(
            `🚫 CCR account ${account.name} does not support model ${requestedModel}${context ? ` ${context}` : ''}`
          )
          return false
        }
      } else if (typeof account.supportedModels === 'object') {
        // 新格式：映射表
        if (
          Object.keys(account.supportedModels).length > 0 &&
          !ccrAccountService.isModelSupported(account.supportedModels, requestedModel)
        ) {
          logger.info(
            `🚫 CCR account ${account.name} does not support model ${requestedModel}${context ? ` ${context}` : ''}`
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

  // 🎯 统一调度Claude账号（官方和Console）
  async selectAccountForApiKey(
    apiKeyData,
    sessionHash = null,
    requestedModel = null,
    forcedAccount = null
  ) {
    try {
      // 🔒 如果有强制绑定的账户（全局会话绑定），仅 claude-official 类型受影响
      if (forcedAccount && forcedAccount.accountId && forcedAccount.accountType) {
        // ⚠️ 只有 claude-official 类型账户受全局会话绑定限制
        // 其他类型（bedrock, ccr, claude-console等）忽略绑定，走正常调度
        if (forcedAccount.accountType !== 'claude-official') {
          logger.info(
            `🔗 Session binding ignored for non-official account type: ${forcedAccount.accountType}, proceeding with normal scheduling`
          )
          // 不使用 forcedAccount，继续走下面的正常调度逻辑
        } else {
          // claude-official 类型需要检查可用性并强制使用
          logger.info(
            `🔗 Forced session binding detected: ${forcedAccount.accountId} (${forcedAccount.accountType})`
          )

          const isAvailable = await this._isAccountAvailableForSessionBinding(
            forcedAccount.accountId,
            forcedAccount.accountType,
            requestedModel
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
      }

      // 解析供应商前缀
      const { vendor, baseModel } = parseVendorPrefixedModel(requestedModel)
      const effectiveModel = vendor === 'ccr' ? baseModel : requestedModel

      logger.debug(
        `🔍 Model parsing - Original: ${requestedModel}, Vendor: ${vendor}, Effective: ${effectiveModel}`
      )
      // 请求模型所属的限流家族（opus/sonnet/haiku/fable）；null 表示未知模型
      const requestedModelFamily = getRateLimitModelFamily(effectiveModel)

      // 如果是 CCR 前缀，只在 CCR 账户池中选择
      if (vendor === 'ccr') {
        logger.info(`🎯 CCR vendor prefix detected, routing to CCR accounts only`)
        return await this._selectCcrAccount(apiKeyData, sessionHash, effectiveModel)
      }
      // 如果API Key绑定了专属账户或分组，优先使用
      if (apiKeyData.claudeAccountId) {
        // 检查是否是分组
        if (apiKeyData.claudeAccountId.startsWith('group:')) {
          const groupId = apiKeyData.claudeAccountId.replace('group:', '')
          logger.info(
            `🎯 API key ${apiKeyData.name} is bound to group ${groupId}, selecting from group`
          )
          return await this.selectAccountFromGroup(
            groupId,
            sessionHash,
            effectiveModel,
            vendor === 'ccr'
          )
        }

        // 普通专属账户
        //
        // 专属账号一旦不可用，必须显式报错，绝不能静默回退到共享池，否则
        // 「把 API Key 限定到某个账号」的语义会被破坏（请求会用到别的账号）。
        //
        // 历史 bug：markAccountRateLimited 会同时置 schedulable=false 并写入 temp_unavailable，
        // 而旧代码先判断 temp_unavailable 且仅打日志后继续向下执行，导致
        // CLAUDE_DEDICATED_RATE_LIMITED 永远不会抛出，专属 Key 被静默回退到共享池。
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

      // 2. 检查Claude Console账户绑定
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
          // 检查是否临时不可用
          const isTempUnavailable = await this.isAccountTemporarilyUnavailable(
            boundConsoleAccount.id,
            'claude-console'
          )
          if (isTempUnavailable) {
            logger.warn(
              `⏱️ Bound Claude Console account ${boundConsoleAccount.id} is temporarily unavailable, falling back to pool`
            )
          } else {
            logger.info(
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

      // 3. 检查Bedrock账户绑定
      if (apiKeyData.bedrockAccountId) {
        const boundBedrockAccountResult = await bedrockAccountService.getAccount(
          apiKeyData.bedrockAccountId
        )
        if (
          boundBedrockAccountResult.success &&
          boundBedrockAccountResult.data.isActive === true &&
          isSchedulable(boundBedrockAccountResult.data.schedulable)
        ) {
          // 检查是否临时不可用
          const isTempUnavailable = await this.isAccountTemporarilyUnavailable(
            apiKeyData.bedrockAccountId,
            'bedrock'
          )
          if (isTempUnavailable) {
            logger.warn(
              `⏱️ Bound Bedrock account ${apiKeyData.bedrockAccountId} is temporarily unavailable, falling back to pool`
            )
          } else {
            logger.info(
              `🎯 Using bound dedicated Bedrock account: ${boundBedrockAccountResult.data.name} (${apiKeyData.bedrockAccountId}) for API key ${apiKeyData.name}`
            )
            return {
              accountId: apiKeyData.bedrockAccountId,
              accountType: 'bedrock'
            }
          }
        } else {
          logger.warn(
            `⚠️ Bound Bedrock account ${apiKeyData.bedrockAccountId} is not available (isActive: ${boundBedrockAccountResult?.data?.isActive}, schedulable: ${boundBedrockAccountResult?.data?.schedulable}), falling back to pool`
          )
        }
      }

      // CCR 账户不支持绑定（仅通过 ccr, 前缀进行 CCR 路由）

      // 如果有会话哈希，检查是否有已映射的账户
      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash)
        if (mappedAccount) {
          // 当本次请求不是 CCR 前缀时，不允许使用指向 CCR 的粘性会话映射
          if (vendor !== 'ccr' && mappedAccount.accountType === 'ccr') {
            logger.info(
              `ℹ️ Skipping CCR sticky session mapping for non-CCR request; removing mapping for session ${sessionHash}`
            )
            await this._deleteSessionMapping(sessionHash)
          } else {
            // 验证映射的账户是否仍然可用
            const isAvailable = await this._isAccountAvailable(
              mappedAccount.accountId,
              mappedAccount.accountType,
              effectiveModel
            )
            if (isAvailable) {
              // 🚀 智能会话续期：剩余时间少于14天时自动续期到15天（续期正确的 unified 映射键）
              await this._extendSessionMappingTTL(sessionHash)
              logger.info(
                `🎯 Using sticky session account: ${mappedAccount.accountId} (${mappedAccount.accountType}) for session ${sessionHash}`
              )
              return mappedAccount
            } else {
              logger.warn(
                `⚠️ Mapped account ${mappedAccount.accountId} is no longer available, selecting new account`
              )
              await this._deleteSessionMapping(sessionHash)
            }
          }
        }
      }

      // 获取所有可用账户（传递请求的模型进行过滤）
      const availableAccounts = await this._getAllAvailableAccounts(
        apiKeyData,
        effectiveModel,
        false // 仅前缀才走 CCR：默认池不包含 CCR 账户
      )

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

  // 📋 获取所有可用账户（合并官方和Console）
  async _getAllAvailableAccounts(apiKeyData, requestedModel = null, includeCcr = false) {
    const availableAccounts = []
    // 请求模型所属的限流家族（opus/sonnet/haiku/fable）
    const requestedModelFamily = getRateLimitModelFamily(requestedModel)

    // 如果API Key绑定了专属账户，优先返回
    // 1. 检查Claude OAuth账户绑定
    if (apiKeyData.claudeAccountId) {
      const boundAccount = await this._getClaudeAccountFast(apiKeyData.claudeAccountId)
      if (
        boundAccount &&
        boundAccount.isActive === 'true' &&
        boundAccount.status !== 'error' &&
        boundAccount.status !== 'blocked' &&
        boundAccount.status !== 'temp_error'
      ) {
        // 检查是否临时不可用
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

          // 请求模型所属家族的独立限流（opus/sonnet/haiku/fable）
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
            logger.info(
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

    // 2. 检查Claude Console账户绑定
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
        // 主动触发一次额度检查
        try {
          await claudeConsoleAccountService.checkQuotaUsage(
            boundConsoleAccount.id,
            boundConsoleAccount
          )
        } catch (e) {
          logger.warn(
            `Failed to check quota for bound Claude Console account ${boundConsoleAccount.name}: ${e.message}`
          )
          // 继续使用该账号
        }

        // 检查是否临时不可用、限流状态和额度状态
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
          logger.info(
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

    // 3. 检查Bedrock账户绑定
    if (apiKeyData.bedrockAccountId) {
      const boundBedrockAccountResult = await bedrockAccountService.getAccount(
        apiKeyData.bedrockAccountId
      )
      if (
        boundBedrockAccountResult.success &&
        boundBedrockAccountResult.data.isActive === true &&
        isSchedulable(boundBedrockAccountResult.data.schedulable)
      ) {
        // 检查是否临时不可用
        if (await this.isAccountTemporarilyUnavailable(apiKeyData.bedrockAccountId, 'bedrock')) {
          logger.warn(
            `⏱️ Bound Bedrock account ${apiKeyData.bedrockAccountId} is temporarily unavailable, falling back to shared pool`
          )
        } else {
          logger.info(
            `🎯 Using bound dedicated Bedrock account: ${boundBedrockAccountResult.data.name} (${apiKeyData.bedrockAccountId})`
          )
          return [
            {
              ...boundBedrockAccountResult.data,
              accountId: boundBedrockAccountResult.data.id,
              accountType: 'bedrock',
              priority: parseInt(boundBedrockAccountResult.data.priority) || 50,
              lastUsedAt: boundBedrockAccountResult.data.lastUsedAt || '0'
            }
          ]
        }
      } else {
        logger.warn(
          `⚠️ Bound Bedrock account ${apiKeyData.bedrockAccountId} is not available (isActive: ${boundBedrockAccountResult?.data?.isActive}, schedulable: ${boundBedrockAccountResult?.data?.schedulable})`
        )
      }
    }

    // 获取官方Claude账户（共享池，短 TTL 缓存 + 批量 TTL pipeline）
    const claudeAccounts = await this._getAllClaudeAccountsFast()
    const claudeCandidates = []
    for (const account of claudeAccounts) {
      if (
        account.isActive === 'true' &&
        account.status !== 'error' &&
        account.status !== 'blocked' &&
        account.status !== 'temp_error' &&
        (account.accountType === 'shared' || !account.accountType) && // 兼容旧数据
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

        // 复用已加载的 account 数据进行内存限流判断（仅在过期需自动清理时才写 Redis）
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
          priority: parseInt(account.priority) || 50, // 默认优先级50
          lastUsedAt: account.lastUsedAt || '0'
        })
      }
    }

    // 获取Claude Console账户（短 TTL 缓存 + 批量状态/费用/并发 pipeline）
    const consoleAccounts = await this._getAllConsoleAccountsFast()
    logger.info(`📋 Found ${consoleAccounts.length} total Claude Console accounts`)

    // 🔢 统计Console账户并发排除情况
    let consoleAccountsEligibleCount = 0 // 符合基本条件的账户数
    let consoleAccountsExcludedByConcurrency = 0 // 因并发满额被排除的账户数

    // 🚀 收集需要并发检查的账户列表与候选列表（保持原顺序）
    const accountsNeedingConcurrencyCheck = []
    const eligibleConsoleCandidates = []

    for (const account of consoleAccounts) {
      // 主动检查封禁状态并尝试恢复（传入已加载的 account，未封禁时 0 次 Redis 查询）
      const wasBlocked = await claudeConsoleAccountService.isAccountBlocked(account.id, account)

      let currentAccount = account
      if (wasBlocked === false && account.status === 'account_blocked') {
        const freshAccount = await this._getConsoleAccountFast(account.id)
        if (freshAccount) {
          currentAccount = freshAccount
          logger.info(`🔄 Account ${account.name} was recovered from blocked status`)
        }
      }

      // 主动检查配额超限状态并尝试恢复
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
      // 🚀 批量查询启用了 dailyQuota 的候选账户当日费用 + 批量查询临时不可用 TTL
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
        // 主动触发额度检查（未设置 dailyQuota 时在内存中立即返回，0 次 Redis 调用）
        try {
          const preloadedCost = dailyCostMap ? dailyCostMap.get(currentAccount.id) : undefined
          await claudeConsoleAccountService.checkQuotaUsage(
            currentAccount.id,
            currentAccount,
            preloadedCost
          )
          // 若本次 checkQuotaUsage 刚好触发了超额停用，重新读取该账户状态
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

    // 🚀 单次 pipeline 批量查询所有需要并发限制检查的 Console 账户并发数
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

    // 获取Bedrock账户（共享池）
    const bedrockAccountsResult = await bedrockAccountService.getAllAccounts()
    if (bedrockAccountsResult.success) {
      const bedrockAccounts = bedrockAccountsResult.data
      logger.info(`📋 Found ${bedrockAccounts.length} total Bedrock accounts`)

      const bedrockCandidates = bedrockAccounts.filter(
        (account) =>
          account.isActive === true &&
          account.accountType === 'shared' &&
          isSchedulable(account.schedulable)
      )
      const bedrockTempMap = await this._batchCheckTempUnavailable(
        bedrockCandidates.map((a) => a.id),
        'bedrock'
      )

      for (const account of bedrockCandidates) {
        if (bedrockTempMap.get(account.id)) {
          logger.debug(`⏭️ Skipping Bedrock account ${account.name} - temporarily unavailable`)
          continue
        }

        availableAccounts.push({
          ...account,
          accountId: account.id,
          accountType: 'bedrock',
          priority: parseInt(account.priority) || 50,
          lastUsedAt: account.lastUsedAt || '0'
        })
      }
    }

    // 获取CCR账户（共享池）- 仅当明确要求包含时
    if (includeCcr) {
      const ccrAccounts = await ccrAccountService.getAllAccounts()
      logger.info(`📋 Found ${ccrAccounts.length} total CCR accounts`)

      const ccrCandidates = ccrAccounts.filter(
        (account) =>
          account.isActive === true &&
          account.status === 'active' &&
          account.accountType === 'shared' &&
          isSchedulable(account.schedulable) &&
          this._isModelSupportedByAccount(account, 'ccr', requestedModel) &&
          !ccrAccountService.isSubscriptionExpired(account)
      )
      const ccrTempMap = await this._batchCheckTempUnavailable(
        ccrCandidates.map((a) => a.id),
        'ccr'
      )

      for (const account of ccrCandidates) {
        if (ccrTempMap.get(account.id)) {
          logger.debug(`⏭️ Skipping CCR account ${account.name} - temporarily unavailable`)
          continue
        }

        const [isRateLimited, isQuotaExceeded] = await Promise.all([
          ccrAccountService.isAccountRateLimited(account.id),
          ccrAccountService.isAccountQuotaExceeded(account.id)
        ])

        if (!isRateLimited && !isQuotaExceeded) {
          availableAccounts.push({
            ...account,
            accountId: account.id,
            accountType: 'ccr',
            priority: parseInt(account.priority) || 50,
            lastUsedAt: account.lastUsedAt || '0'
          })
        } else {
          if (isRateLimited) {
            logger.warn(`⚠️ CCR account ${account.name} is rate limited`)
          }
          if (isQuotaExceeded) {
            logger.warn(`💰 CCR account ${account.name} quota exceeded`)
          }
        }
      }
    }

    logger.info(
      `📊 Total available accounts: ${availableAccounts.length} (Claude: ${availableAccounts.filter((a) => a.accountType === 'claude-official').length}, Console: ${availableAccounts.filter((a) => a.accountType === 'claude-console').length}, Bedrock: ${availableAccounts.filter((a) => a.accountType === 'bedrock').length}, CCR: ${availableAccounts.filter((a) => a.accountType === 'ccr').length})`
    )

    // 🚨 最终检查：只有在没有任何可用账户时，才根据Console并发排除情况抛出专用错误码
    if (availableAccounts.length === 0) {
      // 如果所有Console账户都因并发满额被排除，抛出专用错误码（503）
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
      // 否则走通用的"无可用账户"错误处理（由上层 selectAccountForApiKey 捕获）
    }

    return availableAccounts
  }

  // 🔍 检查账户是否可用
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
      } else if (accountType === 'claude-console') {
        let account = await this._getConsoleAccountFast(accountId)
        if (!account || !account.isActive) {
          return false
        }
        // 检查账户状态
        if (
          account.status !== 'active' &&
          account.status !== 'unauthorized' &&
          account.status !== 'overloaded'
        ) {
          return false
        }
        // 检查是否未授权（401错误）
        if (account.status === 'unauthorized') {
          return false
        }
        // 检查是否可调度
        if (!isSchedulable(account.schedulable)) {
          logger.info(`🚫 Claude Console account ${accountId} is not schedulable`)
          return false
        }
        // 检查模型支持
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
        // 检查订阅是否过期
        if (claudeConsoleAccountService.isSubscriptionExpired(account)) {
          logger.debug(
            `⏰ Claude Console account ${account.name} (${accountId}) expired at ${account.subscriptionExpiresAt} (session check)`
          )
          return false
        }
        // 检查是否超额（未配置 dailyQuota 时 0 次 Redis 查询）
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

        // 检查并发限制（预检查，真正的原子抢占在 relayService 中进行）
        if (account.maxConcurrentTasks > 0 && currentConcurrency >= account.maxConcurrentTasks) {
          logger.info(
            `🚫 Claude Console account ${accountId} reached concurrency limit: ${currentConcurrency}/${account.maxConcurrentTasks} (pre-check)`
          )
          return false
        }

        return true
      } else if (accountType === 'bedrock') {
        const accountResult = await bedrockAccountService.getAccount(accountId)
        if (!accountResult.success || !accountResult.data.isActive) {
          return false
        }
        // 检查是否可调度
        if (!isSchedulable(accountResult.data.schedulable)) {
          logger.info(`🚫 Bedrock account ${accountId} is not schedulable`)
          return false
        }
        // 检查是否临时不可用
        if (await this.isAccountTemporarilyUnavailable(accountId, 'bedrock')) {
          return false
        }

        // Bedrock账户暂不需要限流检查，因为AWS管理限流
        return true
      } else if (accountType === 'ccr') {
        const account = await ccrAccountService.getAccount(accountId)
        if (!account || !account.isActive) {
          return false
        }
        // 检查账户状态
        if (
          account.status !== 'active' &&
          account.status !== 'unauthorized' &&
          account.status !== 'overloaded'
        ) {
          return false
        }
        // 检查是否可调度
        if (!isSchedulable(account.schedulable)) {
          logger.info(`🚫 CCR account ${accountId} is not schedulable`)
          return false
        }
        // 检查模型支持
        if (!this._isModelSupportedByAccount(account, 'ccr', requestedModel, 'in session check')) {
          return false
        }
        // 检查订阅是否过期
        if (ccrAccountService.isSubscriptionExpired(account)) {
          logger.debug(
            `⏰ CCR account ${account.name} (${accountId}) expired at ${account.subscriptionExpiresAt} (session check)`
          )
          return false
        }
        // 检查是否超额
        try {
          await ccrAccountService.checkQuotaUsage(accountId)
        } catch (e) {
          logger.warn(`Failed to check quota for CCR account ${accountId}: ${e.message}`)
          // 继续处理
        }

        // 检查是否临时不可用
        if (await this.isAccountTemporarilyUnavailable(accountId, 'ccr')) {
          return false
        }

        // 检查是否被限流
        if (await ccrAccountService.isAccountRateLimited(accountId)) {
          return false
        }
        if (await ccrAccountService.isAccountQuotaExceeded(accountId)) {
          return false
        }
        // 检查是否未授权（401错误）
        if (account.status === 'unauthorized') {
          return false
        }
        // 检查是否过载（529错误）
        if (await ccrAccountService.isAccountOverloaded(accountId)) {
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
      const appConfig = require('../../../config/config')
      const ttlHours = appConfig.session?.stickyTtlHours || 1
      const renewalThresholdMinutes = appConfig.session?.renewalThresholdMinutes || 0

      // 🚀 阈值为0则不续期（必须早于 client.ttl 查询，避免默认配置下每次粘性请求多一次无效 Redis 往返）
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
      } else if (accountType === 'ccr') {
        await ccrAccountService.markAccountRateLimited(accountId)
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
      } else if (accountType === 'ccr') {
        await ccrAccountService.removeAccountRateLimit(accountId)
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
      } else if (accountType === 'ccr') {
        return await ccrAccountService.isAccountRateLimited(accountId)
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
      // 只处理claude-official类型的账户，不处理claude-console和gemini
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
      // 只处理claude-official类型的账户，不处理claude-console和gemini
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
  async selectAccountFromGroup(
    groupId,
    sessionHash = null,
    requestedModel = null,
    allowCcr = false
  ) {
    try {
      // 获取分组信息
      const group = await accountGroupService.getGroup(groupId)
      if (!group) {
        throw new Error(`Group ${groupId} not found`)
      }

      logger.info(`👥 Selecting account from group: ${group.name} (${group.platform})`)

      // 如果有会话哈希，检查是否有已映射的账户
      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash)
        if (mappedAccount) {
          // 验证映射的账户是否属于这个分组
          const memberIds = await accountGroupService.getGroupMembers(groupId)
          if (memberIds.includes(mappedAccount.accountId)) {
            // 非 CCR 请求时不允许 CCR 粘性映射
            if (!allowCcr && mappedAccount.accountType === 'ccr') {
              await this._deleteSessionMapping(sessionHash)
            } else {
              const isAvailable = await this._isAccountAvailable(
                mappedAccount.accountId,
                mappedAccount.accountType,
                requestedModel
              )
              if (isAvailable) {
                // 🚀 智能会话续期：续期 unified 映射键
                await this._extendSessionMappingTTL(sessionHash)
                logger.info(
                  `🎯 Using sticky session account from group: ${mappedAccount.accountId} (${mappedAccount.accountType}) for session ${sessionHash}`
                )
                return mappedAccount
              }
            }
          }
          // 如果映射的账户不可用或不在分组中，删除映射
          await this._deleteSessionMapping(sessionHash)
        }
      }

      // 获取分组内的所有账户
      const memberIds = await accountGroupService.getGroupMembers(groupId)
      if (memberIds.length === 0) {
        throw new Error(`Group ${group.name} has no members`)
      }

      const availableAccounts = []
      // 请求模型所属的限流家族（opus/sonnet/haiku/fable）
      const requestedModelFamily = getRateLimitModelFamily(requestedModel)

      // 并行加载所有分组内成员账户详情（结合短 TTL 缓存避免 N 次串行往返）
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
                if (allowCcr) {
                  account = await ccrAccountService.getAccount(memberId)
                  if (account) {
                    return { memberId, account, accountType: 'ccr' }
                  }
                }
                return { memberId, account: null, accountType: null }
              })
            )
          : memberIds.map((memberId) => ({ memberId, account: null, accountType: null }))

      if (group.platform === 'gemini') {
        logger.warn('⚠️ Gemini group scheduling not yet implemented')
      }

      const prefilteredMembers = []
      for (const { memberId, account, accountType } of resolvedMembers) {
        if (group.platform === 'gemini') {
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

      // 按类型批量检查 temp_unavailable 与 Console 并发数
      const idsByType = {
        'claude-official': [],
        'claude-console': [],
        ccr: []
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

      const [officialTempMap, consoleTempMap, ccrTempMap, groupConcurrencyMap] = await Promise.all([
        this._batchCheckTempUnavailable(idsByType['claude-official'], 'claude-official'),
        this._batchCheckTempUnavailable(idsByType['claude-console'], 'claude-console'),
        this._batchCheckTempUnavailable(idsByType.ccr, 'ccr'),
        this._batchGetConsoleConcurrency(consoleConcurrencyIds)
      ])
      const tempMapByType = {
        'claude-official': officialTempMap,
        'claude-console': consoleTempMap,
        ccr: ccrTempMap
      }

      for (const { account, accountType } of prefilteredMembers) {
        if (tempMapByType[accountType]?.get(account.id)) {
          continue
        }

        let isRateLimited = false
        if (accountType === 'claude-official') {
          isRateLimited = await claudeAccountService.isAccountRateLimited(account.id, account)
        } else if (accountType === 'claude-console') {
          isRateLimited = await claudeConsoleAccountService.isAccountRateLimited(
            account.id,
            account
          )
        } else {
          isRateLimited = await this.isAccountRateLimited(account.id, accountType)
        }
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

  // 🎯 专门选择CCR账户（仅限CCR前缀路由使用）
  async _selectCcrAccount(apiKeyData, sessionHash = null, effectiveModel = null) {
    try {
      // 1. 检查会话粘性
      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash)
        if (mappedAccount && mappedAccount.accountType === 'ccr') {
          // 验证映射的CCR账户是否仍然可用
          const isAvailable = await this._isAccountAvailable(
            mappedAccount.accountId,
            mappedAccount.accountType,
            effectiveModel
          )
          if (isAvailable) {
            // 🚀 智能会话续期：续期 unified 映射键
            await this._extendSessionMappingTTL(sessionHash)
            logger.info(
              `🎯 Using sticky CCR session account: ${mappedAccount.accountId} for session ${sessionHash}`
            )
            return mappedAccount
          } else {
            logger.warn(
              `⚠️ Mapped CCR account ${mappedAccount.accountId} is no longer available, selecting new account`
            )
            await this._deleteSessionMapping(sessionHash)
          }
        }
      }

      // 2. 获取所有可用的CCR账户
      const availableCcrAccounts = await this._getAvailableCcrAccounts(effectiveModel)

      if (availableCcrAccounts.length === 0) {
        throw new Error(
          `No available CCR accounts support the requested model: ${effectiveModel || 'unspecified'}`
        )
      }

      // 3. 按优先级和最后使用时间排序
      const sortedAccounts = sortAccountsByPriority(availableCcrAccounts)
      const selectedAccount = sortedAccounts[0]

      // 4. 建立会话映射
      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType
        )
        logger.info(
          `🎯 Created new sticky CCR session mapping: ${selectedAccount.name} (${selectedAccount.accountId}) for session ${sessionHash}`
        )
      }

      logger.info(
        `🎯 Selected CCR account: ${selectedAccount.name} (${selectedAccount.accountId}) with priority ${selectedAccount.priority} for API key ${apiKeyData.name}`
      )

      return {
        accountId: selectedAccount.accountId,
        accountType: selectedAccount.accountType
      }
    } catch (error) {
      logger.error('❌ Failed to select CCR account:', error)
      throw error
    }
  }

  // 📋 获取所有可用的CCR账户
  async _getAvailableCcrAccounts(requestedModel = null) {
    const availableAccounts = []

    try {
      const ccrAccounts = await ccrAccountService.getAllAccounts()
      logger.info(`📋 Found ${ccrAccounts.length} total CCR accounts for CCR-only selection`)

      for (const account of ccrAccounts) {
        logger.debug(
          `🔍 Checking CCR account: ${account.name} - isActive: ${account.isActive}, status: ${account.status}, accountType: ${account.accountType}, schedulable: ${account.schedulable}`
        )

        if (
          account.isActive === true &&
          account.status === 'active' &&
          account.accountType === 'shared' &&
          isSchedulable(account.schedulable)
        ) {
          // 检查模型支持
          if (!this._isModelSupportedByAccount(account, 'ccr', requestedModel)) {
            logger.debug(`CCR account ${account.name} does not support model ${requestedModel}`)
            continue
          }

          // 检查订阅是否过期
          if (ccrAccountService.isSubscriptionExpired(account)) {
            logger.debug(
              `⏰ CCR account ${account.name} (${account.id}) expired at ${account.subscriptionExpiresAt}`
            )
            continue
          }

          // 检查是否临时不可用
          if (await this.isAccountTemporarilyUnavailable(account.id, 'ccr')) {
            continue
          }

          // 检查是否被限流或超额
          const isRateLimited = await ccrAccountService.isAccountRateLimited(account.id)
          const isQuotaExceeded = await ccrAccountService.isAccountQuotaExceeded(account.id)
          const isOverloaded = await ccrAccountService.isAccountOverloaded(account.id)

          if (!isRateLimited && !isQuotaExceeded && !isOverloaded) {
            availableAccounts.push({
              ...account,
              accountId: account.id,
              accountType: 'ccr',
              priority: parseInt(account.priority) || 50,
              lastUsedAt: account.lastUsedAt || '0'
            })
            logger.debug(`✅ Added CCR account to available pool: ${account.name}`)
          } else {
            logger.debug(
              `❌ CCR account ${account.name} not available - rateLimited: ${isRateLimited}, quotaExceeded: ${isQuotaExceeded}, overloaded: ${isOverloaded}`
            )
          }
        } else {
          logger.debug(
            `❌ CCR account ${account.name} not eligible - isActive: ${account.isActive}, status: ${account.status}, accountType: ${account.accountType}, schedulable: ${account.schedulable}`
          )
        }
      }

      logger.info(`📊 Total available CCR accounts: ${availableAccounts.length}`)
      return availableAccounts
    } catch (error) {
      logger.error('❌ Failed to get available CCR accounts:', error)
      return []
    }
  }

  /**
   * 🔒 检查 claude-official 账户是否可用于会话绑定
   * 注意：此方法仅用于 claude-official 类型账户，其他类型不受会话绑定限制
   * @param {string} accountId - 账户ID
   * @param {string} accountType - 账户类型（应为 'claude-official'）
   * @param {string} _requestedModel - 请求的模型（保留参数，当前未使用）
   * @returns {Promise<boolean>}
   */
  async _isAccountAvailableForSessionBinding(accountId, accountType, _requestedModel = null) {
    try {
      // 此方法仅处理 claude-official 类型
      if (accountType !== 'claude-official') {
        logger.warn(
          `Session binding: _isAccountAvailableForSessionBinding called for non-official type: ${accountType}`
        )
        return true // 非 claude-official 类型不受限制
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

      // 检查是否被限流与临时不可用
      if (await claudeAccountService.isAccountRateLimited(accountId, account)) {
        logger.warn(`Session binding: Claude OAuth account ${accountId} is rate limited`)
        return false
      }

      // 检查临时不可用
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
