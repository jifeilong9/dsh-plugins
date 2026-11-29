#!/usr/bin/env node
// Wire one local plugin bundle into a DSH profile without pnpm:
//   - profile package.json gets `"<name>": "link:<bundle path>"`
//   - the name is appended to `dsh.profile.bundles`
//   - profile/node_modules/<name> becomes a junction to the bundle
//
// Usage:
//   node tools/link-profile.mjs <bundle-dir> [--profile <dir>] [--name <pkg name>]
//
// The package name defaults to what the bundle's package.json declares.
import fs from 'node:fs'
import path from 'node:path'

function parseArgs(argv) {
  const args = { bundle: undefined, profile: undefined, name: undefined }
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--profile') args.profile = argv[++i]
    else if (arg === '--name') args.name = argv[++i]
    else if (args.bundle === undefined) args.bundle = arg
  }
  return args
}

const args = parseArgs(process.argv)
if (args.bundle === undefined) {
  console.error('usage: node tools/link-profile.mjs <bundle-dir> [--profile <profile dir>] [--name <package name>]')
  process.exit(2)
}

const bundle = path.resolve(args.bundle)
const manifestPath = path.join(bundle, 'package.json')
if (!fs.existsSync(manifestPath)) {
  console.error(`no package.json in ${bundle}`)
  process.exit(2)
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
const name = args.name ?? manifest.name
if (typeof name !== 'string' || name.length === 0) {
  console.error('the bundle package.json needs a name (or pass --name)')
  process.exit(2)
}

const profile = path.resolve(args.profile ?? path.join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh', 'profiles', 'desktop'))
const profileManifestPath = path.join(profile, 'package.json')
if (!fs.existsSync(profileManifestPath)) {
  console.error(`no profile package.json at ${profileManifestPath}`)
  process.exit(2)
}

const profileManifest = JSON.parse(fs.readFileSync(profileManifestPath, 'utf8'))
profileManifest.dependencies = profileManifest.dependencies ?? {}
const linkValue = `link:${bundle.replace(/\\/g, '/')}`
const previous = profileManifest.dependencies[name]
profileManifest.dependencies[name] = linkValue

profileManifest.dsh = profileManifest.dsh ?? {}
profileManifest.dsh.profile = profileManifest.dsh.profile ?? {}
const bundles = Array.isArray(profileManifest.dsh.profile.bundles) ? profileManifest.dsh.profile.bundles : []
const hadBundle = bundles.includes(name)
if (!hadBundle) bundles.push(name)
profileManifest.dsh.profile.bundles = bundles

fs.writeFileSync(profileManifestPath, `${JSON.stringify(profileManifest, null, 2)}\n`)

// Keep an existing pnpm lockfile honest. pnpm writes `link:` targets relative to
// the profile directory, which cannot express another drive on Windows — a later
// `pnpm install` would then materialize a broken junction (this happened: the
// plugin silently left the boot manifest and its route 404'd). Pinning the
// absolute target here makes any future install reproduce the real path.
const lockPath = path.join(profile, 'pnpm-lock.yaml')
if (fs.existsSync(lockPath)) {
  const lines = fs.readFileSync(lockPath, 'utf8').split('\n')
  const nameLine = lines.findIndex((line) => line.trim() === `'${name}':` || line.trim() === `${name}:`)
  if (nameLine >= 0) {
    const indent = lines[nameLine].match(/^\s*/)[0].length
    let changed = false
    for (let i = nameLine + 1; i < lines.length; i += 1) {
      const line = lines[i]
      if (line.trim().length === 0) continue
      const lineIndent = line.match(/^\s*/)[0].length
      if (lineIndent <= indent) break
      if (/^\s*(specifier|version):\s*link:/.test(line)) {
        const key = line.trim().startsWith('specifier') ? 'specifier' : 'version'
        const next = `${' '.repeat(lineIndent)}${key}: ${linkValue}`
        if (lines[i] !== next) {
          lines[i] = next
          changed = true
        }
      }
    }
    if (changed) {
      fs.writeFileSync(lockPath, lines.join('\n'))
      console.log(`lockfile updated: ${lockPath}`)
    }
  }
}

const target = path.join(profile, 'node_modules', ...name.split('/'))
fs.mkdirSync(path.dirname(target), { recursive: true })
fs.rmSync(target, { recursive: true, force: true })
fs.symlinkSync(bundle, target, 'junction')

console.log(`linked ${name}`)
console.log(`  bundle : ${bundle}`)
console.log(`  profile: ${profile}`)
console.log(`  link   : ${previous === undefined ? '(new)' : `${previous} -> ${linkValue}`}`)
console.log(`  bundles: ${hadBundle ? 'already listed' : 'appended to dsh.profile.bundles'}`)
console.log('\nNext: reload the bundle (agent tool `plugin_manager set_bundle`) or restart DSH, then refresh the page.')
