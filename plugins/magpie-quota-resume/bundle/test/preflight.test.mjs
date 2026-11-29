// Pre-flight guard and prompt-rendering tests for dsh-magpie-quota-resume.
// Run: node test/preflight.test.mjs
import assert from 'node:assert/strict'
import { apply, RESUME_TITLE_PREFIX } from '../index.js'

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  console.log('ok -', name)
}

function makeHarness(options = {}) {
  const listeners = new Map()
  const created = []
  const deleted = []
  const logs = []
  const tasks = options.tasks ?? []
  let fetchCalls = 0
  const tools = []
  const routes = []
  const ctx = {
    logger: {
      info(message) { logs.push({ level: 'info', message }) },
      warn(message) { logs.push({ level: 'warn', message }) },
    },
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') dispose() },
    get(name) { return name === 'connection' ? options.connection : undefined },
    inject(names, register) {
      if (names.includes('tools')) {
        register({ tools: { register: (definition) => { tools.push(definition); return () => {} } } })
      }
      if (names.includes('webServer')) {
        register({ webServer: { register: (route) => { routes.push(route); return () => {} } } })
      }
    },
    agents: { get: () => undefined },
    schedule: {
      async catalog() { return tasks },
      async create(request, actorSessionId) {
        created.push({ request, actorSessionId })
        return { id: `task-${created.length}`, scheduledAt: 'scheduled' }
      },
      async edit(request) { deleted.push(request); return request },
    },
  }
  let impl = async (url) => {
    const payload = String(url).includes('/quotas/history')
      ? { data: options.history ?? [] }
      : { data: options.quotas ?? [] }
    const body = JSON.stringify(payload)
    return { ok: true, status: 200, async json() { return JSON.parse(body) } }
  }
  const fetch = (...args) => { fetchCalls += 1; return impl(...args) }
  const setFetch = (next) => { impl = next }
  const run = (config = {}) => apply(ctx, {
    ...config,
    magpie: { fetch, ...(config.magpie ?? {}) },
    preflight: { cacheMs: 0, ...(config.preflight ?? {}) },
  })
  return { ctx, listeners, created, deleted, logs, tasks, tools, routes, fetch, setFetch, run, fetchCalls: () => fetchCalls }
}

function makeAgent(id = 's1', model = 'opencode-go/deepseek-v4.1-flash', provider = 'magpie') {
  return {
    id,
    session: { id, header: { delegationDepth: 0 } },
    model: { current: () => ({ provider, model }) },
  }
}

async function raiseRequest(harness, agent) {
  const handler = harness.listeners.get('agent/request')
  assert.ok(handler, 'request listener registered')
  const next = async () => 'config'
  const startedAt = Date.now()
  const result = await handler({ agent, turn: 1, step: 1, signal: new AbortController().signal }, next)
  return { result, elapsedMs: Date.now() - startedAt }
}

async function raiseRequestError(harness, agent, payload = {}) {
  const handler = harness.listeners.get('agent/request-error')
  assert.ok(handler, 'request-error listener registered')
  const decision = await handler({
    agent,
    turn: 1,
    step: 1,
    provider: 'magpie',
    failure: { code: 'QUOTA', message: 'usage limit reached' },
    retryPolicy: { mode: 'normal' },
    signal: new AbortController().signal,
    ...payload,
  }, async () => undefined)
  return decision
}

const blocking = (ms) => [
  {
    provider: 'opencode-go',
    name: 'OpenCode Go',
    windows: [{ name: '5 hours', used: 100, remaining: 0, resetsAt: new Date(Date.now() + ms).toISOString() }],
  },
]

const healthy = [
  {
    provider: 'opencode-go',
    name: 'OpenCode Go',
    windows: [{ name: '5 hours', used: 10, remaining: 90, resetsAt: new Date(Date.now() + 3600_000).toISOString() }],
  },
]

await check('pre-flight does not delay a request when the quota is healthy', async () => {
  const h = makeHarness({ quotas: healthy })
  h.run({ preflight: { cacheMs: 0 } })
  const { result, elapsedMs } = await raiseRequest(h, makeAgent())
  assert.equal(result, 'config')
  assert.ok(elapsedMs < 500, `expected no wait, took ${elapsedMs}ms`)
  assert.ok(h.fetchCalls() >= 1, 'quota was consulted before the request')
  assert.equal(h.created.length, 0)
})

await check('pre-flight absorbs a short reset instead of failing the request', async () => {
  const h = makeHarness({ quotas: blocking(1200) })
  h.run({ preflight: { maxWaitSeconds: 60 }, resetMarginSeconds: 0 })
  const { result, elapsedMs } = await raiseRequest(h, makeAgent())
  assert.equal(result, 'config')
  assert.ok(elapsedMs >= 1000, `expected to wait for the reset, took ${elapsedMs}ms`)
  assert.equal(h.created.length, 0, 'no durable task for a short reset')
  assert.ok(h.logs.some((entry) => entry.message.includes('pre-flight wait')), 'wait was logged')
})

await check('pre-flight leaves a long reset to the durable resume path', async () => {
  const h = makeHarness({ quotas: blocking(2 * 3600_000) })
  h.run({ preflight: { maxWaitSeconds: 120 } })
  const { result, elapsedMs } = await raiseRequest(h, makeAgent())
  assert.equal(result, 'config')
  assert.ok(elapsedMs < 500, `expected no wait, took ${elapsedMs}ms`)
  assert.equal(h.created.length, 0)
  assert.ok(h.logs.some((entry) => entry.message.includes('too long to hold the step')))
})

await check('pre-flight can be disabled', async () => {
  const h = makeHarness({ quotas: blocking(1200) })
  h.run({ preflight: { enabled: false } })
  const { result, elapsedMs } = await raiseRequest(h, makeAgent())
  assert.equal(result, 'config')
  assert.ok(elapsedMs < 300, `expected no wait, took ${elapsedMs}ms`)
  assert.equal(h.fetchCalls(), 0, 'no quota call when the guard is off')
})

await check('pre-flight ignores routes that do not go through Magpie', async () => {
  const h = makeHarness({ quotas: blocking(1200) })
  h.run({ preflight: { maxWaitSeconds: 60 } })
  const { result, elapsedMs } = await raiseRequest(h, makeAgent('s1', 'gpt-5.6-sol', 'cliproxyapi'))
  assert.equal(result, 'config')
  assert.ok(elapsedMs < 300, `expected no wait, took ${elapsedMs}ms`)
  assert.equal(h.fetchCalls(), 0)
})

await check('pre-flight survives a Magpie outage', async () => {
  const h = makeHarness({ quotas: [] })
  h.setFetch(async () => { throw new Error('econnrefused') })
  h.run()
  const { result, elapsedMs } = await raiseRequest(h, makeAgent())
  assert.equal(result, 'config')
  assert.ok(elapsedMs < 1500)
})

await check('a near-limit provider is reported once, without flooding the log', async () => {
  const h = makeHarness({
    quotas: [{
      provider: 'zhipu',
      name: 'Zhipu GLM',
      windows: [{ name: '7 days', used: 97, remaining: 3, resetsAt: new Date(Date.now() + 3600_000).toISOString() }],
    }],
  })
  h.run({ preflight: { nearRemaining: 5, cacheMs: 0 } })
  await raiseRequest(h, makeAgent('s1', 'zhipu/glm-5.4'))
  await raiseRequest(h, makeAgent('s1', 'zhipu/glm-5.4'))
  const warnings = h.logs.filter((entry) => entry.level === 'warn' && entry.message.includes('close to its limit'))
  assert.equal(warnings.length, 1, `expected one warning, got ${warnings.length}`)
  assert.ok(warnings[0].message.includes('7 days 3% left'))
})

await check('the resume prompt names the provider, window and reset time', async () => {
  const h = makeHarness({ quotas: blocking(3600_000) })
  h.run({ inlineMaxSeconds: 0, resetMarginSeconds: 0 })
  await raiseRequestError(h, makeAgent())
  assert.equal(h.created.length, 1)
  const { prompt, title } = h.created[0].request
  assert.ok(prompt.includes('OpenCode Go'), prompt)
  assert.ok(prompt.includes('5 hours 0%'), prompt)
  assert.ok(/\d{2}-\d{2} \d{2}:\d{2}/.test(prompt), `expected a local reset stamp in: ${prompt}`)
  assert.ok(!prompt.includes('{providerName}'), 'no placeholder left behind')
  assert.ok(title.includes('OpenCode Go'))
})

await check('the probe prompt names the provider and keeps its placeholders filled', async () => {
  const h = makeHarness({
    quotas: [{
      provider: 'opencode-go',
      name: 'OpenCode Go',
      windows: [{ name: '5 hours', used: 40, remaining: 60 }],
    }],
  })
  h.run({ inlineMaxSeconds: 0 })
  await raiseRequestError(h, makeAgent(), {
    failure: { code: 'RATE_LIMIT', message: 'rate limit exceeded' },
  })
  assert.equal(h.created.length, 1)
  const { prompt, title } = h.created[0].request
  assert.ok(prompt.includes('OpenCode Go'), prompt)
  assert.ok(!prompt.includes('{'), `no placeholder left behind: ${prompt}`)
  assert.ok(title.includes('第 1 次探测'), title)
})

await check('probe numbering continues from the task a previous process left behind', async () => {
  const staleTask = {
    id: 'stale-1',
    title: `${RESUME_TITLE_PREFIX} · OpenCode Go（第 1 次探测）`,
    status: 'active',
    executionActive: false,
    target: { kind: 'session', sessionId: 's1' },
  }
  const h = makeHarness({
    tasks: [staleTask],
    quotas: [{
      provider: 'opencode-go',
      name: 'OpenCode Go',
      windows: [{ name: '5 hours', used: 40, remaining: 60 }],
    }],
  })
  h.run({ inlineMaxSeconds: 0, probeDelaysSeconds: [600, 1800, 3600] })
  await raiseRequestError(h, makeAgent())
  assert.equal(h.deleted.length, 1, 'the stale task is removed')
  assert.equal(h.created.length, 1)
  const { title, timing } = h.created[0].request
  assert.ok(title.includes('第 2 次探测'), title)
  assert.equal(timing.after_seconds, 1800, 'the second probe delay is used')
})

await check('the probe budget counts probes across restarts', async () => {
  const staleTask = {
    id: 'stale-1',
    title: `${RESUME_TITLE_PREFIX} · OpenCode Go（第 2 次探测）`,
    status: 'active',
    executionActive: false,
    target: { kind: 'session', sessionId: 's1' },
  }
  const h = makeHarness({
    tasks: [staleTask],
    quotas: [{
      provider: 'opencode-go',
      name: 'OpenCode Go',
      windows: [{ name: '5 hours', used: 40, remaining: 60 }],
    }],
  })
  h.run({ inlineMaxSeconds: 0, maxProbes: 2 })
  await raiseRequestError(h, makeAgent())
  assert.equal(h.created.length, 0, 'no task past the probe budget')
  assert.ok(h.logs.some((entry) => entry.message.includes('giving up after 2 probes')))
})

await check('a custom prompt template receives the documented placeholders', async () => {
  const h = makeHarness({ quotas: blocking(3600_000) })
  h.run({
    inlineMaxSeconds: 0,
    resetMarginSeconds: 0,
    resumePrompt: 'continue after {providerName} ({window}) at {resetAt} for {model}',
  })
  await raiseRequestError(h, makeAgent())
  const { prompt } = h.created[0].request
  assert.ok(prompt.startsWith('continue after OpenCode Go (5 hours 0%) at '), prompt)
  assert.ok(prompt.includes('opencode-go/deepseek-v4.1-flash'), prompt)
  assert.ok(!prompt.includes('{'), prompt)
})

await check('the quota tool reports the burn rate and the remaining runway', async () => {
  const nowMs = Date.now()
  const reset = new Date(nowMs + 3 * 3600_000).toISOString()
  const point = (hoursAgo, left) => ({
    at: new Date(nowMs - hoursAgo * 3600_000).toISOString(),
    left,
    resetsAt: reset,
  })
  const h = makeHarness({
    quotas: [{
      provider: 'opencode-go',
      name: 'OpenCode Go',
      last: true,
      windows: [{ name: '5 hours', used: 60, remaining: 40, resetsAt: reset }],
    }],
    history: [{
      provider: 'opencode-go',
      lines: [{ name: '5 hours', points: [point(2, 100), point(1, 70), point(0, 40)] }],
    }],
  })
  h.run()
  const definition = h.tools.find((tool) => tool.name === 'magpie_quota')
  assert.ok(definition, 'quota tool registered')
  const value = await definition.execute({}, { agent: { session: { id: 's1' } } })
  const window = value.providers[0].windows[0]
  assert.equal(window.burnPerHour, 30)
  assert.equal(window.exhaustInSeconds, 80 * 60)
  assert.equal(window.exhaustsBeforeReset, true)
  assert.deepEqual(value.resume, { scheduled: false, probes: 0 })
  const text = definition.output.render({}, value)[0].text
  assert.ok(text.includes('≈80 分钟 of runway'), text)
  assert.ok(text.includes('will run out before the reset'), text)
  assert.ok(text.includes('Auto-resume: nothing pending'), text)
})

await check('the quota tool exposes the pending auto-resume task', async () => {
  const h = makeHarness({ quotas: healthy })
  h.run({ inlineMaxSeconds: 0 })
  const agent = makeAgent('s1')
  await raiseRequestError(h, agent, {
    failure: { code: 'RATE_LIMIT', message: 'rate limit exceeded', providerRetryAfterMs: 3600_000 },
  })
  const definition = h.tools.find((tool) => tool.name === 'magpie_quota')
  const value = await definition.execute({ provider: 'opencode-go' }, { agent })
  assert.deepEqual(value.route, {
    provider: 'magpie',
    model: 'opencode-go/deepseek-v4.1-flash',
    magpieProvider: 'opencode-go',
    routedThroughMagpie: true,
  })
  assert.equal(value.resume.scheduled, true)
  assert.equal(value.resume.resumeAt, 'scheduled')
  assert.equal(value.resume.provider, 'OpenCode Go')
  const text = definition.output.render({}, value)[0].text
  assert.ok(/Auto-resume: scheduled at \S+/.test(text), text)
  assert.ok(text.includes("This session's route: magpie/opencode-go/deepseek-v4.1-flash"), text)
})

await check('a Magpie outage is backed off instead of paid on every step', async () => {
  const h = makeHarness({ quotas: [] })
  h.setFetch(async () => { throw new Error('econnrefused') })
  h.run({ magpie: { failureBackoffSeconds: 30 } })
  const agent = makeAgent()
  const first = await raiseRequest(h, agent)
  assert.equal(first.result, 'config')
  const readsAfterFirst = h.fetchCalls()
  assert.ok(readsAfterFirst >= 1, 'the first step tried to read the quota')
  const second = await raiseRequest(h, agent)
  await raiseRequest(h, agent)
  assert.equal(second.result, 'config')
  assert.equal(h.fetchCalls(), readsAfterFirst, 'no extra reads during the backoff window')
})

await check('an opaque failure is treated as a limit when Magpie reports exhaustion', async () => {
  const h = makeHarness({ quotas: blocking(3600_000) })
  h.run({ inlineMaxSeconds: 0 })
  await raiseRequestError(h, makeAgent(), {
    failure: { code: 'EMPTY_RESPONSE', message: 'the provider returned an empty response' },
  })
  assert.equal(h.created.length, 1, 'a resume task was scheduled')
  assert.ok(h.logs.some((entry) => entry.message.includes('treating "EMPTY_RESPONSE" as a usage limit')))
  assert.ok(h.created[0].request.title.includes('OpenCode Go'))
})

await check('an opaque failure with a healthy quota stays a normal error', async () => {
  const h = makeHarness({ quotas: healthy })
  h.run({ inlineMaxSeconds: 0 })
  await raiseRequestError(h, makeAgent(), {
    failure: { code: 'EMPTY_RESPONSE', message: 'the provider returned an empty response' },
  })
  assert.equal(h.created.length, 0)
})

await check('a billing failure is never reinterpreted as a quota reset', async () => {
  const h = makeHarness({ quotas: blocking(3600_000) })
  h.run({ inlineMaxSeconds: 0 })
  await raiseRequestError(h, makeAgent(), {
    failure: { code: 'ACCOUNT_QUOTA', message: 'insufficient balance, please top up' },
  })
  assert.equal(h.created.length, 0)
})

/** Fake ServerResponse that records what the route wrote. */
function fakeResponse() {
  const state = { status: undefined, headers: undefined, body: '' }
  return {
    state,
    writeHead(status, headers) { state.status = status; state.headers = headers },
    end(body) { state.body = body ?? '' },
  }
}

await check('the page status route serves the Magpie snapshot', async () => {
  const h = makeHarness({ quotas: blocking(3600_000) })
  h.run()
  const route = h.routes.find((candidate) => candidate.path === '/magpie-quota/status.json')
  assert.ok(route, 'status route registered')
  assert.equal(route.kind, 'exact')
  const res = fakeResponse()
  await route.handler({ headers: { host: '127.0.0.1:3180' } }, res)
  assert.equal(res.state.status, 200)
  assert.equal(res.state.headers['cache-control'], 'no-store')
  const value = JSON.parse(res.state.body)
  assert.ok(Array.isArray(value.providers))
  const provider = value.providers.find((candidate) => candidate.provider === 'opencode-go')
  assert.ok(provider, 'provider present')
  assert.equal(provider.windows[0].remaining, 0)
  assert.equal(typeof provider.windows[0].resetInSeconds, 'number')
  assert.ok(provider.windows[0].resetAt.includes('T'))
})

await check('the page status route honours connection admission', async () => {
  const h = makeHarness({ quotas: healthy, connection: { admit: () => ({ rejection: 401 }) } })
  h.run()
  const route = h.routes.find((candidate) => candidate.path === '/magpie-quota/status.json')
  const res = fakeResponse()
  await route.handler({ headers: {} }, res)
  assert.equal(res.state.status, 401)
  assert.equal(res.state.body, 'unauthorized')
})

await check('the page status route reports a Magpie outage as 503', async () => {
  const h = makeHarness({ quotas: [] })
  h.setFetch(async () => { throw new Error('econnrefused') })
  h.run()
  const route = h.routes.find((candidate) => candidate.path === '/magpie-quota/status.json')
  const res = fakeResponse()
  await route.handler({ headers: {} }, res)
  assert.equal(res.state.status, 503)
  assert.ok(JSON.parse(res.state.body).error.includes('econnrefused'))
})

console.log(`\n${passed} checks passed`)
