const { StringDecoder } = require('node:string_decoder')
const { finished } = require('node:stream/promises')
const logger = require('../../utils/logger')

const terminalEvents = new Set(['response.completed', 'response.incomplete', 'response.failed'])
const rateLimitKinds = new Set(['rate_limit_error', 'usage_limit_reached', 'rate_limit_exceeded'])

// Observe only billing / protection events. Keep the original chunks for downstream
// writes. Splitting within a UTF-8 code point or between CR and LF is harmless.
class ResponsesMeter {
  constructor() {
    this.decoder = new StringDecoder('utf8')
    this.parts = []
    this.usage = null
    this.model = null
    this.rateLimited = false
    this.resetSeconds = null
  }

  feed(chunk) {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    let start = 0
    let end
    while ((end = text.indexOf('\n', start)) !== -1) {
      const part = text.slice(start, end)
      if (this.parts.length) {
        this.parts.push(part)
        this.readLine(this.parts.join(''))
        this.parts.length = 0
      } else {
        this.readLine(part)
      }
      start = end + 1
    }
    if (start < text.length) {
      this.parts.push(text.slice(start))
    }
  }

  readLine(line) {
    if (!line.startsWith('data:')) {
      return
    }
    // Skip ordinary deltas without constructing a JSON object for every token.
    // Escaped field names must still take the JSON path.
    if (
      !line.includes('"response.completed"') &&
      !line.includes('"response.incomplete"') &&
      !line.includes('"response.failed"') &&
      !line.includes('"error"') &&
      !line.includes('\\u')
    ) {
      return
    }
    let event
    try {
      event = JSON.parse(line.slice(5))
    } catch {
      return
    }
    if (terminalEvents.has(event?.type) && event.response) {
      this.model = event.response.model || this.model
      this.usage = event.response.usage || this.usage
    }
    const error = event?.error || event?.response?.error || (event?.type === 'error' && event)
    if (error && (rateLimitKinds.has(error.type) || rateLimitKinds.has(error.code))) {
      this.rateLimited = true
      this.resetSeconds = error.resets_in_seconds || this.resetSeconds
    }
  }

  finish() {
    this.feed(`${this.decoder.end()}\n`)
  }
}

// IncomingMessage 'close' also fires for a normally consumed POST body. Only
// a request abort or a premature response close should cancel the upstream.
function watchDisconnect(req, res) {
  const controller = new AbortController()
  const abort = () => {
    if (!res.writableEnded) {
      controller.abort()
    }
  }
  req.once?.('aborted', abort)
  res.once?.('close', abort)
  if (req.aborted || res.destroyed) {
    abort()
  }
  return {
    signal: controller.signal,
    cleanup() {
      req.off?.('aborted', abort)
      res.off?.('close', abort)
    }
  }
}

async function forwardResponsesStream(source, res) {
  const meter = new ResponsesMeter()
  const observe = (chunk) => meter.feed(chunk)
  const cancel = () => source.destroy()
  res.once('close', cancel)
  try {
    const completion = finished(source, { readable: true, writable: false, cleanup: true })
    source.on('data', observe)
    // pipe pauses on write(false) and resumes on drain. Finalize the HTTP response
    // only after the caller has persisted usage and any rate-limit state.
    source.pipe(res, { end: false })
    if (res.destroyed) {
      cancel()
    }
    await completion
  } catch (error) {
    if (!res.destroyed) {
      logger.error('OpenAI upstream stream error:', error.message)
      if (!res.headersSent) {
        res.status(502).json({ error: { message: 'Upstream stream error' } })
      } else {
        res.destroy()
      }
    }
  } finally {
    source.unpipe(res)
    source.off('data', observe)
    res.off('close', cancel)
    meter.finish()
  }
  // An upstream disconnect after a terminal event must not drop billing.
  return meter
}

// Error bodies can themselves be streams. Keep at most 1 MiB, cancel a
// stalled source, and release the timer immediately on normal completion.
async function readErrorBody(source) {
  const maxBytes = 1024 * 1024
  const chunks = []
  let bytes = 0
  const timeout = setTimeout(() => source.destroy(new Error('Upstream error body timeout')), 5000)
  try {
    for await (const value of source) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
      bytes += chunk.length
      if (bytes > maxBytes) {
        return ''
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, bytes).toString('utf8')
  } catch (error) {
    logger.warn('Could not read upstream error response:', error.message)
    return ''
  } finally {
    clearTimeout(timeout)
  }
}

module.exports = { ResponsesMeter, watchDisconnect, forwardResponsesStream, readErrorBody }
