/**
 * 冒烟 2：额度耗尽时**真的会自动换号重试**。
 * ============================================================================
 * 手法：起一个假上游，对号1 的 key 一律回 429（带 quota 文案），对号2 回 200。
 * 断言：
 *   ① 客户端拿到 200 且内容是号2 的回应
 *   ② 号1 进入了冷却、不再参与选号
 *   ③ 换号只重试一次（不会无限循环）
 *
 * 全程不联网、不花额度。跑法：node smoke-failover.mjs
 */

import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-failover-'))
const FAKE_PORT = 18790
const POOL_PORT = 18791

let hits = { a1: 0, a2: 0, chatA1: 0, chatA2: 0 }

const fake = http.createServer((req, res) => {
  const auth = String(req.headers.authorization ?? '')
  const isChat = String(req.url).endsWith('/chat/completions')
  if (auth.includes('key-one')) {
    hits.a1 += 1
    if (isChat) hits.chatA1 += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'monthly usage limit reached', type: 'quota' } }))
    return
  }
  hits.a2 += 1
  if (isChat) hits.chatA2 += 1
  if (String(req.url).endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model' }] }))
    return
  }
  if (String(req.url).endsWith('/usage')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ usage: { rolling: { status: 'ok', percent: 1, resetsAt: new Date(Date.now() + 3600e3).toISOString() }, weekly: { status: 'ok', percent: 1, resetsAt: new Date(Date.now() + 3600e3).toISOString() }, monthly: { status: 'ok', percent: 1, resetsAt: new Date(Date.now() + 3600e3).toISOString() } } }))
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ id: 'from-a2', choices: [{ message: { role: 'assistant', content: '我是号2' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }))
})

await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r))

fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify({
  version: 1,
  order: ['a1', 'a2'],
  accounts: {
    a1: { id: 'a1', label: '号1', key: 'sk-key-one', enabled: true, threshold: { rolling: 95, weekly: 95, monthly: 95 }, addedAt: 0, note: '' },
    a2: { id: 'a2', label: '号2', key: 'sk-key-two', enabled: true, threshold: { rolling: 95, weekly: 95, monthly: 95 }, addedAt: 0, note: '' },
  },
}, null, 2))

const logs = []
const ctx = {
  logger: { info: () => {}, warn: (m) => logs.push(m), debug: () => {} },
  on: () => () => {},
  webServer: { register: () => () => {} },
  get: () => undefined,
}

const { apply } = await import('./lib/index.js')
const dispose = apply(ctx, {
  providerId: 'opencode-pool',
  port: POOL_PORT,
  dataDir: tmp,
  upstreamBase: `http://127.0.0.1:${FAKE_PORT}/v1`,
  probeIntervalMs: 3_600_000,
})

let code = 0
try {
  for (let i = 0; i < 40; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${POOL_PORT}/health`)).ok) break } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 150))
  }

  const r = await fetch(`http://127.0.0.1:${POOL_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fake-model', messages: [{ role: 'user', content: 'hi' }] }),
  })
  const body = await r.text()

  console.log('HTTP', r.status)
  console.log('body:', body.slice(0, 200))
  console.log('打到假上游的次数：', JSON.stringify(hits))

  const h = await (await fetch(`http://127.0.0.1:${POOL_PORT}/health`)).json()
  console.log('换号后 health：', JSON.stringify({ active: h.active, ready: h.ready, order: h.order }))

  const checks = [
    ['客户端拿到 200', r.status === 200],
    ['内容是号2 的回应', body.includes('我是号2')],
    ['号1 的对话请求只打了 1 次（重试只发生一次）', hits.chatA1 === 1],
    ['号2 顶上并回答了 1 次', hits.chatA2 === 1],
    ['号1 已不在 ready 列表', !h.ready.includes('a1')],
  ]
  let bad = 0
  for (const [name, ok] of checks) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
    if (!ok) bad += 1
  }
  if (bad > 0) code = 1
} finally {
  try { dispose() } catch { /* ignore */ }
  await new Promise((r) => fake.close(r))
  fs.rmSync(tmp, { recursive: true, force: true })
  if (logs.length) console.log('\n插件日志：\n' + logs.join('\n'))
  setTimeout(() => process.exit(code), 200)
}
