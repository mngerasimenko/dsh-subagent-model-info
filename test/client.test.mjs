import assert from 'node:assert/strict'
import { setImmediate as nextTurn } from 'node:timers/promises'
import test from 'node:test'

/* The shipped client module is a `window.__ModuleLoader__` factory, so the test
 * installs the loader before importing the real file and receives the module
 * exports from the factory. The React below is a tiny hook host: `useState`
 * and `useEffect` keep their slots between renders of the same mount, so the
 * hover component's fetch state and cleanups are observable without a DOM. */
let entry
globalThis.window = {
  __ModuleLoader__: {
    load(value) {
      entry = value
    },
  },
}
await import('../lib/client.js')

assert.equal(entry.id, 'dsh-subagent-model-info')

let activeMount = null

const React = {
  createElement(type, props, ...children) {
    if (typeof type === 'function') return type({ ...props, children })
    return { type, props: props || {}, children }
  },
  useEffect(callback, deps) {
    const mount = activeMount
    const index = mount.index++
    const previous = mount.effects[index]
    const changed = !previous || !deps || !previous.deps
      || deps.length !== previous.deps.length
      || deps.some((value, i) => !Object.is(value, previous.deps[i]))
    if (!changed) return
    if (previous && previous.cleanup) previous.cleanup()
    mount.effects[index] = { deps, cleanup: callback() }
  },
  useState(initial) {
    const mount = activeMount
    const index = mount.index++
    if (!(index in mount.states)) {
      mount.states[index] = typeof initial === 'function' ? initial() : initial
    }
    return [mount.states[index], value => {
      mount.states[index] = typeof value === 'function' ? value(mount.states[index]) : value
    }]
  },
  useSyncExternalStore(subscribe, getSnapshot) {
    const mount = activeMount
    const index = mount.index++
    const slot = mount.states[index] || (mount.states[index] = { unsubscribe: null })
    if (!slot.unsubscribe) {
      slot.unsubscribe = subscribe(() => {})
      mount.cleanups.push(() => {
        if (slot.unsubscribe) {
          slot.unsubscribe()
          slot.unsubscribe = null
        }
      })
    }
    return getSnapshot()
  },
}

const client = entry.factory(id => {
  if (id === 'react') return React
  throw new Error(`unexpected require: ${id}`)
})
const {
  API,
  HISTORY,
  KEY,
  ModelDetails,
  NS,
  SLOT,
  apply,
  badgeLabels,
  createModelBadgeClient,
  historyUrl,
  modelSignature,
  modelText,
  selectObservedModel,
} = client

const flush = () => nextTurn()

function response(children, uiRefreshMs = 1000) {
  return {
    ok: true,
    async json() {
      return { ok: true, children, config: { uiRefreshMs } }
    },
  }
}

function jsonResponse(body, ok = true) {
  return {
    ok,
    async json() {
      return body
    },
  }
}

function observed(provider = 'deepseek', model = 'deepseek-v4.1') {
  return { current: { provider, model } }
}

/* Minimal mount: one component instance keeps its hook slots across renders,
 * like React would, and `unmount` runs effect and subscribe cleanups. */
function mountComponent(Component, props) {
  const mount = { index: 0, states: [], effects: [], cleanups: [] }
  let tree = null
  function render(nextProps = props) {
    activeMount = mount
    mount.index = 0
    try {
      tree = Component(nextProps)
    } finally {
      activeMount = null
    }
    return tree
  }
  render()
  return {
    render,
    get tree() {
      return tree
    },
    unmount() {
      for (const effect of mount.effects) if (effect && effect.cleanup) effect.cleanup()
      for (const cleanup of mount.cleanups) cleanup()
      mount.effects = []
      mount.cleanups = []
    },
  }
}

/* Records every HTTP call. `rejectOnAbort: false` models a response that still
 * arrives after the client aborted it, so the component's own cancellation
 * guard is what has to reject the stale pair. */
function createHttp({ rejectOnAbort = true } = {}) {
  const calls = []
  const fetch = (url, init) => new Promise((resolve, reject) => {
    const call = { url, init, aborted: false, resolve, reject }
    calls.push(call)
    init?.signal?.addEventListener('abort', () => {
      call.aborted = true
      if (!rejectOnAbort) return
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    })
  })
  const http = {
    calls,
    fetch,
    stateCalls() {
      return calls.filter(call => call.url === API)
    },
    historyCalls() {
      return calls.filter(call => call.url.startsWith(`${HISTORY}?`))
    },
    async settle(call, body, ok = true) {
      call.resolve(jsonResponse(body, ok))
      await flush()
      await flush()
    },
    async settleState(children, uiRefreshMs = 1000) {
      await http.settle(http.stateCalls().at(-1), { ok: true, children, config: { uiRefreshMs } })
    },
    async settleHistory(current, call = http.historyCalls().at(-1), ok = true) {
      await http.settle(call, { ok: true, current }, ok)
    },
  }
  return http
}

function fakeTimers() {
  const timers = []
  const cleared = []
  return {
    timers,
    cleared,
    setTimeout(fn, ms) {
      timers.push({ fn, ms, id: timers.length + 1 })
      return timers.length
    },
    clearTimeout(id) {
      cleared.push(id)
    },
  }
}

function makeContext(locale) {
  const injections = []
  const registrations = []
  const effects = []
  return {
    injections,
    registrations,
    effects,
    ctx: {
      effect(callback, label) {
        const dispose = callback()
        effects.push({ label, dispose })
        return dispose
      },
      slots: {
        inject(name, callback) {
          injections.push(name)
          return callback()
        },
        register(options, Component) {
          registrations.push({ options, Component })
          return () => {}
        },
      },
      ...(locale === undefined ? {} : { locale }),
    },
  }
}

const RU = Object.freeze({ provider: 'Провайдер', model: 'Модель' })

function makeLocale(dict = RU) {
  const listeners = new Set()
  const registered = []
  return {
    registered,
    register(ns, dicts) {
      registered.push({ ns, dicts })
      return () => {}
    },
    bind() {
      return key => (dict && key in dict ? dict[key] : key)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    notify() {
      for (const listener of [...listeners]) listener()
    },
  }
}

function badgeHarness({ locale = makeLocale(), rejectOnAbort } = {}) {
  const http = createHttp({ rejectOnAbort })
  const timers = fakeTimers()
  const store = createModelBadgeClient({
    fetch: http.fetch,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })
  const ctx = { locale }
  return {
    http,
    timers,
    client: store,
    ctx,
    mount(itemId) {
      return mountComponent(ModelDetails, { itemId, client: store, ctx })
    },
  }
}

/* Polling tests still drive the shared store directly. */
function harness() {
  const requests = []
  const timers = []
  const cleared = []
  const pending = []
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    requests.push({ url, init })
    pending.push({ resolve, reject })
    init?.signal?.addEventListener('abort', () => {
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    })
  })
  const modelClient = createModelBadgeClient({
    fetch: fetchImpl,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms, id: timers.length + 1 })
      return timers.length
    },
    clearTimeout: id => {
      cleared.push(id)
    },
  })
  return {
    modelClient,
    requests,
    timers,
    cleared,
    pending,
    async respond(children, uiRefreshMs) {
      pending.at(-1).resolve(response(children, uiRefreshMs))
      await flush()
      await flush()
    },
  }
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.children) return node.children.map(textOf).join('')
  return ''
}

function renderedLines(tree) {
  return tree.children.map(textOf)
}

test('selects only the complete last observed provider/model of one child', () => {
  const children = {
    child: observed(),
    external: { current: null },
    routeOnly: { current: null, routes: [{ provider: 'x', model: 'y', requests: 1 }] },
    providerOnly: { current: { provider: 'x' } },
    blank: { current: { provider: '  ', model: 'y' } },
  }
  assert.deepEqual(selectObservedModel(children, 'child'), { provider: 'deepseek', model: 'deepseek-v4.1' })
  assert.equal(selectObservedModel(children, 'external'), null)
  assert.equal(selectObservedModel(children, 'routeOnly'), null)
  assert.equal(selectObservedModel(children, 'providerOnly'), null)
  assert.equal(selectObservedModel(children, 'blank'), null)
  assert.equal(selectObservedModel(children, 'missing'), null)
  assert.equal(selectObservedModel(undefined, 'child'), null)
  assert.equal(selectObservedModel(children, undefined), null)
})

test('formats exactly provider/model and ignores incomplete observations', () => {
  assert.equal(modelText({ provider: 'deepseek', model: 'deepseek-v4.1' }), 'deepseek/deepseek-v4.1')
  assert.equal(modelText(null), '')
})

test('model signature changes only when a visible provider/model changes', () => {
  assert.equal(modelSignature({ a: observed() }), modelSignature({ a: observed() }))
  assert.notEqual(modelSignature({ a: observed() }), modelSignature({ a: observed('deepseek', 'other') }))
  assert.equal(modelSignature({ a: { current: null }, b: { current: null } }), '')
  assert.equal(modelSignature(undefined), '')
})

test('history route encodes the exact mounted child id', () => {
  assert.equal(HISTORY, '/api/subagent-model-visibility/v1/history')
  assert.equal(historyUrl('child-1'), `${HISTORY}?childId=child-1`)
  assert.equal(historyUrl('a b/c?d'), `${HISTORY}?childId=a%20b%2Fc%3Fd`)
  assert.equal(historyUrl(42), `${HISTORY}?childId=42`)
})

test('badge labels localize provider and model separately', () => {
  const locale = makeLocale({ provider: 'Поставщик', model: 'Модель' })
  assert.deepEqual(badgeLabels({ locale }), { provider: 'Поставщик', model: 'Модель' })
  globalThis.document = { documentElement: { lang: 'ru-RU' } }
  try {
    assert.deepEqual(badgeLabels({}), { provider: 'Провайдер', model: 'Модель' })
    globalThis.document.documentElement.lang = 'en-US'
    assert.deepEqual(badgeLabels({}), { provider: 'Provider', model: 'Model' })
  } finally {
    delete globalThis.document
  }
})

test('does not fetch before the first detail subscribes', () => {
  const { modelClient, requests } = harness()
  assert.equal(requests.length, 0)
  assert.deepEqual(modelClient.getSnapshot(), { children: {} })
})

test('one shared request for two mounted details and no duplicate polling', async () => {
  const h = harness()
  const first = []
  const second = []
  const offFirst = h.modelClient.subscribe(() => first.push('render'))
  const offSecond = h.modelClient.subscribe(() => second.push('render'))
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0].url, API)
  assert.equal(h.requests[0].init.credentials, 'same-origin')

  await h.respond({ child: observed() }, 2500)
  assert.deepEqual(first, ['render'])
  assert.deepEqual(second, ['render'])
  assert.deepEqual(selectObservedModel(h.modelClient.getSnapshot().children, 'child'), {
    provider: 'deepseek',
    model: 'deepseek-v4.1',
  })
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].ms, 2500)

  h.timers[0].fn()
  assert.equal(h.requests.length, 2)
  await h.respond({ child: observed() }, 2500)
  assert.deepEqual(first, ['render'])
  assert.deepEqual(second, ['render'])
  assert.equal(h.timers.length, 2)

  offFirst()
  offSecond()
  assert.deepEqual(h.cleared, [2])
})

test('aborts an in-flight request when the last detail unmounts', () => {
  const h = harness()
  const off = h.modelClient.subscribe(() => {})
  assert.equal(h.requests.length, 1)
  off()
  assert.equal(h.requests[0].init.signal.aborted, true)
  assert.equal(h.timers.length, 0)
})

test('restarts polling for the current subscriber after a delayed stale abort settles', async () => {
  const requests = []
  const pending = []
  const timers = []
  const modelClient = createModelBadgeClient({
    fetch: (url, init) => new Promise((resolve, reject) => {
      requests.push({ url, init })
      pending.push({ resolve, reject })
    }),
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms })
      return timers.length
    },
    clearTimeout: () => {},
  })

  const seen = []
  const offFirst = modelClient.subscribe(() => seen.push('first'))
  assert.equal(requests.length, 1)
  offFirst()
  assert.equal(requests[0].init.signal.aborted, true)

  const offSecond = modelClient.subscribe(() => seen.push('second'))
  assert.equal(requests.length, 1, 'resubscribe must not overlap the aborted fetch')

  const abortError = new Error('aborted')
  abortError.name = 'AbortError'
  pending[0].reject(abortError)
  await flush()
  await flush()

  assert.equal(requests.length, 2, 'stale completion must restart the current epoch')
  assert.equal(requests[1].init.signal.aborted, false)
  assert.equal(typeof offSecond, 'function')

  pending[1].resolve(response({ child: observed() }, 1200))
  await flush()
  await flush()
  assert.deepEqual(seen, ['second'])
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 1200)

  offSecond()
})

test('apply registers the keyed subagents slot without DOM, fetch or polling', () => {
  const fetchCalls = []
  globalThis.fetch = (...args) => {
    fetchCalls.push(args)
    return Promise.resolve(response({ child: observed() }))
  }
  let domTouched = false
  globalThis.document = new Proxy({}, {
    get() {
      domTouched = true
      throw new Error('apply must not touch the DOM')
    },
  })
  const fake = makeContext()
  try {
    assert.doesNotThrow(() => apply(fake.ctx))
    assert.equal(domTouched, false)
    assert.equal(fetchCalls.length, 0)
    assert.equal(globalThis.window.__dshSubagentModelVisibilityShared, undefined)
    assert.deepEqual(fake.injections, [SLOT])
    assert.equal(fake.registrations.length, 1)
    assert.deepEqual(fake.registrations[0].options, { name: SLOT, key: KEY })
    assert.equal(typeof fake.registrations[0].Component, 'function')
    assert.deepEqual(client.inject, ['slots', 'locale'])
  } finally {
    delete globalThis.document
    delete globalThis.fetch
  }
})

test('registers badge label dictionaries for every DSH UI language through the client locale service', () => {
  const locale = makeLocale()
  const fake = makeContext(locale)
  apply(fake.ctx)
  assert.deepEqual(locale.registered, [{
    ns: NS,
    dicts: {
      zh: { provider: '提供方', model: '模型' },
      en: { provider: 'Provider', model: 'Model' },
      ja: { provider: 'プロバイダー', model: 'モデル' },
      es: { provider: 'Proveedor', model: 'Modelo' },
      fr: { provider: 'Fournisseur', model: 'Modèle' },
      de: { provider: 'Anbieter', model: 'Modell' },
      ru: { provider: 'Провайдер', model: 'Модель' },
      pt: { provider: 'Provedor', model: 'Modelo' },
    },
  }])
})

test('renders English badge labels when the active locale resolves to English', async () => {
  const h = badgeHarness({ locale: makeLocale({ provider: 'Provider', model: 'Model' }) })
  const dummy = h.client.subscribe(() => {})
  await h.http.settleState({ child: observed('live', 'live-model') })
  dummy()
  try {
    const mount = h.mount('child')
    assert.deepEqual(renderedLines(mount.tree), ['Provider: live', 'Model: live-model'])
  } finally {
    h.client.dispose()
  }
})

test('renders two separately localized lines for a live pair and skips history', async () => {
  const h = badgeHarness()
  const dummy = h.client.subscribe(() => {})
  await h.http.settleState({ child: observed('live', 'live-model') })
  dummy()
  try {
    const mount = h.mount('child')
    assert.equal(h.http.historyCalls().length, 0, 'a live pair needs no history request')
    assert.equal(mount.tree.props['data-subagent-source'], 'live')
    assert.deepEqual(renderedLines(mount.tree), ['Провайдер: live', 'Модель: live-model'])
  } finally {
    h.client.dispose()
  }
})

test('falls back to the mounted row history exactly once', async () => {
  const h = badgeHarness()
  const mount = h.mount('child-1')
  const call = h.http.historyCalls().at(-1)
  assert.equal(h.http.historyCalls().length, 1)
  assert.equal(call.url, historyUrl('child-1'))
  assert.equal(mount.tree, null)

  await h.http.settleHistory({ provider: 'deepseek', model: 'deepseek-v4.1' })
  mount.render()

  assert.equal(mount.tree.props['data-subagent-source'], 'history')
  assert.equal(mount.tree.props['data-subagent-provider'], 'deepseek')
  assert.equal(mount.tree.props['data-subagent-model'], 'deepseek-v4.1')
  assert.deepEqual(renderedLines(mount.tree), ['Провайдер: deepseek', 'Модель: deepseek-v4.1'])

  mount.render()
  assert.equal(h.http.historyCalls().length, 1, 'history is fetched once per mount, not polled')
  mount.unmount()
  h.client.dispose()
})

test('live pair wins and a late history response cannot overwrite it', async () => {
  const h = badgeHarness({ rejectOnAbort: false })
  const mount = h.mount('child')
  const historyCall = h.http.historyCalls().at(-1)

  await h.http.settleState({ child: observed('live', 'live-model') })
  mount.render()
  assert.equal(mount.tree.props['data-subagent-source'], 'live')

  await h.http.settle(historyCall, { ok: true, current: { provider: 'history', model: 'old-model' } })
  mount.render()
  assert.equal(mount.tree.props['data-subagent-source'], 'live')
  assert.deepEqual(renderedLines(mount.tree), ['Провайдер: live', 'Модель: live-model'])

  mount.unmount()
  h.client.dispose()
})

test('history is decided at mount and is not refetched when the live pair changes', async () => {
  const h = badgeHarness()
  const mount = h.mount('child')
  assert.equal(h.http.historyCalls().length, 1, 'mount without a live pair asks once')

  await h.http.settleHistory({ provider: 'history', model: 'old-model' })
  mount.render()

  await h.http.settleState({ child: observed('live', 'live-model') })
  mount.render()
  assert.equal(mount.tree.props['data-subagent-source'], 'live')
  assert.equal(h.http.historyCalls().length, 1, 'a live pair must not start another history read')

  h.timers.timers.at(-1).fn()
  await flush()
  await flush()
  await h.http.settleState({})
  mount.render()
  assert.equal(h.http.historyCalls().length, 1, 'losing the live pair must not refetch history')
  assert.equal(mount.tree.props['data-subagent-source'], 'history')
  assert.deepEqual(renderedLines(mount.tree), ['Провайдер: history', 'Модель: old-model'])

  mount.unmount()
  h.client.dispose()
})

test('a row mounted with a live pair never asks for history afterwards', async () => {
  const h = badgeHarness()
  const dummy = h.client.subscribe(() => {})
  await h.http.settleState({ child: observed('live', 'live-model') })
  dummy()

  const mount = h.mount('child')
  assert.equal(mount.tree.props['data-subagent-source'], 'live')
  assert.equal(h.http.historyCalls().length, 0, 'live pair at mount needs no history')

  await h.http.settleState({})
  mount.render()
  assert.equal(mount.tree, null)
  assert.equal(h.http.historyCalls().length, 0, 'losing the live pair must not start history')

  mount.unmount()
  h.client.dispose()
})

test('a live pair replaces a history fallback already on screen', async () => {
  const h = badgeHarness()
  const mount = h.mount('child')
  await h.http.settleHistory({ provider: 'history', model: 'old-model' })
  mount.render()
  assert.equal(mount.tree.props['data-subagent-source'], 'history')

  await h.http.settleState({ child: observed('live', 'live-model') })
  mount.render()
  assert.equal(mount.tree.props['data-subagent-source'], 'live')
  assert.deepEqual(renderedLines(mount.tree), ['Провайдер: live', 'Модель: live-model'])

  mount.unmount()
  h.client.dispose()
})

test('renders nothing when history has no complete pair', async () => {
  const missing = badgeHarness()
  const unknown = missing.mount('ghost')
  await missing.http.settleHistory(null)
  unknown.render()
  assert.equal(unknown.tree, null)
  assert.equal(missing.http.historyCalls().length, 1)
  unknown.unmount()
  missing.client.dispose()

  const partial = badgeHarness()
  const incomplete = partial.mount('ghost')
  await partial.http.settleHistory({ provider: 'only-provider' })
  incomplete.render()
  assert.equal(incomplete.tree, null)
  incomplete.unmount()
  partial.client.dispose()
})

test('an old row history cannot paint after the row id changes', async () => {
  const h = badgeHarness({ rejectOnAbort: false })
  const mount = mountComponent(ModelDetails, { itemId: 'old', client: h.client, ctx: h.ctx })
  const oldCall = h.http.historyCalls().at(-1)
  assert.equal(oldCall.url, historyUrl('old'))

  mount.render({ itemId: 'new', client: h.client, ctx: h.ctx })
  const newCall = h.http.historyCalls().at(-1)
  assert.equal(oldCall.aborted, true)
  assert.equal(newCall.url, historyUrl('new'))

  await h.http.settle(oldCall, { ok: true, current: { provider: 'old', model: 'old-model' } })
  mount.render({ itemId: 'new', client: h.client, ctx: h.ctx })
  assert.equal(mount.tree, null, 'stale old row must stay invisible')

  await h.http.settle(newCall, { ok: true, current: { provider: 'new', model: 'new-model' } })
  mount.render({ itemId: 'new', client: h.client, ctx: h.ctx })
  assert.deepEqual(renderedLines(mount.tree), ['Провайдер: new', 'Модель: new-model'])

  mount.unmount()
  h.client.dispose()
})

test('a late old mount cannot paint into a reopened row', async () => {
  const h = badgeHarness({ rejectOnAbort: false })
  const first = h.mount('old')
  const oldCall = h.http.historyCalls().at(-1)
  first.unmount()
  assert.equal(oldCall.aborted, true)

  const second = h.mount('new')
  const newCall = h.http.historyCalls().at(-1)
  assert.equal(newCall.url, historyUrl('new'))

  await h.http.settle(oldCall, { ok: true, current: { provider: 'old', model: 'old-model' } })
  second.render()
  assert.equal(second.tree, null, 'old mount must not paint in the new row')

  await h.http.settle(newCall, { ok: true, current: { provider: 'new', model: 'new-model' } })
  second.render()
  assert.deepEqual(renderedLines(second.tree), ['Провайдер: new', 'Модель: new-model'])

  second.unmount()
  h.client.dispose()
})

test('reopening the same row fetches history again instead of reusing the old mount', async () => {
  const h = badgeHarness()
  const first = h.mount('child')
  first.unmount()
  const second = h.mount('child')
  assert.equal(h.http.historyCalls().length, 2)
  assert.equal(h.http.historyCalls()[1].url, historyUrl('child'))

  await h.http.settleHistory({ provider: 'deepseek', model: 'deepseek-v4.1' })
  second.render()
  assert.deepEqual(renderedLines(second.tree), ['Провайдер: deepseek', 'Модель: deepseek-v4.1'])

  second.unmount()
  h.client.dispose()
})

test('live polling continues without extra history requests', async () => {
  const h = badgeHarness()
  const mount = h.mount('child')
  await h.http.settleHistory({ provider: 'deepseek', model: 'deepseek-v4.1' })
  mount.render()
  assert.equal(h.http.historyCalls().length, 1)

  await h.http.settleState({ child: observed() })
  mount.render()
  assert.equal(h.timers.timers.length, 1)
  h.timers.timers[0].fn()
  await flush()
  await flush()
  await h.http.settleState({ child: observed() })
  mount.render()
  assert.equal(h.http.historyCalls().length, 1, 'live polling must not refetch history')

  mount.unmount()
  h.client.dispose()
})

test('registered hover detail renders the live pair through the native slot', async () => {
  const http = createHttp()
  const previousFetch = globalThis.fetch
  globalThis.fetch = http.fetch
  const locale = makeLocale()
  const fake = makeContext(locale)
  try {
    apply(fake.ctx)
    const Component = fake.registrations[0].Component
    assert.equal(http.calls.length, 0)
    const mount = mountComponent(Component, { itemId: 'child' })
    assert.equal(mount.tree, null)

    await http.settleState({ child: observed() })
    mount.render()
    assert.equal(mount.tree.props['data-subagent-source'], 'live')
    assert.deepEqual(renderedLines(mount.tree), ['Провайдер: deepseek', 'Модель: deepseek-v4.1'])
    mount.unmount()
  } finally {
    if (fake.effects[0]) fake.effects[0].dispose()
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  }
})

test('registered hover detail falls back to its mounted row history', async () => {
  const http = createHttp()
  const previousFetch = globalThis.fetch
  globalThis.fetch = http.fetch
  const fake = makeContext(makeLocale())
  try {
    apply(fake.ctx)
    const Component = fake.registrations[0].Component
    const mount = mountComponent(Component, { itemId: 'child 1' })
    assert.equal(http.historyCalls().length, 1)
    assert.equal(http.historyCalls()[0].url, historyUrl('child 1'))

    await http.settleHistory({ provider: 'deepseek', model: 'deepseek-v4.1' })
    mount.render()
    assert.equal(mount.tree.props['data-subagent-source'], 'history')
    assert.deepEqual(renderedLines(mount.tree), ['Провайдер: deepseek', 'Модель: deepseek-v4.1'])
    mount.unmount()
  } finally {
    if (fake.effects[0]) fake.effects[0].dispose()
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  }
})
