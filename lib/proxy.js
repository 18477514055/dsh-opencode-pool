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
 * 从 text[from] 处的 `{` 起，按括号深度切出一段平衡的 JSON 文本。
 * 跳过字符串字面量内的括号与转义，所以不依赖"整段必须是合法 JSON"。
 * 切不出来（被截断）返回空串。
 */
function sliceBalancedJson(text, from) {
  if (text[from] !== '{') return ''
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i]
    if (inStr) {
      if (esc) { esc = false; continue }
      if (ch === '\\') { esc = true; continue }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(from, i + 1)
    }
  }
  return ''
}

/**
 * 在**可能被截断**的文本里找最后一个 usage 对象。
 *
 * ★ 为什么需要它：SSE 流里 usage 常挂在末尾一个大事件上（responses 协议是
 *   `response.completed` 的 `response.usage`，该对象含完整输出、体积很大）。
 *   若尾部缓冲按字节裁剪，这个事件的 JSON 会被切掉开头 ⇒ `JSON.parse` 必然失败。
 *   这里改成"从后往前找键名，再按括号配对切出平衡片段"，
 *   即使前缀残缺也能把它抠出来。
 *
 * ★ 三种协议的键名不同，缺一个就会整条途径丢量：
 *   chat/completions、responses → `"usage"`
 *   Google generateContent      → `"usageMetadata"`
 */
const USAGE_KEYS = ['"usage"', '"usageMetadata"', '"token_usage"', '"tokenUsage"']

function findUsageIn(text) {
  let best = null
  let cursor = text.length
  let tries = 0
  while (cursor > 0 && tries < 24) {
    // 在这些键名里找**最靠右**的那一个
    let idx = -1
    let hitKey = ''
    for (const key of USAGE_KEYS) {
      const pos = text.lastIndexOf(key, cursor - 1)
      if (pos > idx) { idx = pos; hitKey = key }
    }
    if (idx < 0) break
    tries += 1
    const colon = text.indexOf(':', idx + hitKey.length)
    if (colon > 0) {
      let p = colon + 1
      while (p < text.length && /\s/.test(text[p])) p += 1
      if (text[p] === '{') {
        const raw = sliceBalancedJson(text, p)
        if (raw) {
          try {
            const obj = JSON.parse(raw)
            // Google 的是 usageMetadata，形状不同，原样返回让下游自己认字段
            if (hitKey === '"usageMetadata"' || Object.keys(obj).length > 0) {
              best = obj
              break
            }
          } catch { /* 这一处坏了，继续往前找 */ }
        }
      }
    }
    cursor = idx
  }
  return best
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

  // ① 非流式：整段就是一个 JSON
  if (trimmed.startsWith('{')) {
    try {
      const j = JSON.parse(trimmed)
      const u = j?.usage ?? j?.response?.usage
      if (u) return u
    } catch { /* 可能是 SSE 或被截断，落到下面 */ }
  }

  // ② SSE 快速路径：逐行找带 usage 的 data 行（行完整时最省事）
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

  // ③ 兜底：行被截断 / 跨 chunk 破坏时，按括号配对在整段文本里抠
  return findUsageIn(trimmed)
}

/**
 * 把 fetch 抛出的异常展开成「人看得懂 + 程序能判断」的一层。
 *
 * ★ 为什么必须这么做：Node 的 fetch 在网络层失败时**只**抛 `TypeError: fetch failed`，
 *   真正的原因（DNS 失败 / 连接超时 / TLS 握手失败 / 连接被重置）全在 `e.cause` 里。
 *   直接 `String(e.message)` 报出去，用户看到的永远是「fetch failed」这四个字 ——
 *   既分不清是网络问题还是上游问题，也无从判断该不该重试。
 *
 * @returns {{message:string, detail:string, retryable:boolean}}
 */
function describeFetchError(e) {
  const cause = e && e.cause
  const code = (cause && (cause.code || cause.errno)) || ''
  const causeName = (cause && cause.name) || ''
  const causeMsg = (cause && cause.message) || ''
  const base = String((e && e.message) || e)

  const detail = cause
    ? [causeName, code, causeMsg].filter(Boolean).join(' / ')
    : ''

  // 可重试：纯粹的网络层抖动 / 超时 / 连接重置。这类与账号无关，换号或直接重试有意义。
  const RETRYABLE_CODES = new Set([
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_SOCKET',
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EPIPE',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'CERT_HAS_EXPIRED',
  ])
  const retryable = RETRYABLE_CODES.has(code) || /timeout|socket hang up/i.test(causeMsg)

  // 超时单独说清楚：600 秒的默认上限，多半是上游在长思考/长输出，不是断网
  const isTimeout = /timeout/i.test(code) || /timeout/i.test(causeMsg)
  let message
  if (isTimeout) {
    message = `上游超时（${code || 'timeout'}）—— 请求已发出但没在时限内收到响应`
  } else if (code) {
    message = `上游不可达（${code}）${causeMsg ? '：' + causeMsg : ''}`
  } else {
    message = base
  }

  return { message, detail, retryable }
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
  // Anthropic 协议（`messages`）：上游是另一个路径段，/go/v1 → /go/anthropic/v1
  const anthropicBase = String(config?.anthropicUpstream || upstream.replace(/\/v1$/, '/anthropic/v1')).replace(/\/+$/, '')
  // Google 协议（`generate-content`）：/go/v1 → /go/google/v1beta
  const googleBase = String(config?.googleUpstream || upstream.replace(/\/v1$/, '/google/v1beta')).replace(/\/+$/, '')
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

  /** Anthropic `messages` 途径（claude / qwen / minimax 等只暴露 messages 的模型）。 */
  async function handleMessages(req, res, body) {
    return handleGenerate(req, res, body, 'messages', { base: anthropicBase, targetPath: '/messages' })
  }

  /**
   * Google `generate-content` 途径（gemini 系）。
   * ★ 路径里带模型名与动作（`/models/<id>:generateContent` 或 `:streamGenerateContent`），
   *   所以不能写死，直接沿用客户端请求的路径（去掉 `/v1beta` 或 `/v1` 前缀）。
   */
  async function handleGoogle(req, res, body, rawUrl) {
    let p = rawUrl
    if (p.startsWith('/v1beta')) p = p.slice('/v1beta'.length)
    else if (p.startsWith('/v1')) p = p.slice('/v1'.length)
    if (!p.startsWith('/')) p = '/' + p
    return handleGenerate(req, res, body, 'generate-content', { base: googleBase, targetPath: p })
  }

  async function handleGenerate(req, res, body, kind, route) {
    const sessionId = typeof req.headers['x-dsh-session'] === 'string' ? req.headers['x-dsh-session'] : ''
    const purpose = typeof req.headers['x-dsh-purpose'] === 'string' ? req.headers['x-dsh-purpose'] : ''
    let model = ''
    try { model = String(JSON.parse(body.toString('utf8'))?.model ?? '') } catch { /* 解析不了就当未知模型 */ }
    pool.ensureFresh(sessionId)

    const targetPath = route?.targetPath ?? (kind === 'responses' ? '/responses' : '/chat/completions')
    const base = route?.base ?? (kind === 'responses' ? responsesBase : upstream)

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
        const info = describeFetchError(e)
        lastError = info.message
        log?.warn?.(`dsh-opencode-pool: 转发失败（${picked.id}，${kind}）：${info.message}｜重试=${info.retryable}`)
        // 网络层瞬时故障（DNS/TCP 抖动、连接被重置）与「这个号有问题」无关 ⇒ 换下一个号再试一次，
        // 而不是把整个请求打死。用满两次仍未成就如实报出去。
        if (info.retryable && attempt === 0) continue
        return sendJson(res, 502, {
          error: {
            type: 'upstream_unreachable',
            code: 'UPSTREAM_UNREACHABLE',
            message: info.message,
            detail: info.detail,
            retryable: info.retryable,
            account: picked.id,
          },
        })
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
        pool.recordRequest(picked.id, null, model, kind)
        pool.noteServed?.(sessionId, picked.id)
        return
      }

      // 边转发边留尾部：流结束后用它抠 usage（只用于统计，不影响转发）。
      // ★ 必须用 Buffer 累积、最后一次性 toString ——
      //   逐 chunk `toString('utf8')` 会在多字节字符跨 chunk 时插入 U+FFFD，
      //   把 JSON 字符串破坏掉，导致 usage 永远解析失败。
      // ★ 保留窗口放大到 512KB：responses 协议把 usage 挂在末尾的大事件
      //   （`response.completed.response`，含完整输出）上，64KB 会把它从中间切断。
      const tailChunks = []
      let tailBytes = 0
      const TAIL_KEEP = 524_288
      const reader = upstreamRes.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const buf = Buffer.from(value)
        if (!res.write(buf)) await new Promise((r) => res.once('drain', r))
        tailChunks.push(buf)
        tailBytes += buf.length
        while (tailBytes > TAIL_KEEP && tailChunks.length > 1) {
          tailBytes -= tailChunks.shift().length
        }
      }
      res.end()
      if (upstreamRes.ok) {
        const tail = Buffer.concat(tailChunks).toString('utf8')
        pool.recordRequest(picked.id, extractUsage(tail), model, kind)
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
    // Anthropic messages 协议（claude / qwen3.8-max / minimax-m3 … 只走 messages 的模型）
    if (req.method === 'POST' && (url === '/v1/messages' || url === '/messages')) {
      return void readBody(req).then((body) => handleMessages(req, res, body)).catch((e) => {
        if (!res.headersSent) sendJson(res, 400, { error: { message: String((e && e.message) || e) } })
      })
    }
    // Google generateContent 协议（gemini 系）。路径含模型名与动作，整段透传。
    if (req.method === 'POST' && /:generateContent$|:streamGenerateContent$/.test(url)) {
      const rawUrl = req.url ?? url
      return void readBody(req).then((body) => handleGoogle(req, res, body, rawUrl)).catch((e) => {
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
