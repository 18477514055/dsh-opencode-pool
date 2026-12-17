/**
 * dsh-opencode-pool · 请求时序（series）
 * ============================================================================
 * 每完成一次对话请求，追加一行 JSONL：
 *
 *   {"t":1795289619000,"a":"a1","m":"deepseek-v4.1-flash","p":264000,"c":251000,"o":900}
 *
 *   t 时间戳 / a 账号 id / m 模型 id / p 输入 token / c 其中命中缓存的 token / o 输出 token
 *
 * 为什么要落盘而不是只留内存：
 *  · 面板要「今日各时段 / 本周 / 本月」三种视图，内存留不住一个月
 *  · 账号维度是代理层独有的：DSH 会话日志里没有账号标识，只有转发层知道这一笔走了哪个号，
 *    只有代理这一层知道某次请求走的是哪个号 ⇒ 只有这里能做精确归因
 *
 * 只存 token，**不存钱**：单价随时会从官方 /models 更新（D8），读的时候现算才不会被旧价污染。
 */

import fs from 'node:fs'
import path from 'node:path'

const DAY = 24 * 3600 * 1000

function startOfDay(ts) {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function startOfWeek(ts) {
  const d = new Date(startOfDay(ts))
  const dow = (d.getDay() + 6) % 7 // 周一 = 0
  d.setDate(d.getDate() - dow)
  return d.getTime()
}

function startOfMonth(ts) {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  d.setDate(1)
  return d.getTime()
}

function money(model, tokens, ts) {
  const c = model?.cost?.text
  if (!c || !c.input) return null
  // ★ 峰谷倍率：官方 /models 的 cost.multipliers，
  //   形如 [{ when: { utc_days: { in: [...] }, any: [{ all: [{ utc_hours: { gte, lt } }] }] }, factor: 2 }]
  //   —— 全部按 **UTC** 判定，factor 是乘数。时段/倍率**运行时从官方读**，不写死。
  const f = factorAt(model, ts)
  const inp = (Number(c.input.price) || 0) * f
  const cache = (Number(c.input.cache?.read ?? c.input.price) || 0) * f
  const out = (Number(c.output?.price) || 0) * f
  const p = Number(tokens.p) || 0
  const cached = Math.min(p, Number(tokens.c) || 0)
  const uncached = Math.max(0, p - cached)
  return (uncached * inp + cached * cache + (Number(tokens.o) || 0) * out) / 1e6
}

/** "01:30" → 90（当天分钟数）。解析不了返回 null。 */
function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? ''))
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

const UTC_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** 一条 `when` 条件是否命中给定时刻。只认我们真见过的形状，认不出就当不命中。 */
function whenMatches(when, ts) {
  if (!when || typeof when !== 'object') return false
  const d = new Date(ts)
  const day = UTC_DAYS[d.getUTCDay()]
  const nowMin = d.getUTCHours() * 60 + d.getUTCMinutes()

  // utc_days: { in: [...] }（也容忍直接给数组）
  const days = when.utc_days
  if (days) {
    const list = Array.isArray(days) ? days : Array.isArray(days.in) ? days.in : null
    if (list && !list.map((x) => String(x).toLowerCase()).includes(day)) return false
  }

  // utc_hours: { gte, lt }（单段）
  const rangeOk = (r) => {
    if (!r || typeof r !== 'object') return true
    const gte = minutesOf(r.gte)
    const lt = minutesOf(r.lt)
    if (gte === null && lt === null) return true
    if (gte !== null && lt !== null) {
      // gte >= lt 视为跨午夜（例如 22:00–02:00）
      return gte <= lt ? (nowMin >= gte && nowMin < lt) : (nowMin >= gte || nowMin < lt)
    }
    if (gte !== null) return nowMin >= gte
    return nowMin < lt
  }

  if (when.utc_hours && !rangeOk(when.utc_hours)) return false

  // any: [{ all: [ {utc_hours}, ... ] }, ...] —— 任一组合全命中即可
  if (Array.isArray(when.any)) {
    const hit = when.any.some((clause) => {
      if (!clause || typeof clause !== 'object') return false
      if (Array.isArray(clause.all)) return clause.all.every((sub) => (sub?.utc_hours ? rangeOk(sub.utc_hours) : true))
      return clause.utc_hours ? rangeOk(clause.utc_hours) : false
    })
    if (!hit) return false
  }

  return true
}

/** 该时刻该模型的倍率（默认 1）。多个条件同时命中时相乘。 */
export function factorAt(model, ts) {
  const list = model?.cost?.multipliers
  if (!Array.isArray(list) || list.length === 0) return 1
  const t = Number(ts)
  if (!Number.isFinite(t) || t <= 0) return 1
  let f = 1
  for (const m of list) {
    const factor = Number(m?.factor)
    if (!Number.isFinite(factor) || factor <= 0) continue
    if (whenMatches(m?.when, t)) f *= factor
  }
  return f
}

/** 这段时间里是否有任何倍率规则会生效（面板用来提示"含峰谷"）。 */
export function hasMultiplier(models) {
  for (const m of Object.values(models ?? {})) {
    if (Array.isArray(m?.cost?.multipliers) && m.cost.multipliers.length > 0) return true
  }
  return false
}

export function createSeries({ file, log }) {
  let broken = 0

  function append(rec) {
    const line = JSON.stringify(rec) + '\n'
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.appendFileSync(file, line, 'utf8')
      return true
    } catch (e) {
      log?.warn?.(`dsh-opencode-pool: 写 series 失败：${String((e && e.message) || e)}`)
      return false
    }
  }

  function readAll() {
    let text = ''
    try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
    const out = []
    broken = 0
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const r = JSON.parse(line)
        if (Number.isFinite(r?.t) && typeof r?.a === 'string') out.push(r)
        else broken += 1
      } catch { broken += 1 }
    }
    return out
  }

  function emptyAgg() { return { req: 0, p: 0, c: 0, o: 0, usd: 0, costKnown: 0, peakReq: 0, nu: 0 } }

  const keyOf = (a, m) => `${a}|${m}`

  /**
   * 一次算钱，分发到多个聚合桶（账号 / 模型 / 账号×模型 / 总计）。
   * 分开算会把 money() 跑四遍，21800+ 行时肉眼可见地卡。
   */
  function addTo(aggs, rec, models) {
    const p = Number(rec.p) || 0
    const c = Number(rec.c) || 0
    const o = Number(rec.o) || 0
    const model = models?.[rec.m]
    // 逐条按它**自己发生的时刻**判峰谷 —— 不能用"高峰请求占比"去插值
    const isPeak = factorAt(model, rec.t) > 1
    const usd = money(model, rec, rec.t)
    for (const agg of aggs) {
      if (!agg) continue
      agg.req += 1
      agg.p += p
      agg.c += c
      agg.o += o
      if (rec.nu) agg.nu += 1
      if (isPeak) agg.peakReq += 1
      if (usd === null) agg.costKnown = 0
      else { agg.usd += usd; agg.costKnown = 1 }
    }
  }

  /**
   * range: 'today' | 'day' | 'week' | 'month'
   *   day 需要 `date`（YYYY-MM-DD，按本机时区）
   * 返回按桶聚合的结果（day/today = 24 个整点；week = 7 天；month = 当月每天）
   */
  function buckets({ range = 'today', date, now = Date.now(), models = {}, accounts = [] } = {}) {
    const t = Number(now) || Date.now()
    let from
    let count
    let stepMs
    let labelFor
    let effective = range

    const explicitDay = (() => {
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
      const [y, m, d] = date.split('-').map(Number)
      const dt = new Date(y, m - 1, d, 0, 0, 0, 0)
      return Number.isFinite(dt.getTime()) ? dt.getTime() : null
    })()

    if (range === 'week') {
      from = startOfWeek(t)
      count = 7
      stepMs = DAY
      labelFor = (i) => {
        const d = new Date(from + i * DAY)
        return `${d.getMonth() + 1}/${d.getDate()}`
      }
    } else if (range === 'month') {
      from = startOfMonth(t)
      const d = new Date(from)
      const days = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
      count = days
      stepMs = DAY
      labelFor = (i) => String(i + 1)
    } else if (range === 'day' || explicitDay !== null) {
      effective = 'day'
      from = explicitDay ?? startOfDay(t)
      count = 24
      stepMs = 3600 * 1000
      labelFor = (i) => `${String(i).padStart(2, '0')}:00`
    } else {
      from = startOfDay(t)
      count = 24
      stepMs = 3600 * 1000
      labelFor = (i) => `${String(i).padStart(2, '0')}:00`
    }

    const to = from + count * stepMs
    const list = Array.from({ length: count }, (_, i) => ({
      i,
      label: labelFor(i),
      from: from + i * stepMs,
      byAccount: {},
      byModel: {},
      byAccountModel: {},
      byKind: {},
      total: emptyAgg(),
    }))
    const totals = emptyAgg()
    const totalsByModel = {}
    const totalsByAccountModel = {}
    const totalsByKind = {}
    const days = new Set()
    let firstAt = null
    let lastAt = null

    const recs = readAll()
    for (const rec of recs) {
      if (!firstAt || rec.t < firstAt) firstAt = rec.t
      if (!lastAt || rec.t > lastAt) lastAt = rec.t
      days.add(new Date(rec.t).toLocaleDateString('sv-SE'))
    }

    for (const rec of recs) {
      if (rec.t < from || rec.t >= to) continue
      const idx = Math.floor((rec.t - from) / stepMs)
      const b = list[idx]
      if (!b) continue
      const aid = typeof rec.a === 'string' ? rec.a : 'unknown'
      const mid = typeof rec.m === 'string' && rec.m ? rec.m : 'unknown'
      const k = keyOf(aid, mid)
      // ★ 途径：老记录（改动之前写的）没有 `api` 字段 ⇒ 显式归到「未标记」，
      //   绝不能猜成某个途径 —— 那等于把未知当已知。
      const kind = typeof rec.api === 'string' && rec.api ? rec.api : '未标记'
      addTo([
        b.total,
        totals,
        b.byAccount[aid] ?? (b.byAccount[aid] = emptyAgg()),
        b.byModel[mid] ?? (b.byModel[mid] = emptyAgg()),
        b.byAccountModel[k] ?? (b.byAccountModel[k] = emptyAgg()),
        b.byKind[kind] ?? (b.byKind[kind] = emptyAgg()),
        totalsByModel[mid] ?? (totalsByModel[mid] = emptyAgg()),
        totalsByAccountModel[k] ?? (totalsByAccountModel[k] = emptyAgg()),
        totalsByKind[kind] ?? (totalsByKind[kind] = emptyAgg()),
      ], rec, models)
    }

    return {
      range: effective,
      from,
      to,
      date: new Date(from).toLocaleDateString('sv-SE'),
      stepMs,
      buckets: list.map((b) => ({
        label: b.label,
        from: b.from,
        byAccount: b.byAccount,
        byModel: b.byModel,
        byAccountModel: b.byAccountModel,
        byKind: b.byKind,
        total: b.total,
      })),
      totals,
      totalsByModel,
      totalsByAccountModel,
      totalsByKind,
      days: Array.from(days).sort().reverse().slice(0, 180),
      firstAt,
      lastAt,
      hasMultiplier: hasMultiplier(models),
      accounts: accounts.map((a) => ({ id: a.id, label: a.label })),
      models: Object.keys(totalsByModel).sort((x, y) => totalsByModel[y].usd - totalsByModel[x].usd),
      brokenLines: broken,
    }
  }

  function stats() {
    try { return { file, bytes: fs.statSync(file).size } } catch { return { file, bytes: 0 } }
  }

  /**
   * 每个账号的累计（含峰谷倍率），并带**按模型细分**。
   * 面板的卡片花费与趋势图用**同一套**算法，否则同一笔钱在两处显示不同数，等于没有口径。
   * 缓存按「文件大小 + mtime」失效，21800+ 行全量扫描约几十毫秒，不值得每帧重算。
   */
  let cacheKey = ''
  let cacheVal = null
  function totalsByAccount(models) {
    let key = 'na'
    try {
      const st = fs.statSync(file)
      key = `${st.size}:${st.mtimeMs}`
    } catch { /* 没有文件就每次都算（很快） */ }
    if (cacheVal && key === cacheKey) return cacheVal

    const out = {}
    for (const rec of readAll()) {
      const aid = typeof rec.a === 'string' ? rec.a : 'unknown'
      const mid = typeof rec.m === 'string' && rec.m ? rec.m : 'unknown'
      const a = out[aid] ?? (out[aid] = { ...emptyAgg(), byModel: {} })
      if (!a.byModel) a.byModel = {}
      const m = a.byModel[mid] ?? (a.byModel[mid] = emptyAgg())
      addTo([a, m], rec, models)
    }
    cacheKey = key
    cacheVal = out
    return out
  }

  return { append, readAll, buckets, stats, totalsByAccount }
}

export const SERIES_HELPERS = { startOfDay, startOfWeek, startOfMonth }
