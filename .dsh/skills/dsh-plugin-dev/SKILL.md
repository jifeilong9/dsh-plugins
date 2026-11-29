---
name: dsh-plugin-dev
description: "在本仓库（E:/Code/DSH）新建、修改、加载与验证 DSH 插件（bundle 包：宿主半 index.js + 客户端半 client.js）。当任务涉及给 DeepSeek Harness 加插件、改插件 UI/底栏胶囊/路由/工具、排查插件不生效时使用。包含脚手架命令、link-profile、重载、版本握手与验证命令。"
---

# DSH 插件开发（本仓库）

本仓库是 DSH 插件集合：`plugins/<slug>/bundle` 是插件包本身，`templates/plugin/bundle` 是骨架，
完整手册见 `docs/creating-a-plugin.md`。

## 新建插件

```bash
cd E:/Code/DSH
node tools/new-plugin.mjs <slug> --title "中文名" --desc "一句话说明"
```

命令会复制模板、替换占位符，并调用 `tools/link-profile.mjs` 写进
`%USERPROFILE%\.dsh\profiles\desktop\package.json`（`link:` 依赖 + `dsh.profile.bundles` +
`node_modules/@local/<name>` 目录链接）。

## 改完怎么生效

| 改动 | 生效方式 |
| --- | --- |
| `index.js`（宿主半） | 重载 bundle：`plugin_manager set_bundle` 先 `enabled:false` 再 `true`（页面不用刷） |
| `client.js`（客户端半 / CSS） | 重载 bundle + **刷新页面**（页面模块只在启动时加载） |
| `version` | 重载 bundle；页面靠版本握手自行升级 |

## 验证（别只看截图）

```bash
cd plugins/<slug>/bundle
node --check index.js && node --check client.js
node test/smoke.test.mjs
node ../../tools/check-client-css.mjs client.js
```

真实路由与页面：先 `web_access_url` 拿 `?token=`，`curl -c` 存 cookie，再
`curl -b` 请求 `<路由>`；页面侧用 `tools/cdp-*.mjs`（无头 Chrome，`--remote-debugging-port=9333`）
按 400/1095 等宽度量真实盒子，比肉眼可靠。

## 硬规则

- 路由必须 `ctx.get('connection').admit(req)` 鉴权，并带 `cache-control: no-store`；
- 事件 hook（`agent/request`、`agent/request-error`、`session/event`、`agent/disposed`）必须 try/catch 后 `return next()`；
- 客户端半没有 JSX、没有构建，只能 `require('react')`；CSS 模板字符串里不能出现反引号；
- 客户端拿不到数据要显示降级态，不要 `return null` 让整块消失；
- 客户端 `BUILD` 与 `package.json.version`、宿主 `CLIENT_BUILD` 保持一致；
- 底栏胶囊（`conversation.composer.dock`）高度按 22px 做（`line-height: 20px` + `padding: 1px`），
  手机（≤700px）必须实测 344/360/400 px 下不炸行。

## 排错顺序

1. 插件列表里有没有（profile 依赖 + bundles 名单）；
2. 宿主日志里 `apply` 有没有抛；
3. 路由 HTTP 状态（401 = 鉴权，404 = 路径/未注册，503 = 内部异常）；
4. 页面 DOM 里有没有你的元素与 `data-*-build`；宿主诊断字段里的 `build`/`why` 是"改了没生效"的最快线索。

## 硬性规则：绝不把敏感信息放进这个仓库

这个仓库是公开的（GitHub public + npm public）。新建或修改插件后：

1. 提交前必须 `node tools/scan-secrets.mjs`（装了 `node tools/install-hooks.mjs` 后 pre-commit 会自动跑）；
2. 绝不写入：npm/GitHub token、模型 API key、DSH 的 `?token=` 与 cookie、`.npmrc`、`.env`、私钥、代理账号密码；
3. 代码里只能出现**变量名**（`MAGPIE_GATEWAY_KEY`、`process.env[...]`），不能出现值；
4. 文档里用 `%USERPROFILE%` / `~`，不要写本机用户名路径；截图只截组件，不截整页；
5. 一旦发现泄露：**先吊销密钥**，再删文件，最后才处理 git 历史。完整清单见仓库根目录 `AGENTS.md`。
