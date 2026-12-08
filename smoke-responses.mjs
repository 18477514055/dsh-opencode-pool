/**
 * 冒烟：验证代理新增的 `/v1/responses` 透传能否真的工作。
 * ============================================================================
 * 真号真上游（subq-savant-1.4-free 是免费模型，零成本），只发极小请求。
 * 验证四件事：
 *   ① /v1/responses 能通（200）
 *   ② function_call_output.output 用**字符串**时不报 `input/N/output` 错
 *   ③ usage 记账能落进 series（responses 字段名是 input_tokens/output_tokens）
 *   ④ /health 里能看到 responsesUpstream
 *
 * 跑法：node smoke-responses.mjs
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir()
const ACC = path.join(HOME, '.dsh', 'plugin-data', 'dsh-opencode-pool', 'accounts.json')

const acc = JSON.parse(fs.readFileSync(ACC, 'utf8'))
const firstId = (acc.order || []).find((id) => acc.accounts?.[id]?.key)
if (!firstId) { console.log('SKIP: accounts.json 里没有可用 key'); process.exit(0) }
const key = acc.accounts[firstId].key

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-rsp-'))
const PORT = 18777

fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify({
  version: 1,
  order: [firstId],
  accounts: {
    [firstId]: {
      id: firstId, label: 'probe', key, enabled: true,
      threshold: { rolling: 100, weekly: 100, monthly: 100 }, addedAt: Date.now(), note: '',
    },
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
  port: PORT,
  dataDir: tmp,
  upstreamBase: 'https://opencode.ai/inference/go/v1',
  probeIntervalMs: 3_600_000,
})

const base = `http://127.0.0.1:${PORT}`
let bad = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`)
  if (!ok) bad += 1
}

try {
  for (let i = 0; i < 40; i += 1) {
    try { if ((await fetch(`${base}/health`)).ok) break } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 200))
  }
  const h = await (await fetch(`${base}/health`)).json()
  console.log('health:', JSON.stringify({ upstream: h.upstream, responsesUpstream: h.responsesUpstream, order: h.order }))
  check('/health 暴露 responsesUpstream', typeof h.responsesUpstream === 'string' && h.responsesUpstream.includes('/openai/v1'), h.responsesUpstream)

  // ① 纯文本 responses
  const r1 = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-session': 'smoke-rsp' },
    body: JSON.stringify({ model: 'subq-savant-1.4-free', input: 'say ok', max_output_tokens: 32 }),
    signal: AbortSignal.timeout(120_000),
  })
  const t1 = await r1.text()
  check('① /v1/responses 纯文本 => 200', r1.status === 200, `HTTP ${r1.status} ${r1.status === 200 ? '' : t1.slice(0, 160)}`)

  // ② 带 function_call_output（字符串）—— 这正是 chat 路径会 400 的形态
  const r2 = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-session': 'smoke-rsp' },
    body: JSON.stringify({
      model: 'subq-savant-1.4-free',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'weather in SH?' }] },
        { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"SH"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'sunny 25C' },
      ],
      max_output_tokens: 32,
    }),
    signal: AbortSignal.timeout(120_000),
  })
  const t2 = await r2.text()
  check('② 带 function_call_output(字符串) => 200（chat 路径会 400）', r2.status === 200, `HTTP ${r2.status} ${r2.status === 200 ? '' : t2.slice(0, 200)}`)

  // ③ usage 是否记账（series 里应出现这个模型的记录）
  await new Promise((r) => setTimeout(r, 800))
  const seriesFile = path.join(tmp, 'series.jsonl')
  let recs = []
  try {
    recs = fs.readFileSync(seriesFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch { /* 没有文件 */ }
  const rspRecs = recs.filter((x) => x.m === 'subq-savant-1.4-free')
  check('③ responses 请求已记账进 series', rspRecs.length >= 2, `记录数=${rspRecs.length} ${rspRecs[0] ? JSON.stringify(rspRecs[0]) : ''}`)
  const withTokens = rspRecs.filter((x) => (x.p || 0) > 0)
  check('③ usage 里有 token（input_tokens 被正确读取）', withTokens.length >= 1, withTokens[0] ? JSON.stringify(withTokens[0]) : '全部 p=0')
} finally {
  try { dispose() } catch { /* ignore */ }
  fs.rmSync(tmp, { recursive: true, force: true })
  if (logs.length) console.log('\n插件日志：\n' + logs.join('\n'))
  setTimeout(() => process.exit(bad ? 1 : 0), 200)
}
