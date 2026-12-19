// Compare two private Redis databases with the clock fixed to a single reporting period.
const assert = require('node:assert/strict')
const { startRedis } = require('./bench-redis')
const path = require('node:path')
assert(process.argv[2], 'Pass the absolute or relative path to an installed upstream checkout')
const original = require(path.resolve(process.argv[2], 'src/models/redis'))
const revised = require('../src/models/redis')
async function main() {
  assert.notStrictEqual(original, revised, 'Choose a separate upstream directory')
  const a = await startRedis()
  let b
  const RealDate = Date
  try {
    b = await startRedis()
    const now = Date.parse('2026-12-13T14:12:11Z')
    global.Date = class extends RealDate {
      constructor(...args) {
        super(...(args.length ? args : [now]))
      }
      static now() {
        return now
      }
    }
    for (const [db, instance] of [
      [original, a],
      [revised, b]
    ]) {
      db.client = instance.client
      db.isConnected = true
      for (const [i, params] of [
        [0, [55, 20, 5, 12, 18, 4, 8, true, 1.2312345, 2.46249]],
        [1, [17, 0, 0, 0, 0, 0, 0, false, 0, 0]],
        [2, [30, 11, 19, 0, 0, 0, 0, false, 0.01, 0.005]],
        [3, [24, 10, 14, 0, 0, 0, 0, true, 0, 0]]
      ]) {
        const [tokens, input, out, create, read, e5, e1, long, cost, rated] = params
        const model = i % 2 === 0 ? 'claude-sonnet-4-6' : 'gpt-5.1-codex'
        await db.incrementTokenUsage(
          'key',
          tokens,
          input,
          out,
          create,
          read,
          model,
          e5,
          e1,
          long,
          cost,
          rated
        )
        await db.incrementAccountUsage(
          'account',
          tokens,
          input,
          out,
          create,
          read,
          e5,
          e1,
          model,
          long
        )
      }
    }
    global.Date = RealDate
    const keys = (await a.client.keys('*')).sort()
    assert.deepEqual((await b.client.keys('*')).sort(), keys)
    let total = 0
    for (const key of keys) {
      const type = await a.client.type(key)
      const read = async (c) =>
        type === 'set' ? (await c.smembers(key)).sort() : await c.hgetall(key)
      const [expected, actual, ttl, oldTTL] = await Promise.all([
        read(a.client),
        read(b.client),
        b.client.ttl(key),
        a.client.ttl(key)
      ])
      assert.deepEqual(actual, expected, key)
      total += Object.keys(actual).length
      assert(
        ttl < 0 || oldTTL < 0 ? ttl === oldTTL : Math.abs(ttl - oldTTL) <= 2,
        `${key} TTL ${ttl} vs ${oldTTL}`
      )
    }
    console.log('identical usage keys', keys.length, 'fields and members', total)
  } finally {
    global.Date = RealDate
    await Promise.all([a.stop(), b?.stop()])
  }
}
main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
