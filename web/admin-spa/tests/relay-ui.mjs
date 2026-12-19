// Run with "npm run build && node tests/relay-ui.mjs". All HTTP traffic is mocked.
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { gzipSync } from 'node:zlib'
import { chromium } from 'playwright'

// With --measure [web/admin-spa directory], profile initial loads without editing accounts.
const measure = process.argv[2] === '--measure'
const root = measure && process.argv[3] ? path.resolve(process.argv[3]) : process.cwd()
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
page.setDefaultTimeout(15000)
const calls = []
const errors = []
const writes = []
const accounts = ['claude', 'claude-console', 'openai', 'openai-responses'].map(
  (kind) => '/admin/' + kind + '-accounts'
)
const unsupported = /gemini|bedrock|droid|grok|ccr|azure|antigravity/i

page.on('pageerror', (e) => errors.push(e.message))
await page.addInitScript(() => localStorage.setItem('authToken', 'mock-admin'))
await page.route('**/*', async (route) => {
  const { origin, pathname } = new URL(route.request().url())
  if (origin !== 'http://localhost') return route.abort()
  calls.push(pathname)
  if (pathname.startsWith('/admin-next/')) {
    const file = pathname.startsWith('/admin-next/assets/')
      ? pathname.split('/').pop()
      : 'index.html'
    const folder = file === 'index.html' ? 'dist' : 'dist/assets'
    return route.fulfill({ path: path.join(root, folder, file) })
  }
  let data = []
  if (route.request().method() === 'POST')
    writes.push({ pathname, data: route.request().postDataJSON() })
  if (accounts.includes(pathname)) {
    const platform = pathname.slice(7, -9)
    data = [
      {
        id: platform,
        name: 'demo-' + platform,
        isActive: true,
        status: 'active',
        accountType: 'shared',
        schedulable: true
      }
    ]
  }
  if (pathname.startsWith('/admin/accounts/balance/platform/')) {
    const accountId = pathname.split('/').pop()
    data = [
      { success: true, data: { accountId, source: 'local', statistics: { dailyCost: 2.25 } } }
    ]
  }
  if (pathname === '/apiStats/models') {
    data = { claude: [{ value: 'claude-mock', label: 'Claude Mock' }] }
  }
  if (pathname === '/admin/account-groups') {
    data = ['claude', 'openai', 'gemini'].map((platform) => ({
      id: platform,
      name: platform,
      platform
    }))
  }
  return route.fulfill({ json: { success: true, user: { username: 'mock' }, data } })
})

const open = async (view) => {
  calls.length = 0
  await page.goto('http://localhost/admin-next/' + view)
  if (view === 'accounts') await page.getByText('demo-claude-console').first().waitFor()
  if (view === 'api-keys') await page.getByRole('button', { name: '创建新 Key' }).waitFor()
  if (view === 'api-stats') await page.getByRole('button', { name: '使用教程' }).waitFor()
  await page.waitForLoadState('networkidle')
  assert.deepEqual(errors, [])
}
const assertSupportedOnly = async () => {
  assert.doesNotMatch(await page.locator('body').innerText(), unsupported)
  assert.deepEqual(
    calls.filter((url) => unsupported.test(url)),
    []
  )
  assert.deepEqual(errors, [])
}

async function measurePages() {
  for (const view of ['accounts', 'api-keys', 'api-stats']) {
    await open(view)
    await page.waitForTimeout(1000)
    const js = [...new Set(calls.filter((url) => url.endsWith('.js')))]
    const data = js.map((url) =>
      fs.readFileSync(path.join(root, 'dist/assets', path.basename(url)))
    )
    const sizes = {
      view,
      js: js.length,
      bytes: data.reduce((sum, buf) => sum + buf.length, 0),
      gzip: data.reduce((sum, buf) => sum + gzipSync(buf).length, 0),
      apiCalls: calls.filter((url) => !url.startsWith('/admin-next/'))
    }
    process.stdout.write(JSON.stringify(sizes) + '\n')
  }
}

async function smokeTest() {
  await open('accounts')
  await page.getByText('今日成本 $2.25').first().waitFor()
  assert.deepEqual(calls.filter((url) => url.endsWith('-accounts')).sort(), accounts.slice().sort())
  assert.ok(!calls.includes('/apiStats/models'))
  assert.equal(calls.filter((url) => url.startsWith('/admin/accounts/balance/platform/')).length, 4)
  assert.ok(!calls.some((url) => /^\/admin\/accounts\/[^/]+\/balance$/.test(url)))
  await page
    .locator('tr')
    .filter({ hasText: 'demo-claude-console' })
    .locator('button[title="编辑账户"]')
    .first()
    .click()
  await page.getByRole('heading', { name: '编辑账户' }).waitFor()
  assert.equal(
    await page.getByPlaceholder('为账户设置一个易识别的名称').inputValue(),
    'demo-claude-console'
  )
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await assertSupportedOnly()
  await page.getByRole('button', { name: '添加账户' }).click()
  await page.locator('input[value="claude"]').waitFor({ state: 'attached' })
  await assertSupportedOnly()
  await page.locator('label:has(input[value="claude-console"])').click()
  await page.getByText('Claude Mock', { exact: true }).first().waitFor()
  await page.getByRole('heading', { name: 'OpenAI', exact: true }).click()
  await page.locator('input[value="openai"]').waitFor({ state: 'attached' })
  await page.locator('label:has(input[value="openai-responses"])').click()
  await assertSupportedOnly()

  await page.getByPlaceholder('为账户设置一个易识别的名称').fill('local-mock')
  await page
    .getByPlaceholder('https://api.example.com/v1', { exact: true })
    .fill('https://example.invalid/v1')
  await page.getByPlaceholder('sk-xxxxxxxxxxxx').fill('mock')
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await page.getByText('账户创建成功').first().waitFor()
  assert.equal(writes[0].pathname, '/admin/openai-responses-accounts')
  assert.equal(writes[0].data.name, 'local-mock')

  await open('api-keys')
  assert.ok(!calls.some((url) => accounts.includes(url) || url.includes('excel-export')))
  await page.getByRole('button', { name: '创建新 Key' }).click()
  await page.waitForLoadState('networkidle')
  await page.getByText('Claude', { exact: true }).first().waitFor()
  await assertSupportedOnly()
  for (const url of accounts) assert.equal(calls.filter((path) => path === url).length, 1)

  await open('api-stats')
  await page.getByRole('button', { name: '使用教程' }).click()
  await page.getByRole('button', { name: 'Codex' }).click()
  await page.getByRole('button', { name: 'Claude Code' }).click()
  await assertSupportedOnly()
  console.log('Admin SPA smoke test passed')
}

try {
  if (measure) await measurePages()
  else await smokeTest()
} catch (error) {
  console.error({ calls, errors, text: (await page.locator('body').innerText()).slice(-1200) })
  throw error
} finally {
  await browser.close()
}
