// Pure-helper tests for the Magpie quota client.
// Run: node test/magpie.test.mjs
import assert from 'node:assert/strict'
import { blockingReset, chooseBlockedEntry, estimateBurn, normalizeHistory, normalizeQuotas, pickReset, providerFromModel, resetForProvider } from '../magpie.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log('ok -', name)
}

const now = Date.parse('2026-11-29T08:00:00+08:00')

check('normalizeQuotas keeps known windows and drops junk', () => {
  const entries = normalizeQuotas({
    data: [
      {
        provider: 'opencode-go',
        name: 'OpenCode Go',
        last: true,
        windows: [
          { name: '5 hours', used: 1, remaining: 99, resetsAt: '2026-11-29T04:53:51Z' },
          { name: '7 days', used: 1, remaining: 99, resetsAt: '2026-11-30T00:00:00Z' },
          { nothing: true },
        ],
      },
      { name: 'no provider' },
      null,
    ],
  })
  assert.equal(entries.length, 1)
  assert.equal(entries[0].provider, 'opencode-go')
  assert.equal(entries[0].last, true)
  assert.equal(entries[0].windows.length, 2)
})

check('providerFromModel reads the route prefix', () => {
  assert.equal(providerFromModel('opencode-go/deepseek-v4.1-flash'), 'opencode-go')
  assert.equal(providerFromModel('zhipu/glm-5.4'), 'zhipu')
  assert.equal(providerFromModel('deepseek-v4.1-flash'), undefined)
  assert.equal(providerFromModel(''), undefined)
})

check('blockingReset: newest exhausted window wins', () => {
  const entry = {
    provider: 'p',
    windows: [
      { name: '5 hours', remaining: 0, resetsAt: '2026-11-29T09:00:00+08:00' },
      { name: '7 days', remaining: 0, resetsAt: '2026-11-30T08:00:00+08:00' },
      { name: 'Month', remaining: 90 },
    ],
  }
  const result = blockingReset(entry, { now })
  assert.equal(result.blocking.length, 2)
  assert.equal(result.resetAtMs, Date.parse('2026-11-30T08:00:00+08:00'))
  assert.equal(result.waitMs, 24 * 3600_000)
})

check('blockingReset: healthy windows never schedule a wait', () => {
  const entry = { provider: 'p', windows: [{ name: '7 days', remaining: 3, resetsAt: '2026-12-01T15:22:42.984+08:00' }] }
  const result = blockingReset(entry, { now })
  assert.equal(result.blocking.length, 0)
  assert.equal(result.waitMs, undefined)
})

check('blockingReset: unproven window keeps the wait unknown', () => {
  const entry = { provider: 'p', windows: [{ name: 'Month', remaining: 0 }] }
  assert.equal(blockingReset(entry, { now }).waitMs, undefined)
})

check('blockingReset: stale exhausted snapshot is not trusted', () => {
  const entry = { provider: 'p', windows: [{ name: '5 hours', remaining: 0, resetsAt: '2026-11-29T07:00:00+08:00' }] }
  const result = blockingReset(entry, { now })
  assert.equal(result.waitMs, undefined)
  assert.equal(result.stale, true)
})

check('blockingReset honors resetSecs', () => {
  const entry = { provider: 'p', windows: [{ name: '5 hours', remaining: 0, resetSecs: 600 }] }
  assert.equal(blockingReset(entry, { now }).waitMs, 600_000)
})

check('chooseBlockedEntry prefers the model provider, then the last route', () => {
  const entries = [
    { provider: 'zhipu', name: 'Zhipu' },
    { provider: 'opencode-go', name: 'OpenCode Go', last: true },
  ]
  assert.equal(chooseBlockedEntry(entries, { provider: 'zhipu' })?.provider, 'zhipu')
  assert.equal(chooseBlockedEntry(entries, { provider: 'missing' })?.provider, 'opencode-go')
  assert.equal(chooseBlockedEntry(entries, {})?.provider, 'opencode-go')
  assert.equal(chooseBlockedEntry([{ provider: 'zhipu', name: 'Z' }], { provider: 'x' }), undefined)
})

check('normalizeHistory parses points and drops unusable rows', () => {
  const entries = normalizeHistory({
    data: [
      {
        provider: 'opencode-go',
        lines: [
          { name: '5 hours', points: [
            { at: '2026-11-29T00:00:00Z', left: 100 },
            { at: 'bad', left: 90 },
            { at: '2026-11-29T01:00:00Z', left: 90, resetsAt: '2026-11-29T05:00:00Z' },
          ] },
          { name: 'empty', points: [] },
        ],
      },
      { lines: [] },
      null,
    ],
  })
  assert.equal(entries.length, 1)
  assert.equal(entries[0].provider, 'opencode-go')
  assert.equal(entries[0].lines[0].points.length, 2)
  assert.equal(entries[0].lines[0].points[1].left, 90)
  assert.equal(entries[0].lines[0].points[1].resetsAt, Date.parse('2026-11-29T05:00:00Z'))
})

check('estimateBurn converts a recent drop into a runway', () => {
  const at = (hours) => new Date(now - hours * 3600_000).toISOString()
  const line = {
    name: '5 hours',
    points: [
      { at: Date.parse(at(2)), left: 100, resetsAt: now + 3 * 3600_000 },
      { at: Date.parse(at(1)), left: 90, resetsAt: now + 3 * 3600_000 },
      { at: Date.parse(at(0)), left: 80, resetsAt: now + 3 * 3600_000 },
    ],
  }
  const burn = estimateBurn(line, { now })
  assert.ok(burn, 'burn estimated')
  assert.equal(Math.round(burn.perHour), 10)
  assert.equal(burn.exhaustInMs, 8 * 3600_000)
  assert.equal(burn.samples, 3)
})

check('estimateBurn ignores a reset inside the samples', () => {
  const line = {
    name: '5 hours',
    points: [
      { at: now - 3 * 3600_000, left: 0, resetsAt: now - 2 * 3600_000 },
      { at: now - 3600_000, left: 100, resetsAt: now + 4 * 3600_000 },
      { at: now - 1800_000, left: 95, resetsAt: now + 4 * 3600_000 },
    ],
  }
  const burn = estimateBurn(line, { now })
  assert.ok(burn, 'burn estimated from the current window only')
  assert.ok(burn.perHour > 0 && burn.perHour < 20, `perHour ${burn.perHour}`)
})

check('estimateBurn declines when nothing was consumed', () => {
  const line = {
    name: '7 days',
    points: [
      { at: now - 3600_000, left: 50 },
      { at: now, left: 50 },
    ],
  }
  assert.equal(estimateBurn(line, { now }), undefined)
  assert.equal(estimateBurn({ points: [{ at: now, left: 50 }] }, { now }), undefined)
})

check('resetForProvider only answers for the exact provider', () => {
  const entries = normalizeQuotas({ data: [
    { provider: 'zhipu', name: 'Zhipu', last: true, windows: [{ name: '7 days', remaining: 0, resetsAt: new Date(now + 60_000).toISOString() }] },
  ] })
  assert.equal(resetForProvider(entries, { provider: 'opencode-go', now })?.blocking.length, undefined)
  assert.equal(resetForProvider(entries, { provider: 'opencode-go', now }), undefined)
  assert.equal(resetForProvider(entries, { provider: 'zhipu', now })?.waitMs, 60_000)
})

check('pickReset falls back to the last route but never invents a wait', () => {
  const entries = normalizeQuotas({ data: [
    { provider: 'zhipu', name: 'Zhipu', last: true, windows: [{ name: '7 days', remaining: 0, resetsAt: new Date(now + 60_000).toISOString() }] },
  ] })
  assert.equal(pickReset(entries, { providerHint: 'opencode-go', now })?.provider, 'zhipu')
  assert.equal(pickReset(entries, { providerHint: 'opencode-go', now })?.waitMs, 60_000)
  assert.equal(pickReset([], { providerHint: 'opencode-go', now }), undefined)
})

console.log(`\n${passed} checks passed`)
