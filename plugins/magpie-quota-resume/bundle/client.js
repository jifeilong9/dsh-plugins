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
    const BUILD = '1.3.0'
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
    function reportPillState(state, providerId) {
      try {
        const key = `${state}|${providerId ?? ''}`
        if (reportedWhat === key && Date.now() - reportedAt < 30_000) return
        reportedWhat = key
        reportedAt = Date.now()
        const url = new URL(STATUS_PATH, document.baseURI)
        url.searchParams.set('build', BUILD)
        url.searchParams.set('vp', String(window.innerWidth))
        url.searchParams.set('why', state)
        if (typeof providerId === 'string') url.searchParams.set('provider', providerId)
        void fetch(url.toString(), { cache: 'no-store' }).catch(() => {})
      } catch {
        // Diagnostics only.
      }
    }

    function QuotaPill(props) {
      const useProjection = props.useProjection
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

      React.useEffect(() => {
        let alive = true
        let timer
        const pollUrl = () => {
          try {
            const url = new URL(STATUS_PATH, document.baseURI)
            url.searchParams.set('build', BUILD)
            url.searchParams.set('vp', String(window.innerWidth))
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
      }, [])

      if (unavailable) {
        reportPillState('unavailable', providerId)
        return null
      }
      const entry = entryFor(snapshot, providerId) ?? routedEntry(snapshot)
      if (entry === undefined) {
        reportPillState('no-entry', providerId)
        return null
      }
      const windows = Array.isArray(entry.windows)
        ? entry.windows.filter((window) => window !== null && typeof window === 'object' && typeof window.remaining === 'number')
        : []
      const hasWindows = windows.length > 0
      if (!hasWindows) reportPillState('no-windows', providerId)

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
        ? windows.map((window) => `${compactWindowName(window.name)} ${window.remaining}%`).join(' · ')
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
        return `${window.name}: 剩 ${window.remaining}%${resetText}${runway}`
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

      const toggle = () => setExpanded((value) => !value)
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
          title: expanded ? undefined : tooltip,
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
      },
    }
  },
})
