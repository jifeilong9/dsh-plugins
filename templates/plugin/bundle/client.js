// __TITLE__ — client (browser) half.
//
// DSH boots every installed bundle's client module itself, so this file is NOT
// an npm module: it registers a factory with the page's module loader and the
// loader hands it a `require` for the shared bundles the page already has.
// `require('react')` is the only runtime you should need; there is no JSX and no
// build step, hence `React.createElement` aliased to `h`.
window.__ModuleLoader__.load({
  id: '__PKG__',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Bump together with package.json: the page reports it so the Host can
        tell a stale tab (still running the previous module) from a fresh one. */
    const BUILD = '0.1.0'
    const STATUS_PATH = '__SLUG__/status.json'
    const POLL_MS = 30_000

    // Scoped styles: a slot gets no class namespace of its own, so prefix every
    // selector with your plugin id. Theme tokens (--dsw-alias-*) follow the
    // user's theme; the calc() fallbacks keep the pill sane if a token moves.
    const CSS = `
      .__SLUG__-pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        max-width: 100%;
        padding: 1px 8px;
        border: none;
        border-radius: var(--dsw-radius-sm, 6px);
        background: transparent;
        color: var(--dsw-alias-label-tertiary);
        font: inherit;
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
        line-height: 20px;
        white-space: nowrap;
        cursor: pointer;
      }
      .__SLUG__-pill:hover {
        background: var(--dsw-alias-interactive-bg-hover);
        color: var(--dsw-alias-label-secondary);
      }
      @media (max-width: 700px) {
        .__SLUG__-pill { font-size: 11px; }
      }
    `

    function Pill() {
      const [status, setStatus] = React.useState(null)

      React.useEffect(() => {
        let alive = true
        const load = async () => {
          try {
            const response = await fetch(new URL(STATUS_PATH, document.baseURI).toString(), {
              headers: { accept: 'application/json' },
              // The Host answers no-store; 'no-store' keeps the WebView honest.
              cache: 'no-store',
            })
            if (!response.ok) throw new Error(`status ${response.status}`)
            const value = await response.json()
            if (alive) setStatus(value)
          } catch {
            if (alive) setStatus('unavailable')
          }
        }
        void load()
        const timer = setInterval(load, POLL_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])

      // Render nothing until the first answer: an empty pill is better than a
      // flickering one, and the Host may not even be reachable yet.
      if (status === null) return null
      const text = status === 'unavailable' ? '状态不可用' : status.message

      return h(React.Fragment, null,
        h('style', { key: '__SLUG__-css' }, CSS),
        h('button', {
          key: '__SLUG__-pill',
          type: 'button',
          className: '__SLUG__-pill',
          title: status === 'unavailable' ? 'Host 没有响应' : `读取时间 ${status.at}`,
          'data-plugin-build': BUILD,
          onClick: () => { void fetch(new URL(STATUS_PATH, document.baseURI).toString(), { cache: 'no-store' }) },
        }, text))
    }

    return {
      // `slots` is the client service that hosts every extension point.
      inject: ['slots'],
      apply(ctx) {
        // `inject` defers registration until the target plugin's slot exists.
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: '__SLUG__',
          order: 10,                       // larger = further right in the dock
          label: () => '__TITLE__',        // shown in the slot inspector
        }, Pill))
      },
    }
  },
})
