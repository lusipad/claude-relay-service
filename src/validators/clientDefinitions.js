/**
 * 客户端定义配置
 * 定义所有支持的原生客户端类型和它们的属性
 *
 * allowedPathPrefixes: 允许访问的路径前缀白名单
 * - 当启用客户端限制时，只有匹配白名单的路径才允许访问
 */

const CLIENT_DEFINITIONS = {
  CLAUDE_CODE: {
    id: 'claude_code',
    name: 'Claude Code',
    displayName: 'Claude Code CLI',
    description: 'Claude Code command-line interface',
    icon: '🤖',
    // Claude Code 仅允许访问 Claude 原生端点
    allowedPathPrefixes: [
      '/api/v1/messages',
      '/api/v1/models',
      '/api/v1/me',
      '/api/v1/usage',
      '/api/v1/key-info',
      '/api/v1/organizations',
      '/api/event_logging',
      '/api/health',
      '/claude/v1/messages',
      '/claude/v1/models',
      '/claude/v1/me',
      '/claude/v1/usage',
      '/claude/v1/key-info',
      '/claude/v1/organizations',
      '/claude/event_logging',
      '/claude/health',
      '/event_logging',
      '/v1/messages',
      '/v1/models',
      '/v1/me',
      '/v1/usage',
      '/v1/key-info',
      '/v1/organizations'
    ]
  },

  CODEX_CLI: {
    id: 'codex_cli',
    name: 'Codex CLI',
    displayName: 'Codex Command Line Tool',
    description: 'OpenAI Codex CLI / Desktop / IDE clients',
    icon: '🔷',
    // Codex 客户端允许访问的 OpenAI 原生 Responses、模型列表、语音转写与生图端点
    allowedPathPrefixes: [
      '/openai/responses',
      '/openai/v1/responses',
      '/openai/models',
      '/openai/v1/models',
      '/openai/transcribe',
      '/openai/audio',
      '/openai/v1/audio',
      '/openai/images',
      '/openai/v1/images',
      '/openai/realtime',
      '/openai/v1/realtime',
      '/openai/usage',
      '/openai/key-info',
      '/api/responses',
      '/api/v1/responses',
      '/api/v1/audio',
      '/api/v1/images',
      '/api/v1/realtime',
      '/v1/responses',
      '/responses',
      '/transcribe',
      '/v1/audio',
      '/audio',
      '/v1/images',
      '/images',
      '/v1/realtime',
      '/realtime'
    ]
  }
}

// 导出客户端ID枚举
const CLIENT_IDS = {
  CLAUDE_CODE: 'claude_code',
  CODEX_CLI: 'codex_cli'
}

// 获取所有客户端定义
function getAllClientDefinitions() {
  return Object.values(CLIENT_DEFINITIONS)
}

// 根据ID获取客户端定义
function getClientDefinitionById(clientId) {
  return Object.values(CLIENT_DEFINITIONS).find((client) => client.id === clientId)
}

// 检查客户端ID是否有效
function isValidClientId(clientId) {
  return Object.values(CLIENT_IDS).includes(clientId)
}

/**
 * 检查路径是否允许指定客户端访问
 * @param {string} clientId - 客户端ID
 * @param {string} path - 请求路径 (originalUrl 或 path)
 * @returns {boolean} 是否允许
 */
function isPathAllowedForClient(clientId, path) {
  const definition = getClientDefinitionById(clientId)
  if (!definition) {
    return false
  }

  // 如果没有定义 allowedPathPrefixes，则不限制路径（向后兼容）
  if (!definition.allowedPathPrefixes || definition.allowedPathPrefixes.length === 0) {
    return true
  }

  const normalizedPath = (path || '').split('?')[0].toLowerCase()
  return definition.allowedPathPrefixes.some((prefix) =>
    normalizedPath.startsWith(prefix.toLowerCase())
  )
}

module.exports = {
  CLIENT_DEFINITIONS,
  CLIENT_IDS,
  getAllClientDefinitions,
  getClientDefinitionById,
  isValidClientId,
  isPathAllowedForClient
}
