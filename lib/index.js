import { AsyncLocalStorage } from 'node:async_hooks'
import { HistoryReader } from './history.js'

/* Exported so a sibling bundle can share the reader without copying it. */
export { HistoryReader } from './history.js'

const API = '/api/subagent-model-visibility/v1'
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_ENTRIES = 1000
const DEFAULT_UI_REFRESH_MS = 1000
/* A stored child id is a Session id, never a path or a query fragment. */
const CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/

export const name = 'subagent-model-visibility'
export const inject = ['webServer', 'tools', 'subagents', 'llm']

function int(value, fallback, min, max) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback
}

function configOf(config = {}) {
  return {
    retentionMs: int(config.retentionMs, DEFAULT_RETENTION_MS, 60_000, 30 * 24 * 60 * 60 * 1000),
    maxEntries: int(config.maxEntries, DEFAULT_MAX_ENTRIES, 50, 10_000),
    uiRefreshMs: int(config.uiRefreshMs, DEFAULT_UI_REFRESH_MS, 250, 30_000),
  }
}

function safeText(value, max = 300) {
  try { return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) } catch { return '' }
}

function clone(value) { return JSON.parse(JSON.stringify(value)) }

function json(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

function sameOrigin(req) {
  const headers = req.headers || {}
  const site = headers['sec-fetch-site']
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return false
  const origin = headers.origin
  const host = headers.host
  // Desktop strips origin/host/sec-fetch-site; owner auth is checked separately.
  if (typeof origin !== 'string') return true
  if (typeof host !== 'string') return false
  try { return new URL(origin).host === host } catch { return false }
}

function routeKey(provider, model) { return `${provider}\u0000${model}` }

function validChildId(value) {
  return typeof value === 'string'
    && CHILD_ID.test(value)
    && value !== '.'
    && value !== '..'
}

export class SubagentModelVisibilityService {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = configOf(config)
    this.calls = new Map()
    this.children = new Map()
    this.execution = new AsyncLocalStorage()
    this.disposers = []
    this.history = new HistoryReader({
      config,
      persistence: () => this.sessionPersistence(),
    })
  }

  /* Resolved on demand: the badge must keep working when a profile ships no
   * session persistence backend. */
  sessionPersistence() {
    try {
      return this.ctx.get?.('sessionPersistence')
    } catch {
      return undefined
    }
  }

  prune(now = Date.now()) {
    const cutoff = now - this.config.retentionMs
    for (const [id, child] of this.children) {
      const stamp = child.endedAt || child.lastSeenAt || child.startedAt || 0
      if (stamp < cutoff) {
        this.children.delete(id)
        if (child.callId && this.calls.get(child.callId)?.childId === id) this.calls.delete(child.callId)
      }
    }
    if (this.children.size <= this.config.maxEntries) return
    const ordered = [...this.children.values()].sort((a, b) => (a.lastSeenAt || a.startedAt) - (b.lastSeenAt || b.startedAt))
    const extra = this.children.size - this.config.maxEntries
    for (const child of ordered.slice(0, extra)) {
      this.children.delete(child.childId)
      if (child.callId && this.calls.get(child.callId)?.childId === child.childId) this.calls.delete(child.callId)
    }
  }

  noteStart(info) {
    const store = this.execution.getStore()
    const childId = safeText(info?.id, 160)
    if (!childId) return
    const now = Date.now()
    const child = {
      childId,
      runId: safeText(info?.runId, 160),
      transport: safeText(info?.provider, 100),
      local: info?.local === true,
      callId: safeText(store?.callId, 160),
      parentAgentId: safeText(store?.parentAgentId, 160),
      toolName: safeText(store?.toolName, 100),
      startedAt: now,
      lastSeenAt: now,
      endedAt: null,
      stopReason: '',
      current: null,
      routes: [],
      totalRequests: 0,
    }
    this.children.set(childId, child)
    if (child.callId) this.calls.set(child.callId, { callId: child.callId, childId })
    this.prune(now)
  }

  noteRoute(options) {
    const childId = safeText(options?.sessionId, 160)
    const child = this.children.get(childId)
    if (!child) return
    const provider = safeText(options?.provider, 160)
    const model = safeText(options?.model, 240)
    if (!provider || !model) return
    const now = Date.now()
    child.lastSeenAt = now
    child.totalRequests += 1
    const key = routeKey(provider, model)
    const previous = child.routes[child.routes.length - 1]
    if (previous?.key === key) {
      previous.requests += 1
      previous.lastSeenAt = now
    } else {
      child.routes.push({
        key,
        provider,
        model,
        requests: 1,
        firstSeenAt: now,
        lastSeenAt: now,
      })
    }
    child.current = { provider, model }
    if (child.routes.length > 20) child.routes.splice(0, child.routes.length - 20)
  }

  noteEnd(info) {
    const childId = safeText(info?.id, 160)
    const child = this.children.get(childId)
    if (!child) return
    child.endedAt = Date.now()
    child.lastSeenAt = child.endedAt
    child.stopReason = safeText(info?.stopReason, 80)
  }

  childView(child) {
    return {
      childId: child.childId,
      runId: child.runId,
      transport: child.transport,
      local: child.local,
      callId: child.callId,
      parentAgentId: child.parentAgentId,
      toolName: child.toolName,
      startedAt: child.startedAt,
      lastSeenAt: child.lastSeenAt,
      endedAt: child.endedAt,
      stopReason: child.stopReason,
      current: child.current ? { ...child.current } : null,
      routes: child.routes.map(({ key: _key, ...route }) => ({ ...route })),
      totalRequests: child.totalRequests,
    }
  }

  getByChildId(childId) {
    const child = this.children.get(String(childId))
    return child ? this.childView(child) : null
  }

  getByCallId(callId) {
    const linked = this.calls.get(String(callId))
    if (!linked) return null
    return this.getByChildId(linked.childId)
  }

  snapshot() {
    this.prune()
    const calls = {}
    const children = {}
    for (const [id, child] of this.children) {
      const view = this.childView(child)
      children[id] = view
      if (view.callId) calls[view.callId] = view
    }
    return {
      calls,
      children,
      config: { uiRefreshMs: this.config.uiRefreshMs },
      generatedAt: Date.now(),
    }
  }

  start() {
    // AsyncLocalStorage gives subagent/start a stable parent tool-call identity,
    // including concurrent subagent calls and nested execution.
    this.disposers.push(this.ctx.on('tools/execute', (exec, next) => this.execution.run({
      callId: safeText(exec?.callId, 160),
      parentAgentId: safeText(exec?.agent?.id, 160),
      toolName: safeText(exec?.name, 100),
    }, () => next())))

    this.disposers.push(this.ctx.on('subagent/start', info => { this.noteStart(info) }))
    this.disposers.push(this.ctx.on('subagent/end', info => { this.noteEnd(info) }))

    // The public loop lifecycle event excludes auxiliary llm/stream calls such as
    // session-title generation. The exact loop marker (isAgentLoopRequest) is not
    // resolvable from this linked bundle: DSH needs the installation package
    // declared in peerDependencies here, which this bundle does not do.
    // An observed loop request route is not proof that the adapter dispatched it.
    this.disposers.push(this.ctx.on('agent/request-finish', (payload, next) => {
      this.noteRoute({
        sessionId: payload?.agent?.id,
        provider: payload?.config?.provider,
        model: payload?.config?.model,
      })
      return next()
    }))

    this.disposers.push(this.ctx.webServer.register({
      kind: 'prefix',
      path: API,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (peer?.principal?.kind !== 'owner') return json(res, 403, { ok: false, error: 'forbidden' })
        if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'forbidden' })
        const url = new URL(req.url || '/', 'http://localhost')
        if (req.method === 'GET' && url.pathname === `${API}/state`) {
          return json(res, 200, { ok: true, ...this.snapshot() })
        }
        /* Historical fallback: the child's own route evidence — the last answer
         * it produced, or the newest selection/creation route when it has not
         * answered yet. The body carries the pair and nothing else. */
        if (req.method === 'GET' && url.pathname === `${API}/history`) {
          const childIds = url.searchParams.getAll('childId')
          if (childIds.length !== 1 || !validChildId(childIds[0])) {
            return json(res, 400, { ok: false, error: 'invalid' })
          }
          const pair = await this.history.read(childIds[0])
          return json(res, 200, { ok: true, current: pair })
        }
        return json(res, 404, { ok: false, error: 'not-found' })
      },
    }))

    try {
      this.disposers.push(this.ctx.provide('subagentModelVisibility', {
        getByCallId: callId => clone(this.getByCallId(callId)),
        getByChildId: childId => clone(this.getByChildId(childId)),
        snapshot: () => clone(this.snapshot()),
      }))
    } catch {}
  }

  dispose() {
    this.history.dispose()
    for (const dispose of this.disposers.splice(0).reverse()) {
      try { dispose?.() } catch {}
    }
  }
}

export function apply(ctx, config = {}) {
  const service = new SubagentModelVisibilityService(ctx, config)
  service.start()
  ctx.effect?.(() => () => service.dispose(), 'subagent-model-visibility: correlate tool calls with actual child model routes')
}
