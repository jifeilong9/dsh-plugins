# DSH 本地插件仓库

DSH（DeepSeek Harness）的自研插件集合。每个插件是**一个独立的 bundle 包**，放在 `plugins/<slug>/bundle`：
开发时用 profile 的 `link:` 依赖直接挂进 DSH，需要给别人用时再发布到 npm。

[![npm](https://img.shields.io/npm/v/dsh-magpie-quota-resume?label=dsh-magpie-quota-resume)](https://www.npmjs.com/package/dsh-magpie-quota-resume)

> 这个目录同时是一个 Trellis 工作区（`.agents/skills/`、`.dsh/DSH.md`、`.trellis/` 属于 Trellis 工作流，本仓库的插件资产只占用
> `plugins/`、`templates/`、`tools/`、`docs/` 与根 `README.md`，两者互不干扰）。
> 若在这个目录里开 DSH 会话，可以用项目技能 `dsh-plugin-dev`（`.dsh/skills/dsh-plugin-dev/SKILL.md`）直接按流程新建插件。

```
E:\Code\DSH
├─ plugins\
│  └─ magpie-quota-resume\    Magpie 额度 + 限额自动续行插件
│     ├─ bundle\              插件包本身（即 npm 包 dsh-magpie-quota-resume）
│     │  ├─ package.json      dsh.bundle.patch / dsh.client 两个字段最关键
│     │  ├─ cordis.patch.yml  把插件插进宿主插件树
│     │  ├─ index.js          宿主半：Node 侧（路由、工具、事件、定时任务）
│     │  ├─ client.js         客户端半：页面侧（插槽 UI，无 JSX / 无构建）
│     │  ├─ locale\*.json     插件页标题与描述
│     │  ├─ icon.svg
│     │  ├─ test\             纯断言测试（node test/xxx.test.mjs）
│     │  └─ README.md         插件自己的说明
│     └─ docs\                开发期截图等
├─ templates\plugin\bundle\   新插件骨架（由 tools/new-plugin.mjs 复制）
├─ tools\                     仓库级工具
│  ├─ new-plugin.mjs          脚手架：一条命令生成新插件
│  ├─ link-profile.mjs        把插件 bundle 写进 DSH profile（改 package.json + 建目录链接）
│  ├─ bump.mjs                改版本号（三处一起改）+ 跑版本测试 + 提交打 tag
│  ├─ check-client-css.mjs    校验 client.js 里的 CSS 模板字符串是否配平
│  ├─ scan-secrets.mjs        公开仓库前的密钥扫描（npm/GitHub/sk-/私钥/password=）
│  ├─ install-hooks.mjs       装 pre-commit 钩子：有密钥就拒绝提交
│  ├─ asar.js                 读取 DSH 安装包内源码（app.asar）
│  ├─ search-sessions.js      检索历史会话
│  └─ cdp-*.mjs               无头 Chrome + CDP：按手机/桌面尺寸量真实布局
├─ .github\workflows\publish.yml  打 tag 后自动发 npm（OIDC 可信发布 / token 二选一）
└─ docs\
   ├─ creating-a-plugin.md    ★ 插件开发完整说明（从这里开始）
   └─ reference\              从 DSH 安装包里导出的参考文档
```

## 安全红线：这个仓库是公开的

**任何密钥、令牌、密码、登录 cookie 都不许进来**——包括 npm token、GitHub token、模型 API key、DSH 访问地址里的 `?token=`、`.npmrc`/`.env`、私钥文件。详细清单和泄露后的处理顺序见 [AGENTS.md](AGENTS.md)。

三层防护：

```bash
node tools/install-hooks.mjs     # 1. 装一次：pre-commit 自动扫描，命中就拒绝提交
node tools/scan-secrets.mjs      # 2. 手动/CI 随时扫；命中退出码 1
npm pack --dry-run               # 3. 发 npm 前确认包里没有多余文件
```

`.gitignore` 已经挡住 `.env*`、`.npmrc`、`*.pem`、`*.key`、`*.p12`、`id_rsa*`、`credentials.json`；截图只发组件本身，不发整页（避免露出令牌、别人的信息、你本机的路径）。

已经泄露的话，顺序不能反：**先吊销密钥** → 再从文件里删 → 历史里还有就 `git filter-repo` 重写并 force push。

## 5 分钟新建一个插件


```bash
cd E:\Code\DSH
node tools/new-plugin.mjs my-widget --title "我的小部件" --desc "一句话说明它做什么"
```

这条命令会：

1. 复制 `templates/plugin/bundle` 到 `plugins/my-widget/bundle`，把占位符换成
   `@local/dsh-my-widget` / id `my-widget` / 工具名 `my_widget_ping` / 路由 `/my-widget/status.json`；
2. 调用 `tools/link-profile.mjs`，把 `link:E:/Code/DSH/plugins/my-widget/bundle`
   写进 `%USERPROFILE%\.dsh\profiles\desktop\package.json`，追加到 `dsh.profile.bundles`，
   并在 `node_modules\@local\dsh-my-widget` 建目录链接。

然后：

```bash
cd plugins/my-widget/bundle
node test/smoke.test.mjs            # 4 项冒烟测试，改完随时跑
```

让 DSH 真正加载它（二选一）：

- 在会话里让 agent 调 `plugin_manager`：`set_bundle "@local/dsh-my-widget"` 先 `enabled:false` 再 `enabled:true`；
- 或重启 DSH 桌面端。

`client.js` 的改动还需要**刷新一次页面**（页面侧模块只在页面启动时加载）。

## 改动生效对照表

| 你改了什么 | 生效方式 |
| --- | --- |
| `index.js` / `cordis.patch.yml` / 插件 config | 重载 bundle（`plugin_manager set_bundle` false→true），**不用**刷新页面 |
| `client.js`、页面样式 | 重载 bundle **并且**刷新页面 |
| `package.json` 的 `version` | 重载 bundle；页面会在下一次轮询自动升级（见下文版本握手） |
| `locale/*.json`、`icon.svg` | 重载 bundle，刷新插件页 |
| profile 的 `package.json`（依赖/bundles 列表） | 重启 DSH，或重跑 `tools/link-profile.mjs` 后重载 |
| 本仓库的 `tools/*` | 立即生效（都是独立脚本） |

## 版本握手（页面为什么有时"改了没变化"）

DSH 的页面侧模块只在页面启动时加载，且页面外壳（`/` 返回的 HTML）没有缓存头，移动端 WebView 会缓存它。为避免"改了看不到"，本仓库约定：

- 客户端半导出 `BUILD`，每次轮询宿主路由时带上 `?build=<BUILD>&vp=<宽度>`；
- 宿主在响应里回 `clientBuild`；
- 两端不一致时，页面自行 `location.replace(当前URL?b=<新版本>)` 重载一次（换 URL 换缓存键，10 分钟节流）。

`plugins/magpie-quota-resume` 已经实现完整版，照抄它的 `nudgeReload()` 即可；诊断时读宿主路由的 `clients` 字段，能看到"哪个宽度、哪个 build、为什么隐藏"。

## 排错速查

| 现象 | 先查什么 |
| --- | --- |
| 插件列表里没有它 | profile 的 `dependencies` 有 `link:` 值吗？`dsh.profile.bundles` 里有名字吗？`node_modules\@local\<名字>` 链接指向对吗？ |
| 重载报错 / 插件标红 | 宿主半的语法与导入路径；`node --check index.js`；看 DSH 日志里的 `apply` 异常 |
| 页面没变化 | 刷新页面；确认宿主路由响应里的 `clientBuild` 与页面 DOM 上 `data-*build` 一致；见上文版本握手 |
| 路由 401 / forbidden | 忘了 `connection.admit(req)` 与登录 cookie；用带 `?token=` 的地址登录后再 curl |
| 胶囊整条消失 | 组件返回了 `null`（数据没到 / 条件不满足）。别直接 `return null`，显示降级态并上报原因 |
| CSS 写了没生效 | `node tools/check-client-css.mjs client.js`；确认选择器前缀唯一；确认页面加载的是新 build |
| 两个插件抢同一个插槽位置 | `slots.register` 的 `id` 必须唯一；`order` 决定左右顺序 |

## 现有插件

### magpie-quota-resume — Magpie 额度 + 限额自动续行

```bash
npm i dsh-magpie-quota-resume              # 发布版
# 或开发时链接本仓库的 bundle：
node tools/link-profile.mjs plugins/magpie-quota-resume/bundle
```


模型用量限额用尽后自动等待并在重置后继续；读取本机 Magpie 网关的真实额度与重置时间；底部胶囊显示所选模型对应 provider 的额度窗口、上下文占用；注册 `magpie_quota` 工具。详见 [plugins/magpie-quota-resume/bundle/README.md](plugins/magpie-quota-resume/bundle/README.md)；npm 包名 `dsh-magpie-quota-resume`。

## 发版：GitHub 不会替你更新 npm

GitHub 与 npm 是两个独立系统：`git push` 只把代码推到 GitHub，**npm 上的版本不会动**；只有 `npm publish` 才会写 npm。
`npm version` 也只改本地 package.json。想要"打 tag 就自动发 npm"，必须中间加一段自动化（`.github/workflows/publish.yml`，见下）。

### 1. 改版本号（插件有三处必须同步，别手改）

```bash
node tools/bump.mjs magpie-quota-resume patch          # 只改三处 + 跑版本一致性测试
node tools/bump.mjs magpie-quota-resume 2.0.0 --tag --push   # 顺手提交、打 tag <slug>-v<版本>、推送
```

它同步 `package.json` 的 `version`、`index.js` 的 `CLIENT_BUILD`、`client.js` 的 `BUILD`，
然后跑 `test/version.test.mjs`——三者不一致或 client 轮询的路由跟宿主不一致，测试直接失败。

### 2. 打 tag 自动发 npm（可选，一次性配置）

`.github/workflows/publish.yml` 监听 `<slug>-v<版本>` 形式的 tag：从 tag 里取出插件名与版本，
校验与 `package.json` 一致 → 跑该插件全部测试 → `npm publish --provenance`。

它在配置完成前是**惰性**的（job 被 `vars.NPM_PUBLISH_ENABLED` 挡着），配置步骤：

1. npmjs.com → 包页面 → **Settings → Trusted Publisher → GitHub Actions**：Organization/User 填 `jifeilong9`，Repository 填 `dsh-plugins`，Workflow filename 填 `publish.yml`，Environment 留空。
2. 解锁 workflow：`gh variable set NPM_PUBLISH_ENABLED --body true`
3. 之后发版就是：`node tools/bump.mjs <slug> patch --tag --push`，Actions 自动发布（无 token、无动态码，走 OIDC 可信发布，自动带 provenance 签名）。

不想用可信发布也行：在仓库 secrets 里加 `NPM_TOKEN`（npm Automation token），workflow 检测到就用它，检测不到才走 OIDC。

### 3. 手工发（最省事，也最不容易配错）

```bash
node tools/bump.mjs <slug> patch --tag --push
cd plugins/<slug>/bundle && npm publish --registry=https://registry.npmjs.org
```

## 发布到 npm


插件包就是普通 npm 包（`plugins/<slug>/bundle` 就是包根），发布流程与 npm 一致：

1. 包名不能是 `@local/...`（本机私有 scope，npm 不认）；用未占用的名字（例如 `dsh-magpie-quota-resume`）或你自己的 scope；
2. 本机 `.npmrc` 的 registry 指向 npmmirror（只读镜像），发布时必须显式指定官方源：`--registry=https://registry.npmjs.org`；
3. 先 `node tools/scan-secrets.mjs`（公开仓库发版前必跑）和 `npm pack --dry-run` 确认内容，再 `npm publish`；
4. 本地开发可以继续用 `link:` 依赖；别人安装用 `npm i <包名>`，再在 profile 的 `dsh.profile.bundles` 里加上它。

本仓库第一个插件已按此发布：[dsh-magpie-quota-resume@1.3.0](https://www.npmjs.com/package/dsh-magpie-quota-resume)。
账号开启了 2FA（`auth-and-writes`）时，`npm publish` 会走浏览器授权后返回 202，此时包名先被占成 `0.0.0-stage` 占位版本，约 1～2 分钟后真实版本才出现在 registry 上——`npm view` 看到 `0.0.0-stage` 不是失败，等一下再查即可。

## 参考

- 完整开发说明：[docs/creating-a-plugin.md](docs/creating-a-plugin.md)
- 项目技能（DSH 会话内可加载）：[.dsh/skills/dsh-plugin-dev/SKILL.md](.dsh/skills/dsh-plugin-dev/SKILL.md)
- 从安装包导出的页面侧模块与 Web 服务文档：[docs/reference/](docs/reference/)
