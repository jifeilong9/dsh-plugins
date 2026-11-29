// Live verification against the running Magpie gateway.
// Run: node verify-live.mjs
import http from 'node:http'
import { apply } from './index.js'

function httpFetch(url, options) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { headers: options?.headers, signal: options?.signal }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        resolve({
          ok: response.statusCode >= 200 && response.statusCode < 300,
          status: response.statusCode,
          async json() { return JSON.parse(body) },
        })
      })
    })
    request.on('error', reject)
    request.end()
  })
}

const listeners = new Map()
const created = []
const tools = []
const logs = []
let quotaOverride = null

const ctx = {
  logger: {
    info(message) { logs.push(message); console.log('  [info]', message) },
    warn(message) { logs.push(message); console.log('  [warn]', message) },
  },
  on(name, listener) { listeners.set(name, listener); return () => {} },
  effect(fn) { fn() },
  get() { return undefined },
  inject(names, register) {
    if (names.includes('tools')) register({ tools: { register: (definition) => { tools.push(definition) } } })
  },
  agents: { get: () => undefined },
  schedule: {
    async catalog() { return [] },
    async create(request) { created.push(request); return { id: 'live-task', scheduledAt: new Date(Date.now() + request.timing.after_seconds * 1000).toISOString() } },
    async edit(request) { return request },
  },
}

// Real gateway reads, with an optional forced-exhaustion overlay for one provider.
const fetch = async (url, options) => {
  const response = await httpFetch(url, options)
  if (quotaOverride === null || !String(url).includes('/quotas') || String(url).includes('/history')) return response
  const payload = await response.json()
  const provider = quotaOverride.provider
  const data = (payload.data ?? []).map((entry) => entry.provider !== provider ? entry : {
    ...entry,
    windows: entry.windows.map((window, index) => index === 0
      ? { ...window, remaining: 0, used: 100, resetsAt: new Date(Date.now() + quotaOverride.inMs).toISOString() }
      : window),
  })
  return { ok: true, status: 200, async json() { return { ...payload, data } } }
}

apply(ctx, { magpie: { fetch }, preflight: { maxWaitSeconds: 120 }, resetMarginSeconds: 0 })

const agent = {
  id: 'live-session',
  session: { id: 'live-session', header: { delegationDepth: 0 } },
  model: { current: () => ({ provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash' }) },
}

console.log('--- magpie_quota tool (live) ---')
const tool = tools.find((entry) => entry.name === 'magpie_quota')
console.log(tool.output.render({}, await tool.execute({}, { agent }))[0].text)

console.log('\n--- pre-flight absorbs a 3s reset ---')
quotaOverride = { provider: 'opencode-go', inMs: 3000 }
let startedAt = Date.now()
const requestHandler = listeners.get('agent/request')
await requestHandler({ agent, turn: 1, step: 1, signal: new AbortController().signal }, async () => 'config')
console.log(`  request continued after ${Date.now() - startedAt}ms, scheduled tasks: ${created.length}`)

console.log('\n--- failure path schedules from live quota (+20 min) ---')
quotaOverride = { provider: 'opencode-go', inMs: 20 * 60_000 }
const decision = await listeners.get('agent/request-error')({
  agent,
  turn: 1,
  step: 1,
  provider: 'magpie',
  failure: { code: 'QUOTA', message: 'The usage limit has been reached' },
  retryPolicy: { mode: 'normal' },
  signal: new AbortController().signal,
}, async () => undefined)
console.log('  decision:', decision)
for (const request of created) {
  console.log(`  title: ${request.title}`)
  console.log(`  after: ${request.timing.after_seconds}s`)
  console.log(`  prompt: ${request.prompt}`)
}
const seconds = created[0]?.timing?.after_seconds
if (seconds === undefined || seconds < 1150 || seconds > 1260) {
  console.log('UNEXPECTED: schedule delay out of range')
  process.exitCode = 1
} else {
  console.log('\nOK: live quota drove the pre-flight wait and the durable resume time')
}
