/**
 * dsh-opencode-pool · 自检
 * ============================================================================
 * 只测**纯逻辑**，不联网、不起端口：
 *   选号（号序 / 阈值 / 冷却）、钉号（含 parentSession 继承）、全耗尽报错、
 *   探测落盘（阈值命中后冷却到 resetsAt）、store 的掩码与损坏保护、
 *   代理的两个纯函数（额度错误识别、usage 抠取）。
 *
 * 跑法：node selftest.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'

import {
  maskKey, normalizeThreshold, readJson, writeJsonAtomic, defaultAccounts, defaultRuntime, normalizeAccount,
} from './lib/store.js'
import { createPool, PoolExhaustedError } from './lib/pool.js'
import { createSeries, factorAt } from './lib/series.js'
import { resolveProviderIds, ownsProvider } from './lib/index.js'
import { isQuotaFailure, extractUsage } from './lib/proxy.js'

let pass = 0
let fail = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log(`  PASS  ${name}`)
  } catch (e) {
    fail += 1
    failures.push(`${name}: ${e.message}`)
    console.log(`  FAIL  ${name}\n        ${e.message}`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`  PASS  ${name}`)
  } catch (e) {
    fail += 1
    failures.push(`${name}: ${e.message}`)
    console.log(`  FAIL  ${name}\n        ${e.message}`)
  }
}

// ── 假的文档对象（pool 只用到 data / touch / file / corrupt） ──────────────

function fakeDoc(initial) {
  let data = structuredClone(initial)
  return {
    get data() { return data },
    set data(v) { data = v },
    file: 'memory://' + Math.random().toString(16).slice(2),
    corrupt: false,
    error: null,
    touch() { return true },
    flush() { return true },
    dispose() {},
    reload() { return this },
  }
}

function makePool({ accounts, order, pins = {}, runtime = {} } = {}) {
  const acc = defaultAccounts()
  acc.order = order ?? Object.keys(accounts ?? {})
  acc.accounts = accounts ?? {}
  const sessions = { version: 1, pins }
  const rt = { ...defaultRuntime(), ...runtime }
  const pool = createPool({
    accountsDoc: fakeDoc(acc),
    sessionsDoc: fakeDoc(sessions),
    runtimeDoc: fakeDoc(rt),
    log: { warn() {}, info() {}, debug() {} },
    config: { upstreamBase: 'https://example.invalid/v1', probeIntervalMs: 60_000 },
  })
  return pool
}

function acct(id, over = {}) {
  return {
    id,
    label: id.toUpperCase(),
    key: `sk-${id}-xxxxxxxx`,
    enabled: true,
    threshold: normalizeThreshold(null),
    addedAt: 0,
    note: '',
    ...over,
  }
}

function usage({ rolling = 0, weekly = 0, monthly = 0, offsetMs = 3_600_000 } = {}) {
  const reset = new Date(Date.now() + offsetMs).toISOString()
  return {
    fetchedAt: Date.now(),
    rolling: { percent: rolling, status: 'ok', resetsAt: reset },
    weekly: { percent: weekly, status: 'ok', resetsAt: reset },
    monthly: { percent: monthly, status: 'ok', resetsAt: reset },
  }
}

console.log('\n[store]')
check('maskKey 只露末 4 位', () => {
  assert.equal(maskKey('sk-abcdefgh1234'), '••••1234')
  assert.equal(maskKey('short'), '••••')
  assert.equal(maskKey(''), '')
})
check('normalizeThreshold 夹在 1..100 且补默认值', () => {
  assert.deepEqual(normalizeThreshold({ weekly: 0, monthly: 300 }), { rolling: 95, weekly: 1, monthly: 100 })
  assert.deepEqual(normalizeThreshold(null), { rolling: 95, weekly: 95, monthly: 95 })
})
check('坏 JSON 不抛、标记 corrupt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-'))
  const f = path.join(dir, 'bad.json')
  fs.writeFileSync(f, '{ this is not json', 'utf8')
  const r = readJson(f, { a: 1 })
  assert.equal(r.corrupt, true)
  assert.deepEqual(r.data, { a: 1 })
  assert.equal(fs.readFileSync(f, 'utf8'), '{ this is not json', '原文件必须原样保留')
})
check('原子写能读回且留 .bak', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-'))
  const f = path.join(dir, 'x.json')
  writeJsonAtomic(f, { v: 1 })
  writeJsonAtomic(f, { v: 2 })
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { v: 2 })
  assert.deepEqual(JSON.parse(fs.readFileSync(`${f}.bak`, 'utf8')), { v: 1 })
})

console.log('\n[pool · 选号]')
check('号序第一个可用者胜出（不是轮询）', () => {
  const pool = makePool({
    accounts: { a1: acct('a1'), a2: acct('a2') },
    order: ['a1', 'a2'],
    runtime: { usage: { a1: usage({ weekly: 10 }), a2: usage({ weekly: 0 }) } },
  })
  assert.equal(pool.pick({}).id, 'a1')
  assert.equal(pool.pick({}).id, 'a1', '连续两次都必须是 a1')
})
check('任一窗口达阈值就换下一个', () => {
  const pool = makePool({
    accounts: { a1: acct('a1'), a2: acct('a2') },
    order: ['a1', 'a2'],
    runtime: { usage: { a1: usage({ weekly: 96 }), a2: usage({ weekly: 5 }) } },
  })
  assert.equal(pool.pick({}).id, 'a2')
})
check('阈值每号单独配（a1 放宽到 99 就还能用）', () => {
  const pool = makePool({
    accounts: { a1: acct('a1', { threshold: normalizeThreshold({ weekly: 99 }) }), a2: acct('a2') },
    order: ['a1', 'a2'],
    runtime: { usage: { a1: usage({ weekly: 96 }), a2: usage({ weekly: 5 }) } },
  })
  assert.equal(pool.pick({}).id, 'a1')
})
check('探测未知（没有 usage）也算可用', () => {
  const pool = makePool({ accounts: { a1: acct('a1') }, order: ['a1'], runtime: { usage: {} } })
  assert.equal(pool.pick({}).id, 'a1')
})
check('冷却期内不参与选号', () => {
  const pool = makePool({
    accounts: { a1: acct('a1'), a2: acct('a2') },
    order: ['a1', 'a2'],
    runtime: { usage: { a1: usage({ weekly: 10 }), a2: usage({ weekly: 10 }) }, cooldown: { a1: Date.now() + 60_000 } },
  })
  assert.equal(pool.pick({}).id, 'a2')
})
check('停用的号被跳过', () => {
  const pool = makePool({
    accounts: { a1: acct('a1', { enabled: false }), a2: acct('a2') },
    order: ['a1', 'a2'],
    runtime: { usage: { a1: usage(), a2: usage() } },
  })
  assert.equal(pool.pick({}).id, 'a2')
})
check('全部耗尽 ⇒ PoolExhaustedError（不回落别家）', () => {
  const pool = makePool({
    accounts: { a1: acct('a1'), a2: acct('a2') },
    order: ['a1', 'a2'],
    runtime: { usage: { a1: usage({ monthly: 99 }), a2: usage({ rolling: 99 }) } },
  })
  assert.throws(() => pool.pick({}), (e) => e instanceof PoolExhaustedError && /额度都已耗尽/.test(e.message))
})

console.log('\n[pool · 钉号与血缘]')
check('钉住的号优先', () => {
  const pool = makePool({
    accounts: { a1: acct('a1'), a2: acct('a2') },
    order: ['a1', 'a2'],
    pins: { s1: 'a2' },
    runtime: { usage: { a1: usage(), a2: usage() } },
  })
  const r = pool.pick({ sessionId: 's1' })
  assert.equal(r.id, 'a2')
  assert.equal(r.pinned, true)
})
check('钉的号耗尽 ⇒ 越权到下一个并报告 overflowFrom', () => {
  const pool = makePool({
    accounts: { a1: acct('a1'), a2: acct('a2') },
    order: ['a1', 'a2'],
    pins: { s1: 'a2' },
    runtime: { usage: { a1: usage(), a2: usage({ weekly: 99 }) } },
  })
  const r = pool.pick({ sessionId: 's1' })
  assert.equal(r.id, 'a1')
  assert.equal(r.pinned, false)
  assert.equal(r.overflowFrom, 'a2')
})
check('子代理沿 parentSession 继承父对话的钉号', () => {
  const arena = { 's-child': { header: { origin: 'subagent', parentSession: 's-parent' } } }
  const ctx = { sessions: { get: (id) => arena[id] } }
  const pool = makePool({
    accounts: { a1: acct('a1'), a2: acct('a2') },
    order: ['a1', 'a2'],
    pins: { 's-parent': 'a2' },
    runtime: { usage: { a1: usage(), a2: usage() } },
  })
  const r = pool.pick({ sessionId: 's-child', ctx })
  assert.equal(r.id, 'a2')
  assert.equal(r.pinned, true)
})
check('父链有环也不会死循环', () => {
  const arena = { x: { header: { origin: 'subagent', parentSession: 'y' } }, y: { header: { origin: 'subagent', parentSession: 'x' } } }
  const ctx = { sessions: { get: (id) => arena[id] } }
  const pool = makePool({
    accounts: { a1: acct('a1') }, order: ['a1'], pins: { zzz: 'a1' }, runtime: { usage: { a1: usage() } },
  })
  assert.equal(pool.pick({ sessionId: 'x', ctx }).id, 'a1')
})

console.log('\n[pool · 探测]')
await checkAsync('探测命中阈值 ⇒ 落冷却到 resetsAt', async () => {
  const resetAt = new Date(Date.now() + 5 * 60_000).toISOString()
  // 按 key 区分两个号：a1 周 99%（该冷却），a2 周 10%（还能用）
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/usage')) {
      const auth = String(init?.headers?.Authorization ?? '')
      const hot = auth.includes('sk-a1-')
      return new Response(JSON.stringify({
        usage: {
          rolling: { status: 'ok', percent: 10, resetsAt: resetAt },
          weekly: { status: 'ok', percent: hot ? 99 : 10, resetsAt: resetAt },
          monthly: { status: 'ok', percent: hot ? 40 : 5, resetsAt: resetAt },
        },
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ object: 'list', data: [] }), { status: 200 })
  }
  const pool = makePool({ accounts: { a1: acct('a1'), a2: acct('a2') }, order: ['a1', 'a2'] })
  await pool.probeAll('test')
  const s = pool.snapshot()
  assert.equal(s.accounts[0].usage.weekly.percent, 99)
  assert.ok(s.accounts[0].cooldownUntil > Date.now(), '应该进冷却')
  assert.equal(s.accounts[0].ready, false)
  assert.equal(pool.pick({}).id, 'a2')
})
await checkAsync('探测失败 ⇒ 标错但仍可用（Q13）', async () => {
  globalThis.fetch = async () => { throw new Error('boom') }
  const pool = makePool({ accounts: { a1: acct('a1') }, order: ['a1'] })
  await pool.probeAll('test')
  const s = pool.snapshot()
  assert.ok(/boom/.test(s.accounts[0].usage.error))
  assert.equal(s.accounts[0].ready, true)
  assert.equal(pool.pick({}).id, 'a1')
})

console.log('\n[proxy · 纯函数]')
check('429 一定算额度问题；403 要看文案', () => {
  assert.equal(isQuotaFailure(429, ''), true)
  assert.equal(isQuotaFailure(403, 'invalid api key'), false)
  assert.equal(isQuotaFailure(403, 'monthly usage limit reached'), true)
  assert.equal(isQuotaFailure(500, 'quota'), false)
})
check('非流式 JSON 能抠出 usage', () => {
  const u = extractUsage(JSON.stringify({ usage: { prompt_tokens: 3, completion_tokens: 4 } }))
  assert.equal(u.prompt_tokens, 3)
})
check('SSE 能从末尾往回找到 usage', () => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"hi"}}]}',
    '',
    'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":22}}',
    '',
    'data: [DONE]',
  ].join('\n')
  const u = extractUsage(sse)
  assert.equal(u.prompt_tokens, 11)
})
check('responses 非流式 usage 也能抠出来', () => {
  const j = JSON.stringify({
    id: 'resp_1',
    usage: { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 88 } },
  })
  const u = extractUsage(j)
  assert.equal(u.input_tokens, 100)
  assert.equal(u.input_tokens_details.cached_tokens, 88)
})
check('responses 流式：usage 藏在 response.completed 的 response 里', () => {
  const sse = [
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"hi"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":50,"output_tokens":8,"input_tokens_details":{"cached_tokens":40}}}}',
    '',
  ].join('\n')
  const u = extractUsage(sse)
  assert.equal(u.input_tokens, 50)
  assert.equal(u.output_tokens, 8)
  assert.equal(u.input_tokens_details.cached_tokens, 40)
})

// ★ 下面是「用量绝不能统计不出来」的回归防线。
//   真实故障：responses 的 usage 挂在末尾 `response.completed` 的大事件上，
//   而尾部缓冲是按字节裁剪的（tail.slice(-N)）⇒ 那一行的 JSON 开头被切掉，
//   逐行 JSON.parse 必然失败 ⇒ usage 永远抠不到 ⇒ 该途径的 token 全部丢失。
check('responses 流式：开头被切掉、usage 完整留在尾部时仍能抠出', () => {
  const bigOutput = 'x'.repeat(200000)
  const line = 'data: ' + JSON.stringify({
    type: 'response.completed',
    response: {
      id: 'resp_1',
      output: [{ type: 'message', content: [{ type: 'output_text', text: bigOutput }] }],
      usage: { input_tokens: 5000, output_tokens: 120, input_tokens_details: { cached_tokens: 4500 } },
    },
  })
  // 模拟 tail.slice(-N)：保留尾部、切掉开头
  const cut = line.slice(1200)
  const u = extractUsage(cut)
  assert.equal(u.input_tokens, 5000)
  assert.equal(u.output_tokens, 120)
  assert.equal(u.input_tokens_details.cached_tokens, 4500)
})
check('usage 自身被切断时返回 null（不编数字）', () => {
  const broken = 'data: {"type":"response.completed","response":{"output":[],"usage":{"input_tokens":5000,"output_tok'
  assert.equal(extractUsage(broken), null)
})
check('anthropic messages 的 usage 能抠出', () => {
  const u = extractUsage(JSON.stringify({
    id: 'msg_1', type: 'message',
    usage: { input_tokens: 800, output_tokens: 60, cache_read_input_tokens: 700 },
  }))
  assert.equal(u.input_tokens, 800)
  assert.equal(u.cache_read_input_tokens, 700)
})
check('google generateContent 的 usageMetadata 能抠出', () => {
  const u = extractUsage(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'hi' }] } }],
    usageMetadata: { promptTokenCount: 321, candidatesTokenCount: 45, cachedContentTokenCount: 300 },
  }))
  assert.equal(u.promptTokenCount, 321)
  assert.equal(u.cachedContentTokenCount, 300)
})

console.log('\n[series · 时序与花费]')
await checkAsync('按请求落盘 + 今日分桶 + 缓存命中率', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-series-'))
  const file = path.join(dir, 'series.jsonl')
  const series = createSeries({ file })
  // ★ 基准取"今天 12:00"而不是 Date.now()：否则在凌晨跑测试时
  //   now-2h 会跨到昨天，今日桶里只剩 2 条 —— 这是测试对时间脆，不是代码错。
  const base = new Date()
  base.setHours(12, 0, 0, 0)
  const now = base.getTime()
  const hour = 3600_000
  series.append({ t: now - 2 * hour, a: 'a1', m: 'deepseek-v4.1-flash', p: 1000, c: 900, o: 10 })
  series.append({ t: now - 1 * hour, a: 'a1', m: 'deepseek-v4.1-flash', p: 2000, c: 1800, o: 20 })
  series.append({ t: now - 1 * hour, a: 'a2', m: 'glm-5.3', p: 3000, c: 1000, o: 30 })
  const models = {
    'deepseek-v4.1-flash': { cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } } },
    'glm-5.3': { cost: { text: { input: { price: 1.4, cache: { read: 0.26 } }, output: { price: 4.4 } } } },
  }
  const r = series.buckets({ range: 'today', now, models, accounts: [{ id: 'a1', label: 'A' }, { id: 'a2', label: 'B' }] })
  assert.equal(r.buckets.length, 24, '今日应是 24 个整点桶')
  assert.equal(r.totals.req, 3)
  assert.equal(r.totals.p, 6000)
  assert.equal(r.totals.c, 3700)
  assert.equal(r.totals.o, 60)
  assert.equal(Math.abs(r.totals.c / r.totals.p - 3700 / 6000) < 1e-9, true)
  assert.ok(r.totals.usd > 0, 'should compute usd')
})
await checkAsync('range=day + date 能翻到历史某天', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-series3-'))
  const file = path.join(dir, 'series.jsonl')
  const series = createSeries({ file })
  const old = new Date(2026, 10, 17, 10, 30, 0).getTime() // 2026-11-17 10:30 本地
  series.append({ t: old, a: 'a1', m: 'deepseek-v4.1-flash', p: 1000, c: 900, o: 10, k: 's1:1' })
  series.append({ t: Date.now(), a: 'a2', m: 'glm-5.3', p: 2000, c: 1000, o: 20, k: 's2:1' })
  const r = series.buckets({ range: 'day', date: '2026-11-17' })
  assert.equal(r.date, '2026-11-17')
  assert.equal(r.totals.req, 1, '只应含 11-17 那条')
  assert.equal(r.buckets[10].total.req, 1, '应落在 10 点这一桶')
  assert.equal(r.days.includes('2026-11-17'), true)
  assert.equal(r.firstAt, old)
})
await checkAsync('bad 行不影响其余行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-series2-'))
  const file = path.join(dir, 'series.jsonl')
  fs.writeFileSync(file, '{"t":1,"a":"a1","p":1}\nnot json\n{"t":2,"a":"a1","p":2}\n', 'utf8')
  const series = createSeries({ file })
  const r = series.buckets({ range: 'today', now: Date.now() })
  assert.equal(r.totals.req, 0, 't=1/2 不在今天桶内')
  assert.equal(r.brokenLines, 1, '坏行应被计数')
})

console.log('\n[命名]')
check('序号名会被改回默认名（用户不要「号1」）', () => {
  const a = normalizeAccount('a1', { key: 'sk-abcdWXYZ', label: '号1 · 主力 Flash' })
  assert.equal(a.label, 'OpenCode · WXYZ')
})
check('自己改的名字会保留', () => {
  const a = normalizeAccount('a1', { key: 'sk-abcdWXYZ', label: 'GLM 专用' })
  assert.equal(a.label, 'GLM 专用')
})
check('pool.rename 生效', () => {
  const pool = makePool({ accounts: { a1: acct('a1') }, order: ['a1'] })
  assert.equal(pool.rename('a1', '我的号'), '我的号')
  assert.equal(pool.snapshot().accounts[0].label, '我的号')
  assert.throws(() => pool.rename('a1', '   '), /不能为空/)
})

console.log('\n[峰谷倍率]')
check('factorAt：工作日两个峰段 ×2，其余 ×1', () => {
  const model = {
    cost: {
      multipliers: [{
        when: {
          utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] },
          any: [
            { all: [{ utc_hours: { gte: '01:00' } }, { utc_hours: { lt: '04:00' } }] },
            { all: [{ utc_hours: { gte: '06:00' } }, { utc_hours: { lt: '10:00' } }] },
          ],
        },
        factor: 2,
      }],
    },
  }
  const f = (iso) => factorAt(model, Date.parse(iso))
  assert.equal(f('2026-11-23T02:00:00Z'), 2, '周一 02:00 UTC 应是高峰')
  assert.equal(f('2026-11-23T01:00:00Z'), 2, '左边界含')
  assert.equal(f('2026-11-23T04:00:00Z'), 1, '右边界不含')
  assert.equal(f('2026-11-23T05:30:00Z'), 1, '两段之间的空档')
  assert.equal(f('2026-11-23T09:59:00Z'), 2)
  assert.equal(f('2026-11-23T10:00:00Z'), 1)
  assert.equal(f('2026-11-21T02:00:00Z'), 1, '周六不算')
  assert.equal(factorAt({ cost: {} }, Date.parse('2026-11-23T02:00:00Z')), 1, '没有 multipliers ⇒ 1')
})
await checkAsync('峰段请求的花费确实是平段的 2 倍', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-peak-'))
  const file = path.join(dir, 'series.jsonl')
  const series = createSeries({ file })
  const models = {
    m1: {
      cost: {
        text: { input: { price: 1, cache: { read: 0 } }, output: { price: 0 } },
        multipliers: [{
          when: {
            utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] },
            any: [{ all: [{ utc_hours: { gte: '01:00' } }, { utc_hours: { lt: '04:00' } }] }],
          },
          factor: 2,
        }],
      },
    },
  }
  const peak = Date.parse('2026-11-23T02:00:00Z')     // 周一高峰
  const off = Date.parse('2026-11-23T12:00:00Z')      // 周一平段
  series.append({ t: peak, a: 'a1', m: 'm1', p: 1_000_000, c: 0, o: 0 })
  series.append({ t: off, a: 'a1', m: 'm1', p: 1_000_000, c: 0, o: 0 })
  const r = series.buckets({ range: 'day', date: '2026-11-23', models })
  assert.equal(r.totals.req, 2)
  assert.equal(r.totals.peakReq, 1, '只有一条落在峰段')
  assert.ok(Math.abs(r.totals.usd - 3) < 1e-9, `应为 $1 + $2 = $3，实际 ${r.totals.usd}`)
})
await checkAsync('totalsByAccount 与 buckets 口径一致', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-agg-'))
  const file = path.join(dir, 'series.jsonl')
  const series = createSeries({ file })
  const models = { m1: { cost: { text: { input: { price: 2, cache: { read: 1 } }, output: { price: 4 } } } } }
  const t0 = new Date(2026, 10, 20, 9, 0, 0).getTime()
  series.append({ t: t0, a: 'a1', m: 'm1', p: 1000, c: 600, o: 100 })
  series.append({ t: t0 + 1000, a: 'a2', m: 'm1', p: 2000, c: 1000, o: 200 })
  const by = series.totalsByAccount(models)
  const r = series.buckets({ range: 'day', date: '2026-11-20', models })
  assert.equal(by.a1.req, 1)
  assert.equal(by.a2.req, 1)
  assert.ok(Math.abs(by.a1.usd + by.a2.usd - r.totals.usd) < 1e-12, '两个口径必须算出同一个总数')
  assert.equal(by.a1.peakReq, 0, '20 号是周五，但 09:00 本地不是 UTC 峰段')
})

console.log('\n[号 × 模型 细分]')
await checkAsync('三个维度各自算对，且合计一致', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-dim-'))
  const file = path.join(dir, 'series.jsonl')
  const series = createSeries({ file })
  const models = {
    m1: { cost: { text: { input: { price: 1, cache: { read: 0.5 } }, output: { price: 2 } } } },
    m2: { cost: { text: { input: { price: 10, cache: { read: 5 } }, output: { price: 20 } } } },
  }
  const t0 = new Date(2026, 10, 18, 10, 0, 0).getTime()
  // a1 用了 m1 与 m2；a2 只用 m2
  series.append({ t: t0, a: 'a1', m: 'm1', p: 1_000_000, c: 0, o: 0 })        // $1
  series.append({ t: t0 + 1000, a: 'a1', m: 'm2', p: 1_000_000, c: 0, o: 0 })   // $10
  series.append({ t: t0 + 2000, a: 'a2', m: 'm2', p: 2_000_000, c: 0, o: 0 })   // $20
  const r = series.buckets({ range: 'day', date: '2026-11-18', models })

  // byModel：m2 = $30，m1 = $1
  assert.ok(Math.abs(r.totalsByModel.m1.usd - 1) < 1e-9, `m1 应 $1，实际 ${r.totalsByModel.m1.usd}`)
  assert.ok(Math.abs(r.totalsByModel.m2.usd - 30) < 1e-9, `m2 应 $30，实际 ${r.totalsByModel.m2.usd}`)
  assert.equal(r.totalsByModel.m2.req, 2)

  // byAccountModel：a1|m1=$1、a1|m2=$10、a2|m2=$20
  assert.ok(Math.abs(r.totalsByAccountModel['a1|m1'].usd - 1) < 1e-9)
  assert.ok(Math.abs(r.totalsByAccountModel['a1|m2'].usd - 10) < 1e-9)
  assert.ok(Math.abs(r.totalsByAccountModel['a2|m2'].usd - 20) < 1e-9)

  // 三条口径必须都等于总额 $31
  const sumModel = Object.values(r.totalsByModel).reduce((s, v) => s + v.usd, 0)
  const sumCombo = Object.values(r.totalsByAccountModel).reduce((s, v) => s + v.usd, 0)
  assert.ok(Math.abs(sumModel - r.totals.usd) < 1e-9, '按模型合计 = 总额')
  assert.ok(Math.abs(sumCombo - r.totals.usd) < 1e-9, '号×模型合计 = 总额')

  // 号内按模型细分（宿主的账号卡片用的就是这个）
  const by = series.totalsByAccount(models)
  assert.equal(by.a1.req, 2)
  assert.ok(Math.abs(by.a1.usd - 11) < 1e-9)
  assert.ok(Math.abs(by.a1.byModel.m2.usd - 10) < 1e-9, 'a1 内部 m2 应为 $10')
  assert.equal(Object.keys(by.a2.byModel).length, 1)
})

console.log('\n[按钮显示「正在服务的号」]')
/**
 * client.js 是浏览器脚本（window.__ModuleLoader__），不是 ESM。
 * 用一个沙箱把它跑起来，取出 `__test__` 里的纯逻辑 —— 这样显示规则能被直接断言，
 * 而不是靠看截图。
 */
function loadClientForTest() {
  const code = fs.readFileSync(new URL('./lib/client.js', import.meta.url), 'utf8')
  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } } },
    console,
    setTimeout,
    clearInterval,
    setInterval,
    Date,
  }
  vm.runInNewContext(code, sandbox)
  if (!loaded) throw new Error('client.js 没有调用 __ModuleLoader__.load')
  const ReactStub = {
    createElement: () => null,
    useState: () => [null, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
    useCallback: (f) => f,
  }
  return loaded.factory((name) => {
    if (name === 'react') return ReactStub
    throw new Error(`unexpected module: ${name}`)
  })
}

const clientMod = loadClientForTest()
const pick = (accounts, session) => clientMod.__test__.pickServingAccount(accounts, session)

// ★ 趋势图柱高单位：含免费模型时绝不能按美元画（usd=0 会被整根滤掉）。
//   2026-12-16 实测故障：今天 9 个时段只画出 3 根，另外 6 根全是免费模型。
const chartUsesUsd = (b, k) => clientMod.__test__.chartUsesUsd(b, k)
check('趋势图：全是付费模型 → 按美元画', () => {
  assert.equal(chartUsesUsd([
    { total: { usd: 0.2, p: 1000, o: 10 } },
    { total: { usd: 0.3, p: 2000, o: 20 } },
  ], ['a2']), true)
})
check('趋势图：混了免费模型（有 token 但 usd=0）→ 必须按 token 画', () => {
  assert.equal(chartUsesUsd([
    { total: { usd: 0.2, p: 1000, o: 10 }, series: { a2: { usd: 0.2, p: 1000, o: 10 } } },
    { total: { usd: 0, p: 9000, o: 90 }, series: { a2: { usd: 0, p: 9000, o: 90 } } },
  ], ['a2']), false)
})
check('趋势图：按模型分组时 total 付费但免费列 usd=0 → 仍按 token（要看所有系列）', () => {
  assert.equal(chartUsesUsd([
    {
      total: { usd: 0.2, p: 8000, o: 80 },
      series: {
        'deepseek-v4.1-flash': { usd: 0.2, p: 5000, o: 50 },
        'subq-savant-1.4-free': { usd: 0, p: 3000, o: 30 },
      },
    },
  ], ['deepseek-v4.1-flash', 'subq-savant-1.4-free']), false)
})
check('趋势图：没有任何桶有 usd → 按 token 画', () => {
  assert.equal(chartUsesUsd([
    { total: { usd: 0, p: 100, o: 10 }, series: { a2: { usd: 0, p: 100, o: 10 } } },
  ], ['a2']), false)
})

const ACC = [
  { id: 'a1', usage: { rolling: { percent: 4 }, weekly: { percent: 23 }, monthly: { percent: 98 } } },
  { id: 'a2', usage: { rolling: { percent: 0 }, weekly: { percent: 16 }, monthly: { percent: 8 } } },
]

check('优先用 lastUsed（上次真用了谁）—— 且必须是**新鲜**的', () => {
  const now = Date.now()
  const r = pick(ACC, { pin: { id: 'a2' }, peeked: { id: 'a1' }, lastUsed: { id: 'a2', at: now - 30_000 }, serving: 'a2' }, now)
  assert.equal(r.account.id, 'a2')
  assert.equal(r.source, 'lastUsed')
  assert.equal(r.account.usage.monthly.percent, 8)
})
check('★ lastUsed 过期（20 小时前用过号3）⇒ 改用 peeked，不能一直显示号3', () => {
  const now = Date.now()
  const r = pick(ACC, {
    pin: null,
    peeked: { id: 'a2' },
    lastUsed: { id: 'a1', at: now - 20 * 3600 * 1000 }, // 20 小时前
    serving: 'a1',
  }, now)
  assert.equal(r.account.id, 'a2', '过期后应显示"现在谁会接"（a2），不是 20 小时前的 a1')
  assert.equal(r.source, 'peeked')
  assert.equal(r.staleLastId, 'a1', '但仍要记住上次是 a1，用于提示')
  assert.ok(r.staleLastAt > 0)
})
check('lastUsed 刚好在新鲜期内（4 分钟）⇒ 仍以既成事实为准', () => {
  const now = Date.now()
  const r = pick(ACC, { peeked: { id: 'a1' }, lastUsed: { id: 'a2', at: now - 4 * 60 * 1000 } }, now)
  assert.equal(r.source, 'lastUsed')
  assert.equal(r.account.id, 'a2')
})
check('lastUsed 与 peeked 相同 ⇒ 不产生 staleLastId', () => {
  const now = Date.now()
  const r = pick(ACC, { peeked: { id: 'a2' }, lastUsed: { id: 'a2', at: now - 3600 * 1000 } }, now)
  assert.equal(r.source, 'peeked')
  assert.equal(r.staleLastId, null)
})
check('没有 lastUsed ⇒ 用 peeked（下一次请求会用谁）', () => {
  const r = pick(ACC, { pin: { id: 'a2' }, peeked: { id: 'a1' }, lastUsed: null, serving: 'a1' })
  assert.equal(r.account.id, 'a1')
  assert.equal(r.source, 'peeked')
})
check('钉号耗尽被越权 ⇒ 显示越权后的号，不是钉的号', () => {
  // 用户钉了 a2，但 a2 不可用，peek 报 overflowFrom=a2、id=a1，且上次已经由 a1 服务
  const r = pick(ACC, {
    pin: { id: 'a2' },
    peeked: { id: 'a1', pinned: false, overflowFrom: 'a2' },
    lastUsed: { id: 'a1', at: 2 },
    serving: 'a1',
  })
  assert.equal(r.account.id, 'a1', '必须是正在服务的 a1，不是钉的 a2')
  assert.notEqual(r.account.usage.monthly.percent, 8, '不能显示 a2 的额度')
})
check('会话信息缺失 ⇒ 不显示任何号（不退回全局）', () => {
  const r = pick(ACC, null)
  assert.equal(r.account, undefined)
  assert.equal(r.source, 'none')
})
check('lastUsed 指向已删除的号 ⇒ 退回 peeked', () => {
  const r = pick(ACC, { peeked: { id: 'a2' }, lastUsed: { id: 'aX', at: 3 }, serving: 'a2' })
  assert.equal(r.account.id, 'a2')
  assert.equal(r.source, 'peeked')
})

console.log('\n[pool · peek 无副作用]')
check('peek 不会写切换记录', () => {
  const pool = makePool({
    accounts: { a1: acct('a1'), a2: acct('a2') },
    order: ['a1', 'a2'],
    runtime: { usage: { a1: usage({ weekly: 99 }), a2: usage() } },
  })
  const before = pool.snapshot().switches.length
  const r1 = pool.peek({})
  const r2 = pool.peek({})
  assert.equal(r1.id, 'a2')
  assert.equal(r2.id, 'a2')
  assert.equal(pool.snapshot().switches.length, before, 'peek 不应产生切换记录')
})
check('peek 在全部耗尽时返回 null（不抛）', () => {
  const pool = makePool({
    accounts: { a1: acct('a1') },
    order: ['a1'],
    runtime: { usage: { a1: usage({ monthly: 99 }) } },
  })
  assert.equal(pool.peek({}), null)
  assert.throws(() => pool.pick({}), PoolExhaustedError, 'pick 仍应抛，便于代理回 503')
})
check('noteServed 记录 + sessionState 以 lastUsed 为准', () => {
  const pool = makePool({
    accounts: { a1: acct('a1'), a2: acct('a2') },
    order: ['a1', 'a2'],
    pins: { s1: 'a2' },
    runtime: { usage: { a1: usage(), a2: usage({ weekly: 99 }) } },
  })
  // s1 钉 a2，但 a2 不可用 ⇒ peek 会越权到 a1
  const st1 = pool.sessionState('s1', {})
  assert.equal(st1.pin.id, 'a2')
  assert.equal(st1.peeked.id, 'a1')
  assert.equal(st1.peeked.overflowFrom, 'a2')
  assert.equal(st1.serving, 'a1', '没有 lastUsed 时以 peek 为准')
  // 真服务过一次之后，lastUsed 成为既成事实
  pool.noteServed('s1', 'a1')
  const st2 = pool.sessionState('s1', {})
  assert.equal(st2.lastUsed.id, 'a1')
  assert.equal(st2.serving, 'a1')
})
check('sessionState 无会话 id 时安全', () => {
  const pool = makePool({ accounts: { a1: acct('a1') }, order: ['a1'], runtime: { usage: { a1: usage() } } })
  const st = pool.sessionState(undefined, {})
  assert.equal(st.sessionId, null)
  assert.equal(st.pin, null)
  assert.equal(st.serving, 'a1')
})

console.log('\n[两条路由都识别]')
check('resolveProviderIds：数组优先', () => {
  assert.deepEqual(resolveProviderIds({ providerIds: ['opencode-chat', 'opencode-responses'] }), ['opencode-chat', 'opencode-responses'])
})
check('resolveProviderIds：只给单值则退回单条（向后兼容）', () => {
  assert.deepEqual(resolveProviderIds({ providerId: 'opencode-pool' }), ['opencode-pool'])
})
check('resolveProviderIds：什么都不给 ⇒ 默认 opencode-chat', () => {
  assert.deepEqual(resolveProviderIds({}), ['opencode-chat'])
  assert.deepEqual(resolveProviderIds(null), ['opencode-chat'])
})
check('resolveProviderIds：过滤空串与脏值', () => {
  assert.deepEqual(resolveProviderIds({ providerIds: [' a ', '', '  ', 5, 'b'] }), ['a', 'b'])
})
check('ownsProvider：两条路由都算本插件', () => {
  const ids = ['opencode-chat', 'opencode-responses']
  assert.equal(ownsProvider(ids, 'opencode-chat'), true)
  assert.equal(ownsProvider(ids, 'opencode-responses'), true)
})
check('ownsProvider：别的 provider 不算', () => {
  const ids = ['opencode-chat', 'opencode-responses']
  assert.equal(ownsProvider(ids, 'easy-cliproxyapi'), false)
  assert.equal(ownsProvider(ids, 'opencode-pool'), false, '改名后的旧 id 不应再被认')
  assert.equal(ownsProvider(ids, ''), false)
  assert.equal(ownsProvider(ids, undefined), false)
})

console.log('\n[路由准入与最小 DSH 版本]')
check('engines.dsh >= 0.3.0-rc.1 且每条 webServer 路由显式声明 auth required', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.1 <0.4.0-0', '必须仅声明声明了路由准入的 DSH 版本')
  assert.deepEqual(Object.keys(pkg.dsh.compatibility.dshReleases).sort(), ['0.3.0-rc.1', '0.3.0-rc.2'])
  const src = fs.readFileSync(new URL('./lib/index.js', import.meta.url), 'utf8')
  const registrations = src.match(/webServer\.register\(\{/g) || []
  const requiredAuth = src.match(/auth:\s*'required'/g) || []
  assert.ok(registrations.length > 0, '应存在 webServer 路由注册')
  assert.equal(requiredAuth.length, registrations.length, '每条 webServer 路由都必须显式声明 auth required')
})

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail > 0) {
  console.log('\n失败明细：')
  for (const f of failures) console.log(` - ${f}`)
  process.exitCode = 1
}
