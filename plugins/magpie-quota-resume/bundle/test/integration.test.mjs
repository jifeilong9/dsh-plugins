// Wiring tests for dsh-magpie-quota-resume against a mocked Cordis context.
// Run: node test/integration.test.mjs
import assert from 'node:assert/strict'
import { apply, BLOCKED_GOAL_CODE, RESUME_TITLE_PREFIX } from '../index.js'

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  console.log('ok -', name)
}

/** Build a fake plugin context that records what the plugin does. */
function makeHarness(options = {}) {
  const listeners = new Map()
  const created = []
  const deleted = []
  const tasks = options.tasks ?? []
  const agents = new Map()
  const tools = []
  const goals = {
    calls: [],
    view: options.goalView,
    get(agent) { this.lastAgent = agent; return this.view },
    block(agent, ref, reason) { this.calls.push({ op: 'block', ref, reason }) },
    resume(agent, ref) { this.calls.push({ op: 'resume', ref }); this.view = undefined },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') dispose() },
    get(name) { return name === 'goals' ? goals : undefined },
    inject(names, register) {
      if (options.withTools !== false && names.includes('tools')) {
        register({ tools: { register: (definition) => { tools.push(definition); return () => {} } } })
      }
    },
    agents: { get: (id) => agents.get(id) },
    schedule: {
      async catalog() { return tasks },
      async create(request, actorSessionId) { created.push({ request, actorSessionId }); return { id: `task-${created.length}`, scheduledAt: 'scheduled' } },
      async edit(request) { deleted.push(request); return request },
    },
  }
  return { ctx, listeners, created, deleted, agents, goals, tasks, tools }
}

function makeAgent(id = 's1', header = { delegationDepth: 0 }, model = 'opencode-go/deepseek-v4.1-flash') {
  return {
    id,
    session: { id, header },
    model: { current: () => ({ provider: 'magpie', model }) },
  }
}

/** Build a fetch stand-in that answers Magpie's quota endpoint. */
function magpieFetch(quotas, options = {}) {
  return async (url) => {
    if (options.fail) throw new Error('magpie unreachable')
    const body = JSON.stringify({ data: quotas })
    return { ok: true, status: 200, async json() { return JSON.parse(body) } }
  }
}

const MAGPIE_QUOTAS = [
  {
    provider: 'opencode-go',
    name: 'OpenCode Go',
    windows: [
      { name: '5 hours', used: 100, remaining: 0, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
      { name: '7 days', used: 100, remaining: 0, resetsAt: new Date(Date.now() + 2 * 3600_000).toISOString() },
      { name: 'Month', used: 10, remaining: 90 },
    ],
  },
  {
    provider: 'zhipu',
    name: 'Zhipu GLM',
    windows: [{ name: '7 days', used: 40, remaining: 60 }],
  },
]

function failure(code, message, extra = {}) {
  return { code, message, ...extra }
}

async function raiseRequestError(harness, agent, payloadExtra = {}) {
  const handler = harness.listeners.get('agent/request-error')
  assert.ok(handler, 'request-error listener registered')
  let nextCalled = false
  const decision = await handler({
    agent,
    turn: 1,
    step: 1,
    provider: 'magpie',
    failure: failure('QUOTA', '429 {"type":"error","error":{"type":"usage_limit_reached","message":"The usage limit has been reached"}}'),
    retryPolicy: { mode: 'normal' },
    signal: new AbortController().signal,
    ...payloadExtra,
  }, async () => { nextCalled = true; return undefined })
  return { decision, nextCalled }
}

await check('known long reset creates one durable resume task and blocks the goal', async () => {
  const goalView = { id: 'g1', revision: 4, phase: 'active', activation: 'armed' }
  const h = makeHarness({ goalView })
  apply(h.ctx, { inlineMaxSeconds: 0 })
  const agent = makeAgent('s1')
  const { decision, nextCalled } = await raiseRequestError(h, agent, {
    failure: failure('RATE_LIMIT', 'rate limit exceeded', { providerRetryAfterMs: 3600_000 }),
  })
  assert.equal(nextCalled, true, 'turn is allowed to fail')
  assert.equal(decision, undefined)
  assert.equal(h.created.length, 1)
  const { request, actorSessionId } = h.created[0]
  assert.equal(actorSessionId, 's1')
  assert.equal(request.target.kind, 'session')
  assert.equal(request.target.sessionId, 's1')
  assert.equal(request.timing.kind, 'after')
  assert.ok(request.timing.after_seconds >= 3600, `expected >=3600s got ${request.timing.after_seconds}`)
  assert.ok(request.timing.after_seconds <= 3600 + 120)
  assert.ok(request.title.startsWith(RESUME_TITLE_PREFIX))
  assert.equal(h.goals.calls[0]?.op, 'block')
  assert.equal(h.goals.calls[0]?.reason.code, BLOCKED_GOAL_CODE)
})

await check('unknown reset probes with configured backoff and increments probe count', async () => {
  const h = makeHarness()
  apply(h.ctx, { inlineMaxSeconds: 0, probeDelaysSeconds: [300, 900] })
  const agent = makeAgent('s2')
  await raiseRequestError(h, agent, { failure: failure('QUOTA', 'The usage limit has been reached') })
  await raiseRequestError(h, agent, { failure: failure('QUOTA', 'The usage limit has been reached') })
  await raiseRequestError(h, agent, { failure: failure('QUOTA', 'The usage limit has been reached') })
  assert.deepEqual(h.created.map((entry) => entry.request.timing.after_seconds), [300, 900, 900])
  assert.match(h.created[0].request.title, /第 1 次探测/)
  assert.match(h.created[1].request.title, /第 2 次探测/)
})

await check('maxProbes stops scheduling', async () => {
  const h = makeHarness()
  apply(h.ctx, { inlineMaxSeconds: 0, probeDelaysSeconds: [300], maxProbes: 1 })
  const agent = makeAgent('s3')
  await raiseRequestError(h, agent, { failure: failure('QUOTA', 'usage limit reached') })
  await raiseRequestError(h, agent, { failure: failure('QUOTA', 'usage limit reached') })
  assert.equal(h.created.length, 1)
})

await check('permanent balance exhaustion is never auto-resumed', async () => {
  const h = makeHarness()
  apply(h.ctx, { inlineMaxSeconds: 0 })
  const agent = makeAgent('s4')
  const { nextCalled } = await raiseRequestError(h, agent, { failure: failure('QUOTA', '402 Insufficient Balance') })
  assert.equal(nextCalled, true)
  assert.equal(h.created.length, 0)
})

await check('always retry policy is left to the retry executor', async () => {
  const h = makeHarness()
  apply(h.ctx, { inlineMaxSeconds: 0 })
  const agent = makeAgent('s5')
  const { nextCalled } = await raiseRequestError(h, agent, {
    failure: failure('QUOTA', 'usage limit reached'),
    retryPolicy: { mode: 'always' },
  })
  assert.equal(nextCalled, true)
  assert.equal(h.created.length, 0)
})

await check('provider filter leaves other routes alone', async () => {
  const h = makeHarness()
  apply(h.ctx, { inlineMaxSeconds: 0, providers: ['deepseek-account'] })
  const agent = makeAgent('s6')
  const { nextCalled } = await raiseRequestError(h, agent, { failure: failure('QUOTA', 'usage limit reached'), provider: 'magpie' })
  assert.equal(nextCalled, true)
  assert.equal(h.created.length, 0)
})

await check('delegated child sessions are not scheduled (schedule rejects them)', async () => {
  const h = makeHarness()
  apply(h.ctx, { inlineMaxSeconds: 0 })
  const agent = makeAgent('s7', { delegationDepth: 1, origin: 'subagent' })
  const { nextCalled } = await raiseRequestError(h, agent, { failure: failure('QUOTA', 'usage limit reached') })
  assert.equal(nextCalled, true)
  assert.equal(h.created.length, 0)
})

await check('stale resume tasks for the session are replaced, not stacked', async () => {
  const stale = { id: 'old', title: `${RESUME_TITLE_PREFIX} · x`, status: 'active', target: { kind: 'session', sessionId: 's8' } }
  const other = { id: 'keep', title: `${RESUME_TITLE_PREFIX} · y`, status: 'active', target: { kind: 'session', sessionId: 'elsewhere' } }
  const h = makeHarness({ tasks: [stale, other] })
  apply(h.ctx, { inlineMaxSeconds: 0 })
  await raiseRequestError(h, makeAgent('s8'), { failure: failure('QUOTA', 'usage limit reached') })
  assert.deepEqual(h.deleted.map((entry) => entry.id), ['old'])
  assert.equal(h.created.length, 1)
})

await check('completed turn after a quota block resumes the goal and cleans up', async () => {
  const goalView = { id: 'g2', revision: 9, phase: 'blocked', activation: 'disarmed', blockedReason: { code: BLOCKED_GOAL_CODE, message: 'x' } }
  const h = makeHarness({ goalView })
  apply(h.ctx, { inlineMaxSeconds: 0 })
  const agent = makeAgent('s9')
  h.agents.set('s9', agent)
  const eventHandler = h.listeners.get('session/event')
  assert.ok(eventHandler, 'session/event listener registered')
  eventHandler({ id: 's9' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(h.goals.calls.at(-1)?.op, 'resume')
  assert.equal(h.goals.calls.at(-1)?.ref.id, 'g2')
})

await check('blocked goal with another reason is left alone', async () => {
  const goalView = { id: 'g3', revision: 2, phase: 'blocked', activation: 'disarmed', blockedReason: { code: 'round-limit', message: 'x' } }
  const h = makeHarness({ goalView })
  apply(h.ctx, { inlineMaxSeconds: 0 })
  h.agents.set('s10', makeAgent('s10'))
  h.listeners.get('session/event')({ id: 's10' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(h.goals.calls.length, 0)
})

await check('short known reset waits inside the turn and retries', async () => {
  const h = makeHarness()
  apply(h.ctx, { inlineMaxSeconds: 5, inlineBudgetSeconds: 30 })
  const start = Date.now()
  const { decision, nextCalled } = await raiseRequestError(h, makeAgent('s11'), {
    failure: failure('RATE_LIMIT', 'rate limit exceeded', { providerRetryAfterMs: 1200 }),
  })
  assert.equal(nextCalled, false, 'the turn must not fail while retrying in place')
  assert.deepEqual(decision, { kind: 'retry' })
  assert.ok(Date.now() - start >= 1000)
  assert.equal(h.created.length, 0)
})

await check('inline budget exhaustion falls back to the schedule', async () => {
  const h = makeHarness()
  apply(h.ctx, { inlineMaxSeconds: 60, inlineBudgetSeconds: 1, probeDelaysSeconds: [300] })
  const { decision } = await raiseRequestError(h, makeAgent('s12'), {
    failure: failure('RATE_LIMIT', 'rate limit exceeded', { providerRetryAfterMs: 5_000 }),
  })
  assert.equal(decision, undefined, 'falls through to failing the turn')
  assert.equal(h.created.length, 1)
})

await check('magpie quota gives the authoritative reset time', async () => {
  const h = makeHarness()
  apply(h.ctx, { inlineMaxSeconds: 0, magpie: { fetch: magpieFetch(MAGPIE_QUOTAS) } })
  const { nextCalled } = await raiseRequestError(h, makeAgent('s20'), {
    failure: failure('QUOTA', 'The usage limit has been reached'),
  })
  assert.equal(nextCalled, true)
  assert.equal(h.created.length, 1)
  const seconds = h.created[0].request.timing.after_seconds
  // The newest blocking window (7 days) resets in ~2h; a blind probe would be 600s.
  assert.ok(seconds > 7200 && seconds < 7400, `expected ~7200s, got ${seconds}`)
  assert.match(h.created[0].request.title, /OpenCode Go/)
})

await check('magpie down falls back to error-text parsing', async () => {
  const h = makeHarness()
  apply(h.ctx, { inlineMaxSeconds: 0, magpie: { fetch: magpieFetch([], { fail: true }) } })
  await raiseRequestError(h, makeAgent('s21'), {
    failure: failure('RATE_LIMIT', 'rate limit exceeded, resets in 900s'),
  })
  assert.equal(h.created.length, 1)
  assert.equal(h.created[0].request.timing.after_seconds, 900 + 45)
})

await check('magpie with no blocking window does not schedule a fake reset', async () => {
  const h = makeHarness()
  apply(h.ctx, {
    inlineMaxSeconds: 0,
    probeDelaysSeconds: [300],
    magpie: { fetch: magpieFetch(MAGPIE_QUOTAS.map((entry) => ({ ...entry, windows: [{ name: '7 days', used: 40, remaining: 60 }] }))) },
  })
  await raiseRequestError(h, makeAgent('s22'), {
    failure: failure('QUOTA', 'The usage limit has been reached'),
  })
  assert.equal(h.created.length, 1)
  assert.equal(h.created[0].request.timing.after_seconds, 300, 'falls back to the probe delay')
})

await check('magpie_quota tool is registered and renders a snapshot', async () => {
  const h = makeHarness()
  apply(h.ctx, { magpie: { fetch: magpieFetch(MAGPIE_QUOTAS) } })
  assert.equal(h.tools.length, 1)
  const tool = h.tools[0]
  assert.equal(tool.name, 'magpie_quota')
  const value = await tool.execute({}, { signal: new AbortController().signal })
  assert.equal(value.providers.length, 2)
  const opencode = value.providers.find((entry) => entry.provider === 'opencode-go')
  assert.equal(opencode.windows[0].remaining, 0)
  assert.ok(opencode.windows[0].resetInSeconds > 3500)
  const text = tool.output.render({}, value)
  assert.match(text[0].text, /OpenCode Go/)
  assert.match(text[0].text, /0% left/)
})

await check('tools absence never breaks resume scheduling', async () => {
  const h = makeHarness({ withTools: false })
  apply(h.ctx, { inlineMaxSeconds: 0 })
  await raiseRequestError(h, makeAgent('s23'), { failure: failure('QUOTA', 'usage limit reached') })
  assert.equal(h.created.length, 1)
})

console.log(`\n${passed} checks passed`)
