/**
 * dsh-opencode-pool · 浏览器半边（浅色大弹窗 + 趋势图）
 * ============================================================================
 * 三处身份位之一：本文件里的 `id` 必须 = 包名 = cordis.patch.yml 的 id/name。
 *
 * 布局：输入框旁小按钮（显示 5h/周/月 三个额度）→ 居中大弹窗
 *       左栏＝账号（额度窗 / 阈值 / 钉号 / 改名 / 启停）
 *       右栏＝消耗趋势（今日各时段 / 本周 / 本月，按号堆叠）
 *
 * ★ 弹窗必须 portal 到 document.body：dock 祖先有 transform，position:fixed 会退化。
 */

window.__ModuleLoader__.load({
  id: 'dsh-opencode-pool',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React
    let ReactDOM = null
    try { ReactDOM = require('react-dom') } catch { ReactDOM = null }

    const API = '/opencode-pool'
    const SLOT = 'conversation.composer.dock'
    const WINDOWS = ['rolling', 'weekly', 'monthly']
    const WINDOW_LABEL = { rolling: '5 小时', weekly: '本周', monthly: '本月' }
    const WINDOW_SHORT = { rolling: '5h', weekly: '周', monthly: '月' }
    const PALETTE = ['#2f6fed', '#e0592c', '#16a34a', '#9333ea', '#0891b2', '#ca8a04', '#db2777']

    // ── 网络 ───────────────────────────────────────────────────────────────
    async function getState() {
      const r = await fetch(`${API}/state.json`, { headers: { accept: 'application/json' } })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.json()
    }
    async function getSeries(range, date) {
      const q = new URLSearchParams({ range })
      if (range === 'day' && date) q.set('date', date)
      const r = await fetch(`${API}/series.json?${q.toString()}`, { headers: { accept: 'application/json' } })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.json()
    }
    async function getSession(sessionId) {
      const r = await fetch(`${API}/session.json?sessionId=${encodeURIComponent(sessionId)}`, {
        headers: { accept: 'application/json' },
      })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.json()
    }

    async function act(body) {
      const r = await fetch(`${API}/action.json`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok || data.ok === false) throw new Error(data.error || `HTTP ${r.status}`)
      return data
    }

    // ── 小工具 ─────────────────────────────────────────────────────────────
    function pctText(v) { return Number.isFinite(Number(v)) ? `${Math.round(Number(v))}%` : '—' }
    function usdText(v) {
      const n = Number(v) || 0
      if (n === 0) return '$0'
      if (n < 0.01) return `$${n.toFixed(4)}`
      if (n < 10) return `$${n.toFixed(2)}`
      return `$${n.toFixed(1)}`
    }
    function kTok(n) {
      const v = Number(n) || 0
      if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`
      if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`
      if (v >= 1e3) return `${Math.round(v / 1e3)}K`
      return String(v)
    }
    function leftText(iso) {
      const t = Date.parse(iso ?? '')
      if (!Number.isFinite(t)) return '—'
      const ms = t - Date.now()
      if (ms <= 0) return '已重置'
      const m = Math.floor(ms / 60000)
      if (m < 60) return `${m} 分`
      const hh = Math.floor(m / 60)
      if (hh < 24) return `${hh} 时 ${m % 60} 分`
      return `${Math.floor(hh / 24)} 天 ${hh % 24} 时`
    }
    function todayStr() { return new Date().toLocaleDateString('sv-SE') }
    function shiftDate(dateStr, delta) {
      const [y, m, d] = String(dateStr).split('-').map(Number)
      const dt = new Date(y, (m || 1) - 1, d || 1)
      dt.setDate(dt.getDate() + delta)
      return dt.toLocaleDateString('sv-SE')
    }
    function colorOf(index) { return PALETTE[index % PALETTE.length] }

    function worstWindow(usage) {
      let worst = null
      for (const w of WINDOWS) {
        const p = Number(usage?.[w]?.percent)
        if (!Number.isFinite(p)) continue
        if (!worst || p > worst.percent) worst = { w, percent: p, resetsAt: usage[w].resetsAt }
      }
      return worst
    }

    /**
     * 按钮该显示哪个号：**正在为本对话服务的那个号**。
     *
     * ★ 设计要点：不是全局 active，也不是"钉住的号"。
     * ★ 2026-11-30 修正：`lastUsed` **必须有保质期**。
     *   原先只要 lastUsed 存在就优先，导致 20 小时前用过号3 的老对话，
     *   按钮一直显示号3 —— 而它现在发请求其实会走号2。
     *   规则：lastUsed 在 FRESH_MS 内才算"正在服务"（既成事实），过期就用 peeked（现在谁会接）。
     */
    const LAST_USED_FRESH_MS = 5 * 60 * 1000

    function pickServingAccount(accounts, session, now = Date.now(), freshMs = LAST_USED_FRESH_MS) {
      const list = Array.isArray(accounts) ? accounts : []
      if (!session) return { account: undefined, source: 'none' }
      const byId = (id) => (id ? list.find((a) => a.id === id) : undefined)

      const lastAt = Number(session.lastUsed?.at) || 0
      const fresh = lastAt > 0 && Number.isFinite(now) && now - lastAt <= freshMs
      const last = fresh ? byId(session.lastUsed?.id) : undefined
      if (last) return { account: last, source: 'lastUsed' }

      const peeked = byId(session.peeked?.id)
      if (peeked) {
        return {
          account: peeked,
          source: 'peeked',
          // 保留"上次是谁"用于提示，免得用户以为历史被抹掉了
          staleLastId: session.lastUsed?.id && session.lastUsed.id !== peeked.id ? session.lastUsed.id : null,
          staleLastAt: lastAt || null,
        }
      }

      const serving = byId(session.serving)
      if (serving) return { account: serving, source: 'serving' }
      return { account: undefined, source: 'none' }
    }

    /**
     * 账号累计花费现在**由宿主算好**（`a.cost`）—— 与趋势图同源、含峰谷倍率。
     * 这里只取月额度上限做分母展示，不再自己算钱（两处各算会算出两个数）。
     */
    function costOf(catalog, a) {
      if (!a?.cost) return null
      let mainModel = null
      let mainRequests = -1
      for (const [model, m] of Object.entries(a.stats?.byModel ?? {})) {
        if ((m.requests ?? 0) > mainRequests) { mainRequests = m.requests ?? 0; mainModel = model }
      }
      const allowance = mainModel ? Number(catalog?.models?.[mainModel]?.monthlyUsage) || null : null
      return { usd: a.cost.usd, req: a.cost.req, known: a.cost.known, peakReq: a.cost.peakReq, allowance }
    }

    // ── 组件：额度条 ───────────────────────────────────────────────────────
    function Bar({ value, threshold, color }) {
      const v = Math.max(0, Math.min(100, Number(value) || 0))
      const danger = v >= (threshold ?? 95)
      const warn = v >= Math.min(80, (threshold ?? 95) - 15)
      const fill = color || (danger ? '#d33a3f' : warn ? '#d98600' : '#1f9d63')
      return h('div', { className: 'dshop-bar' },
        h('div', { className: 'dshop-bar-fill', style: { width: `${v}%`, background: fill } }),
        h('div', { className: 'dshop-bar-thr', style: { left: `${Math.min(100, threshold ?? 95)}%` } }))
    }

    // ── 组件：趋势图 ───────────────────────────────────────────────────────
    /**
     * group 决定柱子怎么堆：
     *   account —— 按号堆（默认）
     *   model   —— 按模型堆（跨号合计）
     *   combo   —— 按「号 × 模型」堆（最细，能看出某号某模型花多少）
     *
     * ★ labels: key → **当前全名**。tooltip 里绝不出现 `a1`/`a2` 这种内部 id
     *   （白框空间不限，直接写全名，且改名后自动跟随）。
     */
    /**
     * 趋势图柱高单位判定：true = 按美元，false = 按 token。
     *
     * ★ 只要区间里**任何一个系列**有「有 token 但 usd 为 0」的桶（免费模型 / 目录里没价的模型），
     *   就必须改用 token —— 否则按美元画时这些桶 valueOf=0，会被 `v <= 0` 整根跳过，
     *   免费模型的用量在图上直接消失（2026-12-16 用户实测：今天 9 个时段只画出 3 根）。
     * ★ 必须遍历 seriesKeys 而不是只看 total：按模型分组时 total 含付费模型（usd>0），
     *   但免费模型自己那一列 usd 仍是 0。
     */
    function chartUsesUsd(buckets, seriesKeys) {
      const zeroWithTokens = (buckets ?? []).some((b) => (seriesKeys ?? []).some((k) => {
        const agg = b?.series?.[k]
        if (!agg) return false
        const t = (Number(agg.p) || 0) + (Number(agg.o) || 0)
        return t > 0 && (Number(agg.usd) || 0) <= 0
      }))
      if (zeroWithTokens) return false
      return (buckets ?? []).some((b) => (b?.total?.usd ?? 0) > 0)
    }

    function TrendChart({ data, seriesKeys, colors, labels }) {
      const W = 460
      const H = 168
      const padBottom = 22
      const padTop = 8
      if (!data || !Array.isArray(data.buckets)) return h('div', { className: 'dshop-empty' }, '暂无数据')

      const buckets = data.buckets
      const useUsd = chartUsesUsd(buckets, seriesKeys)
      const valueOf = (agg) => (useUsd ? Number(agg?.usd) || 0 : (Number(agg?.p) || 0) + (Number(agg?.o) || 0))
      const max = Math.max(1e-9, ...buckets.map((b) => valueOf(b.total)))
      const n = buckets.length
      const gap = n > 12 ? 2 : 6
      const bw = Math.max(2, (W - gap * (n - 1)) / n)
      const scale = (H - padBottom - padTop) / max
      const nameOf = (key) => (labels && labels[key]) || key

      const rects = []
      buckets.forEach((b, bi) => {
        let y = H - padBottom
        for (const key of seriesKeys) {
          const agg = b.series?.[key]
          const v = valueOf(agg)
          if (v <= 0) continue
          const hh = Math.max(1, v * scale)
          y -= hh
          rects.push(h('rect', {
            key: `${bi}-${key}`,
            x: bi * (bw + gap),
            y,
            width: bw,
            height: hh,
            fill: colors[key] || '#9aa0a6',
            rx: 1.5,
          }, h('title', null,
            `${nameOf(key)}\n${b.label} · ${usdText(agg.usd)} · ${agg.req} 次 · ${kTok((agg.p || 0) + (agg.o || 0))} token`)))
        }
      })

      const ticks = n <= 8 ? buckets.map((b, i) => i) : n === 24 ? [0, 6, 12, 18, 23] : [0, Math.floor((n - 1) / 2), n - 1]
      return h('svg', { className: 'dshop-chart', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': '消耗趋势' },
        h('line', { x1: 0, y1: H - padBottom, x2: W, y2: H - padBottom, stroke: 'rgba(0,0,0,.14)', strokeWidth: 1 }),
        rects,
        ticks.map((i) => h('text', {
          key: `t${i}`,
          x: Math.min(W - 12, Math.max(12, i * (bw + gap) + bw / 2)),
          y: H - 6,
          fontSize: 10,
          fill: '#8a8a92',
          textAnchor: 'middle',
        }, buckets[i]?.label ?? '')))
    }

    // ── 组件：账号卡 ───────────────────────────────────────────────────────
    function AccountCard({ a, index, total, color, sessionPin, busy, onAct, catalog }) {
      const [open, setOpen] = useState(false)
      const [renaming, setRenaming] = useState(false)
      const [name, setName] = useState(a.label)
      const [th, setTh] = useState(a.threshold)
      useEffect(() => { setTh(a.threshold) }, [a.id, a.threshold.rolling, a.threshold.weekly, a.threshold.monthly])
      useEffect(() => { setName(a.label) }, [a.label])

      const worst = worstWindow(a.usage)
      const pinned = sessionPin === a.id
      const cd = Number.isFinite(Number(a.cooldownUntil)) && Number(a.cooldownUntil) > Date.now()
      const cost = costOf(catalog, a)

      return h('div', { className: `dshop-card${a.ready ? '' : ' dshop-card-off'}` },
        h('div', { className: 'dshop-card-head' },
          h('div', { className: 'dshop-card-title' },
            h('span', { className: 'dshop-dot', style: { background: a.ready ? color : '#c2c2c8' } }),
            renaming
              ? h('input', {
                className: 'dshop-input name', autoFocus: true, value: name,
                onChange: (e) => setName(e.target.value),
                onKeyDown: (e) => { if (e.key === 'Enter') { onAct({ action: 'rename', id: a.id, label: name }); setRenaming(false) } },
                onBlur: () => { onAct({ action: 'rename', id: a.id, label: name }); setRenaming(false) },
              })
              : h('span', { className: 'dshop-name' }, a.label),
            pinned ? h('span', { className: 'dshop-badge pin' }, '本对话钉住') : null,
            !a.enabled ? h('span', { className: 'dshop-badge off' }, '已停用') : null,
            cd ? h('span', { className: 'dshop-badge warn' }, '冷却中') : null,
            !a.hasKey ? h('span', { className: 'dshop-badge err' }, '缺密钥') : null),
          h('div', { className: 'dshop-card-ops' },
            h('button', {
              className: `dshop-btn sm${pinned ? ' primary' : ''}`, disabled: busy,
              onClick: () => onAct({ action: 'pin', id: pinned ? null : a.id }),
            }, pinned ? '取消钉住' : '钉住本对话'),
            h('button', { className: 'dshop-btn sm', disabled: busy, onClick: () => setRenaming(true) }, '改名'),
            h('button', { className: 'dshop-btn sm', disabled: busy, onClick: () => setOpen(!open) }, open ? '收起' : '设置'))),

        h('div', { className: 'dshop-windows' }, WINDOWS.map((w) => {
          const p = a.usage?.[w]?.percent
          return h('div', { className: 'dshop-win', key: w },
            h('div', { className: 'dshop-win-top' },
              h('span', { className: 'dshop-win-label' }, WINDOW_LABEL[w]),
              h('span', { className: 'dshop-win-pct' }, pctText(p))),
            h(Bar, { value: p, threshold: th?.[w] }),
            h('div', { className: 'dshop-win-foot' }, a.usage?.[w]?.resetsAt ? `${leftText(a.usage[w].resetsAt)}后重置` : '—'))
        })),

        h('div', { className: 'dshop-meta' },
          a.usage?.error
            ? h('span', { className: 'dshop-err', title: a.usage.error }, '探测失败（仍按号序使用）')
            : h('span', null, worst ? `最紧：${WINDOW_LABEL[worst.w]} ${pctText(worst.percent)}` : '尚未探测'),
          a.stats ? h('span', null, `· ${a.stats.requests} 次 · ${kTok(a.stats.promptTokens + a.stats.completionTokens)} token`) : null,
          cost
            ? h('span', { className: 'dshop-cost', title: `按官方单价 × 峰谷倍率逐条现算，只统计经本插件代理的请求${cost.known ? '' : '；有模型查不到价格，未计入'}` },
              `· ≈${usdText(cost.usd)}`,
              cost.peakReq > 0 ? h('span', { className: 'dshop-peak' }, ` （含高峰 ${cost.peakReq} 次×2）`) : null,
              cost.allowance ? h('span', { className: 'dshop-dim' }, ` / 月额度 $${cost.allowance}`) : null)
            : null,
          h('span', { className: 'dshop-dim' }, `· ${a.keyMask || '未设置密钥'}`)),

        // 号内再按模型细分：多于一个模型时才显示，一个模型时没必要占地方
        (() => {
          const by = a.cost?.byModel ?? {}
          const list = Object.entries(by).filter(([, v]) => (v.req ?? 0) > 0)
          if (list.length < 2) return null
          list.sort((x, y) => (y[1].usd ?? 0) - (x[1].usd ?? 0))
          return h('div', { className: 'dshop-models' }, list.map(([mid, v]) => h('span', {
            key: mid, className: 'dshop-mchip',
            title: `${modelName(catalog, mid)}（${mid}）· ${v.req} 次 · 估算 ${usdText(v.usd)}${v.peakReq > 0 ? ` · 高峰 ${v.peakReq} 次` : ''}`,
          },
          h('span', { className: 'dshop-mchip-name' }, modelName(catalog, mid)),
          h('span', { className: 'dshop-mchip-val' }, usdText(v.usd)),
          h('span', { className: 'dshop-mchip-sub' }, `${v.req} 次`))))
        })(),

        open ? h('div', { className: 'dshop-detail' },
          h('div', { className: 'dshop-thr' },
            h('span', { className: 'dshop-thr-label' }, '换号阈值（任一窗口达到即换）'),
            WINDOWS.map((w) => h('label', { key: w, className: 'dshop-thr-item' },
              h('span', null, WINDOW_SHORT[w]),
              h('input', {
                className: 'dshop-input num', type: 'number', min: 1, max: 100, value: th?.[w] ?? 95,
                onChange: (e) => setTh({ ...th, [w]: Number(e.target.value) }),
                onBlur: () => onAct({ action: 'threshold', id: a.id, patch: th }),
              }),
              h('span', { className: 'dshop-dim' }, '%')))),
          h('div', { className: 'dshop-detail-ops' },
            h('button', { className: 'dshop-btn', disabled: busy, onClick: () => onAct({ action: 'toggle', id: a.id, enabled: !a.enabled }) },
              a.enabled ? '停用这个号' : '启用这个号'),
            h('button', { className: 'dshop-btn', disabled: busy || index === 0, onClick: () => onAct({ action: 'move', id: a.id, dir: -1 }) }, '↑ 提高优先级'),
            h('button', { className: 'dshop-btn', disabled: busy || index === total - 1, onClick: () => onAct({ action: 'move', id: a.id, dir: 1 }) }, '↓ 降低优先级'),
            h('button', { className: 'dshop-btn danger', disabled: busy, onClick: () => onAct({ action: 'remove', id: a.id }) }, '删除这个号'),
            h('label', { className: 'dshop-btn file' }, '换密钥（读 txt）',
              h('input', {
                type: 'file', accept: '.txt,text/plain', style: { display: 'none' },
                onChange: (e) => {
                  const f = e.target.files?.[0]
                  if (!f) return
                  const reader = new FileReader()
                  reader.onload = () => onAct({ action: 'update', id: a.id, key: String(reader.result || '').trim() })
                  reader.readAsText(f)
                },
              })))) : null)
    }

    function AddForm({ busy, onAct }) {
      const [label, setLabel] = useState('')
      const [key, setKey] = useState('')
      return h('div', { className: 'dshop-add' },
        h('div', { className: 'dshop-add-title' }, '加一个号'),
        h('div', { className: 'dshop-add-row' },
          h('input', { className: 'dshop-input', placeholder: '名字（留空 = 用默认名）', value: label, onChange: (e) => setLabel(e.target.value) }),
          h('input', {
            className: 'dshop-input wide', placeholder: 'API key（保存后只显示末 4 位）', type: 'password', value: key,
            onChange: (e) => setKey(e.target.value),
          }),
          h('button', {
            className: 'dshop-btn primary', disabled: busy || !key.trim(),
            onClick: () => { onAct({ action: 'add', label: label.trim(), key: key.trim() }); setKey(''); setLabel('') },
          }, '添加')))
    }

    /** 模型显示名：优先用官方目录里的 name，退回 id。 */
    function modelName(catalog, mid) {
      return String(catalog?.models?.[mid]?.name ?? mid)
    }

    /**
     * 途径（上游 `api` 键名）→ 界面显示名。
     * ★ 顺序就是面板里的固定顺序：先 Chat / Response（走 openai 家族），
     *   再 A / Gen（anthropic / google 家族），其余排在后面。
     * ★ `未标记` 是改动前写的旧记录 —— 那时还没记途径，必须如实单列，
     *   不能并进任何一条真实途径。
     */
    const KIND_LABEL = {
      'chat-completions': 'Chat',
      responses: 'Response',
      messages: 'A（Anthropic）',
      'generate-content': 'Gen（Gemini）',
      interactions: 'Gen·interactions',
      systemone: 'SystemOne',
      embeddings: 'Embeddings',
      未标记: '未标记途径',
    }

    function TrendPanel({ range, date, onPick, series, accounts, catalog, seriesInfo }) {
      const [group, setGroup] = useState('account')

      const d = series
      const totals = d?.totals ?? { req: 0, p: 0, c: 0, o: 0, usd: 0, peakReq: 0 }
      const hit = totals.p > 0 ? (totals.c / totals.p) * 100 : null

      // 展平成图表要的 { 系列键 → 聚合 }，并给每个系列分颜色
      const built = (() => {
        if (!d) return { keys: [], colors: {}, rows: [], buckets: [] }
        const labelOf = (key) => {
          if (group === 'account') return (accounts.find((a) => a.id === key) || {}).label ?? key
          if (group === 'model') return modelName(catalog, key)
          if (group === 'kind') return KIND_LABEL[key] ?? key
          const [aid, mid] = String(key).split('|')
          const an = (accounts.find((a) => a.id === aid) || {}).label ?? aid
          return `${an} · ${modelName(catalog, mid)}`
        }
        const source = group === 'account' ? 'byAccount'
          : group === 'model' ? 'byModel'
          : group === 'kind' ? 'byKind'
          : 'byAccountModel'
        const totMap = group === 'account' ? null
          : group === 'model' ? (d.totalsByModel ?? {})
          : group === 'kind' ? (d.totalsByKind ?? {})
          : (d.totalsByAccountModel ?? {})

        // 账号维度：用账号顺序（稳定）；其余按花费降序
        let keys
        if (group === 'account') {
          keys = accounts.map((a) => a.id).filter((id) => (d.buckets ?? []).some((b) => b.byAccount?.[id]))
        } else if (group === 'kind') {
          // 途径：按固定顺序（Chat / Response / A / Gen / 其余），不按花费排 ——
          // 否则「这条途径没花钱」的免费模型会被挤到最后，看起来像不存在。
          const order = Object.keys(KIND_LABEL)
          keys = Object.keys(totMap).sort((x, y) => {
            const ix = order.indexOf(x); const iy = order.indexOf(y)
            return (ix < 0 ? 99 : ix) - (iy < 0 ? 99 : iy) || String(x).localeCompare(String(y))
          })
        } else {
          keys = Object.keys(totMap).sort((x, y) => (totMap[y]?.usd ?? 0) - (totMap[x]?.usd ?? 0))
        }

        const colors = {}
        keys.forEach((k, i2) => { colors[k] = colorOf(i2) })
        // key → 当前全名（改名后自动跟随；找不到账号时才退回原键）
        const labels = {}
        keys.forEach((k) => { labels[k] = labelOf(k) })

        const buckets = (d.buckets ?? []).map((b) => ({ ...b, series: b[source] ?? {} }))

        const rows = keys.map((k) => {
          let usd = 0; let req = 0; let p = 0; let c = 0; let peakReq = 0
          for (const b of buckets) {
            const agg = b.series[k]
            if (!agg) continue
            usd += agg.usd || 0; req += agg.req || 0; p += agg.p || 0; c += agg.c || 0; peakReq += agg.peakReq || 0
          }
          return { key: k, label: labelOf(k), usd, req, p, c, peakReq }
        }).filter((r) => r.req > 0)

        return { keys, colors, labels, rows, buckets }
      })()

      const isDay = range === 'day' || range === 'today'
      const firstAt = d?.firstAt ? new Date(d.firstAt).toLocaleDateString('sv-SE') : null
      const atLatest = date >= todayStr()
      const groupLabel = { account: '按号', model: '按模型', combo: '号×模型' }
      const groupLabelFull = { account: '按号', model: '按模型', combo: '号×模型', kind: '按途径' }

      return h('div', { className: 'dshop-trend' },
        h('div', { className: 'dshop-trend-head' },
          h('div', { className: 'dshop-trend-title' }, '消耗趋势'),
          h('div', { className: 'dshop-seg' },
            [['today', '今日'], ['week', '本周'], ['month', '本月']].map(([k, label]) =>
              h('button', {
                key: k, className: `dshop-segbtn${range === k ? ' on' : ''}`,
                onClick: () => onPick({ range: k }),
              }, label)))),

        h('div', { className: 'dshop-daybar' },
          h('button', { className: 'dshop-segbtn sq', title: '前一天', onClick: () => onPick({ range: 'day', date: shiftDate(date, -1) }) }, '◀'),
          h('input', {
            className: 'dshop-date', type: 'date', value: date, max: todayStr(),
            onChange: (e) => { if (e.target.value) onPick({ range: 'day', date: e.target.value }) },
          }),
          h('button', {
            className: 'dshop-segbtn sq', title: '后一天', disabled: atLatest,
            onClick: () => onPick({ range: 'day', date: shiftDate(date, 1) }),
          }, '▶'),
          h('span', { className: 'dshop-dayhint' },
            range === 'today' ? '今天' : isDay ? `${date} 当天` : ''),
          h('span', { className: 'dshop-sep' }),
          h('div', { className: 'dshop-seg' },
            [['account', '按号'], ['model', '按模型'], ['combo', '号×模型']].map(([k, label]) =>
              h('button', {
                key: k, className: `dshop-segbtn${group === k ? ' on' : ''}`,
                title: k === 'combo' ? '每个号内部再按模型细分' : (k === 'model' ? '跨号合计同一模型' : '每个号一根柱子'),
                onClick: () => setGroup(k),
              }, label)))),
        firstAt ? h('div', { className: 'dshop-dayhint' }, `最早记录：${firstAt}`) : null,

        h('div', { className: 'dshop-kpis' },
          h('div', { className: 'dshop-kpi' }, h('div', { className: 'dshop-kpi-v' }, usdText(totals.usd)), h('div', { className: 'dshop-kpi-k' }, '估算花费')),
          h('div', { className: 'dshop-kpi' }, h('div', { className: 'dshop-kpi-v' }, String(totals.req ?? 0)), h('div', { className: 'dshop-kpi-k' }, '请求数')),
          h('div', { className: 'dshop-kpi' }, h('div', { className: 'dshop-kpi-v' }, kTok((totals.p || 0) + (totals.o || 0))), h('div', { className: 'dshop-kpi-k' }, 'token')),
          h('div', { className: 'dshop-kpi' }, h('div', { className: 'dshop-kpi-v' }, hit === null ? '—' : `${hit.toFixed(1)}%`), h('div', { className: 'dshop-kpi-k' }, '缓存命中')),
          h('div', { className: 'dshop-kpi' },
            h('div', { className: 'dshop-kpi-v' }, totals.req ? `${totals.peakReq ?? 0}` : '0'),
            h('div', { className: 'dshop-kpi-k', title: '落在官方峰段、单价翻倍的请求数' }, '高峰请求'))),

        h('div', { className: 'dshop-chart-wrap' },
          h(TrendChart, {
            data: { buckets: built.buckets },
            seriesKeys: built.keys,
            colors: built.colors,
            labels: built.labels,
          }),
          (() => {
            // 与 TrendChart 同一个判据（同一函数），保证图上柱高与这句说明一致
            const byUsd = chartUsesUsd(built.buckets, built.keys)
            return h('div', { className: 'dshop-chart-note' },
              byUsd ? '柱高＝估算花费（USD）'
                : '柱高＝token 数 —— 本区间含免费/无价模型，按金额画会把它们整根滤掉')
          })()),

        built.rows.length > 0
          ? h('div', { className: 'dshop-legend' }, built.rows.map((r) => h('div', { className: 'dshop-legend-row', key: r.key },
            h('span', { className: 'dshop-legend-dot', style: { background: built.colors[r.key] } }),
            h('div', { className: 'dshop-legend-body' },
              h('div', { className: 'dshop-legend-line1' },
                h('span', { className: 'dshop-legend-name' }, r.label),
                h('span', { className: 'dshop-legend-val' }, usdText(r.usd))),
              h('div', { className: 'dshop-legend-line2' },
                `${r.req} 次 · 命中 ${r.p > 0 ? ((r.c / r.p) * 100).toFixed(0) : '—'}%`,
                r.peakReq > 0 ? ` · 高峰 ${r.peakReq} 次` : '',
                ` · ${kTok((r.p || 0) + (r.o || 0))} token`)))))
          : h('div', { className: 'dshop-empty' },
            isDay ? `${date} 这天没有记录${firstAt ? `（最早只有 ${firstAt}）` : ''}` : '这段时间还没有经过本插件的请求'),

        // 有账号但这段区间没数据（比如刚加的新号）⇒ 明确列出来，否则用户会以为号没被识别。
        // ★ 用精确匹配而不是 includes：`a1` 会被 `a11|model` 命中，那是误判。
        //   模型维度下不按号统计，自然也不该提示"某个号没记录"。
        (() => {
          if (group === 'model') return null
          const hasRow = (aid) => built.rows.some((r) => (
            group === 'account' ? r.key === aid : String(r.key).split('|')[0] === aid
          ))
          const idle = (d?.accounts ?? accounts).filter((a) => !hasRow(a.id))
          if (idle.length === 0) return null
          return h('div', { className: 'dshop-idle' },
            '本区间暂无记录：', idle.map((a) => a.label).join('、'),
            '（新加的号要发过请求后才会出现在图里）')
        })(),

        seriesInfo ? h('div', { className: 'dshop-trend-foot' },
          `时序文件 ${Math.round((seriesInfo.bytes || 0) / 1024)} KB · ${groupLabelFull[group]} · 只统计经本插件代理的请求；花费＝官方单价 × 峰谷倍率，逐条按发生时刻判定`) : null)
    }
    function Modal({ onClose, children }) {
      useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') onClose() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onClose])
      const node = h('div', {
        className: 'dshop-backdrop',
        onMouseDown: (e) => { if (e.target === e.currentTarget) onClose() },
        role: 'presentation',
      }, h('div', { className: 'dshop-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'OpenCode 多号' }, children))
      if (ReactDOM && typeof ReactDOM.createPortal === 'function') return ReactDOM.createPortal(node, document.body)
      if (!Modal.warned) { Modal.warned = true; console.warn('[dsh-opencode-pool] 未取到 react-dom，弹窗回退为就地渲染（可能位置偏移）') }
      return node
    }

    function Panel({ sessionId, onClose }) {
      const [state, setState] = useState(null)
      const [series, setSeries] = useState(null)
      const [range, setRange] = useState('today')
      const [date, setDate] = useState(todayStr)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [pin, setPin] = useState(null)
      const [session, setSession] = useState(null)

      const load = useCallback(async () => {
        try {
          const d = await getState()
          setState(d)
          setError('')
        } catch (e) { setError(String(e.message || e)) }
      }, [])

      const loadSeries = useCallback(async (r, dt) => {
        try {
          const s = await getSeries(r, dt)
          setSeries(s.ok ? s : null)
        } catch { setSeries(null) }
      }, [])

      const onPick = useCallback(({ range: r, date: dt }) => {
        if (r) setRange(r)
        if (dt) setDate(dt)
        if (r === 'today') setDate(todayStr())
      }, [])

      useEffect(() => {
        void load()
        void loadSeries(range, date)
        const t = setInterval(() => { void load(); void loadSeries(range, date) }, 20000)
        return () => clearInterval(t)
      }, [load, loadSeries, range, date])

      useEffect(() => {
        if (!sessionId) return
        // 用 session 端点一次拿到「钉号 + 上次真用 + 接下来会用」；失败则降级到 getPin
        getSession(sessionId)
          .then((d) => setSession(d.session ?? null))
          .catch(() => {
            act({ action: 'getPin', sessionId })
              .then((p) => {
                const pinId = p.pin?.id ?? null
                const id = pinId ?? state?.snapshot?.active ?? null
                setSession({
                  sessionId,
                  pin: pinId ? { id: pinId, via: p.pin?.via ?? 'self' } : null,
                  peeked: id ? { id, pinned: Boolean(pinId), overflowFrom: null } : null,
                  lastUsed: null,
                  serving: id,
                  degraded: true,
                })
              })
              .catch(() => setSession(null))
          })
      }, [sessionId, state?.snapshot?.order?.length])

      const run = useCallback(async (body) => {
        setBusy(true)
        try {
          const payload = { ...body }
          if (payload.action === 'pin') {
            payload.sessionId = sessionId
            payload.accountId = payload.id ?? null
            delete payload.id
          }
          if (payload.action === 'move') {
            const ids = (state?.snapshot?.order ?? []).slice()
            const i = ids.indexOf(payload.id)
            const j = i + payload.dir
            if (i >= 0 && j >= 0 && j < ids.length) {
              const [x] = ids.splice(i, 1)
              ids.splice(j, 0, x)
            }
            await act({ action: 'order', ids })
          } else {
            const d = await act(payload)
            if (d.state) setState(d.state)
            if (payload.action === 'pin') setPin(d.pin ?? null)
          }
          await load()
          setError('')
        } catch (e) { setError(String(e.message || e)) } finally { setBusy(false) }
      }, [state, sessionId, load])

      const snap = state?.snapshot
      const accounts = snap?.accounts ?? []
      const catalog = snap?.catalog
      const pinAccount = pin ? accounts.find((a) => a.id === pin) : null
      const readyCount = accounts.filter((a) => a.ready).length
      // 「正在服务本对话」的那个号（与按钮同源）
      const servingPick = pickServingAccount(accounts, session)
      const servingAccount = servingPick.account
      const servingOverflow = session?.pin?.id && servingAccount && session.pin.id !== servingAccount.id
        ? (accounts.find((a) => a.id === session.pin.id)?.label ?? session.pin.id)
        : null
      const colors = {}
      accounts.forEach((a, i) => { colors[a.id] = colorOf(i) })

      return h(Modal, { onClose },
        h('div', { className: 'dshop-head' },
          h('div', null,
            h('div', { className: 'dshop-title-row' },
              h('div', { className: 'dshop-title' }, 'OpenCode 多号'),
              h('span', { className: 'dshop-pill' }, `${readyCount} / ${accounts.length} 可用`),
              // 只标「正在服务本对话的号」，不并列显示全局号
              servingAccount
                ? h('span', { className: 'dshop-pill pin' }, `本对话正由：${servingAccount.label}`)
                : h('span', { className: 'dshop-pill' }, '本对话：无可用号')),
            h('div', { className: 'dshop-sub' },
              servingAccount
                ? `5h ${pctText(servingAccount.usage?.rolling?.percent)} · 周 ${pctText(servingAccount.usage?.weekly?.percent)} · 月 ${pctText(servingAccount.usage?.monthly?.percent)}`
                  + (servingPick.source === 'lastUsed' && session?.lastUsed?.at
                    ? `　｜　上次请求 ${new Date(session.lastUsed.at).toLocaleTimeString('zh-CN')}`
                    : '　｜　下一次请求会用它')
                : '没有可用的号，请求会直接报错',
              servingPick.staleLastId
                ? `　｜　上次用的是「${accounts.find((a) => a.id === servingPick.staleLastId)?.label ?? servingPick.staleLastId}」，号序已变`
                : '',
              servingOverflow ? `　｜　⚠ 你钉的「${servingOverflow}」当前不可用，已临时越权` : '',
              `　｜　代理 ${state?.proxyUrl ?? '—'}`)),
          h('div', { className: 'dshop-head-ops' },
            h('button', { className: 'dshop-btn', disabled: busy, onClick: () => run({ action: 'probe' }) }, '立即探测'),
            h('button', { className: 'dshop-btn', disabled: busy, onClick: () => { void load(); void loadSeries(range) } }, '刷新'),
            h('button', { className: 'dshop-btn', onClick: onClose }, '关闭'))),

        error ? h('div', { className: 'dshop-alert' }, error) : null,
        (state?.problems ?? []).length > 0 ? h('div', { className: 'dshop-alert' }, state.problems.join('；')) : null,
        (state?.notices ?? []).slice(-1).map((n, i) => h('div', { className: 'dshop-alert info', key: i }, n.message)),

        h('div', { className: 'dshop-main' },
          h('div', { className: 'dshop-left' },
            accounts.length === 0
              ? h('div', { className: 'dshop-empty' }, '还没有号。在下面加一个。')
              : accounts.map((a, i) => h(AccountCard, {
                key: a.id, a, index: i, total: accounts.length, color: colors[a.id],
                sessionPin: pin, busy, onAct: run, catalog,
              })),
            h(AddForm, { busy, onAct: run })),
          h('div', { className: 'dshop-right' },
            h(TrendPanel, { range, date, onPick, series, accounts, catalog, seriesInfo: state?.series }))),

        h('div', { className: 'dshop-foot' },
          h('span', null, '额度百分比来自官方 /usage；花费＝官方 /models 单价 × 峰谷倍率（含峰谷），只统计经本插件代理的请求。'),
          h('span', { className: 'dshop-dim', title: state?.dataDir }, `数据目录：${state?.dataDir ?? '—'}`)))
    }

    /** 输入框旁小按钮：直接显示 5h / 周 / 月 三个额度。 */
    function Trigger(props) {
      const sessionId = props && props.sessionId ? String(props.sessionId) : ''
      const [open, setOpen] = useState(false)
      const [summary, setSummary] = useState(null)
      const [session, setSession] = useState(null)

      /**
       * ★ 按钮显示的是**正在为本对话服务的号**：
       *   不显示全局号，也不显示"钉住的号" —— 钉的号耗尽后请求会被越权，
       *   那时候用户想知道的是"现在到底谁在接"，所以以既成事实为准。
       */
      const refresh = useCallback(async () => {
        let snap = null
        try {
          const d = await getState()
          snap = d.snapshot
          setSummary(snap)
        } catch { /* 拿不到就保持上一次 */ }
        if (!sessionId) { setSession(null); return }
        try {
          const r = await getSession(sessionId)
          setSession(r.session ?? null)
          return
        } catch { /* /session.json 不存在（宿主还是旧代码）⇒ 走降级 */ }
        /**
         * ★ 降级：宿主未重启时没有 /session.json。
         *   这时用 getPin + 全局 active 拼一个近似值，绝不能让按钮变成"无可用号"。
         *   （新端点上线前的兼容路径，重启后就永远走不到这里。）
         */
        try {
          const p = await act({ action: 'getPin', sessionId })
          const pinId = p.pin?.id ?? null
          const id = pinId ?? snap?.active ?? null
          setSession({
            sessionId,
            pin: pinId ? { id: pinId, via: p.pin?.via ?? 'self' } : null,
            peeked: id ? { id, pinned: Boolean(pinId), overflowFrom: null } : null,
            lastUsed: null,
            serving: id,
            degraded: true,
          })
        } catch { setSession(null) }
      }, [sessionId])

      useEffect(() => {
        let alive = true
        const tick = () => { if (alive) void refresh() }
        tick()
        const t = setInterval(tick, 20000)
        return () => { alive = false; clearInterval(t) }
      }, [refresh])

      const accounts = summary?.accounts ?? []
      const picked = pickServingAccount(accounts, session)
      const shown = picked.account
      const u = shown?.usage ?? {}
      const readyCount = accounts.filter((a) => a.ready).length
      const worst = shown ? worstWindow(shown.usage) : null
      const tone = accounts.length === 0 ? '#9aa0a6'
        : !shown ? '#d33a3f'
          : (worst && worst.percent >= 80 ? '#d98600' : '#1f9d63')

      const chip = (k) => h('span', { className: 'dshop-chip', key: k },
        h('span', { className: 'dshop-chip-k' }, WINDOW_SHORT[k]),
        h('span', { className: 'dshop-chip-v' }, pctText(u?.[k]?.percent)))

      // 钉了 A 但实际在用 B ⇒ 按钮上标出来，否则用户会以为钉失效了
      const overflow = session?.pin?.id && shown && session.pin.id !== shown.id ? session.pin.id : null
      const pinnedLabel = (() => {
        if (!session?.pin?.id) return ''
        const pa = accounts.find((a) => a.id === session.pin.id)
        return pa?.label ?? session.pin.id
      })()

      const title = accounts.length === 0
        ? 'OpenCode 多号：还没配号'
        : !shown
          ? `OpenCode 多号：没有可用号（${readyCount}/${accounts.length} 可用）`
          : [
            `正在服务本对话：${shown.label}`,
            `5h ${pctText(u?.rolling?.percent)} · 周 ${pctText(u?.weekly?.percent)} · 月 ${pctText(u?.monthly?.percent)}`,
            picked.source === 'lastUsed' && session?.lastUsed?.at
              ? `上次请求：${new Date(session.lastUsed.at).toLocaleTimeString('zh-CN')}`
              : '（下一次请求会用它）',
            // lastUsed 过期时保留"上次是谁"，免得用户以为历史被抹掉
            picked.staleLastId
              ? `上次用的：「${(accounts.find((a) => a.id === picked.staleLastId) || {}).label ?? picked.staleLastId}」`
                + (picked.staleLastAt ? `（${Math.round((Date.now() - picked.staleLastAt) / 60000)} 分钟前）` : '')
                + '，号序已变，现在会改用上面这个'
              : '',
            overflow ? `⚠ 你钉的是「${pinnedLabel}」，它当前不可用，已临时改用这个号` : '',
            `${readyCount}/${accounts.length} 可用`,
          ].filter(Boolean).join('\n')

      return h('div', { className: 'dshop-trigger-wrap' },
        h('style', null, CSS),
        h('button', {
          className: `dshop-trigger${overflow ? ' overflow' : ''}${shown ? '' : ' empty'}`,
          onClick: () => setOpen(true),
          title,
        },
        h('span', { className: 'dshop-trigger-dot', style: { background: tone } }),
        overflow ? h('span', { className: 'dshop-trigger-pin', title: `钉的「${pinnedLabel}」不可用，已越权` }, '越权') : null,
        accounts.length === 0 ? h('span', null, '多号')
          : !shown ? h('span', null, '无可用号')
            : [chip('rolling'), chip('weekly'), chip('monthly')]),

        open ? h(Panel, {
          sessionId,
          onClose: () => { setOpen(false); void refresh() },
        }) : null)
    }

    const CSS = `
.dshop-trigger-wrap { position: relative; display: inline-flex; }
.dshop-trigger { display: inline-flex; align-items: center; gap: 8px; height: 32px; padding: 0 10px;
  border-radius: 9px; border: 1px solid rgba(0,0,0,.14);
  background: transparent; color: inherit; font-size: 12.5px; cursor: pointer; white-space: nowrap;
  font-variant-numeric: tabular-nums; }
.dshop-trigger:hover { background: rgba(0,0,0,.05); }
.dshop-trigger.pinned { border-color: rgba(23,121,74,.55); }
.dshop-trigger.overflow { border-color: rgba(168,98,0,.55); }
.dshop-trigger.empty { opacity: .7; }
.dshop-trigger-pin { font-size: 10px; line-height: 1; padding: 2px 4px; border-radius: 4px;
  background: #eaf7f0; color: #17794a; border: 1px solid rgba(23,121,74,.34); }
.dshop-trigger.overflow .dshop-trigger-pin { background: #fff8ea; color: #8a5200; border-color: rgba(168,98,0,.4); }
.dshop-trigger-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; flex: none; }
.dshop-chip { display: inline-flex; align-items: baseline; gap: 3px; }
.dshop-chip-k { font-size: 10.5px; color: inherit; opacity: .62; }
.dshop-chip-v { font-size: 12.5px; font-weight: 620; color: inherit; }

/* ── 浅色大弹窗 ─────────────────────────────────────────────── */
.dshop-backdrop { position: fixed; inset: 0; z-index: 2147483000; background: rgba(18,18,24,.42);
  display: flex; align-items: center; justify-content: center; padding: 20px; }
.dshop-modal { width: min(1320px, 96vw); max-height: 92vh; display: flex; flex-direction: column;
  background: #ffffff; color: #17171b; border: 1px solid rgba(0,0,0,.10); border-radius: 16px;
  box-shadow: 0 28px 72px rgba(0,0,0,.28); font-size: 15px; line-height: 1.5; overflow: hidden; }

.dshop-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px;
  padding: 18px 22px 14px; border-bottom: 1px solid rgba(0,0,0,.08); }
.dshop-title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dshop-title { font-size: 21px; font-weight: 650; color: #101014; }
.dshop-pill { font-size: 12.5px; padding: 3px 9px; border-radius: 999px;
  border: 1px solid rgba(0,0,0,.14); background: #f6f6f8; color: #4a4a52; }
.dshop-pill.pin { color: #17794a; border-color: rgba(23,121,74,.34); background: #eaf7f0; }
.dshop-sub { font-size: 12.5px; color: #6b6b73; margin-top: 6px; }
.dshop-head-ops { display: flex; gap: 8px; flex: none; }

.dshop-btn { font-size: 13px; padding: 7px 12px; border-radius: 9px; cursor: pointer;
  border: 1px solid rgba(0,0,0,.16); background: #fff; color: #24242a; white-space: nowrap; }
.dshop-btn:hover:not(:disabled) { background: #f4f4f6; }
.dshop-btn:disabled { opacity: .42; cursor: default; }
.dshop-btn.sm { font-size: 12.5px; padding: 5px 9px; border-radius: 8px; }
.dshop-btn.primary { background: #eaf7f0; border-color: rgba(23,121,74,.42); color: #106b41; }
.dshop-btn.danger { color: #c22a2f; border-color: rgba(194,42,47,.32); background: #fdf3f3; }
.dshop-btn.file { display: inline-flex; align-items: center; }

.dshop-main { display: flex; gap: 16px; padding: 16px 22px; overflow: hidden; flex: 1 1 auto; min-height: 0; }
.dshop-left { flex: 1 1 560px; min-width: 0; overflow: auto; display: flex; flex-direction: column; gap: 10px; padding-right: 4px; }
.dshop-right { flex: 0 0 440px; min-width: 0; display: flex; flex-direction: column; }

.dshop-card { border: 1px solid rgba(0,0,0,.10); border-radius: 12px; padding: 13px 15px;
  display: flex; flex-direction: column; gap: 9px; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.04); }
.dshop-card-off { opacity: .6; }
.dshop-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.dshop-card-title { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.dshop-card-ops { display: flex; gap: 6px; flex: none; flex-wrap: wrap; }
.dshop-dot { width: 9px; height: 9px; border-radius: 50%; background: #b6b6bd; flex: none; }
.dshop-name { font-size: 16.5px; font-weight: 640; color: #101014; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshop-badge { font-size: 11.5px; padding: 2px 8px; border-radius: 999px; border: 1px solid currentColor; background: #fff; }
.dshop-badge.pin { color: #17794a; }
.dshop-badge.off { color: #6b6b73; }
.dshop-badge.warn { color: #a86200; }
.dshop-badge.err { color: #c22a2f; }

.dshop-windows { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
.dshop-win-top { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 5px; }
.dshop-win-label { font-size: 12.5px; color: #5c5c64; }
.dshop-win-pct { font-size: 18px; font-weight: 650; color: #131317; font-variant-numeric: tabular-nums; }
.dshop-win-foot { font-size: 11.5px; color: #85858d; margin-top: 4px; }
.dshop-bar { position: relative; height: 7px; border-radius: 5px; background: #ececf0; overflow: hidden; }
.dshop-bar-fill { height: 100%; border-radius: 5px; transition: width .35s ease; }
.dshop-bar-thr { position: absolute; top: -2px; width: 2px; height: 11px; background: #d33a3f; }

.dshop-meta { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12.5px; color: #45454d; }
.dshop-dim { color: #85858d; }
.dshop-cost { color: #a86200; font-weight: 560; }
.dshop-peak { color: #c22a2f; font-size: 11.5px; }
.dshop-models { display: flex; flex-wrap: wrap; gap: 6px; }
.dshop-idle { font-size: 11.5px; color: #9a9aa2; padding: 2px 0; }
.dshop-mchip { display: inline-flex; align-items: baseline; gap: 5px; font-size: 12px;
  padding: 2px 8px; border-radius: 999px; background: #f4f6fb; border: 1px solid rgba(47,111,237,.20); }
.dshop-mchip-name { color: #2b3a55; }
.dshop-mchip-val { font-weight: 620; color: #a86200; font-variant-numeric: tabular-nums; }
.dshop-mchip-sub { color: #85858d; font-size: 11px; }
.dshop-sep { width: 1px; height: 18px; background: rgba(0,0,0,.10); margin: 0 2px; }
.dshop-err { color: #c22a2f; }

.dshop-detail { border-top: 1px dashed rgba(0,0,0,.14); padding-top: 10px; display: flex; flex-direction: column; gap: 10px; }
.dshop-thr { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; font-size: 13px; }
.dshop-thr-label { color: #5c5c64; }
.dshop-thr-item { display: inline-flex; align-items: center; gap: 5px; }
.dshop-detail-ops { display: flex; gap: 8px; flex-wrap: wrap; }

.dshop-input { font-size: 14px; padding: 7px 10px; border-radius: 9px;
  border: 1px solid rgba(0,0,0,.18); background: #fff; color: #17171b; }
.dshop-input::placeholder { color: #a0a0a8; }
.dshop-input.num { width: 58px; text-align: center; }
.dshop-input.name { font-size: 17px; font-weight: 640; padding: 3px 8px; width: 220px; }
.dshop-add { border: 1px dashed rgba(0,0,0,.18); border-radius: 12px; padding: 13px 15px;
  display: flex; flex-direction: column; gap: 9px; background: #fff; }
.dshop-add-title { font-size: 13.5px; color: #5c5c64; }
.dshop-add-row { display: flex; gap: 9px; flex-wrap: wrap; }
.dshop-add-row .dshop-input { flex: 0 1 210px; }
.dshop-add-row .dshop-input.wide { flex: 1 1 260px; }

.dshop-trend { border: 1px solid rgba(0,0,0,.10); border-radius: 12px; background: #fff;
  padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; height: 100%; min-height: 0; overflow: auto; }
.dshop-trend-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.dshop-trend-title { font-size: 15px; font-weight: 640; color: #101014; }
.dshop-seg { display: inline-flex; border: 1px solid rgba(0,0,0,.14); border-radius: 9px; overflow: hidden; }
.dshop-segbtn { font-size: 12px; padding: 5px 10px; background: #fff; border: 0; cursor: pointer; color: #4a4a52; }
.dshop-segbtn + .dshop-segbtn { border-left: 1px solid rgba(0,0,0,.10); }
.dshop-segbtn.on { background: #eef3ff; color: #1d4ed8; font-weight: 600; }
.dshop-daybar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dshop-segbtn.sq { width: 28px; padding: 4px 0; border: 1px solid rgba(0,0,0,.14); border-radius: 7px; background: #fff; }
.dshop-segbtn.sq:disabled { opacity: .4; cursor: default; }
.dshop-date { font-size: 12.5px; padding: 4px 8px; border-radius: 7px;
  border: 1px solid rgba(0,0,0,.14); background: #fff; color: #24242a; }
.dshop-dayhint { font-size: 11.5px; color: #85858d; }

.dshop-kpis { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; }
.dshop-kpi { background: #fafafc; border: 1px solid rgba(0,0,0,.07); border-radius: 9px; padding: 8px 10px; }
.dshop-kpi-v { font-size: 17px; font-weight: 660; color: #101014; font-variant-numeric: tabular-nums; }
.dshop-kpi-k { font-size: 11px; color: #7a7a82; margin-top: 2px; }

.dshop-chart-wrap { background: #fafafc; border: 1px solid rgba(0,0,0,.07); border-radius: 10px; padding: 8px; }
.dshop-chart-note { font-size: 11px; color: #8a8a92; padding: 2px 2px 0; }
.dshop-chart { width: 100%; height: 176px; display: block; }

.dshop-legend { display: flex; flex-direction: column; gap: 8px; }
.dshop-legend-row { display: flex; align-items: flex-start; gap: 8px; font-size: 12.5px; }
.dshop-legend-dot { width: 9px; height: 9px; border-radius: 3px; flex: none; margin-top: 5px; }
.dshop-legend-body { flex: 1 1 auto; min-width: 0; }
.dshop-legend-line1 { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.dshop-legend-line2 { display: flex; align-items: baseline; gap: 2px; color: #85858d; font-size: 11.5px;
  flex-wrap: wrap; }
/* 全名优先：不用省略号截断（白框空间不限，直接写全名） */
.dshop-legend-name { min-width: 0; color: #24242a; overflow-wrap: anywhere; }
.dshop-legend-val { font-weight: 640; color: #101014; font-variant-numeric: tabular-nums; flex: none; }

.dshop-alert { margin: 10px 22px 0; font-size: 13px; border-radius: 10px; padding: 9px 12px;
  background: #fdf3f3; border: 1px solid rgba(194,42,47,.28); color: #a52227; }
.dshop-alert.info { background: #fff8ea; border-color: rgba(168,98,0,.28); color: #8a5200; }
.dshop-empty { font-size: 13.5px; color: #7a7a82; padding: 18px; text-align: center; }

.dshop-foot { display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap;
  padding: 10px 22px 14px; border-top: 1px solid rgba(0,0,0,.08); font-size: 12px; color: #74747c; }
.dshop-trend-foot { font-size: 11.5px; color: #9a9aa2; }
`

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: 'opencode-pool',
          order: 6,
        }, Trigger))
      },
      // ★ 仅供自检使用（浏览器运行时不会读它）：把纯逻辑暴露出来，
      //   否则"按钮显示哪个号"这条规则只能靠肉眼看截图验。
      __test__: { pickServingAccount, worstWindow, pctText, modelName, chartUsesUsd },
    }
  },
})
