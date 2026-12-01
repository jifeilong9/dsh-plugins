# 限额自动续行（dsh-magpie-quota-resume）

在模型用量限额（quota / usage limit / rate limit）用尽后，自动等待限额重置并把中断的工作继续下去——相当于把 T3 Code 的「usage limit recovery」搬进 DSH，并且直接读本机 Magpie 网关的实时额度来决定「等到什么时候」。

[![npm](https://img.shields.io/npm/v/dsh-magpie-quota-resume)](https://www.npmjs.com/package/dsh-magpie-quota-resume)

## 安装

```bash
npm i dsh-magpie-quota-resume
```

装完把它加进 profile 的 bundle 列表（`~/.dsh/profiles/<profile>/package.json`）：

```json
{
  "dependencies": { "dsh-magpie-quota-resume": "^1.4.4" },
  "dsh": { "profile": { "bundles": ["dsh-magpie-quota-resume"] } }
}
```

然后重载 profile（`plugin_manager set_bundle` 关再开，或重启 DSH），刷新页面即可。开发本仓库时也可以不装包，直接 `node tools/link-profile.mjs plugins/magpie-quota-resume/bundle` 用 `link:` 挂本地目录。

## 行为

1. **限额前的预检（pre-flight）**：每个模型请求发出前，如果当前路由走 Magpie，插件先读一次额度（默认 5 秒缓存）。若已用尽且重置在 `preflight.maxWaitSeconds`（默认 120 秒）内，就在本步骤内静默等到重置再发请求——用户看不到失败，也不浪费一次必然失败的调用；若重置还很远，则照常发请求，交给下面的失败路径处理。
2. **识别限额失败**：`QUOTA`、`RATE_LIMIT`、`HTTP_429/402` 等失败码，或失败文本命中 `usage limit`、`quota`、`rate limit`、`额度`、`限额`、`余额不足` 等模式。
3. **读取重置时间**：Magpie 有该 provider 的额度时以它为准（取所有已用尽窗口中**最晚**的 `resetsAt`）；否则用提供方 `retry-after`，再否则解析错误文本（JSON 的 `resets_in_seconds` / `resets_at`、ISO 时间戳、Codex 的 `Try again at 3:37 PM.`、`resets in 2h 30m`、`请在 90 秒后重试`、`次日 0 点重置` 等）。
4. **短等待在回合内完成**：重置时间在 `inlineMaxSeconds`（默认 300 秒）以内时，插件在同一个回合里等待后重试该请求，对话不中断。
5. **长等待交给持久定时任务**：否则结束这一轮（用户看到原始限额错误），并在内置 Schedule 中创建一条一次性任务，到预计恢复时间向同一会话投递一条「自动续行」消息，开启新一轮继续工作。DSH 关闭时错过的投递会在下次启动时补投。
6. **未知重置时间时退避探测**：提供方不告诉重置时间、Magpie 也没有数据时，按 `probeDelaysSeconds`（默认 10 分钟、30 分钟、1 小时后每 1 小时）创建续行探测。探测编号会从遗留任务标题里续上，DSH 重启后不会被重置；`maxProbes` 也按跨重启的累计值计算。
7. **保护 Goal**：等待期间把进行中的 Goal 以稳定代码 `quota-exhausted` 置为 blocked，避免自动 Goal 轮次把预算空耗在限额上；探测/续行成功（回合 completed）后自动 resume 该 Goal，Goal 轮次随之继续。
8. **换供应商即取消等待**：续行任务只属于「被限额的那个 provider」。用户把会话模型切到另一个供应商并发出请求时（`agent/request`），插件立刻删除该会话的待续行任务、解除自己加的 Goal 阻塞；输入框上方的额度警示条在客户端下一次轮询时随之消失。这样原 provider 重置时不会再叫醒会话，新的一轮进行到一半时也不会插入续行消息。任务标题里的 provider 因此记的是稳定 id（如 `opencode-go`），提示词里仍是展示名（如 `OpenCode Go`）。

余额不足、账户欠费等需要充值才能恢复的失败（`insufficient balance`、`ACCOUNT_QUOTA`、`余额不足`、`请充值`）不会自动探测。

## 配置

默认值通常够用。需要调整时，在 profile 的 `cordis.patch.yml` 中按 id 覆盖 `quota-resume` 的配置（覆盖是整块替换，未写的字段仍取默认值）：

```yaml
- id: magpie-quota-resume
  config:
    enabled: true
    providers: []                 # 只对指定 provider 路由生效；空 = 全部
    inlineMaxSeconds: 300         # 重置时间在此范围内的等待放在回合内完成
    inlineBudgetSeconds: 600      # 单个回合内联等待的总预算，超出后改用定时任务
    resetMarginSeconds: 90        # 在解析出的重置时间之后再多等多久（默认 90 秒，避开重置瞬间仍被网关拦住的空档）
    probeDelaysSeconds: [600, 1800, 3600]   # 未知重置时间的探测间隔（最后一档重复）
    maxProbes: 0                  # 探测上限；0 = 一直探测
    durableResume: true           # 是否创建持久定时任务
    blockGoal: true               # 等待期间阻塞进行中的 Goal
    preflight:
      enabled: true               # 发请求前先查额度，短重置直接等掉
      maxWaitSeconds: 120         # 预检最多愿意在步骤内等待多久
      cacheMs: 5000               # 额度快照缓存时间，避免每步都打网关
      nearRemaining: 5            # 剩余 <= 此值（%）时记一条「接近限额」警告
    # resumePrompt: '自定义续行提示词，可用 {providerName} {provider} {model} {window} {resetAt} {waitSeconds}'
    # probePrompt: '自定义探测提示词，可用 {providerName} {provider} {model} {waitSeconds}'
```

`resumePrompt` / `probePrompt` 里的占位符会被真实值替换（例如 `{providerName}` → `OpenCode Go`、`{window}` → `5 hours 0%`、`{resetAt}` → `11-29 08:41`）；模板里没写占位符就按原样发送。

## Magpie 额度查询（推荐）

插件直接读取本机 Magpie 网关的实时额度：`GET http://127.0.0.1:3425/v1/magpie/quotas`（趋势用 `/v1/magpie/quotas/history`）。

- 按 session 当前模型 id（如 `opencode-go/deepseek-v4.1-flash`）定位 Magpie provider（`opencode-go`），查出该 provider 的窗口（5 小时 / 7 天 / 月 / MCP 等）里 `remaining = 0` 的窗口。
- 所有被用尽的窗口都必须重置，所以取它们 `resetsAt` 中最晚的一个作为权威恢复时间——比解析错误文本准确，也不会瞎猜。
- 拿不到（Magpie 未运行、provider 未知、窗口未用尽）时，自动退回错误文本解析与退避探测。网关不可用时按 `failureBackoffSeconds` 退避，不会每一步都付一次超时。
- 「已用尽但重置时间已过」的陈旧快照视为未知，绝不乐观续行；Magpie 若仍显示用尽，下一次续行会按最新重置时间重新排程，自动纠正。

配置：

```yaml
- id: quota-resume
  config:
    magpie:
      enabled: true
      baseURL: http://127.0.0.1:3425   # 本机 magpie 网关
      routes: [magpie]                 # 走 magpie 的 DSH 路由名
      apiKeyEnv: MAGPIE_GATEWAY_KEY    # 可选，Bearer 鉴权
      timeoutMs: 2500
      exhaustedRemaining: 0            # remaining <= 此值视为用尽（%）
      failureBackoffSeconds: 30        # 读取失败后的静默期
```

## 额度工具 `magpie_quota`

注册为模型工具，可以直接在对话里问「查一下额度」，也可以在插件日志里看到同样的判断逻辑。参数 `provider` 可选（如 `opencode-go`、`zhipu`）。

它返回每个 provider 的窗口、已用/剩余百分比、重置时间与倒计时，并额外给出：

- **消耗速度与续航**：用历史采样估算每小时掉多少个百分点（`burnPerHour`），以及按当前速度还能撑多久（`exhaustInSeconds` / `exhaustsBeforeReset`）——例如「≈80 分钟 of runway at 30%/h — will run out before the reset」，提醒你在撞墙前先收尾或换模型。
- **本会话的续行状态**：`resume.scheduled` / `resumeAt` / `provider` / `probes` / `inSeconds` / `title` / `taskId`，一眼看出「现在有没有待续行任务、几点会被叫醒」。传 `{"cancel": true}` 可以顺手取消本会话的待续行任务。

## 底部用量显示（页面胶囊）

插件带一个 Client 半（`client.js`），在会话输入框下方（`conversation.composer.dock`，与 Activity / Usage 胶囊同一行）加一个用量胶囊：

- 读当前会话**所选模型**对应的 provider：模型 id 前缀即 Magpie provider，例如 `opencode-go/deepseek-v4.1-flash` → `opencode-go`；
- 显示该 provider 各窗口的剩余百分比，例如 `OpenCode Go  5h 96% · 7d 98% · 月 99%`；
- 左侧圆点按最紧张的窗口着色：>30% 绿、10–30% 黄、≤10% 红；
- 悬停显示每个窗口的重置时刻、倒计时、「按当前速度约 X 后用尽（撑不到重置）」以及待续行任务的提醒（明细里也带取消按钮）；手机上没有悬停，**点一下胶囊**会就地展开同样的明细（再点收起）；
- 模型路由不经 Magpie、或 Magpie 读取失败时胶囊自动隐藏，不占位；
- **手机/窄屏**（≤700 px）固定折成两排：第一排是宿主的两条读数（`轮次/步数 · tok/s` 与 `token 总量 · 缓存命中`），第二排是 `额度条 + 上下文环`。为了真正塞进一行，窄屏做了三处“看不见的宽度”回收（不省略任何读数）：① 宿主读数胶囊左右各有 8 px 内边距，两条就是 32 px 隐形宽——现在收到 3 px；② 胶囊内图标与文字的 6 px 间隙收到 4 px；③ dock 的 `column-gap` 12→2 px。再加上字号 12→11 px、图标 14→12 px、`letter-spacing: -0.2px`，合计腾出约 26 px，而两条读数原本只超出卡片宽度约 5 px，所以两行稳定成立。额度条在窄屏隐藏 provider 名字（输入框上方已有模型选择器），也不重复显示 tok/s（速度/缓存/输出 token 在点开明细里）。桌面宽度一律不受影响。

> 布局细节（DOM 实测）：composer 的 dock 是 `<div data-composer-dock>`，本身是 `display:flex; align-items:center; justify-content:center; gap:12px; padding-top:4px`；插槽外壳是 `div[data-slot="conversation.composer.dock"]{display:contents}`，所以每个插件的根元素直接就是 dock 的 flex 项（`flex`/`order`/`align-self` 都生效）。dock 的横向可用宽度 = 卡片宽度（`width: calc(100% - 2×side-clearance - 2×dock-inset)`），而宿主读数胶囊自带 `padding: 1px 8px` —— 两条就是 32px 隐形宽度，这就是"看着还有空、却差几个像素换行"的原因。窄屏因此接管成显式 flex（`flex-wrap: wrap; align-items:center; column-gap:4px`），并把胶囊内边距收到 3px、字号 11px、图标 12px，让两条宿主读数并排在第一行、额度条与上下文环在第二行；全宽度再加一条 `[data-composer-dock] > * { vertical-align: middle }`，保证非 flex 退化情形下也按盒子中线对齐。

数据来自 Host 半注册的同源只读路由 `GET /magpie-quota/status.json`（复用工具用的同一份 Magpie 快照，带 Connection 访问校验），Client 每 30 秒轮询一次；Host 不可用时静默隐藏。

### 提示条（输入框上方）

限额用尽、宿主已经排好自动续行时，输入框上方还会多一条琥珀色警示条（插槽 `conversation.input.dock`，与 T3 Code 的 usage-limit recovery 横幅同构）：

- 左侧 `!` 圆圈图标 + 粗体「`provider` 额度已用尽」；
- 中间是「`HH:MM:SS` 自动继续（还剩 1 天 2 小时）」，倒计时**每秒**刷新（`inSeconds` 减去本地流逝时间，不额外打网关）；未知重置时间的探测任务显示「重新探测额度」；
- 右侧「取消自动续行」按钮：`POST /magpie-quota/status.json` 带 `{taskId, sessionId}`，宿主只删除**本会话**的续行任务，成功后提示条立刻消失；失败就地显示「取消失败: …」并保留提示条；
- 没有待续行任务时不渲染，不占位；同一会话有多条时显示第一条并附「另有 N 条」。

注意：Client 半只在页面启动时加载，改动 `client.js` 后需要**刷新页面**（Ctrl/⌘+R）才能看到新版本；Host 半（`index.js`）重载插件即生效。

## 版本握手（页面自动升级）

客户端每次轮询 `/magpie-quota/status.json` 时会带上自己的构建号（`?build=&vp=`），宿主在响应里回 `clientBuild`：
若两者不一致，页面会在 10 分钟节流内自行 `location.replace(<当前 URL>?b=<新版本>)` 重载一次（用带版本参数的 URL 作为新的缓存键，绕开 WebView 对页面外壳的缓存）。每次轮询的客户端版本/视口宽度都会记录在响应的 `clients` 字段里，排查"改了没生效"时先看这里——`build: "unknown"` 说明那一端还是老客户端，必须手动重载一次页面。

## 限制

- 依赖内置 Schedule 插件（桌面/Web 组合默认挂载）；续行任务会出现在「定时任务」列表里，可随时手动删除。
- 续行通过投递一条普通用户消息实现，因此恢复后的工作从新一轮回合继续，而不是静默重试原请求。
- 若提供方配置了 `retryPolicy.mode: always`，重试由 `dsh-llm-retry` 无限接管，本插件不再介入（此时也不会按重置时间调度）。
- 子 Agent（delegated child）会话不能作为 Schedule 目标，其限额失败只在回合内做短等待，不安排定时续行。
- 探测会产生额外的模型请求（每次探测通常被限额直接拒绝），但不消耗会话内容。
- 预检依赖 Magpie 的额度是否被网关及时刷新；若网关读取的额度滞后，可能仍会撞到一次限额，由失败路径兜底。
- 底部胶囊依赖 Web 组合同源路由；以 `file://` 加载页面的组合里读不到 `/magpie-quota/status.json`，胶囊自动隐藏（其余能力不受影响）。

## English

`Quota resume` watches `agent/request-error` failures, recognizes usage-limit/quota failures, and resumes work after the limit resets. When the failing route goes through the local Magpie gateway it reads `GET /v1/magpie/quotas` and uses the newest reset among the exhausted quota windows, which is authoritative; otherwise it parses `retry-after` headers and provider wording. Short limits are retried inside the same turn; longer ones become a durable one-shot Schedule task that delivers a "continue where you left off" message to the same session, and unknown reset times probe on a backoff schedule (probe numbering survives restarts). A pre-flight guard (`agent/request`) absorbs a reset that is only a couple of minutes away before the request is even sent, so the user never sees that failure. A pending resume belongs to the provider that hit the limit: sending a request on another provider's model drops the task and its warning strip right away, unblocks the Goal, and never wakes the Session on the old provider. While waiting it blocks an active Goal with the stable reason `quota-exhausted` and resumes it once a later model request succeeds. The `magpie_quota` tool reports live windows, reset countdowns, a history-based burn rate / runway estimate, and the pending auto-resume state of the current session. A Client half also renders a compact usage pill under the composer for the provider of the Session's selected model, fed by the same-origin `GET /magpie-quota/status.json` route the Host half serves. Balance/billing failures are never auto-resumed.
