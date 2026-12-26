/**
 * Server-Sent Events (SSE) 解析工具
 *
 * 用于解析标准 SSE 格式的数据流
 * 当前主要用于 Gemini API 的流式响应处理
 *
 * 性能要点：
 * - 二进制 chunk 统一经 StringDecoder 解码，多字节 UTF-8 字符跨 chunk 边界时不会被截断成乱码
 * - 增量解析使用游标扫描，不对整个 buffer 反复 slice/split，避免 O(N^2) 的拷贝与重复扫描
 *
 * @module sseParser
 */

const { StringDecoder } = require('string_decoder')

const DATA_PREFIX = 'data: '
const EVENT_PREFIX = 'event: '
const DONE_MARKER = '[DONE]'

/**
 * 将 chunk（Buffer / Uint8Array / string）解码为字符串
 * @param {StringDecoder|null} decoder
 * @param {Buffer|Uint8Array|string} chunk
 * @returns {string}
 */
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

/**
 * 解析单行 SSE 数据
 *
 * @param {string} line - SSE 格式的行（如："data: {json}\n"）
 * @returns {Object} 解析结果
 * @returns {'data'|'control'|'other'|'invalid'} .type - 行类型
 * @returns {Object|null} .data - 解析后的 JSON 数据（仅 type='data' 时）
 * @returns {string} .line - 原始行内容
 * @returns {string} [.jsonStr] - JSON 字符串
 * @returns {Error} [.error] - 解析错误（仅 type='invalid' 时）
 *
 * @example
 * // 数据行
 * parseSSELine('data: {"key":"value"}')
 * // => { type: 'data', data: {key: 'value'}, line: '...', jsonStr: '...' }
 *
 * @example
 * // 控制行
 * parseSSELine('data: [DONE]')
 * // => { type: 'control', data: null, line: '...', jsonStr: '[DONE]' }
 */
function parseSSELine(line) {
  if (!line.startsWith(DATA_PREFIX)) {
    return { type: 'other', line, data: null }
  }

  const jsonStr = line.substring(6).trim()

  if (!jsonStr || jsonStr === DONE_MARKER) {
    return { type: 'control', line, data: null, jsonStr }
  }

  try {
    const data = JSON.parse(jsonStr)
    return { type: 'data', line, data, jsonStr }
  } catch (e) {
    return { type: 'invalid', line, data: null, jsonStr, error: e }
  }
}

/**
 * 增量 SSE 解析器类
 * 用于处理流式数据，避免每次都 split 整个 buffer
 */
class IncrementalSSEParser {
  constructor() {
    // 尚未遇到事件分隔符（\n\n）的数据片段；仅在新 chunk 可能补全事件时才拼接
    this._pending = []
    this._pendingLength = 0
    this._lastChar = ''
    this._trailingCR = false
    this._decoder = new StringDecoder('utf8')
  }

  /**
   * 兼容旧接口：未完成的 buffer 内容
   * @type {string}
   */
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

  /**
   * 添加数据块并返回完整的事件
   * @param {string|Buffer} chunk - 数据块（Buffer 会经 StringDecoder 安全解码）
   * @returns {Array<Object>} 解析出的完整事件数组
   */
  feed(chunk) {
    let text = decodeChunk(this._decoder, chunk)
    const events = []
    if (!text) {
      return events
    }

    // 兼容 CRLF（\r\n\r\n）分隔的 SSE 流，包括跨 chunk 边界的 \r + \n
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

    // 快速路径：新数据既不包含 \n\n，也不能与之前的结尾拼成 \n\n，只需暂存
    const boundaryHit = this._lastChar === '\n' && text.charCodeAt(0) === 10
    if (!boundaryHit && text.indexOf('\n\n') === -1) {
      this._pending.push(text)
      this._pendingLength += text.length
      this._lastChar = text[text.length - 1]
      return events
    }

    const buffer = this._pendingLength > 0 ? this._pending.join('') + text : text

    // 查找完整的事件（以 \n\n 分隔）
    let start = 0
    let idx
    while ((idx = buffer.indexOf('\n\n', start)) !== -1) {
      if (idx > start) {
        IncrementalSSEParser._parseEvent(buffer, start, idx, events)
      }
      start = idx + 2
    }

    const rest = start === 0 ? buffer : buffer.slice(start)
    const hadTrailingCR = this._trailingCR
    this.buffer = rest
    this._trailingCR = hadTrailingCR
    return events
  }

  /**
   * 解析 buffer[start, end) 范围内的一个事件（逐行扫描，不分配行数组）
   * @private
   */
  static _parseEvent(buffer, start, end, events) {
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
          } else {
            const jsonStr = buffer.slice(valueStart, contentEnd)
            try {
              events.push({ type: 'data', data: JSON.parse(jsonStr) })
            } catch (e) {
              events.push({ type: 'invalid', raw: jsonStr, error: e })
            }
          }
        }
      } else if (buffer.startsWith(EVENT_PREFIX, lineStart)) {
        events.push({ type: 'event', name: buffer.slice(lineStart + 7, contentEnd).trim() })
      }

      lineStart = lineEnd + 1
    }
  }

  /**
   * 获取剩余的 buffer 内容
   * @returns {string}
   */
  getRemaining() {
    return this.buffer
  }

  /**
   * 重置解析器
   */
  reset() {
    this.buffer = ''
    this._decoder = new StringDecoder('utf8')
  }
}

/**
 * 增量 SSE 行切分器
 *
 * 将上游 chunk（Buffer 或 string）切分为完整的行（按 '\n' 分隔，保留行尾 '\r'，
 * 语义等同于 `(buffer + chunk).split('\n')` + `buffer = lines.pop()` 的常见写法），但：
 * - 只在新 chunk 中定位 lastIndexOf('\n')，未完成的行单独暂存，不重复扫描历史数据
 * - 多字节 UTF-8 字符跨 chunk 时由 StringDecoder 正确拼接
 */
class SSELineSplitter {
  constructor() {
    this._decoder = new StringDecoder('utf8')
    this._partial = ''
  }

  /**
   * 推入一个 chunk，返回其中所有完整的行
   * @param {Buffer|string} chunk
   * @returns {string[]} 完整的行（不含 '\n'）
   */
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

  /**
   * 当前尚未完成的行
   * @returns {string}
   */
  getRemaining() {
    return this._partial
  }

  /**
   * 结束输入，返回剩余未以换行结尾的内容（可能为空字符串）
   * @returns {string}
   */
  flush() {
    const rest = this._partial + this._decoder.end()
    this._partial = ''
    return rest
  }

  /**
   * 重置切分器
   */
  reset() {
    this._partial = ''
    this._decoder = new StringDecoder('utf8')
  }
}

module.exports = {
  parseSSELine,
  IncrementalSSEParser,
  SSELineSplitter
}
