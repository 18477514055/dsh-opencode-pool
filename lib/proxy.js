/**
 * dsh-opencode-pool · 本地代理
 * ============================================================================
 * DSH 只看见一个 OpenAI 兼容端点（`http://127.0.0.1:<port>/v1`），后面是号的编排：
 *
 *   /v1/chat/completions  → 选号 → 换真实 Bearer + 补 x-opencode-session → 转发
 *                           撞 429/额度错 ⇒ 标记该号耗尽，**自动换下一个号重试一次**（Q8）
 *   /v1/models            → 透传（面板与 DSH 的"拉取模型"都走它）
 *   /health               → 本插件自己的体检
 *
 * 三条硬约束：
 *  ① 只监听 127.0.0.1（别把别人的 key 变成公网服务）
 *  ② 响应流原样透传 —— 不在中间解析/重写 SSE（解析错一次就整段对话报废）
 *  ③ 任何异常都不许让 DSH 看到"代理崩了"，要么转发上游错误，要么给结构化 JSON 错误
 */

import http from 'node:http'

const MAX_BODY_BYTES = 64 * 1024 * 1024

const PASS_HEADERS = [
  'content-type', 'accept', 'accept-language', 'user-agent',
  'x-stainless-lang', 'x-stainless-package-version', 'x-stainless-os',
  'x-stainless-arch', 'x-stainless-runtime', 'x-stainless-runtime-version',
]

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY_BYTES) { reject(new Error('请求体过大')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** 上游错误是否属于"这个号没额度了"（要换号重试的那一类）。 */
export function isQuotaFailure(status, text) {
  if (status === 429) return true
  if (status !== 402 && status !== 403) return false
  return /quota|usage|limit|balance|insufficient|exceeded/i.test(String(text ?? ''))
}

/**
 * 从一段响应里抠出 usage（非流式 JSON 或 SSE 的最后一条 data）。
 * 同时兼容两种协议的字段名：
 *   chat/completions: prompt_tokens / completion_tokens / prompt_tokens_details.cached_tokens
 *   responses:        input_tokens  / output_tokens  / input_tokens_details.cached_tokens
 */
export function extractUsage(text) {
  if (!text) return null
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      const j = JSON.parse(trimmed)
      return j?.usage ?? j?.response?.usage ?? null
    } catch { return null }
  }
  // SSE：从后往前找带 usage 的 data 行
  const lines = trimmed.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const j = JSON.parse(payload)
      // responses 的流式把 usage 放在 response.completed 的 response 对象里
      if (j?.usage) return j.usage
      if (j?.response?.usage) return j.response.usage
    } catch { /* 继续往前找 */ }
  }
  return null
}

/**
 * @param {object} deps
 * @param {() => import('./pool.js').ReturnType<typeof import('./pool.js').createPool>} deps.pool
 * @param {{port:number, host?:string, upstream:string, providerId:string}} deps.config
 */
export function createProxy({ pool, config, log, onNotice }) {
  const host = config?.host || '127.0.0.1'
  const port = Number(config?.port) || 18765
  const upstream = String(config?.upstream || '').replace(/\/+$/, '')
  // responses 协议在上游是另一个路径段（`/go/v1` → `/go/openai/v1`），单独给一个基址
  const responsesBase = String(config?.responsesUpstream || upstream.replace(/\/v1$/, '/openai/v1')).replace(/\/+$/, '')
  let server = null
  let listening = null

  function sendJson(res, code, obj) {
    const body = Buffer.from(JSON.stringify(obj))
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
    res.end(body)
  }

  function upstreamHeaders(incoming, account, sessionId) {
    const headers = {}
    for (const name of PASS_HEADERS) {
      const v = incoming.headers[name]
      if (typeof v === 'string' && v) headers[name] = v
    }
    headers.authorization = `Bearer ${account.key}`
    // 上游硬要求：没有它会 400 MissingSessionID。有真实会话 id 就用它，没有就退化成一个稳定值。
    headers['x-opencode-session'] = sessionId ? `dsh-${sessionId}` : 'dsh-opencode-pool'
    headers['content-type'] = incoming.headers['content-type'] || 'application/json'
    headers.accept = incoming.headers.accept || 'text/event-stream'
    // ★ 明确要 identity：Node 的 fetch 会自动解压但**保留** content-encoding 头，
    //   原样回吐给客户端就会变成「已解压的字节 + 声明 gzip」⇒ 客户端 gunzip 直接崩。
    headers['accept-encoding'] = 'identity'
    return headers
  }

  async function handleChat(req, res, body) {
    return handleGenerate(req, res, body, 'chat')
  }

  /**
   * POST /v1/responses —— OpenAI Responses 协议。
   *
   * ★ 为什么必须有这条：有些模型（如 subq-savant-1.4-free）在上游**只暴露 responses 端点**。
   *   走 chat/completions 会让 opencode 自己做协议转换，而它转工具结果时会产出非法类型
   *   （`input/N/output: must be string`）。直接说 responses 就绕开了那层转换。
   *   选号、额度、记账与 chat 完全共用。
   */
  async function handleResponses(req, res, body) {
    return handleGenerate(req, res, body, 'responses')
  }

  async function handleGenerate(req, res, body, kind) {
    const sessionId = typeof req.headers['x-dsh-session'] === 'string' ? req.headers['x-dsh-session'] : ''
    const purpose = typeof req.headers['x-dsh-purpose'] === 'string' ? req.headers['x-dsh-purpose'] : ''
    let model = ''
    try { model = String(JSON.parse(body.toString('utf8'))?.model ?? '') } catch { /* 解析不了就当未知模型 */ }
    pool.ensureFresh(sessionId)

    const targetPath = kind === 'responses' ? '/responses' : '/chat/completions'
    const base = kind === 'responses' ? responsesBase : upstream

    const tried = new Set()
    let lastError = null

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let picked
      try {
        picked = pool.pick({ sessionId })
      } catch (e) {
        const msg = String((e && e.message) || e)
        log?.warn?.(`dsh-opencode-pool: 选号失败：${msg}`)
        return sendJson(res, 503, { error: { type: 'pool_exhausted', code: 'POOL_EXHAUSTED', message: msg } })
      }
      if (tried.has(picked.id)) break
      tried.add(picked.id)

      if (picked.overflowFrom && typeof onNotice === 'function') {
        onNotice({
          kind: 'pin_overflow',
          sessionId,
          from: picked.overflowFrom,
          to: picked.id,
          message: `你指定的号已用尽，已临时改用 ${picked.id}`,
        })
      }

      const key = accountFullKey(picked.id)
      if (!key) { lastError = '账号缺少密钥'; continue }

      let upstreamRes
      try {
        upstreamRes = await fetch(`${base}${targetPath}`, {
          method: 'POST',
          headers: upstreamHeaders(req, { key }, sessionId),
          body,
          signal: AbortSignal.timeout(Number(config?.requestTimeoutMs) || 600_000),
        })
      } catch (e) {
        lastError = String((e && e.message) || e)
        log?.warn?.(`dsh-opencode-pool: 转发失败（${picked.id}，${kind}）：${lastError}`)
        return sendJson(res, 502, { error: { type: 'upstream_unreachable', code: 'UPSTREAM_UNREACHABLE', message: lastError } })
      }

      // 失败且像是额度问题 ⇒ 标记耗尽，换下一个号重试一次
      if (!upstreamRes.ok && isQuotaFailure(upstreamRes.status, '')) {
        const text = await upstreamRes.text().catch(() => '')
        pool.markQuotaExceeded(picked.id)
        log?.warn?.(`dsh-opencode-pool: ${picked.id} 报额度耗尽（HTTP ${upstreamRes.status}，${kind}），尝试换号：${text.slice(0, 160)}`)
        if (attempt === 0) continue
        res.writeHead(upstreamRes.status, { 'content-type': 'application/json; charset=utf-8' })
        res.end(text || JSON.stringify({ error: { message: 'quota exceeded' } }))
        return
      }

      // 其余情况一律原样透传
      const headers = {}
      for (const [k, v] of upstreamRes.headers.entries()) {
        // content-encoding 必须剥掉：我们转发的是已解压的字节（见 accept-encoding: identity 处的说明）
        if (k === 'content-length' || k === 'transfer-encoding' || k === 'connection' || k === 'content-encoding') continue
        headers[k] = v
      }
      if (picked.pinned) headers['x-opencode-pool-pinned'] = picked.id
      res.writeHead(upstreamRes.status, headers)

      if (!upstreamRes.body) {
        res.end()
        pool.recordRequest(picked.id, null, model)
        pool.noteServed?.(sessionId, picked.id)
        return
      }

      // 边转发边留尾部 64KB：流结束后用它抠 usage（只用于统计，不影响转发）
      let tail = ''
      const reader = upstreamRes.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!res.write(Buffer.from(value))) await new Promise((r) => res.once('drain', r))
        tail += Buffer.from(value).toString('utf8')
        if (tail.length > 131_072) tail = tail.slice(-65_536)
      }
      res.end()
      if (upstreamRes.ok) {
        pool.recordRequest(picked.id, extractUsage(tail), model)
        // 记"这次是谁真服务的" —— 面板按钮据此显示，而不是全局号或钉的号
        pool.noteServed?.(sessionId, picked.id)
      }
      if (purpose) log?.debug?.(`dsh-opencode-pool: ${picked.id} 服务了一次 purpose=${purpose} 的 ${kind} 请求`)
      return
    }

    return sendJson(res, 503, {
      error: { type: 'pool_exhausted', code: 'POOL_EXHAUSTED', message: lastError || '所有号的额度都已耗尽' },
    })
  }

  async function handleModels(req, res) {
    let picked
    try { picked = pool.pick({}) } catch (e) {
      return sendJson(res, 503, { error: { type: 'pool_exhausted', message: String((e && e.message) || e) } })
    }
    const key = accountFullKey(picked.id)
    if (!key) return sendJson(res, 503, { error: { type: 'no_key', message: '账号缺少密钥' } })
    try {
      const up = await fetch(`${upstream}/models`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(30_000),
      })
      const text = await up.text()
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json' })
      res.end(text)
    } catch (e) {
      return sendJson(res, 502, { error: { type: 'upstream_unreachable', message: String((e && e.message) || e) } })
    }
  }

  // pool 的快照故意不带明文密钥；真正转发时才按 id 取一次。
  function accountFullKey(id) {
    const docs = pool.getAccountKey?.(id)
    return typeof docs === 'string' ? docs : ''
  }

  function handle(req, res) {
    let url = '/'
    try { url = new URL(req.url ?? '/', 'http://127.0.0.1').pathname } catch { /* 保持默认 */ }

    if (req.method === 'GET' && url === '/health') {
      const s = pool.snapshot()
      return sendJson(res, 200, {
        ok: true,
        provider: config?.providerId,
        upstream,
        responsesUpstream: responsesBase,
        order: s.order,
        active: s.active,
        ready: s.accounts.filter((a) => a.ready).map((a) => a.id),
      })
    }
    if (req.method === 'GET' && url === '/v1/models') return void handleModels(req, res)
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      return void readBody(req).then((body) => handleChat(req, res, body)).catch((e) => {
        if (!res.headersSent) sendJson(res, 400, { error: { message: String((e && e.message) || e) } })
      })
    }
    // Responses 协议（给上游只暴露 responses 的模型用；绕开 opencode 的 chat→responses 转换 bug）
    if (req.method === 'POST' && url === '/v1/responses') {
      return void readBody(req).then((body) => handleResponses(req, res, body)).catch((e) => {
        if (!res.headersSent) sendJson(res, 400, { error: { message: String((e && e.message) || e) } })
      })
    }
    return sendJson(res, 404, { error: { message: `未知路径 ${req.method} ${url}` } })
  }

  function listen() {
    if (listening) return listening
    listening = new Promise((resolve) => {
      server = http.createServer((req, res) => { void handle(req, res) })
      server.on('clientError', (_e, socket) => { try { socket.destroy() } catch { /* ignore */ } })
      server.once('error', (e) => {
        const msg = String((e && e.message) || e)
        log?.warn?.(`dsh-opencode-pool: 监听 ${host}:${port} 失败：${msg}`)
        resolve({ ok: false, error: msg })
      })
      server.listen(port, host, () => {
        log?.info?.(`dsh-opencode-pool: 代理已就绪 http://${host}:${port}/v1`)
        resolve({ ok: true, url: `http://${host}:${port}/v1` })
      })
    })
    return listening
  }

  async function close() {
    if (!server) return
    await new Promise((resolve) => server.close(() => resolve()))
    server = null
    listening = null
  }

  return { listen, close, get url() { return `http://${host}:${port}/v1` } }
}
