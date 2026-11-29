/**
 * __TITLE__ — host half.
 *
 * A DSH plugin module exports a Cordis plugin:
 *   - `name`: the plugin id the Host logs and the profile shows.
 *   - `inject`: services that MUST exist; the plugin loads only after they are
 *     ready. Services you can use without listing them are reachable through
 *     `ctx.get(name)` or `ctx.inject([name], cb)` (optional dependencies).
 *   - `apply(ctx, config)`: the whole plugin body. Everything you attach here is
 *     disposed automatically when the plugin unloads, as long as you wrap side
 *     effects in `ctx.effect(...)`.
 *
 * This skeleton registers the three most useful Host surfaces:
 *   1. a same-origin JSON route the page half can poll,
 *   2. a model-facing tool,
 *   3. an event hook (commented, because every hook changes behaviour).
 *
 * Delete what you do not need. Keep pure helpers exported: the test file calls
 * them directly without a live Host.
 *
 * @module __PKG__
 */

export const name = '__SLUG__'

/** Services this plugin cannot work without. */
export const inject = []

/** Route the page half polls. Host routes always start with a slash. */
const STATUS_PATH = '/__SLUG__/status.json'

/** Tool name exposed to the model (letters, digits, underscore). */
const TOOL_NAME = '__TOOL__'

const DEFAULT_CONFIG = {
  enabled: true,
  /** Text both halves render, so a fresh install shows something. */
  message: 'hello from __SLUG__',
}

/** Shallow merge of the plugin config onto the defaults. */
function resolveConfig(config) {
  const given = config !== null && typeof config === 'object' ? config : {}
  return { ...DEFAULT_CONFIG, ...given }
}

/** `ctx.get` that never throws: optional services are genuinely optional. */
function optionalService(ctx, serviceName) {
  try {
    return ctx.get(serviceName)
  } catch {
    return undefined
  }
}

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  const log = ctx.logger ?? ctx.log ?? console

  // ── 1. Same-origin JSON route ────────────────────────────────────────────
  // `webServer` is optional: a headless profile has no browser and must still
  // load the plugin. `connection.admit(req)` is the Host's own login check —
  // copy this block, or your route is readable by anyone who can reach the port.
  ctx.inject(['webServer'], (webCtx) => {
    const route = {
      kind: 'exact', // or 'prefix' for /prefix/* subtree matching
      path: STATUS_PATH,
      handler: async (req, res) => {
        const connection = optionalService(ctx, 'connection')
        if (connection !== undefined && typeof connection.admit === 'function') {
          try {
            const admission = connection.admit(req)
            if (admission !== null && admission !== undefined && 'rejection' in admission) {
              res.writeHead(admission.rejection) // 401 / 403
              res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
              return
            }
          } catch {
            // Treat an admission error as "no opinion" rather than failing the read.
          }
        }
        const body = JSON.stringify({
          at: new Date().toISOString(),
          message: cfg.message,
        })
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          // The page polls; never let a proxy or the WebView cache the answer.
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(body),
        })
        res.end(body)
      },
    }
    const register = () => webCtx.webServer.register(route)
    const label = '__SLUG__: status route'
    if (typeof webCtx.effect === 'function') webCtx.effect(register, label)
    else if (typeof ctx.effect === 'function') ctx.effect(register, label)
    else register()
    log.info?.(`__SLUG__: serving ${STATUS_PATH}`)
  })

  // ── 2. Model-facing tool ────────────────────────────────────────────────
  // `tools` is optional too. The schema is a subset of JSON Schema:
  // type / properties / required / additionalProperties / items / enum / const /
  // oneOf. `render` turns the value into chat text.
  ctx.inject(['tools'], (toolsCtx) => {
    toolsCtx.tools.register({
      name: TOOL_NAME,
      description: 'Return the plugin status payload (message and read time).',
      parameters: {
        type: 'object',
        properties: {
          verbose: { type: 'boolean', description: 'Include the plugin config.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            at: { type: 'string' },
            message: { type: 'string' },
            config: { type: 'object' },
          },
          required: ['at', 'message'],
          additionalProperties: true,
        },
        render: (_args, value) => [{ type: 'text', text: `${value.message} (${value.at})` }],
      },
      async execute(args, exec) {
        const value = { at: new Date().toISOString(), message: cfg.message }
        if (args?.verbose === true) value.config = cfg
        // `exec.agent` is the calling agent: use it for session-scoped answers.
        void exec
        return value
      },
    })
    log.info?.(`__SLUG__: registered the ${TOOL_NAME} tool`)
  })

  // ── 3. Event hooks (uncomment when you need them) ───────────────────────
  // Host events worth knowing (all waterfall-style: call next() to continue):
  //   'agent/request'        before a model request is sent
  //   'agent/request-error'  a model request failed (payload: agent, failure,
  //                          retryPolicy, signal, provider, turn)
  //   'session/event'        session events such as turn/end
  //   'agent/disposed'       an agent went away
  //
  // ctx.on('agent/request-error', async (payload, next) => {
  //   try {
  //     // ... decide something from payload.failure ...
  //   } catch (error) {
  //     log.warn(`__SLUG__: hook failed: ${String(error)}`) // never break the turn
  //   }
  //   return next()
  // })

  // ── 4. Cleanup ──────────────────────────────────────────────────────────
  // Anything outside ctx.effect must be cleared here; this runs on unload.
  ctx.effect(() => () => {
    // clear timers, maps, child contexts
  }, '__SLUG__: cleanup')
}
