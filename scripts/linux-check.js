// Native installer preflight and readiness. Do not evaluate .env as shell code.
const fs = require('node:fs')
const net = require('node:net')
const { setTimeout: delay } = require('node:timers/promises')
const Redis = require('ioredis')
const config = require('../config/config')

const { host, port } = config.server
const address = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host
const base = `http://${address.includes(':') ? `[${address}]` : address}:${port}`

async function preflight() {
  if (fs.existsSync('.env')) {
    const { jwtSecret, encryptionKey } = config.security
    if ([jwtSecret, encryptionKey].some((v) => !v || /^(your-.*-here|CHANGE-THIS-.*)$/i.test(v))) {
      throw new Error('请在 .env 中设置独立的 JWT_SECRET 和 ENCRYPTION_KEY。升级时使用旧密钥。')
    }
  } else if (process.env.JWT_SECRET || process.env.ENCRYPTION_KEY) {
    throw new Error(
      '检测到外部密钥。请先将现有密钥和 Redis 设置写入本地 .env 再运行安装，以便后续重启使用同一配置。'
    )
  }
  const options = config.redis
  const client = new Redis({
    host: options.host,
    port: options.port,
    db: options.db,
    password: options.password || undefined,
    tls: options.enableTLS ? {} : undefined,
    connectTimeout: 5000,
    commandTimeout: 5000,
    lazyConnect: true,
    retryStrategy: () => null
  })
  client.on('error', () => {})
  try {
    await client.connect()
    await client.ping()
    if (!fs.existsSync('data/init.json') && (await client.dbsize()) > 0) {
      throw new Error(
        '全新安装须使用空的 Redis 数据库。请在 .env 另选 REDIS_DB，或恢复旧部署的 data/init.json 和原始配置。'
      )
    }
  } finally {
    client.disconnect()
  }
}

async function checkPort() {
  const listener = net.createServer()
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(port, host, () => listener.close(resolve))
  })
}

async function health() {
  for (let i = 0; i < 90; i++) {
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) })
      const payload = await response.json()
      if (
        response.ok &&
        payload.service === 'claude-relay-service' &&
        payload.components?.redis?.status === 'healthy'
      ) {
        console.log(`服务已就绪。管理入口 ${base}/admin-next/login`)
        return
      }
    } catch {
      // Initial pricing sync and database initialization may take a few seconds.
    }
    await delay(1000)
  }
  throw new Error('服务未就绪，请检查 logs/service-error.log 和 logs/service.log。')
}

async function run() {
  switch (process.argv[2]) {
    case 'preflight':
      return preflight()
    case 'port':
      return checkPort()
    case 'health':
      return health()
    default:
      throw new Error('Unknown installer check')
  }
}
run().catch((error) => {
  if (process.argv[2] === 'preflight') {
    console.error('请检查 Redis 是否已启动以及 .env 中的连接配置。')
  }
  console.error(error.message)
  process.exitCode = 1
})
