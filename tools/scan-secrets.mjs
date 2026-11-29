#!/usr/bin/env node
// Secret scan for a public plugin repo. Fails when a tracked file carries what
// looks like a real credential. Code that *reads* a key (process.env[...],
// apiKeyEnv: 'NAME') is fine and is deliberately not matched.
//
//   node tools/scan-secrets.mjs                 # scan git-tracked files
//   node tools/scan-secrets.mjs path/to/dir     # scan a directory instead
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const target = process.argv[2] ? resolve(process.argv[2]) : repo

const RULES = [
  ['npm automation/publish token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['OpenAI/DeepSeek-style key', /\bsk-[A-Za-z0-9]{20,}\b/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['URL with inline token', /[?&](?:token|access_token|auth|key)=[A-Za-z0-9_-]{16,}/],
  ['literal password assignment', /\b(?:password|passwd|pwd)\s*[:=]\s*['"][^'"\s]{6,}['"]/i],
  ['literal bearer token', /\bBearer\s+[A-Za-z0-9._-]{24,}/],
  ['literal api key assignment', /\bapi[_-]?key\s*[:=]\s*['"][A-Za-z0-9_\-]{20,}['"]/i],
  ['paid service worker secret', /\b(?:sk_live|rk_live|glpat-|xox[baprs]-)[A-Za-z0-9_-]{10,}/],
]

const SKIP_DIRS = new Set(['.git', 'node_modules', '.trellis', '.agents', 'docs/reference'])
const SKIP_EXT = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|zip|gz|tgz|pdf|mp4)$/i
const MAX_BYTES = 2 * 1024 * 1024

function listFiles(root) {
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(full)
      } else if (entry.isFile()) {
        if (SKIP_EXT.test(entry.name)) continue
        if (statSync(full).size > MAX_BYTES) continue
        files.push(full)
      }
    }
  }
  walk(root)
  return files
}

const files = target === repo
  ? execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
    .map((path) => join(repo, path))
    .filter((path) => {
      try {
        return !SKIP_EXT.test(path) && statSync(path).size <= MAX_BYTES
      } catch {
        return false
      }
    })
  : listFiles(target)

const findings = []
for (const file of files) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    continue
  }
  const lines = text.split('\n')
  for (const [name, pattern] of RULES) {
    lines.forEach((line, index) => {
      if (pattern.test(line)) {
        findings.push({ file: relative(repo, file).replaceAll('\\', '/'), line: index + 1, name, snippet: line.trim().slice(0, 120) })
      }
    })
  }
}

if (findings.length === 0) {
  console.log(`scan-secrets: ${files.length} files, no credentials found`)
  process.exit(0)
}

console.error(`scan-secrets: ${findings.length} possible credential(s)`)
for (const finding of findings) {
  console.error(`  ${finding.file}:${finding.line}  [${finding.name}]`)
  console.error(`    ${finding.snippet}`)
}
process.exit(1)
