import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'
import { HistoryReader } from '../lib/history.js'

const API = '/api/subagent-model-visibility/v1'
const STATE = `${API}/state`
const HISTORY = `${API}/history`

const owner = { principal: { kind: 'owner' } }
const desktopHeaders = {} // Desktop proxy strips origin, host and sec-fetch-site.

function headerFor(id) {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt: 1,
    cwd: '/workspace',
    parentSession: 'parent-1',
    isSeeded: false,
    origin: 'subagent',
    delegationDepth: 1,
    agentPreset: 'standard',
  }
}

function event(seq, type, data = {}) {
  return { seq, type, data }
}

function assistant(seq, source) {
  return event(seq, 'assistant/message', {
    turn: 1,
    step: seq,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'SECRET-PROMPT-TEXT' }],
      source,
    },
  })
}

/* Minimal stand-in for the installed public `sessionPersistence` service:
 * `stat(id,{signal})`, `open(id,'read',{signal})` and a read handle with
 * `header`, `inheritedEventCount`, `read(offset,length,{signal})`, `close()`. */
function fakePersistence(options = {}) {
  const calls = { stat: [], open: [], read: [], close: 0 }
  const eventsFor = typeof options.events === 'function' ? options.events : () => options.events || []

  function snapshotFor(id) {
    if ('snapshot' in options) return options.snapshot
    return {
      header: options.header !== undefined ? options.header : headerFor(id),
      formatStatus: 'current',
      revision: { mtimeMs: 1, size: 64 },
      sizeBytes: 64,
    }
  }

  return {
    calls,
    async stat(id, opts) {
      calls.stat.push({ id, opts })
      if (options.stat) return options.stat(id, opts)
      const snapshot = snapshotFor(id)
      if (!snapshot) return undefined
      return options.eventCount === undefined ? snapshot : { ...snapshot, eventCount: options.eventCount }
    },
    async open(id, access, opts) {
      calls.open.push({ id, access, opts })
      if (options.open) return options.open(id, access, opts)
      const events = eventsFor(id)
      return {
        id,
        access,
        header: options.header !== undefined ? options.header : headerFor(id),
        inheritedEventCount: options.inheritedEventCount ?? 0,
        async read(offset = 0, length = Number.MAX_SAFE_INTEGER, readOpts) {
          calls.read.push({ id, offset, length, opts: readOpts })
          if (options.read) return options.read(id, offset, length, readOpts)
          return { eventState: 'detached', events: events.slice(offset, offset + length) }
        },
        async close() {
          calls.close += 1
        },
      }
    },
  }
}

function mount(config = {}, persistence) {
  const ctx = {
    route: null,
    listeners: new Map(),
    persistence,
    webServer: {
      register(route) {
        ctx.route = route
        return () => {}
      },
    },
    tools: {},
    subagents: {},
    llm: {},
    get(name) {
      return name === 'sessionPersistence' ? ctx.persistence : undefined
    },
    on(eventName, handler) {
      const handlers = ctx.listeners.get(eventName) || []
      handlers.push(handler)
      ctx.listeners.set(eventName, handlers)
      return () => {}
    },
    provide() { return () => {} },
    effect(fn) {
      const dispose = fn()
      return () => dispose?.()
    },
  }
  apply(ctx, config)
  assert.ok(ctx.route, 'web route was registered')
  ctx.route.ctx = ctx
  return ctx.route
}

async function invoke(route, options = {}) {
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
  await route.handler({ method, url, headers }, res, peer)
  let parsed = null
  try { parsed = body ? JSON.parse(body) : null } catch {}
  return { status, headers: responseHeaders, body: parsed, rawBody: body }
}

const delay = ms => new Promise(resolve => { setTimeout(resolve, ms) })

test('owner history returns the latest complete own model pair and nothing else', async () => {
  const events = [
    event(0, 'user/message', { text: 'SECRET-PROMPT-TEXT' }),
    assistant(1, { kind: 'model', provider: 'p1', model: 'm1' }),
    assistant(2, { kind: 'config', provider: 'cfg-provider', model: 'cfg-model' }),
    assistant(3, { kind: 'model', provider: 'p2', model: 'm2' }),
    assistant(4, { kind: 'model', provider: 'p3' }),
  ]
  const persistence = fakePersistence({ events })
  const route = mount({}, persistence)

  const response = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1`, headers: desktopHeaders })

  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8')
  assert.deepEqual(Object.keys(response.body).sort(), ['current', 'ok'])
  assert.deepEqual(response.body.current, { provider: 'p2', model: 'm2' })
  assert.equal(persistence.calls.open.length, 1)
  assert.equal(persistence.calls.open[0].id, 'child-1')
  assert.equal(persistence.calls.open[0].access, 'read')
  assert.equal(persistence.calls.close, 1)
  assert.equal(response.rawBody.includes('child-1'), false)
  assert.equal(response.rawBody.includes('parent-1'), false)
  assert.equal(response.rawBody.includes('SECRET'), false)
  assert.equal(response.rawBody.includes('cfg-provider'), false)
})

/* The route a child Session was created with is written before its first
 * request, so a row that is still waiting for an answer has something to show:
 * `model/selection` in current logs, the creation descriptor in older ones. */
function descriptor(seq, data) {
  return event(seq, 'subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'work', ...data })
}

function selection(seq, provider, model) {
  return event(seq, 'model/selection', { provider, model, reasoningEffort: 'high' })
}

test('a child that has not answered yet reports the route it was created with', async () => {
  const events = [
    descriptor(0, {}),
    selection(1, 'plusvibeapi', 'deepseek-v4.1-flash-1017'),
    event(2, 'turn/start', { turn: 1 }),
    event(3, 'step/start', { turn: 1, step: 1 }),
  ]
  const persistence = fakePersistence({ events })
  const response = await invoke(mount({}, persistence), { peer: owner, url: `${HISTORY}?childId=child-1` })

  assert.equal(response.status, 200)
  assert.deepEqual(response.body.current, { provider: 'plusvibeapi', model: 'deepseek-v4.1-flash-1017' })
  assert.equal(response.rawBody.includes('work'), false)
  assert.equal(response.rawBody.includes('high'), false)
})

test('an older child reports the route its creation descriptor recorded', async () => {
  const events = [
    descriptor(0, { agentProvider: 'zai-coding-cn', agentModel: 'glm-5.3-flash', agentReasoningEffort: 'high' }),
    event(1, 'turn/start', { turn: 1 }),
  ]
  const response = await invoke(mount({}, fakePersistence({ events })), { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.deepEqual(response.body.current, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
})

test('a descriptor without a complete agent pair is not a route', async () => {
  const withoutAgentPair = [
    descriptor(0, {}),
    event(1, 'turn/start', { turn: 1 }),
  ]
  const transportOnly = [
    descriptor(0, { agentProvider: 'zai-coding-cn' }),
    event(1, 'turn/start', { turn: 1 }),
  ]
  const partialSelection = [
    descriptor(0, {}),
    selection(1, 'plusvibeapi', ''),
    event(2, 'turn/start', { turn: 1 }),
  ]
  for (const events of [withoutAgentPair, transportOnly, partialSelection]) {
    const response = await invoke(mount({}, fakePersistence({ events })), {
      peer: owner,
      url: `${HISTORY}?childId=child-1`,
    })
    assert.equal(response.body.current, null)
    assert.equal(response.rawBody.includes('spawn'), false)
  }
})

test('an answered child still reports its answer, not the earlier creation route', async () => {
  const events = [
    descriptor(0, {}),
    selection(1, 'p1', 'm1'),
    event(2, 'turn/start', { turn: 1 }),
    assistant(5, { kind: 'model', provider: 'p2', model: 'm2' }),
  ]
  const response = await invoke(mount({}, fakePersistence({ events })), { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.deepEqual(response.body.current, { provider: 'p2', model: 'm2' })
})

test('a newest selection without a complete pair fails closed instead of reporting an older one', async () => {
  const events = [
    descriptor(0, {}),
    selection(1, 'p1', 'm1'),
    selection(6, 'p2', ''),
  ]
  const response = await invoke(mount({}, fakePersistence({ events })), { peer: owner, url: `${HISTORY}?childId=child-1` })

  assert.equal(response.body.current, null)
  assert.equal(response.rawBody.includes('m1'), false)
})

test('the newest own route wins, whether it is an answer or a selection', async () => {
  const selectionThenAnswer = [
    descriptor(0, {}),
    selection(1, 'p1', 'm1'),
    event(2, 'turn/start', { turn: 1 }),
    assistant(5, { kind: 'model', provider: 'p2', model: 'm2' }),
  ]
  const answered = await invoke(mount({}, fakePersistence({ events: selectionThenAnswer })), {
    peer: owner,
    url: `${HISTORY}?childId=child-1`,
  })
  assert.deepEqual(answered.body.current, { provider: 'p2', model: 'm2' })

  const answerThenSelection = [
    descriptor(0, {}),
    event(1, 'turn/start', { turn: 1 }),
    assistant(3, { kind: 'model', provider: 'p1', model: 'm1' }),
    selection(7, 'p2', 'm2'),
  ]
  const reselected = await invoke(mount({}, fakePersistence({ events: answerThenSelection })), {
    peer: owner,
    url: `${HISTORY}?childId=child-1`,
  })
  assert.deepEqual(reselected.body.current, { provider: 'p2', model: 'm2' })
})

test('a later selection before any answer outranks the creation one', async () => {
  const events = [
    descriptor(0, {}),
    selection(1, 'p1', 'm1'),
    event(2, 'turn/start', { turn: 1 }),
    selection(6, 'p2', 'm2'),
  ]
  const response = await invoke(mount({}, fakePersistence({ events })), { peer: owner, url: `${HISTORY}?childId=child-1` })

  assert.deepEqual(response.body.current, { provider: 'p2', model: 'm2' })
})

test('a descriptor written later belongs to another Session and is not this child route', async () => {
  const events = [
    descriptor(0, {}),
    event(1, 'turn/start', { turn: 1 }),
    descriptor(5, { agentProvider: 'grandchild-provider', agentModel: 'grandchild-model' }),
  ]
  const response = await invoke(mount({}, fakePersistence({ events })), { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.equal(response.body.current, null)
})

test('a descriptor in a partial tail window is never taken as this child creation record', async () => {
  const padding = Array.from({ length: 60 }, (_, index) => event(2 + index, 'tool/result', { callId: `call-${index}` }))
  const foreign = descriptor(62, { agentProvider: 'grandchild-provider', agentModel: 'grandchild-model' })
  const events = [descriptor(0, {}), event(1, 'turn/start', { turn: 1 }), ...padding, foreign]
  const persistence = fakePersistence({ events, eventCount: events.length })
  const route = mount({ historyChunkEvents: 50, historyMaxChunks: 3 }, persistence)

  const response = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })

  assert.equal(response.body.current, null)
  assert.equal(persistence.calls.read[0].offset, events.length - 50, 'the tail chunk does not reach the child start')
})

test('a tagged marker in a newer tail chunk stops the walk instead of reading the parent prefix', async () => {
  const events = [
    selection(0, 'parent-provider', 'parent-model'),
    event(1, 'session/end-seed', { inherited: true }),
    event(2, 'turn/start', { turn: 1 }),
  ]
  const persistence = fakePersistence({ events, eventCount: 3 })
  const route = mount({ historyChunkEvents: 2, historyMaxChunks: 3 }, persistence)

  const response = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })

  assert.equal(response.body.current, null)
  assert.equal(persistence.calls.read.length, 1, 'the older chunk with the parent route is never read')
  assert.equal(response.rawBody.includes('parent-model'), false)
})

test('a creation descriptor is used when the tail window starts at the child own first event', async () => {
  const events = Array.from({ length: 20 }, (_, seq) => event(seq, 'tool/result', { callId: `call-${seq}` }))
  events[0] = descriptor(0, { agentProvider: 'zai-coding-cn', agentModel: 'glm-5.3-flash' })
  const persistence = fakePersistence({ events, eventCount: events.length })
  const route = mount({ historyChunkEvents: 50, historyMaxChunks: 3 }, persistence)

  const response = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })

  assert.deepEqual(response.body.current, { provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
})

test('a forked child without its own answer reports no pair and never reads the inherited prefix', async () => {
  const inherited = [
    assistant(0, { kind: 'model', provider: 'parent-provider', model: 'parent-model' }),
    assistant(1, { kind: 'model', provider: 'parent-provider', model: 'parent-model' }),
  ]
  const own = [event(2, 'turn/start', { turn: 1 }), event(3, 'tool/call', { name: 'read' })]
  const events = [...inherited, ...own]
  const persistence = fakePersistence({
    events,
    header: { ...headerFor('child-1'), isSeeded: true },
    inheritedEventCount: 2,
  })
  const route = mount({}, persistence)

  const response = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })

  assert.equal(response.status, 200)
  assert.equal(response.body.current, null)
  assert.equal(persistence.calls.read.length, 1)
  assert.equal(persistence.calls.read[0].offset >= 2, true, 'read starts at the inherited boundary')
  assert.equal(persistence.calls.close, 1)
  assert.equal(response.rawBody.includes('parent-model'), false)
})

test('a forked child reports its own creation route, never the inherited one', async () => {
  const inherited = [
    selection(0, 'parent-provider', 'parent-model'),
    descriptor(1, { agentProvider: 'parent-provider', agentModel: 'parent-model' }),
  ]
  const own = [selection(2, 'own-provider', 'own-model'), event(3, 'turn/start', { turn: 1 })]
  const persistence = fakePersistence({ events: [...inherited, ...own], inheritedEventCount: 2 })
  const response = await invoke(mount({}, persistence), { peer: owner, url: `${HISTORY}?childId=child-1` })

  assert.deepEqual(response.body.current, { provider: 'own-provider', model: 'own-model' })
  assert.equal(response.rawBody.includes('parent-model'), false)

  const withoutOwn = await invoke(mount({}, fakePersistence({ events: [...inherited, event(2, 'turn/start', { turn: 1 })], inheritedEventCount: 2 })), {
    peer: owner,
    url: `${HISTORY}?childId=child-1`,
  })
  assert.equal(withoutOwn.body.current, null, 'only the inherited prefix carries a route')
})

test('a tagged inherited seed marker cuts the parent prefix even when the handle reports no boundary', async () => {
  const events = [
    assistant(0, { kind: 'model', provider: 'parent-provider', model: 'parent-model' }),
    event(1, 'session/end-seed', { inherited: true }),
    event(2, 'turn/start', { turn: 1 }),
    event(3, 'tool/call', { name: 'read' }),
  ]
  const withAnswer = [...events, assistant(4, { kind: 'model', provider: 'own-provider', model: 'own-model' })]

  const without = await invoke(mount({}, fakePersistence({ events })), {
    peer: owner,
    url: `${HISTORY}?childId=child-1`,
  })
  assert.equal(without.status, 200)
  assert.equal(without.body.current, null, 'no own answer after the fork cut')

  const withPair = await invoke(mount({}, fakePersistence({ events: withAnswer })), {
    peer: owner,
    url: `${HISTORY}?childId=child-1`,
  })
  assert.deepEqual(withPair.body.current, { provider: 'own-provider', model: 'own-model' })
})

test('an untagged restore marker in an unseeded log does not hide the child pair', async () => {
  const events = [
    assistant(0, { kind: 'model', provider: 'own-provider', model: 'own-model' }),
    event(1, 'turn/end', { turn: 1 }),
    event(2, 'session/end-seed', {}),
  ]
  const response = await invoke(mount({}, fakePersistence({ events })), {
    peer: owner,
    url: `${HISTORY}?childId=child-1`,
  })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.current, { provider: 'own-provider', model: 'own-model' })
})

test('missing, duplicate or malformed childId is invalid and never touches storage', async () => {
  const persistence = fakePersistence({ events: [] })
  const route = mount({}, persistence)

  for (const url of [
    HISTORY,
    `${HISTORY}?childId=`,
    `${HISTORY}?childId=child-1&childId=child-2`,
    `${HISTORY}?childId=..%2Fetc%2Fpasswd`,
    `${HISTORY}?childId=${'a'.repeat(200)}`,
    `${HISTORY}?childId=has%20space`,
  ]) {
    const response = await invoke(route, { peer: owner, url })
    assert.equal(response.status, 400, url)
    assert.equal(response.body.ok, false)
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.equal(response.rawBody.includes('etc'), false)
  }
  assert.equal(persistence.calls.stat.length, 0)
  assert.equal(persistence.calls.open.length, 0)
})

test('non-child, parentless and missing sessions fail closed without opening', async () => {
  const cases = [
    { name: 'plain session', snapshot: { header: { ...headerFor('child-1'), origin: undefined }, formatStatus: 'current', sizeBytes: 64 } },
    { name: 'side session', snapshot: { header: { ...headerFor('child-1'), origin: 'side' }, formatStatus: 'current', sizeBytes: 64 } },
    { name: 'parentless subagent', snapshot: { header: { ...headerFor('child-1'), parentSession: undefined }, formatStatus: 'current', sizeBytes: 64 } },
    { name: 'missing session', snapshot: undefined },
    { name: 'headerless snapshot', snapshot: { formatStatus: 'current', sizeBytes: 64 } },
  ]
  for (const entry of cases) {
    const persistence = fakePersistence({ snapshot: entry.snapshot, events: [] })
    const response = await invoke(mount({}, persistence), { peer: owner, url: `${HISTORY}?childId=child-1` })
    assert.equal(response.status, 200, entry.name)
    assert.equal(response.body.current, null, entry.name)
    assert.equal(persistence.calls.open.length, 0, entry.name)
  }

  const throwing = fakePersistence({
    stat() { throw new Error('corrupt log') },
    events: [],
  })
  const response = await invoke(mount({}, throwing), { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.equal(response.status, 200)
  assert.equal(response.body.current, null)
  assert.equal(throwing.calls.open.length, 0)
})

test('oversized and migration-required logs skip the expensive open', async () => {
  const oversized = fakePersistence({
    snapshot: { header: headerFor('child-1'), formatStatus: 'current', sizeBytes: 4096 },
    events: [],
  })
  const sizeResponse = await invoke(mount({ historyMaxBytes: 1024 }, oversized), {
    peer: owner,
    url: `${HISTORY}?childId=child-1`,
  })
  assert.equal(sizeResponse.body.current, null)
  assert.equal(oversized.calls.open.length, 0)

  const migrating = fakePersistence({
    snapshot: { header: headerFor('child-1'), formatStatus: 'migration-required', sizeBytes: 64 },
    events: [],
  })
  const migrationResponse = await invoke(mount({}, migrating), {
    peer: owner,
    url: `${HISTORY}?childId=child-1`,
  })
  assert.equal(migrationResponse.body.current, null)
  assert.equal(migrating.calls.open.length, 0)
})

test('a failing or throwing handle fails closed and is always closed', async () => {
  const openThrows = fakePersistence({
    events: [],
    open() { throw new Error('open failed') },
  })
  const openResponse = await invoke(mount({}, openThrows), { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.equal(openResponse.status, 200)
  assert.equal(openResponse.body.current, null)
  assert.equal(openThrows.calls.close, 0, 'nothing to close when open failed')

  const readThrows = fakePersistence({
    events: [],
    read() { throw new Error('read failed') },
  })
  const readResponse = await invoke(mount({}, readThrows), { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.equal(readResponse.status, 200)
  assert.equal(readResponse.body.current, null)
  assert.equal(readThrows.calls.close, 1)

  const malformed = fakePersistence({ events: [], read: () => ({ events: 'nope' }) })
  const malformedResponse = await invoke(mount({}, malformed), { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.equal(malformedResponse.status, 200)
  assert.equal(malformedResponse.body.current, null)
  assert.equal(malformed.calls.close, 1)
})

test('concurrent history requests for one child share a single read and the answer is cached', async () => {
  const events = [assistant(0, { kind: 'model', provider: 'p1', model: 'm1' })]
  const persistence = fakePersistence({ events })
  const route = mount({ historyCacheMs: 1000 }, persistence)

  const responses = await Promise.all(Array.from({ length: 6 }, () => invoke(route, {
    peer: owner,
    url: `${HISTORY}?childId=child-1`,
  })))
  for (const response of responses) assert.deepEqual(response.body.current, { provider: 'p1', model: 'm1' })
  assert.equal(persistence.calls.stat.length, 1, 'one stat for the concurrent burst')
  assert.equal(persistence.calls.open.length, 1, 'one open for the concurrent burst')
  assert.equal(persistence.calls.close, 1)

  const cached = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.deepEqual(cached.body.current, { provider: 'p1', model: 'm1' })
  assert.equal(persistence.calls.open.length, 1, 'the cached answer needs no second read')
})

test('a negative answer is cached briefly so a corrupt log is not rescanned on every hover', async () => {
  const persistence = fakePersistence({ events: [] })
  const route = mount({ historyNegativeCacheMs: 1000 }, persistence)
  await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })
  await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.equal(persistence.calls.stat.length, 1)
})

test('the answer is cached only for its configured lifetime', async () => {
  const events = [assistant(0, { kind: 'model', provider: 'p1', model: 'm1' })]
  const persistence = fakePersistence({ events })
  const route = mount({ historyCacheMs: 0, historyNegativeCacheMs: 0 }, persistence)
  const url = `${HISTORY}?childId=child-1`
  await invoke(route, { peer: owner, url })
  await delay(5)
  await invoke(route, { peer: owner, url })
  assert.equal(persistence.calls.open.length, 2, 'an expired answer is read again')
})

test('the lookup limiter refuses extra work instead of decoding more logs at once', async () => {
  const events = [assistant(0, { kind: 'model', provider: 'p1', model: 'm1' })]
  let inflight = 0
  let peak = 0
  const persistence = fakePersistence({
    events,
    async open() {
      inflight += 1
      peak = Math.max(peak, inflight)
      await delay(5)
      inflight -= 1
      return {
        header: headerFor('child'),
        inheritedEventCount: 0,
        async read(offset = 0, length = Number.MAX_SAFE_INTEGER) {
          return { eventState: 'detached', events: events.slice(offset, offset + length) }
        },
        async close() {},
      }
    },
  })
  const route = mount({ historyMaxConcurrent: 2 }, persistence)
  const responses = await Promise.all(['a', 'b', 'c', 'd'].map(id => invoke(route, {
    peer: owner,
    url: `${HISTORY}?childId=child-${id}`,
  })))
  assert.equal(peak, 2, 'no more than the configured number of decodes run at once')
  assert.equal(persistence.calls.open.length, 2, 'saturated requests are refused, not queued')
  assert.equal(responses.filter(response => response.body.current === null).length, 2)
})

test('disposing the service answers pending lookups instead of hanging them', async () => {
  let stats = 0
  const reader = new HistoryReader({
    config: { historyMaxConcurrent: 1, historyTimeoutMs: 10_000 },
    persistence: () => ({
      stat() { stats += 1; return new Promise(() => {}) },
      open() { throw new Error('unreachable') },
    }),
  })
  const first = reader.read('child-1')
  const second = reader.read('child-2')
  assert.equal(await second, null, 'a saturated reader answers at submission')
  assert.equal(stats, 1, 'the second child never starts storage work')
  reader.dispose()
  assert.equal(await first, null, 'the pending lookup is answered on dispose')
})

test('different children get independent lookups', async () => {
  const persistence = fakePersistence({
    events: id => [assistant(0, { kind: 'model', provider: id, model: `model-${id}` })],
  })
  const route = mount({}, persistence)
  const first = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })
  const second = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-2` })
  assert.deepEqual(first.body.current, { provider: 'child-1', model: 'model-child-1' })
  assert.deepEqual(second.body.current, { provider: 'child-2', model: 'model-child-2' })
  assert.equal(persistence.calls.open.length, 2)
})

test('without an event count the reader takes one bounded read and fails closed when it may be truncated', async () => {
  const events = Array.from({ length: 10 }, (_, seq) => assistant(seq, { kind: 'model', provider: 'p', model: `m${seq}` }))
  const persistence = fakePersistence({ events })
  const route = mount({ historyMaxEvents: 4 }, persistence)

  const response = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.equal(response.status, 200)
  assert.equal(response.body.current, null, 'a full bounded window cannot prove it holds the tail')
  assert.equal(persistence.calls.read.length, 1, 'no repeated rescans')
  assert.equal(persistence.calls.read[0].length, 4)
  assert.equal(persistence.calls.read[0].offset, 0)

  const short = fakePersistence({ events: events.slice(0, 3) })
  const shortResponse = await invoke(mount({ historyMaxEvents: 4 }, short), {
    peer: owner,
    url: `${HISTORY}?childId=child-1`,
  })
  assert.deepEqual(shortResponse.body.current, { provider: 'p', model: 'm2' })
  assert.equal(short.calls.read.length, 1)
})

test('when the backend publishes eventCount the reader walks bounded tail chunks only', async () => {
  const events = Array.from({ length: 1000 }, (_, seq) => event(seq, 'tool/result', { callId: `call-${seq}` }))
  events[999] = assistant(999, { kind: 'model', provider: 'tail-provider', model: 'tail-model' })
  const persistence = fakePersistence({ events, eventCount: 1000 })
  const route = mount({ historyChunkEvents: 50, historyMaxChunks: 3 }, persistence)

  const response = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.deepEqual(response.body.current, { provider: 'tail-provider', model: 'tail-model' })
  assert.equal(persistence.calls.read.length, 1)
  assert.equal(persistence.calls.read[0].offset, 950)
  assert.equal(persistence.calls.read[0].length, 50)
  assert.equal(persistence.calls.close, 1)

  const withoutPair = Array.from({ length: 1000 }, (_, seq) => event(seq, 'tool/result', { callId: `call-${seq}` }))
  const empty = fakePersistence({ events: withoutPair, eventCount: 1000 })
  const missing = await invoke(mount({ historyChunkEvents: 50, historyMaxChunks: 3 }, empty), {
    peer: owner,
    url: `${HISTORY}?childId=child-1`,
  })
  assert.equal(missing.body.current, null)
  assert.equal(empty.calls.read.length, 3, 'tail probing is bounded')
  assert.deepEqual(empty.calls.read.map(entry => entry.offset), [950, 900, 850])
})

test('a hanging storage call is cancelled and answered as no history', async () => {
  const persistence = fakePersistence({
    events: [],
    open(id, access, opts) {
      return new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      })
    },
  })
  const route = mount({ historyTimeoutMs: 50 }, persistence)
  const started = Date.now()
  const response = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.equal(response.status, 200)
  assert.equal(response.body.current, null)
  assert.ok(Date.now() - started < 2000, 'the request is bounded by the history timeout')
})

test('a timed-out backend that ignores the abort keeps its slot instead of multiplying decodes', async () => {
  let stats = 0
  const persistence = fakePersistence({
    events: [],
    /* This backend never settles and ignores the signal: the only way to keep
     * the number of live decodes bounded is to keep the permit with the work. */
    stat() {
      stats += 1
      return new Promise(() => {})
    },
  })
  const route = mount({ historyTimeoutMs: 50, historyMaxConcurrent: 1 }, persistence)
  const url = `${HISTORY}?childId=child-1`

  const first = await invoke(route, { peer: owner, url })
  assert.equal(first.body.current, null, 'the first request answers at the timeout')
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await delay(60)
    const response = await invoke(route, { peer: owner, url })
    assert.equal(response.body.current, null)
  }
  assert.equal(stats, 1, 'a timed-out lookup is never replaced by a new decode')

  const other = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-2` })
  assert.equal(other.body.current, null, 'a saturated reader answers immediately')
  assert.equal(stats, 1, 'saturation refuses new work instead of queueing it')
})

test('a handle that arrives after the timeout is closed and never answered', async () => {
  const events = [assistant(0, { kind: 'model', provider: 'late', model: 'late' })]
  let release
  const late = new Promise(resolve => { release = resolve })
  const persistence = fakePersistence({ events, open: () => late })
  const route = mount({ historyTimeoutMs: 50 }, persistence)

  const response = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.equal(response.body.current, null)

  release({
    header: headerFor('child-1'),
    inheritedEventCount: 0,
    async read() { return { eventState: 'detached', events } },
    async close() { persistence.calls.close += 1 },
  })
  await delay(50)
  assert.equal(persistence.calls.close, 1, 'the late handle is still closed')
})

test('non-owner, absent peer and cross-site requests are refused before storage work', async () => {
  const persistence = fakePersistence({ events: [] })
  const route = mount({}, persistence)
  const url = `${HISTORY}?childId=child-1`
  for (const options of [
    { peer: { principal: { kind: 'guest' } }, headers: { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:43961', host: '127.0.0.1:43961' } },
    { peer: undefined, headers: desktopHeaders },
    { peer: owner, headers: { 'sec-fetch-site': 'cross-site' } },
  ]) {
    const response = await invoke(route, { ...options, url })
    assert.equal(response.status, 403)
    assert.equal(response.body.ok, false)
  }
  assert.equal(persistence.calls.stat.length, 0)
  assert.equal(persistence.calls.open.length, 0)
})

test('without the persistence service live state still works and history fails closed', async () => {
  const route = mount({}, undefined)
  const state = await invoke(route, { peer: owner })
  assert.equal(state.status, 200)
  assert.equal(state.body.ok, true)

  const history = await invoke(route, { peer: owner, url: `${HISTORY}?childId=child-1` })
  assert.equal(history.status, 200)
  assert.equal(history.body.current, null)
})

test('unknown paths and methods under the prefix stay 404', async () => {
  const persistence = fakePersistence({ events: [] })
  const route = mount({}, persistence)
  const other = await invoke(route, { peer: owner, url: `${API}/other?childId=child-1` })
  assert.equal(other.status, 404)
  const post = await invoke(route, { peer: owner, method: 'POST', url: `${HISTORY}?childId=child-1` })
  assert.equal(post.status, 404)
  assert.equal(persistence.calls.open.length, 0)
})
