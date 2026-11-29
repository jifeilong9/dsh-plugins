# AGENTS.md — 本仓库的硬性规则

这个仓库是**公开的**（GitHub public + npm public）。下面几条是硬性规则，不是建议。

## 1. 绝不上传敏感信息

禁止提交 / 推送 / 发布以下任何内容：

- 任何密钥、令牌、密码：npm token（`npm_…`）、GitHub token（`ghp_…`/`gho_…`/`github_pat_…`）、模型 API key（`sk-…`）、云厂商 key（`AKIA…`）、第三方服务 key；
- **DSH 的登录凭据**：Web 访问地址里的 `?token=…`、浏览器 cookie、`~/.dsh` 下的 session/token 文件；
- 凭据文件本体：`.npmrc`、`.env*`、`*.pem`、`*.key`、`*.p12`、`id_rsa*`、`credentials.json`、代理配置里的账号密码；
- 别人的隐私数据、你本机的用户名/邮箱/绝对个人路径（用 `%USERPROFILE%`、`~` 代替）；
- 截图里出现的令牌、真实 URL、别人的信息。截图默认只截组件本身，不截整页。

**允许**出现的：从环境变量读 key 的**变量名**（`MAGPIE_GATEWAY_KEY`、`process.env[...]`）、`127.0.0.1` 本机端口、公开的包元数据。

## 2. 每次提交前

```bash
node tools/scan-secrets.mjs      # 命中即失败，先删掉再提交
```

装一次钩子后，`git commit` 会自动跑它：

```bash
node tools/install-hooks.mjs
```

发布到 npm 之前额外跑 `npm pack --dry-run`，确认包里没有多余文件。

## 3. 已经泄露了怎么办（顺序不能反）

1. **先吊销/重置**那个密钥（npm revoke token、GitHub 删 token、模型厂商换 key）——推上去的瞬间就算泄露；
2. 再从工作区删掉，`git commit`；
3. 历史里还有的话用 `git filter-repo` 重写并 force push（会把所有 commit hash 改掉，先问用户）；
4. 在 GitHub 仓库 Settings → Security 里确认 secret scanning 报警已处理。

## 4. 其它约定

- 版本号三处（`package.json` / `index.js` 的 `CLIENT_BUILD` / `client.js` 的 `BUILD`）只能通过 `node tools/bump.mjs` 改；
- 提交里不带 `Co-authored-by` 之类的虚假署名；
- 这个目录同时是 Trellis 工作区，`.agents/`、`.dsh/DSH.md`、`.dsh/skills/trellis-*`、`.dsh/sessions/` 不进 git（`.gitignore` 已覆盖）。
