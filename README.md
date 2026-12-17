# dsh-opencode-pool

把 **多个 opencode Go 账号** 聚合成 **一个** [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) provider。

**不是账号池**：不轮询、不按负载分摊、不随机。号序里第一个还有额度的号在干活，它耗尽了才轮到下一个。

- ✅ **额度探测** —— 5h / 周 / 月三窗口，走官方接口，**不消耗额度**
- ✅ **用量面板** —— 每号三窗口百分比 + 重置倒计时 + 请求数/token/估算花费 + 可翻历史的趋势图
- ✅ **严格有序切换** —— 耗尽后冷却到上游给的 `resetsAt`，恢复后自动切回
- ✅ **按对话钉号** —— 某个对话固定用某个号，子代理沿父链继承
- ✅ **额度与价格运行时从官方拉** —— `go.monthly_usage` + `cost` + 峰谷倍率，代码里不写死任何价格
- ✅ **隔离工作空间从属模式** —— 在 `dsh-isolated-workspaces` 管理的工作空间内运行时，自动通过主 Host 的鉴权插件桥接转发面板请求，不再重复起代理 / 重复探测 / 另建数据目录；模型请求仍走主界面统一托管，并按对话注入会话头
- ✅ **多途径用量与更稳的流式记账** —— 按 Chat / Response / Anthropic messages / Google generate-content 分途径统计，趋势图可按号 / 模型 / 途径 / 号×模型查看；含免费模型时改用 token 画柱；流式 usage 支持大响应尾部与截断恢复

---

## 它是怎么工作的

```
DSH ──(provider, baseURL=http://127.0.0.1:18765/v1)──▶ 本插件代理
                                                        │
                            ① 读注入的 x-dsh-session     │
                            ② 钉了号就用钉的，否则用号序第一个可用
                            ③ 换真实 Bearer + 补 x-opencode-session
                            ④ 转发到 opencode.ai
                            ⑤ 撞额度错 ⇒ 标记该号 + 换下一个重试一次
```

DSH 侧只看见 provider；号序、阈值、钉号、记账全在插件这一侧。

---

## 安装

三种方式，任选其一。

**① 从 npm 装（推荐，免构建授权）**

```sh
dsh plugin --profile <你的 profile 名> add dsh-opencode-pool
```

**② 从 GitHub Release 的预构建包装**

```sh
dsh plugin --profile <你的 profile 名> add https://github.com/18477514055/dsh-opencode-pool/releases/download/v1.1.0/dsh-opencode-pool-1.1.0.tgz
```

那个 tgz 就是 `npm pack` 的原始产物，与 npm registry 上的 tarball **逐字节相同**；sha1 / sha256 校验值见 Release 附件的 `dsh-opencode-pool-1.1.0.tgz.sha1` 与 `SHA256SUMS.txt`。

**③ 从源码装**

在 DSH 里 **Plugins → Add plugin**，选本目录。

---

装好之后：

1. 启用插件，往 profile 的 `cordis.patch.yml` 加 provider 配置（见下一节）。
2. 打开面板加号：填 key 即可，**key 只存在插件自己的数据文件里**。

---

## 权限与风险（装之前先看）

本版本要求 **DSH `>=0.3.0-rc.1 <0.4.0-0`**（已在 0.3.0-rc.1 / 0.3.0-rc.2 声明兼容）。

| 项 | 本插件实际做什么 |
|---|---|
| **凭据** | 面板里填的 opencode API key **只写进插件自己的数据文件**（`<DSH_HOME>/plugin-data/dsh-opencode-pool/accounts.json`，可用 `dataDir` 改）。不回传、不同步、不写日志；面板与所有 HTTP 接口一律只显示末 4 位。 |
| **网络** | 只主动连 `https://opencode.ai/inference/go/v1/**`：额度探测、模型目录、以及把你发给 provider 的模型请求转发过去。没有其他第三方地址。 |
| **本地监听** | 起一个 HTTP 代理，**只绑 `127.0.0.1`**（默认 `18765`），不监听外部网卡。⚠️ 该代理**不做鉴权**——本机任何进程都能借它用你自己的 key 发请求，所以**不要把这个端口转发/映射到公网**。 |
| **面板 HTTP 路由** | `ctx.webServer.register` 注册的 `/opencode-pool/*` 路由显式声明 `auth: 'required'`，在 DSH 0.3.0+ 上必须通过 DSH 路由准入（登录认证 / 来源检查）才会被分发；匿名请求被拒绝。 |
| **文件** | 只读写 `<DSH_HOME>/plugin-data/dsh-opencode-pool/`（或你配的 `dataDir`）下的 `accounts.json` / `sessions.json` / `runtime.json` / `series.jsonl`。`tools/backfill.mjs` 会**只读** DSH 会话日志来补历史用量，需你自己手动运行。 |
| **命令** | 启用后不执行任何 shell。`tools/` 与 `selftest.mjs` 是要你自己运行的脚本。 |
| **key 的存储形态** | 明文存于上述 JSON（不加密）。共享机器 / 多用户机器上请自行收紧该目录权限。 |

---

## 两条路由（为什么是两条）

pi-ai 的 `api` 是**路由级**的 —— 一条 route 只能一种协议。而 opencode 里的模型分两类：

| provider id | 界面显示 | api | 适用模型 | 代理端点 |
|---|---|---|---|---|
| **`opencode-chat`** | `OpenCode · Chat` | `openai-completions` | deepseek-v4.1-flash、glm-5.3 … | `/v1/chat/completions` |
| **`opencode-responses`** | `OpenCode · Responses` | `openai-responses` | 只暴露 responses 端点的模型 | `/v1/responses` |

两条指向**同一个本地代理**，选号 / 额度 / 记账 / 钉号完全共用。
插件用 `providerIds: [...]` 同时登记两条 —— 少登记一条，那条路由的会话头注入与钉号就不生效。

> 有些模型的 `api` 字段**只有 `responses`**。走 `/v1/chat/completions` 会让 opencode 自己做
> chat→responses 转换，而它转工具结果时会产出非法类型 ⇒ `input/N/output: must be string`。
> 也就是说：**只要对话里出现过带内容的工具结果，下一次请求就必挂**。直说 responses 就绕开那层转换。

### 配置示例

```yaml
- insert:
    - id: 'dsh-opencode-pool'
      name: 'dsh-opencode-pool'
      config:
        providerIds: ['opencode-chat', 'opencode-responses']
        port: 18765
        upstreamBase: 'https://opencode.ai/inference/go/v1'
        probeIntervalMs: 60000
        catalogIntervalMs: 1800000
        dataDir: ''          # 留空 = <DSH_HOME>/plugin-data/dsh-opencode-pool

- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      opencode-chat:
        displayName: OpenCode · Chat
        api: openai-completions
        baseURL: http://127.0.0.1:18765/v1
        headers:
          Authorization: Bearer local-placeholder   # 代理会换成真 key，这个值是占位
          x-opencode-session: dsh-opencode-pool
        models:
          - id: deepseek-v4.1-flash
            name: DeepSeek V4.1 Flash (pool)
            contextWindow: 1000000
            maxTokens: 131072
            input: [text, image]
            reasoningEfforts: { low: low, high: high, max: max }
            compat:
              supportsStore: false
              supportsDeveloperRole: false
              supportsStrictMode: true
              maxTokensField: max_tokens
              requiresReasoningContentOnAssistantMessages: true
              thinkingFormat: deepseek
              supportsReasoningEffort: true

      opencode-responses:
        displayName: OpenCode · Responses
        api: openai-responses
        baseURL: http://127.0.0.1:18765/v1
        headers:
          Authorization: Bearer local-placeholder
          x-opencode-session: dsh-opencode-pool
        models:
          - id: subq-savant-1.4-free      # 换成你那条路由上的 responses-only 模型
            name: SubQ Savant 1.4 Free
            # 4M 上下文的模型，输出要留小：见「已知限制」
            contextWindow: 4194304
            maxTokens: 1048576
            input: [text]
            reasoningEfforts: { low: low, high: high, max: max }
            compat:
              # responses 的 compat 与 chat 不是同一套！
              # 写 chat 专属键（如 supportsStore / supportsReasoningEffort）会报配置错。
              supportsDeveloperRole: false
```

> `local-placeholder` 不会发到上游 —— 代理会把 `Authorization` 换成当前号的真 key。

---

## 面板

输入框旁一个按钮，直接显示**正在为本对话服务的那个号**的三个额度（点开是完整面板）。

按钮选号规则：

| 优先级 | 依据 | 含义 |
|---|---|---|
| 1 | `lastUsed`（≤ 5 分钟） | 这个对话刚刚真的被谁服务过 |
| 2 | `peeked` | 现在发请求会用谁 |
| 3 | — | 都没有 ⇒ 显示「无可用号」，**不会**退回全局号 |

- 钉的号被越权时，按钮跟着显示越权后的号并标 `越权`
- 上一次用的号已过期（号序变了），提示里会写明「上次用的是 X（N 分钟前）」

**趋势图**可切换范围与维度：

| 范围 | 分桶 |
|---|---|
| 今日 | 24 个整点 |
| 本周 | 7 天 |
| 本月 | 当月每一天 |
| 任意一天 | 日期框 + `◀ ▶` 翻页 |

| 维度 | 柱子代表 |
|---|---|
| 按号 | 每个号一根 |
| 按模型 | 跨号合计同一模型 |
| 号×模型 | 每个号内部再按模型细分 |

面板里的动作：加号 / 换密钥 / 改名 / 调优先级 / 改阈值 / 停用 / 钉住本对话 / 立即探测。

---

## 数据文件

`<DSH_HOME>/plugin-data/dsh-opencode-pool/`

| 文件 | 内容 |
|---|---|
| `accounts.json` | 号序 + 每号的 key / 名字 / 阈值 / 启停 |
| `sessions.json` | 会话 → 号的钉选 |
| `runtime.json` | 额度快照 / 冷却 / 切换记录 / 分模型统计 / 模型目录缓存 |
| `series.jsonl` | 一行一次请求：`{t, a, m, p, c, o}`（时间/账号/模型/输入/命中缓存/输出） |

- 都是**原子写**（先 `.tmp` 再 rename），覆盖前留 `.bak`。
- **JSON 坏了插件不会覆盖它**：面板会如实报「读不动」，原文件留给你手工修。
- `series.jsonl` **只存 token 不存钱** —— 单价随时从官方 `/models` 拉（30 分钟刷新），读的时候现算。

### 统计口径

| 概念 | 定义 |
|---|---|
| 缓存命中 | `c / p`（命中缓存的输入 token ÷ 全部输入 token）。缓存**按每次请求计费**，只是打折 |
| 峰谷倍率 | 官方 `cost.multipliers`（规则表），**逐条按请求发生的时刻判定**，不用"高峰占比"插值 |
| 估算花费 | `(未命中×input + 命中×cacheRead + 输出×output) ÷ 1e6 × 峰谷倍数` |
| 账号归因 | 由代理逐请求记录 —— DSH 会话日志里**没有**账号标识，这是本插件独有的信息 |

**不算杠杆**：只给花费 / 请求数 / token / 命中率这些原始指标。

### 历史回填

`series.jsonl` 只记插件跑起来之后的请求。要把过去的消耗补进来：

```bash
node tools/backfill.mjs --dry     # 先看会补多少
node tools/backfill.mjs           # 真写（幂等，可反复跑）
```

归因依据是 DSH 会话日志里 `assistant/message` 的 `source.provider`。
默认按账号优先级映射，可用 `--map <old-provider>=<accountId>` 覆盖。

---

## 自检

```bash
node selftest.mjs         # 50 项纯逻辑（不联网）：选号 / 阈值 / 钉号 / 血缘 / 峰谷 / 三维度 / 损坏保护
node smoke.mjs            # 真号端到端：代理 → 上游 → SSE 回吐（会发一条极小请求）
node smoke-failover.mjs   # 假上游造 429：验证自动换号只重试一次
node smoke-responses.mjs  # responses 透传：含 function_call_output 的请求能否 200
```

---

## 已知限制

- 只监听 `127.0.0.1`；插件被禁用/崩溃时这条 provider 不可用（其他 provider 不受影响）。
- 额度百分比来自官方接口；**金额是按官方单价 × 自己统计的 usage 估算的**，不是账单。
- `x-opencode-session` 用真实会话 id（`dsh-<sessionId>`）—— 同一会话恒定，换号也不会变。
- **4M 上下文模型的输出预留必须远小于上下文**。DSH 的 compaction 要求
  `contextWindow - maxTokens > 0`，且再减 `headroomTokens`(65536) 仍 > 0。
  上游 `limit.output` 可能就等于 `context`，照抄会让消息预算变成 0 并拒绝切换。
  例：`contextWindow: 4194304` + `maxTokens: 1048576` ⇒ 消息预算 3M。
- **chat 与 responses 的 `compat` 不是同一套开关**。responses 不接受 `supportsStore`
  （chat 专属）、也不接受 `supportsReasoningEffort`（responses 走原生 `reasoning.effort`）。
- 只支持 responses 的模型**不能**放在 chat 路由上，否则带工具结果后必然 400。

---

## License

MIT
