/**
 * 冒烟：把宿主半边**真跑起来**（假 ctx + 真代理 + 真账号），打一条最小请求。
 * 目的：验证「代理 → 选号 → 换 key → 上游 SSE → 原样回吐」这条链是真的通，
 *      而不是只有单元测试通过。
 *
 * 跑法：node smoke.mjs
 * 注意：会真发一次极小的请求（花不到 1 分钱）；密钥只进临时目录，跑完即删。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir()
const credPath = path.join(HOME, '.dsh', '.credentials.yaml')

function keyOf(name) {
  if (process.env[name]) return process.env[name]
  let text = ''
  try { text = fs.readFileSync(credPath, 'utf8') } catch { return undefined }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s{0,4}([A-Z][A-Z0-9_]{3,})\s*:\s*(.+?)\s*$/)
    if (m && m[1] === name) return m[2].replace(/^["']|["']$/g, '')
  }
  return undefined
}

const k1 = keyOf('OPENCODE_GO_API_KEY')
const k2 = keyOf('OPENCODE_GO_API_KEY_002')
if (!k1) { console.log('SKIP: 没有找到 OPENCODE_GO_API_KEY'); process.exit(0) }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-smoke-'))
const PORT = 18766

fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify({
  version: 1,
  order: k2 ? ['a1', 'a2'] : ['a1'],
  accounts: {
    a1: { id: 'a1', label: '号1', key: k1, enabled: true, threshold: { rolling: 95, weekly: 95, monthly: 95 }, addedAt: Date.now(), note: '' },
    ...(k2 ? { a2: { id: 'a2', label: '号2', key: k2, enabled: true, threshold: { rolling: 95, weekly: 95, monthly: 95 }, addedAt: Date.now(), note: '' } } : {}),
  },
}, null, 2))

const logs = []
const ctx = {
  logger: { info: (m) => logs.push(`I ${m}`), warn: (m) => logs.push(`W ${m}`), debug: () => {} },
  on: () => () => {},
  webServer: { register: () => () => {} },
  get: () => undefined,
}

const { apply } = await import('./lib/index.js')
const dispose = apply(ctx, {
  providerId: 'opencode-pool',
  port: PORT,
  dataDir: tmp,
  probeIntervalMs: 60_000,
})

const base = `http://127.0.0.1:${PORT}`

async function waitHealth() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`${base}/health`)
      if (r.ok) return await r.json()
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('代理没起来')
}

try {
  const health = await waitHealth()
  console.log('健康检查：', JSON.stringify(health))

  // 等第一轮探测落地（真正判断"号1 能不能用"）
  await new Promise((r) => setTimeout(r, 2500))
  const h2 = await (await fetch(`${base}/health`)).json()
  console.log('探测后：', JSON.stringify({ active: h2.active, ready: h2.ready }))

  console.log('\n--- 非流式请求 ---')
  const r1 = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-session': 'smoke-session' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: '只回复两个字：收到' }],
      max_tokens: 32,
      stream: false,
    }),
    signal: AbortSignal.timeout(120_000),
  })
  const t1 = await r1.text()
  console.log('HTTP', r1.status, '| pinned=', r1.headers.get('x-opencode-pool-pinned'))
  console.log('body:', t1.slice(0, 300))

  console.log('\n--- 流式请求 ---')
  const r2 = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-session': 'smoke-session' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: '数到三' }],
      max_tokens: 32,
      stream: true,
    }),
    signal: AbortSignal.timeout(120_000),
  })
  console.log('HTTP', r2.status, 'content-type=', r2.headers.get('content-type'))
  const reader = r2.body.getReader()
  const dec = new TextDecoder()
  let sse = ''
  for (let i = 0; i < 40; i += 1) {
    const { done, value } = await reader.read()
    if (done) break
    sse += dec.decode(value, { stream: true })
    if (sse.length > 1200) break
  }
  try { await reader.cancel() } catch { /* ignore */ }
  console.log('SSE 前 600 字：', sse.slice(0, 600).replace(/\n/g, '\\n'))

  console.log('\n--- 模型列表 ---')
  const r3 = await fetch(`${base}/v1/models`)
  const j3 = await r3.json().catch(() => ({}))
  console.log('HTTP', r3.status, '模型数=', Array.isArray(j3?.data) ? j3.data.length : 'n/a')
} finally {
  try { dispose() } catch (e) { console.log('dispose 出错：', e.message) }
  if (logs.length) console.log('\n插件日志：\n' + logs.join('\n'))
  fs.rmSync(tmp, { recursive: true, force: true })
  console.log('\n临时目录已清理')
  setTimeout(() => process.exit(0), 300)
}
