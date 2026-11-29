#!/usr/bin/env node
// Scaffold a new DSH plugin from templates/plugin.
//
//   node tools/new-plugin.mjs <slug> [--title "标题"] [--desc "一句话描述"]
//                               [--dir <plugins dir>] [--no-link]
//
// <slug> becomes the directory name, the patch entry id and the tool prefix:
// `my-widget` -> plugins/my-widget/bundle, id `my-widget`, tool `my_widget_ping`,
// package `@local/dsh-my-widget`.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')

function usage(code = 0) {
  console.log(`用法: node tools/new-plugin.mjs <slug> [--title "标题"] [--desc "描述"] [--dir plugins] [--no-link]

  <slug>   小写字母/数字/连字符，例如 my-widget
  --title  插件页与胶囊上显示的名字（默认用 slug）
  --desc   一句话描述，写进 package.json 与 locale
  --dir    插件根目录（默认 <repo>/plugins）
  --no-link  只生成文件，不写进 DSH profile
`)
  process.exit(code)
}

const args = { slug: undefined, title: undefined, desc: undefined, dir: undefined, link: true }
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--title') args.title = argv[++i]
  else if (arg === '--desc') args.desc = argv[++i]
  else if (arg === '--dir') args.dir = argv[++i]
  else if (arg === '--no-link') args.link = false
  else if (arg === '--help' || arg === '-h') usage(0)
  else if (args.slug === undefined) args.slug = arg
  else usage(2)
}
if (args.slug === undefined) usage(2)

const slug = args.slug
if (!/^[a-z][a-z0-9-]{1,30}$/.test(slug)) {
  console.error(`slug 只能用 2~31 个字符的小写字母/数字/连字符，且以字母开头: "${slug}"`)
  process.exit(2)
}

const title = args.title ?? slug
const desc = args.desc ?? `${title} — DSH 插件`
const pkg = `@local/dsh-${slug}`
const tool = `${slug.replace(/-/g, '_')}_ping`

const template = path.join(root, 'templates', 'plugin', 'bundle')
if (!fs.existsSync(template)) {
  console.error(`找不到模板: ${template}`)
  process.exit(2)
}

const pluginDir = path.resolve(args.dir ?? path.join(root, 'plugins'), slug)
const bundleDir = path.join(pluginDir, 'bundle')
if (fs.existsSync(bundleDir)) {
  console.error(`目标已存在: ${bundleDir}`)
  process.exit(2)
}

const TEXT = new Set(['.js', '.mjs', '.json', '.md', '.yml', '.yaml', '.svg', '.txt', '.css'])
const tokens = {
  __SLUG__: slug,
  __PKG__: pkg,
  __TITLE__: title,
  __DESC__: desc,
  __TOOL__: tool,
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) {
      copyDir(source, target)
      continue
    }
    if (!TEXT.has(path.extname(entry.name))) {
      fs.copyFileSync(source, target)
      continue
    }
    let text = fs.readFileSync(source, 'utf8')
    for (const [token, value] of Object.entries(tokens)) text = text.split(token).join(value)
    fs.writeFileSync(target, text)
  }
}

copyDir(template, bundleDir)

console.log(`已生成 ${bundleDir}`)
console.log(`  package: ${pkg}`)
console.log(`  id     : ${slug}`)
console.log(`  tool   : ${tool}`)
console.log(`  route  : /${slug}/status.json`)

if (args.link) {
  const result = spawnSync(process.execPath, [path.join(here, 'link-profile.mjs'), bundleDir], { stdio: 'inherit' })
  if (result.status !== 0) {
    console.error('链接进 profile 失败；文件已生成，可稍后重跑 tools/link-profile.mjs')
    process.exit(result.status ?? 1)
  }
}

console.log(`
下一步:
  1. 改代码       ${path.join(bundleDir, 'index.js')}
                  ${path.join(bundleDir, 'client.js')}
  2. 跑测试       node ${path.join(bundleDir, 'test', 'smoke.test.mjs')}
  3. 让 DSH 加载  在会话里让 agent 调用 plugin_manager set_bundle '${pkg}'（先 false 再 true），
                  或重启 DSH；页面改动需要刷新一次页面。
  4. 查路由       curl -s "http://127.0.0.1:3180/${slug}/status.json"（带登录 cookie）
详见 docs/creating-a-plugin.md`)
