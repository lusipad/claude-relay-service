'use strict'

const { EventEmitter } = require('events')
const http = require('http')
const https = require('https')
const express = require('express')

jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  api: jest.fn(),
  security: jest.fn(),
  database: jest.fn(),
  success: jest.fn(),
  performance: jest.fn(),
  isLevelEnabled: jest.fn(() => false)
}))

function requireWithUnrefIntervals(modulePath) {
  const realSetInterval = global.setInterval
  global.setInterval = (fn, ms, ...args) => {
    const timer = realSetInterval(fn, ms, ...args)
    if (timer && typeof timer.unref === 'function') {
      timer.unref()
    }
    return timer
  }
  try {
    return require(modulePath)
  } finally {
    global.setInterval = realSetInterval
  }
}

const {
  RELAY_JSON_PATHS,
  parseByteLimit,
  isRelayJsonPath,
  scanJsonEnvelope,
  attachLazyJsonBody,
  spliceJsonStringValue,
  ensureCodexStoreFalseBuffer,
  extractReasoningStubFromEnvelope,
  createRelayRawBodyMiddleware
} = require('../src/utils/fastJsonEnvelope')
const sessionHelper = require('../src/utils/sessionHelper')
const metadataUserIdHelper = require('../src/utils/metadataUserIdHelper')
const requestIdentityService = require('../src/services/requestIdentityService')

const LEGACY_USER_ID =
  'user_d98385411c93cd074b2cefd5c9831fe77f24a53e4ecdcd1f830bba586fe62cb9_account__session_17cf0fd3-d51b-4b59-977d-b899dafb3022'
const MODERN_JSON_USER_ID = JSON.stringify({
  device_id: 'a'.repeat(64),
  account_uuid: '',
  session_id: '89abcdef-0123-4567-89ab-cdef01234567'
})

function buildLargeMultiTurnPayload(targetBytes = 256 * 1024, extraFields = {}) {
  const chunkText =
    'Claude Code multi-turn context block with "quotes", \\\\slashes\\\\, & UTF-8 你好🚀. '
  const perTurnText = chunkText.repeat(70)
  const messages = []
  let approx = 0
  let idx = 0
  while (approx < targetBytes) {
    const role = idx % 2 === 0 ? 'user' : 'assistant'
    const text = `Turn #${idx}: ${perTurnText}`
    messages.push({
      role,
      content: [{ type: 'text', text }]
    })
    approx += Buffer.byteLength(text, 'utf8')
    idx++
  }

  return {
    model: 'claude-opus-5-6',
    stream: true,
    max_tokens: 16384,
    thinking: { type: 'adaptive', budget_tokens: 8192 },
    output_config: { effort: 'high' },
    tools: [
      {
        name: 'bash_exec',
        description: 'Run shell command',
        input_schema: {
          type: 'object',
          properties: { command: { type: 'string' }, timeout: { type: 'number' } },
          required: ['command']
        }
      }
    ],
    metadata: {
      user_id: MODERN_JSON_USER_ID,
      source: 'cli'
    },
    messages,
    ...extraFields
  }
}

function sendRawHttp(port, reqPath, { method = 'POST', headers = {}, chunks = [] } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        agent: false,
        headers: {
          Connection: 'close',
          ...headers
        }
      },
      (res) => {
        const resChunks = []
        res.on('data', (c) => resChunks.push(c))
        res.on('end', () => {
          const buf = Buffer.concat(resChunks)
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            rawBuffer: buf,
            text: buf.toString('utf8')
          })
        })
      }
    )
    req.on('error', reject)
    for (const c of chunks) {
      req.write(c)
    }
    req.end()
  })
}

describe('fastJsonEnvelope zero-allocation byte scanner, lazy body & non-blocking relay', () => {
  describe('1. scanJsonEnvelope RFC 8259 byte scanner & scalar/offset extraction', () => {
    it('extracts all Claude & OpenAI scalar keys, metadata.user_id offsets, messages/input flags, and billing header', () => {
      const claudePayload = buildLargeMultiTurnPayload(256 * 1024, {
        speed: 'fast',
        service_tier: 'priority'
      })
      const rawBuf = Buffer.from(JSON.stringify(claudePayload), 'utf8')
      expect(rawBuf.length).toBeGreaterThan(256 * 1024)

      const env = scanJsonEnvelope(rawBuf)
      expect(env).not.toBeNull()
      expect(env).toMatchObject({
        model: 'claude-opus-5-6',
        stream: true,
        serviceTier: 'priority',
        sessionId: null,
        conversationId: null,
        promptCacheKey: null,
        store: null,
        hasStoreKey: false,
        speed: 'fast',
        userId: MODERN_JSON_USER_ID,
        hasMessages: true,
        hasMessagesKey: true,
        messagesIsArray: true,
        messagesNonEmpty: true,
        hasBillingHeader: false
      })
      expect(env.userIdValueStart).toBeGreaterThan(0)
      expect(env.userIdValueEnd).toBeGreaterThan(env.userIdValueStart)
      expect(rawBuf[env.userIdValueStart - 1]).toBe(0x22)
      expect(rawBuf[env.userIdValueEnd]).toBe(0x22)

      // Billing header detection via native Buffer.includes
      const withBilling = Buffer.from(
        JSON.stringify({
          model: 'claude-sonnet-5-6',
          system: [
            {
              type: 'text',
              text: 'x-anthropic-billing-header: cc_version=2.1.92; cch=abc;'
            }
          ],
          messages: [{ role: 'user', content: 'hi' }]
        }),
        'utf8'
      )
      const billingEnv = scanJsonEnvelope(withBilling)
      expect(billingEnv.hasBillingHeader).toBe(true)

      // OpenAI Responses envelope fields
      const codexBuf = Buffer.from(
        JSON.stringify({
          model: 'gpt-5.6',
          stream: false,
          service_tier: 'flex',
          session_id: 'sess-1',
          conversation_id: 'conv-2',
          prompt_cache_key: 'pck-3',
          store: false,
          input: [{ role: 'user', content: 'ping' }]
        }),
        'utf8'
      )
      const codexEnv = scanJsonEnvelope(codexBuf)
      expect(codexEnv).toMatchObject({
        model: 'gpt-5.6',
        stream: false,
        serviceTier: 'flex',
        sessionId: 'sess-1',
        conversationId: 'conv-2',
        promptCacheKey: 'pck-3',
        store: false,
        hasStoreKey: true,
        hasMessages: true,
        hasMessagesKey: false,
        messagesIsArray: true,
        messagesNonEmpty: true,
        hasBillingHeader: false
      })
    })

    it('handles empty objects, empty messages, unicode/escaped keys, scientific numbers, and deep nesting', () => {
      expect(scanJsonEnvelope(Buffer.from('  { \n\t }  '))).toMatchObject({
        model: null,
        stream: null,
        hasStoreKey: false,
        hasMessages: false,
        messagesIsArray: false,
        messagesNonEmpty: false,
        isEmptyObject: true
      })

      const emptyMsgs = scanJsonEnvelope(
        Buffer.from('{"\\u006dodel":"claude-haiku-5-5","messages":[   ],"num":-0.125e+4,"ok":null}')
      )
      expect(emptyMsgs).toMatchObject({
        model: 'claude-haiku-5-5',
        hasMessages: true,
        hasMessagesKey: true,
        messagesIsArray: true,
        messagesNonEmpty: false
      })

      const nonArrayMsgs = scanJsonEnvelope(
        Buffer.from('{"model":"claude-opus-5-6","messages":"not-array","metadata":null}')
      )
      expect(nonArrayMsgs).toMatchObject({
        hasMessages: true,
        hasMessagesKey: true,
        messagesIsArray: false,
        messagesNonEmpty: false,
        userId: null
      })
    })

    it('returns null on every malformed or non-object JSON payload so caller falls back to JSON.parse 400 error', () => {
      const invalidOrNonObjectInputs = [
        null,
        undefined,
        'not-a-buffer',
        Buffer.alloc(0),
        Buffer.from('   \t\r\n '),
        Buffer.from('[1, 2, 3]'),
        Buffer.from('"top-level-string"'),
        Buffer.from('42'),
        Buffer.from('true'),
        Buffer.from('{'),
        Buffer.from('{"model":"claude"'),
        Buffer.from('{"model":"claude",}'),
        Buffer.from('{"model":"claude","messages":[1, 2, ]}'),
        Buffer.from('{"model":"claude","messages":[{]}'),
        Buffer.from('{"model":"claude"} trailing'),
        Buffer.from('{"model":"bad\\xescape"}'),
        Buffer.from('{"model":"short\\u12escape"}'),
        Buffer.from('{"model":"raw\nnewline"}'),
        Buffer.from('{"num":01}'),
        Buffer.from('{"num":-}'),
        Buffer.from('{"num":1.}'),
        Buffer.from('{"num":1e+}'),
        Buffer.from('{"stream":tru}'),
        Buffer.from('{"stream":fals}'),
        Buffer.from('{"val":nul}'),
        Buffer.from('{unquoted: 1}'),
        Buffer.from('{"missingColon" 1}')
      ]

      for (const sample of invalidOrNonObjectInputs) {
        expect(scanJsonEnvelope(sample)).toBeNull()
      }
    })
  })

  describe('2. attachLazyJsonBody, spliceJsonStringValue, and ensureCodexStoreFalseBuffer', () => {
    it('defers JSON.parse until req.body is explicitly read and supports direct setter override', () => {
      const payload = {
        model: 'claude-opus-5-6',
        stream: true,
        messages: [{ role: 'user', content: 'lazy body check' }]
      }
      const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8')
      const env = scanJsonEnvelope(rawBuf)
      const req = {}

      const parseSpy = jest.spyOn(JSON, 'parse')
      try {
        attachLazyJsonBody(req, rawBuf, env)
        expect(req._bodyParsed).toBe(false)
        expect(req._envelope.model).toBe('claude-opus-5-6')
        expect(parseSpy).not.toHaveBeenCalled()

        // Clearing req.rawBody after socket write still lets lazy getter parse once if later needed
        req.rawBody = null
        const firstRead = req.body
        const secondRead = req.body
        expect(req._bodyParsed).toBe(true)
        expect(firstRead).toEqual(payload)
        expect(secondRead).toBe(firstRead)
        expect(parseSpy).toHaveBeenCalledTimes(1)

        // Setter override skips JSON.parse completely
        const req2 = {}
        attachLazyJsonBody(req2, rawBuf, env)
        req2.body = { replaced: true }
        expect(req2._bodyParsed).toBe(true)
        expect(req2.body).toEqual({ replaced: true })
        expect(parseSpy).toHaveBeenCalledTimes(1)
      } finally {
        parseSpy.mockRestore()
      }
    })

    it('splices legacy and JSON-escaped metadata.user_id values in Buffer identically to object rewrite', () => {
      for (const initialUserId of [LEGACY_USER_ID, MODERN_JSON_USER_ID]) {
        const doc = {
          model: 'claude-opus-5-6',
          metadata: { user_id: initialUserId, extra: 'keep' },
          messages: [{ role: 'user', content: 'hello "world" \\n 你好' }]
        }
        const rawBuf = Buffer.from(JSON.stringify(doc), 'utf8')
        const env = scanJsonEnvelope(rawBuf)

        const parsedUid = metadataUserIdHelper.parse(env.userId)
        const nextUserId = metadataUserIdHelper.build({
          deviceId: 'f'.repeat(64),
          accountUuid: '11111111-2222-4333-8444-555555555555',
          sessionId: requestIdentityService._internal.formatUuidFromSeed(
            `acc-1::${parsedUid.sessionId}`
          ),
          isJsonFormat: parsedUid.isJsonFormat
        })

        const splicedBuf = spliceJsonStringValue(
          rawBuf,
          env.userIdValueStart,
          env.userIdValueEnd,
          nextUserId
        )
        expect(Buffer.isBuffer(splicedBuf)).toBe(true)
        expect(JSON.parse(splicedBuf.toString('utf8'))).toEqual({
          ...doc,
          metadata: {
            ...doc.metadata,
            user_id: nextUserId
          }
        })
      }
    })

    it('handles all Codex store:false and compact Buffer fast paths with zero JSON.parse/stringify', () => {
      // 1) Non-compact without store key -> splices "store":false, in O(1) without parse/stringify
      const rawNoStore = Buffer.from('  { "model": "gpt-5.6", "input": "hi" }', 'utf8')
      const envNoStore = scanJsonEnvelope(rawNoStore)
      const parseSpy = jest.spyOn(JSON, 'parse')
      const stringifySpy = jest.spyOn(JSON, 'stringify')

      let splicedNoStore
      let zeroCopyFalse
      let emptyObjOut
      let compactZeroCopy
      try {
        splicedNoStore = ensureCodexStoreFalseBuffer(rawNoStore, envNoStore, false)

        // 2) Non-compact with store: false -> exact zero-copy Buffer reference
        const rawStoreFalse = Buffer.from('{"model":"gpt-5.6","store":false,"input":"hi"}', 'utf8')
        const envStoreFalse = scanJsonEnvelope(rawStoreFalse)
        zeroCopyFalse = ensureCodexStoreFalseBuffer(rawStoreFalse, envStoreFalse, false)
        expect(zeroCopyFalse).toBe(rawStoreFalse)

        // 3) Empty object {} without store key -> valid {"store":false} (no trailing comma!)
        const rawEmpty = Buffer.from(' { } ', 'utf8')
        emptyObjOut = ensureCodexStoreFalseBuffer(rawEmpty, scanJsonEnvelope(rawEmpty), false)

        // 4) Compact without store key -> exact zero-copy Buffer reference
        compactZeroCopy = ensureCodexStoreFalseBuffer(rawNoStore, envNoStore, true)
        expect(compactZeroCopy).toBe(rawNoStore)

        expect(parseSpy).not.toHaveBeenCalled()
        expect(stringifySpy).not.toHaveBeenCalled()
      } finally {
        parseSpy.mockRestore()
        stringifySpy.mockRestore()
      }

      expect(JSON.parse(splicedNoStore.toString('utf8'))).toEqual({
        store: false,
        model: 'gpt-5.6',
        input: 'hi'
      })
      expect(JSON.parse(emptyObjOut.toString('utf8'))).toEqual({ store: false })

      // 5) Fallback paths: non-compact with store:true -> overrides to false; compact with store:true -> strips store
      const rawStoreTrue = Buffer.from('{"model":"gpt-5.6","store":true,"input":"hi"}', 'utf8')
      const envStoreTrue = scanJsonEnvelope(rawStoreTrue)
      const rewrittenFalse = ensureCodexStoreFalseBuffer(rawStoreTrue, envStoreTrue, false)
      expect(JSON.parse(rewrittenFalse.toString('utf8'))).toEqual({
        model: 'gpt-5.6',
        store: false,
        input: 'hi'
      })

      const rewrittenCompact = ensureCodexStoreFalseBuffer(rawStoreTrue, envStoreTrue, true)
      expect(JSON.parse(rewrittenCompact.toString('utf8'))).toEqual({
        model: 'gpt-5.6',
        input: 'hi'
      })
    })
  })

  describe('3. sessionHelper.generateSessionHashFromEnvelope & bounded 1024-entry userId cache', () => {
    beforeEach(() => {
      sessionHelper._userIdSessionCache.clear()
    })

    it('matches generateSessionHash across metadata.user_id, system, messages[0], and cache_control', () => {
      const cases = [
        {
          metadata: { user_id: MODERN_JSON_USER_ID },
          messages: [{ role: 'user', content: 'turn 1' }]
        },
        {
          metadata: { user_id: LEGACY_USER_ID },
          messages: [{ role: 'user', content: 'turn 1' }]
        },
        {
          system: 'You are a helpful coding assistant.',
          messages: [{ role: 'user', content: 'turn 1' }]
        },
        {
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'first message text' }] },
            { role: 'assistant', content: 'second message'.repeat(500) }
          ]
        },
        {
          system: [
            {
              type: 'text',
              text: 'cached system block',
              cache_control: { type: 'ephemeral' }
            }
          ],
          messages: [{ role: 'user', content: 'hello' }]
        }
      ]

      for (const body of cases) {
        const buf = Buffer.from(JSON.stringify(body), 'utf8')
        const env = scanJsonEnvelope(buf)
        const req = {}
        attachLazyJsonBody(req, buf, env)

        const fromEnvelope = sessionHelper.generateSessionHashFromEnvelope(env, buf, () => req.body)
        // First 4 cases (no cache_control) must NOT trigger req.body JSON.parse!
        if (!env.hasCacheControl) {
          expect(req._bodyParsed).toBe(false)
        }
        const fromFullParse = sessionHelper.generateSessionHash(body)
        expect(fromEnvelope).toBe(fromFullParse)
      }

      // Direct generateSessionHash(envelope) delegation also works when userId is present
      const envWithUid = scanJsonEnvelope(
        Buffer.from(
          JSON.stringify({
            metadata: { user_id: MODERN_JSON_USER_ID },
            messages: [{ role: 'user', content: 'x' }]
          })
        )
      )
      expect(sessionHelper.generateSessionHash(envWithUid)).toBe(
        '89abcdef-0123-4567-89ab-cdef01234567'
      )
    })

    it('bounds _userIdSessionCache at 1024 entries with LRU eviction', () => {
      const device = 'c'.repeat(64)
      for (let i = 0; i < 1100; i++) {
        const sid = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
        const uid = `user_${device}_account__session_${sid}`
        expect(sessionHelper._extractCachedSessionId(uid)).toBe(sid)
      }
      expect(sessionHelper._userIdSessionCache.size).toBe(1024)
      // Earliest 76 entries (0..75) were evicted; entry 76 and 1099 remain cached
      expect(
        sessionHelper._userIdSessionCache.has(
          `user_${device}_account__session_00000000-0000-4000-8000-000000000000`
        )
      ).toBe(false)
      expect(
        sessionHelper._userIdSessionCache.has(
          `user_${device}_account__session_00000000-0000-4000-8000-000000001099`
        )
      ).toBe(true)
    })
  })

  describe('4. createRelayRawBodyMiddleware Express integration & error boundaries', () => {
    it('parses byte limits, matches all relay routes, skips express.json() re-parse, and enforces 400/413 errors', async () => {
      expect(parseByteLimit('32mb')).toBe(32 * 1024 * 1024)
      expect(parseByteLimit('512kb')).toBe(512 * 1024)
      expect(parseByteLimit(2048)).toBe(2048)

      for (const p of RELAY_JSON_PATHS) {
        expect(isRelayJsonPath(p)).toBe(true)
      }
      expect(isRelayJsonPath('/admin/dashboard')).toBe(false)

      const Application = requireWithUnrefIntervals('../src/app')
      const app = express()
      app.use(createRelayRawBodyMiddleware({ limitBytes: 4096 }))
      app.use(Application.createJsonBodyMiddleware('4kb'))

      const routeSnapshots = []
      app.post('*', (req, res) => {
        routeSnapshots.push({
          path: req.path,
          hasEnvelope: Boolean(req._envelope),
          bodyParsedAtHandlerEntry: req._bodyParsed,
          rawBodyLen: req.rawBody ? req.rawBody.length : 0,
          modelFromEnvelope: req._envelope?.model || null
        })
        res.status(200).json({
          ok: true,
          envelopeModel: req._envelope?.model || null,
          bodyIsArray: Array.isArray(req.body)
        })
      })

      app.use((err, _req, res, _next) => {
        res.status(err.status || 500).json({
          error: err.message,
          type: err.type || null
        })
      })

      const server = await new Promise((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv))
      })
      const { port } = server.address()

      try {
        // 1) Multi-chunk relay POST -> envelope scanned, express.json() skipped, req._bodyParsed === false!
        const chunkA = Buffer.from('{"model":"claude-opus-5-6","stream":true,')
        const chunkB = Buffer.from('"messages":[{"role":"user","content":"chunked"}]}')
        const okRes = await sendRawHttp(port, '/api/v1/messages', {
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          chunks: [chunkA, chunkB]
        })
        expect(okRes.statusCode).toBe(200)
        expect(routeSnapshots[0]).toEqual({
          path: '/api/v1/messages',
          hasEnvelope: true,
          bodyParsedAtHandlerEntry: false,
          rawBodyLen: chunkA.length + chunkB.length,
          modelFromEnvelope: 'claude-opus-5-6'
        })

        // 2) OpenAI compact route
        const compactRes = await sendRawHttp(port, '/openai/v1/responses/compact', {
          headers: { 'Content-Type': 'application/json' },
          chunks: [Buffer.from('{"model":"gpt-5.6","input":"compact"}')]
        })
        expect(compactRes.statusCode).toBe(200)
        expect(routeSnapshots[1].bodyParsedAtHandlerEntry).toBe(false)
        expect(routeSnapshots[1].modelFromEnvelope).toBe('gpt-5.6')

        // 3) Non-relay admin route bypasses raw middleware and uses express.json()
        const adminRes = await sendRawHttp(port, '/admin/settings', {
          headers: { 'Content-Type': 'application/json' },
          chunks: [Buffer.from('{"theme":"dark"}')]
        })
        expect(adminRes.statusCode).toBe(200)
        expect(routeSnapshots[2].hasEnvelope).toBe(false)

        // 4) Empty & whitespace-only bodies -> 400
        const emptyRes = await sendRawHttp(port, '/v1/messages', {
          headers: { 'Content-Type': 'application/json' },
          chunks: []
        })
        expect(emptyRes.statusCode).toBe(400)

        const wsRes = await sendRawHttp(port, '/v1/messages', {
          headers: { 'Content-Type': 'application/json' },
          chunks: [Buffer.from('   \n\t  ')]
        })
        expect(wsRes.statusCode).toBe(400)

        // 5) Malformed JSON -> exact SyntaxError 400
        const badJsonRes = await sendRawHttp(port, '/openai/responses', {
          headers: { 'Content-Type': 'application/json' },
          chunks: [Buffer.from('{"model":"gpt-5.6","input":INVALID}')]
        })
        expect(badJsonRes.statusCode).toBe(400)
        expect(JSON.parse(badJsonRes.text).type).toBe('entity.parse.failed')

        // 6) Payload > limitBytes (4096) -> 413 on both declared Content-Length and chunked transfer
        const bigBuf = Buffer.from(JSON.stringify({ model: 'x', pad: 'a'.repeat(5000) }))
        const overflowRes = await sendRawHttp(port, '/v1/responses', {
          headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
          chunks: [bigBuf.subarray(0, 2500), bigBuf.subarray(2500)]
        })
        expect(overflowRes.statusCode).toBe(413)
      } finally {
        await new Promise((resolve) => server.close(resolve))
        try {
          require('../src/utils/cacheMonitor').stopMonitoring?.()
        } catch {
          // ignore
        }
      }
    })

    it('extractReasoningStubFromEnvelope matches extractMinimalReasoningBodyStub without full body parse', () => {
      const { extractMinimalReasoningBodyStub } = require('../src/utils/requestDetailHelper')
      const payload = buildLargeMultiTurnPayload(32 * 1024, {
        reasoning: { effort: 'xhigh', summary: 'auto' },
        reasoning_effort: 'high'
      })
      const buf = Buffer.from(JSON.stringify(payload), 'utf8')
      const env = scanJsonEnvelope(buf)
      expect(extractReasoningStubFromEnvelope(env, buf)).toEqual(
        extractMinimalReasoningBodyStub(payload)
      )
    })
  })

  describe('5. End-to-End Zero-Parse Relay & Non-Blocking Post-Stream res.end() Verification', () => {
    it('relays 256KB Claude Official & Console requests with req._bodyParsed === false, splices user_id in Buffer, and ends stream before usage accounting finishes', async () => {
      const claudeAccountService = requireWithUnrefIntervals(
        '../src/services/account/claudeAccountService'
      )
      const claudeConsoleAccountService = requireWithUnrefIntervals(
        '../src/services/account/claudeConsoleAccountService'
      )
      const unifiedClaudeScheduler = requireWithUnrefIntervals(
        '../src/services/scheduler/unifiedClaudeScheduler'
      )
      const apiKeyService = requireWithUnrefIntervals('../src/services/apiKeyService')
      const userMessageQueueService = requireWithUnrefIntervals(
        '../src/services/userMessageQueueService'
      )
      const claudeRelayConfigService = requireWithUnrefIntervals(
        '../src/services/claudeRelayConfigService'
      )
      const requestDetailService = requireWithUnrefIntervals('../src/services/requestDetailService')
      const apiRoutes = requireWithUnrefIntervals('../src/routes/api')

      const unifiedDeviceId = 'e'.repeat(64)
      const targetAccountUuid = '99999999-8888-4777-8666-555555555555'

      const spies = [
        jest.spyOn(apiKeyService, 'hasPermission').mockReturnValue(true),
        jest
          .spyOn(claudeRelayConfigService, 'isGlobalSessionBindingEnabled')
          .mockResolvedValue(false),
        jest.spyOn(userMessageQueueService, 'isEnabled').mockResolvedValue(false),
        jest.spyOn(userMessageQueueService, 'isUserMessageRequest'),
        jest.spyOn(requestDetailService, 'isCaptureEnabledFast').mockReturnValue(false),
        jest.spyOn(requestDetailService, 'isBodyPreviewEnabledFast').mockReturnValue(false),
        jest.spyOn(claudeAccountService, 'getAccount').mockResolvedValue({
          id: 'official-fast-1',
          name: 'Official Fast',
          useUnifiedUserAgent: 'false',
          useUnifiedClientId: 'true',
          unifiedClientId: unifiedDeviceId,
          extInfo: JSON.stringify({ account_uuid: targetAccountUuid })
        }),
        jest.spyOn(claudeAccountService, 'getValidAccessToken').mockResolvedValue('oat-fast-token'),
        jest.spyOn(claudeAccountService, 'isAccountOpusRateLimited').mockResolvedValue(false),
        jest.spyOn(claudeAccountService, 'isAccountOverloaded').mockResolvedValue(false),
        jest.spyOn(claudeAccountService, 'clearInternalErrors').mockResolvedValue(),
        jest.spyOn(unifiedClaudeScheduler, 'isAccountRateLimited').mockResolvedValue(false),
        jest.spyOn(claudeConsoleAccountService, 'getAccount').mockResolvedValue({
          id: 'console-fast-1',
          name: 'Console Fast',
          apiUrl: 'https://api.anthropic.com',
          apiKey: 'sk-ant-api03-fast',
          maxConcurrentTasks: 0
        }),
        jest.spyOn(claudeConsoleAccountService, '_createProxyAgent').mockReturnValue(null),
        jest.spyOn(claudeConsoleAccountService, 'isAccountRateLimited').mockResolvedValue(false),
        jest.spyOn(claudeConsoleAccountService, 'isAccountOverloaded').mockResolvedValue(false)
      ]

      let deferredUsageResolve
      const deferredUsagePromise = new Promise((r) => {
        deferredUsageResolve = r
      })
      let usageResolvedAtEnd = false
      spies.push(
        jest.spyOn(apiKeyService, 'recordUsageWithDetails').mockImplementation(async () => {
          await deferredUsagePromise
          usageResolvedAtEnd = true
          return { total: 0.05 }
        })
      )

      const selectSpy = jest.spyOn(unifiedClaudeScheduler, 'selectAccountForApiKey')
      spies.push(selectSpy)

      const capturedOutboundBuffers = []
      const httpsSpy = jest.spyOn(https, 'request').mockImplementation((_opts, onRes) => {
        const mockReq = new EventEmitter()
        mockReq.write = jest.fn((buf) => {
          capturedOutboundBuffers.push(buf)
        })
        mockReq.end = jest.fn(() => {
          const upstreamRes = new EventEmitter()
          upstreamRes.statusCode = 200
          upstreamRes.headers = { 'content-type': 'text/event-stream' }
          onRes(upstreamRes)
          process.nextTick(() => {
            upstreamRes.emit(
              'data',
              Buffer.from(
                'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-opus-5-6","usage":{"input_tokens":1024}}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":64}}\n\n'
              )
            )
            upstreamRes.emit('end')
          })
        })
        mockReq.destroy = jest.fn()
        return mockReq
      })
      spies.push(httpsSpy)

      try {
        const largeBody = buildLargeMultiTurnPayload(256 * 1024)
        const rawBuf = Buffer.from(JSON.stringify(largeBody), 'utf8')
        const env = scanJsonEnvelope(rawBuf)

        // --- A) Claude Official 256KB stream with unifiedClientId + account_uuid splicing ---
        selectSpy.mockResolvedValueOnce({
          accountId: 'official-fast-1',
          accountType: 'claude-official'
        })

        const reqOfficial = {
          method: 'POST',
          path: '/v1/messages',
          originalUrl: '/v1/messages',
          headers: { 'user-agent': 'claude-cli/2.1.92 (external, cli)' },
          apiKey: { id: 'k-fast', name: 'FastKey', permissions: 'all' }
        }
        attachLazyJsonBody(reqOfficial, rawBuf, env)

        const resOfficial = new EventEmitter()
        const resHeaders = {}
        Object.assign(resOfficial, {
          statusCode: 200,
          headersSent: false,
          destroyed: false,
          writableEnded: false,
          writable: true,
          setHeader: jest.fn((k, v) => {
            resHeaders[k.toLowerCase()] = v
          }),
          getHeader: jest.fn((k) => resHeaders[k.toLowerCase()]),
          write: jest.fn(() => true),
          end: jest.fn(function () {
            this.writableEnded = true
          })
        })

        await apiRoutes.handleMessagesRequest(reqOfficial, resOfficial)

        // Crucial proof: 256KB req.body was NEVER JSON.parse'd!
        expect(reqOfficial._bodyParsed).toBe(false)
        // Queue is disabled -> isUserMessageRequest never called!
        expect(userMessageQueueService.isUserMessageRequest).not.toHaveBeenCalled()
        // Stream ended immediately BEFORE slow recordUsageWithDetails Promise resolved!
        expect(resOfficial.writableEnded).toBe(true)
        expect(usageResolvedAtEnd).toBe(false)

        // Verify spliced outbound Buffer equals exact reference rewrite
        const sentJson = JSON.parse(capturedOutboundBuffers[0].toString('utf8'))
        const parsedSentUid = metadataUserIdHelper.parse(sentJson.metadata.user_id)
        expect(parsedSentUid.deviceId).toBe(unifiedDeviceId)
        expect(parsedSentUid.accountUuid).toBe(targetAccountUuid)
        expect(parsedSentUid.sessionId).toBe(
          requestIdentityService._internal.formatUuidFromSeed(
            'official-fast-1::89abcdef-0123-4567-89ab-cdef01234567'
          )
        )
        expect(sentJson.messages.length).toBe(largeBody.messages.length)

        // --- B) Claude Console 256KB stream: zero-copy rawBuf + res.end() BEFORE usage resolves ---
        selectSpy.mockResolvedValueOnce({
          accountId: 'console-fast-1',
          accountType: 'claude-console'
        })

        const reqConsole = {
          method: 'POST',
          path: '/v1/messages',
          originalUrl: '/v1/messages',
          headers: {},
          apiKey: { id: 'k-fast', name: 'FastKey', permissions: 'all' }
        }
        attachLazyJsonBody(reqConsole, rawBuf, env)

        let usageResolvedWhenConsoleResEnded = null
        const resConsole = new EventEmitter()
        Object.assign(resConsole, {
          statusCode: 200,
          headersSent: false,
          destroyed: false,
          writableEnded: false,
          writable: true,
          setHeader: jest.fn(),
          getHeader: jest.fn(),
          writeHead: jest.fn(function () {
            this.headersSent = true
          }),
          write: jest.fn(() => true),
          end: jest.fn(function () {
            this.writableEnded = true
            usageResolvedWhenConsoleResEnded = usageResolvedAtEnd
          })
        })

        await apiRoutes.handleMessagesRequest(reqConsole, resConsole)

        expect(reqConsole._bodyParsed).toBe(false)
        // Exact zero-copy Buffer reference forwarded to Console upstream!
        expect(capturedOutboundBuffers[1]).toBe(rawBuf)
        expect(resConsole.writableEnded).toBe(true)
        expect(usageResolvedWhenConsoleResEnded).toBe(false)
        expect(apiKeyService.recordUsageWithDetails).toHaveBeenCalledTimes(2)

        deferredUsageResolve()
        await deferredUsagePromise
      } finally {
        for (const s of spies) {
          s.mockRestore()
        }
      }
    })

    it('relays 256KB OpenAI Codex & OpenAI-Responses streams with req._bodyParsed === false and calls res.end() before slow recordUsage resolves', async () => {
      const openaiRoutes = requireWithUnrefIntervals('../src/routes/openaiRoutes')
      const unifiedOpenAIScheduler = requireWithUnrefIntervals(
        '../src/services/scheduler/unifiedOpenAIScheduler'
      )
      const openaiAccountService = requireWithUnrefIntervals(
        '../src/services/account/openaiAccountService'
      )
      const openaiResponsesAccountService = requireWithUnrefIntervals(
        '../src/services/account/openaiResponsesAccountService'
      )
      const apiKeyService = requireWithUnrefIntervals('../src/services/apiKeyService')
      const requestDetailService = requireWithUnrefIntervals('../src/services/requestDetailService')
      const ProxyHelper = requireWithUnrefIntervals('../src/utils/proxyHelper')

      let releaseSlowRedisUsage
      const slowRedisUsageGate = new Promise((r) => {
        releaseSlowRedisUsage = r
      })
      let usageFinished = false

      const spies = [
        jest.spyOn(apiKeyService, 'hasPermission').mockReturnValue(true),
        jest.spyOn(apiKeyService, 'recordUsage').mockImplementation(async () => {
          await slowRedisUsageGate
          usageFinished = true
          return { realCost: 0.01, ratedCost: 0.01 }
        }),
        jest.spyOn(requestDetailService, 'isCaptureEnabledFast').mockReturnValue(false),
        jest.spyOn(requestDetailService, 'isBodyPreviewEnabledFast').mockReturnValue(false),
        jest.spyOn(ProxyHelper, 'createProxyAgent').mockReturnValue(null),
        jest.spyOn(unifiedOpenAIScheduler, 'isAccountRateLimited').mockResolvedValue(false),
        jest.spyOn(openaiAccountService, 'getAccount').mockResolvedValue({
          id: 'codex-fast-1',
          name: 'Codex Fast',
          accessToken: 'enc',
          accountId: 'chatgpt-fast-1'
        }),
        jest.spyOn(openaiAccountService, 'isTokenExpired').mockReturnValue(false),
        jest.spyOn(openaiAccountService, 'decrypt').mockReturnValue('oauth-fast-token'),
        jest.spyOn(openaiResponsesAccountService, 'getAccount').mockResolvedValue({
          id: 'oai-resp-fast-1',
          name: 'Responses Fast',
          apiKey: 'sk-resp-fast',
          baseApi: 'https://api.openai.com/v1',
          dailyQuota: '0'
        }),
        jest.spyOn(openaiResponsesAccountService, 'updateAccount').mockResolvedValue(),
        jest.spyOn(openaiResponsesAccountService, 'updateAccountUsage').mockResolvedValue()
      ]

      const selectSpy = jest.spyOn(unifiedOpenAIScheduler, 'selectAccountForApiKey')
      spies.push(selectSpy)

      const outboundBuffers = []
      let streamEndCompleteResolve
      let streamEndPromise = new Promise((r) => {
        streamEndCompleteResolve = r
      })

      const httpsSpy = jest.spyOn(https, 'request').mockImplementation((_opts, onRes) => {
        const mockReq = new EventEmitter()
        mockReq.write = jest.fn((buf) => {
          outboundBuffers.push(buf)
        })
        mockReq.end = jest.fn(() => {
          const upstreamRes = new EventEmitter()
          upstreamRes.statusCode = 200
          upstreamRes.headers = { 'content-type': 'text/event-stream' }
          upstreamRes.destroy = jest.fn()
          onRes(upstreamRes)
          setImmediate(() => {
            upstreamRes.emit(
              'data',
              Buffer.from(
                'data: {"type":"response.completed","response":{"model":"gpt-5.6","usage":{"input_tokens":500,"output_tokens":50,"total_tokens":550}}}\n\n'
              )
            )
            upstreamRes.emit('end')
            streamEndCompleteResolve()
          })
        })
        mockReq.destroy = jest.fn()
        return mockReq
      })
      spies.push(httpsSpy)

      try {
        const codexDoc = {
          model: 'gpt-5.6',
          service_tier: 'priority',
          session_id: 'codex-sess-fast',
          input: [{ role: 'user', content: 'x'.repeat(260 * 1024) }]
        }
        const rawCodexBuf = Buffer.from(JSON.stringify(codexDoc), 'utf8')
        const codexEnv = scanJsonEnvelope(rawCodexBuf)

        // --- A) Codex OAuth stream (splices "store":false, without JSON.parse/stringify) ---
        selectSpy.mockResolvedValueOnce({ accountId: 'codex-fast-1', accountType: 'openai' })

        const reqCodex = Object.assign(new EventEmitter(), {
          method: 'POST',
          path: '/v1/responses',
          originalUrl: '/openai/v1/responses',
          headers: {},
          apiKey: { id: 'k-oai-fast', permissions: ['openai'] }
        })
        attachLazyJsonBody(reqCodex, rawCodexBuf, codexEnv)

        let usageDoneAtCodexResEnd = null
        const resCodex = Object.assign(new EventEmitter(), {
          statusCode: 200,
          destroyed: false,
          writableEnded: false,
          status: jest.fn(function (c) {
            this.statusCode = c
            return this
          }),
          setHeader: jest.fn(),
          flushHeaders: jest.fn(),
          write: jest.fn(() => true),
          end: jest.fn(function () {
            this.writableEnded = true
            usageDoneAtCodexResEnd = usageFinished
          })
        })

        await openaiRoutes.handleResponses(reqCodex, resCodex)
        await streamEndPromise

        expect(reqCodex._bodyParsed).toBe(false)
        expect(resCodex.writableEnded).toBe(true)
        // res.end() happened BEFORE slow recordUsage finished!
        expect(usageDoneAtCodexResEnd).toBe(false)
        expect(outboundBuffers[0].length).toBe(rawCodexBuf.length + 14)
        expect(outboundBuffers[0].subarray(0, 16).toString('utf8')).toBe('{"store":false,"')

        // --- B) OpenAI-Responses stream (zero-copy rawBuf + non-blocking res.end()) ---
        streamEndPromise = new Promise((r) => {
          streamEndCompleteResolve = r
        })
        selectSpy.mockResolvedValueOnce({
          accountId: 'oai-resp-fast-1',
          accountType: 'openai-responses'
        })

        const rawRespBuf = Buffer.from(
          JSON.stringify({
            model: 'gpt-5.6',
            stream: true,
            service_tier: 'priority',
            prompt_cache_key: 'pck-fast',
            input: [{ role: 'user', content: 'y'.repeat(260 * 1024) }]
          }),
          'utf8'
        )
        const respEnv = scanJsonEnvelope(rawRespBuf)
        const reqResp = Object.assign(new EventEmitter(), {
          method: 'POST',
          path: '/v1/responses',
          originalUrl: '/openai/v1/responses',
          headers: {},
          apiKey: { id: 'k-oai-fast', permissions: ['openai'] }
        })
        attachLazyJsonBody(reqResp, rawRespBuf, respEnv)

        let usageDoneAtRespResEnd = null
        const resResp = Object.assign(new EventEmitter(), {
          statusCode: 200,
          destroyed: false,
          writableEnded: false,
          status: jest.fn(function (c) {
            this.statusCode = c
            return this
          }),
          setHeader: jest.fn(),
          flushHeaders: jest.fn(),
          write: jest.fn(() => true),
          end: jest.fn(function () {
            this.writableEnded = true
            usageDoneAtRespResEnd = usageFinished
          })
        })

        await openaiRoutes.handleResponses(reqResp, resResp)
        await streamEndPromise

        expect(reqResp._bodyParsed).toBe(false)
        expect(outboundBuffers[1]).toBe(rawRespBuf)
        expect(resResp.writableEnded).toBe(true)
        expect(usageDoneAtRespResEnd).toBe(false)
        expect(apiKeyService.recordUsage).toHaveBeenCalledTimes(2)

        releaseSlowRedisUsage()
        await slowRedisUsageGate
      } finally {
        for (const s of spies) {
          s.mockRestore()
        }
      }
    })
  })
})
