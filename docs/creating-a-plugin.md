# 如何给 DSH 写插件

本文是本仓库的插件开发手册。目标：看完能独立写出一个"有页面 UI + 宿主逻辑"的插件，并且知道**怎么验证它真的在跑**。

配套材料：

- 骨架：`templates/plugin/bundle`（`node tools/new-plugin.mjs <slug>` 自动复制）
- 完整示例：`plugins/magpie-quota-resume/bundle`（包名 `dsh-magpie-quota-resume`）（Hook 事件、同源路由、工具、定时任务、版本握手全都有）
- 从安装包导出的原始文档：`docs/reference/client-modules.md`、`docs/reference/web-server.md`

---

## 1. 心智模型

一个 DSH 插件是一个 npm 包，包里有 **两个可选的半边**：

| 半边 | 文件 | 运行位置 | 能做什么 |
| --- | --- | --- | --- |
| 宿主半 | `index.js` | DSH 主进程（Node） | 注册 HTTP 路由、模型工具、监听 agent/session 事件、创建定时任务、读写会话状态 |
| 客户端半 | `client.js` | 页面（浏览器 / WebView） | 往插槽里塞 React 组件：底栏胶囊、输入框旁按钮、侧边栏面板…… |

两半边**不共享内存**，只用 HTTP 通信：宿主半注册一个同源 JSON 路由，客户端半轮询它（页面与宿主同源，没有 CORS 问题）。

生命周期：

```
DSH 启动 / 重载插件
  └─ 读 profile: dependencies 里 link: 指向的包 + dsh.profile.bundles 名单
     └─ 读每个包的 package.json → dsh.bundle.patch → cordis.patch.yml
        └─ 按 patch 把插件 insert 进插件树 → 调 apply(ctx, config)
页面加载
  └─ 拿到 __DSH_BOOT__（含每个插件的 client.js 地址 + rev）
     └─ window.__ModuleLoader__.load(...) 执行客户端半 → 注册插槽组件
```

关键推论：

- 改 `index.js` → 重载插件即可，**页面不用刷新**。
- 改 `client.js`（或它内含的 CSS）→ 必须**刷新页面**，因为页面启动时才拉这个模块。
- `apply()` 里挂的一切都会在插件卸载时自动清理；只有你自己创建的定时器/Map 需要手动收尾（放 `ctx.effect`）。

---

## 2. 最小插件：文件与字段

```
plugins/my-widget/bundle/
├─ package.json        包身份 + 两个 dsh 字段
├─ cordis.patch.yml    把插件插进宿主插件树
├─ index.js            宿主半（可省略）
├─ client.js           客户端半（可省略，但要在 package.json 里去掉 dsh.client）
├─ locale/zh.json      插件页标题/描述
├─ icon.svg            插件页图标
└─ test/smoke.test.mjs 冒烟测试
```

`package.json` 里真正影响加载的只有这几处：

```json
{
  "name": "@local/dsh-my-widget",
  "version": "0.1.0",
  "type": "module",
  "exports": {
    ".": "./index.js",
    "./client": "./client.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "immediately": true,
      "inject": ["@deepseek-ai/dsh-client-ui-conversation"]
    }
  }
}
```

- `exports["."]` 是宿主半入口；`exports["./client"]` 是客户端半入口。
- `dsh.bundle.patch` 指向 Cordis patch：告诉加载器"这个包要往插件树里插入什么"。
- `dsh.client.inject` 声明客户端半依赖哪些页面插件（要找的插槽在哪个插件里注册的）。`immediately: true` 表示页面一启动就加载，不等别的。
- `version` 参与页面自升级握手（见第 7 节），每次改客户端半就把它 +1。

`cordis.patch.yml`：

```yaml
- insert:
    - id: my-widget            # 插件树里的条目 id，诊断里显示为 include:my-widget
      name: '@local/dsh-my-widget'
      # config:                  # 可选：apply(ctx, config) 的第二个参数
      #   message: 你好
      # disabled: true         # 可选：装上但先不启用
```

---

## 3. 宿主半（`index.js`）

导出 Cordis 插件即可，不需要框架：

```js
export const name = 'my-widget'
export const inject = []            // 必需服务；不满足就不加载
export function apply(ctx, config) { /* 全部逻辑 */ }
```

### 3.1 上下文（`ctx`）常用面

| 用法 | 说明 |
| --- | --- |
| `ctx.inject([service], cb)` | 等某个**可选**服务就绪后再执行；服务缺失则静默跳过。插件能在无 UI 的 profile 里跑，就靠它 |
| `ctx.get(name)` | 直接取服务，取不到会抛，用 try/catch 或包一层 |
| `ctx.effect(register, label)` | 注册副作用并绑定插件生命周期；`register` 返回 disposer |
| `ctx.on(event, handler)` | 监听事件（见 3.4）；必须 `return next()` 继续瀑布流 |
| `ctx.logger` / `ctx.log` | 日志 |

### 3.2 可用的服务

| 服务 | 能做什么 |
| --- | --- |
| `webServer` | `register({ kind: 'exact' \| 'prefix', path, handler })`：注册同源 HTTP 路由 |
| `connection` | `admit(req)` → `{ rejection }`；路由鉴权必用 |
| `tools` | `register({ name, description, parameters, output, execute })`：给模型加工具 |
| `agents` | `get(sessionId)` 取 agent；`agent.session.id`、`agent.model.current()` |
| `schedule` | `create({ title, prompt, timing, target })`、`catalog()`、`edit({ id, action })`：持久定时任务（关掉 DSH 也会在到点时投递一条消息） |
| `goals` | `get(agent)`、`block(agent, ref, reason)`、`resume(agent, ref)`：阻塞/恢复进行中的 Goal |

工具的参数 schema 是 JSON Schema 子集：`type / properties / required / additionalProperties / items / enum / const / oneOf`。`output.render(args, value)` 返回 `[{ type: 'text', text }]` 供聊天渲染。

### 3.3 同源路由 + 鉴权（照抄这段）

```js
ctx.inject(['webServer'], (webCtx) => {
  const route = {
    kind: 'exact',
    path: '/my-widget/status.json',
    handler: async (req, res) => {
      const connection = (() => { try { return ctx.get('connection') } catch { return undefined } })()
      if (connection?.admit) {
        const admission = connection.admit(req)
        if (admission && 'rejection' in admission) {
          res.writeHead(admission.rejection)            // 401 / 403
          res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
      }
      const body = JSON.stringify({ at: new Date().toISOString() })
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      })
      res.end(body)
    },
  }
  const register = () => webCtx.webServer.register(route)
  if (typeof webCtx.effect === 'function') webCtx.effect(register, 'my-widget: route')
  else register()
})
```

要点：

- 路由路径要有唯一前缀（`/my-widget/`），否则可能和其他插件撞车。
- **必须** `admit(req)`：页面是带着登录 cookie 同源请求的，不鉴权等于把数据暴露给同网段任何人。
- 一定加 `cache-control: no-store`：页面在轮询，WebView 缓存会导致"数据永远不更新"。
- `webServer` 是可选服务，用 `ctx.inject` 而不是 `inject` 数组，才能在无浏览器的 profile 里也加载。

### 3.4 事件

| 事件 | payload | 常见用法 |
| --- | --- | --- |
| `agent/request` | `{ agent, signal }` | 发模型请求前的预检（例如额度不足时先等） |
| `agent/request-error` | `{ agent, failure, retryPolicy, signal, provider, turn }` | 失败后决定：`return { kind: 'retry' }` 重试，或 `return next()` 交给别人 |
| `session/event` | `(session, event)` | `event.type === 'turn/end'` 收尾 |
| `agent/disposed` | `({ agent })` | 清理会话级状态 |

规则：hook 里**任何异常都要自己 try/catch**，否则会打断用户的一轮对话。

---

## 4. 客户端半（`client.js`）

没有构建步骤、没有 JSX、没有 npm 依赖安装——只有页面已经加载的 `react`。

```js
window.__ModuleLoader__.load({
  id: '@local/dsh-my-widget',        // 必须等于 package.json 的 name
  factory(require) {
    const React = require('react')
    const h = React.createElement
    function Pill() { return h('button', { className: 'my-widget-pill' }, 'hi') }
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'my-widget',            // 全局唯一
          order: 10,                  // 越大越靠右
          label: () => '我的小部件',   // 插槽检查器里显示
        }, Pill))
      },
    }
  },
})
```

### 4.1 插槽怎么找

已知可用的插槽（已验证）：

| 插槽 | 位置 | 性质 |
| --- | --- | --- |
| `conversation.composer.dock` | 输入框卡片下方那一行 | 列表，每项自带 `order` |
| `conversation.input.right` | 输入框右侧按钮区 | 列表 |
| `conversation.input.model` | 模型选择器那一格 | 链式/单选 |
| `conversation.input.activity` | 输入框上方的活动区 | 列表 |

查更多插槽的两种办法：

1. 会话里用 `cordis_inspect_list` 找到 client 平台的 `slots` 提供者，再 `cordis_inspect_query`（**客户端 provider 不接受 input 参数，必须留空**）拿到当前插槽树与 props；
2. 直接读安装包里的契约文件：

```bash
cd E:\Code\DSH
node tools/asar.js list "contract/slots.ts"          # 列出所有插槽契约
node tools/asar.js cat "dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/contract/slots.ts"
```

### 4.2 组件能拿到的 props

`conversation.composer.dock` 的 props（其它插槽见契约文件）：

| prop | 用途 |
| --- | --- |
| `sessionId` | 当前会话 id |
| `useProjection(name)` | 读宿主投影数据，见下表 |
| `useSession()` / `useSessions()` | 会话对象 |
| `useChat()` / `useConversation()` | 对话状态 |

常用投影：

| 投影 | 形状 |
| --- | --- |
| `modelSelection` | `{ lastUsed, next }`，每项 `{ provider, model, reasoningEffort? }` |
| `sessionStats` | `{ turns, steps, llmMs, toolMs, ttftMs, decodeMs, decodeTokens }` |
| `tokenUsage` | `{ uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }` |

### 4.3 样式与主题

- 把 CSS 写成一个模板字符串常量，在组件里渲染 `<style>{CSS}</style>`（`React.Fragment` 包住 style + 真正元素）。
- **给所有选择器加插件前缀**（`.my-widget-*`）：插槽不会给你隔离作用域。
- 用主题变量而不是写死颜色：`--dsw-alias-label-primary/secondary/tertiary`、`--dsw-alias-state-{error,warn,success}-primary`、`--dsw-alias-border-l1/l2`、`--dsw-alias-interactive-bg-hover`、`--dsw-alias-brand-primary`、`--dsw-radius-sm/md/lg`。
- 字号用 `calc(var(--dsh-content-font-size-secondary, 13px) - 1px)` 这类写法跟随用户的界面字号。
- CSS 模板字符串里**不要出现反引号**，会截断字符串。写完跑 `node tools/check-client-css.mjs client.js`。

### 4.4 dock 的真实结构（做底栏插件必读）

实测（Chromium，DOM 直读）：

```html
<div class="GRgSLq_dock" data-composer-dock style="display:flex; align-items:center; justify-content:center; gap:12px; padding-top:4px">
  <div data-slot="conversation.composer.dock" style="display:contents">
    <!-- 你的组件和其他插件的组件都直接排在这一层，是 dock 的 flex 项 -->
  </div>
  <span class="A6Bq1a_root">…上下文圆环…</span>
</div>
```

- 插槽外壳是 `display:contents`，所以**你的根元素就是 flex 项**，`flex` / `order` / `align-self` 直接对它生效。
- dock 高度按内容走（非 hero 态有 `min-height: calc(22px + 字号增量)`）；把胶囊控制在 **22px 高**（`line-height: 20px` + 上下各 `1px` padding）就能和原生读数对齐。
- 手机（`max-width: 700px`）上宿主读数扩散开来会换行：想固定"两行"就在媒体查询里接管 `display:flex; flex-wrap:wrap; align-items:center; justify-content:center` 并显式给 `column-gap`。
- 千万不要假设"空间看起来够就够"：胶囊自带 `padding: 1px 8px`，两个就是 32px 隐形宽度，差 4px 就会换行。**用 `tools/cdp-*.mjs` 量真实盒子**，别靠肉眼。

---

## 5. 从宿主到页面：数据通路

推荐形态（magpie-quota-resume 就是这么做的）：

1. 宿主半把状态算好，用一个同源路由暴露成 JSON（带鉴权 + `no-store`）；
2. 客户端半 `useEffect` 里首次立即拉一次，然后 `setInterval` 轮询（30 秒左右；宿主那边自己加缓存，别把上游打爆）；
3. 拿不到数据时**显示降级态**（例如"额度读取失败"），不要 `return null` 让整块消失——用户会以为插件坏了；
4. 关键状态（版本、视口宽度、失败原因）一并回报给宿主，宿主存进内存并通过诊断字段回显，这样"改了没生效"能一眼定位。

---

## 6. 配置

`config` 来自 patch 条目的 `config:` 字段，`apply(ctx, config)` 第二个参数就是它。约定：

```js
const DEFAULTS = { enabled: true, intervalSeconds: 30 }
function resolveConfig(config) {
  return { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) }
}
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  // 用 cfg.xxx
}
```

在 profile 的 patch 文件里覆盖（可以在 `dsh.profile.bundles` 之外单独写一个 patch 文件，也可以直接改插件包的 `cordis.patch.yml` 默认值）。多写默认值、少写必填项：别人装上去不该先读文档才能跑。

---

## 7. 版本握手与自升级（重点）

客户端半只在页面启动时加载，而 DSH 的页面外壳（`/` 的 HTML）没有缓存头，移动端 WebView 会缓存它 —— 这就是"我改了代码，用户刷新了却没变化"的根因（本仓库踩过）。

三段式做法：

```js
// client.js
const BUILD = '0.1.0'                                  // 与 package.json version 同步
url.searchParams.set('build', BUILD)                   // 每次轮询带上自己是谁
url.searchParams.set('vp', String(window.innerWidth))  // 顺手带视口，宿主能区分手机/电脑

// 宿主响应里回当前应加载的版本
value.clientBuild = CLIENT_BUILD

// 客户端发现不一致 → 换 URL 重载一次（换缓存键，绕开 WebView 的 HTML 缓存）
const next = new URL(location.href)
next.searchParams.set('b', String(expected))
location.replace(next.toString())     // 用 sessionStorage 做 10 分钟节流，避免死循环
```

宿主顺便把每次轮询的 `{ build, viewport, why?, provider? }` 记进内存（magpie-quota-resume 的 `clients` 字段），排查时一眼看出：

- `build: "unknown"` → 那一端还是没有握手的旧客户端，必须手动重载一次页面；
- 有 `why: "no-windows"` → 前端因为拿不到数据而隐藏，问题在数据源，不在 CSS。

---

## 8. 测试

不需要测试框架，`node` 自带断言即可：

```js
import assert from 'node:assert/strict'
import { apply, name } from '../index.js'

const { ctx, routes, tools } = stubContext()   // 自己写 20 行 ctx 桩
apply(ctx, { message: 'pong' })
assert.equal(routes.length, 1)
```

原则：

- **把业务逻辑写成纯函数并 export**（解析、分类、格式化），测试直接 import —— 本仓库 magpie-quota-resume 的 69 项测试就是这么来的；
- `apply()` 用桩 ctx 验证"注册了什么"（路由/工具/监听器数量与形状）；
- 有外部依赖（HTTP 网关）时，桩里注入一个假的 `fetch`，顺便验证超时与退避逻辑；
- 需要打真网关的验证单独写脚本（例如 `verify-live.mjs`），不要混进测试。

跑：

```bash
cd plugins/my-widget/bundle
node test/smoke.test.mjs
```

---

## 9. 安装、重载、验证

### 9.1 安装（把插件挂进 profile）

```bash
cd E:\Code\DSH
node tools/link-profile.mjs plugins/my-widget/bundle      # 写 link: 依赖 + 建 node_modules 链接
```

它会改 `%USERPROFILE%\.dsh\profiles\desktop\package.json`（`dependencies` 与 `dsh.profile.bundles`）并重建
`node_modules\@local\dsh-my-widget` 目录链接。`node tools/new-plugin.mjs` 已经自动做过这一步。

### 9.2 重载

在会话里让 agent 调 `plugin_manager`：

```
set_bundle  target="@local/dsh-my-widget"  enabled=false
set_bundle  target="@local/dsh-my-widget"  enabled=true
```

（等价于 DSH 里对这个 bundle 关一次再开；每次重载 `client.js` 的 rev 都会变。）

### 9.3 验证宿主半真的在跑

```bash
# 1) 登录并保存 cookie（token 从 web_access_url 拿，每次启动都会变）
J=/tmp/dsh-cj.txt
curl -s -c $J -L "http://127.0.0.1:3180/?token=<token>" -o /dev/null

# 2) 确认 boot 清单里有你的插件和新的 rev
curl -s -b $J -L http://127.0.0.1:3180/ | grep -o '"id":"@local/dsh-my-widget","url":"[^"]*"'

# 3) 确认路由活着
curl -s -b $J -o /dev/null -w "%{http_code}\n" "http://127.0.0.1:3180/my-widget/status.json"

# 4) 确认页面拿到的是新客户端半（随便挑一个只在最新版里出现的字符串）
REV=$(curl -s -b $J -L http://127.0.0.1:3180/ | grep -o '"id":"@local/dsh-my-widget","url":"[^"]*rev=[0-9a-f]*"' | grep -o 'rev=[0-9a-f]*' | cut -d= -f2)
curl -s -b $J "http://127.0.0.1:3180/plugins/??@local/dsh-my-widget/client.js&rev=$REV" | grep -c "my-widget-pill"
```

### 9.4 验证页面半真的在跑

- 刷新页面；用浏览器 DevTools 看 DOM 里出现你的元素（建议给根元素加 `data-my-widget-build`）。 
- 没有 DevTools 的场景（手机），用仓库里的 CDP 脚本按视口宽度量真实布局：

```bash
# 无头 Chrome（一次启动，后台常驻）
"C:/Program Files/Google/Chrome/Application/chrome.exe" --headless=new --remote-debugging-port=9333 \
  --user-data-dir=C:/tmp/chrome-prof --window-size=1200,900 about:blank &

node tools/cdp-open-dump.mjs "http://127.0.0.1:3180/?token=<token>" 400   # 手机宽度
node tools/cdp-dock-dump.mjs C:/tmp/shot.png                              # 当前宽度下的 dock 几何
```

`cdp-dock-dump.mjs` 会打印每个可见元素的 `top/bottom/垂直中心/字号`，判断"对齐/换行"比看截图可靠。

---

## 10. 调试工具箱

| 需求 | 命令 |
| --- | --- |
| 看 DSH 内部实现（装在 `D:/DeepSeek Harness/resources/app.asar`） | `node tools/asar.js list <关键字>` / `cat <成员路径>` / `grep <正则>` |
| 找某个插槽的契约与 props | `node tools/asar.js grep "conversation.composer.dock"` 再 `cat` 命中的文件 |
| 查页面当前插槽树 | 会话里 `cordis_inspect_list` → `cordis_inspect_query`（client provider 不要传 input） |
| 量真实布局 | `tools/cdp-*.mjs` |
| 搜历史会话里的报错 | `node tools/search-sessions.js "关键词"` |
| 校验客户端 CSS 模板 | `node tools/check-client-css.mjs client.js` |

`tools/asar.js`、`search-sessions.js` 是 CommonJS，直接 `node` 跑；`cdp-*.mjs` 需要先起无头 Chrome。

---

## 11. 发布前检查清单

- [ ] `node --check index.js`、`node --check client.js` 通过
- [ ] `node test/*.test.mjs` 全绿
- [ ] `node tools/check-client-css.mjs client.js` 通过
- [ ] `node tools/scan-secrets.mjs` 无命中（公开仓库前必跑：别把 key、token、`.env`、profile 的登录 cookie 带出去）
- [ ] `index.js` 的 hook 都包了 try/catch，异常不会打断对话
- [ ] 路由做了 `connection.admit`，响应带 `cache-control: no-store`
- [ ] 客户端拿不到数据时有降级显示，不会整块消失
- [ ] 客户端 CSS 选择器都带插件前缀，颜色/字号走主题变量
- [ ] dock 类组件在 400/360/344 px 宽度下都测过（可用 CDP 脚本）
- [ ] `BUILD` 与 `package.json.version` 一致，宿主 `CLIENT_BUILD` 同步
- [ ] 插件 `README.md` 写清：做什么、怎么配、怎么验证、有什么限制

### 真正发到 npm 时

版本号在插件的**三处**被钉住，必须同步（`package.json` 的 `version`、`index.js` 的 `CLIENT_BUILD`、`client.js` 的 `BUILD`）。
别手改，用脚本：

```bash
node tools/bump.mjs <slug> patch                     # 三处一起改 + 跑 test/version.test.mjs
node tools/bump.mjs <slug> 1.3.1 --tag --push         # 顺手提交、打 tag <slug>-v1.3.1、推送
cd plugins/<slug>/bundle
npm pack --dry-run                                   # 先看打进包里的文件
npm publish --registry=https://registry.npmjs.org    # 注意：本机 .npmrc 常指向 npmmirror
```

`bundle/test/version.test.mjs` 会校验：三处版本号一致、client 轮询的路由与宿主 `STATUS_PATH` 一致、
loader id 与包名一致、`cordis.patch.yml` 引用的包名一致。发版前跑一遍，能挡掉大部分"发了但页面不生效"。

想让 `git push` 顺带发 npm，用 `.github/workflows/publish.yml`（tag 触发，OIDC 可信发布或 `NPM_TOKEN` 二选一，
默认被 `vars.NPM_PUBLISH_ENABLED` 挡住，配置好再打开），详见仓库 README「发版：GitHub 不会替你更新 npm」。

几个只有踩过才知道的坑：

- **registry 必须显式指定**。本机 `.npmrc` 里的 npmmirror 是只读镜像，往它发布只会失败。
- **账号开了 2FA（`auth-and-writes`）** 时，npm 会打印一个浏览器授权地址并轮询 `/-/v1/done`；在浏览器里确认后，`PUT` 返回 **202**，CLI 打印 “being processed and may take a few minutes”。这不是失败。
- 处理期间 registry 上会出现占位版本 **`0.0.0-stage`**（`stub: true`，「Temporary package placeholder for staged publishing」）。**别去动它**，1～2 分钟后真实版本自动替换它；`npm view <包名> version` 会从 `0.0.0-stage` 跳到你发布的版本。
- `npm publish --otp=<6 位码>` 适合自动化，但动态码 30 秒过期，跨进程/跨人传递基本必失败——本地交互式（服务器当场挑战）成功率最高。
- 包名里不要用 `@local/`（私有 scope 发不出去），发布前先 `npm view <name>` 确认没被占。
