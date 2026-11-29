#!/usr/bin/env node
// Install git hooks that keep credentials out of this public repo.
//
//   node tools/install-hooks.mjs           # pre-commit: scan-secrets
//   node tools/install-hooks.mjs --remove  # uninstall
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const remove = process.argv.includes('--remove')

let hooksDir
try {
  hooksDir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: repo, encoding: 'utf8' }).trim()
} catch {
  console.error('install-hooks: not a git checkout')
  process.exit(1)
}

const hooksPath = resolve(repo, hooksDir)
const hookFile = join(hooksPath, 'pre-commit')

const MARKER = '# installed by tools/install-hooks.mjs'
const script = `#!/bin/sh
${MARKER}
# Block commits that carry credentials (see AGENTS.md).
cd "$(git rev-parse --show-toplevel)" || exit 1
node tools/scan-secrets.mjs || {
  echo ""
  echo "pre-commit: 发现疑似密钥，提交已中止。"
  echo "  1) 先吊销那个密钥；2) 从文件里删掉；3) 重新提交。见 AGENTS.md。"
  exit 1
}
`

if (remove) {
  if (existsSync(hookFile) && readFileSync(hookFile, 'utf8').includes(MARKER)) {
    rmSync(hookFile)
    console.log('install-hooks: pre-commit removed')
  } else {
    console.log('install-hooks: no hook installed by this script')
  }
  process.exit(0)
}

mkdirSync(hooksPath, { recursive: true })
if (existsSync(hookFile) && !readFileSync(hookFile, 'utf8').includes(MARKER)) {
  const backup = `${hookFile}.before-dsh-plugins`
  writeFileSync(backup, readFileSync(hookFile))
  console.log(`install-hooks: existing pre-commit backed up to ${backup}`)
}

writeFileSync(hookFile, script)
chmodSync(hookFile, 0o755)
console.log(`install-hooks: pre-commit installed at ${hookFile}`)
console.log('install-hooks: it runs node tools/scan-secrets.mjs before every commit')
