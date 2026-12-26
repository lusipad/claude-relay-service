/**
 * Stream Helper Utilities
 * 流处理辅助工具函数
 */

const { StringDecoder } = require('string_decoder')

/**
 * 检查响应流是否仍然可写（客户端连接是否有效）
 * @param {import('http').ServerResponse} stream - HTTP响应流
 * @returns {boolean} 如果流可写返回true，否则返回false
 */
function isStreamWritable(stream) {
  if (!stream || stream.destroyed || stream.writableEnded || stream.writableFinished) {
    return false
  }

  if (stream.writable === false) {
    return false
  }

  // 检查底层socket是否已销毁
  const { socket } = stream
  if (socket && socket.destroyed) {
    return false
  }

  return true
}

/**
 * 安全写入响应流（仅在流仍可写时写入，避免客户端断开后触发 ERR_STREAM_WRITE_AFTER_END）
 * @param {import('http').ServerResponse} stream - HTTP响应流
 * @param {Buffer|string} chunk - 待写入的数据块
 * @returns {boolean} 是否实际执行了写入
 */
function safeWriteStream(stream, chunk) {
  if (!isStreamWritable(stream)) {
    return false
  }
  stream.write(chunk)
  return true
}

/**
 * 安全结束响应流
 * @param {import('http').ServerResponse} stream - HTTP响应流
 * @returns {boolean} 是否实际调用了 end()
 */
function safeEndStream(stream) {
  if (!isStreamWritable(stream)) {
    return false
  }
  stream.end()
  return true
}

/**
 * 创建增量行读取器（基于 StringDecoder + lastIndexOf('\n') 扫描）
 * - 避免 `buffer += chunk.toString(); buffer.split('\n')` 在大块或不换行缓冲上的 O(N^2) 重复拼接与切分
 * - 保证跨 chunk 边界的多字节 UTF-8 字符（中文、emoji 等）不被截断为 U+FFFD 乱码
 *
 * @param {(line: string) => void} [onLine] - 可选的逐行回调；传入时避免每块分配结果数组
 * @returns {{ push: (chunk: Buffer|Uint8Array|string) => string[]|number, flush: () => string, getRemaining: () => string, reset: () => void }}
 */
function createIncrementalLineReader(onLine) {
  let decoder = new StringDecoder('utf8')
  let partial = ''
  const hasCallback = typeof onLine === 'function'

  const decode = (chunk) => {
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

  return {
    push(chunk) {
      const text = decode(chunk)
      if (!text) {
        return hasCallback ? 0 : []
      }

      const lastNewline = text.lastIndexOf('\n')
      if (lastNewline === -1) {
        partial += text
        return hasCallback ? 0 : []
      }

      const head = text.slice(0, lastNewline)
      const complete = partial ? partial + head : head
      partial = lastNewline === text.length - 1 ? '' : text.slice(lastNewline + 1)

      if (!hasCallback) {
        return complete.split('\n')
      }

      // 回调模式：游标扫描，零中间数组分配
      let count = 0
      let start = 0
      let idx
      while ((idx = complete.indexOf('\n', start)) !== -1) {
        onLine(complete.slice(start, idx))
        count++
        start = idx + 1
      }
      onLine(complete.slice(start))
      return count + 1
    },

    flush() {
      const rest = partial + decoder.end()
      partial = ''
      if (hasCallback && rest) {
        onLine(rest)
      }
      return rest
    },

    getRemaining() {
      return partial
    },

    reset() {
      partial = ''
      decoder = new StringDecoder('utf8')
    }
  }
}

module.exports = {
  isStreamWritable,
  safeWriteStream,
  safeEndStream,
  createIncrementalLineReader
}
