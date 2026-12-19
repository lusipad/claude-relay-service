// Exercise the real HTTP stack against a private Redis instance and local SSE upstream.
// Run from either checkout with the same script. No external API calls or persistent keys.
const assert = require('node:assert/strict')
const { startRedis } = require('./bench-redis')
const { randomBytes, randomUUID } = require('node:crypto')
const { once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const fromRoot = createRequire(path.resolve('package.json'))
const mode = process.argv[2] || 'claude'
const rounds = Number(process.env.REQUESTS || 200)
const warmup = Number(process.env.WARMUP || 30)
const concurrency = Number(process.env.CONCURRENCY || 8)
const accounts = Number(process.env.ACCOUNTS || 32)
const bytes = Number(process.env.PROMPT_BYTES || 8192)
const sticky = process.env.STICKY === '1'
const claude = mode === 'claude'
assert(['claude', 'codex'].includes(mode))
assert(
  [rounds, warmup, concurrency, accounts, bytes].every((n) => Number.isSafeInteger(n) && n > 0)
)
const model = claude ? 'claude-sonnet-4-5-20250929' : 'gpt-5.1-codex'
const route = claude ? '/api/v1/messages' : '/openai/v1/responses'
const input = 'x'.repeat(bytes)
const body = () => {
  const text = (sticky ? 'shared' : randomUUID()) + input
  return JSON.stringify(
    claude
      ? {
          model,
          max_tokens: 64,
          stream: true,
          messages: [{ role: 'user', content: text }]
        }
      : {
          model,
          stream: true,
          input: [{ role: 'user', content: text }]
        }
  )
}
const usage = { input_tokens: 20, output_tokens: 5 }
const events = claude
  ? [
      {
        type: 'message_start',
        message: {
          id: 'msg_bench',
          role: 'assistant',
          type: 'message',
          model,
          content: [],
          usage: { input_tokens: 20, output_tokens: 0 }
        }
      },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' }
    ]
  : [
      { type: 'response.output_text.delta', delta: 'pong' },
      {
        type: 'response.completed',
        response: { id: 'resp_bench', model, usage: { ...usage, total_tokens: 25 } }
      }
    ]
const response = events
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join('')
let forwarded = 0
const upstream = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    if (!req.url.endsWith(claude ? '/messages' : '/responses')) {
      res.writeHead(400).end('Unexpected path')
      return
    }
    forwarded++
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(response)
  })
})
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

async function main() {
  const { client, stop } = await startRedis()
  process.on('SIGINT', () => process.exit(130))
  process.on('SIGTERM', () => process.exit(143))
  let server
  try {
    const endpoint = await listen(upstream)
    Object.assign(process.env, {
      LOG_LEVEL: 'error',
      NODE_ENV: 'test',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      ENCRYPTION_KEY: randomBytes(16).toString('hex'),
      JWT_SECRET: randomBytes(24).toString('hex')
    })
    const redis = fromRoot('./src/models/redis')
    redis.connect = async () => {
      redis.client = client
      redis.isConnected = true
    }
    const pricing = fromRoot('./src/services/pricingService')
    pricing.initialize = async () => {
      pricing.pricingData = JSON.parse(fs.readFileSync(pricing.fallbackFile, 'utf8'))
    }
    const Application = fromRoot('./src/app')
    const application = new Application()
    application.initializeAdmin = async () => {}
    await application.initialize()
    const accountService = fromRoot(
      `./src/services/account/${
        claude ? 'claudeConsoleAccountService' : 'openaiResponsesAccountService'
      }`
    )
    const ids = []
    for (let i = 0; i < accounts; i++) {
      const account = await accountService.createAccount({
        name: `benchmark-${i}`,
        apiUrl: endpoint,
        baseApi: endpoint,
        apiKey: 'sk-benchmark-only'
      })
      ids.push(account.id)
    }
    const { apiKey, id } = await fromRoot('./src/services/apiKeyService').generateApiKey({
      name: 'bench',
      permissions: [claude ? 'claude' : 'openai'],
      rateLimitWindow: 1,
      rateLimitRequests: 1000000,
      dailyCostLimit: 100000,
      totalCostLimit: 100000
    })
    server = http.createServer(application.app)
    const base = await listen(server)
    const url = base + route
    const request = async () => {
      const start = performance.now()
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }
      if (!claude) {
        headers.session_id = sticky ? 'shared' : randomUUID()
      }
      const result = await fetch(url, {
        method: 'POST',
        headers,
        body: body(),
        signal: AbortSignal.timeout(15000)
      })
      const data = await result.text()
      if (!result.ok || !data.includes('pong') || !data.includes(events.at(-1).type)) {
        throw new Error(`Bad ${mode} response ${result.status}: ${data.slice(0, 300)}`)
      }
      return performance.now() - start
    }
    const run = async (count) => {
      let cursor = 0
      const times = []
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (cursor++ < count) {
            times.push(await request())
          }
        })
      )
      return times
    }
    const profile = process.env.PROFILE_REDIS === '1'
    let commands = 0
    let profileActive = false
    const settled = async (count) => {
      assert.equal(forwarded, count, 'unexpected forwarded request count')
      for (let i = 0; i < 150; i++) {
        const stats = await client.hgetall(`usage:${id}`)
        if (profileActive) {
          commands--
        }
        if (Number(stats.totalRequests) === count) {
          assert.equal(Number(stats.totalInputTokens), 20 * count)
          assert.equal(Number(stats.totalOutputTokens), 5 * count)
          const totals = await Promise.all(
            ids.map((accountId) => client.hget(`account_usage:${accountId}`, 'totalRequests'))
          )
          if (profileActive) {
            commands -= ids.length
          }
          if (totals.reduce((sum, n) => sum + Number(n), 0) === count) {
            return
          }
        }
        await delay(20)
      }
      throw new Error(`Inconsistent usage counters for API key or account pool. Expected ${count}`)
    }
    await run(warmup)
    await settled(warmup)
    // Count commands sent from Node, including pipeline members. Exclude verification queries.
    // Commands inside Lua run in Redis and do not cross the network.
    const dispatch = client.sendCommand
    if (profile) {
      profileActive = true
      client.sendCommand = function (...args) {
        commands++
        return dispatch.apply(this, args)
      }
    }
    const cpuStart = profile && process.cpuUsage()
    const start = performance.now()
    const times = await run(rounds)
    await settled(rounds + warmup)
    const elapsed = performance.now() - start
    const cpu = profile && process.cpuUsage(cpuStart)
    // Detached billing publications and rate-limit updates may finish after the response.
    // Keep Redis alive for them outside the timed interval. Legacy Responses pools did
    // not populate token limits, so make the stricter check explicit for this version.
    if (profile) {
      client.sendCommand = dispatch
    }
    if (process.env.VERIFY_RATE_LIMIT === '1') {
      const expected = 25 * (rounds + warmup)
      const key = `rate_limit:tokens:${id}`
      for (let i = 0; i < 150 && Number(await client.get(key)) < expected; i++) {
        await delay(20)
      }
      assert.equal(Number(await client.get(key)), expected, 'wrong rate limit token total')
    }
    await delay(150)
    await client.ping()
    times.sort((a, b) => a - b)
    const p = (n) => Number(times[Math.ceil(n * times.length) - 1].toFixed(2))
    console.log(
      JSON.stringify({
        mode,
        accounts,
        sticky,
        bytes,
        concurrency,
        warmup,
        requests: times.length,
        rps: Number(((1000 * rounds) / elapsed).toFixed(2)),
        p50_ms: p(0.5),
        p95_ms: p(0.95),
        ...(profile
          ? {
              redis_client_commands_per_request: commands / rounds,
              node_cpu_ms_per_request: (cpu.user + cpu.system) / 1000 / rounds
            }
          : {}),
        verified: true
      })
    )
  } finally {
    server?.close()
    upstream.close()
    await stop()
  }
}

// The application installs recurring cache and queue timers.
main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
