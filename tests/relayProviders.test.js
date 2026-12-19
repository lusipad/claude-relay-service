const { startRedis } = require('../scripts/bench-redis')
const request = require('supertest')
const describeRedis = process.env.REDIS_SERVER_BIN ? describe : describe.skip

describeRedis('HTTP service boundaries on a clean installation', () => {
  let server, instance, redis, service
  beforeAll(async () => {
    instance = await startRedis()
    redis = require('../src/models/redis')
    redis.connect = async () => {
      redis.client = instance.client
      redis.isConnected = true
    }
    const pricing = require('../src/services/pricingService')
    pricing.initialize = async () => {
      pricing.pricingData = {}
    }
    const Application = require('../src/app')
    const application = new Application()
    application.initializeAdmin = async () => {}
    await application.initialize()
    server = application.app
    service = require('../src/services/apiKeyService')
  }, 30000)
  afterAll(async () => {
    if (redis) {
      redis.isConnected = false
      redis.client = null
    }
    await instance?.stop()
  })

  if (
    require('node:fs').existsSync(
      require('node:path').resolve(__dirname, '../web/admin-spa/dist/index.html')
    )
  ) {
    test('SPA root redirects only once and missing assets return 404', async () => {
      await request(server).get('/admin-next').expect(301).expect('Location', '/admin-next/')
      for (const url of ['/admin-next/', '/admin-next/login', '/admin-next/api-stats']) {
        await request(server)
          .get(url)
          .expect('Content-Type', /html/)
          .expect('Cache-Control', /no-cache/)
          .expect(200)
      }
      await request(server).get('/admin-next/assets/absent.js').expect(404)
    })
  }

  test('removed services do not have a relay or admin endpoint', async () => {
    for (const path of [
      '/gemini/v1/models',
      '/openai/gemini/v1/chat/completions',
      '/antigravity/api/v1/messages',
      '/gemini-cli/api/v1/messages',
      '/droid/v1/messages',
      '/grok/v1/responses',
      '/azure/v1/responses',
      '/openai/v1/images/generations',
      '/apiStats/api-key/test-gemini'
    ]) {
      await request(server).post(path).send({}).expect(404)
    }
    for (const name of [
      'bedrock',
      'ccr',
      'gemini',
      'gemini-api',
      'grok',
      'droid',
      'azure-openai'
    ]) {
      await request(server)
        .get('/admin/' + name + '-accounts')
        .expect(404)
    }
    const models = (await request(server).get('/apiStats/models').expect(200)).body.data
    expect(Object.keys(models.platforms).sort()).toEqual([
      'claude',
      'claude-console',
      'openai',
      'openai-responses'
    ])
    expect(require('../src/validators/clientValidator').getSupportedClients().sort()).toEqual([
      'claude_code',
      'codex_cli'
    ])
  })
  test('new aliases require authentication and cannot cross provider permissions', async () => {
    for (const path of [
      '/api/v1/messages',
      '/claude/v1/messages',
      '/api/v1/responses',
      '/openai/responses',
      '/openai/v1/responses/compact'
    ]) {
      await request(server).post(path).send({}).expect(401)
    }
    const claude = await service.generateApiKey({ name: 'claude', permissions: ['claude'] })
    const codex = await service.generateApiKey({ name: 'codex', permissions: ['openai'] })
    await request(server)
      .post('/api/v1/responses')
      .set('x-api-key', claude.apiKey)
      .send({ model: 'gpt-5.1-codex' })
      .expect(403)
    await request(server)
      .post('/api/v1/messages')
      .set('x-api-key', codex.apiKey)
      .send({ model: 'claude-sonnet-4-6' })
      .expect(403)
    const catalog = await request(server)
      .get('/openai/v1/models')
      .set('x-api-key', codex.apiKey)
      .expect(200)
    expect(catalog.body.data.length).toBeGreaterThan(0)
    expect(catalog.body.data.every((item) => item.owned_by === 'openai')).toBe(true)
    await instance.client.hset('apikey:' + codex.id, 'isActive', 'false')
    await request(server).get('/openai/v1/models').set('x-api-key', codex.apiKey).expect(401)
  })
  test('bindings projection omits removed keys and includes console and Responses assignments', async () => {
    const key = await service.generateApiKey({
      name: 'assigned',
      claudeConsoleAccountId: 'console-id',
      openaiAccountId: 'responses:resp-id'
    })
    const bindings = await service.getAllApiKeysLite()
    expect(bindings).toEqual([
      expect.objectContaining({
        id: key.id,
        claudeConsoleAccountId: 'console-id',
        openaiAccountId: 'responses:resp-id'
      })
    ])
    expect(bindings[0].apiKey).toBeUndefined()
    await instance.client.hset('apikey:' + key.id, 'isDeleted', 'true')
    expect(await service.getAllApiKeysLite()).toEqual([])
  })
})
