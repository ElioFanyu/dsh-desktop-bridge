/**
 * Host-half smoke test.
 *
 * The browser half has its own contract test; this one covers everything that
 * lives in the DSH host process, which the browser test cannot reach:
 *
 *   1. apply() registers exactly the two routes and no discovery machinery
 *   2. the index-inject listener publishes the token global the client reads
 *   3. /ingest rejects an unauthenticated POST
 *   4. an authenticated POST reaches the dispatcher and really sends a toast
 *   5. replaying the same event is deduped
 *
 * Step 4 spawns the real PowerShell toast worker, so a passing run puts one
 * notification on screen — that is deliberate: it proves the merged wiring, not
 * just the individual modules.
 *
 * Run: node test/host-apply.mjs
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { apply, inject, name as pluginName } from '../lib/index.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

// ---------------------------------------------------------------------------
// A ctx shaped like cordis 4.1's, plus a webServer that records what it is
// handed.
//
// The bus deliberately mirrors cordis 4.1 rather than a convenient fiction:
// there is NO `off` on a context (the event mixin is on/once/parallel/emit/
// serial/bail/waterfall), and `on()` returns the disposer. Getting this wrong
// is what let the plugin ship a teardown that silently did nothing.
// ---------------------------------------------------------------------------
const routes = new Map()
const busListeners = new Map()
let injected = []

/** Remove one exact listener, the way cordis' disposer does. */
function unsubscribe(event, fn) {
  const set = busListeners.get(event)
  if (set === undefined) return
  set.delete(fn)
  if (set.size === 0) busListeners.delete(event)
}

const bus = {
  on(event, fn) {
    if (!busListeners.has(event)) busListeners.set(event, new Set())
    busListeners.get(event).add(fn)
    return () => unsubscribe(event, fn)
  },
  emit(event, ...args) {
    for (const fn of [...(busListeners.get(event) ?? [])]) fn(...args)
  },
}

const ctx = {
  effect: () => () => {},
  // cordis 4.1 always provides `on` on the plugin context itself.
  on: bus.on,
  emit: bus.emit,
  // The real logger is a callable service with info/warn/error/debug and NO
  // `log`; using `.log` silently dropped every diagnostic line.
  logger: {
    info() {},
    warn() {},
    error() {},
    debug() {},
  },
  webServer: {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
    ctx: bus,
  },
}

console.log(`\n${pluginName}`)

check('declares the webServer service', () => {
  assert.deepEqual(inject, ['webServer'])
})

const dispose = apply(ctx)

check('registers /ingest, /health, /probe and /diag, nothing else', () => {
  assert.deepEqual([...routes.keys()].sort(), [
    '/__dsh-desktop-bridge/diag',
    '/__dsh-desktop-bridge/health',
    '/__dsh-desktop-bridge/ingest',
    '/__dsh-desktop-bridge/probe',
  ])
})

check('publishes the token global into index.html', () => {
  const listeners = busListeners.get('webserver/index-inject')
  assert.ok(listeners && listeners.size === 1, 'expected exactly one index-inject listener')
  bus.emit('webserver/index-inject', injected)
  const row = injected.find((r) => r.kind === 'global')
  assert.ok(row, 'no global row pushed')
  assert.equal(row.name, '__DSH_DESKTOP_BRIDGE__')
  assert.equal(row.value.protocol, 1)
  assert.deepEqual(row.value.kinds, ['waiting', 'done', 'failed'], 'the page decides what to send from this list')
  assert.match(row.value.token, /^[0-9a-f]{48}$/, 'token must be 24 random bytes in hex')
})

// DSH 0.2.2 emits `(table, peer)`. An extra positional argument must not break
// the row, and the row must be JSON-serializable, because the desktop shell
// ships this table to the page over IPC rather than rendering it into HTML.
check('tolerates the 0.2.2 (table, peer) emit signature', () => {
  const table = []
  bus.emit('webserver/index-inject', table, { id: 'peer-1' })
  const row = table.find((r) => r.kind === 'global')
  assert.ok(row, 'row missing when a peer argument is supplied')
  assert.doesNotThrow(() => JSON.stringify(row.value), 'row value must survive the shell IPC hop')
})

check('ignores a non-array table instead of throwing', () => {
  assert.doesNotThrow(() => bus.emit('webserver/index-inject', undefined))
  assert.doesNotThrow(() => bus.emit('webserver/index-inject', 'nope'))
})

// ---------------------------------------------------------------------------
// A fake req/res pair good enough for the route handlers.
// ---------------------------------------------------------------------------
function request({ method = 'POST', headers = {}, body } = {}) {
  const listeners = new Map()
  const req = {
    method,
    headers,
    on(event, fn) {
      listeners.set(event, fn)
      return req
    },
  }
  const res = {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) {
      res.status = status
      res.headers = headers
    },
    end(chunk) {
      res.body = chunk ?? ''
      res.done?.()
    },
  }
  return {
    req,
    res,
    send() {
      const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
      const wait = new Promise((resolve) => {
        res.done = resolve
      })
      // Fire on the next tick so the handler has attached its own listeners.
      setImmediate(() => {
        if (text) listeners.get('data')?.(Buffer.from(text))
        listeners.get('end')?.()
      })
      return wait
    },
  }
}

const token = injected.find((r) => r.kind === 'global').value.token

console.log('\nroutes')

// Health is intentionally token-free: it is a liveness probe, not a data door.
{
  const r = request({ method: 'GET' })
  routes.get('/__dsh-desktop-bridge/health').handler(r.req, r.res)
  check('GET /health answers 200 without a token', () => {
    assert.equal(r.res.status, 200)
    const payload = JSON.parse(r.res.body)
    assert.equal(payload.ok, true)
  })
  // The client half can only tell "is the running host newer than my page?" if
  // the host says what it accepts. Without this the answer is a restart-and-hope.
  check('GET /health reports the kinds this host accepts', () => {
    const payload = JSON.parse(r.res.body)
    assert.deepEqual(payload.kinds, ['waiting', 'done', 'failed'])
  })
}

// The page's boot report is the only witness to the failure it exists for — the
// injected token never reaching the page — so it cannot itself require a token.
{
  const r = request({
    headers: {},
    body: { v: 1, hasToken: false, hasStatus: true, hasSessions: true, hasRemote: true },
  })
  const done = r.send()
  routes.get('/__dsh-desktop-bridge/diag').handler(r.req, r.res)
  await done
  check('POST /diag answers 202 without a token', () => {
    assert.equal(r.res.status, 202)
    assert.equal(JSON.parse(r.res.body).ok, true)
  })
  const h = request({ method: 'GET' })
  routes.get('/__dsh-desktop-bridge/health').handler(h.req, h.res)
  check('the boot report lands in the health counters', () => {
    assert.equal(JSON.parse(h.res.body).diags, 1)
  })
}

// An unauthenticated ingest must be refused: any local process can reach the port.
{
  const r = request({ headers: {}, body: { kind: 'waiting', sessionId: 's1' } })
  const done = r.send()
  routes.get('/__dsh-desktop-bridge/ingest').handler(r.req, r.res)
  await done
  check('POST /ingest without a token is 401', () => {
    assert.equal(r.res.status, 401)
  })
}

// ---------------------------------------------------------------------------
// The real thing: an authenticated event must reach Windows.
// ---------------------------------------------------------------------------
console.log('\nend to end (this shows two real toasts)')

const event = {
  kind: 'waiting',
  sessionId: 'self-check',
  title: '插件自检',
  detail: '合并后的 host 半边正在发送真实通知',
  at: Date.now(),
}

{
  const r = request({
    headers: { authorization: `Bearer ${token}` },
    body: event,
  })
  const done = r.send()
  routes.get('/__dsh-desktop-bridge/ingest').handler(r.req, r.res)
  await done
  const payload = JSON.parse(r.res.body)
  check('authenticated waiting event is accepted and shown', () => {
    assert.equal(r.res.status, 202)
    assert.deepEqual(payload.results, ['shown'])
  })
}

{
  // Same instant, same session: the dispatcher must recognise the replay.
  const replay = { ...event }
  const r = request({
    headers: { authorization: `Bearer ${token}` },
    body: replay,
  })
  const done = r.send()
  routes.get('/__dsh-desktop-bridge/ingest').handler(r.req, r.res)
  await done
  check('replaying the same event is deduped', () => {
    const payload = JSON.parse(r.res.body)
    assert.deepEqual(payload.results, ['duplicate'])
  })
}

{
  // A failed turn must never be announced with the completion copy.
  const r = request({
    headers: { authorization: `Bearer ${token}` },
    body: {
      kind: 'failed',
      sessionId: 'self-check',
      title: '插件自检',
      detail: 'Error: 401 Authentication failed: API key required',
      at: Date.now(),
    },
  })
  const done = r.send()
  routes.get('/__dsh-desktop-bridge/ingest').handler(r.req, r.res)
  await done
  check('a failed event is accepted and shown as its own kind', () => {
    const payload = JSON.parse(r.res.body)
    assert.equal(r.res.status, 202)
    assert.deepEqual(payload.results, ['shown'])
  })
}

{
  const r = request({ headers: { authorization: `Bearer ${token}` }, body: { kind: 'nope' } })
  const done = r.send()
  routes.get('/__dsh-desktop-bridge/ingest').handler(r.req, r.res)
  await done
  check('a malformed event is reported, not thrown', () => {
    const payload = JSON.parse(r.res.body)
    assert.deepEqual(payload.results, ['invalid'])
  })
}

// The README tells users to diagnose a missing toast by grepping `notifier.log`
// for `ingest:` / `dispatch:` lines. Those lines are only useful if the route
// layer actually writes to that file rather than to the host console, which a
// packaged desktop launch does not attach.
check('route-layer diagnostics reach notifier.log', () => {
  const logPath = join(homedir(), 'AppData', 'Local', 'dsh-desktop-notifier', 'notifier.log')
  if (!existsSync(logPath)) {
    assert.fail(`notifier.log was never written at ${logPath}`)
  }
  const text = readFileSync(logPath, 'utf8')
  assert.match(text, /ingest: waiting/, 'the ingest line the README keys on is missing')
  assert.match(text, /dispatch: shown — waiting/, 'the dispatch verdict the README keys on is missing')
  assert.match(text, /auth: POST \/ingest rejected/, 'the auth rejection the README keys on is missing')
})

dispose()

check('dispose unregisters every route', () => {
  assert.deepEqual([...routes.keys()], [])
})

// The regression this guards: cordis 4.1 has no `ctx.off`, so the old teardown
// was a no-op and the listener kept injecting a dead token after unload.
check('dispose removes the index-inject listener', () => {
  assert.equal(busListeners.get('webserver/index-inject'), undefined, 'the listener survived dispose')
  const after = []
  bus.emit('webserver/index-inject', after)
  assert.deepEqual(after, [], 'a disposed plugin must not inject anything')
})

check('dispose is safe to run twice', () => {
  assert.doesNotThrow(() => dispose())
})

console.log(`\n${passed} checks passed\n`)
