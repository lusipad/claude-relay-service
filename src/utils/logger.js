const winston = require('winston')
const DailyRotateFile = require('winston-daily-rotate-file')
const config = require('../../config/config')
const { formatDateWithTimezone } = require('../utils/dateHelper')
const path = require('path')
const fs = require('fs')
const os = require('os')

// eslint-disable-next-line no-control-regex
const VALUE_CONTROL_CHAR_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
// eslint-disable-next-line no-control-regex
const KEY_CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/g
const LONE_SURROGATE_REGEX =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

const FILTERED_CONSTRUCTORS = new Set([
  'Socket',
  'TLSSocket',
  'HTTPParser',
  'IncomingMessage',
  'ServerResponse'
])

const FAST_PATH_MAX_DEPTH = 2
const FAST_PATH_MAX_ARRAY_LEN = 32
const MAX_SERIALIZED_LENGTH = 50000
const FILE_STREAM_BUFFER_SIZE = 64 * 1024
const BUFFERED_FILE_STREAM_OPTIONS = Object.freeze({
  flags: 'a',
  highWaterMark: FILE_STREAM_BUFFER_SIZE
})

/**
 * 单遍 charCodeAt 检查字符串是否包含控制字符或孤立 UTF-16 代理项。
 * 99.99%+ 的正常可打印/空白字符（含合法 UTF-16 emoji 代理对）在一次线性扫描后直接返回 false，零正则开销。
 * @param {string} str
 * @returns {boolean}
 */
function needsStringSanitization(str) {
  if (typeof str !== 'string') {
    return false
  }
  const len = str.length
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    if (c >= 0x20 && c < 0xd800) {
      if (c === 0x7f) {
        return true
      }
      continue
    }
    if (c === 0x09 || c === 0x0a || c === 0x0d || c > 0xdfff) {
      continue
    }
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const low = str.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        i++
        continue
      }
    }
    return true
  }
  return false
}

/**
 * 检查短标量字符串（如 timestamp / level / type）是否无需 JSON 转义即可直接内嵌双引号。
 * @param {*} str
 * @returns {boolean}
 */
function isCleanJsonScalarString(str) {
  if (typeof str !== 'string') {
    return false
  }
  const len = str.length
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x20 || c === 0x22 || c === 0x5c || c >= 0x7f) {
      return false
    }
  }
  return true
}

function needsKeySanitization(key) {
  const len = key.length
  for (let i = 0; i < len; i++) {
    const c = key.charCodeAt(i)
    if (c <= 0x1f || c === 0x7f || (c >= 0xd800 && c <= 0xdfff)) {
      return true
    }
  }
  return false
}

function sanitizeStringValue(value) {
  if (!needsStringSanitization(value)) {
    return value
  }
  try {
    return value.replace(VALUE_CONTROL_CHAR_REGEX, '').replace(LONE_SURROGATE_REGEX, '')
  } catch (error) {
    return '[Invalid String Data]'
  }
}

function sanitizeKeyString(key) {
  if (typeof key !== 'string' || !needsKeySanitization(key)) {
    return key
  }
  return key.replace(KEY_CONTROL_CHAR_REGEX, '').replace(LONE_SURROGATE_REGEX, '')
}

/**
 * 判断对象是否可直接交由原生 JSON.stringify 序列化（无需构建中间克隆树或 WeakSet）。
 * 仅对浅层纯对象/短数组（depth <= 2）且键值均无特殊控制字符/循环引用/Socket/自定义 toJSON 时返回 true。
 */
function canFastStringify(val, maxDepth, depth, root, parent) {
  if (depth > maxDepth) {
    return false
  }
  if (val === null) {
    return true
  }
  const type = typeof val
  if (type === 'string') {
    return !needsStringSanitization(val)
  }
  if (type === 'number' || type === 'boolean' || type === 'undefined') {
    return true
  }
  if (type === 'bigint') {
    return false
  }
  if (type !== 'object') {
    return true
  }

  // O(1) 祖先指针比较即可覆盖 depth <= 2 内的任何循环引用，无需分配 WeakSet
  if (val === root || val === parent) {
    return false
  }
  if (depth >= FAST_PATH_MAX_DEPTH || depth >= maxDepth) {
    // 若在边界深度，仅当空数组或空纯对象时无需继续展开
    if (Array.isArray(val)) {
      return val.length === 0 && depth <= maxDepth
    }
    const proto = Object.getPrototypeOf(val)
    if ((proto !== Object.prototype && proto !== null) || typeof val.toJSON === 'function') {
      return false
    }
    for (const k in val) {
      if (Object.prototype.hasOwnProperty.call(val, k)) {
        return false
      }
    }
    return true
  }

  const nextRoot = root === null ? val : root

  if (Array.isArray(val)) {
    const len = val.length
    if (len > FAST_PATH_MAX_ARRAY_LEN) {
      return false
    }
    for (let i = 0; i < len; i++) {
      if (!canFastStringify(val[i], maxDepth, depth + 1, nextRoot, val)) {
        return false
      }
    }
    return true
  }

  const proto = Object.getPrototypeOf(val)
  if ((proto !== Object.prototype && proto !== null) || typeof val.toJSON === 'function') {
    return false
  }

  // proto 已确认为 Object.prototype 或 null，原型链上不存在可枚举属性，无需逐键调用 hasOwnProperty
  for (const k in val) {
    if (needsKeySanitization(k) || !canFastStringify(val[k], maxDepth, depth + 1, nextRoot, val)) {
      return false
    }
  }
  return true
}

function truncateOversizedObject(sourceObj, serializedResult) {
  const truncated = { ...sourceObj, _truncated: true, _totalChars: serializedResult.length }
  // 第一轮: 截断单个大字段 (>10KB)
  for (const [k, v] of Object.entries(truncated)) {
    if (k.startsWith('_')) {
      continue
    }
    const fieldStr = typeof v === 'string' ? v : JSON.stringify(v)
    if (fieldStr && fieldStr.length > 10000) {
      truncated[k] = `${fieldStr.substring(0, 10000)}...[truncated]`
    }
  }
  // 第二轮: 如果总长度仍超 50KB，逐字段缩减到 2KB
  let secondResult = JSON.stringify(truncated)
  if (secondResult.length > MAX_SERIALIZED_LENGTH) {
    for (const [k, v] of Object.entries(truncated)) {
      if (k.startsWith('_')) {
        continue
      }
      const fieldStr = typeof v === 'string' ? v : JSON.stringify(v)
      if (fieldStr && fieldStr.length > 2000) {
        truncated[k] = `${fieldStr.substring(0, 2000)}...[truncated]`
      }
    }
    secondResult = JSON.stringify(truncated)
  }
  return secondResult
}

// 安全的 JSON 序列化函数，处理循环引用和特殊字符
const safeStringify = (obj, maxDepth = Infinity) => {
  try {
    // 热路径快速通道：对干净的原始值及浅层普通日志对象直接调用 JSON.stringify，零克隆/零正则/零 WeakSet
    if (canFastStringify(obj, maxDepth, 0, null, null)) {
      const fastResult = JSON.stringify(obj)
      if (
        fastResult &&
        fastResult.length > MAX_SERIALIZED_LENGTH &&
        obj !== null &&
        typeof obj === 'object'
      ) {
        return truncateOversizedObject(obj, fastResult)
      }
      return fastResult
    }

    const seen = new WeakSet()

    const replacer = (key, value, depth = 0) => {
      if (depth > maxDepth) {
        return '[Max Depth Reached]'
      }

      if (typeof value === 'string') {
        return sanitizeStringValue(value)
      }

      if (value !== null && typeof value === 'object') {
        if (seen.has(value)) {
          return '[Circular Reference]'
        }
        seen.add(value)

        // 过滤掉常见的循环引用网络流对象
        if (value.constructor && FILTERED_CONSTRUCTORS.has(value.constructor.name)) {
          return `[${value.constructor.name} Object]`
        }

        if (Array.isArray(value)) {
          return value.map((item, index) => replacer(index, item, depth + 1))
        }

        const result = {}
        for (const [k, v] of Object.entries(value)) {
          const safeKey = sanitizeKeyString(k)
          result[safeKey] = replacer(safeKey, v, depth + 1)
        }
        return result
      }

      return value
    }

    const processed = replacer('', obj)
    const result = JSON.stringify(processed)
    // 体积保护: 超过 50KB 时对大字段做截断，保留顶层结构
    if (
      result &&
      result.length > MAX_SERIALIZED_LENGTH &&
      processed &&
      typeof processed === 'object'
    ) {
      return truncateOversizedObject(processed, result)
    }
    return result
  } catch (error) {
    // 如果JSON.stringify仍然失败，使用更保守的方法
    try {
      return JSON.stringify({
        error: 'Failed to serialize object',
        message: error.message,
        type: typeof obj,
        keys: obj && typeof obj === 'object' ? Object.keys(obj) : undefined
      })
    } catch (finalError) {
      return '{"error":"Critical serialization failure","message":"Unable to serialize any data"}'
    }
  }
}

// 控制台不显示的 metadata 字段（已在 message 中或低价值）
const CONSOLE_SKIP_KEYS = new Set(['type', 'level', 'message', 'timestamp', 'stack'])
const LEVEL_SYMBOL = Symbol.for('level')

// 根 Logger 格式化一次时间戳，子 Transport 发现 info.timestamp 已就绪时直接复用
const ensureTimestamp = winston.format((info) => {
  if (!info.timestamp) {
    info.timestamp = formatDateWithTimezone(undefined, false)
  }
  if (!info[LEVEL_SYMBOL] && typeof info.level === 'string') {
    info[LEVEL_SYMBOL] = info.level
  }
  return info
})

const rootBaseFormat = winston.format.combine(
  winston.format.timestamp({ format: () => formatDateWithTimezone(undefined, false) }),
  winston.format.errors({ stack: true })
)

// 控制台格式: 树形展示 metadata（无额外用户 metadata 时直接构造单行字符串，零数组分配，零 safeStringify）
const createConsoleFormat = () =>
  winston.format.combine(
    ensureTimestamp(),
    winston.format.errors({ stack: true }),
    winston.format.colorize(),
    winston.format.printf((info) => {
      const { message, timestamp, stack } = info
      // 时间戳只取时分秒（零数组分配）
      let shortTime = ''
      if (typeof timestamp === 'string') {
        const spaceIdx = timestamp.lastIndexOf(' ')
        shortTime = spaceIdx >= 0 ? timestamp.slice(spaceIdx + 1) : timestamp
      }

      // 快速路径：无额外用户 metadata 时零 Object.entries / 零 .filter / 零数组分配 / 零 safeStringify
      let extraKeys = null
      for (const k in info) {
        if (!CONSOLE_SKIP_KEYS.has(k) && Object.prototype.hasOwnProperty.call(info, k)) {
          if (extraKeys === null) {
            extraKeys = [k]
          } else {
            extraKeys.push(k)
          }
        }
      }

      if (extraKeys === null) {
        return stack ? `${shortTime} ${message}\n${stack}` : `${shortTime} ${message}`
      }

      let logMessage = `${shortTime} ${message}`
      const indent = ' '.repeat(shortTime.length + 1)
      for (let i = 0; i < extraKeys.length; i++) {
        const key = extraKeys[i]
        const value = info[key]
        const branch = i === extraKeys.length - 1 ? '└─' : '├─'
        const displayValue =
          value !== null && typeof value === 'object' ? safeStringify(value) : String(value)
        logMessage += `\n${indent}${branch} ${key}: ${displayValue}`
      }

      if (stack) {
        logMessage += `\n${stack}`
      }
      return logMessage
    })
  )

// 文件格式: NDJSON（无额外用户 metadata 时直接单字符串拼接，零中间对象分配，零 safeStringify）
const createFileFormat = () =>
  winston.format.combine(
    ensureTimestamp(),
    winston.format.errors({ stack: true }),
    winston.format.printf((info) => {
      let hasExtra = Boolean(info.stack)
      let typeVal
      if (!hasExtra) {
        for (const k in info) {
          if (k === 'level' || k === 'message' || k === 'timestamp') {
            continue
          }
          if (k === 'type' && isCleanJsonScalarString(info.type)) {
            typeVal = info.type
            continue
          }
          if (Object.prototype.hasOwnProperty.call(info, k)) {
            hasExtra = true
            break
          }
        }
      }

      if (!hasExtra && info.message !== undefined && typeof info.message !== 'object') {
        const { timestamp, level, message } = info
        const msgStr = typeof message === 'string' ? message : String(message)
        if (
          msgStr.length <= MAX_SERIALIZED_LENGTH &&
          !needsStringSanitization(msgStr) &&
          isCleanJsonScalarString(timestamp) &&
          isCleanJsonScalarString(level)
        ) {
          const encodedMsg = JSON.stringify(msgStr)
          return typeVal !== undefined
            ? `{"ts":"${timestamp}","lvl":"${level}","msg":${encodedMsg},"type":"${typeVal}"}`
            : `{"ts":"${timestamp}","lvl":"${level}","msg":${encodedMsg}}`
        }
      }

      const entry = { ts: info.timestamp, lvl: info.level, msg: info.message }
      for (const k in info) {
        if (
          k !== 'level' &&
          k !== 'message' &&
          k !== 'timestamp' &&
          k !== 'stack' &&
          Object.prototype.hasOwnProperty.call(info, k)
        ) {
          entry[k] = info[k]
        }
      }
      if (info.stack) {
        entry.stack = info.stack
      }
      return safeStringify(entry)
    })
  )

const fileFormat = createFileFormat()
const consoleFormat = createConsoleFormat()
const isTestEnv = Boolean(process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID)
const isConsoleEnabled = process.env.LOG_CONSOLE !== 'false'

// 📁 确保日志目录存在并设置权限
if (!fs.existsSync(config.logging.dirname)) {
  fs.mkdirSync(config.logging.dirname, { recursive: true, mode: 0o755 })
}

// 🔄 增强的日志轮转配置（64KB 缓冲流写入，避免逐行小系统调用阻塞事件循环）
const createRotateTransport = (filename, level = null) => {
  const transport = new DailyRotateFile({
    filename: path.join(config.logging.dirname, filename),
    datePattern: 'YYYY-MM-DD',
    zippedArchive: true,
    maxSize: config.logging.maxSize,
    maxFiles: config.logging.maxFiles,
    auditFile: path.join(config.logging.dirname, `.${filename.replace('%DATE%', 'audit')}.json`),
    format: fileFormat,
    options: { ...BUFFERED_FILE_STREAM_OPTIONS }
  })

  if (level) {
    transport.level = level
  }

  // 监听轮转事件（测试环境关闭以避免 Jest 退出后输出）
  if (!isTestEnv) {
    transport.on('rotate', (oldFilename, newFilename) => {
      console.log(`📦 Log rotated: ${oldFilename} -> ${newFilename}`)
    })

    transport.on('new', (newFilename) => {
      console.log(`📄 New log file created: ${newFilename}`)
    })

    transport.on('archive', (zipFilename) => {
      console.log(`🗜️ Log archived: ${zipFilename}`)
    })
  }

  return transport
}

const dailyRotateFileTransport = createRotateTransport('claude-relay-%DATE%.log')
const errorFileTransport = createRotateTransport('claude-relay-error-%DATE%.log', 'error')
const consoleTransport = isConsoleEnabled
  ? new winston.transports.Console({
      format: consoleFormat,
      handleExceptions: false,
      handleRejections: false
    })
  : null

// 🔒 创建专门的安全日志记录器
const securityLogger = winston.createLogger({
  level: 'warn',
  format: rootBaseFormat,
  transports: [createRotateTransport('claude-relay-security-%DATE%.log', 'warn')],
  silent: false
})

// 🔐 创建专门的认证详细日志记录器（记录完整的认证响应）
const authDetailLogger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp({ format: () => formatDateWithTimezone(undefined, false) }),
    winston.format.printf(({ level, message, timestamp, data }) => {
      // 使用更深的深度和格式化的JSON输出
      const jsonData = data ? JSON.stringify(data, null, 2) : '{}'
      return `[${timestamp}] ${level.toUpperCase()}: ${message}\n${jsonData}\n${'='.repeat(80)}`
    })
  ),
  transports: [createRotateTransport('claude-relay-auth-detail-%DATE%.log', 'info')],
  silent: false
})

// 🌟 增强的 Winston logger
const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || config.logging.level,
  format: rootBaseFormat,
  transports: [
    // 📄 64KB 缓冲文件输出
    dailyRotateFileTransport,
    errorFileTransport,

    // 🖥️ 控制台输出（默认开启，可通过 LOG_CONSOLE=false 关闭以避免高并发 stdout 管道阻塞）
    ...(consoleTransport ? [consoleTransport] : [])
  ],

  // 🚨 异常处理
  exceptionHandlers: [
    new winston.transports.File({
      filename: path.join(config.logging.dirname, 'exceptions.log'),
      format: fileFormat,
      maxsize: 10485760, // 10MB
      maxFiles: 5,
      options: { ...BUFFERED_FILE_STREAM_OPTIONS }
    }),
    ...(isConsoleEnabled
      ? [
          new winston.transports.Console({
            format: consoleFormat
          })
        ]
      : [])
  ],

  // 🔄 未捕获异常处理
  rejectionHandlers: [
    new winston.transports.File({
      filename: path.join(config.logging.dirname, 'rejections.log'),
      format: fileFormat,
      maxsize: 10485760, // 10MB
      maxFiles: 5,
      options: { ...BUFFERED_FILE_STREAM_OPTIONS }
    }),
    ...(isConsoleEnabled
      ? [
          new winston.transports.Console({
            format: consoleFormat
          })
        ]
      : [])
  ],

  // 防止进程退出
  exitOnError: false
})

// ⚡ 维护与 logger.level 实时同步的 O(1) 快速级别整数与布尔门控标志
const NPM_LEVELS = winston.config.npm.levels
const LEVEL_ERROR = NPM_LEVELS.error
const LEVEL_WARN = NPM_LEVELS.warn
const LEVEL_INFO = NPM_LEVELS.info
const LEVEL_VERBOSE = NPM_LEVELS.verbose
const LEVEL_DEBUG = NPM_LEVELS.debug

let currentLevel = logger.level || process.env.LOG_LEVEL || config.logging.level || 'info'
let currentLevelValue = NPM_LEVELS[currentLevel] ?? LEVEL_INFO
let isWarnEnabled = currentLevelValue >= LEVEL_WARN
let isInfoEnabled = currentLevelValue >= LEVEL_INFO
let isVerboseEnabled = currentLevelValue >= LEVEL_VERBOSE
let isDebugEnabled = currentLevelValue >= LEVEL_DEBUG
let isVerboseApiEnv = process.env.LOG_VERBOSE_API === 'true'
let isApiTraceEnabled = isDebugEnabled || isVerboseApiEnv

function syncLevelFlags(nextLevel) {
  if (typeof nextLevel === 'string' && nextLevel.length > 0) {
    currentLevel = nextLevel
  }
  currentLevelValue = NPM_LEVELS[currentLevel] ?? LEVEL_INFO
  isWarnEnabled = currentLevelValue >= LEVEL_WARN
  isInfoEnabled = currentLevelValue >= LEVEL_INFO
  isVerboseEnabled = currentLevelValue >= LEVEL_VERBOSE
  isDebugEnabled = currentLevelValue >= LEVEL_DEBUG
  isVerboseApiEnv = process.env.LOG_VERBOSE_API === 'true'
  isApiTraceEnabled = isDebugEnabled || isVerboseApiEnv
}

syncLevelFlags(currentLevel)

Object.defineProperty(logger, 'level', {
  configurable: true,
  enumerable: true,
  get() {
    return currentLevel
  },
  set(nextLevel) {
    syncLevelFlags(nextLevel)
  }
})

logger.syncLevelFlags = () => syncLevelFlags(currentLevel)
logger.isLevelEnabled = (lvl) => (NPM_LEVELS[lvl] ?? LEVEL_ERROR) <= currentLevelValue
logger.isDebugEnabled = () => isDebugEnabled
logger.isApiTraceEnabled = () =>
  isApiTraceEnabled || Boolean(isTestEnv && process.env.LOG_VERBOSE_API === 'true')

// 导出序列化、格式化与传输引用以便单元测试与基准测试直接调用
logger.safeStringify = safeStringify
logger.needsStringSanitization = needsStringSanitization
logger.createConsoleFormat = createConsoleFormat
logger.createFileFormat = createFileFormat
logger.consoleTransport = consoleTransport
logger.FILE_STREAM_BUFFER_SIZE = FILE_STREAM_BUFFER_SIZE

// 📊 日志统计（词法闭包直接绑定固定 Hidden Class 对象，避免 Winston DerivedLogger 字典模式属性查找开销）
const stats = {
  requests: 0,
  errors: 0,
  warnings: 0,
  api: 0,
  database: 0,
  debug: 0
}
logger.stats = stats

// 重写原始方法：快速门控短路（零 ...args 数组分配、零 arguments 实例化）+ O(1) 统计
const originalError = logger.error
const originalWarn = logger.warn
const originalInfo = logger.info
const originalVerbose = logger.verbose
const originalDebug = logger.debug

function forwardWithExtraArgs(fn, ctx, args) {
  return fn.apply(ctx, args)
}

logger.error = function (message, meta) {
  stats.errors++
  if (arguments.length <= 1) {
    return originalError.call(this, message)
  }
  if (arguments.length === 2) {
    return originalError.call(this, message, meta)
  }
  return forwardWithExtraArgs(originalError, this, arguments)
}

logger.warn = function (message, meta) {
  stats.warnings++
  if (!isWarnEnabled) {
    return logger
  }
  if (arguments.length <= 1) {
    return originalWarn.call(this, message)
  }
  if (arguments.length === 2) {
    return originalWarn.call(this, message, meta)
  }
  return forwardWithExtraArgs(originalWarn, this, arguments)
}

logger.info = function (message, meta) {
  if (meta !== null && typeof meta === 'object' && meta.type === 'request') {
    stats.requests++
  }
  if (!isInfoEnabled) {
    return logger
  }
  if (arguments.length <= 1) {
    return originalInfo.call(this, message)
  }
  if (arguments.length === 2) {
    return originalInfo.call(this, message, meta)
  }
  return forwardWithExtraArgs(originalInfo, this, arguments)
}

logger.verbose = (message, meta, extra) => {
  if (!isVerboseEnabled) {
    return logger
  }
  if (extra !== undefined) {
    return originalVerbose.call(logger, message, meta, extra)
  }
  return meta !== undefined
    ? originalVerbose.call(logger, message, meta)
    : originalVerbose.call(logger, message)
}

logger.debug = (message, meta, extra) => {
  stats.debug++
  if (!isDebugEnabled) {
    return logger
  }
  if (extra !== undefined) {
    return originalDebug.call(logger, message, meta, extra)
  }
  return meta !== undefined
    ? originalDebug.call(logger, message, meta)
    : originalDebug.call(logger, message)
}

// 🎯 增强的自定义方法
logger.success = (message, metadata) => {
  if (!isInfoEnabled) {
    return logger
  }
  const meta =
    metadata && typeof metadata === 'object'
      ? { type: 'success', ...metadata }
      : { type: 'success' }
  return logger.info(`✅ ${message}`, meta)
}

logger.start = (message, metadata) => {
  if (!isInfoEnabled) {
    return logger
  }
  const meta =
    metadata && typeof metadata === 'object'
      ? { type: 'startup', ...metadata }
      : { type: 'startup' }
  return logger.info(`🚀 ${message}`, meta)
}

logger.request = (method, url, status, duration, metadata) => {
  if (status < 300) {
    if (!isInfoEnabled) {
      stats.requests++
      return logger
    }
    return logger.info(`🟢 ${method} ${url} - ${status} (${duration}ms)`, {
      type: 'request',
      method,
      url,
      status,
      duration,
      ...metadata
    })
  }

  const emoji = status >= 400 ? '🔴' : '🟡'
  const level = status >= 400 ? 'error' : 'warn'
  return logger[level](`${emoji} ${method} ${url} - ${status} (${duration}ms)`, {
    type: 'request',
    method,
    url,
    status,
    duration,
    ...metadata
  })
}

// 热路径详细跟踪日志：默认仅在 debug 级别或 LOG_VERBOSE_API=true 时写入 Winston，~2ns 门控短路
logger.api = (message, metadata) => {
  stats.api++
  if (!isApiTraceEnabled && !(isTestEnv && process.env.LOG_VERBOSE_API === 'true')) {
    return logger
  }
  const meta =
    metadata && typeof metadata === 'object' ? { type: 'api', ...metadata } : { type: 'api' }
  if (isInfoEnabled) {
    return originalInfo.call(logger, `🔗 ${message}`, meta)
  }
  if (isDebugEnabled) {
    return originalDebug.call(logger, `🔗 ${message}`, meta)
  }
  return logger
}

logger.security = (message, metadata = {}) => {
  const securityData = {
    type: 'security',
    timestamp: new Date().toISOString(),
    pid: process.pid,
    hostname: os.hostname(),
    ...metadata
  }

  // 记录到主日志
  logger.warn(`🔒 ${message}`, securityData)

  // 记录到专门的安全日志文件
  try {
    securityLogger.warn(`🔒 ${message}`, securityData)
  } catch (error) {
    // 如果安全日志文件不可用，只记录到主日志
    console.warn('Security logger not available:', error.message)
  }
}

logger.database = (message, metadata) => {
  stats.database++
  if (!isApiTraceEnabled && !(isTestEnv && process.env.LOG_VERBOSE_API === 'true')) {
    return logger
  }
  const meta =
    metadata && typeof metadata === 'object'
      ? { type: 'database', ...metadata }
      : { type: 'database' }
  if (isDebugEnabled) {
    return originalDebug.call(logger, `💾 ${message}`, meta)
  }
  if (isInfoEnabled) {
    return originalInfo.call(logger, `💾 ${message}`, meta)
  }
  return logger
}

logger.performance = (message, metadata) => {
  if (!isInfoEnabled) {
    return logger
  }
  const meta =
    metadata && typeof metadata === 'object'
      ? { type: 'performance', ...metadata }
      : { type: 'performance' }
  return logger.info(`⚡ ${message}`, meta)
}

logger.audit = (message, metadata = {}) => {
  logger.info(`📋 ${message}`, {
    type: 'audit',
    timestamp: new Date().toISOString(),
    pid: process.pid,
    ...metadata
  })
}

// 🔧 性能监控方法
logger.timer = (label) => {
  const start = Date.now()
  return {
    end: (message = '', metadata = {}) => {
      const duration = Date.now() - start
      logger.performance(`${label} ${message}`, { duration, ...metadata })
      return duration
    }
  }
}

// 📈 获取日志统计
logger.getStats = () => ({ ...stats })

// 🧹 清理统计
logger.resetStats = () => {
  stats.requests = 0
  stats.errors = 0
  stats.warnings = 0
  stats.api = 0
  stats.database = 0
  stats.debug = 0
}

// 📡 健康检查
logger.healthCheck = () => {
  try {
    const testMessage = 'Logger health check'
    logger.debug(testMessage)
    return { healthy: true, timestamp: new Date().toISOString() }
  } catch (error) {
    return { healthy: false, error: error.message, timestamp: new Date().toISOString() }
  }
}

// 🔐 记录认证详细信息的方法
logger.authDetail = (message, data = {}) => {
  try {
    // 记录到主日志（简化版）
    logger.info(`🔐 ${message}`, {
      type: 'auth-detail',
      summary: {
        hasAccessToken: !!data.access_token,
        hasRefreshToken: !!data.refresh_token,
        scopes: data.scope || data.scopes,
        organization: data.organization?.name,
        account: data.account?.email_address
      }
    })

    // 记录到专门的认证详细日志文件（完整数据）
    authDetailLogger.info(message, { data })
  } catch (error) {
    logger.error('Failed to log auth detail:', error)
  }
}

// 🎬 启动日志记录系统
logger.start('Logger initialized', {
  level: currentLevel,
  directory: config.logging.dirname,
  maxSize: config.logging.maxSize,
  maxFiles: config.logging.maxFiles,
  envOverride: process.env.LOG_LEVEL ? true : false
})

module.exports = logger
