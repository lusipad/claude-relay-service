const openaiAccountService = require('../account/openaiAccountService')
const openaiResponsesAccountService = require('../account/openaiResponsesAccountService')
const accountGroupService = require('../accountGroupService')
const redis = require('../../models/redis')
const logger = require('../../utils/logger')
const { isSchedulable, sortAccountsByPriority } = require('../../utils/commonHelper')
const schedulingData = require('../account/openaiSchedulingData')

function schedulingError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode })
}

function supportsModel(account, requestedModel) {
  if (!requestedModel || !account.supportedModels) {
    return true
  }
  // Older records may store a comma separated list rather than JSON.
  let models = account.supportedModels
  if (typeof models === 'string') {
    if (models.startsWith('[')) {
      try {
        models = JSON.parse(models)
      } catch {
        return false
      }
    } else {
      models = models.split(',').map((value) => value.trim())
    }
  }
  return Array.isArray(models) && (!models.length || models.includes(requestedModel))
}

class UnifiedOpenAIScheduler {
  constructor() {
    this.SESSION_MAPPING_PREFIX = 'unified_openai_session_mapping:'
  }

  // All paths use the same raw Redis projection, including sticky and group selections.
  async _checkCandidate(account, requestedModel) {
    if (!account) {
      return 'not found'
    }
    if (
      (account.isActive !== true && account.isActive !== 'true') ||
      account.status === 'error' ||
      account.status === 'unauthorized'
    ) {
      return 'not active'
    }
    if (account.temporarilyUnavailable) {
      return 'temporarily unavailable'
    }
    if (account.subscriptionExpiresAt && Date.parse(account.subscriptionExpiresAt) <= Date.now()) {
      return 'subscription expired'
    }
    if (
      account.platform === 'openai-responses' &&
      Number(account.dailyQuota) > 0 &&
      Number(account.dailyUsage) >= Number(account.dailyQuota) &&
      account.lastResetDate === redis.getDateStringInTimezone()
    ) {
      return 'daily quota exceeded'
    }
    if (!supportsModel(account, requestedModel)) {
      return 'unsupported model'
    }

    if (account.rateLimitStatus === 'limited') {
      const minutes =
        account.platform === 'openai' ? 60 : parseInt(account.rateLimitDuration, 10) || 60
      const resetAt = account.rateLimitResetAt
        ? Date.parse(account.rateLimitResetAt)
        : Date.parse(account.rateLimitedAt) + minutes * 60000
      if (!Number.isFinite(resetAt) || Date.now() < resetAt) {
        return 'rate limited'
      }
      // Re-read only expired limits before modifying their state.
      if (account.platform === 'openai') {
        if (await this.isAccountRateLimited(account.id)) {
          return 'rate limited'
        }
      } else if (!(await openaiResponsesAccountService.checkAndClearRateLimit(account.id))) {
        return 'rate limited'
      }
    } else if (account.status === 'rateLimited' && account.platform === 'openai-responses') {
      // Legacy records only had a status. Do not discard a future reset time.
      if (account.rateLimitResetAt && Date.parse(account.rateLimitResetAt) > Date.now()) {
        return 'rate limited'
      }
      await openaiResponsesAccountService.updateAccount(account.id, {
        status: 'active',
        schedulable: 'true'
      })
    } else if (!isSchedulable(account.schedulable)) {
      return 'not schedulable'
    }
    return null
  }

  async selectAccountForApiKey(apiKeyData, sessionHash = null, requestedModel = null) {
    const binding = apiKeyData.openaiAccountId
    if (binding?.startsWith('group:')) {
      return this.selectAccountFromGroup(binding.slice(6), sessionHash, requestedModel)
    }
    if (binding) {
      const responses = binding.startsWith('responses:')
      const accountType = responses ? 'openai-responses' : 'openai'
      const accountId = responses ? binding.slice('responses:'.length) : binding
      const account = await schedulingData.readCandidate(accountId, accountType)
      const reason = await this._checkCandidate(account, requestedModel)
      if (!reason) {
        await this.updateAccountLastUsed(accountId, accountType)
        return { accountId, accountType }
      }
      // Existing dedicated-account policy only falls back on temporary unavailability.
      if (reason !== 'temporarily unavailable') {
        const status = {
          'not found': 404,
          'unsupported model': 400,
          'rate limited': 429,
          'daily quota exceeded': 429
        }
        throw schedulingError(
          status[reason] || 403,
          `Dedicated account ${account?.name || accountId}: ${reason}`
        )
      }
      logger.warn(
        `Dedicated ${accountType} account ${accountId} temporarily unavailable, falling back to pool`
      )
    }
    return this._selectFromPool(apiKeyData, sessionHash, requestedModel)
  }

  async selectAccountFromGroup(groupId, sessionHash = null, requestedModel = null) {
    const group = await accountGroupService.getGroup(groupId)
    if (!group) {
      throw schedulingError(404, `Group ${groupId} not found`)
    }
    if (group.platform !== 'openai') {
      throw schedulingError(400, `Group ${group.name} is not an OpenAI group`)
    }
    const memberIds = await accountGroupService.getGroupMembers(groupId)
    if (!memberIds.length) {
      throw schedulingError(402, `Group ${group.name} has no members`)
    }
    return this._selectFromPool(null, sessionHash, requestedModel, memberIds, group.name)
  }

  async _selectFromPool(
    apiKeyData,
    sessionHash,
    requestedModel,
    memberIds = null,
    groupName = null
  ) {
    if (sessionHash) {
      const mapped = await this._getSessionMapping(sessionHash)
      if (mapped) {
        if (!memberIds || memberIds.includes(mapped.accountId)) {
          const account = await schedulingData.readCandidate(mapped.accountId, mapped.accountType)
          // Do not reuse a dedicated or group-only account outside its original scope.
          if (
            account &&
            (memberIds || !account.accountType || account.accountType === 'shared') &&
            !(await this._checkCandidate(account, requestedModel))
          ) {
            await Promise.all([
              this._extendSessionMappingTTL(sessionHash),
              this.updateAccountLastUsed(mapped.accountId, mapped.accountType)
            ])
            return { accountId: mapped.accountId, accountType: mapped.accountType }
          }
        }
        await this._deleteSessionMapping(sessionHash)
      }
    }
    const available = await this._getAllAvailableAccounts(apiKeyData, requestedModel, memberIds)
    for (const candidate of sortAccountsByPriority(available)) {
      const { accountId, accountType } = candidate
      // Refresh only the selected credential. A failed refresh must allow another candidate.
      if (accountType === 'openai' && openaiAccountService.isTokenExpired(candidate)) {
        try {
          await openaiAccountService.refreshAccountToken(accountId)
        } catch (error) {
          logger.warn(`Failed to refresh OpenAI account ${accountId}, skipping: ${error.message}`)
          continue
        }
      }
      if (sessionHash) {
        await this._setSessionMapping(sessionHash, accountId, accountType)
      }
      await this.updateAccountLastUsed(accountId, accountType)
      return { accountId, accountType }
    }
    if (memberIds) {
      throw schedulingError(402, `No available accounts in group ${groupName}`)
    }
    if (requestedModel) {
      throw schedulingError(
        400,
        `No available OpenAI accounts support the requested model: ${requestedModel}`
      )
    }
    throw schedulingError(402, 'No available OpenAI accounts')
  }

  async _getAllAvailableAccounts(_apiKeyData, requestedModel = null, memberIds = null) {
    const candidates = await schedulingData.readPool(memberIds)
    const available = []
    for (const account of candidates) {
      if (!memberIds && account.accountType && account.accountType !== 'shared') {
        continue
      }
      if (!(await this._checkCandidate(account, requestedModel))) {
        available.push({
          accountId: account.id,
          accountType: account.platform,
          name: account.name,
          expiresAt: account.expiresAt,
          priority: parseInt(account.priority, 10) || 50,
          lastUsedAt: account.lastUsedAt || '0',
          createdAt: account.createdAt
        })
      }
    }
    return available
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

  // 🔁 续期统一调度会话映射TTL（针对 unified_openai_session_mapping:* 键），遵循会话配置
  async _extendSessionMappingTTL(sessionHash) {
    try {
      const appConfig = require('../../../config/config')
      const ttlHours = appConfig.session?.stickyTtlHours || 1
      const renewalThresholdMinutes = appConfig.session?.renewalThresholdMinutes || 0
      if (!renewalThresholdMinutes) {
        return true
      }

      const client = redis.getClientSafe()
      const key = `${this.SESSION_MAPPING_PREFIX}${sessionHash}`
      const remainingTTL = await client.ttl(key)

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
          `🔄 Renewed unified OpenAI session TTL: ${sessionHash} (was ${Math.round(remainingTTL / 60)}m, renewed to ${ttlHours}h)`
        )
      } else {
        logger.debug(
          `✅ Unified OpenAI session TTL sufficient: ${sessionHash} (remaining ${Math.round(remainingTTL / 60)}m)`
        )
      }
      return true
    } catch (error) {
      logger.error('❌ Failed to extend unified OpenAI session TTL:', error)
      return false
    }
  }

  // 🚫 标记账户为限流状态
  async markAccountRateLimited(accountId, accountType, sessionHash = null, resetsInSeconds = null) {
    try {
      if (accountType === 'openai') {
        await openaiAccountService.setAccountRateLimited(accountId, true, resetsInSeconds)
      } else if (accountType === 'openai-responses') {
        // 对于 OpenAI-Responses 账户，使用与普通 OpenAI 账户类似的处理方式
        const account = await openaiResponsesAccountService.getAccount(accountId)
        const duration = resetsInSeconds ? Math.ceil(resetsInSeconds / 60) : null
        await openaiResponsesAccountService.markAccountRateLimited(accountId, duration)

        // 同时更新调度状态，避免继续被调度
        if (account?.disableAutoProtection !== true && account?.disableAutoProtection !== 'true') {
          await openaiResponsesAccountService.updateAccount(accountId, {
            schedulable: 'false',
            rateLimitResetAt: resetsInSeconds
              ? new Date(Date.now() + resetsInSeconds * 1000).toISOString()
              : new Date(Date.now() + 3600000).toISOString() // 默认1小时
          })
        }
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

  // 🚫 标记账户为未授权状态
  async markAccountUnauthorized(
    accountId,
    accountType,
    sessionHash = null,
    reason = 'OpenAI账号认证失败（401错误）'
  ) {
    try {
      if (accountType === 'openai') {
        await openaiAccountService.markAccountUnauthorized(accountId, reason)
      } else if (accountType === 'openai-responses') {
        await openaiResponsesAccountService.markAccountUnauthorized(accountId, reason)
      } else {
        logger.warn(
          `⚠️ Unsupported account type ${accountType} when marking unauthorized for account ${accountId}`
        )
        return { success: false }
      }

      if (sessionHash) {
        await this._deleteSessionMapping(sessionHash)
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

  // ✅ 移除账户的限流状态
  async removeAccountRateLimit(accountId, accountType) {
    try {
      if (accountType === 'openai') {
        await openaiAccountService.setAccountRateLimited(accountId, false)
      } else if (accountType === 'openai-responses') {
        // 清除 OpenAI-Responses 账户的限流状态
        await openaiResponsesAccountService.updateAccount(accountId, {
          rateLimitedAt: '',
          rateLimitStatus: '',
          rateLimitResetAt: '',
          status: 'active',
          errorMessage: '',
          schedulable: 'true'
        })
        logger.info(`✅ Rate limit cleared for OpenAI-Responses account ${accountId}`)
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
  async isAccountRateLimited(accountId) {
    try {
      const account = await openaiAccountService.getAccount(accountId)
      if (!account) {
        return false
      }

      if (account.rateLimitStatus === 'limited') {
        // 如果有具体的重置时间，使用它
        if (account.rateLimitResetAt) {
          const resetTime = new Date(account.rateLimitResetAt).getTime()
          const now = Date.now()
          const isStillLimited = now < resetTime

          // 如果已经过了重置时间，自动清除限流状态
          if (!isStillLimited) {
            logger.info(`✅ Auto-clearing rate limit for account ${accountId} (reset time reached)`)
            await openaiAccountService.setAccountRateLimited(accountId, false)
            return false
          }

          return isStillLimited
        }

        // 如果没有具体的重置时间，使用默认的1小时
        if (account.rateLimitedAt) {
          const limitedAt = new Date(account.rateLimitedAt).getTime()
          const now = Date.now()
          const limitDuration = 60 * 60 * 1000 // 1小时
          if (now < limitedAt + limitDuration) {
            return true
          }
          await openaiAccountService.setAccountRateLimited(accountId, false)
          return false
        }
      }
      return false
    } catch (error) {
      logger.error(`❌ Failed to check rate limit status: ${accountId}`, error)
      throw error
    }
  }

  // 📊 更新账户最后使用时间
  async updateAccountLastUsed(accountId, accountType) {
    try {
      if (accountType === 'openai') {
        await openaiAccountService.recordUsage(accountId, 0)
        return
      }

      if (accountType === 'openai-responses') {
        await openaiResponsesAccountService.recordUsage(accountId, 0)
      }
    } catch (error) {
      logger.warn(`⚠️ Failed to update last used time for account ${accountId}:`, error)
    }
  }
}

module.exports = new UnifiedOpenAIScheduler()
