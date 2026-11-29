// Plain-assertion tests for dsh-magpie-quota-resume's pure helpers.
// Run: node test/parser.test.mjs
import assert from 'node:assert/strict'
import { classifyFailure, parseResetDelayMs, parseResetTextMs, BLOCKED_GOAL_CODE, RESUME_TITLE_PREFIX } from '../index.js'

const cfg = {
  limitCodes: ['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'HTTP_402', 'HTTP_429'],
  permanentCodes: ['ACCOUNT_QUOTA'],
  limitPatterns: [
    /usage[_\s-]?limit/i, /\bquota\b/i, /rate[_\s-]?limit/i, /too many requests/i,
    /limit (?:has been|was) reached/i, /insufficient (?:balance|funds|credit)/i,
  ],
  permanentPatterns: [/insufficient (?:balance|funds|credit)/i, /余额不足/],
}

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log('ok -', name)
}

check('blocked code and title prefix are stable', () => {
  assert.equal(BLOCKED_GOAL_CODE, 'quota-exhausted')
  assert.ok(RESUME_TITLE_PREFIX.length > 0)
})

check('providerRetryAfterMs wins', () => {
  assert.equal(parseResetDelayMs({ providerRetryAfterMs: 45000 }), 45000)
  assert.equal(parseResetDelayMs({ providerRetryAfterMs: 0 }), undefined)
})

check('classify: real cliproxyapi usage_limit_reached shape', () => {
  const failure = {
    code: 'QUOTA',
    message: '429 {"type":"error","error":{"type":"usage_limit_reached","message":"The usage limit has been reached"}}',
  }
  assert.equal(classifyFailure(failure, cfg), 'limit')
})

check('classify: permanent balance failures are not auto-resumed', () => {
  assert.equal(classifyFailure({ code: 'QUOTA', message: '402 Insufficient Balance' }, cfg), 'permanent')
  assert.equal(classifyFailure({ code: 'ACCOUNT_QUOTA', message: 'quota reached' }, cfg), 'permanent')
  assert.equal(classifyFailure({ code: 'UNKNOWN', message: '余额不足，请充值' }, cfg), 'permanent')
})

check('classify: rate limit by message alone', () => {
  assert.equal(classifyFailure({ code: 'PI_AI_ERROR', message: '429 rate limit exceeded' }, cfg), 'limit')
  assert.equal(classifyFailure({ code: 'SERVER', message: 'internal error' }, cfg), 'none')
})

const now = new Date(2026, 10, 29, 9, 0, 0, 0).getTime() // 2026-11-29 09:00 local

check('JSON resets_in_seconds', () => {
  assert.equal(parseResetTextMs('{"error":{"resets_in_seconds":1800}}', now), 1_800_000)
})

check('JSON resets_at epoch seconds', () => {
  const at = Math.floor((now + 3600_000) / 1000)
  assert.equal(parseResetTextMs(`{"resets_at":${at}}`, now), at * 1000 - now)
})

check('ISO reset timestamp', () => {
  const iso = new Date(now + 2 * 3600_000).toISOString()
  assert.equal(parseResetTextMs(`usage limit reached, resets at ${iso}`, now), 2 * 3600_000)
})

check('Codex "Try again at 3:37 PM."', () => {
  const delay = parseResetTextMs('Something went wrong. Try again at 3:37 PM.', now)
  assert.equal(delay, 6 * 3600_000 + 37 * 60_000 + 60_000)
})

check('Codex "try again at Dec 11th, 2026 3:37 PM."', () => {
  const day = new Date(2026, 10, 29, 9, 0, 0).getTime()
  const delay = parseResetTextMs('Try again at Dec 11th, 2026 3:37 PM.', day)
  const expected = new Date(2026, 11, 11, 15, 38, 0, 0).getTime() - day
  assert.equal(delay, expected)
})

check('past absolute Codex date is ignored', () => {
  const day = new Date(2026, 10, 29, 9, 0, 0).getTime()
  assert.equal(parseResetTextMs('Try again at Nov 11th, 2026 3:37 PM.', day), undefined)
})

check('relative durations with two units', () => {
  assert.equal(parseResetTextMs('You have hit the limit, try again in 2 hours 30 minutes.', now), 9000_000)
  assert.equal(parseResetTextMs('Please retry in 12.3s', now), 12_300)
})

check('relative Chinese duration', () => {
  assert.equal(parseResetTextMs('请求过于频繁，请在 90 秒后重试', now), 90_000)
  assert.equal(parseResetTextMs('额度将在 2 小时 后重置', now), 7_200_000)
})

check('clock reset time', () => {
  assert.equal(parseResetTextMs('resets at 15:30', now), 6 * 3600_000 + 30 * 60_000)
  assert.equal(parseResetTextMs('available again at 9:15 AM', now), 15 * 60_000)
})

check('next local midnight wording', () => {
  assert.equal(parseResetTextMs('额度已用尽，次日 0 点重置', now), 15 * 3600_000)
})

check('unparseable text yields undefined', () => {
  assert.equal(parseResetTextMs('The usage limit has been reached', now), undefined)
  assert.equal(parseResetTextMs('', now), undefined)
})

check('absurd far-future stamp is ignored', () => {
  const far = new Date(now + 60 * 24 * 3600_000).toISOString()
  assert.equal(parseResetTextMs(`resets at ${far}`, now), undefined)
})

console.log(`\n${passed} checks passed`)
