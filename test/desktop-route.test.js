import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

const API = '/api/subagent-model-visibility/v1'
const STATE = `${API}/state`

function mount() {
  const ctx = {
    route: null,
    listeners: new Map(),
    webServer: {
      register(route) {
        ctx.route = route
        return () => {}
      },
    },
    tools: {},
    subagents: {},
    llm: {},
    on(event, handler) {
      const handlers = ctx.listeners.get(event) || []
      handlers.push(handler)
      ctx.listeners.set(event, handlers)
      return () => {}
    },
    provide() { return () => {} },
    effect(fn) {
      const dispose = fn()
      return () => dispose?.()
    },
  }
  apply(ctx, {})
  assert.ok(ctx.route, 'web route was registered')
  ctx.route.ctx = ctx
  return ctx.route
}

function emit(ctx, event, payload, next = () => Promise.resolve(undefined)) {
  return (ctx.listeners.get(event) || []).map(handler => handler(payload, next))
}

function invoke(route, options = {}) {
  const {
    method = 'GET',
    url = STATE,
    headers = {},
    peer,
  } = options
  let status = 0
  let responseHeaders = {}
  let body = ''
  const res = {
    writeHead(code, values) {
      status = code
      responseHeaders = values || {}
      return this
    },
    end(value) {
      body = value == null ? '' : String(value)
      return this
    },
  }
  route.handler({ method, url, headers }, res, peer)
  let parsed = null
  try { parsed = body ? JSON.parse(body) : null } catch {}
  return { status, headers: responseHeaders, body: parsed, rawBody: body }
}

const owner = { principal: { kind: 'owner' } }
const desktopHeaders = {} // Desktop proxy strips origin, host and sec-fetch-site.

test('registers the state route with required auth', () => {
  const route = mount()
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, API)
  assert.equal(route.auth, 'required')
})

test('Desktop-shaped owner without origin reaches state with no-store', () => {
  const route = mount()
  const response = invoke(route, { peer: owner, headers: desktopHeaders })
  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  assert.equal(response.body.ok, true)
  assert.deepEqual(Object.keys(response.body).sort(), ['calls', 'children', 'config', 'generatedAt', 'ok'])
  assert.equal(typeof response.body.generatedAt, 'number')
})

test('every advertised response keeps no-store', () => {
  const route = mount()
  for (const response of [
    invoke(route, { peer: owner }),
    invoke(route, { peer: { principal: { kind: 'guest' } } }),
    invoke(route, { peer: undefined }),
    invoke(route, { peer: owner, headers: { 'sec-fetch-site': 'cross-site' } }),
    invoke(route, { peer: owner, url: `${API}/other` }),
  ]) {
    assert.equal(response.headers['cache-control'], 'no-store')
  }
})

test('non-owner is denied even with same-origin headers', () => {
  const route = mount()
  const response = invoke(route, {
    peer: { principal: { kind: 'guest' } },
    headers: { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:43961', host: '127.0.0.1:43961' },
  })
  assert.equal(response.status, 403)
  assert.equal(response.body.ok, false)
})

test('absent peer is denied even with same-origin headers', () => {
  const route = mount()
  const response = invoke(route, {
    headers: { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:43961', host: '127.0.0.1:43961' },
  })
  assert.equal(response.status, 403)
  assert.equal(response.body.ok, false)
})

test('explicit cross-site is denied for an owner', () => {
  const route = mount()
  const response = invoke(route, {
    peer: owner,
    headers: { 'sec-fetch-site': 'cross-site' },
  })
  assert.equal(response.status, 403)
  assert.equal(response.body.ok, false)
})

test('cross-site is denied even when origin matches host', () => {
  const route = mount()
  const response = invoke(route, {
    peer: owner,
    headers: {
      'sec-fetch-site': 'cross-site',
      origin: 'http://127.0.0.1:43961',
      host: '127.0.0.1:43961',
    },
  })
  assert.equal(response.status, 403)
})

test('present origin must match host when host is available', () => {
  const route = mount()
  const mismatch = invoke(route, {
    peer: owner,
    headers: { origin: 'http://evil.example', host: '127.0.0.1:43961' },
  })
  assert.equal(mismatch.status, 403)
  const match = invoke(route, {
    peer: owner,
    headers: { origin: 'http://127.0.0.1:43961', host: '127.0.0.1:43961' },
  })
  assert.equal(match.status, 200)
})

test('owner gets 404 for other paths and methods', () => {
  const route = mount()
  const otherPath = invoke(route, { peer: owner, url: `${API}/other` })
  assert.equal(otherPath.status, 404)
  assert.equal(otherPath.body.ok, false)
  const otherMethod = invoke(route, { peer: owner, method: 'POST', url: STATE })
  assert.equal(otherMethod.status, 404)
  assert.equal(otherMethod.body.ok, false)
})

test('non-loop llm/stream activity does not update a started child', () => {
  const route = mount()
  const { ctx } = route
  emit(ctx, 'subagent/start', { id: 'child-1', provider: 'local' })
  emit(ctx, 'llm/stream', {
    sessionId: 'child-1',
    provider: 'title-provider',
    model: 'title-model',
  })
  const child = invoke(route, { peer: owner }).body.children['child-1']
  assert.equal(child.totalRequests, 0)
  assert.equal(child.current, null)
  assert.deepEqual(child.routes, [])
})

test('agent/request-finish records only loop config for started children and delegates next', async () => {
  const route = mount()
  const { ctx } = route
  emit(ctx, 'subagent/start', { id: 'child-1', provider: 'local' })
  const handlers = ctx.listeners.get('agent/request-finish') || []
  assert.equal(handlers.length, 1)

  const marker = { kind: 'retry' }
  const result = await handlers[0]({
    agent: { id: 'child-1' },
    config: { provider: 'loop-provider', model: 'loop-model' },
    reason: { kind: 'error' },
  }, () => Promise.resolve(marker))
  assert.equal(result, marker, 'waterfall delegates to next()')

  await handlers[0]({
    agent: { id: 'auxiliary-agent' },
    config: { provider: 'aux-provider', model: 'aux-model' },
    reason: { kind: 'stop' },
  }, () => Promise.resolve(undefined))

  const children = invoke(route, { peer: owner }).body.children
  const child = children['child-1']
  assert.equal(child.totalRequests, 1)
  assert.deepEqual(child.current, { provider: 'loop-provider', model: 'loop-model' })
  assert.deepEqual(child.routes.map(({ provider, model, requests }) => ({ provider, model, requests })), [
    { provider: 'loop-provider', model: 'loop-model', requests: 1 },
  ])
  assert.equal(children['auxiliary-agent'], undefined)
})
