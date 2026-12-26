/**
 * Admin Routes - 主入口文件
 * 按需惰性加载并挂载所有子路由模块（仅保留原生 Claude 与 OpenAI / Codex 渠道），
 * 避免纯 API 转发进程启动时将 17 个管理路由文件加载进 V8 堆内存。
 */

const express = require('express')
const router = express.Router()

function lazyRouter(loader) {
  let cachedRouter = null
  return (req, res, next) => {
    if (!cachedRouter) {
      cachedRouter = loader()
    }
    return cachedRouter(req, res, next)
  }
}

// 挂载所有子路由
// 使用完整路径的模块（直接挂载到根路径）
router.use(
  '/',
  lazyRouter(() => require('./apiKeys'))
)
router.use(
  '/',
  lazyRouter(() => require('./claudeAccounts'))
)
router.use(
  '/',
  lazyRouter(() => require('./claudeConsoleAccounts'))
)
router.use(
  '/',
  lazyRouter(() => require('./openaiResponsesAccounts'))
)
router.use(
  '/',
  lazyRouter(() => require('./dashboard'))
)
router.use(
  '/',
  lazyRouter(() => require('./usageStats'))
)
router.use(
  '/',
  lazyRouter(() => require('./accountBalance'))
)
router.use(
  '/',
  lazyRouter(() => require('./system'))
)
router.use(
  '/',
  lazyRouter(() => require('./concurrency'))
)
router.use(
  '/',
  lazyRouter(() => require('./claudeRelayConfig'))
)
router.use(
  '/',
  lazyRouter(() => require('./sync'))
)
router.use(
  '/',
  lazyRouter(() => require('./serviceRates'))
)
router.use(
  '/',
  lazyRouter(() => require('./quotaCards'))
)
router.use(
  '/',
  lazyRouter(() => require('./errorHistory'))
)
router.use(
  '/',
  lazyRouter(() => require('./requestDetails'))
)

// 使用相对路径的模块（需要指定基础路径前缀）
router.use(
  '/account-groups',
  lazyRouter(() => require('./accountGroups'))
)
router.use(
  '/openai-accounts',
  lazyRouter(() => require('./openaiAccounts'))
)

module.exports = router
