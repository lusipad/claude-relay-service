import { defineStore } from 'pinia'
import * as httpApis from '@/utils/http_apis'

// AccountsView 在表单成功后统一刷新。批量创建不再为每个账户重新拉取整个平台。
const mutateAccount =
  (request) =>
  async (...args) => {
    const result = await request(...args)
    if (!result?.success) throw new Error(result?.message || '账户保存失败')
    return result
  }

const oauth = (request) => async (payload) => {
  const result = await request(payload)
  if (!result?.success) throw new Error(result?.message || '账户授权失败')
  return result.data
}

export const useAccountsStore = defineStore('accounts', () => ({
  createClaudeAccount: mutateAccount(httpApis.createClaudeAccountApi),
  createClaudeConsoleAccount: mutateAccount(httpApis.createClaudeConsoleAccountApi),
  createOpenAIAccount: mutateAccount(httpApis.createOpenAIAccountApi),
  createOpenAIResponsesAccount: mutateAccount(httpApis.createOpenAIResponsesAccountApi),
  updateClaudeAccount: mutateAccount(httpApis.updateClaudeAccountApi),
  updateClaudeConsoleAccount: mutateAccount(httpApis.updateClaudeConsoleAccountApi),
  updateOpenAIAccount: mutateAccount(httpApis.updateOpenAIAccountApi),
  updateOpenAIResponsesAccount: mutateAccount(httpApis.updateOpenAIResponsesAccountApi),
  generateClaudeAuthUrl: oauth(httpApis.generateClaudeAuthUrlApi),
  exchangeClaudeCode: oauth(httpApis.exchangeClaudeCodeApi),
  generateClaudeSetupTokenUrl: oauth(httpApis.generateClaudeSetupTokenUrlApi),
  exchangeClaudeSetupTokenCode: oauth(httpApis.exchangeClaudeSetupTokenApi),
  oauthWithCookie: oauth(httpApis.claudeOAuthWithCookieApi),
  oauthSetupTokenWithCookie: oauth(httpApis.claudeSetupTokenWithCookieApi),
  generateOpenAIAuthUrl: oauth(httpApis.generateOpenAIAuthUrlApi),
  exchangeOpenAICode: oauth(httpApis.exchangeOpenAICodeApi)
}))
