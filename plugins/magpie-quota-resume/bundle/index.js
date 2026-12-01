/**
 * Quota resume — automatically continue DSH work after a model usage limit
 * resets, in the spirit of T3 Code's usage-limit recovery.
 *
 * When an agent step fails because the selected model route reported a usage
 * limit / quota exhaustion, this plugin:
 *   1. extracts the reset time when the provider reports one
 *      (`retry-after`, JSON `resets_in_seconds` / `resets_at`, ISO stamps,
 *      Codex-style "Try again at 3:37 PM.", "resets in 2h", Chinese wording …);
 *   2. waits inside the turn when the wait is short (default ≤ 5 min), then
 *      retries the step — the conversation resumes transparently;
 *   3. otherwise ends the failed turn honestly and, once that turn has ended,
 *      creates a durable one-shot Schedule task for the same Session at the
 *      reset time, whose delivery is a normal user message that continues the
 *      interrupted work;
 *   4. when the provider reports no reset time, probes on a backoff schedule
 *      instead of giving up, so a rolling-window limit still resumes by itself;
 *   5. while waiting, blocks an active Goal with the stable reason code
 *      `quota-exhausted` so automatic Goal rounds cannot burn their budget
 *      against the limit, then resumes the Goal once a later model request
 *      succeeds.
 *
 * @module dsh-magpie-quota-resume
 */

import {
  blockingReset, estimateBurn, fetchMagpieHistory, fetchMagpieQuotas, normalizeHistory, normalizeQuotas, pickReset,
  providerFromModel, resetForProvider, resolveMagpieReset,
} from './magpie.js'

export {
  blockingReset, estimateBurn, fetchMagpieHistory, fetchMagpieQuotas, normalizeHistory, normalizeQuotas, pickReset,
  providerFromModel, resetForProvider, resolveMagpieReset,
}

export const name = 'magpie-quota-resume'

/** `schedule` is the durable timer this plugin resumes through. */
export const inject = ['agents', 'schedule']

/** Stable Goal blocker code owned by this plugin. */
export const BLOCKED_GOAL_CODE = 'quota-exhausted'

/** Prefix of the Schedule tasks this plugin owns; used to dedupe and clean up. */
export const RESUME_TITLE_PREFIX = '用量限额重置后自动续行'

const DEFAULT_RESUME_PROMPT =
  '【自动续行】{providerName} 的用量窗口（{window}）已于 {resetAt} 重置，此前的请求因此中断。'
  + '请从中断处继续之前的工作：先回顾本会话与工作区中的既有进展，不要重复已完成的步骤；若任务已经完成，直接总结结果即可。'
  + '若本轮请求仍被限额拦截，不必重试或道歉，直接结束本轮即可；系统会按最新额度重新排程。'

const DEFAULT_PROBE_PROMPT =
  '【自动续行探测】此前的请求被 {providerName} 的用量限额中断，现在到了再次尝试的时间。'
  + '请在中断处继续之前的工作：先回顾本会话与工作区中的既有进展，不要重复已完成的步骤。'
  + '若本轮请求仍被限额拦截，不必重试或道歉，直接结束本轮即可；系统会稍后再次自动探测。'

const STATUS_PATH = '/magpie-quota/status.json'
/** Client build this plugin was released with; the page half reports
    its own so a stale page can be spotted and nudged to reload. */
const CLIENT_BUILD = '1.4.4'
const MIN_SCHEDULE_SECONDS = 60
const MAX_RESET_DELAY_MS = 31 * 24 * 60 * 60 * 1000

/**
 * Failures that do not name a usage limit but that an exhausted Magpie window
 * proves to be one: some gateways answer a throttled request with an empty or
 * opaque error instead of a readable 429.
 */
const QUOTA_INFORMED_CODES = new Set(['EMPTY_RESPONSE', 'SERVER', 'HTTP_500', 'TIMEOUT', 'TRANSPORT', 'UNKNOWN', 'PI_AI_ERROR'])

/** Failure codes treated as usage limits on their own. */
const DEFAULT_LIMIT_CODES = ['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'HTTP_402', 'HTTP_429']

/** Codes whose quota must be replenished by payment; probing cannot recover them. */
const DEFAULT_PERMANENT_CODES = ['ACCOUNT_QUOTA']

/** Text forms that name a usage limit even when the code is only `PI_AI_ERROR` / `UNKNOWN`. */
const DEFAULT_LIMIT_PATTERNS = [
  /usage[_\s-]?limit/i,
  /\bquota\b/i,
  /rate[_\s-]?limit/i,
  /too many requests/i,
  /limit (?:has been|was) reached/i,
  /(?:reached|hit) (?:the|your|its) (?:usage |request |rate )?limit/i,
  /exceeded? (?:your )?(?:current )?(?:quota|usage limit|rate limit)/i,
  /insufficient (?:balance|funds|credit)/i,
  /余额不足|额度不足|配额不足|用量限制|限额|额度已|频率限制|请求过于频繁|并发(?:数)?超过/,
]

/** Text forms that mean money must be added; auto-resume cannot help. */
const DEFAULT_PERMANENT_PATTERNS = [
  /insufficient (?:balance|funds|credit)/i,
  /balance (?:is )?(?:too )?(?:low|insufficient)/i,
  /(?:payment required|billing (?:issue|required)|top[ -]?up|recharge)/i,
  /余额不足|欠费|请充值|前往充值/,
]

/** Monthly English month names used by Codex's "Try again at Nov 11th, 2026 3:37 PM." */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const UNIT_SECONDS = {
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
}

const DEFAULTS = {
  /** Master switch. */
  enabled: true,
  /** Only act on these provider routes; empty means every provider. */
  providers: [],
  /** Failure codes treated as usage limits without looking at the message. */
  limitCodes: DEFAULT_LIMIT_CODES,
  /** Codes that need payment and are never auto-resumed. */
  permanentCodes: DEFAULT_PERMANENT_CODES,
  /** Extra limit-word patterns (strings compiled as case-insensitive regexes). */
  limitPatterns: [],
  /** Wait inside the turn when the reset is at most this far away. */
  inlineMaxSeconds: 300,
  /** Total inline waiting a single turn may spend before switching to the schedule. */
  inlineBudgetSeconds: 600,
  /** Extra delay added after a parsed reset so a resume never races the provider. */
  resetMarginSeconds: 90,
  /** Probe delays (seconds) used when the provider reports no reset time. The last entry repeats. */
  probeDelaysSeconds: [600, 1800, 3600],
  /** Stop probing after this many attempts; 0 means keep probing. */
  maxProbes: 0,
  /** Create durable Schedule tasks (otherwise only in-turn waiting applies). */
  durableResume: true,
  /** Block an active Goal while the limit is being waited out. */
  blockGoal: true,
  /** Prompt delivered by the scheduled resume when a reset time was known. */
  resumePrompt: DEFAULT_RESUME_PROMPT,
  /** Prompt delivered by a scheduled probe when no reset time was known. */
  probePrompt: DEFAULT_PROBE_PROMPT,
  /** Magpie quota source: authoritative reset times from the gateway API. */
  magpie: {
    enabled: true,
    baseURL: 'http://127.0.0.1:3425',
    routes: ['magpie'],
    apiKeyEnv: 'MAGPIE_GATEWAY_KEY',
    timeoutMs: 2500,
    exhaustedRemaining: 0,
    failureBackoffSeconds: 30,
  },
  /** Pre-flight guard: absorb a short reset before the request is even sent. */
  preflight: {
    enabled: true,
    maxWaitSeconds: 120,
    cacheMs: 5000,
    nearRemaining: 5,
  },
}

/** Coerce one plugin config object into the resolved settings this plugin uses. */
function resolveConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const number = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
  const stringArray = (value) => (Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' && item.length > 0)
    : [])
  const compile = (patterns) => stringArray(patterns)
    .map((source) => { try { return new RegExp(source, 'i') } catch { return undefined } })
    .filter((pattern) => pattern !== undefined)
  return {
    enabled: input.enabled !== false,
    providers: stringArray(input.providers),
    limitCodes: stringArray(input.limitCodes).length > 0 ? stringArray(input.limitCodes) : [...DEFAULT_LIMIT_CODES],
    permanentCodes: Array.isArray(input.permanentCodes) ? stringArray(input.permanentCodes) : [...DEFAULT_PERMANENT_CODES],
    limitPatterns: [...DEFAULT_LIMIT_PATTERNS, ...compile(input.limitPatterns)],
    permanentPatterns: [...DEFAULT_PERMANENT_PATTERNS, ...compile(input.permanentPatterns)],
    inlineMaxSeconds: Math.max(0, number(input.inlineMaxSeconds, DEFAULTS.inlineMaxSeconds)),
    inlineBudgetSeconds: Math.max(0, number(input.inlineBudgetSeconds, DEFAULTS.inlineBudgetSeconds)),
    resetMarginSeconds: Math.max(0, number(input.resetMarginSeconds, DEFAULTS.resetMarginSeconds)),
    probeDelaysSeconds: (Array.isArray(input.probeDelaysSeconds) ? input.probeDelaysSeconds : [])
      .map((value) => number(value, 0))
      .filter((value) => value >= MIN_SCHEDULE_SECONDS),
    maxProbes: Math.max(0, Math.floor(number(input.maxProbes, DEFAULTS.maxProbes))),
    durableResume: input.durableResume !== false,
    blockGoal: input.blockGoal !== false,
    resumePrompt: typeof input.resumePrompt === 'string' && input.resumePrompt.trim().length > 0
      ? input.resumePrompt
      : DEFAULT_RESUME_PROMPT,
    probePrompt: typeof input.probePrompt === 'string' && input.probePrompt.trim().length > 0
      ? input.probePrompt
      : DEFAULT_PROBE_PROMPT,
    magpie: resolveMagpieConfig(input.magpie),
    preflight: resolvePreflightConfig(input.preflight),
  }
}

/** Resolve the pre-flight guard settings from one config object. */
function resolvePreflightConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const number = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
  return {
    enabled: input.enabled !== false,
    maxWaitSeconds: Math.max(0, number(input.maxWaitSeconds, DEFAULTS.preflight.maxWaitSeconds)),
    cacheMs: Math.max(0, number(input.cacheMs, DEFAULTS.preflight.cacheMs)),
    nearRemaining: Math.max(0, number(input.nearRemaining, DEFAULTS.preflight.nearRemaining)),
  }
}

/** Resolve the Magpie quota-source settings from one config object. */
function resolveMagpieConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const stringArray = (value) => (Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' && item.length > 0)
    : [])
  const number = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
  const apiKeyEnv = typeof input.apiKeyEnv === 'string' && input.apiKeyEnv.length > 0
    ? input.apiKeyEnv
    : DEFAULTS.magpie.apiKeyEnv
  const envKey = typeof process !== 'undefined' && process?.env !== undefined ? process.env[apiKeyEnv] : undefined
  return {
    enabled: input.enabled !== false,
    baseURL: typeof input.baseURL === 'string' && input.baseURL.length > 0 ? input.baseURL : DEFAULTS.magpie.baseURL,
    routes: Array.isArray(input.routes) ? stringArray(input.routes) : [...DEFAULTS.magpie.routes],
    apiKeyEnv,
    apiKey: typeof input.apiKey === 'string' && input.apiKey.length > 0
      ? input.apiKey
      : (typeof envKey === 'string' && envKey.length > 0 ? envKey : undefined),
    timeoutMs: Math.max(250, number(input.timeoutMs, DEFAULTS.magpie.timeoutMs)),
    exhaustedRemaining: Math.max(0, number(input.exhaustedRemaining, DEFAULTS.magpie.exhaustedRemaining)),
    failureBackoffSeconds: Math.max(0, number(input.failureBackoffSeconds, DEFAULTS.magpie.failureBackoffSeconds)),
    fetch: typeof input.fetch === 'function' ? input.fetch : undefined,
  }
}

/**
 * Decide whether one LlmFailure describes a usage limit.
 * @param failure - failure facts from `agent/request-error`.
 * @param config - resolved plugin configuration.
 * @returns `'limit'` for a time-based limit, `'permanent'` for a payment problem, `'none'` otherwise.
 */
export function classifyFailure(failure, config) {
  if (failure === null || typeof failure !== 'object') return 'none'
  const code = typeof failure.code === 'string' ? failure.code : ''
  const message = typeof failure.message === 'string' ? failure.message : ''
  if (config.permanentCodes.includes(code)) return 'permanent'
  if (config.permanentPatterns.some((pattern) => pattern.test(message))) return 'permanent'
  if (config.limitCodes.includes(code)) return 'limit'
  if (config.limitPatterns.some((pattern) => pattern.test(message))) return 'limit'
  return 'none'
}

/** Resolve the reset delay described by a failure, in milliseconds. */
export function parseResetDelayMs(failure, now = Date.now()) {
  if (failure === null || typeof failure !== 'object') return undefined
  const headerMs = failure.providerRetryAfterMs
  if (typeof headerMs === 'number' && Number.isFinite(headerMs) && headerMs > 0) {
    return headerMs > MAX_RESET_DELAY_MS ? undefined : headerMs
  }
  const message = typeof failure.message === 'string' ? failure.message : ''
  return message === '' ? undefined : parseResetTextMs(message, now)
}

/** Parse a reset delay out of provider error text. Exported for tests. */
export function parseResetTextMs(message, now = Date.now()) {
  const future = (timestamp) => {
    if (!Number.isFinite(timestamp)) return undefined
    const delay = timestamp - now
    return delay > 1000 && delay <= MAX_RESET_DELAY_MS ? delay : undefined
  }

  // 1. Structured JSON fields some gateways emit.
  const jsonSeconds = /"(?:resets?_in_seconds|resets?[_ ]?in|retry_after_seconds|retry_after)"\s*:\s*"?(\d+(?:\.\d+)?)"?/i.exec(message)
  if (jsonSeconds !== null) {
    const delay = Number(jsonSeconds[1]) * 1000
    if (Number.isFinite(delay) && delay > 0 && delay <= MAX_RESET_DELAY_MS) return delay
  }
  const jsonAt = /"(?:resets?_at|resets?_at_ms)"\s*:\s*"?(\d{10,13})(?:\.\d+)?"?/i.exec(message)
  if (jsonAt !== null) {
    const digits = jsonAt[1]
    let timestamp = Number(digits)
    if (digits.length === 10) timestamp *= 1000
    return future(timestamp)
  }

  // 2. ISO-8601 stamp.
  const iso = /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/.exec(message)
  if (iso !== null) {
    return future(Date.parse(iso[1].replace(' ', 'T')))
  }

  // 3. Codex wording: "Try again at 3:37 PM." or "try again at Nov 11th, 2026 3:37 PM."
  const codex = /[Tt]ry again at (?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) ([AP]M)/.exec(message)
  if (codex !== null) {
    const [, month, day, year, hour, minute, meridiem] = codex
    const monthIndex = month === undefined ? undefined : MONTHS.indexOf(month)
    if (month === undefined || monthIndex !== -1) {
      const hour24 = (Number(hour) % 12) + (meridiem === 'PM' ? 12 : 0)
      if (month === undefined) {
        const failed = new Date(now)
        const target = new Date(failed.getFullYear(), failed.getMonth(), failed.getDate(), hour24, Number(minute), 0, 0)
        if (target.getTime() <= now) target.setDate(target.getDate() + 1)
        target.setMinutes(target.getMinutes() + 1)
        const delay = future(target.getTime())
        if (delay !== undefined) return delay
      } else {
        const target = new Date(Number(year), monthIndex, Number(day), hour24, Number(minute), 0, 0)
        target.setMinutes(target.getMinutes() + 1)
        const delay = future(target.getTime())
        if (delay !== undefined) return delay
      }
    }
  }

  // 4. Relative durations near a limit keyword: "retry in 12.3s", "try again in 2 hours 30 minutes".
  const durationWindow = findLimitWindow(message)
  if (durationWindow !== undefined) {
    const total = sumDurations(durationWindow)
    if (total !== undefined && total > 0 && total * 1000 <= MAX_RESET_DELAY_MS) return total * 1000
  }
  const chinese = /(\d+(?:\.\d+)?)\s*(秒|分钟|分|小时|个小时)\s*(?:后|之后)/.exec(message)
  if (chinese !== null) {
    const factor = chinese[2] === '秒' ? 1 : chinese[2] === '小时' || chinese[2] === '个小时' ? 3600 : 60
    const delay = Number(chinese[1]) * factor * 1000
    if (Number.isFinite(delay) && delay > 0 && delay <= MAX_RESET_DELAY_MS) return delay
  }

  // 5. Clock time: "resets at 15:30", "reset at 3pm", "available again at 9:15 AM".
  const clock = /(?:resets?|reset|try again|available|retry)\s+(?:again\s+)?at\s+(\d{1,2})(?::(\d{2}))?\s*([AP]M)?(?![-\d])/i.exec(message)
  if (clock !== null) {
    const hour = Number(clock[1])
    const minute = clock[2] === undefined ? 0 : Number(clock[2])
    const meridiem = clock[3]
    if (hour <= 23 && minute <= 59) {
      const failed = new Date(now)
      const target = new Date(failed.getFullYear(), failed.getMonth(), failed.getDate(),
        meridiem === undefined ? hour : (hour % 12) + (meridiem.toUpperCase() === 'PM' ? 12 : 0), minute, 0, 0)
      if (target.getTime() <= now) target.setDate(target.getDate() + 1)
      const delay = future(target.getTime())
      if (delay !== undefined) return delay
    }
  }

  // 6. Next local midnight: "next day", "明日 0 点", "每日 0 点重置".
  if (/次日|明天|明日|每日|每天/.test(message)) {
    const clockChinese = /(?:次日|明天|明日|每日|每天)\s*(?:凌晨)?\s*(\d{1,2})\s*[点时]/.exec(message)
    const hour = clockChinese === null ? 0 : Number(clockChinese[1])
    if (hour <= 23) {
      const failed = new Date(now)
      const target = new Date(failed.getFullYear(), failed.getMonth(), failed.getDate(), hour, 0, 0, 0)
      if (target.getTime() <= now) target.setDate(target.getDate() + 1)
      const delay = future(target.getTime())
      if (delay !== undefined) return delay
    }
  }

  return undefined
}

/** Extract the text window that follows the first limit keyword. */
function findLimitWindow(message) {
  const keyword = /retry|try again|resets?|reset|available|wait|cooldown|too many requests|limit/i.exec(message)
  if (keyword === null) return undefined
  return message.slice(keyword.index, keyword.index + 120)
}

/** Sum up to two duration tokens inside one window. */
function sumDurations(window) {
  const pattern = /(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/gi
  let total = 0
  let found = 0
  let match
  while ((match = pattern.exec(window)) !== null && found < 2) {
    const unit = UNIT_SECONDS[match[2].toLowerCase()]
    if (unit === undefined) continue
    total += Number(match[1]) * unit
    found += 1
  }
  return found === 0 ? undefined : total
}

/** Resolve a cancellable delay. Resolves `true` when fully waited, `false` when aborted. */
function cancellableDelay(delayMs, signal) {
  if (signal === undefined || signal === null) {
    return new Promise((resolve) => { setTimeout(() => resolve(true), delayMs) })
  }
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const finish = (value) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = () => finish(false)
    const timer = setTimeout(() => finish(true), delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Render a local HH:MM label for a timestamp. */
function clockLabel(timestamp) {
  try {
    return new Date(timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

/** Render a local HH:MM:SS label, so a resume time past the reset minute is unambiguous. */
function clockLabelSeconds(timestamp) {
  try {
    return new Date(timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return ''
  }
}

/** Percentage for display: one decimal for fractions, whole numbers stay compact. */
function formatPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '?'
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

/** Short human duration: `3 天 2 小时`, `42 分钟`, `30 秒`. */
function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知时间'
  const seconds = Math.round(ms / 1000)
  if (seconds < 90) return `${seconds} 秒`
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  if (hours < 36) return restMinutes === 0 ? `${hours} 小时` : `${hours} 小时 ${restMinutes} 分钟`
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours === 0 ? `${days} 天` : `${days} 天 ${restHours} 小时`
}

/** Human stamp for prompt text: `MM-DD HH:MM` (local time). */function stampLabel(timestamp) {
  try {
    const date = new Date(timestamp)
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    const hours = String(date.getHours()).padStart(2, '0')
    const minutes = String(date.getMinutes()).padStart(2, '0')
    return `${month}-${day} ${hours}:${minutes}`
  } catch {
    return ''
  }
}

/**
 * Install usage-limit recovery.
 * @param ctx - owning plugin context.
 * @param config - plugin configuration from the bundle patch.
 * @returns nothing; all registrations are effects owned by the plugin.
 */
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  if (!cfg.enabled) return

  const plans = new Map()
  /** Session → the provider its pending resume task was created for. Seeded
      from the Schedule catalog at startup, so the answer survives a restart. */
  const resumeProviders = new Map()
  // The resume bookkeeping of one Session (check → delete → create) spans
  // several awaits. Serialize it per Session: two concurrent failures, or a
  // cleanup racing a schedule, would otherwise delete/create twice and could
  // even reset the probe counter.
  const sessionLocks = new Map()
  function withSessionLock(sessionId, run) {
    const previous = sessionLocks.get(sessionId) ?? Promise.resolve()
    const next = previous.then(() => run(), () => run())
    sessionLocks.set(sessionId, next)
    const settle = () => {
      if (sessionLocks.get(sessionId) === next) sessionLocks.delete(sessionId)
    }
    next.then(settle, settle)
    return next
  }

  /** Compare provider labels/ids the way a user reads them: case and punctuation
      differences (`OpenCode Go` vs `opencode-go`) are the same provider. */
  function normalizedProvider(value) {
    return typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9]+/g, '') : ''
  }

  /** Every provider id the Session's current model selection can be read as:
      the DSH route (`magpie`) and the Magpie provider in the model id. */
  function selectedProviders(agent) {
    const selection = selectionOf(agent)
    if (selection === undefined) return []
    const ids = []
    if (typeof selection.provider === 'string' && selection.provider.length > 0) ids.push(selection.provider)
    const fromModel = providerFromModel(selection.model)
    if (typeof fromModel === 'string' && fromModel.length > 0 && !ids.includes(fromModel)) ids.push(fromModel)
    return ids
  }

  function sameProvider(label, ids) {
    const wanted = normalizedProvider(label)
    if (wanted.length === 0) return true
    return ids.some((id) => normalizedProvider(id) === wanted)
  }

  /**
   * A pending resume belongs to the provider that hit the limit. The moment the
   * Session sends a request on another provider's model the user has chosen to
   * continue elsewhere: the task would only wake the Session again later, and
   * the warning strip would keep claiming a quota this Session no longer uses.
   * Drop both at send time, so the task cannot fire in the middle of the new
   * turn and the strip disappears with it.
   */
  async function dropResumeOnProviderSwitch(agent) {
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false
    const label = resumeProviders.get(sessionId)
    if (label === undefined) return false
    const ids = selectedProviders(agent)
    // An unreadable model selection is not a reason to cancel anything.
    if (ids.length === 0 || sameProvider(label, ids)) return false
    resumeProviders.delete(sessionId)
    const plan = plans.get(sessionId)
    if (plan !== undefined) plan.pending = undefined
    await removeResumeTasks(sessionId)
    resumeBlockedGoal(agent)
    log.info(`magpie-quota: session "${sessionId}" moved from "${label}" to "${ids[0]}"; dropped its pending resume`)
    return true
  }

  const log = {
    info: (message) => { try { ctx.logger?.info?.(message) } catch { /* logging is best effort */ } },
    warn: (message) => { try { ctx.logger?.warn?.(message) } catch { /* logging is best effort */ } },
  }

  const goals = () => {
    try { return ctx.get('goals') } catch { return undefined }
  }

  /** Short-lived quota cache: one HTTP read serves the pre-flight guard and the failure path. */
  const quotaCache = { at: 0, entries: undefined }
  // Last read per provider that actually carried numbers, so a gateway outage
  // (for example the upstream proxy being down) degrades to a stale reading
  // instead of an empty pill.
  const lastGoodWindows = new Map()
  /** History is only needed for trend estimates, so it is cached for longer. */
  const historyCache = { at: 0, entries: undefined }
  /** After a failed read, stay quiet for a while instead of paying the timeout on every step. */
  const magpieDown = { until: 0 }
  /** Throttle repetitive near-limit warnings to one per provider per ten minutes. */
  const warnedAt = new Map()

  /** Read Magpie quota history, reusing a snapshot younger than one minute. */
  async function historyEntries(force) {
    const now = Date.now()
    if (!force && historyCache.entries !== undefined && now - historyCache.at <= 60_000) {
      return historyCache.entries
    }
    const entries = await fetchMagpieHistory({
      baseURL: cfg.magpie.baseURL,
      timeoutMs: cfg.magpie.timeoutMs,
      apiKey: cfg.magpie.apiKey,
      fetch: cfg.magpie.fetch,
    })
    historyCache.at = Date.now()
    historyCache.entries = entries
    return entries
  }

  /** Burn-rate estimate per `provider\\0window` from the history snapshot. */
  async function burnRates(force) {
    const rates = new Map()
    let entries
    try {
      entries = await historyEntries(force)
    } catch {
      return rates
    }
    for (const entry of entries) {
      if (typeof entry.provider !== 'string') continue
      for (const line of entry.lines) {
        const burn = estimateBurn(line, { now: Date.now() })
        if (burn !== undefined) rates.set(`${entry.provider}\u0000${line.name}`, burn)
      }
    }
    return rates
  }

  /** Read Magpie quota entries, reusing a snapshot younger than `cacheMs`. */
  async function quotaEntries(force) {
    const now = Date.now()
    if (!force && quotaCache.entries !== undefined && now - quotaCache.at <= cfg.preflight.cacheMs) {
      return quotaCache.entries
    }
    if (!force && now < magpieDown.until) throw new Error('magpie is temporarily unreachable')
    try {
      const { entries } = await fetchMagpieQuotas({
        baseURL: cfg.magpie.baseURL,
        timeoutMs: cfg.magpie.timeoutMs,
        apiKey: cfg.magpie.apiKey,
        fetch: cfg.magpie.fetch,
      })
      quotaCache.at = Date.now()
      quotaCache.entries = entries
      return entries
    } catch (error) {
      magpieDown.until = Date.now() + cfg.magpie.failureBackoffSeconds * 1000
      throw error
    }
  }

  /** The model selection of a live agent, or undefined when it cannot be read. */
  function selectionOf(agent) {
    try {
      return agent?.model?.current?.()
    } catch {
      return undefined
    }
  }

  /** Whether a DSH route is routed through the Magpie gateway. */
  function routeUsesMagpie(provider) {
    if (!cfg.magpie.enabled) return false
    const routes = cfg.magpie.routes
    return routes.length === 0 || routes.includes(String(provider))
  }

  /** Warn once when a provider is close to its limit but not exhausted yet. */
  async function noteNearLimit(entries) {
    if (cfg.preflight.nearRemaining <= 0) return
    const now = Date.now()
    for (const entry of entries) {
      const close = entry.windows
        .filter((window) => typeof window.remaining === 'number'
          && window.remaining > cfg.magpie.exhaustedRemaining
          && window.remaining <= cfg.preflight.nearRemaining)
      if (close.length === 0) continue
      const last = warnedAt.get(entry.provider) ?? 0
      if (now - last < 10 * 60_000) continue
      warnedAt.set(entry.provider, now)
      const rates = await burnRates(false)
      const details = close.map((window) => {
        const burn = rates.get(`${entry.provider}\u0000${window.name}`)
        const eta = burn === undefined ? '' : `（按当前速度约 ${formatDuration(burn.exhaustInMs)}后用尽）`
        return `${window.name} ${formatPercent(window.remaining)}% left${eta}`
      }).join(', ')
      log.warn(`magpie-quota: ${entry.name} is close to its limit (${details})`)
    }
  }

  /**
   * Resolve the quota plan for one agent's selected route.
   * @param agent - live agent.
   * @param options - `force` refreshes the snapshot; `exact` requires the provider named by the model id.
   * @returns `{ provider, providerName, blocking, waitMs, resetAtMs }` or undefined.
   */
  async function quotaPlanFor(agent, options = {}) {
    if (!cfg.magpie.enabled) return undefined
    const selection = selectionOf(agent)
    if (selection === undefined || !routeUsesMagpie(selection.provider)) return undefined
    const provider = providerFromModel(selection.model)
    if (provider === undefined) return undefined
    let entries
    try {
      entries = await quotaEntries(options.force === true)
    } catch (error) {
      log.warn(`magpie-quota: magpie quota lookup failed: ${String(error)}`)
      return undefined
    }
    await noteNearLimit(entries)
    const plan = resetForProvider(entries, {
      provider,
      exhaustedRemaining: cfg.magpie.exhaustedRemaining,
      now: Date.now(),
    })
    if (plan === undefined) return undefined
    return { ...plan, modelId: selection.model }
  }

  /** Fill the documented placeholders of one prompt template. */
  function renderPrompt(template, vars) {
    const fallbacks = {
      provider: vars.provider ?? '',
      providerName: vars.providerName ?? vars.provider ?? '模型',
      model: vars.model ?? '',
      window: '用量窗口',
      resetAt: '预计恢复时间',
      waitSeconds: '',
    }
    return String(template).replace(/\{(provider|providerName|model|window|resetAt|waitSeconds)\}/g, (match, key) => {
      const value = vars[key]
      if (value !== undefined && value !== null && value !== '') return String(value)
      return fallbacks[key]
    }).replace(/\s{2,}/g, ' ')
  }

  function planFor(sessionId) {
    let plan = plans.get(sessionId)
    if (plan === undefined) {
      plan = { probes: 0, taskId: undefined, scheduledAt: undefined, inlineUsedMs: 0, turn: undefined }
      plans.set(sessionId, plan)
    }
    return plan
  }

  function rememberInlineWait(plan, turn, waitMs) {
    if (plan.turn !== turn) {
      plan.turn = turn
      plan.inlineUsedMs = 0
    }
    plan.inlineUsedMs += waitMs
    return plan.inlineUsedMs
  }

  /**
   * Ask the Magpie gateway for the failing route's live quota.
   * @param agent - agent whose model selection names the Magpie provider.
   * @param provider - DSH route reported by the failure.
   * @returns the blocking windows and reset delay, or undefined when unusable.
   */
  async function magpieResetFor(agent, provider) {
    if (!cfg.magpie.enabled) return undefined
    if (cfg.magpie.routes.length > 0 && !cfg.magpie.routes.includes(String(provider))) return undefined
    try {
      const selection = selectionOf(agent)
      const modelId = typeof selection?.model === 'string' ? selection.model : undefined
      // A real failure means the cached snapshot may be stale: read fresh.
      const entries = await quotaEntries(true)
      await noteNearLimit(entries)
      const resolved = pickReset(entries, {
        providerHint: providerFromModel(modelId),
        exhaustedRemaining: cfg.magpie.exhaustedRemaining,
        now: Date.now(),
      })
      if (resolved === undefined) {
        log.info(`magpie-quota: magpie shows no quota for this route (session "${agent.session.id}")`)
        return undefined
      }
      if (resolved.waitMs === undefined) {
        // No blocking window: keep the provider identity for the prompt, but let
        // the failure text and the probe schedule decide the wait.
        log.info(`magpie-quota: magpie quota "${resolved.provider}" has no blocking window yet (session "${agent.session.id}")`)
        return { ...resolved, blocking: [], windows: [], modelId }
      }
      const windows = resolved.blocking
        .map((window) => `${window.name} ${formatPercent(window.remaining)}%`)
        .join(', ')
      log.info(`magpie-quota: magpie quota "${resolved.provider}" (${windows}) resets in ${Math.round(resolved.waitMs / 1000)}s`)
      return { ...resolved, windows: resolved.blocking, modelId }
    } catch (error) {
      log.warn(`magpie-quota: magpie quota lookup failed: ${String(error)}`)
      return undefined
    }
  }

  /** Render one quota snapshot as model/user facing text. */
  function renderQuotaText(value) {
    if (value === null || typeof value !== 'object' || !Array.isArray(value.providers)) return 'No Magpie quota data.'
    if (value.providers.length === 0) return 'Magpie reports no quota windows.'
    const lines = []
    for (const provider of value.providers) {
      const windows = Array.isArray(provider.windows) ? provider.windows : []
      const rendered = windows.map((window) => {
        const left = typeof window.remaining === 'number' ? `${formatPercent(window.remaining)}% left` : 'unknown'
        const reset = typeof window.resetInSeconds === 'number'
          ? ` resets in ${formatDuration(window.resetInSeconds * 1000)}`
            + (typeof window.resetAt === 'string' ? ` (${stampLabel(Date.parse(window.resetAt))})` : '')
          : ''
        const burn = typeof window.exhaustInSeconds === 'number'
          ? `, ≈${formatDuration(window.exhaustInSeconds * 1000)} of runway at ${window.burnPerHour}%/h`
            + (window.exhaustsBeforeReset === true ? ' — will run out before the reset' : '')
          : ''
        return `${window.name}: ${left}${reset}${burn}`
      })
      lines.push(`${provider.name ?? provider.provider} (${provider.provider})${provider.plan === undefined ? '' : ` · plan ${provider.plan}`}: ${rendered.join(' | ') || 'no windows'}`)
    }
    const route = value.route
    if (route !== undefined && typeof route.model === 'string') {
      lines.push(`This session's route: ${route.provider}/${route.model}`
        + (route.routedThroughMagpie ? ` → Magpie provider ${route.magpieProvider}` : ' (not routed through Magpie)'))
    }
    const resume = value.resume
    if (resume !== undefined && typeof resume.scheduled === 'boolean') {
      const left = typeof resume.inSeconds === 'number' ? ` (in ${formatDuration(resume.inSeconds * 1000)})` : ''
      const at = typeof resume.resumeAt === 'string' ? stampLabel(Date.parse(resume.resumeAt)) : 'unknown'
      const title = typeof resume.title === 'string' ? ` — ${resume.title}` : ''
      lines.push(resume.scheduled
        ? `Auto-resume: scheduled at ${at}${left}${resume.provider === undefined ? '' : ` for ${resume.provider}`}${resume.probes > 0 ? ` (probe ${resume.probes})` : ''}${title} — cancel with magpie_quota {"cancel": true}`
        : 'Auto-resume: nothing pending')
    }
    return lines.join('\n')
  }

  /** The pending auto-resume state of one Session, for the quota tool. */
  async function resumeStateFor(agent) {
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string') return undefined
    const plan = plans.get(sessionId)
    const pending = await pendingResumes(sessionId)
    const next = pending[0]
    const probes = plan?.probes ?? 0
    if (next === undefined) return { scheduled: false, probes }
    const state = { scheduled: true, probes }
    if (typeof next.resumeAt === 'string') state.resumeAt = next.resumeAt
    if (typeof next.inSeconds === 'number') state.inSeconds = next.inSeconds
    if (plan?.provider !== undefined) state.provider = plan.provider
    if (typeof next.title === 'string') state.title = next.title
    if (typeof next.taskId === 'string' && next.taskId.length > 0) state.taskId = next.taskId
    return state
  }

  /** One quota snapshot shaped for both the tool value and its rendered text. */
  async function readQuotaSnapshot(providerFilter, signal, agent) {
    const { entries } = await fetchMagpieQuotas({
      baseURL: cfg.magpie.baseURL,
      timeoutMs: cfg.magpie.timeoutMs,
      apiKey: cfg.magpie.apiKey,
      fetch: cfg.magpie.fetch,
      signal,
    })
    const now = Date.now()
    const rates = await burnRates(false).catch(() => new Map())
    for (const entry of entries) {
      const usable = Array.isArray(entry.windows)
        ? entry.windows.filter((window) => window !== null && typeof window === 'object' && typeof window.remaining === 'number')
        : []
      if (usable.length > 0) lastGoodWindows.set(entry.provider, { at: new Date(now).toISOString(), windows: usable })
    }
    const selected = entries.filter((entry) => providerFilter === undefined || entry.provider === providerFilter)
    const resume = agent === undefined ? undefined : await resumeStateFor(agent)
    const selection = selectionOf(agent)
    const route = selection === undefined || typeof selection.model !== 'string'
      ? undefined
      : {
        provider: String(selection.provider),
        model: selection.model,
        magpieProvider: providerFromModel(selection.model) ?? '',
        routedThroughMagpie: routeUsesMagpie(selection.provider),
      }
    return {
      at: new Date(now).toISOString(),
      ...(route === undefined ? {} : { route }),
      ...(resume === undefined ? {} : { resume }),
      providers: selected.map((entry) => {
        const live = Array.isArray(entry.windows) ? entry.windows : []
        const remembered = live.length === 0 ? lastGoodWindows.get(entry.provider) : undefined
        const windows = live.length === 0 ? (remembered?.windows ?? []) : live
        return {
        provider: entry.provider,
        name: entry.name,
        ...(entry.plan === undefined ? {} : { plan: entry.plan }),
        last: entry.last,
        ...(remembered === undefined ? {} : { stale: true, staleAt: remembered.at }),
        ...(typeof entry.error === 'string' && entry.error.length > 0
          ? { error: entry.error.slice(0, 300) }
          : {}),
        windows: windows.map((window) => {
          const at = typeof window.resetsAt === 'string' ? Date.parse(window.resetsAt) : undefined
          const resetAtMs = Number.isFinite(at)
            ? at
            : (typeof window.resetSecs === 'number' ? now + window.resetSecs * 1000 : undefined)
          const burn = rates.get(`${entry.provider}\u0000${window.name}`)
          const exhaustInSeconds = burn === undefined ? undefined : Math.max(0, Math.round(burn.exhaustInMs / 1000))
          return {
            name: window.name,
            ...(window.used === undefined ? {} : { used: window.used }),
            ...(window.remaining === undefined ? {} : { remaining: window.remaining }),
            ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
            ...(resetAtMs === undefined ? {} : {
              resetAt: new Date(resetAtMs).toISOString(),
              resetInSeconds: Math.max(0, Math.round((resetAtMs - now) / 1000)),
            }),
            ...(burn === undefined ? {} : {
              burnPerHour: Math.round(burn.perHour * 10) / 10,
              exhaustInSeconds,
              ...(resetAtMs === undefined || exhaustInSeconds === undefined ? {} : {
                exhaustsBeforeReset: exhaustInSeconds < Math.max(0, (resetAtMs - now) / 1000),
              }),
            }),
          }
        }),
        }
      }),
    }
  }

  /** Optional model-facing tool so a user can ask for the live quota. */
  function registerQuotaTool(childCtx) {
    try {
      childCtx.tools.register({
        name: 'magpie_quota',
        description: 'Read the local Magpie gateway quota windows (used/remaining percent and reset times) for every routed provider, or for one provider id.',
        parameters: {
          type: 'object',
          properties: {
            provider: {
              type: 'string',
              description: 'Optional provider id to filter, such as "opencode-go" or "zhipu".',
            },
            cancel: {
              type: 'boolean',
              description: 'Cancel this Session\'s pending auto-resume Schedule task instead of scheduling nothing.',
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              at: { type: 'string' },
              route: {
                type: 'object',
                properties: {
                  provider: { type: 'string' },
                  model: { type: 'string' },
                  magpieProvider: { type: 'string' },
                  routedThroughMagpie: { type: 'boolean' },
                },
                required: ['provider', 'model'],
                additionalProperties: false,
              },
              resume: {
                type: 'object',
                properties: {
                  scheduled: { type: 'boolean' },
                  resumeAt: { type: 'string' },
                  inSeconds: { type: 'number' },
                  provider: { type: 'string' },
                  probes: { type: 'number' },
                  title: { type: 'string' },
                  taskId: { type: 'string' },
                },
                required: ['scheduled'],
                additionalProperties: false,
              },
              providers: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    provider: { type: 'string' },
                    name: { type: 'string' },
                    plan: { type: 'string' },
                    last: { type: 'boolean' },
                    windows: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          name: { type: 'string' },
                          used: { type: 'number' },
                          remaining: { type: 'number' },
                          resetsAt: { type: 'string' },
                          resetAt: { type: 'string' },
                          resetInSeconds: { type: 'number' },
                          burnPerHour: { type: 'number' },
                          exhaustInSeconds: { type: 'number' },
                          exhaustsBeforeReset: { type: 'boolean' },
                        },
                        required: ['name'],
                        additionalProperties: false,
                      },
                    },
                  },
                  required: ['provider', 'name', 'windows'],
                  additionalProperties: false,
                },
              },
            },
            required: ['at', 'providers'],
            additionalProperties: false,
          },
          render: (_args, value) => [{ type: 'text', text: renderQuotaText(value) }],
        },
        async execute(args, exec) {
          const filter = typeof args?.provider === 'string' && args.provider.length > 0 ? args.provider : undefined
          const agent = exec?.agent
          const sessionId = agent?.session?.id
          if (args?.cancel === true && typeof sessionId === 'string') {
            const removed = await cancelResumeTasks(sessionId)
            log.info(`magpie-quota: cancelled ${removed.length} resume task(s) of session "${sessionId}"`)
          }
          return await readQuotaSnapshot(filter, exec?.signal, agent)
        },
      })
      log.info('magpie-quota: registered the magpie_quota tool')
    } catch (error) {
      log.warn(`magpie-quota: could not register the magpie_quota tool: ${String(error)}`)
    }
  }

  /** Block an active Goal so automatic rounds stop spending against the limit. */
  function blockActiveGoal(agent) {
    if (!cfg.blockGoal) return
    const service = goals()
    if (service === undefined) return
    try {
      const view = service.get(agent)
      if (view === undefined || view.phase !== 'active') return
      service.block(agent, { id: view.id, revision: view.revision }, {
        code: BLOCKED_GOAL_CODE,
        message: '模型用量限额已用尽；恢复后会自动续行（quota-resume 插件）。',
      })
      log.info(`magpie-quota: blocked goal "${view.id}" while waiting for the usage limit`)
    } catch (error) {
      log.warn(`magpie-quota: could not block goal: ${String(error)}`)
    }
  }

  /** Re-arm a Goal this plugin blocked once a model request succeeds again. */
  function resumeBlockedGoal(agent) {
    const service = goals()
    if (service === undefined) return false
    try {
      const view = service.get(agent)
      if (view === undefined || view.phase !== 'blocked' || view.blockedReason?.code !== BLOCKED_GOAL_CODE) return false
      service.resume(agent, { id: view.id, revision: view.revision })
      log.info(`magpie-quota: resumed goal "${view.id}" after the usage limit cleared`)
      return true
    } catch (error) {
      log.warn(`magpie-quota: could not resume goal: ${String(error)}`)
      return false
    }
  }

  /** Sessions this plugin does not schedule for (delegated children cannot be Schedule targets). */
  function isDelegatedChild(agent) {
    const header = agent?.session?.header
    if (header === undefined || header === null) return false
    return header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)
  }

  /** True when this Schedule task is one of our active auto-resume tasks. */
  function isOwnedResumeTask(task, sessionId) {
    if (task === null || typeof task !== 'object') return false
    if (typeof task.title !== 'string' || !task.title.startsWith(RESUME_TITLE_PREFIX)) return false
    if (task.status !== 'active' || task.executionActive === true) return false
    if (task.target?.kind !== 'session' || typeof task.target.sessionId !== 'string') return false
    return sessionId === undefined || task.target.sessionId === sessionId
  }

  function ownsTask(task, sessionId) {
    return typeof sessionId === 'string' && isOwnedResumeTask(task, sessionId)
  }

  /** Compact Session id suffix, so two same-titled Sessions stay apart. */
  function shortSessionId(sessionId) {
    const text = typeof sessionId === 'string' ? sessionId : ''
    const match = /^session-([0-9a-f]{6,8})/i.exec(text)
    if (match !== null) return match[1]
    return text.length > 8 ? text.slice(-8) : text
  }

  /**
   * A short name for the Session that owns a resume task. Two Sessions in one
   * workspace used to schedule identically titled tasks; the Session title
   * (when the runtime exposes it) plus an id suffix keep them apart.
   */
  /**
   * The Session's human title, read from the log-backed title service. The
   * runtime keeps it out of `session` itself, and the title is what the sidebar
   * shows, so it is the name a person recognises in the Schedule list.
   */
  function sessionTitleOf(agent) {
    try {
      const service = ctx.get('sessionTitle')
      if (service === undefined || service === null || typeof service.get !== 'function') return undefined
      const snapshot = service.get(agent?.session)
      const raw = snapshot !== null && typeof snapshot === 'object' ? snapshot.title : snapshot
      if (typeof raw !== 'string') return undefined
      const title = raw.trim()
      return title.length > 0 ? title : undefined
    } catch {
      return undefined
    }
  }

  /**
   * A short name for the Session that owns a resume task. The human title wins;
   * otherwise the workspace directory plus an id suffix keeps two untitled
   * Sessions apart.
   */
  function sessionLabel(agent) {
    const session = agent?.session
    const suffix = shortSessionId(session?.id)
    const titled = sessionTitleOf(agent)
    if (titled !== undefined) {
      return titled.length > 24 ? titled.slice(0, 24) + '\u2026' : titled
    }
    const candidates = [session?.title, session?.header?.title, session?.meta?.title]
    let name
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        name = candidate.trim()
        break
      }
    }
    if (name === undefined) {
      const cwd = session?.header?.cwd
      if (typeof cwd === 'string' && cwd.length > 0) {
        const base = cwd.split('/').pop().split(String.fromCharCode(92)).pop()
        if (typeof base === 'string' && base.length > 0) name = base
      }
    }
    if (name === undefined) return suffix
    const compact = name.length > 16 ? name.slice(0, 16) + '\u2026' : name
    return compact + '#' + suffix
  }

  /**
   * The label to print in a task title: the Session title when it is unique
   * among pending resumes, otherwise with the id suffix so two same-named
   * Sessions still differ.
   */
  async function uniqueSessionLabel(agent) {
    const label = sessionLabel(agent)
    const sessionId = typeof agent?.session?.id === 'string' ? agent.session.id : undefined
    if (sessionId === undefined) return label
    try {
      const others = (await pendingResumes(undefined))
        .filter((entry) => entry.sessionId !== sessionId && entry.title.includes(label))
      if (others.length === 0) return label
      return `${label}#${shortSessionId(sessionId)}`
    } catch {
      return label
    }
  }

  /**
   * Active auto-resume tasks, read from the durable Schedule catalog so the
   * state survives a restart instead of living only in the `plans` Map.
   */
  /** The provider label a resume title carries (`… · <who> · <label> @ …`). */
  function resumeLabelOf(title) {
    if (typeof title !== 'string') return undefined
    const parts = title.split(' · ')
    if (parts.length < 3) return undefined
    const raw = parts[2].replace(/ @ \d\d:\d\d.*$/, '').replace(/（第 \d+ 次探测）$/, '').trim()
    return raw.length === 0 ? undefined : raw
  }

  /**
   * Whether a Session can still be resumed: not archived in the Workspace
   * registry and still present in session storage. Both lookups are optional
   * (a headless profile may lack them) and default to "still open".
   */
  async function sessionStillOpen(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return true
    try {
      const registry = ctx.get('workspaceRegistry')
      const archived = registry?.archivedSessionIds
      if (Array.isArray(archived) && archived.includes(sessionId)) return false
    } catch { /* best effort */ }
    try {
      const persistence = ctx.get('sessionPersistence')
      if (persistence !== undefined && typeof persistence.stat === 'function') {
        return (await persistence.stat(sessionId)) !== undefined
      }
    } catch { /* best effort: an unavailable probe must not cancel a task */ }
    return true
  }

  async function pendingResumes(sessionId) {
    let catalog
    try {
      catalog = await ctx.schedule.catalog()
    } catch (error) {
      log.warn(`magpie-quota: could not list Schedule tasks: ${String(error)}`)
      return []
    }
    if (!Array.isArray(catalog)) return []
    const now = Date.now()
    const entries = []
    for (const task of catalog) {
      if (!isOwnedResumeTask(task, sessionId)) continue
      const ownerId = typeof task.target?.sessionId === 'string' ? task.target.sessionId : undefined
      if (ownerId !== undefined && !(await sessionStillOpen(ownerId))) {
        log.info(`magpie-quota: dropping a resume task for a closed session "${ownerId}"`)
        await cancelResumeTasks(ownerId, task.id)
        continue
      }
      const fireAt = typeof task.scheduledAt === 'string' ? Date.parse(task.scheduledAt) : Number.NaN
      const owner = typeof task.target.sessionId === 'string' ? task.target.sessionId : ''
      const suffix = shortSessionId(owner)
      let title = typeof task.title === 'string' ? task.title : RESUME_TITLE_PREFIX
      // Tasks created before the Session label existed carry no hint at all;
      // appending the owner suffix keeps two of them tellable apart.
      if (suffix.length > 0 && !title.includes(suffix)) title = `${title} · #${suffix}`
      const entry = {
        taskId: typeof task.id === 'string' ? task.id : '',
        sessionId: owner,
        title,
      }
      const provider = resumeLabelOf(task.title)
      if (provider !== undefined) entry.provider = provider
      if (Number.isFinite(fireAt)) {
        entry.resumeAt = new Date(fireAt).toISOString()
        entry.inSeconds = Math.max(0, Math.round((fireAt - now) / 1000))
        entry.at = clockLabel(fireAt)
      }
      entries.push(entry)
    }
    entries.sort((a, b) => (Date.parse(a.resumeAt ?? '') || 0) - (Date.parse(b.resumeAt ?? '') || 0))
    return entries
  }

  /** Delete the resume tasks this plugin owns; returns the deleted task ids. */
  async function cancelResumeTasks(sessionId, taskId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      // A task id alone is not enough: the same title prefix is shared by
      // every Session, and matching without an owner would cancel someone
      // else's wait.
      log.warn('magpie-quota: refusing to cancel a resume task without a sessionId')
      return []
    }
    return withSessionLock(sessionId, () => cancelResumeTasksUnlocked(sessionId, taskId))
  }

  async function cancelResumeTasksUnlocked(sessionId, taskId) {
    let catalog
    try {
      catalog = await ctx.schedule.catalog()
    } catch (error) {
      log.warn(`magpie-quota: could not list Schedule tasks: ${String(error)}`)
      return []
    }
    const removed = []
    for (const task of Array.isArray(catalog) ? catalog : []) {
      if (!isOwnedResumeTask(task, sessionId)) continue
      if (taskId !== undefined && task.id !== taskId) continue
      try {
        await ctx.schedule.edit({ id: task.id, action: 'delete' })
        removed.push(typeof task.id === 'string' ? task.id : '')
        log.info(`magpie-quota: cancelled a resume task: ${task.title}`)
      } catch (error) {
        log.warn(`magpie-quota: could not cancel a resume task: ${String(error)}`)
      }
    }
    if (removed.length > 0) resumeProviders.delete(sessionId)
    return removed
  }

  /** The `session` query parameter the page pill adds, so each Session sees
      only its own resume tasks instead of every Session's. */
  function sessionParamOf(req) {
    const raw = req !== null && typeof req === 'object' && typeof req.url === 'string' ? req.url : ''
    if (raw.length === 0) return undefined
    try {
      const value = new URL(raw, 'http://127.0.0.1').searchParams.get('session')
      return value !== null && value.length > 0 ? value : undefined
    } catch {
      return undefined
    }
  }

  /** Read a small JSON request body (the page posts one task id). */  async function readJsonBody(req, limit = 8_192) {
    if (req === null || typeof req !== 'object' || typeof req.on !== 'function') return undefined
    const chunks = []
    let size = 0
    return await new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      req.on('data', (chunk) => {
        if (settled) return
        const buffer = typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : (chunk instanceof Uint8Array ? Buffer.from(chunk) : undefined)
        if (buffer === undefined) return
        size += buffer.length
        if (size > limit) {
          finish(undefined)
          return
        }
        chunks.push(buffer)
      })
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (text.length === 0) {
          finish({})
          return
        }
        try {
          finish(JSON.parse(text))
        } catch {
          finish(undefined)
        }
      })
      req.on('error', () => finish(undefined))
    })
  }

  /**
   * Cancel pending auto-resume tasks at the request of the page. The request
   * carries one `taskId`, or a `sessionId` to cancel every resume task of that
   * Session; the reply carries the fresh list so the pill updates at once.
   */
  async function handleResumeCancel(req, res) {
    const send = (status, payload) => {
      const body = JSON.stringify(payload)
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      })
      res.end(body)
    }
    const body = await readJsonBody(req)
    const taskId = typeof body?.taskId === 'string' && body.taskId.length > 0 ? body.taskId : undefined
    const sessionId = typeof body?.sessionId === 'string' && body.sessionId.length > 0 ? body.sessionId : undefined
    if (taskId !== undefined && sessionId === undefined) {
      send(400, { ok: false, error: 'sessionId is required with taskId' })
      return
    }
    if (taskId === undefined && sessionId === undefined) {
      send(400, { ok: false, error: 'taskId or sessionId is required' })
      return
    }
    const removed = await cancelResumeTasks(sessionId, taskId)
    send(200, { ok: true, removed, resumes: await pendingResumes(sessionId) })
  }

  /** Delete pending resume tasks this plugin created for one Session. */
  function removeResumeTasks(sessionId) {
    return withSessionLock(sessionId, () => removeResumeTasksUnlocked(sessionId))
  }

  async function removeResumeTasksUnlocked(sessionId) {
    const stale = { probeIndex: undefined }
    try {
      const catalog = await ctx.schedule.catalog()
      for (const task of catalog) {
        if (!ownsTask(task, sessionId)) continue
        const match = /第 (\d+) 次探测/.exec(task.title)
        if (match !== null) {
          const index = Number(match[1])
          if (Number.isFinite(index) && (stale.probeIndex === undefined || index > stale.probeIndex)) {
            stale.probeIndex = index
          }
        }
        try {
          await ctx.schedule.edit({ id: task.id, action: 'delete' })
        } catch (error) {
          log.warn(`magpie-quota: could not delete stale resume task "${task.id}": ${String(error)}`)
        }
      }
    } catch (error) {
      log.warn(`magpie-quota: could not list resume tasks: ${String(error)}`)
    }
    // No owned task is left for this Session, so no provider is waiting either.
    resumeProviders.delete(sessionId)
    return stale
  }

  /** Create the durable resume task for one Session. */
  async function scheduleResume(agent, failure, waitMs, plan, quota) {
    // Resolve the human label before taking the Session lock: the label reads
    // the task catalog and may cancel other Sessions' stale tasks (each with
    // its own lock), which must never nest inside this Session's lock.
    const who = await uniqueSessionLabel(agent)
    return withSessionLock(agent.session.id, () => scheduleResumeUnlocked(agent, failure, waitMs, plan, quota, who))
  }

  async function scheduleResumeUnlocked(agent, failure, waitMs, plan, quota, who) {
    const sessionId = agent.session.id
    const now = Date.now()
    const knownReset = waitMs !== undefined
    // Delete any pending task first: it may also carry the probe numbering that
    // Only a Session that is still open can be resumed; archiving or deleting
    // it cancels the whole point of the task.
    if (!(await sessionStillOpen(sessionId))) {
      log.info(`magpie-quota: not scheduling a resume for a closed session "${sessionId}"`)
      return false
    }
    // this plugin must continue after a restart.
    const stale = await removeResumeTasksUnlocked(sessionId)
    let delaySeconds
    let probeIndex
    if (knownReset) {
      delaySeconds = Math.ceil(waitMs / 1000) + Math.ceil(cfg.resetMarginSeconds)
    } else {
      const base = Math.max(plan.probes, stale.probeIndex ?? 0)
      if (cfg.maxProbes > 0 && base >= cfg.maxProbes) {
        log.info(`magpie-quota: giving up after ${base} probes for session "${sessionId}"`)
        return false
      }
      const delays = cfg.probeDelaysSeconds.length > 0 ? cfg.probeDelaysSeconds : DEFAULTS.probeDelaysSeconds
      delaySeconds = delays[Math.min(base, delays.length - 1)]
      probeIndex = base + 1
      plan.probes = probeIndex
    }
    delaySeconds = Math.max(MIN_SCHEDULE_SECONDS, Math.ceil(delaySeconds))

    const resetAt = now + delaySeconds * 1000
    const provider = typeof failure.provider === 'string' ? failure.provider : undefined
    // The title carries the provider *id* (`opencode-go`), not its display name:
    // the id is what a later model selection can be compared against, and the
    // prompt still renders the pretty name. Without Magpie data the model id is
    // the next best identity; the route alone (`magpie`) cannot tell two
    // providers apart.
    const selection = selectionOf(agent)
    const fromModel = selection !== undefined ? providerFromModel(selection.model) : undefined
    const label = quota?.provider
      ?? (typeof fromModel === 'string' && fromModel.length > 0
        ? fromModel
        : (provider !== undefined && provider.length > 0 ? provider : '模型'))
    const title = (knownReset
      ? `${RESUME_TITLE_PREFIX} · ${who} · ${label} @ ${clockLabelSeconds(resetAt)}`
      : `${RESUME_TITLE_PREFIX} · ${who} · ${label}（第 ${probeIndex} 次探测）`).slice(0, 120)
    const prompt = renderPrompt(knownReset ? cfg.resumePrompt : cfg.probePrompt, {
      provider,
      providerName: quota?.providerName ?? label,
      model: quota?.modelId,
      window: Array.isArray(quota?.blocking)
        ? quota.blocking.map((window) => `${window.name} ${formatPercent(window.remaining)}%`).join(', ')
        : undefined,
      resetAt: knownReset ? stampLabel(resetAt) : undefined,
      waitSeconds: delaySeconds,
    })

    blockActiveGoal(agent)

    try {
      const entry = await ctx.schedule.create({
        title,
        prompt,
        timing: { kind: 'after', after_seconds: delaySeconds },
        target: { kind: 'session', sessionId },
      }, sessionId)
      plan.taskId = entry?.id
      plan.scheduledAt = entry?.scheduledAt
      plan.provider = label
      resumeProviders.set(sessionId, label)
      log.info(`magpie-quota: resume scheduled for session "${sessionId}" in ${delaySeconds}s (${knownReset ? 'reset time' : `probe ${probeIndex}`})`)
      return true
    } catch (error) {
      log.warn(`magpie-quota: could not schedule resume for session "${sessionId}": ${String(error)}`)
      return false
    }
  }

  // Sending on another provider's model ends the wait: the user chose to carry
  // on elsewhere, so the resume task and its warning strip no longer apply.
  ctx.on('agent/request', async (payload, next) => {
    try {
      if (cfg.enabled && cfg.durableResume && payload?.agent !== undefined) {
        await dropResumeOnProviderSwitch(payload.agent)
      }
    } catch (error) {
      log.warn(`magpie-quota: provider-switch cleanup failed: ${String(error)}`)
    }
    return next()
  })

  ctx.on('agent/request', async (payload, next) => {
    try {
      if (!cfg.enabled || !cfg.preflight.enabled || !cfg.magpie.enabled) return next()
      const { agent, signal } = payload
      if (agent === undefined) return next()
      // A short reset is worth absorbing before the request is sent: the user
      // never sees a failed request, and no quota-consuming call is wasted.
      const deadline = Date.now() + cfg.preflight.maxWaitSeconds * 1000
      let waitedMs = 0
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const plan = await quotaPlanFor(agent, { force: attempt > 0 })
        if (plan === undefined || plan.waitMs === undefined || plan.blocking.length === 0) break
        // Same margin as the durable path: a pre-flight retry must not land on
        // the reset boundary either.
        const marginMs = Math.round(cfg.resetMarginSeconds) * 1000
        const waitMs = plan.waitMs + marginMs
        if (waitMs > deadline - Date.now()) {
          if (waitedMs === 0) {
            log.info(`magpie-quota: "${plan.provider}" resets in ${Math.round(plan.waitMs / 1000)}s; too long to hold the step, leaving it to the durable resume path`)
          }
          break
        }
        log.info(`magpie-quota: pre-flight wait ${Math.round(waitMs / 1000)}s for "${plan.provider}" (${plan.blocking.map((window) => `${window.name} ${formatPercent(window.remaining)}%`).join(', ')})`)
        const waited = await cancellableDelay(waitMs, signal)
        if (!waited) break
        waitedMs += waitMs
        quotaCache.at = 0
      }
      if (waitedMs > 0) {
        log.info(`magpie-quota: pre-flight finished after ${Math.round(waitedMs / 1000)}s, sending the request (session "${agent.session.id}")`)
      }
      return next()
    } catch (error) {
      log.warn(`magpie-quota: pre-flight check failed: ${String(error)}`)
      return next()
    }
  })

  ctx.on('agent/request-error', async (payload, next) => {
    try {
      const { agent, failure, retryPolicy, signal, provider, turn } = payload
      if (!cfg.enabled) return next()
      if (agent === undefined || failure === undefined) return next()
      if (cfg.providers.length > 0 && !cfg.providers.includes(String(provider))) return next()
      if (retryPolicy !== undefined && retryPolicy?.mode === 'always') {
        // The retry executor already retries this failure without a budget.
        return next()
      }
      const sessionId = agent.session.id
      const plan = planFor(sessionId)
      // A decision recorded for an earlier attempt of this turn is void once a
      // later attempt fails differently (or succeeds).
      if (plan.pending !== undefined && plan.pending.turn === turn) plan.pending = undefined

      const classified = classifyFailure(failure, cfg)
      let kind = classified
      if (kind === 'none' && QUOTA_INFORMED_CODES.has(String(failure.code))) {
        // The wording is not a limit, but Magpie may know the route is exhausted.
        const quotaPlan = await quotaPlanFor(agent)
        if (quotaPlan !== undefined && quotaPlan.blocking.length > 0 && quotaPlan.waitMs !== undefined) {
          const windows = quotaPlan.blocking.map((window) => `${window.name} ${formatPercent(window.remaining)}%`).join(', ')
          log.info(`magpie-quota: treating "${failure.code}" as a usage limit because Magpie reports "${quotaPlan.provider}" exhausted (${windows})`)
          kind = 'limit'
        }
      }
      if (kind !== 'limit') return next()

      // Magpie knows the live quota windows, so its reset time is authoritative
      // whenever the failing route goes through it.
      const magpieReset = await magpieResetFor(agent, provider)
      const waitMs = magpieReset?.waitMs ?? parseResetDelayMs(failure)

      if (waitMs !== undefined) {
        const inlineCapMs = cfg.inlineMaxSeconds * 1000
        const budgetMs = cfg.inlineBudgetSeconds * 1000
        const used = plan.turn === turn ? plan.inlineUsedMs : 0
        // Never retry on the boundary: the same margin the durable path uses
        // keeps the first request after the reset from landing a beat too early.
        const inlineWaitMs = waitMs + Math.round(cfg.resetMarginSeconds) * 1000
        if (waitMs <= inlineCapMs && used + inlineWaitMs <= budgetMs) {
          rememberInlineWait(plan, turn, inlineWaitMs)
          log.info(`magpie-quota: waiting ${Math.round(inlineWaitMs / 1000)}s inside the turn (session "${sessionId}")`)
          const waited = await cancellableDelay(inlineWaitMs, signal)
          if (!waited) return next()
          return { kind: 'retry' }
        }
      }

      if (!cfg.durableResume || isDelegatedChild(agent)) return next()
      // The turn is about to end on this failure, but `turn/end` is appended
      // only after this handler returns. Record the decision and let the
      // turn-end handler create the task: a resume task then exists only for a
      // turn that really ended on a usage limit.
      plan.pending = { turn, failure: { ...failure, provider }, waitMs, quota: magpieReset }
      log.info(`magpie-quota: deferring the resume task of session "${sessionId}" to the end of the turn`)
      return next()
    } catch (error) {
      log.warn(`magpie-quota: request-error handling failed: ${String(error)}`)
      return next()
    }
  })

  ctx.on('session/event', async (session, event) => {
    try {
      if (event?.type !== 'turn/end') return
      const sessionId = session.id
      const plan = plans.get(sessionId)
      const reason = event.data?.reason
      const turn = event.data?.turn
      if (plan !== undefined) {
        plan.turn = undefined
        plan.inlineUsedMs = 0
      }
      const kind = typeof reason?.kind === 'string' ? reason.kind : 'completed'
      if (kind === 'completed') {
        // Optional: a profile without the agents service still ends turns.
        try {
          const agent = ctx.agents?.get?.(sessionId)
          if (agent !== undefined) resumeBlockedGoal(agent)
        } catch { /* best effort */ }
      }
      // The resume task is created here, once the limit-shortened turn has
      // really ended, and only for the turn that recorded the decision. Any
      // other ending — a completed turn, the user's own stop, an interrupt, an
      // unrelated error — means nothing is waiting for the reset, so the task
      // goes with the turn that owned it.
      const pending = kind === 'error' && plan?.pending !== undefined && plan.pending.turn === turn
        ? plan.pending
        : undefined
      if (plan !== undefined) plan.pending = undefined
      if (pending !== undefined) {
        const agent = ctx.agents?.get?.(sessionId)
        if (agent !== undefined) {
          const created = await scheduleResume(agent, pending.failure, pending.waitMs, plan, pending.quota)
          if (created) return
        }
      }
      if (plan !== undefined && plans.get(sessionId) === plan && plan.pending === undefined) plans.delete(sessionId)
      await removeResumeTasks(sessionId)
    } catch (error) {
      log.warn(`magpie-quota: turn-end handling failed: ${String(error)}`)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    try {
      if (agent?.session?.id !== undefined) plans.delete(agent.session.id)
    } catch { /* best effort */ }
  })

  // Archiving a Session says the user does not want it woken later. Quitting
  // the app only disposes the Agent, so the task deliberately survives that and
  // is dropped here instead.
  ctx.on('workspace/session-archived', (request) => {
    try {
      const sessionId = request?.sessionId
      if (sessionId === undefined || sessionId === null) return
      plans.delete(sessionId)
      void removeResumeTasks(sessionId)
      log.info(`magpie-quota: cancelled the resume task of an archived session "${sessionId}"`)
    } catch { /* best effort */ }
  })

  ctx.effect(() => () => {
    plans.clear()
    resumeProviders.clear()
  }, 'magpie-quota: clear pending plans')

  // Startup sweep: a Session deleted or archived while the app was closed
  // leaves a task nobody can use, and pendingResumes() drops those as it reads.
  // The sweep also remembers which provider each surviving task waits for, so
  // a model switch right after a restart still cancels it at send time.
  void pendingResumes(undefined).then((entries) => {
    for (const entry of entries) {
      if (typeof entry.sessionId !== 'string' || entry.sessionId.length === 0) continue
      if (typeof entry.provider !== 'string' || entry.provider.length === 0) continue
      resumeProviders.set(entry.sessionId, entry.provider)
    }
  }).catch(() => {})

  // `tools` is optional: the plugin still resumes limits in profiles without it.
  ctx.inject(['tools'], (toolsCtx) => {
    registerQuotaTool(toolsCtx)
  })

  // Build handshake with the page half: every poll reports which client build
  // the browser actually loaded, and the payload carries the build the Host
  // serves so a page running an older module can reload itself once.
  const clientReports = new Map()
  function noteClientReport(req) {
    try {
      const url = new URL(typeof req?.url === 'string' ? req.url : '', 'http://quota-resume.local')
      const build = url.searchParams.get('build') ?? 'unknown'
      const viewport = url.searchParams.get('vp') ?? '?'
      const why = url.searchParams.get('why') ?? undefined
      const provider = url.searchParams.get('provider') ?? undefined
      const key = `${viewport}|${build}|${why ?? ''}|${provider ?? ''}`
      const previous = clientReports.get(key)
      clientReports.set(key, {
        build,
        viewport,
        ...(why === undefined ? {} : { why }),
        ...(provider === undefined ? {} : { provider }),
        at: new Date().toISOString(),
        polls: (previous?.polls ?? 0) + 1,
      })
      while (clientReports.size > 8) {
        const oldest = clientReports.keys().next().value
        if (oldest === undefined) break
        clientReports.delete(oldest)
      }
    } catch {
      // Reporting is diagnostics only; a malformed query must not fail the read.
    }
  }

  // The page pill reads the same snapshot the tool renders. `webServer` is
  // optional so a headless profile keeps working without a UI route.
  ctx.inject(['webServer'], (webCtx) => {
    try {
      const route = {
        kind: 'exact',
        path: STATUS_PATH,
        handler: async (req, res) => {
          const connection = (() => {
            try { return ctx.get('connection') } catch { return undefined }
          })()
          if (connection !== undefined && typeof connection.admit === 'function') {
            try {
              const admission = connection.admit(req)
              if (admission !== undefined && admission !== null && 'rejection' in admission) {
                res.writeHead(admission.rejection)
                res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
                return
              }
            } catch {
              // Admission is a better-effort guard here: the payload is read-only
              // quota percentages for the page the browser already authenticated.
            }
          }
          if ((typeof req.method === 'string' ? req.method.toUpperCase() : 'GET') === 'POST') {
            await handleResumeCancel(req, res)
            return
          }
          try {
            noteClientReport(req)
            const value = await readQuotaSnapshot(undefined, undefined, undefined)
            value.resumes = await pendingResumes(sessionParamOf(req))
            value.clientBuild = CLIENT_BUILD
            value.clients = [...clientReports.values()]
            const body = JSON.stringify(value)
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'content-length': Buffer.byteLength(body),
            })
            res.end(body)
          } catch (error) {
            const body = JSON.stringify({ error: String(error) })
            res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
            res.end(body)
          }
        },
      }
      const register = () => webCtx.webServer.register(route)
      const label = 'magpie-quota: page status route'
      if (typeof webCtx.effect === 'function') webCtx.effect(register, label)
      else if (typeof ctx.effect === 'function') ctx.effect(register, label)
      else register()
      log.info(`magpie-quota: serving ${STATUS_PATH} for the page usage pill`)
    } catch (error) {
      log.warn(`magpie-quota: could not register the page status route: ${String(error)}`)
    }
  })
}
