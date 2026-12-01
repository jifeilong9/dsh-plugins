// Bottom usage pill for the model route the current Session selected.
//
// The Host half serves the same Magpie snapshot the `magpie_quota` tool renders
// at /magpie-quota/status.json; this module polls it and shows the windows of
// the provider that owns the Session's selected model (for example
// `opencode-go/deepseek-v4.1-flash` → provider `opencode-go`).
window.__ModuleLoader__.load({
  id: 'dsh-magpie-quota-resume',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const POLL_MS = 30_000
    /** Build stamp surfaced as a data attribute, so a screenshot shows which
        client revision a page is actually running. */
    const BUILD = '1.4.4'
    const STATUS_PATH = 'magpie-quota/status.json'

    const PILL_CSS = `
      .magpie-quota-pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        box-sizing: border-box;
        flex: 0 0 auto;
        max-width: 100%;
        padding: 1px 8px;
        border-radius: var(--dsw-radius-sm, 6px);
        color: var(--dsw-alias-label-secondary);
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
        font-variant-numeric: tabular-nums;
        line-height: 20px;
        white-space: nowrap;
      }
      .magpie-quota-pill__dot {
        width: 6px;
        height: 6px;
        flex: none;
        border-radius: 50%;
      }
      .magpie-quota-pill__readings {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .magpie-quota-pill__provider {
        color: var(--dsw-alias-label-secondary);
        opacity: 0.72;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .magpie-quota-pill[role='button'] {
        cursor: pointer;
      }
      .magpie-quota-pill[role='button']:hover,
      .magpie-quota-pill[role='button']:focus-visible {
        color: var(--dsw-alias-label-primary);
        outline: none;
      }
      .magpie-quota-pill--open {
        flex-direction: column;
        align-items: flex-start;
        gap: 1px;
        white-space: normal;
        text-align: left;
      }
      .magpie-quota-pill__detail {
        display: block;
        color: var(--dsw-alias-label-secondary);
        opacity: 0.86;
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 2px);
        line-height: 1.4;
        font-variant-numeric: tabular-nums;
      }
      .magpie-quota-pill__resume {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .magpie-quota-pill__cancel {
        padding: 0 6px;
        border: 1px solid var(--dsw-alias-border-secondary, rgba(128, 128, 128, 0.4));
        border-radius: 4px;
        background: transparent;
        color: inherit;
        font: inherit;
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 2px);
        line-height: 1.5;
        cursor: pointer;
      }
      .magpie-quota-pill__cancel:hover:not(:disabled) {
        background: var(--dsw-alias-fill-secondary, rgba(128, 128, 128, 0.16));
      }
      .magpie-quota-pill__cancel:disabled {
        opacity: 0.5;
        cursor: default;
      }
      .magpie-quota-pill__error {
        color: var(--dsw-alias-state-error-primary, #d9534f);
      }
      .magpie-quota-pill__head {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        max-width: 100%;
      }

      /* The dock is NOT a flex container: it is a plain block (width: calc(100%
         - side clearances), padding: 0 var(--dsh-composer-dock-inset)) whose slot
         entries are inline-level boxes. They therefore wrap like text and align
         on the line's text baseline. An inline-flex entry whose first child is an
         icon — the context meter's ring — puts that icon's bottom edge on the
         baseline, which is why the meter hung a few pixels below the neighbouring
         reading. Aligning on box middles removes the offset in inline layout. */
      [data-composer-dock] > * {
        vertical-align: middle;
      }

      /* Phone width: the dock wraps on overflow, so the four readings settle on
         two lines instead of one crushed line. The provider name is redundant
         there (the composer already shows the model), so dropping it leaves the
         quota reading short enough to sit beside the context meter. */
      @media (max-width: 700px) {
        /* Take over the line layout on a phone: flex gives every reading its
           intrinsic width, an honest seam and true centring, so the two shipped
           readings share the first line and the quota reading keeps the second
           one. align-items also replaces the baseline alignment that pushed the
           context meter down. */
        [data-composer-dock] {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: center;
          column-gap: 4px;
          row-gap: 2px;
        }
        [data-composer-dock] > * {
          flex: 0 0 auto;
        }
        [data-composer-dock] [data-composer-stat] {
          font-size: 11px;
          letter-spacing: -0.2px;
        }
        /* The shipped reading pill carries 8px of padding on each side. Two of
           them is 32px of invisible width — enough to miss the card width by a
           pixel or two, which is why the two readings each took a line even
           though the dock looked half empty (the slack is symmetric centring,
           not free room). Trimming the padding and the icon seam buys the line
           without dropping any of the readings. */
        [data-composer-dock] [data-composer-stat] > :is(button, span) {
          gap: 4px;
          padding-inline: 3px;
        }
        [data-composer-dock] [data-composer-stat] svg {
          width: 12px;
          height: 12px;
        }
        /* Equalise the context meter with the reading pills: same 11 px / 20 px
           text metrics and a tighter side padding, so its percentage shares the
           quota line's text centre instead of hanging below it. */
        [data-composer-dock] > span:not([data-composer-stat]) > button {
          font-size: 11px;
          line-height: 20px;
          padding-inline: 4px;
        }
        .magpie-quota-pill__provider {
          display: none;
        }
        .magpie-quota-pill {
          max-width: 100%;
          padding: 1px 2px;
          font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 2px);
        }
      }
    `

    /** Poll only while the Session is running or has a failed turn: those are
        the only windows in which the Host's schedule can change. An idle
        Session keeps no timer at all — its strip, if any, just counts down
        from the reading it already has. */
    const BANNER_POLL_MS = 5_000

    const BANNER_CSS = `
      .magpie-quota-banner {
        display: flex;
        align-items: center;
        gap: 6px;
        box-sizing: border-box;
        /* Same box as the composer card, so the strip lines up with the card's
           edges (the card is centred inside --dsh-composer-side-clearance and
           capped by --dsh-composer-card-max-width). */
        width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px));
        max-width: var(--dsh-composer-card-max-width, 952px);
        margin: 0 auto 2px;
        padding: 3px 8px;
        border: 1px solid var(--dsw-alias-state-warn-border, rgba(217, 160, 33, 0.26));
        border-radius: var(--dsw-radius-md, 8px);
        background: var(--dsw-alias-state-warn-surface, rgba(217, 160, 33, 0.06));
        color: var(--dsw-alias-state-warn-primary, #a9791a);
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 2px);
        line-height: 16px;
        font-variant-numeric: tabular-nums;
      }
      .magpie-quota-banner__icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: none;
        box-sizing: border-box;
        width: 11px;
        height: 11px;
        border: 1px solid currentColor;
        border-radius: 50%;
        font-size: 7px;
        font-weight: 700;
        line-height: 8px;
        opacity: 0.9;
      }
      .magpie-quota-banner__title {
        flex: none;
        font-weight: 600;
        color: inherit;
      }
      .magpie-quota-banner__text {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--dsw-alias-label-secondary, inherit);
      }
      .magpie-quota-banner__action {
        flex: none;
        margin-left: auto;
        padding: 0 6px;
        border: 1px solid currentColor;
        border-radius: var(--dsw-radius-sm, 4px);
        background: transparent;
        color: inherit;
        font: inherit;
        line-height: 14px;
        cursor: pointer;
        opacity: 0.7;
        transition: opacity 120ms ease, background-color 120ms ease;
      }
      .magpie-quota-banner__action:hover:not(:disabled),
      .magpie-quota-banner__action:focus-visible {
        opacity: 1;
        background: rgba(217, 160, 33, 0.12);
      }
      .magpie-quota-banner__action:disabled {
        opacity: 0.4;
        cursor: default;
      }
    `

    /** Provider label a resume title carries (`… · <who> · <label> @ …`). */
    function providerOfTitle(title) {
      if (typeof title !== 'string') return undefined
      const parts = title.split(' · ')
      if (parts.length < 3) return undefined
      const raw = parts[2].replace(/ @ \d\d:\d\d.*$/, '').replace(/（第 \d+ 次探测）$/, '').trim()
      return raw.length === 0 ? undefined : raw
    }

    /** `15:24:12` local clock, so the reset margin is visible at a glance. */
    function clockSecondsFor(iso) {
      if (typeof iso !== 'string' || iso.length === 0) return ''
      const at = new Date(iso)
      if (Number.isNaN(at.getTime())) return ''
      const two = (value) => String(value).padStart(2, '0')
      return `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`
    }

    /** Countdown wording the banner shows: `1 天 2 小时`, `3 分钟`, `不到 1 分钟`. */
    function remainingText(seconds) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return ''
      if (seconds <= 30) return '不到 1 分钟'
      if (seconds < 3_600) return `${Math.ceil(seconds / 60)} 分钟`
      if (seconds < 86_400) {
        const hours = Math.floor(seconds / 3_600)
        const minutes = Math.floor((seconds % 3_600) / 60)
        return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`
      }
      const days = Math.floor(seconds / 86_400)
      const hours = Math.floor((seconds % 86_400) / 3_600)
      return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`
    }

    /**
     * Warning strip above the composer: the quota is spent, the Host will
     * resume this Session by itself, and the Session owner can call it off.
     * Reads the same Session-scoped status route as the pill.
     */
    /** Stand-in for the Session store hook when the renderer passes none. */
    function useNoSessionStore() {
      return undefined
    }

    function ResumeBanner(props) {
      const sessionId = typeof props.sessionId === 'string' && props.sessionId.length > 0 ? props.sessionId : undefined
      // The list is a `session`-scoped slot, so the renderer hands it the
      // Session store. The two moments the Host's schedule can change are a
      // failed turn and the end of a turn, and polling alone lags behind them.
      const useSession = typeof props.useSession === 'function' ? props.useSession : useNoSessionStore
      const running = useSession((state) => (state === undefined || state === null ? undefined : state.running))
      const promptError = useSession((state) => (state === undefined || state === null ? undefined : state.promptError))
      const hasFailure = promptError !== undefined && promptError !== null
      const [snapshot, setSnapshot] = React.useState(null)
      const [fetchedAt, setFetchedAt] = React.useState(0)
      const [now, setNow] = React.useState(Date.now())
      const [cancelling, setCancelling] = React.useState(false)
      const [cancelError, setCancelError] = React.useState(undefined)
      const resumes = snapshot !== null && typeof snapshot === 'object' && Array.isArray(snapshot.resumes)
        ? snapshot.resumes
        : []
      const hasResume = resumes.length > 0

      const statusUrl = () => {
        try {
          const next = new URL(STATUS_PATH, document.baseURI)
          if (sessionId !== undefined) next.searchParams.set('session', sessionId)
          return next.toString()
        } catch {
          return STATUS_PATH
        }
      }

      React.useEffect(() => {
        let alive = true
        const load = async () => {
          try {
            const response = await fetch(statusUrl(), { headers: { accept: 'application/json' }, cache: 'no-store' })
            if (!response.ok) throw new Error(String(response.status))
            const value = await response.json()
            if (!alive) return
            setSnapshot(value)
            setFetchedAt(Date.now())
          } catch {
            // Keep the last reading; the pill reports the outage.
          }
        }
        // Coming back to the window is the moment a stale strip is most visible.
        const refresh = () => {
          const visibility = document.visibilityState
          if (visibility !== undefined && visibility !== 'visible') return
          void load()
        }
        const listens = typeof document.addEventListener === 'function'
        void load()
        // Only a running turn or a failed one can make the Host write or drop a
        // schedule, so an idle Session needs no timer at all: the effect re-runs
        // (and refetches once) the moment either flag changes.
        const polling = running === true || hasFailure
        const timer = polling ? setInterval(load, BANNER_POLL_MS) : undefined
        if (listens) document.addEventListener('visibilitychange', refresh)
        if (typeof window.addEventListener === 'function') window.addEventListener('focus', refresh)
        return () => {
          alive = false
          if (timer !== undefined) clearInterval(timer)
          if (listens) document.removeEventListener('visibilitychange', refresh)
          if (typeof window.removeEventListener === 'function') window.removeEventListener('focus', refresh)
        }
      }, [sessionId, hasFailure, running])

      React.useEffect(() => {
        if (!hasResume) return undefined
        const tick = setInterval(() => setNow(Date.now()), 1_000)
        return () => clearInterval(tick)
      }, [hasResume])

      if (!hasResume) return null
      const item = resumes[0]
      const total = typeof item?.inSeconds === 'number' ? item.inSeconds : undefined
      const drift = fetchedAt > 0 ? Math.max(0, Math.round((now - fetchedAt) / 1_000)) : 0
      const remaining = total === undefined ? undefined : Math.max(0, total - drift)
      const probing = typeof item?.probes === 'number' && item.probes > 0
      const when = (clockSecondsFor(item?.resumeAt) || '稍后') + (probing ? ' 重新探测额度' : ' 自动继续')
      const left = remainingText(remaining)
      const provider = typeof item?.provider === 'string' && item.provider.length > 0
        ? item.provider
        : (providerOfTitle(item?.title) ?? '模型额度')
      const extra = resumes.length > 1 ? ` · 另有 ${resumes.length - 1} 条` : ''

      const cancel = async () => {
        setCancelling(true)
        try {
          const response = await fetch(statusUrl(), {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(sessionId === undefined ? { taskId: item.taskId } : { taskId: item.taskId, sessionId }),
          })
          const value = await response.json()
          if (!response.ok) throw new Error(typeof value?.error === 'string' ? value.error : String(response.status))
          setSnapshot((previous) => (previous === null
            ? previous
            : { ...previous, resumes: Array.isArray(value?.resumes) ? value.resumes : [] }))
          setCancelError(undefined)
        } catch (error) {
          setCancelError(String(error?.message ?? error))
        } finally {
          setCancelling(false)
        }
      }

      return h(React.Fragment, null,
        h('style', { key: 'magpie-quota-banner-css' }, BANNER_CSS),
        h('div', {
          key: 'magpie-quota-banner',
          className: 'magpie-quota-banner',
          role: 'status',
          'data-quota-build': BUILD,
        },
        h('span', { className: 'magpie-quota-banner__icon', 'aria-hidden': 'true' }, '!'),
        h('span', { className: 'magpie-quota-banner__title' }, `${provider} 额度已用尽`),
        h('span', { className: 'magpie-quota-banner__text' },
          when + (left.length > 0 ? `（还剩 ${left}）` : '') + extra),
        cancelError === undefined
          ? null
          : h('span', { className: 'magpie-quota-banner__text' }, '取消失败: ' + cancelError),
        h('button', {
          type: 'button',
          className: 'magpie-quota-banner__action',
          disabled: cancelling,
          onClick: () => {
            void cancel()
          },
        }, cancelling ? '取消中' : '取消自动续行')))
    }

    /** Provider id owning a Magpie-routed model id, or undefined. */
    function providerIdFor(modelId) {
      if (typeof modelId !== 'string') return undefined
      const slash = modelId.indexOf('/')
      if (slash <= 0) return undefined
      return modelId.slice(0, slash)
    }

    /** Compact window name: `5 hours` → `5h`, `7 days` → `7d`, `MCP · Month` → `MCP 月`. */
    function compactWindowName(name) {
      if (typeof name !== 'string' || name.length === 0) return '窗口'
      const hours = /^(\d+)\s*hour/i.exec(name)
      if (hours !== null) return `${hours[1]}h`
      const days = /^(\d+)\s*day/i.exec(name)
      if (days !== null) return `${days[1]}d`
      const month = /^(\d+)\s*month/i.exec(name)
      if (month !== null) return `${month[1]}mo`
      if (/month/i.test(name)) return /mcp/i.test(name) ? 'MCP 月' : '月'
      if (/image/i.test(name)) return '图片'
      return name
    }

    /** Green, amber, red tone for one remaining percentage. */
    function toneFor(remaining) {
      if (remaining <= 10) return 'var(--dsw-alias-state-error-primary, #d9534f)'
      if (remaining <= 30) return 'var(--dsw-alias-state-warn-primary, #d9a021)'
      return 'var(--dsw-alias-state-success-primary, #3aa76d)'
    }

    /** `12:53` local clock for one reset timestamp. */
    function clockFor(iso) {
      if (typeof iso !== 'string') return ''
      const at = Date.parse(iso)
      if (!Number.isFinite(at)) return ''
      try {
        return new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
      } catch {
        return ''
      }
    }

    /** Percentage for display: one decimal for fractions, whole numbers stay compact. */
    function formatPercent(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '?'
      return Number.isInteger(value) ? String(value) : value.toFixed(1)
    }

    /** Human duration for a reset countdown. */
    function durationFor(seconds) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return ''
      if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} 分钟`
      if (seconds < 86_400) return `${Math.round(seconds / 3600)} 小时`
      return `${Math.round(seconds / 86_400)} 天`
    }

    /** One provider entry from the Host snapshot, matched to the selected model. */
    function entryFor(snapshot, providerId) {
      if (snapshot === null || typeof snapshot !== 'object') return undefined
      if (!Array.isArray(snapshot.providers)) return undefined
      return snapshot.providers.find((candidate) => candidate !== null
        && typeof candidate === 'object'
        && candidate.provider === providerId)
    }

    /** A tab that was open across a plugin upgrade keeps the old client module
        (and thus the old CSS). Once the Host reports a different build, reload
        once so the shipped pill really is the one on screen. */
    function nudgeReload(expected) {
      try {
        if (typeof window === 'undefined') return
        const key = 'magpie-quota-reload-at'
        const last = Number(window.sessionStorage?.getItem(key) ?? '0')
        if (Number.isFinite(last) && Date.now() - last < 600_000) return
        window.sessionStorage?.setItem(key, String(Date.now()))
        if (document.visibilityState === 'hidden') return
        console.info(`magpie-quota: page runs ${BUILD}, host serves ${expected}; reloading`)
        // A plain reload can be answered from the WebView document cache (the
        // boot page carries no cache-control header), which would hand back the
        // same stale client half. Navigating to a build-stamped URL is a
        // different cache key, so the shell and this module are both re-fetched.
        try {
          const next = new URL(window.location.href)
          next.searchParams.set('b', String(expected))
          window.location.replace(next.toString())
        } catch {
          window.location.reload()
        }
      } catch {
        // Reloading is a convenience; never break the pill over it.
      }
    }

    /** Last provider Magpie served, used when the selected model carries no
        `provider/` prefix (a desktop page must never lose the reading). */
    function routedEntry(snapshot) {
      if (snapshot === null || typeof snapshot !== 'object') return undefined
      if (!Array.isArray(snapshot.providers)) return undefined
      const isEntry = (candidate) => candidate !== null && typeof candidate === 'object'
      return snapshot.providers.find((candidate) => isEntry(candidate) && candidate.last === true)
        ?? snapshot.providers.find((candidate) => isEntry(candidate))
    }

    let reportedAt = 0
    let reportedWhat = ''
    /** Tell the Host why the pill is hiding, at most once per half minute, so a
        `clients` report answers "where did the reading go" without a console. */
    function reportPillState(state, providerId, sessionId) {
      try {
        const key = `${state}|${providerId ?? ''}|${sessionId ?? ''}`
        if (reportedWhat === key && Date.now() - reportedAt < 30_000) return
        reportedWhat = key
        reportedAt = Date.now()
        const url = new URL(STATUS_PATH, document.baseURI)
        url.searchParams.set('build', BUILD)
        url.searchParams.set('vp', String(window.innerWidth))
        if (sessionId !== undefined) url.searchParams.set('session', sessionId)
        url.searchParams.set('why', state)
        if (typeof providerId === 'string') url.searchParams.set('provider', providerId)
        void fetch(url.toString(), { cache: 'no-store' }).catch(() => {})
      } catch {
        // Diagnostics only.
      }
    }

    function QuotaPill(props) {
      const useProjection = props.useProjection
      // The dock is a `session`-scoped slot, so the renderer hands this entry the
      // bound Session identity: the pill can ask for its own Session's resume
      // tasks instead of every Session's.
      const sessionId = typeof props.sessionId === 'string' && props.sessionId.length > 0
        ? props.sessionId
        : undefined
      const selection = typeof useProjection === 'function'
        ? useProjection('modelSelection', (value) => (
          value === undefined || value === null ? null : value.next ?? value.lastUsed ?? null
        ))
        : null
      const modelId = selection === null || selection === undefined ? undefined : selection.model
      const providerId = providerIdFor(modelId)
      const sessionStats = typeof useProjection === 'function' ? useProjection('sessionStats') : undefined
      const tokenUsage = typeof useProjection === 'function' ? useProjection('tokenUsage') : undefined
      const [snapshot, setSnapshot] = React.useState(null)
      const [unavailable, setUnavailable] = React.useState(false)
      const [expanded, setExpanded] = React.useState(false)
      const [cancelling, setCancelling] = React.useState(false)
      const [cancelError, setCancelError] = React.useState(undefined)

      React.useEffect(() => {
        let alive = true
        let timer
        const pollUrl = () => {
          try {
            const url = new URL(STATUS_PATH, document.baseURI)
            url.searchParams.set('build', BUILD)
            url.searchParams.set('vp', String(window.innerWidth))
            if (sessionId !== undefined) url.searchParams.set('session', sessionId)
            return url.toString()
          } catch {
            return STATUS_PATH
          }
        }
        const load = async () => {
          try {
            const response = await fetch(pollUrl(), { headers: { accept: 'application/json' }, cache: 'no-store' })
            if (!response.ok) throw new Error(`status ${response.status}`)
            const value = await response.json()
            if (!alive) return
            setSnapshot(value)
            setUnavailable(false)
            if (typeof value.clientBuild === 'string' && value.clientBuild !== BUILD) nudgeReload(value.clientBuild)
          } catch {
            if (alive) setUnavailable(true)
          }
        }
        void load()
        timer = setInterval(load, POLL_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [sessionId, providerId])

      if (unavailable) {
        reportPillState('unavailable', providerId, sessionId)
        return null
      }
      const resumes = snapshot !== null && typeof snapshot === 'object' && Array.isArray(snapshot.resumes)
        ? snapshot.resumes
        : []
      const resolved = entryFor(snapshot, providerId) ?? routedEntry(snapshot)
      // The dock line stays a pure quota reading: a pending resume is a detail
      // of this Session, so it lives in the expanded body and the tooltip.
      const entry = resolved
      if (entry === undefined) {
        reportPillState('no-entry', providerId, sessionId)
        return null
      }
      const windows = Array.isArray(entry.windows)
        ? entry.windows.filter((window) => window !== null && typeof window === 'object' && typeof window.remaining === 'number')
        : []
      const hasWindows = windows.length > 0
      if (!hasWindows) reportPillState('no-windows', providerId, sessionId)

      // Real-time readings the shipped Activity/Usage pills publish: decode speed
      // from the session-stats projection and cache hit from the token meter.
      const tokensPerSecond = sessionStats !== undefined
        && typeof sessionStats.decodeMs === 'number' && sessionStats.decodeMs > 0
        && typeof sessionStats.decodeTokens === 'number' && sessionStats.decodeTokens > 0
        ? (sessionStats.decodeTokens / (sessionStats.decodeMs / 1000)).toFixed(1)
        : undefined
      const billedInput = tokenUsage === undefined
        ? undefined
        : (typeof tokenUsage.uncachedInputTokens === 'number' ? tokenUsage.uncachedInputTokens : 0)
          + (typeof tokenUsage.cacheReadTokens === 'number' ? tokenUsage.cacheReadTokens : 0)
          + (typeof tokenUsage.cacheWriteTokens === 'number' ? tokenUsage.cacheWriteTokens : 0)
      const cacheHit = billedInput !== undefined && billedInput > 0 && typeof tokenUsage.cacheReadTokens === 'number'
        ? Math.round((tokenUsage.cacheReadTokens / billedInput) * 100)
        : undefined
      const outputTokens = tokenUsage === undefined || typeof tokenUsage.outputTokens !== 'number'
        ? undefined
        : tokenUsage.outputTokens
      // When the gateway cannot read the upstream usage it reports an error and
      // no windows; the Host then replays the last read that had numbers. Show
      // that (marked stale) rather than dropping the pill.
      const readings = hasWindows
        ? windows.map((window) => `${compactWindowName(window.name)} ${formatPercent(window.remaining)}%`).join(' · ')
        : (typeof entry.error === 'string' ? '额度读取失败' : '暂无额度数据')
      const details = windows.map((window) => {
        const reset = clockFor(window.resetAt)
        const countdown = durationFor(window.resetInSeconds)
        const resetText = reset.length > 0
          ? ` · ${reset} 重置${countdown.length > 0 ? `（${countdown}后）` : ''}`
          : ''
        const runway = typeof window.exhaustInSeconds === 'number'
          ? ` · 约 ${durationFor(window.exhaustInSeconds)}后用尽${window.exhaustsBeforeReset === true ? '（撑不到重置）' : ''}`
          : ''
        return `${window.name}: 剩 ${formatPercent(window.remaining)}%${resetText}${runway}`
      })
      if (entry.stale === true && typeof entry.staleAt === 'string') {
        details.unshift(`显示 ${clockFor(entry.staleAt) || entry.staleAt} 的旧读数（Magpie 暂时读不到上游用量）`)
      }
      if (typeof entry.error === 'string') details.push(`Magpie: ${entry.error.slice(0, 160)}`)
      if (tokensPerSecond !== undefined) details.push(`速度: ${tokensPerSecond} tok/s`)
      if (cacheHit !== undefined) details.push(`缓存命中: ${cacheHit}%`)
      if (outputTokens !== undefined) details.push(`输出 token: ${outputTokens}`)
      const tooltip = [`${entry.name ?? providerId}${entry.last === true ? '（当前路由）' : ''}`, ...details].join('\n')
      const worst = windows.reduce((minimum, window) => Math.min(minimum, window.remaining), 100)
      const tone = hasWindows ? toneFor(worst) : 'var(--dsw-alias-state-warn-primary, #d9a021)'

      const resumeText = (item) => {
        const at = item !== null && typeof item === 'object' && typeof item.resumeAt === 'string'
          ? clockFor(item.resumeAt)
          : ''
        const left = item !== null && typeof item === 'object' ? durationFor(item.inSeconds) : ''
        return at + (left.length > 0 ? '（' + left + '后）' : '')
      }
      const cancelResume = async (taskId) => {
        setCancelling(true)
        try {
          const response = await fetch(new URL(STATUS_PATH, document.baseURI).toString(), {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ taskId, sessionId }),
          })
          const value = await response.json()
          if (!response.ok) {
            throw new Error(typeof value?.error === 'string' ? value.error : 'status ' + response.status)
          }
          if (Array.isArray(value?.resumes)) {
            setSnapshot((previous) => (previous === null ? previous : { ...previous, resumes: value.resumes }))
          }
          setCancelError(undefined)
        } catch (error) {
          setCancelError(String(error?.message ?? error))
        } finally {
          setCancelling(false)
        }
      }
      const toggle = () => setExpanded((value) => !value)
      // The compact line stays exactly what it was; the resume reminder rides
      // in the hover tooltip so it never widens the dock.
      const tooltipWithResume = resumes.length === 0
        ? tooltip
        : tooltip + '\n' + resumes.map((item) => '自动续行 ' + resumeText(item)).join('\n')
      const head = h('span', { key: 'head', className: 'magpie-quota-pill__head' },
        h('span', { className: 'magpie-quota-pill__dot', style: { background: tone } }),
        h('span', { className: 'magpie-quota-pill__provider' }, entry.name ?? providerId),
        h('span', { className: 'magpie-quota-pill__readings' }, readings))

      // Hover tooltips are unreachable on a phone, so a tap toggles the same
      // readings as an inline detail column.
      return h(React.Fragment, null,
        h('style', { key: 'quota-resume-css' }, PILL_CSS),
        h('div', {
          key: 'magpie-quota-pill',
          className: expanded ? 'magpie-quota-pill magpie-quota-pill--open' : 'magpie-quota-pill',
          'data-quota-build': BUILD,
          title: expanded ? undefined : tooltipWithResume,
          role: 'button',
          tabIndex: 0,
          'aria-expanded': expanded,
          'aria-label': `${entry.name ?? providerId} 用量`,
          onClick: toggle,
          onKeyDown: (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            toggle()
          },
        },
        head,
        expanded
          ? details.map((line, index) => h('span', {
            key: `detail-${index}`,
            className: 'magpie-quota-pill__detail',
          }, line))
          : null,
        expanded && sessionId !== undefined && resumes.length > 0
          ? resumes.map((item, index) => h('span', {
            key: `resume-${index}`,
            className: 'magpie-quota-pill__detail magpie-quota-pill__resume',
          },
          h('span', null, '自动续行 ' + resumeText(item)),
          h('button', {
            type: 'button',
            className: 'magpie-quota-pill__cancel',
            disabled: cancelling,
            onClick: (event) => {
              event.stopPropagation()
              void cancelResume(item.taskId)
            },
          }, cancelling ? '取消中' : '取消')))
          : null,
        expanded && cancelError !== undefined
          ? h('span', { key: 'cancel-error', className: 'magpie-quota-pill__detail magpie-quota-pill__error' },
            '取消失败: ' + cancelError)
          : null))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'magpie-quota-usage',
          order: 2,
          label: () => 'Model quota',
        }, QuotaPill))
        // Full-width entries above the composer card: the amber auto-resume
        // strip T3 Code shows when a usage limit is spent.
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'magpie-quota-resume-banner',
          order: 1,
          label: () => 'Auto resume',
        }, ResumeBanner))
      },
    }
  },
})
