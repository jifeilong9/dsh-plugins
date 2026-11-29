// Smoke test for __PKG__: no Host, no browser, plain assertions.
// Run: node test/smoke.test.mjs
import assert from 'node:assert/strict'
import { apply, name } from '../index.js'

let passed = 0
function check(label, fn) {
  fn()
  passed += 1
  console.log('ok -', label)
}

/** Minimal stand-in for the Cordis context: records what apply() attaches. */
function stubContext() {
  const routes = []
  const tools = []
  const effects = []
  const ctx = {
    effect(fn, label) {
      effects.push(label)
      return fn()
    },
    inject(services, callback) {
      const child = {
        effect: ctx.effect,
        webServer: { register: (route) => routes.push(route) },
        tools: { register: (tool) => tools.push(tool) },
      }
      callback(child)
    },
    get() {
      return undefined
    },
  }
  return { ctx, routes, tools, effects }
}

check('exports the plugin name', () => {
  assert.equal(typeof name, 'string')
  assert.ok(name.length > 0)
})

check('apply registers one route and one tool', () => {
  const { ctx, routes, tools } = stubContext()
  apply(ctx, { message: 'pong' })
  assert.equal(routes.length, 1)
  assert.equal(tools.length, 1)
  assert.equal(routes[0].kind, 'exact')
  assert.equal(typeof routes[0].handler, 'function')
})

check('the route answers JSON with no-store', async () => {
  const { ctx, routes } = stubContext()
  apply(ctx, { message: 'pong' })
  const res = {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers ?? {} },
    end(body) { this.body = body ?? '' },
  }
  await routes[0].handler({ url: '/', headers: {} }, res)
  assert.equal(res.status, 200)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(JSON.parse(res.body).message, 'pong')
})

check('the tool renders one text block', async () => {
  const { ctx, tools } = stubContext()
  apply(ctx, {})
  const value = await tools[0].execute({}, {})
  const blocks = tools[0].output.render({}, value)
  assert.equal(blocks[0].type, 'text')
  assert.ok(blocks[0].text.includes(value.message))
})

console.log(`\n${passed} checks passed`)
