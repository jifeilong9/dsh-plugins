/**
 * Magpie quota client: read the gateway's live provider quota windows so the
 * resume logic can use an authoritative reset time instead of guessing from
 * error text.
 *
 * Magpie exposes `GET /v1/magpie/quotas` returning:
 *   { data: [ { provider, name, kind, plan, user, windows: [
 *       { name, used, remaining, resetsAt?, resetSecs?, holdsWhy? } ] } ] }
 *
 * @module dsh-magpie-quota-resume/magpie
 */

const DEFAULT_BASE_URL = 'http://127.0.0.1:3425'
const DEFAULT_TIMEOUT_MS = 2500

/** Read one quota payload into the compact shape this plugin consumes. */
export function normalizeQuotas(payload) {
  const entries = Array.isArray(payload) ? payload : payload?.data
  if (!Array.isArray(entries)) return []
  const normalized = []
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue
    const provider = typeof entry.provider === 'string' ? entry.provider : undefined
    if (provider === undefined) continue
    const windows = []
    for (const window of Array.isArray(entry.windows) ? entry.windows : []) {
      if (window === null || typeof window !== 'object') continue
      if (typeof window.name !== 'string') continue
      windows.push({
        name: window.name,
        used: typeof window.used === 'number' ? window.used : undefined,
        remaining: typeof window.remaining === 'number' ? window.remaining : undefined,
        resetsAt: typeof window.resetsAt === 'string' ? window.resetsAt : undefined,
        resetSecs: typeof window.resetSecs === 'number' ? window.resetSecs : undefined,
        lane: typeof window.lane === 'string' ? window.lane : undefined,
      })
    }
    normalized.push({
      provider,
      name: typeof entry.name === 'string' ? entry.name : provider,
      kind: typeof entry.kind === 'string' ? entry.kind : undefined,
      plan: typeof entry.plan === 'string' ? entry.plan : undefined,
      user: typeof entry.user === 'string' ? entry.user : undefined,
      last: entry.last === true,
      readAt: typeof entry.readAt === 'string' ? entry.readAt : undefined,
      windows,
    })
  }
  return normalized
}

/**
 * Extract the Magpie provider from a DSH model id such as
 * `opencode-go/deepseek-v4.1-flash` or `zhipu/glm-5.4`.
 * @param modelId - model id reported by the agent's model selection.
 * @returns the provider prefix, or undefined when the id carries none.
 */
export function providerFromModel(modelId) {
  if (typeof modelId !== 'string') return undefined
  const slash = modelId.indexOf('/')
  if (slash <= 0) return undefined
  return modelId.slice(0, slash)
}

/** Parse one reset stamp into epoch milliseconds. */
function resetMs(window, now) {
  if (typeof window.resetSecs === 'number' && Number.isFinite(window.resetSecs) && window.resetSecs >= 0) {
    return now + window.resetSecs * 1000
  }
  if (typeof window.resetsAt === 'string') {
    const parsed = Date.parse(window.resetsAt)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/**
 * Compute the resume time for one provider entry.
 *
 * A window counts as blocking when its remaining percentage is at or below
 * `exhaustedRemaining`. Every blocking window must reset before the account can
 * serve again, so the newest reset among them is the authoritative resume time.
 *
 * @param entry - one normalized quota entry.
 * @param options - `exhaustedRemaining` threshold and `now` epoch milliseconds.
 * @returns blocking windows, the resume instant, and the per-window delays.
 */
export function blockingReset(entry, options = {}) {
  const threshold = typeof options.exhaustedRemaining === 'number' ? options.exhaustedRemaining : 0
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const blocking = []
  for (const window of entry?.windows ?? []) {
    const remaining = window.remaining
    if (typeof remaining !== 'number') continue
    if (remaining > threshold) continue
    const at = resetMs(window, now)
    blocking.push({
      name: window.name,
      remaining,
      resetAtMs: at,
      waitMs: at === undefined ? undefined : Math.max(0, at - now),
    })
  }
  if (blocking.length === 0) return { blocking, resetAtMs: undefined, waitMs: undefined }
  const known = blocking.filter((window) => typeof window.resetAtMs === 'number')
  if (known.length !== blocking.length) {
    // A blocking window without a known reset means the account may stay
    // blocked past the newest known reset, so the wait stays unproven.
    return { blocking, resetAtMs: undefined, waitMs: undefined }
  }
  // A window that still reads exhausted while its reset already passed is a
  // stale snapshot; guessing "no wait" would resume straight into the limit.
  if (known.some((window) => window.resetAtMs <= now)) {
    return { blocking, resetAtMs: undefined, waitMs: undefined, stale: true }
  }
  const resetAtMs = Math.max(...known.map((window) => window.resetAtMs))
  return { blocking, resetAtMs, waitMs: Math.max(0, resetAtMs - now) }
}

/**
 * Choose the provider entry that explains a failure.
 * @param entries - normalized quota entries.
 * @param hints - provider id from the model id, and `last` marker preference.
 * @returns the matching entry, or undefined when nothing blocks.
 */
export function chooseBlockedEntry(entries, hints = {}) {
  const preferred = hints.provider
  if (preferred !== undefined) {
    const exact = entries.find((entry) => entry.provider === preferred)
    if (exact !== undefined) return exact
  }
  const last = entries.find((entry) => entry.last === true)
  if (last !== undefined) return last
  return undefined
}

/** Read `GET {baseURL}/v1/magpie/quotas` with a bounded timeout. */
export async function fetchMagpieQuotas(options = {}) {
  const baseURL = (typeof options.baseURL === 'string' && options.baseURL.length > 0
    ? options.baseURL
    : DEFAULT_BASE_URL).replace(/\/+$/, '')
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS
  const fetchImpl = typeof options.fetch === 'function' ? options.fetch : globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('magpie: no fetch implementation')
  const headers = { accept: 'application/json' }
  if (typeof options.apiKey === 'string' && options.apiKey.length > 0) {
    headers.authorization = `Bearer ${options.apiKey}`
  }
  const signal = options.signal !== undefined
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)
  const response = await fetchImpl(`${baseURL}/v1/magpie/quotas`, { headers, signal })
  if (!response.ok) throw new Error(`magpie: quotas responded ${response.status}`)
  const payload = await response.json()
  return { entries: normalizeQuotas(payload), baseURL }
}

/**
 * Compute the resume plan for one exact provider entry.
 * @param entries - normalized quota entries.
 * @param options - provider id, exhaustion threshold, and `now`.
 * @returns the blocking windows and reset delay, `{ blocking: [] }` when healthy,
 *   or undefined when the provider is unknown.
 */
export function resetForProvider(entries, options = {}) {
  const provider = options.provider
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  const entry = entries.find((candidate) => candidate.provider === provider)
  if (entry === undefined) return undefined
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const result = blockingReset(entry, { exhaustedRemaining: options.exhaustedRemaining, now })
  return {
    provider: entry.provider,
    providerName: entry.name,
    blocking: result.blocking,
    resetAtMs: result.resetAtMs,
    waitMs: result.waitMs,
    stale: result.stale === true,
  }
}

/**
 * Pick the blocking quota window for a provider, falling back to the provider
 * Magpie served last when the model id names no known provider.
 * @param entries - normalized quota entries.
 * @param options - provider hint, exhaustion threshold, and `now`.
 */
export function pickReset(entries, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const exact = resetForProvider(entries, {
    provider: options.providerHint,
    exhaustedRemaining: options.exhaustedRemaining,
    now,
  })
  if (exact !== undefined) return exact
  const entry = chooseBlockedEntry(entries, { provider: options.providerHint })
  if (entry === undefined) return undefined
  const blocking = blockingReset(entry, { exhaustedRemaining: options.exhaustedRemaining, now })
  return {
    provider: entry.provider,
    providerName: entry.name,
    blocking: blocking.blocking,
    resetAtMs: blocking.resetAtMs,
    waitMs: blocking.waitMs,
    stale: blocking.stale === true,
  }
}

/**
 * Resolve the resume delay for the failing route from Magpie's live quota.
 * @param agent - live agent whose model selection names the provider.
 * @param config - resolved plugin configuration.
 * @returns `{ waitMs, provider, windows }` when a blocking window is known.
 */
export async function resolveMagpieReset(agent, config) {
  const magpie = config?.magpie
  if (magpie === undefined || magpie.enabled === false) return undefined
  let selection
  try {
    selection = agent?.model?.current?.()
  } catch {
    selection = undefined
  }
  const modelId = typeof selection?.model === 'string' ? selection.model : undefined
  const providerHint = providerFromModel(modelId)
  const { entries } = await fetchMagpieQuotas({
    baseURL: magpie.baseURL,
    timeoutMs: magpie.timeoutMs,
    apiKey: magpie.apiKey,
    signal: magpie.signal,
    fetch: magpie.fetch,
  })
  const resolved = pickReset(entries, {
    providerHint,
    exhaustedRemaining: magpie.exhaustedRemaining,
    now: Date.now(),
  })
  if (resolved === undefined || resolved.blocking.length === 0) return undefined
  return {
    provider: resolved.provider,
    providerName: resolved.providerName,
    modelId,
    windows: resolved.blocking,
    waitMs: resolved.waitMs,
    resetAtMs: resolved.resetAtMs,
  }
}

/**
 * Normalize the gateway's quota history payload.
 * @param payload - raw `{ data: [...] }` body of `/v1/magpie/quotas/history`.
 * @returns `{ provider, lines: [{ name, points: [{ at, left, resetsAt }] }] }` entries.
 */
export function normalizeHistory(payload) {
  const list = Array.isArray(payload?.data) ? payload.data : []
  const entries = []
  for (const record of list) {
    if (record === null || typeof record !== 'object') continue
    const lines = []
    for (const line of Array.isArray(record.lines) ? record.lines : []) {
      const name = typeof line?.name === 'string' ? line.name : 'window'
      const points = []
      for (const point of Array.isArray(line?.points) ? line.points : []) {
        if (typeof point?.at !== 'string') continue
        const at = Date.parse(point.at)
        if (!Number.isFinite(at)) continue
        points.push({
          at,
          left: typeof point.left === 'number' ? point.left : undefined,
          resetsAt: typeof point.resetsAt === 'string' ? Date.parse(point.resetsAt) : undefined,
        })
      }
      points.sort((left, right) => left.at - right.at)
      lines.push({ name, points })
    }
    if (lines.length === 0) continue
    entries.push({
      provider: typeof record.provider === 'string' ? record.provider : undefined,
      lines,
    })
  }
  return entries
}

/**
 * Estimate how fast one quota line is being consumed and when it runs out.
 * Only points from the window currently in force are used, so a reset does not
 * produce a bogus negative burn rate.
 * @param line - one history line from {@link normalizeHistory}.
 * @param options - `now` (ms) and the look-back window (default 3 hours).
 * @returns `{ perHour, exhaustInMs }` or undefined when the samples cannot support it.
 */
export function estimateBurn(line, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const lookBackMs = typeof options.lookBackMs === 'number' ? options.lookBackMs : 3 * 60 * 60 * 1000
  const points = Array.isArray(line?.points) ? line.points : []
  const measured = points.filter((point) => typeof point.left === 'number' && point.at <= now)
  if (measured.length < 2) return undefined
  const latest = measured[measured.length - 1]
  const currentReset = latest.resetsAt
  const sameWindow = measured.filter((point) => (
    currentReset === undefined ? true : point.resetsAt === currentReset
  )).filter((point) => now - point.at <= lookBackMs)
  const series = sameWindow.length >= 2 ? sameWindow : measured.slice(-4)
  if (series.length < 2) return undefined
  const first = series[0]
  const last = series[series.length - 1]
  const hours = (last.at - first.at) / 3600_000
  if (hours < 5 / 60) return undefined
  const drop = first.left - last.left
  if (drop <= 0) return undefined
  const perHour = drop / hours
  if (!Number.isFinite(perHour) || perHour <= 0) return undefined
  return {
    perHour,
    samples: series.length,
    from: first.at,
    to: last.at,
    exhaustInMs: Math.round((last.left / perHour) * 3600_000),
  }
}

/**
 * Read the gateway's quota history.
 * @param options - base URL, timeout, optional API key/provider filter, fetch and signal.
 * @returns normalized history entries.
 */
export async function fetchMagpieHistory(options = {}) {
  const baseURL = typeof options.baseURL === 'string' && options.baseURL.length > 0
    ? options.baseURL.replace(/\/+$/, '')
    : 'http://127.0.0.1:3425'
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : 2500
  const query = typeof options.provider === 'string' && options.provider.length > 0
    ? `?provider=${encodeURIComponent(options.provider)}`
    : ''
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const signal = typeof options.signal === 'object' && options.signal !== null
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal
  try {
    const headers = { accept: 'application/json' }
    if (typeof options.apiKey === 'string' && options.apiKey.length > 0) {
      headers.authorization = `Bearer ${options.apiKey}`
    }
    const response = await (options.fetch ?? globalThis.fetch)(`${baseURL}/v1/magpie/quotas/history${query}`, { headers, signal })
    if (!response.ok) {
      throw new Error(`magpie quota history responded ${response.status}`)
    }
    return normalizeHistory(await response.json())
  } finally {
    clearTimeout(timer)
  }
}
