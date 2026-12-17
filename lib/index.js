/**
 * dsh-opencode-pool · 宿主半边
 * ============================================================================
 * 把 N 个 opencode Go 账号聚合成**一个** DSH provider。不是账号池：
 * 号序里第一个还有额度的号在干活，它耗尽才轮到下一个。
 *
 * 三处身份位必须一致（改名时漏一处内核直接起不来）：
 *   ① cordis.patch.yml 的 id 与 name
 *   ② package.json 的 name
 *   ③ 本文件的 `export const name`
 *
 * 与模板同源的硬约束（本机实测）：
 *   · 不 import 任何 @deepseek-ai/*（Junction 装进 profile，ESM 走 realpath 会跨盘符解析失败）
 *   · inject 只写真存在的服务；sessions 是可选服务，用 ctx.get('sessions') 取
 *   · apply() 里一句都不许抛：每个注册动作各自 try/catch，失败记账并继续
 */

export const name = 'dsh-opencode-pool'

export const inject = ['webServer']

import path from 'node:path'
import { resolveDataDir, createDoc, defaultAccounts, defaultSessions, defaultRuntime, reconcileAccounts, PKG } from './store.js'
import { createPool, PoolExhaustedError } from './pool.js'
import { createProxy } from './proxy.js'
import { createSeries } from './series.js'

const ROUTE_PREFIX = '/opencode-pool'

/**
 * 本插件现在服务**两条**路由（协议不能混，见 README）：
 *   - opencode-chat        → openai-completions
 *   - opencode-responses   → openai-responses
 * 解析 provider 名单：`providerIds` 优先，只给 `providerId` 时按单条处理（向后兼容）。
 * 抽成纯函数是为了能被自检直接断言。
 */
export function resolveProviderIds(config) {
  const cfg = config && typeof config === 'object' ? config : {}
  const list = Array.isArray(cfg.providerIds)
    ? cfg.providerIds.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
    : []
  if (list.length > 0) return list
  const single = typeof cfg.providerId === 'string' && cfg.providerId.trim() ? cfg.providerId.trim() : 'opencode-chat'
  return [single]
}

/** 这条请求是否归本插件管（两条路由都算）。 */
export function ownsProvider(providerIds, requestProvider) {
  if (typeof requestProvider !== 'string' || !requestProvider) return false
  return Array.isArray(providerIds) && providerIds.includes(requestProvider)
}

/**
 * 检测当前是否运行在 dsh-workspaces 隔离工作空间子进程中（Q79/Q84）。
 * 严格约束：未安装 dsh-workspaces 或在主界面运行时返回 null，保证原版行为 100% 不变。
 */
export function detectWorkspaceBridge(env = process.env) {
  if (!env || env.DSH_WORKSPACES_MODE !== 'space') return null
  const url = typeof env.DSH_WORKSPACES_BRIDGE_URL === 'string' ? env.DSH_WORKSPACES_BRIDGE_URL.trim().replace(/\/+$/, '') : ''
  const token = typeof env.DSH_WORKSPACES_BRIDGE_TOKEN === 'string' ? env.DSH_WORKSPACES_BRIDGE_TOKEN.trim() : ''
  const spaceId = typeof env.DSH_WORKSPACES_SPACE_ID === 'string' ? env.DSH_WORKSPACES_SPACE_ID.trim() : ''
  if (!url || !token || !spaceId) return null
  return { url, token, spaceId }
}

export function apply(ctx, config) {
  const log = ctx.logger ?? console
  const disposers = []
  const problems = []
  const notices = []

  const cfg = config && typeof config === 'object' ? config : {}
  /**
   * 本插件现在服务**两条**路由（协议不能混，见 README）：
   *   - chat 协议的那条（openai-completions）
   *   - responses 协议的那条（openai-responses）
   * 两条都要能被识别，否则会话头注入与钉号对其中一条失效。
   */
  const providerIds = resolveProviderIds(cfg)
  const providerId = providerIds[0]
  const port = Number(cfg.port) > 0 ? Math.round(Number(cfg.port)) : 18765
  const upstreamBase = typeof cfg.upstreamBase === 'string' && cfg.upstreamBase.trim()
    ? cfg.upstreamBase.trim().replace(/\/+$/, '')
    : 'https://opencode.ai/inference/go/v1'

  function sendJson(res, code, obj) {
    const body = Buffer.from(JSON.stringify(obj))
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
    res.end(body)
  }

  async function readJsonBody(req) {
    const chunks = []
    let size = 0
    for await (const c of req) {
      size += c.length
      if (size > 1_000_000) throw new Error('请求体过大')
      chunks.push(c)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    return text ? JSON.parse(text) : {}
  }

  // ── 工作空间从属模式（仅当检测到 dsh-workspaces 空间桥接环境变量时激活） ──
  const wsBridge = detectWorkspaceBridge()
  if (wsBridge) {
    // 1. 保留每请求会话头注入（确保发往主 Host 18765 代理的请求携带 x-dsh-session，支持按对话钉号与用量归因）
    try {
      const off = ctx.on?.('llm-pi-ai/request-headers', (request, headers, next) => {
        try {
          if (ownsProvider(providerIds, request?.provider)) {
            if (typeof request.sessionId === 'string' && request.sessionId) headers.set('x-dsh-session', request.sessionId)
            if (typeof request.purpose === 'string' && request.purpose) headers.set('x-dsh-purpose', request.purpose)
          }
        } catch (e) {
          log?.warn?.(`dsh-opencode-pool(follower): 注入会话头失败：${String((e && e.message) || e)}`)
        }
        return next()
      })
      disposers.push(typeof off === 'function' ? off : () => {})
    } catch (e) {
      problems.push(`注册 request-headers 失败：${String((e && e.message) || e)}`)
    }

    // 2. 透明转发全部 /opencode-pool/* 面板接口到主 Host（不抢 18765 端口、不重跑探测、不碰空间空数据目录）
    async function forwardToMain(method, subPath, search, body) {
      const targetUrl = `${wsBridge.url}/plugin-bridge/opencode-pool${subPath}${search || ''}`
      const init = {
        method,
        headers: {
          accept: 'application/json',
          'x-workspace-id': wsBridge.spaceId,
          'x-workspace-token': wsBridge.token,
        },
      }
      if (method === 'POST') {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body ?? {})
      }
      const r = await fetch(targetUrl, init)
      const data = await r.json().catch(() => ({ ok: false, error: `主 Host 返回非 JSON (HTTP ${r.status})` }))
      return { status: r.status, data }
    }

    function registerFollowerRoute(p) {
      try {
        const off = ctx.webServer.register({
          kind: 'exact',
          path: ROUTE_PREFIX + p,
          // DSH >=0.3.0 路由准入：必须经过主界面登录 Cookie/凭据验证；默认即 required，这里显式声明
          auth: 'required',
          handler: async (req, res) => {
            try {
              const url = new URL(req.url ?? '/', 'http://127.0.0.1')
              const body = req.method === 'POST' ? await readJsonBody(req) : undefined
              const { status, data } = await forwardToMain(req.method || 'GET', p, url.search, body)
              return sendJson(res, status, data)
            } catch (e) {
              if (!res.headersSent) {
                sendJson(res, 502, { ok: false, error: `转发主界面 OpenCode 多号失败：${String((e && e.message) || e)}` })
              }
            }
          },
        })
        disposers.push(typeof off === 'function' ? off : () => {})
      } catch (e) {
        problems.push(`注册从属路由 ${p} 失败：${String((e && e.message) || e)}`)
      }
    }

    registerFollowerRoute('/state.json')
    registerFollowerRoute('/session.json')
    registerFollowerRoute('/series.json')
    registerFollowerRoute('/action.json')
    registerFollowerRoute('/diag.json')

    log?.info?.(`${PKG}: 已进入工作空间从属模式（spaceId=${wsBridge.spaceId}，代理与账号由主界面统一托管）`)
    return () => {
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch (e) { log?.warn?.(`${PKG}: 卸载时出错：${String((e && e.message) || e)}`) }
      }
    }
  }

  // ── 数据层 ──────────────────────────────────────────────────────────────
  const { dir: dataDir, source: dataDirSource } = resolveDataDir(ctx, cfg.dataDir)
  const accountsDoc = createDoc(path.join(dataDir, 'accounts.json'), defaultAccounts(), { log })
  const sessionsDoc = createDoc(path.join(dataDir, 'sessions.json'), defaultSessions(), { log })
  const runtimeDoc = createDoc(path.join(dataDir, 'runtime.json'), defaultRuntime(), { log })
  // 请求时序：一行一次请求，只存 token（钱按官方单价现算）
  const series = createSeries({ file: path.join(dataDir, 'series.jsonl'), log })

  try {
    reconcileAccounts(accountsDoc.data)
    // 规范化可能改了默认名（旧数据里的「号1·主力」这类序号名），落一次盘让 accounts.json 也跟着更新
    accountsDoc.touch('reconcile')
  } catch (e) {
    problems.push(`账号表规范化失败：${String((e && e.message) || e)}`)
  }

  // ── 选号器 ──────────────────────────────────────────────────────────────
  const pool = createPool({
    accountsDoc, sessionsDoc, runtimeDoc, series, log,
    config: {
      upstreamBase,
      probeIntervalMs: cfg.probeIntervalMs,
      catalogIntervalMs: cfg.catalogIntervalMs,
    },
  })
  // pool.pick 需要拿到 ctx 才能沿 parentSession 追血缘
  const pickWithCtx = (opts) => pool.pick({ ...(opts ?? {}), ctx })

  // ── 代理 ────────────────────────────────────────────────────────────────
  const proxy = createProxy({
    pool: {
      ...pool,
      pick: pickWithCtx,
    },
    config: {
      port,
      host: cfg.host,
      upstream: upstreamBase,
      responsesUpstream: typeof cfg.responsesUpstream === 'string' && cfg.responsesUpstream.trim()
        ? cfg.responsesUpstream.trim()
        : undefined,
      providerId,
      requestTimeoutMs: cfg.requestTimeoutMs,
    },
    log,
    onNotice: (n) => {
      notices.push({ ...n, at: Date.now() })
      if (notices.length > 30) notices.splice(0, notices.length - 30)
      log?.warn?.(`dsh-opencode-pool: ${n.message}`)
    },
  })

  proxy.listen().then((r) => {
    if (!r.ok) problems.push(`代理监听失败：${r.error}`)
  }).catch((e) => problems.push(`代理监听异常：${String((e && e.message) || e)}`))
  disposers.push(() => { void proxy.close() })

  // ── 每请求注入会话头（面板与钉号都靠它） ────────────────────────────────
  try {
    const off = ctx.on?.('llm-pi-ai/request-headers', (request, headers, next) => {
      try {
        if (ownsProvider(providerIds, request?.provider)) {
          if (typeof request.sessionId === 'string' && request.sessionId) headers.set('x-dsh-session', request.sessionId)
          if (typeof request.purpose === 'string' && request.purpose) headers.set('x-dsh-purpose', request.purpose)
        }
      } catch (e) {
        // 头准备阶段抛异常会让整次请求失败；这里只记一笔，原样交给下游。
        log?.warn?.(`dsh-opencode-pool: 注入会话头失败：${String((e && e.message) || e)}`)
      }
      return next()
    })
    disposers.push(typeof off === 'function' ? off : () => {})
  } catch (e) {
    problems.push(`注册 request-headers 失败：${String((e && e.message) || e)}`)
  }

  // ── 面板接口 ────────────────────────────────────────────────────────────
  const stateOf = () => ({
    ok: true,
    providerId,
    providerIds,
    proxyUrl: `http://${cfg.host || '127.0.0.1'}:${port}/v1`,
    dataDir,
    dataDirSource,
    probeIntervalMs: pool.probeIntervalMs,
    snapshot: pool.snapshot(),
    series: pool.seriesStats,
    notices: notices.slice(-10),
    problems,
  })

  const diagOf = () => ({
    ok: problems.length === 0,
    name: PKG,
    providerId,
    providerIds,
    dataDir,
    dataDirSource,
    proxyUrl: `http://${cfg.host || '127.0.0.1'}:${port}/v1`,
    accounts: pool.snapshot().order.length,
    corrupt: pool.snapshot().corrupt,
    problems,
  })

  async function runAction(body) {
    const action = String(body?.action ?? '')
    switch (action) {
      case 'add': return { id: pool.upsertAccount({ label: body.label, key: body.key }) }
      case 'update': return { id: pool.upsertAccount({ id: body.id, label: body.label, key: body.key }) }
      case 'remove': return { removed: pool.removeAccount(body.id) }
      case 'toggle': return { enabled: pool.toggle(body.id, body.enabled) }
      case 'order': return { order: pool.setOrder(body.ids) }
      case 'threshold': return { threshold: pool.setThreshold(body.id, body.patch) }
      case 'pin': return { pin: pool.setPin(body.sessionId, body.accountId ?? null) }
      case 'getPin': return { pin: pool.getPin(body.sessionId, ctx) }
      // 本对话"正在被谁服务"：peek（接下来会用）+ lastUsed（上次真用了）+ 钉号
      case 'session': return { session: pool.sessionState(body.sessionId, ctx) }
      case 'rename': return { label: pool.rename(body.id, body.label) }
      case 'probe': await pool.probeAll('manual'); return { probed: true }
      case 'clearNotices': notices.length = 0; return { cleared: true }
      default: throw new Error(`未知动作：${action}`)
    }
  }

  function registerRoute(p, handler) {
    try {
      const off = ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + p,
        // DSH >=0.3.0 路由准入：必须经过登录 Cookie/凭据验证（默认 required，显式声明以配合最小版本约束）
        auth: 'required',
        handler: async (req, res) => {
          try { await handler(req, res) } catch (e) {
            if (!res.headersSent) sendJson(res, 500, { ok: false, error: String((e && e.message) || e) })
          }
        },
      })
      disposers.push(typeof off === 'function' ? off : () => {})
    } catch (e) {
      problems.push(`注册路由 ${p} 失败：${String((e && e.message) || e)}`)
    }
  }

  registerRoute('/state.json', (_req, res) => sendJson(res, 200, stateOf()))
  // 会话状态：按钮用 GET（简单、可缓存），面板用 POST action:session
  registerRoute('/session.json', (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const sessionId = url.searchParams.get('sessionId') ?? ''
    if (!sessionId) return sendJson(res, 400, { ok: false, error: '需要 sessionId' })
    return sendJson(res, 200, { ok: true, session: pool.sessionState(sessionId, ctx) })
  })
  registerRoute('/series.json', (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const range = url.searchParams.get('range') ?? 'today'
    const date = url.searchParams.get('date') ?? undefined
    const ok = ['today', 'day', 'week', 'month'].includes(range)
    if (!ok) return sendJson(res, 400, { ok: false, error: `范围只能是 today/day/week/month，收到 ${range}` })
    if (range === 'day' && !/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) {
      return sendJson(res, 400, { ok: false, error: 'range=day 需要 date=YYYY-MM-DD' })
    }
    const data = pool.seriesBuckets(range, date)
    if (!data) return sendJson(res, 200, { ok: false, error: '时序未启用' })
    return sendJson(res, 200, { ok: true, ...data })
  })
  registerRoute('/action.json', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const body = await readJsonBody(req)
    try {
      const result = await runAction(body)
      return sendJson(res, 200, { ok: true, ...result, state: stateOf() })
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: String((e && e.message) || e) })
    }
  })
  registerRoute('/diag.json', (_req, res) => sendJson(res, 200, diagOf()))

  // 若同一主进程内安装了 dsh-workspaces，挂入轻量进程内分发句柄供隔离空间经鉴权桥接透明读写（无工作空间插件时零副作用）
  try {
    if (!globalThis.__DSH_WORKSPACES_PLUGIN_BRIDGES__) {
      globalThis.__DSH_WORKSPACES_PLUGIN_BRIDGES__ = new Map()
    }
    const bridgeHandler = async ({ method, subPath, searchParams, body }) => {
      if (subPath === '/state.json') return { status: 200, body: stateOf() }
      if (subPath === '/diag.json') return { status: 200, body: diagOf() }
      if (subPath === '/session.json') {
        const sessionId = searchParams?.get?.('sessionId') ?? ''
        if (!sessionId) return { status: 400, body: { ok: false, error: '需要 sessionId' } }
        return { status: 200, body: { ok: true, session: pool.sessionState(sessionId, ctx) } }
      }
      if (subPath === '/series.json') {
        const range = searchParams?.get?.('range') ?? 'today'
        const date = searchParams?.get?.('date') ?? undefined
        if (!['today', 'day', 'week', 'month'].includes(range)) {
          return { status: 400, body: { ok: false, error: `范围只能是 today/day/week/month，收到 ${range}` } }
        }
        if (range === 'day' && !/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) {
          return { status: 400, body: { ok: false, error: 'range=day 需要 date=YYYY-MM-DD' } }
        }
        const data = pool.seriesBuckets(range, date)
        if (!data) return { status: 200, body: { ok: false, error: '时序未启用' } }
        return { status: 200, body: { ok: true, ...data } }
      }
      if (subPath === '/action.json') {
        if (method !== 'POST') return { status: 405, body: { ok: false, error: '只接受 POST' } }
        try {
          const result = await runAction(body || {})
          return { status: 200, body: { ok: true, ...result, state: stateOf() } }
        } catch (e) {
          return { status: 400, body: { ok: false, error: String((e && e.message) || e) } }
        }
      }
      return { status: 404, body: { ok: false, error: `未知路由：${subPath}` } }
    }
    globalThis.__DSH_WORKSPACES_PLUGIN_BRIDGES__.set('opencode-pool', bridgeHandler)
    disposers.push(() => {
      try {
        if (globalThis.__DSH_WORKSPACES_PLUGIN_BRIDGES__?.get('opencode-pool') === bridgeHandler) {
          globalThis.__DSH_WORKSPACES_PLUGIN_BRIDGES__.delete('opencode-pool')
        }
      } catch {}
    })
  } catch {}

  // ── 起探测 ──────────────────────────────────────────────────────────────
  try { pool.start() } catch (e) {
    problems.push(`启动探测失败：${String((e && e.message) || e)}`)
  }
  disposers.push(() => { try { pool.stop() } catch { /* ignore */ } })

  if (problems.length > 0) log?.warn?.(`${PKG}: 启动时有 ${problems.length} 个问题：${problems.join('；')}`)
  else log?.info?.(`${PKG}: 已就绪（provider=${providerIds.join(' / ')}, 代理=http://${cfg.host || '127.0.0.1'}:${port}/v1, 数据=${dataDir}）`)

  // 逆序卸载
  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch (e) { log?.warn?.(`${PKG}: 卸载时出错：${String((e && e.message) || e)}`) }
    }
    try { accountsDoc.dispose(); sessionsDoc.dispose(); runtimeDoc.dispose() } catch { /* ignore */ }
  }
}

export { PoolExhaustedError }
