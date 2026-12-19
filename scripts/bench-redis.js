// Private, disposable Redis for tests and benchmarks. Never use application credentials or DBs.
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { once } = require('node:events')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const Redis = require('ioredis')

async function startRedis() {
  const host = '127.0.0.1'
  const probe = net.createServer()
  probe.listen(0, host)
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  const password = randomBytes(32).toString('hex')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'))
  const child = spawn(
    process.env.REDIS_SERVER_BIN || 'redis-server',
    [
      '--bind',
      host,
      '--port',
      String(port),
      '--requirepass',
      password,
      '--save',
      '',
      '--appendonly',
      'no',
      '--dir',
      dir
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )
  let client
  const kill = () => child.kill()
  process.on('exit', kill)
  async function stop() {
    process.removeListener('exit', kill)
    client?.disconnect()
    if (child.pid && child.exitCode === null && !child.signalCode) {
      const done = once(child, 'exit')
      kill()
      await done
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
  try {
    await new Promise((resolve, reject) => {
      let output = ''
      const timeout = setTimeout(() => reject(new Error('Redis startup timed out')), 10000)
      const finish = (error) => {
        clearTimeout(timeout)
        if (error) {
          reject(error)
        } else {
          resolve()
        }
      }
      child.once('error', finish)
      child.once('exit', (code) => finish(new Error(`Redis exited: ${code} ${output}`)))
      child.stdout.on('data', (data) => {
        output = (output + data).slice(-4096)
        if (output.includes('Ready to accept connections')) {
          finish()
        }
      })
    })
    client = new Redis({ host, port, password, lazyConnect: true, retryStrategy: () => null })
    await client.connect()
    await client.ping()
    return { client, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
module.exports = { startRedis }
