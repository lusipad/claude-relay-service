'use strict'

const { isWhitespaceOnlyBuffer } = require('./hotPathCache')

const BILLING_HEADER_BYTES = Buffer.from('x-anthropic-billing-header')
const STORE_FALSE_PREFIX = Buffer.from('"store":false,')
const STORE_FALSE_EMPTY_OBJECT = Buffer.from('{"store":false}')

const DEFAULT_BODY_LIMIT_BYTES = 32 * 1024 * 1024
const MAX_JSON_DEPTH = 512
const SHARED_STATE_STACK = new Uint8Array(MAX_JSON_DEPTH)

// Iterative state machine codes for zero-recursion compound JSON skipping
const STATE_OBJECT_AFTER_VALUE = 1
const STATE_ARRAY_AFTER_VALUE = 2

const RELAY_JSON_PATHS = new Set([
  '/api/v1/messages',
  '/claude/v1/messages',
  '/v1/messages',
  '/api/claude/v1/messages',
  '/openai/responses',
  '/openai/v1/responses',
  '/openai/responses/compact',
  '/openai/v1/responses/compact',
  '/api/v1/responses',
  '/api/v1/responses/compact',
  '/api/responses',
  '/api/responses/compact',
  '/v1/responses',
  '/v1/responses/compact',
  '/responses',
  '/responses/compact'
])

// Module-level scratch flags for zero-allocation string/scalar scanning (synchronous single-turn)
let _lastStringHadEscape = false
let _parsedScalarValue = null
let _parsedScalarMatched = false
let _foundCacheControlKey = false

function parseByteLimit(limit, fallbackBytes = DEFAULT_BODY_LIMIT_BYTES) {
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    return Math.floor(limit)
  }
  if (typeof limit === 'string') {
    const trimmed = limit.trim()
    const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i)
    if (match) {
      const num = parseFloat(match[1])
      const unit = (match[2] || 'b').toLowerCase()
      const mult =
        unit === 'gb' ? 1024 * 1024 * 1024 : unit === 'mb' ? 1024 * 1024 : unit === 'kb' ? 1024 : 1
      return Math.floor(num * mult)
    }
  }
  return fallbackBytes
}

function skipWhitespace(buf, i, len) {
  while (i < len) {
    const c = buf[i]
    if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) {
      i++
    } else {
      break
    }
  }
  return i
}

function isHexByte(c) {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66)
}

/**
 * Scans a JSON string literal starting at `quotePos` (`buf[quotePos] === 0x22`),
 * validating RFC 8259 escapes and control characters (< 0x20).
 * Returns the byte index of the closing `"`, or -1 if invalid/unterminated.
 */
function scanJsonStringEnd(buf, quotePos, len) {
  let hasEscape = false
  let i = quotePos + 1
  while (i < len) {
    const c = buf[i]
    if (c === 0x22) {
      _lastStringHadEscape = hasEscape
      return i
    }
    if (c === 0x5c) {
      hasEscape = true
      i++
      if (i >= len) {
        return -1
      }
      const esc = buf[i]
      if (
        esc === 0x22 || // "
        esc === 0x5c || // \
        esc === 0x2f || // /
        esc === 0x62 || // b
        esc === 0x66 || // f
        esc === 0x6e || // n
        esc === 0x72 || // r
        esc === 0x74 // t
      ) {
        i++
        continue
      }
      if (esc === 0x75) {
        if (
          i + 4 >= len ||
          !isHexByte(buf[i + 1]) ||
          !isHexByte(buf[i + 2]) ||
          !isHexByte(buf[i + 3]) ||
          !isHexByte(buf[i + 4])
        ) {
          return -1
        }
        i += 5
        continue
      }
      return -1
    }
    if (c < 0x20) {
      return -1
    }
    i++
  }
  return -1
}

function decodeScannedString(buf, quoteStart, quoteEnd, hadEscape) {
  if (!hadEscape) {
    return buf.toString('utf8', quoteStart + 1, quoteEnd)
  }
  return JSON.parse(buf.toString('utf8', quoteStart, quoteEnd + 1))
}

/**
 * SIMD-accelerated string skipper using native C++ `Buffer#indexOf(0x22)` (`memchr`).
 * For short strings (<= 48 bytes), validates full RFC 8259 escapes & control bytes;
 * for long content blocks / tool schemas / base64 payloads, jumps directly across quotes
 * at ~20-30 GB/s while accurately handling `\"` and `\\"` backslash parity.
 */
function skipStringFast(buf, quotePos, len) {
  const firstQuote = buf.indexOf(0x22, quotePos + 1)
  if (firstQuote === -1) {
    return -1
  }
  if (firstQuote - quotePos <= 48) {
    return scanJsonStringEnd(buf, quotePos, len)
  }
  if (buf[firstQuote - 1] !== 0x5c) {
    return firstQuote
  }

  let q = firstQuote
  for (;;) {
    let bs = 1
    let k = q - 2
    while (k > quotePos && buf[k] === 0x5c) {
      bs++
      k--
    }
    if ((bs & 1) === 0) {
      return q
    }
    const nextSearch = q + 1
    if (nextSearch >= len) {
      return -1
    }
    q = buf.indexOf(0x22, nextSearch)
    if (q === -1) {
      return -1
    }
    if (buf[q - 1] !== 0x5c) {
      return q
    }
  }
}

/**
 * Scans an RFC 8259 JSON number starting at `start`.
 * Returns the byte index immediately after the number, or -1 if invalid.
 */
function scanJsonNumberEnd(buf, start, len) {
  let i = start
  if (buf[i] === 0x2d) {
    i++
    if (i >= len) {
      return -1
    }
  }
  const firstDigit = buf[i]
  if (firstDigit === 0x30) {
    i++
    if (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) {
      return -1
    }
  } else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
    i++
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) {
      i++
    }
  } else {
    return -1
  }

  if (i < len && buf[i] === 0x2e) {
    i++
    if (i >= len || buf[i] < 0x30 || buf[i] > 0x39) {
      return -1
    }
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) {
      i++
    }
  }

  if (i < len && (buf[i] === 0x65 || buf[i] === 0x45)) {
    i++
    if (i < len && (buf[i] === 0x2b || buf[i] === 0x2d)) {
      i++
    }
    if (i >= len || buf[i] < 0x30 || buf[i] > 0x39) {
      return -1
    }
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) {
      i++
    }
  }

  return i
}

/**
 * Zero-allocation, zero-recursion iterative RFC 8259 JSON value skipper & validator.
 * Returns the byte index immediately after the complete JSON value, or -1 if malformed/too deep.
 */
function skipJsonValue(buf, start, len) {
  let i = skipWhitespace(buf, start, len)
  if (i >= len) {
    return -1
  }

  let sp = 0

  for (;;) {
    const c = buf[i]
    if (c === 0x22) {
      const endQuote = skipStringFast(buf, i, len)
      if (endQuote === -1) {
        return -1
      }
      i = endQuote + 1
    } else if (c === 0x7b) {
      i = skipWhitespace(buf, i + 1, len)
      if (i >= len) {
        return -1
      }
      if (buf[i] === 0x7d) {
        i++
      } else {
        if (sp >= MAX_JSON_DEPTH || buf[i] !== 0x22) {
          return -1
        }
        const keyEnd = skipStringFast(buf, i, len)
        if (keyEnd === -1) {
          return -1
        }
        if (
          !_foundCacheControlKey &&
          keyEnd - i === 14 &&
          buf[i + 1] === 0x63 &&
          bytesEqualAscii(buf, i + 1, 'cache_control')
        ) {
          _foundCacheControlKey = true
        }
        i = skipWhitespace(buf, keyEnd + 1, len)
        if (i >= len || buf[i] !== 0x3a) {
          return -1
        }
        i = skipWhitespace(buf, i + 1, len)
        if (i >= len) {
          return -1
        }
        SHARED_STATE_STACK[sp++] = STATE_OBJECT_AFTER_VALUE
        continue
      }
    } else if (c === 0x5b) {
      i = skipWhitespace(buf, i + 1, len)
      if (i >= len) {
        return -1
      }
      if (buf[i] === 0x5d) {
        i++
      } else {
        if (sp >= MAX_JSON_DEPTH) {
          return -1
        }
        SHARED_STATE_STACK[sp++] = STATE_ARRAY_AFTER_VALUE
        continue
      }
    } else if (c === 0x74) {
      if (i + 3 >= len || buf[i + 1] !== 0x72 || buf[i + 2] !== 0x75 || buf[i + 3] !== 0x65) {
        return -1
      }
      i += 4
    } else if (c === 0x66) {
      if (
        i + 4 >= len ||
        buf[i + 1] !== 0x61 ||
        buf[i + 2] !== 0x6c ||
        buf[i + 3] !== 0x73 ||
        buf[i + 4] !== 0x65
      ) {
        return -1
      }
      i += 5
    } else if (c === 0x6e) {
      if (i + 3 >= len || buf[i + 1] !== 0x75 || buf[i + 2] !== 0x6c || buf[i + 3] !== 0x6c) {
        return -1
      }
      i += 4
    } else if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      const numEnd = scanJsonNumberEnd(buf, i, len)
      if (numEnd === -1) {
        return -1
      }
      i = numEnd
    } else {
      return -1
    }

    let needNextValue = false
    while (sp > 0) {
      i = skipWhitespace(buf, i, len)
      if (i >= len) {
        return -1
      }
      const topState = SHARED_STATE_STACK[sp - 1]
      const nextByte = buf[i]
      if (topState === STATE_OBJECT_AFTER_VALUE) {
        if (nextByte === 0x7d) {
          sp--
          i++
          continue
        }
        if (nextByte !== 0x2c) {
          return -1
        }
        i = skipWhitespace(buf, i + 1, len)
        if (i >= len || buf[i] !== 0x22) {
          return -1
        }
        const keyEnd = skipStringFast(buf, i, len)
        if (keyEnd === -1) {
          return -1
        }
        if (
          !_foundCacheControlKey &&
          keyEnd - i === 14 &&
          buf[i + 1] === 0x63 &&
          bytesEqualAscii(buf, i + 1, 'cache_control')
        ) {
          _foundCacheControlKey = true
        }
        i = skipWhitespace(buf, keyEnd + 1, len)
        if (i >= len || buf[i] !== 0x3a) {
          return -1
        }
        i = skipWhitespace(buf, i + 1, len)
        if (i >= len) {
          return -1
        }
        needNextValue = true
        break
      } else {
        if (nextByte === 0x5d) {
          sp--
          i++
          continue
        }
        if (nextByte !== 0x2c) {
          return -1
        }
        i = skipWhitespace(buf, i + 1, len)
        if (i >= len) {
          return -1
        }
        needNextValue = true
        break
      }
    }

    if (!needNextValue) {
      return i
    }
  }
}

function bytesEqualAscii(buf, start, ascii) {
  for (let j = 0; j < ascii.length; j++) {
    if (buf[start + j] !== ascii.charCodeAt(j)) {
      return false
    }
  }
  return true
}

/**
 * Matches top-level keys of interest with zero string allocation when unescaped.
 */
function classifyTopLevelKey(buf, quoteStart, quoteEnd, hadEscape) {
  if (hadEscape) {
    return decodeScannedString(buf, quoteStart, quoteEnd, true)
  }
  const s = quoteStart + 1
  const keyLen = quoteEnd - s
  const b0 = buf[s]

  switch (keyLen) {
    case 5:
      if (b0 === 0x6d && bytesEqualAscii(buf, s, 'model')) {
        return 'model'
      }
      if (b0 === 0x73 && bytesEqualAscii(buf, s, 'store')) {
        return 'store'
      }
      if (b0 === 0x69 && bytesEqualAscii(buf, s, 'input')) {
        return 'input'
      }
      if (b0 === 0x73 && bytesEqualAscii(buf, s, 'speed')) {
        return 'speed'
      }
      return null
    case 6:
      if (b0 === 0x73 && bytesEqualAscii(buf, s, 'stream')) {
        return 'stream'
      }
      if (b0 === 0x73 && bytesEqualAscii(buf, s, 'system')) {
        return 'system'
      }
      return null
    case 8:
      if (b0 === 0x6d && bytesEqualAscii(buf, s, 'messages')) {
        return 'messages'
      }
      if (b0 === 0x6d && bytesEqualAscii(buf, s, 'metadata')) {
        return 'metadata'
      }
      if (b0 === 0x74 && bytesEqualAscii(buf, s, 'thinking')) {
        return 'thinking'
      }
      return null
    case 9:
      if (b0 === 0x72 && bytesEqualAscii(buf, s, 'reasoning')) {
        return 'reasoning'
      }
      return null
    case 10:
      if (b0 === 0x73 && bytesEqualAscii(buf, s, 'session_id')) {
        return 'session_id'
      }
      return null
    case 12:
      if (b0 === 0x73 && bytesEqualAscii(buf, s, 'service_tier')) {
        return 'service_tier'
      }
      return null
    case 13:
      if (b0 === 0x6f && bytesEqualAscii(buf, s, 'output_config')) {
        return 'output_config'
      }
      return null
    case 15:
      if (b0 === 0x63 && bytesEqualAscii(buf, s, 'conversation_id')) {
        return 'conversation_id'
      }
      return null
    case 16:
      if (b0 === 0x70 && bytesEqualAscii(buf, s, 'prompt_cache_key')) {
        return 'prompt_cache_key'
      }
      if (b0 === 0x72 && bytesEqualAscii(buf, s, 'reasoning_effort')) {
        return 'reasoning_effort'
      }
      return null
    default:
      return null
  }
}

function parseOptionalStringValue(buf, i, len) {
  if (buf[i] === 0x22) {
    const endQuote = scanJsonStringEnd(buf, i, len)
    if (endQuote === -1) {
      return -1
    }
    _parsedScalarValue = decodeScannedString(buf, i, endQuote, _lastStringHadEscape)
    _parsedScalarMatched = true
    return endQuote + 1
  }
  _parsedScalarValue = null
  _parsedScalarMatched = false
  return skipJsonValue(buf, i, len)
}

function parseOptionalBooleanValue(buf, i, len) {
  const c = buf[i]
  if (c === 0x74) {
    if (i + 3 >= len || buf[i + 1] !== 0x72 || buf[i + 2] !== 0x75 || buf[i + 3] !== 0x65) {
      return -1
    }
    _parsedScalarValue = true
    _parsedScalarMatched = true
    return i + 4
  }
  if (c === 0x66) {
    if (
      i + 4 >= len ||
      buf[i + 1] !== 0x61 ||
      buf[i + 2] !== 0x6c ||
      buf[i + 3] !== 0x73 ||
      buf[i + 4] !== 0x65
    ) {
      return -1
    }
    _parsedScalarValue = false
    _parsedScalarMatched = true
    return i + 5
  }
  _parsedScalarValue = null
  _parsedScalarMatched = false
  return skipJsonValue(buf, i, len)
}

/**
 * Fast Buffer byte-level top-level JSON envelope scanner.
 * Validates full RFC 8259 outer `{ ... }` and nested value syntax without building JS AST objects.
 * Returns `null` if invalid/truncated JSON or non-object so caller falls back to `JSON.parse`.
 */
function scanJsonEnvelope(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return null
  }

  _foundCacheControlKey = false

  const len = buf.length
  let i = skipWhitespace(buf, 0, len)
  if (i >= len || buf[i] !== 0x7b) {
    return null
  }

  const openBraceIndex = i
  i = skipWhitespace(buf, i + 1, len)
  if (i >= len) {
    return null
  }

  let model = null
  let hasModelKey = false
  let stream = null
  let streamTruthy = false
  let serviceTier = null
  let sessionId = null
  let conversationId = null
  let promptCacheKey = null
  let store = null
  let hasStoreKey = false
  let speed = null
  let userId = null
  let userIdValueStart = -1
  let userIdValueEnd = -1
  let metadataCount = 0
  let userIdCount = 0

  let hasMessagesKey = false
  let messagesKeyIsArray = false
  let messagesKeyNonEmpty = false
  let hasInputKey = false
  let inputKeyIsArray = false
  let inputKeyNonEmpty = false

  let hasSystem = false
  let systemValueStart = -1
  let systemValueEnd = -1
  let firstMessageStart = -1
  let firstMessageEnd = -1

  let reasoningValueStart = -1
  let reasoningValueEnd = -1
  let reasoningEffort = null
  let outputConfigValueStart = -1
  let outputConfigValueEnd = -1
  let thinkingValueStart = -1
  let thinkingValueEnd = -1

  if (buf[i] === 0x7d) {
    i = skipWhitespace(buf, i + 1, len)
    if (i !== len) {
      return null
    }
    return {
      model: null,
      hasModelKey: false,
      stream: null,
      streamTruthy: false,
      serviceTier: null,
      sessionId: null,
      conversationId: null,
      promptCacheKey: null,
      store: null,
      hasStoreKey: false,
      speed: null,
      userId: null,
      userIdValueStart: -1,
      userIdValueEnd: -1,
      canSpliceUserId: false,
      hasMessages: false,
      hasMessagesKey: false,
      messagesIsArray: false,
      messagesNonEmpty: false,
      hasBillingHeader: false,
      hasCacheControl: false,
      hasSystem: false,
      systemValueStart: -1,
      systemValueEnd: -1,
      firstMessageStart: -1,
      firstMessageEnd: -1,
      reasoningValueStart: -1,
      reasoningValueEnd: -1,
      reasoningEffort: null,
      outputConfigValueStart: -1,
      outputConfigValueEnd: -1,
      thinkingValueStart: -1,
      thinkingValueEnd: -1,
      openBraceIndex,
      isEmptyObject: true,
      _isFastJsonEnvelope: true
    }
  }

  for (;;) {
    if (buf[i] !== 0x22) {
      return null
    }
    const keyEndQuote = scanJsonStringEnd(buf, i, len)
    if (keyEndQuote === -1) {
      return null
    }
    const keyName = classifyTopLevelKey(buf, i, keyEndQuote, _lastStringHadEscape)

    i = skipWhitespace(buf, keyEndQuote + 1, len)
    if (i >= len || buf[i] !== 0x3a) {
      return null
    }
    i = skipWhitespace(buf, i + 1, len)
    if (i >= len) {
      return null
    }

    if (keyName === null) {
      i = skipJsonValue(buf, i, len)
      if (i === -1) {
        return null
      }
    } else if (keyName === 'model') {
      hasModelKey = true
      i = parseOptionalStringValue(buf, i, len)
      if (i === -1) {
        return null
      }
      model = _parsedScalarValue
    } else if (keyName === 'stream') {
      const valueFirstByte = buf[i]
      const valueStart = i
      i = parseOptionalBooleanValue(buf, i, len)
      if (i === -1) {
        return null
      }
      stream = _parsedScalarValue
      if (_parsedScalarMatched) {
        streamTruthy = stream === true
      } else if (valueFirstByte === 0x6e) {
        streamTruthy = false
      } else if (valueFirstByte === 0x22) {
        streamTruthy = i - valueStart > 2
      } else if (valueFirstByte === 0x2d || (valueFirstByte >= 0x30 && valueFirstByte <= 0x39)) {
        const numVal = Number(buf.toString('utf8', valueStart, i))
        streamTruthy = Boolean(numVal)
      } else {
        streamTruthy = true
      }
    } else if (keyName === 'service_tier') {
      i = parseOptionalStringValue(buf, i, len)
      if (i === -1) {
        return null
      }
      serviceTier = _parsedScalarValue
    } else if (keyName === 'session_id') {
      i = parseOptionalStringValue(buf, i, len)
      if (i === -1) {
        return null
      }
      sessionId = _parsedScalarValue
    } else if (keyName === 'conversation_id') {
      i = parseOptionalStringValue(buf, i, len)
      if (i === -1) {
        return null
      }
      conversationId = _parsedScalarValue
    } else if (keyName === 'prompt_cache_key') {
      i = parseOptionalStringValue(buf, i, len)
      if (i === -1) {
        return null
      }
      promptCacheKey = _parsedScalarValue
    } else if (keyName === 'store') {
      hasStoreKey = true
      i = parseOptionalBooleanValue(buf, i, len)
      if (i === -1) {
        return null
      }
      store = _parsedScalarValue
    } else if (keyName === 'speed') {
      i = parseOptionalStringValue(buf, i, len)
      if (i === -1) {
        return null
      }
      speed = _parsedScalarValue
    } else if (keyName === 'reasoning_effort') {
      i = parseOptionalStringValue(buf, i, len)
      if (i === -1) {
        return null
      }
      reasoningEffort = _parsedScalarValue
    } else if (keyName === 'metadata') {
      metadataCount++
      userId = null
      userIdValueStart = -1
      userIdValueEnd = -1
      userIdCount = 0

      if (buf[i] !== 0x7b) {
        i = skipJsonValue(buf, i, len)
        if (i === -1) {
          return null
        }
      } else {
        i = skipWhitespace(buf, i + 1, len)
        if (i >= len) {
          return null
        }
        if (buf[i] === 0x7d) {
          i++
        } else {
          for (;;) {
            if (buf[i] !== 0x22) {
              return null
            }
            const subKeyEnd = scanJsonStringEnd(buf, i, len)
            if (subKeyEnd === -1) {
              return null
            }
            const subHadEscape = _lastStringHadEscape
            const isUserIdKey = subHadEscape
              ? decodeScannedString(buf, i, subKeyEnd, true) === 'user_id'
              : subKeyEnd - (i + 1) === 7 && bytesEqualAscii(buf, i + 1, 'user_id')

            i = skipWhitespace(buf, subKeyEnd + 1, len)
            if (i >= len || buf[i] !== 0x3a) {
              return null
            }
            i = skipWhitespace(buf, i + 1, len)
            if (i >= len) {
              return null
            }

            if (isUserIdKey) {
              userIdCount++
              if (buf[i] === 0x22) {
                const uidEndQuote = scanJsonStringEnd(buf, i, len)
                if (uidEndQuote === -1) {
                  return null
                }
                userId = decodeScannedString(buf, i, uidEndQuote, _lastStringHadEscape)
                userIdValueStart = i + 1
                userIdValueEnd = uidEndQuote
                i = uidEndQuote + 1
              } else {
                userId = null
                userIdValueStart = -1
                userIdValueEnd = -1
                i = skipJsonValue(buf, i, len)
                if (i === -1) {
                  return null
                }
              }
            } else {
              i = skipJsonValue(buf, i, len)
              if (i === -1) {
                return null
              }
            }

            i = skipWhitespace(buf, i, len)
            if (i >= len) {
              return null
            }
            if (buf[i] === 0x7d) {
              i++
              break
            }
            if (buf[i] !== 0x2c) {
              return null
            }
            i = skipWhitespace(buf, i + 1, len)
            if (i >= len) {
              return null
            }
          }
        }
      }
    } else if (keyName === 'messages') {
      hasMessagesKey = true
      firstMessageStart = -1
      firstMessageEnd = -1

      if (buf[i] === 0x5b) {
        messagesKeyIsArray = true
        const elemStart = skipWhitespace(buf, i + 1, len)
        if (elemStart >= len) {
          return null
        }
        if (buf[elemStart] === 0x5d) {
          messagesKeyNonEmpty = false
          i = elemStart + 1
        } else {
          messagesKeyNonEmpty = true
          let curEnd = skipJsonValue(buf, elemStart, len)
          if (curEnd === -1) {
            return null
          }
          firstMessageStart = elemStart
          firstMessageEnd = curEnd

          for (;;) {
            i = skipWhitespace(buf, curEnd, len)
            if (i >= len) {
              return null
            }
            if (buf[i] === 0x5d) {
              i++
              break
            }
            if (buf[i] !== 0x2c) {
              return null
            }
            const nextElem = skipWhitespace(buf, i + 1, len)
            if (nextElem >= len) {
              return null
            }
            curEnd = skipJsonValue(buf, nextElem, len)
            if (curEnd === -1) {
              return null
            }
          }
        }
      } else {
        messagesKeyIsArray = false
        messagesKeyNonEmpty = false
        i = skipJsonValue(buf, i, len)
        if (i === -1) {
          return null
        }
      }
    } else if (keyName === 'input') {
      hasInputKey = true
      if (buf[i] === 0x5b) {
        inputKeyIsArray = true
        const afterBracket = skipWhitespace(buf, i + 1, len)
        if (afterBracket >= len) {
          return null
        }
        inputKeyNonEmpty = buf[afterBracket] !== 0x5d
      } else {
        inputKeyIsArray = false
        inputKeyNonEmpty = false
      }
      i = skipJsonValue(buf, i, len)
      if (i === -1) {
        return null
      }
    } else if (keyName === 'system') {
      hasSystem = buf[i] !== 0x6e
      const valStart = i
      i = skipJsonValue(buf, i, len)
      if (i === -1) {
        return null
      }
      if (hasSystem) {
        systemValueStart = valStart
        systemValueEnd = i
      } else {
        systemValueStart = -1
        systemValueEnd = -1
      }
    } else if (keyName === 'reasoning') {
      const valStart = i
      i = skipJsonValue(buf, i, len)
      if (i === -1) {
        return null
      }
      reasoningValueStart = valStart
      reasoningValueEnd = i
    } else if (keyName === 'output_config') {
      const valStart = i
      i = skipJsonValue(buf, i, len)
      if (i === -1) {
        return null
      }
      outputConfigValueStart = valStart
      outputConfigValueEnd = i
    } else if (keyName === 'thinking') {
      const valStart = i
      i = skipJsonValue(buf, i, len)
      if (i === -1) {
        return null
      }
      thinkingValueStart = valStart
      thinkingValueEnd = i
    } else {
      i = skipJsonValue(buf, i, len)
      if (i === -1) {
        return null
      }
    }

    i = skipWhitespace(buf, i, len)
    if (i >= len) {
      return null
    }
    if (buf[i] === 0x7d) {
      i++
      break
    }
    if (buf[i] !== 0x2c) {
      return null
    }
    i = skipWhitespace(buf, i + 1, len)
    if (i >= len) {
      return null
    }
  }

  i = skipWhitespace(buf, i, len)
  if (i !== len) {
    return null
  }

  const hasMessages = hasMessagesKey || hasInputKey
  const messagesIsArray = hasMessagesKey ? messagesKeyIsArray : inputKeyIsArray
  const messagesNonEmpty = hasMessagesKey ? messagesKeyNonEmpty : inputKeyNonEmpty

  const hasBillingHeader =
    hasSystem && systemValueStart >= 0 && systemValueEnd > systemValueStart
      ? buf.subarray(systemValueStart, systemValueEnd).includes(BILLING_HEADER_BYTES)
      : false
  const hasCacheControl = _foundCacheControlKey

  return {
    model,
    hasModelKey,
    stream,
    streamTruthy,
    serviceTier,
    sessionId,
    conversationId,
    promptCacheKey,
    store,
    hasStoreKey,
    speed,
    userId,
    userIdValueStart,
    userIdValueEnd,
    canSpliceUserId:
      metadataCount === 1 &&
      userIdCount === 1 &&
      userIdValueStart >= 1 &&
      userIdValueEnd >= userIdValueStart,
    hasMessages,
    hasMessagesKey,
    messagesIsArray,
    messagesNonEmpty,
    hasBillingHeader,
    hasCacheControl,
    hasSystem,
    systemValueStart,
    systemValueEnd,
    firstMessageStart,
    firstMessageEnd,
    reasoningValueStart,
    reasoningValueEnd,
    reasoningEffort,
    outputConfigValueStart,
    outputConfigValueEnd,
    thinkingValueStart,
    thinkingValueEnd,
    openBraceIndex,
    isEmptyObject: false,
    _isFastJsonEnvelope: true
  }
}

/**
 * Attaches a lazy `req.body` getter backed by `rawBuf` alongside `req.rawBody` and `req._envelope`.
 * Hot paths reading `req._envelope` never invoke `JSON.parse`; any code or test accessing `req.body`
 * triggers `JSON.parse` once and caches the parsed object transparently.
 */
function attachLazyJsonBody(req, rawBuf, envelope) {
  let bufRef = rawBuf
  let parsed = false
  let val

  req.rawBody = rawBuf
  req._envelope = envelope
  req._bodyParsed = false

  Object.defineProperty(req, 'body', {
    configurable: true,
    enumerable: true,
    get() {
      if (!parsed) {
        val = JSON.parse(bufRef.toString('utf8'))
        parsed = true
        bufRef = null
        req._bodyParsed = true
      }
      return val
    },
    set(v) {
      val = v
      parsed = true
      bufRef = null
      req._bodyParsed = true
    }
  })

  return req
}

/**
 * Splices a new string value into `rawBuf` at `[valueStart, valueEnd]` (byte offsets inside quotes)
 * without `JSON.parse` or `JSON.stringify` of the outer document.
 */
function spliceJsonStringValue(rawBuf, valueStart, valueEnd, newStringValue) {
  if (
    !Buffer.isBuffer(rawBuf) ||
    valueStart < 1 ||
    valueEnd < valueStart ||
    valueEnd >= rawBuf.length ||
    rawBuf[valueStart - 1] !== 0x22 ||
    rawBuf[valueEnd] !== 0x22
  ) {
    return null
  }

  const encodedQuoteWrapped = Buffer.from(JSON.stringify(String(newStringValue)), 'utf8')
  const prefixEnd = valueStart - 1
  const suffixStart = valueEnd + 1
  const suffixLen = rawBuf.length - suffixStart

  const out = Buffer.allocUnsafe(prefixEnd + encodedQuoteWrapped.length + suffixLen)
  rawBuf.copy(out, 0, 0, prefixEnd)
  encodedQuoteWrapped.copy(out, prefixEnd)
  rawBuf.copy(out, prefixEnd + encodedQuoteWrapped.length, suffixStart)
  return out
}

/**
 * Produces the outbound Buffer for `chatgpt.com/backend-api/codex/responses` (or `/compact`)
 * with zero `JSON.parse` and zero `JSON.stringify` on the hot path:
 * - Non-compact:
 *   - `envelope?.store === false` -> zero-copy `rawBuf`
 *   - `envelope && !envelope.hasStoreKey` -> splices `"store":false,` right after opening `{`
 *   - Otherwise -> falls back to `{ ...body, store: false }`
 * - Compact:
 *   - `envelope && !envelope.hasStoreKey` -> zero-copy `rawBuf`
 *   - Otherwise -> omits `store` from fallback body
 */
function ensureCodexStoreFalseBuffer(rawBuf, envelope, isCompact = false, getFallbackBody = null) {
  if (Buffer.isBuffer(rawBuf) && envelope) {
    if (isCompact) {
      if (!envelope.hasStoreKey) {
        return rawBuf
      }
    } else {
      if (envelope.store === false) {
        return rawBuf
      }
      if (!envelope.hasStoreKey) {
        const braceIdx =
          typeof envelope.openBraceIndex === 'number' &&
          envelope.openBraceIndex >= 0 &&
          rawBuf[envelope.openBraceIndex] === 0x7b
            ? envelope.openBraceIndex
            : rawBuf.indexOf(0x7b)

        if (braceIdx >= 0) {
          const afterBrace = skipWhitespace(rawBuf, braceIdx + 1, rawBuf.length)
          if (afterBrace < rawBuf.length && rawBuf[afterBrace] === 0x7d) {
            return STORE_FALSE_EMPTY_OBJECT
          }
          const insertPos = braceIdx + 1
          const out = Buffer.allocUnsafe(rawBuf.length + STORE_FALSE_PREFIX.length)
          rawBuf.copy(out, 0, 0, insertPos)
          STORE_FALSE_PREFIX.copy(out, insertPos)
          rawBuf.copy(out, insertPos + STORE_FALSE_PREFIX.length, insertPos)
          return out
        }
      }
    }
  }

  let sourceBody = null
  if (typeof getFallbackBody === 'function') {
    sourceBody = getFallbackBody()
  } else if (getFallbackBody && typeof getFallbackBody === 'object') {
    sourceBody = getFallbackBody
  } else if (Buffer.isBuffer(rawBuf)) {
    sourceBody = JSON.parse(rawBuf.toString('utf8'))
  }

  const safeSource =
    sourceBody && typeof sourceBody === 'object' && !Array.isArray(sourceBody) ? sourceBody : {}

  if (isCompact) {
    if (Object.prototype.hasOwnProperty.call(safeSource, 'store')) {
      const { store: _omitted, ...rest } = safeSource
      return Buffer.from(JSON.stringify(rest), 'utf8')
    }
    return Buffer.from(JSON.stringify(safeSource), 'utf8')
  }

  return Buffer.from(JSON.stringify({ ...safeSource, store: false }), 'utf8')
}

/**
 * Extracts a tiny reasoning/model stub from `envelope` + `rawBuf` slices (~30 bytes)
 * without parsing multi-MB `messages` or `tools` arrays.
 */
function extractReasoningStubFromEnvelope(envelope, rawBuf) {
  if (!envelope) {
    return undefined
  }

  let stub = null
  if (typeof envelope.model === 'string' && envelope.model) {
    stub = { model: envelope.model }
  }
  if (typeof envelope.stream === 'boolean') {
    stub = stub || {}
    stub.stream = envelope.stream
  }
  if (envelope.reasoningEffort !== null && envelope.reasoningEffort !== undefined) {
    stub = stub || {}
    stub.reasoning_effort = envelope.reasoningEffort
  }

  if (Buffer.isBuffer(rawBuf)) {
    if (
      envelope.reasoningValueStart >= 0 &&
      envelope.reasoningValueEnd > envelope.reasoningValueStart
    ) {
      try {
        const parsedReasoning = JSON.parse(
          rawBuf.toString('utf8', envelope.reasoningValueStart, envelope.reasoningValueEnd)
        )
        if (
          parsedReasoning &&
          typeof parsedReasoning === 'object' &&
          !Array.isArray(parsedReasoning) &&
          parsedReasoning.effort !== undefined
        ) {
          stub = stub || {}
          stub.reasoning = { effort: parsedReasoning.effort }
        }
      } catch {
        // ignore
      }
    }

    if (
      envelope.outputConfigValueStart >= 0 &&
      envelope.outputConfigValueEnd > envelope.outputConfigValueStart
    ) {
      try {
        const parsedOutputCfg = JSON.parse(
          rawBuf.toString('utf8', envelope.outputConfigValueStart, envelope.outputConfigValueEnd)
        )
        if (
          parsedOutputCfg &&
          typeof parsedOutputCfg === 'object' &&
          !Array.isArray(parsedOutputCfg) &&
          parsedOutputCfg.effort !== undefined
        ) {
          stub = stub || {}
          stub.output_config = { effort: parsedOutputCfg.effort }
        }
      } catch {
        // ignore
      }
    }

    if (
      envelope.thinkingValueStart >= 0 &&
      envelope.thinkingValueEnd > envelope.thinkingValueStart
    ) {
      try {
        const parsedThinking = JSON.parse(
          rawBuf.toString('utf8', envelope.thinkingValueStart, envelope.thinkingValueEnd)
        )
        if (parsedThinking !== undefined) {
          stub = stub || {}
          if (
            parsedThinking &&
            typeof parsedThinking === 'object' &&
            !Array.isArray(parsedThinking)
          ) {
            stub.thinking = {
              type: parsedThinking.type,
              enabled: parsedThinking.enabled,
              budget_tokens: parsedThinking.budget_tokens
            }
          } else {
            stub.thinking = parsedThinking
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return stub || undefined
}

function normalizeRelayPath(reqPath) {
  if (!reqPath || typeof reqPath !== 'string') {
    return ''
  }
  const qIdx = reqPath.indexOf('?')
  let clean = qIdx >= 0 ? reqPath.slice(0, qIdx) : reqPath
  if (clean.length > 1 && clean.endsWith('/')) {
    clean = clean.slice(0, -1)
  }
  return clean
}

function isRelayJsonPath(reqPath) {
  return RELAY_JSON_PATHS.has(normalizeRelayPath(reqPath))
}

/**
 * Express raw-body + envelope-scanner middleware for Claude Messages & OpenAI Responses POST routes.
 */
function createRelayRawBodyMiddleware(options = {}) {
  const limitBytes = parseByteLimit(
    options.limitBytes !== undefined ? options.limitBytes : options.limit,
    DEFAULT_BODY_LIMIT_BYTES
  )

  return function relayRawBodyMiddleware(req, _res, next) {
    if (req.method !== 'POST' || req._body) {
      return next()
    }

    const candidatePath = req.path || req.originalUrl || req.url || ''
    if (!isRelayJsonPath(candidatePath)) {
      return next()
    }

    const contentType = req.headers && req.headers['content-type']
    if (
      typeof contentType !== 'string' ||
      !contentType.toLowerCase().includes('application/json')
    ) {
      return next()
    }

    const contentEncoding = req.headers && req.headers['content-encoding']
    if (
      typeof contentEncoding === 'string' &&
      contentEncoding.trim() !== '' &&
      contentEncoding.trim().toLowerCase() !== 'identity'
    ) {
      // Defer compressed request bodies (gzip/deflate/br) to standard express.json()
      return next()
    }

    const contentLengthHeader = req.headers && req.headers['content-length']
    if (contentLengthHeader !== undefined) {
      const declaredLength = parseInt(contentLengthHeader, 10)
      if (Number.isFinite(declaredLength) && declaredLength > limitBytes) {
        const err = new Error('request entity too large')
        err.status = 413
        err.statusCode = 413
        err.type = 'entity.too.large'
        err.limit = limitBytes
        err.length = declaredLength
        if (typeof req.resume === 'function') {
          req.resume()
        }
        return next(err)
      }
    }

    if (req.readableEnded && req.body !== undefined) {
      return next()
    }

    const chunks = []
    let totalBytes = 0
    let finished = false

    const cleanup = () => {
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      req.removeListener('aborted', onAborted)
    }

    const onAborted = () => {
      if (finished) {
        return
      }
      finished = true
      cleanup()
      const err = new Error('request aborted')
      err.status = 400
      err.statusCode = 400
      err.type = 'request.aborted'
      next(err)
    }

    const onError = (err) => {
      if (finished) {
        return
      }
      finished = true
      cleanup()
      next(err)
    }

    const onData = (chunk) => {
      if (finished) {
        return
      }
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += bufChunk.length
      if (totalBytes > limitBytes) {
        finished = true
        cleanup()
        if (typeof req.resume === 'function') {
          req.resume()
        }
        const err = new Error('request entity too large')
        err.status = 413
        err.statusCode = 413
        err.type = 'entity.too.large'
        err.limit = limitBytes
        err.received = totalBytes
        next(err)
        return
      }
      chunks.push(bufChunk)
    }

    const onEnd = () => {
      if (finished) {
        return
      }
      finished = true
      cleanup()

      if (totalBytes === 0) {
        const err = new SyntaxError('Invalid JSON: empty body')
        err.status = 400
        err.statusCode = 400
        err.type = 'entity.parse.failed'
        return next(err)
      }

      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes)

      if (isWhitespaceOnlyBuffer(buf, 'utf8')) {
        const err = new SyntaxError('Invalid JSON: empty body')
        err.status = 400
        err.statusCode = 400
        err.type = 'entity.parse.failed'
        return next(err)
      }

      const envelope = scanJsonEnvelope(buf)
      if (envelope !== null) {
        attachLazyJsonBody(req, buf, envelope)
        req._body = true
        return next()
      }

      try {
        req.body = JSON.parse(buf.toString('utf8'))
        req.rawBody = buf
        req._body = true
        return next()
      } catch (parseErr) {
        parseErr.status = 400
        parseErr.statusCode = 400
        parseErr.type = 'entity.parse.failed'
        return next(parseErr)
      }
    }

    req.on('aborted', onAborted)
    req.on('error', onError)
    req.on('data', onData)
    req.on('end', onEnd)
    return undefined
  }
}

module.exports = {
  BILLING_HEADER_BYTES,
  RELAY_JSON_PATHS,
  parseByteLimit,
  isRelayJsonPath,
  scanJsonEnvelope,
  attachLazyJsonBody,
  spliceJsonStringValue,
  ensureCodexStoreFalseBuffer,
  extractReasoningStubFromEnvelope,
  createRelayRawBodyMiddleware
}
