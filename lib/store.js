/**
 * dsh-opencode-pool · 数据层
 * ============================================================================
 * 三个文件，各自职责单一（不混在一起，避免 60s 一次的探测把密钥文件反复重写）：
 *
 *   accounts.json   号序 + 每个号的密钥/阈值/启停          ← 只在用户改动时写
 *   sessions.json   会话 → 号的钉选                        ← 只在用户改动时写
 *   runtime.json    额度快照 / 冷却 / 切换记录 / 用量统计   ← 探测与请求会写（防抖）
 *
 * 三条与既有插件同源的约定（本机踩过）：
 *  ① 原子写：先写 .tmp 再 rename；覆盖前留 .bak
 *  ② 文件坏了**不覆盖**：报 corrupt，让用户还能手工救回来
 *  ③ 数据目录问内核要（`ctx.get('profileContext').home`），不靠 DSH_HOME 环境变量
 */

import fs from 'node:fs'
import path from 'node:path'

export const PKG = 'dsh-opencode-pool'

/** 解析数据目录。优先级：config.dataDir → <home>/plugin-data/<包名> → cwd 兜底。 */
export function resolveDataDir(ctx, explicit) {
  const given = typeof explicit === 'string' ? explicit.trim() : ''
  if (given) return { dir: given, source: 'config' }
  try {
    const home = ctx?.get?.('profileContext')?.home
    if (home) return { dir: path.join(String(home), 'plugin-data', PKG), source: 'plugin-data' }
  } catch { /* profileContext 不可用时继续兜底 */ }
  const envHome = process.env.DSH_HOME
  if (envHome) return { dir: path.join(envHome, 'plugin-data', PKG), source: 'DSH_HOME' }
  return { dir: path.join(process.cwd(), `.${PKG}`), source: 'cwd' }
}

export function defaultAccounts() {
  return { version: 1, order: [], accounts: {} }
}

export function defaultSessions() {
  return { version: 1, pins: {} }
}

export function defaultRuntime() {
  return {
    version: 1,
    usage: {},        // acctId -> { rolling, weekly, monthly, fetchedAt, error }
    cooldown: {},     // acctId -> ts（到点前不参与选号）
    switches: [],     // [{ at, from, to, reason }]，只留最近 50 条
    stats: {},        // acctId -> { requests, promptTokens, completionTokens, cachedTokens, byModel }
    catalog: null,    // { fetchedAt, models: { id: {name, monthlyUsage, cost} } }
    active: null,
    lastUsed: {},     // sessionId -> { id, at }：这个会话最近一次真的被哪个号服务
  }
}

function readText(file) {
  try { return { text: fs.readFileSync(file, 'utf8') } } catch (e) {
    if (e && e.code === 'ENOENT') return { missing: true }
    return { error: String((e && e.message) || e) }
  }
}

/**
 * 读一个 JSON 文件。**解析失败不抛、也不修**，返回 `{ data, corrupt, error }`：
 * 调用方拿到 corrupt 就要拒绝后续写入，把原文件原样留在磁盘上。
 */
export function readJson(file, fallback) {
  const r = readText(file)
  if (r.missing) return { data: structuredClone(fallback), corrupt: false, missing: true }
  if (r.error) return { data: structuredClone(fallback), corrupt: true, error: r.error }
  try {
    const parsed = JSON.parse(r.text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { data: structuredClone(fallback), corrupt: true, error: '顶层不是对象' }
    }
    return { data: parsed, corrupt: false }
  } catch (e) {
    return { data: structuredClone(fallback), corrupt: true, error: String((e && e.message) || e) }
  }
}

/** 原子写 + 备份。写入失败抛错（调用方决定是记账还是忽略）。 */
export function writeJsonAtomic(file, value) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const text = JSON.stringify(value, null, 2) + '\n'
  if (fs.existsSync(file)) {
    try { fs.writeFileSync(`${file}.bak`, fs.readFileSync(file)) } catch { /* 备份失败不阻塞写入 */ }
  }
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}

/** 一个带防抖的 JSON 存储：探测 60s 一轮，但磁盘最多每 debounceMs 写一次。 */
export function createDoc(file, fallback, { debounceMs = 5000, log } = {}) {
  let state = readJson(file, fallback)
  let timer = null
  let dirty = false

  const doc = {
    get file() { return file },
    get data() { return state.data },
    get corrupt() { return state.corrupt },
    get error() { return state.error },
    reload() { state = readJson(file, fallback); return doc },
    /** 标脏；防抖落盘。corrupt 时拒绝写（保住用户手改坏的原文件）。 */
    touch(reason) {
      if (state.corrupt) {
        log?.warn?.(`${PKG}: ${path.basename(file)} 解析失败（${state.error}），拒绝覆盖；请手工修好或删掉它`)
        return false
      }
      dirty = true
      if (timer) return true
      timer = setTimeout(() => { timer = null; doc.flush() }, debounceMs)
      if (typeof timer.unref === 'function') timer.unref()
      return true
    },
    flush() {
      if (!dirty || state.corrupt) return false
      dirty = false
      try { writeJsonAtomic(file, state.data); return true } catch (e) {
        log?.warn?.(`${PKG}: 写 ${path.basename(file)} 失败：${String((e && e.message) || e)}`)
        return false
      }
    },
    dispose() { if (timer) { clearTimeout(timer); timer = null } doc.flush() },
  }
  return doc
}

// ── 账号与阈值的规范化 ────────────────────────────────────────────────────

export const WINDOWS = ['rolling', 'weekly', 'monthly']
export const WINDOW_LABEL = { rolling: '5 小时', weekly: '周', monthly: '月' }
export const DEFAULT_THRESHOLD = { rolling: 95, weekly: 95, monthly: 95 }

export function normalizeThreshold(input) {
  const out = { ...DEFAULT_THRESHOLD }
  if (input && typeof input === 'object') {
    for (const w of WINDOWS) {
      const n = Number(input[w])
      if (Number.isFinite(n)) out[w] = Math.min(100, Math.max(1, Math.round(n)))
    }
  }
  return out
}

/** 掩码：面板永远只看得到末 4 位。 */
export function maskKey(key) {
  const s = String(key ?? '')
  if (s.length <= 8) return s ? '••••' : ''
  return `••••${s.slice(-4)}`
}

export function newAccountId(existing) {
  let n = 1
  for (;;) {
    const id = `a${n}`
    if (!existing[id]) return id
    n += 1
  }
}

/** 默认显示名：用密钥尾 4 位当身份，**不带序号**，也不把内部 id 当名字。 */
export function defaultLabel(key) {
  const s = String(key ?? '')
  return s.length >= 4 ? `OpenCode · ${s.slice(-4)}` : 'OpenCode 账号'
}

/** 把磁盘上读到的账号记录规范化（字段缺失/类型错都不抛）。 */
export function normalizeAccount(id, raw) {
  const a = raw && typeof raw === 'object' ? raw : {}
  const rawLabel = typeof a.label === 'string' ? a.label.trim().slice(0, 40) : ''
  // 旧数据里的「号1 · 主力」这类序号名会被自动改回默认名
  const keepLabel = rawLabel && rawLabel !== id && !/^号\s*\d/.test(rawLabel)
  return {
    id,
    label: keepLabel ? rawLabel : defaultLabel(a.key),
    key: typeof a.key === 'string' ? a.key.trim() : '',
    enabled: a.enabled !== false,
    threshold: normalizeThreshold(a.threshold),
    addedAt: Number.isFinite(a.addedAt) ? a.addedAt : Date.now(),
    note: typeof a.note === 'string' ? a.note.slice(0, 200) : '',
  }
}

/** 号序与账号表的一致性修复：丢掉不存在的 id，补上没进 order 的账号。 */
export function reconcileAccounts(doc) {
  const accounts = doc.accounts && typeof doc.accounts === 'object' ? doc.accounts : {}
  const order = Array.isArray(doc.order) ? doc.order.filter((id) => typeof id === 'string' && accounts[id]) : []
  const seen = new Set(order)
  for (const id of Object.keys(accounts)) if (!seen.has(id)) order.push(id)
  const normalized = {}
  for (const id of order) normalized[id] = normalizeAccount(id, accounts[id])
  doc.accounts = normalized
  doc.order = order
  return doc
}
