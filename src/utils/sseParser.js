/**
 * Server-Sent Events (SSE) 解析工具
 *
 * 性能要点：
 * - 二进制 chunk 统一经 StringDecoder 解码，多字节 UTF-8 字符跨 chunk 边界时不会被截断成乱码
 * - 增量解析使用游标扫描，不对整个 buffer 反复 slice/split，避免 O(N^2) 的拷贝与重复扫描
 * - 支持 lineFilter 与超大单事件（如数 MB 的 Base64 生图/音频 SSE 帧）O(1) 头尾窗口提取，零大对象反序列化
 *
 * @module sseParser
 */

const { StringDecoder } = require('string_decoder')

const DATA_PREFIX = 'data: '
const EVENT_PREFIX = 'event: '
const DONE_MARKER = '[DONE]'

function decodeChunk(decoder, chunk) {
  if (typeof chunk === 'string') {
    return chunk
  }
  if (chunk === null || chunk === undefined) {
    return ''
  }
  if (typeof chunk === 'object' && ArrayBuffer.isView(chunk)) {
    return decoder.write(chunk)
  }
  return String(chunk)
}

function parseSSELine(line, lineFilter = null) {
  if (!line.startsWith(DATA_PREFIX)) {
    return { type: 'other', line, data: null }
  }

  const jsonStr = line.substring(6).trim()

  if (!jsonStr || jsonStr === DONE_MARKER) {
    return { type: 'control', line, data: null, jsonStr }
  }

  if (typeof lineFilter === 'function' && !lineFilter(jsonStr)) {
    return { type: 'skipped', line, data: null }
  }

  try {
    const data = JSON.parse(jsonStr)
    return { type: 'data', line, data, jsonStr }
  } catch (e) {
    return { type: 'invalid', line, data: null, jsonStr, error: e }
  }
}

/**
 * 从超大 JSON 片段（如携带数 MB Base64 图片的 response.completed 事件）中按大括号配对提取子对象
 */
function extractJsonObjectAfterKey(source, keyToken) {
  if (!source) {
    return null
  }
  const keyIdx = source.lastIndexOf(keyToken)
  if (keyIdx === -1) {
    return null
  }
  let braceStart = -1
  for (let i = keyIdx + keyToken.length; i < source.length; i++) {
    const c = source.charCodeAt(i)
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      continue
    }
    if (c === 123) {
      braceStart = i
    }
    break
  }
  if (braceStart === -1) {
    return null
  }

  let depth = 0
  let inString = false
  let escaped = false
  for (let i = braceStart; i < source.length; i++) {
    const ch = source.charCodeAt(i)
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === 92) {
        escaped = true
      } else if (ch === 34) {
        inString = false
      }
      continue
    }
    if (ch === 34) {
      inString = true
    } else if (ch === 123) {
      depth++
    } else if (ch === 125) {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(braceStart, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function extractModelFromFragment(fragment) {
  if (!fragment) {
    return null
  }
  const match = fragment.match(/"model"\s*:\s*"([^"\\]+)"/)
  return match ? match[1] : null
}

function buildCompactOpenAICompletedEvent(head, tail) {
  const combined = `${head}\n${tail}`
  if (combined.includes('usage_limit_reached')) {
    const errObj = extractJsonObjectAfterKey(combined, '"error":')
    if (errObj) {
      return { error: errObj }
    }
  }
  if (!combined.includes('response.completed')) {
    return null
  }
  const usage =
    extractJsonObjectAfterKey(tail, '"usage":') || extractJsonObjectAfterKey(head, '"usage":')
  const model = extractModelFromFragment(head) || extractModelFromFragment(tail)
  return {
    type: 'response.completed',
    response: {
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {})
    }
  }
}

class IncrementalSSEParser {
  constructor(options = {}) {
    this._pending = []
    this._pendingLength = 0
    this._lastChar = ''
    this._trailingCR = false
    this._decoder = new StringDecoder('utf8')

    this._lineFilter = typeof options.lineFilter === 'function' ? options.lineFilter : null
    this._maxEventLength =
      Number.isInteger(options.maxEventLength) && options.maxEventLength > 0
        ? options.maxEventLength
        : 0
    this._oversizeClassifier =
      typeof options.oversizeClassifier === 'function' ? options.oversizeClassifier : null
    this._oversizeBuilder =
      typeof options.oversizeBuilder === 'function' ? options.oversizeBuilder : null
    this._headWindowSize = options.headWindowSize || 2048
    this._tailWindowSize = options.tailWindowSize || 8192

    // 超大单事件状态：null | 'discard' | 'head_tail'
    this._oversizeMode = null
    this._oversizeHead = ''
    this._oversizeTail = ''
  }

  get buffer() {
    if (this._pending.length > 1) {
      this._pending = [this._pending.join('')]
    }
    const base = this._pending.length ? this._pending[0] : ''
    return this._trailingCR ? `${base}\r` : base
  }

  set buffer(value) {
    const str = value === null || value === undefined ? '' : String(value)
    this._pending = str ? [str] : []
    this._pendingLength = str.length
    this._lastChar = str ? str[str.length - 1] : ''
    this._trailingCR = false
  }

  _resetOversizeState() {
    this._oversizeMode = null
    this._oversizeHead = ''
    this._oversizeTail = ''
  }

  _appendOversizeTail(chunkText) {
    if (!chunkText) {
      return
    }
    const merged = this._oversizeTail + chunkText
    this._oversizeTail =
      merged.length > this._tailWindowSize
        ? merged.slice(merged.length - this._tailWindowSize)
        : merged
  }

  _enterOversizeMode(initialText) {
    const head = initialText.slice(0, this._headWindowSize)
    const mode = this._oversizeClassifier ? this._oversizeClassifier(head) : 'discard'
    this._oversizeMode = mode === 'head_tail' ? 'head_tail' : 'discard'
    if (this._oversizeMode === 'head_tail') {
      this._oversizeHead = head
      this._oversizeTail =
        initialText.length > this._tailWindowSize
          ? initialText.slice(initialText.length - this._tailWindowSize)
          : initialText
    } else {
      this._oversizeHead = ''
      this._oversizeTail = ''
    }
    this._pending = []
    this._pendingLength = 0
    this._lastChar = initialText ? initialText[initialText.length - 1] : ''
  }

  _finalizeOversizeEvent(trailingPiece, events) {
    if (this._oversizeMode === 'head_tail' && this._oversizeBuilder) {
      if (trailingPiece) {
        if (this._oversizeHead.length < this._headWindowSize) {
          const needed = this._headWindowSize - this._oversizeHead.length
          this._oversizeHead += trailingPiece.slice(0, needed)
        }
        this._appendOversizeTail(trailingPiece)
      }
      const built = this._oversizeBuilder(this._oversizeHead, this._oversizeTail)
      if (built) {
        events.push({ type: 'data', data: built })
      }
    }
    this._resetOversizeState()
  }

  feed(chunk) {
    let text = decodeChunk(this._decoder, chunk)
    const events = []
    if (!text) {
      return events
    }

    if (this._trailingCR) {
      this._trailingCR = false
      if (text.charCodeAt(0) !== 10) {
        text = `\r${text}`
      }
    }
    if (text.indexOf('\r') !== -1) {
      if (text.charCodeAt(text.length - 1) === 13) {
        this._trailingCR = true
        text = text.slice(0, -1)
      }
      if (text.indexOf('\r\n') !== -1) {
        text = text.replace(/\r\n/g, '\n')
      }
      if (!text) {
        return events
      }
    }

    // 若当前正处于超大单事件流式丢弃/头尾采样状态，先定位该事件的结束边界 \n\n
    if (this._oversizeMode !== null) {
      const boundaryHit = this._lastChar === '\n' && text.charCodeAt(0) === 10
      if (boundaryHit) {
        this._finalizeOversizeEvent('', events)
        text = text.slice(1)
        this._lastChar = ''
        if (!text) {
          return events
        }
      } else {
        const delimIdx = text.indexOf('\n\n')
        if (delimIdx === -1) {
          if (this._oversizeMode === 'head_tail') {
            if (this._oversizeHead.length < this._headWindowSize) {
              const needed = this._headWindowSize - this._oversizeHead.length
              this._oversizeHead += text.slice(0, needed)
            }
            this._appendOversizeTail(text)
          }
          this._lastChar = text[text.length - 1]
          return events
        }
        this._finalizeOversizeEvent(text.slice(0, delimIdx), events)
        text = text.slice(delimIdx + 2)
        this._lastChar = ''
        if (!text) {
          return events
        }
      }
    }

    const boundaryHit = this._lastChar === '\n' && text.charCodeAt(0) === 10
    if (!boundaryHit && text.indexOf('\n\n') === -1) {
      if (this._maxEventLength > 0 && this._pendingLength + text.length > this._maxEventLength) {
        const combined = this._pendingLength > 0 ? this._pending.join('') + text : text
        this._enterOversizeMode(combined)
        return events
      }
      this._pending.push(text)
      this._pendingLength += text.length
      this._lastChar = text[text.length - 1]
      return events
    }

    const buffer = this._pendingLength > 0 ? this._pending.join('') + text : text

    let start = 0
    let idx
    while ((idx = buffer.indexOf('\n\n', start)) !== -1) {
      if (idx > start) {
        this._parseEventInstance(buffer, start, idx, events)
      }
      start = idx + 2
    }

    const rest = start === 0 ? buffer : buffer.slice(start)
    const hadTrailingCR = this._trailingCR
    if (this._maxEventLength > 0 && rest.length > this._maxEventLength) {
      this.buffer = ''
      this._enterOversizeMode(rest)
    } else {
      this.buffer = rest
    }
    this._trailingCR = hadTrailingCR
    return events
  }

  _parseEventInstance(buffer, start, end, events) {
    let lineStart = start
    while (lineStart <= end) {
      let lineEnd = buffer.indexOf('\n', lineStart)
      if (lineEnd === -1 || lineEnd > end) {
        lineEnd = end
      }
      let contentEnd = lineEnd
      if (contentEnd > lineStart && buffer.charCodeAt(contentEnd - 1) === 13) {
        contentEnd--
      }

      if (buffer.startsWith(DATA_PREFIX, lineStart)) {
        const valueStart = lineStart + 6
        if (contentEnd > valueStart) {
          if (contentEnd - valueStart === 6 && buffer.startsWith(DONE_MARKER, valueStart)) {
            events.push({ type: 'done' })
          } else if (this._maxEventLength > 0 && contentEnd - valueStart > this._maxEventLength) {
            const headEnd = Math.min(contentEnd, valueStart + this._headWindowSize)
            const head = buffer.slice(valueStart, headEnd)
            const mode = this._oversizeClassifier ? this._oversizeClassifier(head) : 'discard'
            if (mode === 'head_tail' && this._oversizeBuilder) {
              const tailStart = Math.max(valueStart, contentEnd - this._tailWindowSize)
              const tail = buffer.slice(tailStart, contentEnd)
              const built = this._oversizeBuilder(head, tail)
              if (built) {
                events.push({ type: 'data', data: built })
              }
            }
          } else {
            const jsonStr = buffer.slice(valueStart, contentEnd)
            if (!this._lineFilter || this._lineFilter(jsonStr)) {
              try {
                events.push({ type: 'data', data: JSON.parse(jsonStr) })
              } catch (e) {
                events.push({ type: 'invalid', raw: jsonStr, error: e })
              }
            }
          }
        }
      } else if (buffer.startsWith(EVENT_PREFIX, lineStart)) {
        events.push({ type: 'event', name: buffer.slice(lineStart + 7, contentEnd).trim() })
      }

      lineStart = lineEnd + 1
    }
  }

  static _parseEvent(buffer, start, end, events) {
    return new IncrementalSSEParser()._parseEventInstance(buffer, start, end, events)
  }

  getRemaining() {
    if (this._oversizeMode === 'head_tail') {
      return `${this._oversizeHead}${this._oversizeTail}`
    }
    return this.buffer
  }

  reset() {
    this.buffer = ''
    this._resetOversizeState()
    this._decoder = new StringDecoder('utf8')
  }
}

/**
 * 创建专为 OpenAI / Codex Responses SSE 流优化的零大对象解析器：
 * - 普通文本/图像增量帧（不含 response.completed / usage_limit_reached）直接跳过 JSON.parse
 * - 数 MB 的 Base64 生图帧（partial_image / output_item.done / response.completed）以 <12 KB 头尾窗口 O(1) 处理
 */
function createOpenAIResponsesSSEParser() {
  return new IncrementalSSEParser({
    maxEventLength: 32768,
    headWindowSize: 2048,
    tailWindowSize: 8192,
    lineFilter: (jsonStr) =>
      jsonStr.includes('response.completed') ||
      jsonStr.includes('usage_limit_reached') ||
      jsonStr.includes('"error"'),
    oversizeClassifier: (head) =>
      head.includes('response.completed') ||
      head.includes('usage_limit_reached') ||
      head.includes('"error"')
        ? 'head_tail'
        : 'discard',
    oversizeBuilder: buildCompactOpenAICompletedEvent
  })
}

class SSELineSplitter {
  constructor() {
    this._decoder = new StringDecoder('utf8')
    this._partial = ''
  }

  push(chunk) {
    const text = decodeChunk(this._decoder, chunk)
    if (!text) {
      return []
    }

    const lastNewline = text.lastIndexOf('\n')
    if (lastNewline === -1) {
      this._partial += text
      return []
    }

    const head = text.slice(0, lastNewline)
    const complete = this._partial ? this._partial + head : head
    this._partial = lastNewline === text.length - 1 ? '' : text.slice(lastNewline + 1)
    return complete.split('\n')
  }

  getRemaining() {
    return this._partial
  }

  flush() {
    const rest = this._partial + this._decoder.end()
    this._partial = ''
    return rest
  }

  reset() {
    this._partial = ''
    this._decoder = new StringDecoder('utf8')
  }
}

module.exports = {
  parseSSELine,
  IncrementalSSEParser,
  SSELineSplitter,
  createOpenAIResponsesSSEParser
}
