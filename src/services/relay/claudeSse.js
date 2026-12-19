const { StringDecoder } = require('node:string_decoder')
const { isStreamWritable } = require('../../utils/streamHelper')

// 转换器按完整行接收数据。无转换时直接转发解码后的分块，只为计费和错误检测保留行尾。
function createClaudeSseReader(source, destination, transform) {
  const decoder = new StringDecoder('utf8')
  const parts = []

  function write(text) {
    if (text && isStreamWritable(destination) && destination.write(text) === false) {
      source.pause()
      const resume = () => {
        destination.off('close', cancel)
        source.resume()
      }
      const cancel = () => {
        destination.off('drain', resume)
        source.destroy()
      }
      destination.once('drain', resume)
      destination.once('close', cancel)
    }
  }

  function read(chunk) {
    const end = chunk === undefined
    const text = end ? decoder.end() : typeof chunk === 'string' ? chunk : decoder.write(chunk)
    if (!transform) {
      write(text)
    }

    const boundary = end ? text.length : text.lastIndexOf('\n') + 1
    if (!boundary && !end) {
      if (text) {
        parts.push(text)
      }
      return []
    }
    let complete = text.slice(0, boundary)
    if (parts.length) {
      parts.push(complete)
      complete = parts.join('')
      parts.length = 0
    }
    if (boundary < text.length) {
      parts.push(text.slice(boundary))
    }
    if (transform && complete) {
      write(transform(complete))
    }

    // 普通文本增量无需构造 JSON 对象。键名可能使用 Unicode 转义，保留解析路径。
    if (!needsParsing(complete)) {
      return []
    }
    return complete.split('\n').filter((line) => line.startsWith('data:') && needsParsing(line))
  }

  return read
}

function needsParsing(text) {
  return text.includes('"usage"') || text.includes('"error"') || text.includes('\\u')
}

module.exports = { createClaudeSseReader }
