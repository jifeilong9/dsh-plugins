#!/usr/bin/env node
// Bump one plugin's version in every place it is pinned, optionally commit + tag.
//
//   node tools/bump.mjs <slug> patch|minor|major|<x.y.z> [--tag] [--push] [--dry-run]
//
// A DSH bundle pins its version three times, and they must agree:
//   plugins/<slug>/bundle/package.json   "version"
//   plugins/<slug>/bundle/index.js       const CLIENT_BUILD = '...'
//   plugins/<slug>/bundle/client.js      const BUILD = '...'
// test/version.test.mjs fails the build if they drift, so bump through this script.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flags = new Set(args.filter((arg) => arg.startsWith('--')))
const [slug, bump] = args.filter((arg) => !arg.startsWith('--'))

function fail(message) {
  console.error(`bump: ${message}`)
  process.exit(1)
}

if (!slug || !bump) fail('usage: node tools/bump.mjs <slug> patch|minor|major|<x.y.z> [--tag] [--push] [--dry-run]')

const bundle = join(repo, 'plugins', slug, 'bundle')
if (!existsSync(join(bundle, 'package.json'))) fail(`no bundle at plugins/${slug}/bundle`)

const manifestPath = join(bundle, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const current = manifest.version
const [major, minor, patch] = current.split('.').map(Number)

const next = /^\d+\.\d+\.\d+$/.test(bump)
  ? bump
  : bump === 'major'
    ? `${major + 1}.0.0`
    : bump === 'minor'
      ? `${major}.${minor + 1}.0`
      : bump === 'patch'
        ? `${major}.${minor}.${patch + 1}`
        : fail(`unknown bump "${bump}" (use patch|minor|major or an explicit x.y.z)`)

if (next === current) fail(`version is already ${current}`)

const hostPath = join(bundle, 'index.js')
const clientPath = join(bundle, 'client.js')
const hostSource = readFileSync(hostPath, 'utf8')
const clientSource = readFileSync(clientPath, 'utf8')

if (!/const CLIENT_BUILD = '[^']+'/.test(hostSource)) fail('index.js has no CLIENT_BUILD pin')
if (!/const BUILD = '[^']+'/.test(clientSource)) fail('client.js has no BUILD pin')

if (flags.has('--dry-run')) {
  console.log(`dry run: ${manifest.name} ${current} -> ${next}`)
  process.exit(0)
}

manifest.version = next
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
writeFileSync(hostPath, hostSource.replace(/const CLIENT_BUILD = '[^']+'/, `const CLIENT_BUILD = '${next}'`))
writeFileSync(clientPath, clientSource.replace(/const BUILD = '[^']+'/, `const BUILD = '${next}'`))

const versionTest = join(bundle, 'test', 'version.test.mjs')
if (existsSync(versionTest)) {
  execFileSync(process.execPath, [versionTest], { cwd: bundle, stdio: 'inherit' })
}

console.log(`\n${manifest.name}: ${current} -> ${next}`)

if (!flags.has('--tag')) {
  console.log('\nnext:')
  console.log(`  node tools/bump.mjs ${slug} ${next} --tag --push   # commit + tag + push`)
  console.log(`  cd plugins/${slug}/bundle && npm publish --registry=https://registry.npmjs.org`)
  process.exit(0)
}

const tag = `${slug}-v${next}`
const paths = [manifestPath, hostPath, clientPath].map((path) => path.slice(repo.length + 1).replaceAll('\\', '/'))

const git = (gitArgs) => execFileSync('git', gitArgs, { cwd: repo, stdio: 'inherit' })

git(['add', '--', ...paths])
git(['commit', '-m', `release(${slug}): ${next}`, '--', ...paths])
git(['tag', '-a', tag, '-m', `${manifest.name} ${next}`])
console.log(`\ntagged ${tag}`)

if (flags.has('--push')) {
  git(['push', 'origin', 'HEAD', '--follow-tags'])
  console.log('pushed')
} else {
  console.log(`\nnext: git push origin HEAD --follow-tags`)
}
