/**
 * Host entry point for `dsh-desktop-bridge`.
 *
 * The plugin has exactly one job: when a session starts waiting for you, or when
 * it finishes, show a Windows notification in the bottom-right corner of the
 * screen. Everything it needs is in this one host process:
 *
 *   lib/index.js      this file — route registration and lifecycle only
 *   lib/ingest.js     the HTTP door the browser half knocks on
 *   lib/notifier.js   session events -> toasts, throttling, AUMID warm-up
 *   lib/host/*        the Windows plumbing (toast worker, focus check, AUMID)
 *
 * There is no companion desktop process any more, so there is no second port, no
 * discovery file, and nothing to start by hand. See README for why.
 */

import { DIAG_PATH, HEALTH_PATH, INGEST_PATH, PROBE_PATH } from './host/constants.js'
import { NOTIFY_KINDS, makeEvent } from './host/protocol.js'
import { log as logToFile } from './host/state.js'
import { createIngest } from './ingest.js'
import { createNotifier } from './notifier.js'

export const name = 'dsh-desktop-bridge'

/** The web server is the transport; without it there is no bridge. */
export const inject = ['webServer']

export function apply(ctx) {
  const log = (msg) => {
    // Two sinks on purpose. The file is the one the README tells people to read
    // (`notifier.log`), and it is the only sink that survives the GUI: a packaged
    // desktop launch has no console attached to the host child. The cordis logger
    // is kept so the line also lands in DSH's own startup diagnostics.
    //
    // cordis 4.1's logger is a callable service exposing info/warn/error/debug —
    // `logger.log` never existed there, and `logger` is not a plain object. Try
    // the methods in order and fall back to the console, so a host that reshapes
    // its logger degrades to "still logged", never to "silently nothing".
    try {
      logToFile(msg)
    } catch {
      /* the file sink never throws, but a broken profile must not stop logging */
    }
    for (const fn of ['info', 'log', 'debug']) {
      try {
        const emit = ctx?.logger?.[fn]
        if (typeof emit === 'function') {
          emit.call(ctx.logger, msg)
          return
        }
      } catch {
        /* logging must never throw */
      }
    }
    try {
      console.log(`[desktop-bridge] ${msg}`)
    } catch {
      /* ignore */
    }
  }

  const webServer = ctx?.webServer
  if (!webServer || typeof webServer.register !== 'function') {
    log('notifier: no webServer service; notifications inactive')
    return
  }

  const notifier = createNotifier({ log })

  const ingest = createIngest({
    handleEvent: (ev) => notifier.handle(ev),
    log,
    stats: () => notifier.stats(),
  })

  /** @type {Array<() => void>} */
  const disposers = []

  // Every route states `auth: 'anonymous'` on purpose. Until DSH 0.3 a named route
  // had no authentication field at all; 0.3 added one and made `required` the
  // default, which would answer 401 to two things this plugin depends on: the bare
  // `GET /health` the README's troubleshooting walks you through, and the page's
  // own POST if that page ever speaks without the browser credential cookie. The
  // real gate here was never the HTTP layer — the host mints a per-process bearer
  // token, injects it into index.html, and `ingest.js` refuses every POST whose
  // Authorization header does not carry it. Keeping that single gate is also what
  // the plugin has shipped and tested since 0.2, so the upgrade adds no second,
  // silently-failable authentication step between the page and the toast.
  const routes = [
    { kind: 'exact', path: INGEST_PATH, auth: 'anonymous', handler: ingest.handleIngest },
    { kind: 'exact', path: HEALTH_PATH, auth: 'anonymous', handler: ingest.handleHealth },
    { kind: 'exact', path: PROBE_PATH, auth: 'anonymous', handler: ingest.handleProbe },
    { kind: 'exact', path: DIAG_PATH, auth: 'anonymous', handler: ingest.handleDiag },
  ]

  for (const route of routes) {
    try {
      disposers.push(webServer.register(route))
    } catch (err) {
      // A duplicate route means another instance already owns this path. Keep the
      // routes that did register and report, rather than throwing out of apply —
      // an exception here would fail the whole browser bundle too.
      log(`notifier: cannot register ${route.path}: ${err?.message ?? err}`)
    }
  }

  // The token has to reach the page before the browser half can post anything.
  // `webserver/index-inject` is emitted by the web server's own context once per
  // index render, so the listener belongs to that context, not to this plugin's.
  //
  // The second argument is the Peer the page speaks for (added in DSH 0.2.2).
  // This half renders the same row for every Peer: the token authenticates the
  // route, and per-Peer rows are the caller's business, not ours.
  const listener = (table) => {
    if (!Array.isArray(table)) return
    table.push({
      kind: 'global',
      name: '__DSH_DESKTOP_BRIDGE__',
      value: {
        token: ingest.token,
        protocol: 1,
        // Which kinds this half understands. The browser bundle can be newer
        // than the host process that is already running — a page refresh picks
        // up lib/client.js immediately, while the host half needs a restart. A
        // newer client must not post a kind this host would drop as malformed,
        // because that turns a failure into silence instead of a wrong label.
        kinds: NOTIFY_KINDS,
        // The browser half only streams its view of session state when asked; it
        // learns whether it was asked from here, so flipping the setting is one
        // file edit plus a restart instead of a rebuild.
        debug: notifier.settings?.debug === true,
      },
    })
  }
  // Subscribe on this plugin's own context: cordis scopes every listener to the
  // fiber that registered it and disposes it on unload, and the event bus is
  // shared across a tree, so an emit from the web server's context still lands
  // here. `webServer.ctx` stays as the fallback for a host that isolates buses.
  try {
    const bus = typeof ctx?.on === 'function' ? ctx : webServer.ctx
    if (typeof bus?.on === 'function') {
      // `ctx.on()` returns the disposer for exactly this listener, and cordis 4.1
      // has no `ctx.off` at all (the event mixin is on/once/parallel/emit/serial/
      // bail/waterfall). The old `bus.off?.(...)` teardown therefore did nothing.
      //
      // It also did no harm, which is worth stating precisely rather than
      // overclaiming: cordis scopes a listener to a fiber effect internally, so
      // the hook is withdrawn when the owning fiber is disposed whether or not
      // that call ran. Measured on cordis 4.1 with the service mounted in its own
      // fiber, hooks went 0 -> 1 -> 0 across apply/dispose with the old code.
      // Using the returned disposer is still the correct form: it is explicit,
      // it works on a host that does not dispose the fiber, and `off` chains to
      // undefined instead of silently succeeding.
      const off = bus.on('webserver/index-inject', listener)
      disposers.push(
        typeof off === 'function'
          ? off
          : () => {
              try {
                bus.off?.('webserver/index-inject', listener)
              } catch {
                /* ignore */
              }
            },
      )
    } else {
      log('notifier: no event bus; the browser half will have no token')
    }
  } catch (err) {
    log(`notifier: cannot subscribe to index injection: ${err?.message ?? err}`)
  }

  notifier.start()

  // ---------------------------------------------------------------------------
  // Host-side sources.
  //
  // The Host already knows everything a notification needs, and it says so on its
  // own event bus — `session/event` is the durable append feed, and its
  // `turn/end` / `approval/asked` entries are exactly the two moments worth
  // interrupting someone for. (The shipped `sessionStatus` service reads the same
  // feed, which is how this is known to reach a plain profile-level ctx: the
  // scoped `api-session/*` events do not.)
  //
  // This removes the page from the path entirely: no token, no injected global,
  // no browser half that can silently fail to activate.
  // ---------------------------------------------------------------------------
  const titles = new Map()
  let shapeLogged = false

  /**
   * Reads a service by name without adding it to `inject`.
   *
   * The title service is a nice-to-have: when the row is disabled or the name
   * moves, the notification still has to go out with an id label.
   */
  const service = (scope, name) => {
    try {
      if (scope && typeof scope.get === 'function') return scope.get(name)
    } catch {
      /* a host without a working ctx.get falls through */
    }
    try {
      return scope ? scope[name] : undefined
    } catch {
      /* undeclared and absent: the caller decides */
    }
    return undefined
  }
  /**
   * Host events are logged for the first few arrivals.
   *
   * "Nothing happened" and "the listener is never called" look identical from the
   * counters alone, and on DSH 0.3 that ambiguity has already cost several
   * round-trips. A dozen lines settle it.
   */
  let traced = 0
  const note = (msg) => {
    if (traced >= 200) return
    traced += 1
    log(msg)
  }

  const labelOf = (sessionId, session) => {
    const cached = String(titles.get(sessionId) ?? '').trim()
    if (cached !== '') return cached
    // The title service is the authoritative source for sessions whose
    // `session/title` event predates this plugin: it folds the event anyway.
    const titleService = service(ctx, 'sessionTitle')
    if (session !== undefined && titleService !== undefined && typeof titleService.get === 'function') {
      try {
        const title = String(titleService.get(session) ?? '').trim()
        if (title !== '') {
          titles.set(sessionId, title)
          return title
        }
      } catch {
        /* a title is nice to have, never a reason to drop the notification */
      }
    }
    // Session ids are branded strings such as `session-<uuid>`; dropping the
    // prefix leaves the uuid head, which is at least distinguishable in a toast.
    const tail = String(sessionId).replace(/^session-/, '').slice(0, 8)
    return tail === '' ? 'DSH 会话' : `会话 ${tail}`
  }

  const raise = (kind, sessionId, detail, session) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const ev = makeEvent({ kind, sessionId, title: labelOf(sessionId, session), detail })
    if (!ev) return
    try {
      Promise.resolve(notifier.handle(ev)).catch((err) => log(`notify failed: ${err?.message ?? err}`))
    } catch (err) {
      log(`notify failed: ${err?.message ?? err}`)
    }
  }

  const on = (event, listener) => {
    try {
      const off = ctx.on(event, listener)
      disposers.push(typeof off === 'function' ? off : () => {})
    } catch (err) {
      log(`cannot subscribe ${event}: ${err?.message ?? err}`)
    }
  }

  /** Best-effort title from a Session object, across the shapes this host uses. */
  const titleOf = (session) => {
    for (const candidate of [session?.title, session?.header?.title, session?.meta?.title, session?.summary?.title]) {
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
    }
    return ''
  }

  on('session/event', (session, event) => {
    const id = String(session?.id ?? session?.sessionId ?? '')
    if (id === '') return
    const title = titleOf(session)
    if (title !== '') titles.set(id, title)
    if (!shapeLogged) {
      shapeLogged = true
      note(
        `host: session/event keys=${Object.keys(session ?? {}).slice(0, 12).join('|')}` +
          ` headerKeys=${Object.keys(session?.header ?? {}).slice(0, 14).join('|')}` +
          ` type=${String(event?.type ?? '?')}`,
      )
    }

    const type = String(event?.type ?? '')
    if (type === 'session/title') {
      const title = String(event?.data?.title ?? '').trim()
      if (title !== '') titles.set(id, title)
      return
    }

    if (type === 'turn/end') {
      const reason = event?.data?.reason
      const kind = String(reason?.kind ?? '')
      note(`host: turn/end ${id} kind=${kind}`)
      if (kind === 'error') {
        raise('failed', id, String(reason?.error?.message ?? '执行出错了').slice(0, 120), session)
      } else if (kind !== 'aborted' && kind !== 'cancelled' && kind !== 'rejected') {
        raise('done', id, '已执行完毕', session)
      }
      return
    }

    // Log-only audit event when an approval question reaches the answerer chain.
    if (type === 'approval/asked') {
      note(`host: approval/asked ${id}`)
      raise('waiting', id, '等待你批准操作', session)
    }
  })

  const dispose = () => {
    for (const off of disposers) {
      try {
        off()
      } catch {
        /* ignore */
      }
    }
    disposers.length = 0
    notifier.dispose()
  }

  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => dispose, 'dsh-desktop-bridge: routes')
    } catch (err) {
      log(`notifier: cannot register dispose effect: ${err?.message ?? err}`)
    }
  }

  return dispose
}
