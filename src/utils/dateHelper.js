const config = require('../../config/config')

// Pre-computed 2-digit zero-padded lookup table ('00'..'59') to avoid per-call padStart allocations
const PAD2 = Array.from({ length: 60 }, (_, i) => (i < 10 ? `0${i}` : `${i}`))

// Ultra-fast 1-slot per-second memoization cache keyed by (epochSec, timezoneOffset)
let cachedEpochSec = -Infinity
let cachedOffset = NaN
let cachedPlain = ''
let cachedWithTz = ''
let cachedIso = ''

// Cached timezone suffix strings keyed by timezoneOffset
let cachedSuffixOffset = NaN
let cachedTzSuffix = ''
let cachedIsoSuffix = ''

function getTimezoneSuffixes(timezoneOffset) {
  if (timezoneOffset === cachedSuffixOffset) {
    return { tzSuffix: cachedTzSuffix, isoSuffix: cachedIsoSuffix }
  }
  const tzSign = timezoneOffset >= 0 ? '+' : ''
  const tzSuffix = ` (UTC${tzSign}${timezoneOffset})`

  const isoSign = timezoneOffset >= 0 ? '+' : '-'
  const absOffset = Math.abs(timezoneOffset)
  const offsetHours = String(Math.floor(absOffset)).padStart(2, '0')
  const offsetMinutes = String(Math.round((absOffset % 1) * 60)).padStart(2, '0')
  const isoSuffix = `${isoSign}${offsetHours}:${offsetMinutes}`

  cachedSuffixOffset = timezoneOffset
  cachedTzSuffix = tzSuffix
  cachedIsoSuffix = isoSuffix
  return { tzSuffix, isoSuffix }
}

function resolveEpochMs(date) {
  if (date === undefined) {
    return Date.now()
  }
  if (typeof date === 'number') {
    // Unix时间戳（秒）通常小于 10^10，毫秒时间戳通常大于 10^12
    return date < 10000000000 ? date * 1000 : date
  }
  if (date instanceof Date) {
    return date.getTime()
  }
  return new Date(date).getTime()
}

function padTwoDigits(n) {
  return n >= 0 && n < 60 ? PAD2[n] : String(n).padStart(2, '0')
}

function ensureSecondCached(ms, timezoneOffset) {
  const epochSec = Math.floor(ms / 1000)
  const offsetMs = timezoneOffset * 3600000
  const canMemoizeBySecond = offsetMs % 1000 === 0

  if (canMemoizeBySecond && epochSec === cachedEpochSec && timezoneOffset === cachedOffset) {
    return {
      plain: cachedPlain,
      withTz: cachedWithTz,
      iso: cachedIso
    }
  }

  const localTime = new Date(ms + offsetMs)
  const year = localTime.getUTCFullYear()
  const month = padTwoDigits(localTime.getUTCMonth() + 1)
  const day = padTwoDigits(localTime.getUTCDate())
  const hours = padTwoDigits(localTime.getUTCHours())
  const minutes = padTwoDigits(localTime.getUTCMinutes())
  const seconds = padTwoDigits(localTime.getUTCSeconds())

  const datePart = `${year}-${month}-${day}`
  const timePart = `${hours}:${minutes}:${seconds}`
  const plain = `${datePart} ${timePart}`
  const { tzSuffix, isoSuffix } = getTimezoneSuffixes(timezoneOffset)
  const withTz = `${plain}${tzSuffix}`
  const iso = `${datePart}T${timePart}${isoSuffix}`

  if (canMemoizeBySecond) {
    cachedEpochSec = epochSec
    cachedOffset = timezoneOffset
    cachedPlain = plain
    cachedWithTz = withTz
    cachedIso = iso
  }

  return { plain, withTz, iso }
}

/**
 * 格式化日期时间为指定时区的本地时间字符串
 * @param {Date|number|undefined} [date] - Date对象、时间戳（秒或毫秒），或省略以直接使用 Date.now()
 * @param {boolean} [includeTimezone=true] - 是否在输出中包含时区信息
 * @returns {string} 格式化后的时间字符串
 */
function formatDateWithTimezone(date, includeTimezone = true) {
  const ms = resolveEpochMs(date)
  const timezoneOffset = (config.system && config.system.timezoneOffset) || 8 // 默认 UTC+8

  if (Number.isFinite(ms) && Number.isFinite(timezoneOffset)) {
    const epochSec = Math.floor(ms / 1000)
    if (epochSec === cachedEpochSec && timezoneOffset === cachedOffset) {
      return includeTimezone ? cachedWithTz : cachedPlain
    }
    const entry = ensureSecondCached(ms, timezoneOffset)
    return includeTimezone ? entry.withTz : entry.plain
  }

  // Fallback for Invalid Date / NaN inputs without polluting the second cache
  const localTime = new Date(ms + timezoneOffset * 3600000)
  const year = localTime.getUTCFullYear()
  const month = String(localTime.getUTCMonth() + 1).padStart(2, '0')
  const day = String(localTime.getUTCDate()).padStart(2, '0')
  const hours = String(localTime.getUTCHours()).padStart(2, '0')
  const minutes = String(localTime.getUTCMinutes()).padStart(2, '0')
  const seconds = String(localTime.getUTCSeconds()).padStart(2, '0')
  const formattedDate = `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`

  if (includeTimezone) {
    const sign = timezoneOffset >= 0 ? '+' : ''
    return `${formattedDate} (UTC${sign}${timezoneOffset})`
  }
  return formattedDate
}

/**
 * 获取指定时区的ISO格式时间字符串
 * @param {Date|number|undefined} [date] - Date对象、时间戳（秒或毫秒），或省略以直接使用 Date.now()
 * @returns {string} ISO格式的时间字符串
 */
function getISOStringWithTimezone(date) {
  const ms = resolveEpochMs(date)
  const timezoneOffset = (config.system && config.system.timezoneOffset) || 8

  if (Number.isFinite(ms) && Number.isFinite(timezoneOffset)) {
    const epochSec = Math.floor(ms / 1000)
    if (epochSec === cachedEpochSec && timezoneOffset === cachedOffset) {
      return cachedIso
    }
    return ensureSecondCached(ms, timezoneOffset).iso
  }

  const localTimeStr = formatDateWithTimezone(date, false)
  const { isoSuffix } = getTimezoneSuffixes(timezoneOffset)
  return `${localTimeStr.replace(' ', 'T')}${isoSuffix}`
}

/**
 * 计算时间差并格式化为人类可读的字符串
 * @param {number} seconds - 秒数
 * @returns {string} 格式化的时间差字符串
 */
function formatDuration(seconds) {
  if (seconds < 60) {
    return `${seconds}秒`
  } else if (seconds < 3600) {
    const minutes = Math.floor(seconds / 60)
    return `${minutes}分钟`
  } else if (seconds < 86400) {
    const hours = Math.floor(seconds / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)
    return minutes > 0 ? `${hours}小时${minutes}分钟` : `${hours}小时`
  } else {
    const days = Math.floor(seconds / 86400)
    const hours = Math.floor((seconds % 86400) / 3600)
    return hours > 0 ? `${days}天${hours}小时` : `${days}天`
  }
}

module.exports = {
  formatDateWithTimezone,
  getISOStringWithTimezone,
  formatDuration
}
