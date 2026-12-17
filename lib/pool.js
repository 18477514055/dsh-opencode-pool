/**
 * dsh-opencode-pool · 选号器 + 额度探测
 * ============================================================================
 * 语义（由 28 条问答定死，别"优化"）：
 *  · 号序全局唯一，默认用「号序里第一个还可用」的号 —— 不是池、不轮询、不按负载分摊
 *  · 某个对话可以钉住某号（不动全局默认）；钉的号耗尽 ⇒ 自动越权 + 明确提示
 *  · 任一窗口（5h/周/月）达阈值就算不可用；阈值每号单独配，默认 95
 *  · 耗尽后冷却到上游给的 resetsAt；主号恢复后立即切回（含运行中的对话）
 *  · 探测失败 ⇒ 标记「未知」，**仍然可用**（不能因为探测坏了就不干活）
 *  · 请求路径上**只读内存缓存**，绝不同步发探测（Q12：附加延迟 < 50ms）
 */

import { WINDOWS, normalizeThreshold } from './store.js'

const DEFAULT_UPSTREAM = 'https://opencode.ai/inference/go/v1'
const STALE_MS = 90_000          // 超过这个时间没探测过 ⇒ 后台补一次（不阻塞请求）
const QUOTA_COOLDOWN_MS = 5 * 60_000 // 撞 429 后先冷却 5 分钟，等探测把 resetsAt 拿回来

export class PoolExhaustedError extends Error {
  constructor(message) {
    super(message || '所有号的额度都已耗尽')
    this.name = 'PoolExhaustedError'
    this.code = 'POOL_EXHAUSTED'
  }
}

function nowMs() { return Date.now() }

function maxResetAt(windows, usage) {
  let out = 0
  for (const w of windows) {
    const t = Date.parse(usage?.[w]?.resetsAt ?? '')
    if (Number.isFinite(t) && t > out) out = t
  }
  return out
}

export function createPool({ accountsDoc, sessionsDoc, runtimeDoc, series, log, config }) {
  const upstream = (config?.upstreamBase || DEFAULT_UPSTREAM).replace(/\/+$/, '')
  const probeIntervalMs = clampInt(config?.probeIntervalMs, 5_000, 3_600_000, 60_000)
  const catalogIntervalMs = clampInt(config?.catalogIntervalMs, 60_000, 24 * 3_600_000, 30 * 60_000)

  let timer = null
  let catalogTimer = null
  let stopped = false
  let probing = null // 单飞：同一时刻只跑一轮探测

  // ── 小工具 ──────────────────────────────────────────────────────────────

  function accounts() { return accountsDoc.data.accounts ?? {} }
  function order() { return (accountsDoc.data.order ?? []).filter((id) => accounts()[id]) }
  function rt() { return runtimeDoc.data }

  function recordSwitch(from, to, reason) {
    const list = rt().switches ?? (rt().switches = [])
    list.push({ at: nowMs(), from: from ?? null, to: to ?? null, reason: String(reason ?? '') })
    if (list.length > 50) list.splice(0, list.length - 50)
    rt().active = to ?? null
    runtimeDoc.touch('switch')
  }

  function accountReady(id) {
    const a = accounts()[id]
    if (!a || !a.enabled || !a.key) return false
    const cd = rt().cooldown?.[id]
    if (Number.isFinite(cd) && cd > nowMs()) return false
    const u = rt().usage?.[id]
    if (!u) return true // 未知 ⇒ 可用（Q13）
    const th = a.threshold ?? {}
    for (const w of WINDOWS) {
      const p = Number(u?.[w]?.percent)
      if (Number.isFinite(p) && p >= Number(th[w] ?? 95)) return false
    }
    return true
  }

  /** 会话钉号：沿 parentSession 链向上找（子代理继承父对话的选择）。 */
  function pinnedFor(sessionId, ctx) {
    if (!sessionId) return null
    const pins = sessionsDoc.data.pins ?? {}
    let sid = String(sessionId)
    for (let depth = 0; depth < 8 && sid; depth += 1) {
      const hit = pins[sid]
      if (typeof hit === 'string' && accounts()[hit]) return { id: hit, via: sid === String(sessionId) ? 'self' : 'parent' }
      let header
      try { header = ctx?.sessions?.get?.(sid)?.header } catch { header = undefined }
      const parent = header?.parentSession
      sid = typeof parent === 'string' ? parent : ''
    }
    return null
  }

  /**
   * 选号。**同步**，只读内存。
   * @returns {{ id: string, pinned: boolean, overflowFrom?: string }}
   */
  function pick({ sessionId, ctx, dryRun = false } = {}) {
    const pin = pinnedFor(sessionId, ctx)
    const list = order()
    if (list.length === 0) throw new PoolExhaustedError('还没有配置任何 opencode 账号')

    if (pin && accountReady(pin.id)) return { id: pin.id, pinned: true }

    for (const id of list) if (accountReady(id)) {
      if (pin && pin.id !== id) {
        // 钉的号不可用 ⇒ 越权。这是"实际在服务"的号，dryRun 时也要如实报告。
        if (!dryRun && rt().active !== id) recordSwitch(rt().active, id, '钉的号不可用，越权')
        return { id, pinned: false, overflowFrom: pin.id }
      }
      if (!dryRun && rt().active !== id) recordSwitch(rt().active, id, '按号序切换')
      return { id, pinned: false }
    }

    // 全都不可用：如果钉的号还算"有 key 只是没额度"，也给出明确原因
    const anyEnabled = list.some((id) => accounts()[id]?.enabled && accounts()[id]?.key)
    throw new PoolExhaustedError(
      anyEnabled
        ? `所有号的额度都已耗尽（${list.map((id) => accounts()[id]?.label ?? id).join(' / ')}）`
        : '没有启用中的可用账号',
    )
  }

  /**
   * 只读探测：**本对话此刻会由哪个号服务**。
   * ★ 面板按钮显示「正在处理本对话请求的那个号」，不是全局号、也不是钉的号。
   *   peek 不写切换记录、不改 runtime，纯查询 ⇒ 可以随时被面板调用。
   *   失败（全耗尽）返回 null 而不是抛，面板据此显示占位。
   */
  function peek({ sessionId, ctx } = {}) {
    try {
      return pick({ sessionId, ctx, dryRun: true })
    } catch {
      return null
    }
  }

  /**
   * 记录"这个会话最近一次真的被谁服务了"。
   * 与 peek 的区别：peek 是"接下来会用它"，lastUsed 是"上次真用了它"。
   * 两者在稳态下一致；越权/切换刚发生时，lastUsed 才是既成事实。
   */
  function noteServed(sessionId, accountId) {
    if (!sessionId || !accountId) return
    const map = rt().lastUsed ?? (rt().lastUsed = {})
    map[String(sessionId)] = { id: accountId, at: nowMs() }
    // 只留最近 800 条，避免 runtime.json 无限膨胀
    const keys = Object.keys(map)
    if (keys.length > 800) {
      keys.sort((a, b) => (map[a]?.at ?? 0) - (map[b]?.at ?? 0))
      for (const k of keys.slice(0, keys.length - 800)) delete map[k]
    }
    runtimeDoc.touch('lastUsed')
  }

  /** 某个会话的"正在服务"状态：peek（接下来）+ lastUsed（上次真用）+ 钉号。 */
  function sessionState(sessionId, ctx) {
    const pin = pinnedFor(sessionId, ctx)
    const peeked = peek({ sessionId, ctx })
    const last = sessionId ? rt().lastUsed?.[String(sessionId)] ?? null : null
    // 判定"正在服务"：优先既成事实 lastUsed；拿不到就用 peek 的结果（下次请求会用它）
    const serving = last?.id && accounts()[last.id] ? last.id : peeked?.id ?? null
    return {
      sessionId: sessionId ?? null,
      pin: pin ? { id: pin.id, via: pin.via } : null,
      peeked: peeked ? { id: peeked.id, pinned: peeked.pinned, overflowFrom: peeked.overflowFrom ?? null } : null,
      lastUsed: last ? { id: last.id, at: last.at } : null,
      serving,
    }
  }

  // ── 探测 ────────────────────────────────────────────────────────────────

  async function fetchUsage(key) {
    const res = await fetch(`${upstream}/usage`, {
      headers: { Authorization: `Bearer ${key}`, 'x-opencode-session': 'dsh-opencode-pool-probe' },
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 120)}`)
    const json = JSON.parse(text)
    const u = json?.usage ?? json
    const out = { fetchedAt: nowMs(), error: null }
    for (const w of WINDOWS) {
      const src = u?.[w] ?? {}
      out[w] = { percent: Number(src.percent), status: src.status ?? 'ok', resetsAt: src.resetsAt ?? null }
    }
    return out
  }

  /** 官方模型目录：`go.monthly_usage`（月额度美元）与 `cost`（单价 + 峰谷倍率）。 */
  async function fetchCatalog(key) {
    const res = await fetch(`${upstream}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(20_000),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 120)}`)
    const json = JSON.parse(text)
    const list = Array.isArray(json?.data) ? json.data : []
    const models = {}
    for (const m of list) {
      if (!m || typeof m.id !== 'string') continue
      models[m.id] = {
        id: m.id,
        name: typeof m.name === 'string' ? m.name : m.id,
        context: Number(m?.limit?.context) || null,
        monthlyUsage: Number(m?.go?.monthly_usage?.go) || null,
        cost: m?.cost ?? null,
      }
    }
    return { fetchedAt: nowMs(), models }
  }

  async function probeOne(id) {
    const a = accounts()[id]
    if (!a || !a.key) return
    try {
      const u = await fetchUsage(a.key)
      rt().usage[id] = u
      // 达阈值的窗口 ⇒ 冷却到它自己给的重置时间（Q14）
      const th = a.threshold ?? {}
      const hit = WINDOWS.filter((w) => Number.isFinite(u?.[w]?.percent) && u[w].percent >= Number(th[w] ?? 95))
      if (hit.length > 0) {
        const until = maxResetAt(hit, u)
        if (until > nowMs()) {
          rt().cooldown[id] = until
          if (rt().active === id) recordSwitch(id, null, `${hit.map((w) => w).join('/')} 达阈值，冷却到 ${new Date(until).toISOString()}`)
        }
      } else if (rt().cooldown?.[id]) {
        delete rt().cooldown[id]
      }
    } catch (e) {
      const prev = rt().usage?.[id] ?? {}
      rt().usage[id] = { ...prev, fetchedAt: nowMs(), error: String((e && e.message) || e).slice(0, 300) }
      log?.warn?.(`dsh-opencode-pool: 探测 ${id} 失败：${rt().usage[id].error}`)
    }
    runtimeDoc.touch('probe')
  }

  /** 单飞：并发调用共享同一轮，不会打出多份探测。 */
  function probeAll(reason = 'timer') {
    if (stopped) return Promise.resolve([])
    if (probing) return probing
    probing = (async () => {
      const ids = order().filter((id) => accounts()[id]?.key)
      await Promise.all(ids.map((id) => probeOne(id)))
      // 目录用「当前可用」的号去拉：别拿一个已经耗尽的号去拉公共目录
      const firstKey = (order().find((id) => accountReady(id)) ?? order()[0])
        ? accounts()[order().find((id) => accountReady(id)) ?? order()[0]]?.key
        : undefined
      const cat = rt().catalog
      if (firstKey && (!cat || nowMs() - Number(cat.fetchedAt || 0) > catalogIntervalMs)) {
        try { rt().catalog = await fetchCatalog(firstKey); runtimeDoc.touch('catalog') } catch (e) {
          log?.warn?.(`dsh-opencode-pool: 拉模型目录失败：${String((e && e.message) || e).slice(0, 200)}`)
        }
      }
      return ids
    })().catch((e) => { log?.warn?.(`dsh-opencode-pool: 探测轮次异常：${String((e && e.message) || e)}`) })
      .finally(() => { probing = null })
    return probing
  }

  /** 请求路径调用：缓存过期就在后台补，**不 await**。 */
  function ensureFresh(sessionId) {
    const ids = order().filter((id) => accounts()[id]?.key)
    if (ids.length === 0) return
    const stale = ids.some((id) => {
      const t = rt().usage?.[id]?.fetchedAt
      return !Number.isFinite(t) || nowMs() - t > STALE_MS
    })
    if (stale) void probeAll('stale')
  }

  /** 撞 429 / 额度文案：立刻冷却该号并触发一次刷新，然后由代理换号重试。 */
  function markQuotaExceeded(id) {
    if (!id || !accounts()[id]) return
    rt().cooldown[id] = nowMs() + QUOTA_COOLDOWN_MS
    if (rt().active === id) recordSwitch(id, null, '上游报额度耗尽')
    runtimeDoc.touch('quota')
    void probeAll('quota')
  }

  function recordRequest(id, usage, model, kind) {
    if (!id) return
    const s = rt().stats?.[id] ?? (rt().stats[id] = {
      requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, byModel: {},
    })
    if (!s.byModel || typeof s.byModel !== 'object') s.byModel = {}
    s.requests += 1
    // 兼容三种协议的 usage 字段名：
    //   chat/completions: prompt_tokens / completion_tokens / prompt_tokens_details.cached_tokens
    //   responses:        input_tokens  / output_tokens  / input_tokens_details.cached_tokens
    //   anthropic messages: input_tokens / output_tokens / cache_read_input_tokens
    //   google generateContent: promptTokenCount / candidatesTokenCount / cachedContentTokenCount
    const p = Number(
      usage?.prompt_tokens
      ?? usage?.input_tokens
      ?? usage?.promptTokenCount,
    )
    const c = Number(
      usage?.completion_tokens
      ?? usage?.output_tokens
      ?? usage?.candidatesTokenCount,
    )
    const cached = Number(
      usage?.prompt_tokens_details?.cached_tokens
      ?? usage?.input_tokens_details?.cached_tokens
      ?? usage?.cache_read_input_tokens
      ?? usage?.cachedContentTokenCount
      ?? 0,
    )
    if (Number.isFinite(p)) s.promptTokens += p
    if (Number.isFinite(c)) s.completionTokens += c
    if (Number.isFinite(cached)) s.cachedTokens += cached

    // 按模型分开记：面板要拿官方单价（catalog.cost）现算花费，而不是写死价目表。
    const key = typeof model === 'string' && model ? model : 'unknown'
    const m = s.byModel[key] ?? (s.byModel[key] = { requests: 0, prompt: 0, completion: 0, cached: 0 })
    m.requests += 1
    if (Number.isFinite(p)) m.prompt += p
    if (Number.isFinite(c)) m.completion += c
    if (Number.isFinite(cached)) m.cached += cached
    runtimeDoc.touch('stats')

    // 时序：只落 token（不落钱），读的时候按当时的官方单价现算
    // ★ 无条件写一行 —— 以前只在抠到 usage 时才写，导致响应格式一变
    //   （如 responses 的大事件被截断）这些请求在面板上**彻底不存在**，
    //   请求数和 token 一起消失。现在抠不到也记一条，用 `nu` 标记，
    //   面板就能把「漏记」和「真的 0 消耗」区分开。
    // ★ 途径字段叫 `api`，不叫 `k` —— `k` 已是 backfill 的幂等键，不能占用。
    if (series) {
      const rec = {
        t: nowMs(),
        a: id,
        m: key,
        p: Number.isFinite(p) ? Math.round(p) : 0,
        c: Number.isFinite(cached) ? Math.round(cached) : 0,
        o: Number.isFinite(c) ? Math.round(c) : 0,
      }
      if (typeof kind === 'string' && kind) rec.api = kind
      if (!Number.isFinite(p)) rec.nu = 1
      series.append(rec)
    }
  }

  /** 改名（用户手动）。空名不允许；名字不带序号。 */
  function rename(id, label) {
    const a = accounts()[id]
    if (!a) throw new Error(`没有这个号：${id}`)
    const next = String(label ?? '').trim().slice(0, 40)
    if (!next) throw new Error('名字不能为空')
    a.label = next
    accountsDoc.touch('rename')
    return a.label
  }

  function seriesBuckets(range, date) {
    if (!series) return null
    return series.buckets({
      range,
      date,
      models: rt().catalog?.models ?? {},
      accounts: order().map((id) => ({ id, label: accounts()[id]?.label ?? id })),
    })
  }

  // ── 给面板看的快照（不含密钥） ──────────────────────────────────────────

  function snapshot() {
    // 「当前生效」要反映事实：记录的 active 若已不可用，就落到号序里第一个可用的号
    const effectiveActive = (() => {
      const cur = rt().active
      if (cur && accountReady(cur)) return cur
      const first = order().find((id) => accountReady(id))
      return first ?? cur ?? null
    })()
    let seriesTotals = null
    try {
      seriesTotals = series ? series.totalsByAccount(rt().catalog?.models ?? {}) : null
    } catch (e) {
      log?.warn?.(`dsh-opencode-pool: 统计累计失败：${String((e && e.message) || e)}`)
    }
    const list = order().map((id) => {
      const a = accounts()[id]
      const u = rt().usage?.[id] ?? null
      // 累计花费与趋势图同源（series），含峰谷倍率
      const tot = seriesTotals?.[id] ?? null
      return {
        id,
        label: a.label,
        enabled: a.enabled,
        threshold: a.threshold,
        hasKey: Boolean(a.key),
        keyMask: a.key ? `••••${a.key.slice(-4)}` : '',
        usage: u ? { ...u } : null,
        ready: accountReady(id),
        cooldownUntil: rt().cooldown?.[id] ?? null,
        stats: rt().stats?.[id] ?? null,
        cost: tot
          ? {
            usd: tot.usd,
            req: tot.req,
            prompt: tot.p,
            cached: tot.c,
            completion: tot.o,
            peakReq: tot.peakReq,
            known: tot.costKnown === 1,
            // 账号内再按模型细分
            byModel: Object.fromEntries(Object.entries(tot.byModel ?? {}).map(([mid, v]) => [mid, {
              req: v.req, usd: v.usd, p: v.p, c: v.c, o: v.o, peakReq: v.peakReq, known: v.costKnown === 1,
            }])),
          }
          : null,
      }
    })
    return {
      upstream,
      order: list.map((x) => x.id),
      accounts: list,
      active: effectiveActive,
      switches: (rt().switches ?? []).slice(-20),
      catalog: rt().catalog
        ? { fetchedAt: rt().catalog.fetchedAt, models: rt().catalog.models ?? {} }
        : null,
      probing: Boolean(probing),
      dataFiles: {
        accounts: accountsDoc.file,
        sessions: sessionsDoc.file,
        runtime: runtimeDoc.file,
      },
      corrupt: {
        accounts: accountsDoc.corrupt ? accountsDoc.error : null,
        sessions: sessionsDoc.corrupt ? sessionsDoc.error : null,
        runtime: runtimeDoc.corrupt ? runtimeDoc.error : null,
      },
    }
  }

  // ── 面板动作 ────────────────────────────────────────────────────────────

  function setOrder(ids) {
    if (!Array.isArray(ids)) throw new Error('order 必须是数组')
    const acc = accounts()
    const clean = ids.filter((id, i) => typeof id === 'string' && acc[id] && ids.indexOf(id) === i)
    for (const id of Object.keys(acc)) if (!clean.includes(id)) clean.push(id)
    accountsDoc.data.order = clean
    accountsDoc.touch('order')
    return clean
  }

  function setThreshold(id, patch) {
    const a = accounts()[id]
    if (!a) throw new Error(`没有这个号：${id}`)
    a.threshold = normalizeThreshold({ ...a.threshold, ...(patch ?? {}) })
    accountsDoc.touch('threshold')
    return a.threshold
  }

  function toggle(id, enabled) {
    const a = accounts()[id]
    if (!a) throw new Error(`没有这个号：${id}`)
    a.enabled = enabled !== false
    if (!a.enabled) delete rt().cooldown?.[id]
    accountsDoc.touch('toggle')
    return a.enabled
  }

  function upsertAccount({ id, label, key, enabled }) {
    const acc = accounts()
    let target = id
    if (!target || !acc[target]) {
      target = `a${Object.keys(acc).length + 1}`
      while (acc[target]) target = `a${Number(target.slice(1)) + 1}`
      acc[target] = {
        id: target,
        label: String(label ?? `号${Object.keys(acc).length + 1}`).slice(0, 40),
        key: String(key ?? '').trim(),
        enabled: enabled !== false,
        threshold: normalizeThreshold(null),
        addedAt: nowMs(),
        note: '',
      }
      accountsDoc.data.order = [...order(), target]
    } else {
      if (typeof label === 'string' && label.trim()) acc[target].label = label.trim().slice(0, 40)
      if (typeof key === 'string' && key.trim()) acc[target].key = key.trim()
      if (typeof enabled === 'boolean') acc[target].enabled = enabled
    }
    accountsDoc.touch('upsert')
    return target
  }

  function removeAccount(id) {
    const acc = accounts()
    if (!acc[id]) throw new Error(`没有这个号：${id}`)
    delete acc[id]
    accountsDoc.data.order = order().filter((x) => x !== id)
    delete rt().usage?.[id]
    delete rt().cooldown?.[id]
    delete rt().stats?.[id]
    accountsDoc.touch('remove')
    runtimeDoc.touch('remove')
    return true
  }

  function setPin(sessionId, accountId) {
    const pins = sessionsDoc.data.pins ?? (sessionsDoc.data.pins = {})
    if (!accountId) delete pins[sessionId]
    else {
      if (!accounts()[accountId]) throw new Error(`没有这个号：${accountId}`)
      pins[sessionId] = accountId
    }
    sessionsDoc.touch('pin')
    return pins[sessionId] ?? null
  }

  function getPin(sessionId, ctx) {
    return pinnedFor(sessionId, ctx)
  }

  function start() {
    stopped = false
    const tick = () => { if (!stopped) void probeAll('timer') }
    void probeAll('start')
    timer = setInterval(tick, probeIntervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  function stop() {
    stopped = true
    if (timer) { clearInterval(timer); timer = null }
    if (catalogTimer) { clearInterval(catalogTimer); catalogTimer = null }
  }

  return {
    start, stop, pick, peek, noteServed, sessionState, snapshot, ensureFresh, markQuotaExceeded, recordRequest,
    probeAll, setOrder, setThreshold, toggle, upsertAccount, removeAccount, setPin, getPin,
    rename, seriesBuckets,
    get seriesStats() { return series ? series.stats() : null },
    /** 只在真正转发时取一次明文密钥；面板快照永远不含它。 */
    getAccountKey: (id) => accounts()[id]?.key ?? '',
    get probeIntervalMs() { return probeIntervalMs },
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}
