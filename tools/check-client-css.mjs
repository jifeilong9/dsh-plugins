#!/usr/bin/env node
// Guard for client halves that ship a CSS template literal: a stray backtick or
// unbalanced brace inside the literal parses as JS but silently kills the CSS
// after it (the page then keeps the previous styles, which is very confusing).
//
//   node tools/check-client-css.mjs <client.js> [...]
//
// Extracts every `const <NAME> = \`...\`` literal whose name contains CSS and
// reports unbalanced braces plus the first offending line.
import fs from 'node:fs'

const files = process.argv.slice(2)
if (files.length === 0) {
  console.error('usage: node tools/check-client-css.mjs <client.js> [...]')
  process.exit(2)
}

let failed = false
for (const file of files) {
  const source = fs.readFileSync(file, 'utf8')
  const pattern = /const\s+([A-Za-z0-9_]*CSS[A-Za-z0-9_]*)\s*=\s*`/g
  let match
  let seen = 0
  while ((match = pattern.exec(source)) !== null) {
    seen += 1
    const name = match[1]
    const startLine = source.slice(0, match.index).split('\n').length
    let i = match.index + match[0].length
    let css = ''
    let closed = false
    while (i < source.length) {
      const ch = source[i]
      if (ch === '\\') { css += source.slice(i, i + 2); i += 2; continue }
      if (ch === '`') { closed = true; break }
      css += ch
      i += 1
    }
    if (!closed) {
      console.error(`${file}: ${name} (line ${startLine}) has no closing backtick`)
      failed = true
      continue
    }
    let depth = 0
    let line = startLine
    let problem
    for (const ch of css) {
      if (ch === '\n') line += 1
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
      if (depth < 0 && problem === undefined) problem = `closes a block it never opened (line ${line})`
    }
    if (problem === undefined && depth > 0) problem = `leaves ${depth} block(s) open`
    if (problem !== undefined) {
      console.error(`${file}: ${name} (line ${startLine}) ${problem}`)
      failed = true
    } else {
      console.log(`ok - ${pathName(file)} ${name} (${css.length} chars)`)
    }
  }
  if (seen === 0) console.log(`ok - ${pathName(file)} has no CSS template literal`)
}

function pathName(file) {
  return file.replace(/\\/g, '/').split('/').slice(-2).join('/')
}

process.exit(failed ? 1 : 0)
