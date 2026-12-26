/**
 * 统一的 CDN Headers 过滤列表
 *
 * 用于各服务在原有过滤逻辑基础上，额外移除 Cloudflare CDN 和代理相关的 headers
 * 避免触发上游 API（如 88code）的安全检查
 *
 * 性能：过滤名单在模块加载时预构建为 Set（O(1) 查找），不再在每个请求中
 * 重新分配数组并做 O(N) 的 includes 线性扫描。
 */

// Cloudflare CDN headers（橙色云代理模式会添加这些）
const cdnHeaders = [
  'x-real-ip',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-accel-buffering',
  'cf-ray',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-visitor',
  'cf-request-id',
  'cdn-loop',
  'true-client-ip'
]

// OpenAI/Responses API 跳过的 headers（在原有 skipHeaders 基础上添加 CDN headers）
const OPENAI_SKIP_HEADERS = new Set([
  'host',
  'content-length',
  'authorization',
  'x-api-key',
  'x-cr-api-key',
  'connection',
  'upgrade',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  ...cdnHeaders
])

// Claude/Anthropic API 白名单：只允许以下 headers
const CLAUDE_ALLOWED_HEADERS = new Set([
  'accept',
  'x-stainless-retry-count',
  'x-stainless-timeout',
  'x-stainless-lang',
  'x-stainless-package-version',
  'x-stainless-os',
  'x-stainless-arch',
  'x-stainless-runtime',
  'x-stainless-runtime-version',
  'x-stainless-helper-method',
  'anthropic-dangerous-direct-browser-access',
  'anthropic-version',
  'x-app',
  'anthropic-beta',
  'accept-language',
  'sec-fetch-mode',
  // 注意：不透传 accept-encoding，避免客户端发送的 zstd 等 Node.js 不支持的编码
  // 被转发到上游，导致 axios 无法解压响应（Node 18 zlib 不支持 zstd）
  'user-agent',
  'content-type',
  'connection'
])

// Gemini API 跳过的 headers
const GEMINI_SKIP_HEADERS = new Set([
  'host',
  'content-length',
  'authorization',
  'x-api-key',
  'connection',
  ...cdnHeaders
])

/**
 * 按名单过滤 headers
 * @param {object} headers - 原始 headers
 * @param {Set<string>} names - 名单（小写）
 * @param {boolean} allow - true=白名单（仅保留名单内），false=黑名单（移除名单内）
 * @returns {object}
 */
function filterHeaders(headers, names, allow) {
  const filtered = {}
  if (!headers) {
    return filtered
  }
  const keys = Object.keys(headers)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (names.has(key.toLowerCase()) === allow) {
      filtered[key] = headers[key]
    }
  }
  return filtered
}

/**
 * 为 OpenAI/Responses API 过滤 headers
 * 在原有 skipHeaders 基础上添加 CDN headers
 */
function filterForOpenAI(headers) {
  return filterHeaders(headers, OPENAI_SKIP_HEADERS, false)
}

/**
 * 为 Claude/Anthropic API 过滤 headers
 * 使用白名单模式，只允许指定的 headers 通过
 */
function filterForClaude(headers) {
  return filterHeaders(headers, CLAUDE_ALLOWED_HEADERS, true)
}

/**
 * 为 Gemini API 过滤 headers（如果需要转发客户端 headers 时使用）
 * 目前 Gemini 服务不转发客户端 headers，仅提供此方法备用
 */
function filterForGemini(headers) {
  return filterHeaders(headers, GEMINI_SKIP_HEADERS, false)
}

module.exports = {
  cdnHeaders,
  filterForOpenAI,
  filterForClaude,
  filterForGemini
}
