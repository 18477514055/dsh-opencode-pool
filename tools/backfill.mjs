/**
 * dsh-opencode-pool · 历史回填
 * ============================================================================
 * 用途：把**插件上线之前**的 opencode 消耗补进 series.jsonl，这样面板的日期切换
 *      也能翻到过去的日子。
 *
 * 归因依据（关键）：DSH 会话日志里每条 assistant/message 都带
 *      `data.message.source.provider`：
 *        opencode-go      → 老配置的号1
 *        opencode-go-002  → 老配置的号2
 *        opencode-pool    → 本插件（这些已经实时记过，默认跳过，避免重复计数）
 *
 * 字段换算（★ 别搞反）：
 *      日志里的 inputTokens 是**未命中**部分；cacheReadTokens 是命中部分。
 *      我们 series 的 p 是**输入总量**，c 是其中命中 ⇒ p = input + cacheRead。
 *
 * 幂等：每条记录带 `k = <sessionId>:<行号>`，已存在就跳过，可以反复跑。
 *
 * 用法：
 *   node tools/backfill.mjs --dry                 # 只看会补多少，不写
 *   node tools/backfill.mjs                       # 真写
 *   node tools/backfill.mjs --since 2026-11-01    # 只补某天之后
 *   node tools/backfill.mjs --map opencode-go=a2  # 手动指定 provider→账号
 *   node tools/backfill.mjs --root <dir>          # 追加会话日志目录（可重复）
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { decompressAllFrames } from './zstdframes.mjs'

const HOME = process.env.USERPROFILE || os.homedir()
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh')
const DATA_DIR = path.join(DSH_HOME, 'plugin-data', 'dsh-opencode-pool')
const SERIES = path.join(DATA_DIR, 'series.jsonl')
const ACCOUNTS = path.join(DATA_DIR, 'accounts.json')

const args = process.argv.slice(2)

/**
 * 会话日志根目录。
 * 默认只扫当前 DSH_HOME 的 sessions；若你的会话日志在别处（多安装、多 home），
 * 用 `--root <dir>` 追加，可重复。
 */
const extraRoots = args.reduce((acc, a, i) => {
  if (a === '--root' && args[i + 1]) acc.push(path.resolve(args[i + 1]))
  return acc
}, [])
const SESSION_ROOTS = [...new Set([path.join(DSH_HOME, 'sessions'), ...extraRoots])]
const dry = args.includes('--dry')
const sinceArg = (() => {
  const i = args.indexOf('--since')
  if (i >= 0 && args[i + 1]) {
    const t = Date.parse(`${args[i + 1]}T00:00:00`)
    if (Number.isFinite(t)) return t
  }
  return 0
})()
const overrides = (() => {
  const out = {}
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== '--map') continue
    const v = args[i + 1] ?? ''
    const [p, a] = v.split('=')
    if (p && a) out[p] = a
  }
  return out
})()

// ── 账号映射 ────────────────────────────────────────────────────────────────
function loadAccounts() {
  try {
    const doc = JSON.parse(fs.readFileSync(ACCOUNTS, 'utf8'))
    const order = Array.isArray(doc.order) ? doc.order : []
    const list = order.filter((id) => doc.accounts?.[id]).map((id) => ({ id, label: doc.accounts[id].label ?? id }))
    return { doc, list }
  } catch (e) {
    console.error('读不到 accounts.json：', String(e.message || e))
    return { doc: null, list: [] }
  }
}

const { list: accts } = loadAccounts()
if (accts.length === 0) {
  console.error('没有账号可比对。先在插件面板里加号，再跑回填。')
  process.exit(1)
}

const providerMap = {
  // 老配置：号1 用内置目录路由，号2 是手写路由
  'opencode-go': overrides['opencode-go'] ?? accts[0]?.id,
  'opencode-go-002': overrides['opencode-go-002'] ?? accts[1]?.id ?? accts[0]?.id,
  // 改名后的两条路由（按协议命名）。默认都指向第一个号，实际账号可用 --map 覆盖。
  'opencode-chat': overrides['opencode-chat'] ?? accts[0]?.id,
  'opencode-responses': overrides['opencode-responses'] ?? accts[0]?.id,
  ...overrides,
}

/**
 * 默认跳过 chat 路由：它的实时记账一直是好的（usage 在独立的末尾小 chunk 里），
 * 历史没有缺失，再补一遍只会让同一笔请求被算两次。
 * 需要补就显式 `--skip ""` 或 `--skip none`。
 */
const skipArgIdx = args.indexOf('--skip')
const skipProviders = new Set(
  (skipArgIdx >= 0 ? String(args[skipArgIdx + 1] ?? '') : 'opencode-chat')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== 'none'),
)

// ── 收集会话文件 ────────────────────────────────────────────────────────────
function walk(dir, out) {
  let ents
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of ents) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) walk(full, out)
    else if (e.name.endsWith('.jsonl.zstd') || e.name.endsWith('.jsonl')) {
      try { out.push({ file: full, size: fs.statSync(full).size }) } catch { /* skip */ }
    }
  }
}

const files = []
for (const root of SESSION_ROOTS) walk(root, files)
// 同一会话可能有多份（不同版本/快照），按 session 目录名去重，留最大的
const bySession = new Map()
for (const f of files) {
  const sid = path.basename(path.dirname(f.file))
  const prev = bySession.get(sid)
  if (!prev || f.size > prev.size) bySession.set(sid, f)
}

// ── 已存在的 key（幂等） ────────────────────────────────────────────────────
const seen = new Set()
let existing = 0
try {
  for (const line of fs.readFileSync(SERIES, 'utf8').split('\n')) {
    if (!line.trim()) continue
    existing += 1
    try {
      const r = JSON.parse(line)
      if (r?.k) seen.add(r.k)
    } catch { /* ignore */ }
  }
} catch { /* 文件还没有 */ }

// ── 扫描 ────────────────────────────────────────────────────────────────────
let scanned = 0
let matched = 0
let skippedPool = 0
let skippedDup = 0
let skippedOld = 0
let skippedSkip = 0
const unknownProviders = new Set()
const unknownModels = new Set()
const records = []
const perDay = new Map()

for (const [sid, f] of bySession) {
  let text
  try {
    const raw = fs.readFileSync(f.file)
    text = f.file.endsWith('.zstd')
      ? decompressAllFrames(raw).data.toString('utf8')
      : raw.toString('utf8')
  } catch (e) {
    console.error(`解不开 ${path.basename(path.dirname(f.file))}：${String(e.message || e).slice(0, 80)}`)
    continue
  }
  scanned += 1
  let lineNo = 0
  for (const line of text.split('\n')) {
    lineNo += 1
    if (!line.trim()) continue
    let o
    try { o = JSON.parse(line) } catch { continue }
    if (o.type !== 'assistant/message') continue
    const src = o.data?.message?.source
    const provider = String(src?.provider ?? '')
    if (!provider) continue
    if (provider === 'opencode-pool') { skippedPool += 1; continue }
    // ★ 不能硬编码 `opencode-go` 前缀：路由改名（opencode-chat / opencode-responses）后
    //   那种写法会把新路由的历史整条丢掉，而 responses 路由恰恰是最容易漏记的一条。
    //   改为「providerMap 里有映射才补」，映射表就是唯一的准入名单。
    const acct = providerMap[provider]
    if (!acct) { unknownProviders.add(provider); continue }
    if (skipProviders.has(provider)) { skippedSkip += 1; continue }
    const at = Number(o.time ?? 0)
    if (!at || at < sinceArg) { skippedOld += 1; continue }
    const u = o.data?.usage ?? {}
    const miss = Number(u.inputTokens) || 0
    const cache = Number(u.cacheReadTokens) || 0
    const out = Number(u.outputTokens) || 0
    if (miss + cache + out === 0) continue
    const model = String(src?.model ?? 'unknown')
    if (!model || model === 'unknown' || model === '?') unknownModels.add(String(model))
    const k = `${sid}:${lineNo}`
    if (seen.has(k)) { skippedDup += 1; continue }
    seen.add(k)
    matched += 1
    records.push({ t: at, a: acct, m: model, p: miss + cache, c: cache, o: out, k, src: 'backfill' })
    const day = new Date(at).toLocaleDateString('sv-SE')
    const cur = perDay.get(day) ?? { req: 0, p: 0, c: 0, o: 0 }
    cur.req += 1; cur.p += miss + cache; cur.c += cache; cur.o += out
    perDay.set(day, cur)
  }
}

records.sort((a, b) => a.t - b.t)

// ── 报告 ────────────────────────────────────────────────────────────────────
console.log(`扫描会话文件：${scanned} 个（去重后 ${bySession.size}）`)
console.log(`命中可补的调用：${matched} 条`)
console.log(`跳过：已有 ${skippedDup} · 早于 --since ${skippedOld} · 旧池名（已实时记）${skippedPool} · 按 --skip 排除 ${skippedSkip}`)
if (unknownProviders.size) console.log('未映射的 provider：', [...unknownProviders].join(', '))
if (unknownModels.size) console.log('没有模型名的调用：', [...unknownModels].join(', '))
console.log(`provider → 账号：${JSON.stringify(providerMap)}`)
console.log('\n按天：')
for (const [day, v] of [...perDay.entries()].sort()) {
  console.log(`  ${day}  ${String(v.req).padStart(4)} 次  输入 ${(v.p / 1e6).toFixed(2)}M  命中 ${(v.c / 1e6).toFixed(2)}M  输出 ${(v.o / 1e6).toFixed(2)}M`)
}

if (records.length === 0) {
  console.log('\n没有要补的记录。')
  process.exit(0)
}

if (dry) {
  console.log(`\n[dry] 将写入 ${records.length} 条到 ${SERIES}（未写）`)
  process.exit(0)
}

fs.mkdirSync(path.dirname(SERIES), { recursive: true })
if (fs.existsSync(SERIES)) {
  try { fs.copyFileSync(SERIES, `${SERIES}.bak-${Date.now()}`) } catch { /* 备份失败不阻塞 */ }
}
fs.appendFileSync(SERIES, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
console.log(`\n已写入 ${records.length} 条到 ${SERIES}（原有 ${existing} 条）`)
