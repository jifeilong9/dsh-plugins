// Version-consistency test: the three version pins must never drift apart.
// Run: node test/version.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (file) => readFileSync(join(root, file), 'utf8')

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log('ok -', name)
}

const pkg = JSON.parse(read('package.json'))
const hostBuild = read('index.js').match(/const CLIENT_BUILD = '([^']+)'/)?.[1]
const clientBuild = read('client.js').match(/const BUILD = '([^']+)'/)?.[1]

check('package.json version is plain semver', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
})

check('host CLIENT_BUILD matches package.json', () => {
  assert.equal(hostBuild, pkg.version)
})

check('client BUILD matches package.json', () => {
  assert.equal(clientBuild, pkg.version)
})

check('client polls the route the host serves', () => {
  const hostRoute = read('index.js').match(/const STATUS_PATH = '([^']+)'/)?.[1]
  const clientRoute = read('client.js').match(/const STATUS_PATH = '([^']+)'/)?.[1]
  assert.ok(hostRoute && clientRoute, 'both halves must declare STATUS_PATH')
  assert.equal(clientRoute, hostRoute.replace(/^\//, ''))
})

check('loader id equals the package name', () => {
  const loaderId = read('client.js').match(/id: '([^']+)'/) ?.[1] ?? read('client.js').match(/id:\s*'([^']+)'/)?.[1]
  assert.ok(loaderId, 'client.js must declare a loader id')
  assert.equal(loaderId, pkg.name)
})

check('cordis patch inserts the package name', () => {
  const patch = read('cordis.patch.yml')
  assert.ok(patch.includes(`name: '${pkg.name}'`), 'cordis.patch.yml must reference the package name')
})

console.log(`\n${passed} checks passed`)
