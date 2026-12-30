/**
 * Historical model-pair lookup for a child Session.
 *
 * The live route can only answer for children this process has observed. This
 * reader answers the other half: the last model route recorded in the child's
 * own stored log, so a hover detail still shows a pair for a session from an
 * earlier run.
 *
 * Contract with the installed public `sessionPersistence` service:
 *  - `stat(id, { signal })` is cheap: it returns the header, an optional
 *    `formatStatus`, and a byte size for the JSONL backend. It never returns
 *    an event count there, so a reader cannot slice the log by index.
 *  - `open(id, 'read', { signal })` decodes the whole physical artifact.
 *  - `handle.read(offset, length, { signal })` decodes that artifact again and
 *    returns a slice, so every extra read costs a full decode. A lookup must
 *    therefore read once, in a bounded window, instead of rescanning the log.
 *  - `handle.inheritedEventCount` is the exact fork-prefix length; the parent's
 *    events are not the child's own observation.
 *
 * Any doubt (missing child, non-subagent origin, corrupt log, oversized
 * artifact, missing persistence, timeout) resolves to `null`: the badge stays
 * the ordinary one.
 */

const DEFAULTS = Object.freeze({
  timeoutMs: 2000,
  maxBytes: 4 * 1024 * 1024,
  maxEvents: 4000,
  chunkEvents: 400,
  maxChunks: 3,
  cacheMs: 60_000,
  negativeCacheMs: 10_000,
  maxConcurrent: 2,
  maxCached: 128,
})

const FIELDS = Object.freeze({ provider: 160, model: 240 })

function int(value, fallback, min, max) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback
}

export function historyConfig(config = {}) {
  return {
    timeoutMs: int(config.historyTimeoutMs, DEFAULTS.timeoutMs, 50, 30_000),
    maxBytes: int(config.historyMaxBytes, DEFAULTS.maxBytes, 512, 64 * 1024 * 1024),
    maxEvents: int(config.historyMaxEvents, DEFAULTS.maxEvents, 1, 50_000),
    chunkEvents: int(config.historyChunkEvents, DEFAULTS.chunkEvents, 1, 10_000),
    maxChunks: int(config.historyMaxChunks, DEFAULTS.maxChunks, 1, 16),
    cacheMs: int(config.historyCacheMs, DEFAULTS.cacheMs, 0, 24 * 60 * 60 * 1000),
    negativeCacheMs: int(config.historyNegativeCacheMs, DEFAULTS.negativeCacheMs, 0, 60 * 60 * 1000),
    maxConcurrent: int(config.historyMaxConcurrent, DEFAULTS.maxConcurrent, 1, 16),
    maxCached: int(config.historyMaxCached, DEFAULTS.maxCached, 1, 4096),
  }
}

/* A stored route field is display text, not an opaque credential: drop control
 * characters, trim and cap it so a corrupt log cannot paint the subtle line
 * with arbitrary content. */
function cleanField(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return text ? text.slice(0, max) : ''
}

/**
 * The only authoritative historical observation: the child's own complete
 * `assistant/message.data.message.source` model pair. Configuration sources,
 * tool routes and partial pairs are not observations.
 */
export function pairFromEvent(event) {
  if (!event || event.type !== 'assistant/message') return null
  const source = event.data?.message?.source
  if (!source || typeof source !== 'object' || source.kind !== 'model') return null
  const provider = cleanField(source.provider, FIELDS.provider)
  const model = cleanField(source.model, FIELDS.model)
  return provider && model ? { provider, model } : null
}

/* The last complete pair at or after the fork cut. A tagged `session/end-seed`
 * marker is the current Session's cut; untagged markers belong to ordinary
 * restore/replay boundaries and must not hide real history. */
function pickPair(events, boundary, base = boundary) {
  const seqOf = (event, index) => (event && Number.isSafeInteger(event.seq) ? event.seq : base + index)
  let cut = boundary
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'session/end-seed' && event.data?.inherited === true) {
      cut = Math.max(cut, seqOf(event, index) + 1)
      break
    }
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (seqOf(events[index], index) < cut) break
    const pair = pairFromEvent(events[index])
    if (pair) return pair
  }
  return null
}

export class HistoryReader {
  constructor(options = {}) {
    this.config = historyConfig(options.config || {})
    this.persistence = typeof options.persistence === 'function' ? options.persistence : () => undefined
    /* Settled answers only: an in-flight lookup is never cached and never
     * evicted, so expiry cannot start a second decode of the same log. */
    this.cache = new Map()
    this.inflight = new Map()
    this.active = 0
    this.closed = false
  }

  /**
   * One answer per child. Concurrent callers share a single lookup
   * (single-flight), and its settled value is reused until its TTL expires so a
   * burst of hovers cannot re-decode the same log. When every slot is busy the
   * reader answers `null` immediately instead of queueing unbounded work behind
   * a slow log. The returned promise never rejects: no history is valid.
   */
  read(childId) {
    const key = String(childId)
    if (this.closed) return Promise.resolve(null)
    const now = Date.now()
    const cached = this.cache.get(key)
    if (cached && cached.until > now) {
      this.cache.delete(key)
      this.cache.set(key, cached)
      return Promise.resolve(cached.value ? { ...cached.value } : null)
    }
    if (cached) this.cache.delete(key)
    const running = this.inflight.get(key)
    if (running) return running.promise
    if (this.active >= this.config.maxConcurrent) return Promise.resolve(null)
    const entry = { promise: null, controller: null }
    this.inflight.set(key, entry)
    entry.promise = this.start(key, entry)
    return entry.promise
  }

  start(key, entry) {
    this.active += 1
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('history lookup timed out')), this.config.timeoutMs)
    timer.unref?.()
    entry.controller = controller
    const settled = this.perform(key, controller.signal).then(pair => pair ?? null, () => null)
    /* The permit and the single-flight slot belong to the real work, not to the
     * HTTP answer: a backend that ignores the abort keeps its slot until its
     * decode is actually done, so repeated timeouts cannot raise the number of
     * concurrent decodes above the configured limit. */
    void settled.then(pair => {
      this.active -= 1
      if (this.inflight.get(key) === entry) this.inflight.delete(key)
      if (!this.closed) this.remember(key, pair)
    })
    let onAbort
    const aborted = new Promise(resolve => {
      onAbort = () => resolve(null)
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    /* Answer early on the timeout; the work continues only to release its slot
     * and close its handle. */
    return Promise.race([settled, aborted]).finally(() => {
      controller.signal.removeEventListener('abort', onAbort)
      clearTimeout(timer)
    })
  }

  remember(key, value) {
    const ttl = value ? this.config.cacheMs : this.config.negativeCacheMs
    this.cache.delete(key)
    this.cache.set(key, { value: value ? { provider: value.provider, model: value.model } : null, until: Date.now() + ttl })
    this.trim()
  }

  trim() {
    while (this.cache.size > this.config.maxCached) {
      const oldest = this.cache.keys().next().value
      this.cache.delete(oldest)
    }
  }

  async perform(childId, signal) {
    let handle
    try {
      const persistence = this.resolvePersistence()
      if (!persistence) return null
      const snapshot = await persistence.stat(childId, { signal })
      if (!snapshot || typeof snapshot !== 'object') return null
      const header = snapshot.header
      if (!header || typeof header !== 'object') return null
      /* A child is exactly a subagent Session with a parent. Anything else
       * (plain, side or rewind Session) has no child model to report. */
      if (header.origin !== 'subagent') return null
      if (typeof header.parentSession !== 'string' || header.parentSession.trim() === '') return null
      /* Do not trigger an implicit on-disk import just to paint a tooltip. */
      if (snapshot.formatStatus === 'migration-required') return null
      const sizeBytes = snapshot.sizeBytes
      if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > this.config.maxBytes) return null
      if (signal.aborted) return null

      handle = await persistence.open(childId, 'read', { signal })
      if (!handle || typeof handle !== 'object' || typeof handle.read !== 'function') return null
      if (signal.aborted) return null
      const handleHeader = handle.header
      if (handleHeader && typeof handleHeader === 'object') {
        if (handleHeader.origin !== undefined && handleHeader.origin !== 'subagent') return null
      }
      const boundary = Number.isSafeInteger(handle.inheritedEventCount) && handle.inheritedEventCount > 0
        ? handle.inheritedEventCount
        : 0
      return await this.scan(handle, boundary, snapshot, signal)
    } catch {
      return null
    } finally {
      if (handle) {
        try { await handle.close() } catch {}
      }
    }
  }

  async scan(handle, boundary, snapshot, signal) {
    const total = Number.isSafeInteger(snapshot?.eventCount) && snapshot.eventCount > boundary
      ? snapshot.eventCount
      : 0
    if (total > 0) return this.scanTail(handle, boundary, total, signal)
    return this.scanWindow(handle, boundary, signal)
  }

  /* One bounded read from the child's own start. The installed JSONL backend
   * publishes no event count and re-decodes the artifact on every read, so a
   * second window would cost another full decode. A full window cannot prove
   * it contains the tail, so it fails closed instead of reporting an older
   * route as the latest one. */
  async scanWindow(handle, boundary, signal) {
    const limit = this.config.maxEvents
    const result = await handle.read(boundary, limit, { signal })
    const events = Array.isArray(result?.events) ? result.events : null
    if (!events) return null
    if (events.length >= limit) return null
    return pickPair(events, boundary)
  }

  /* A backend that publishes `eventCount` makes the tail addressable, so walk
   * a bounded number of explicit chunks from the end. */
  async scanTail(handle, boundary, total, signal) {
    const size = this.config.chunkEvents
    let end = total
    for (let chunk = 0; chunk < this.config.maxChunks; chunk += 1) {
      const start = Math.max(boundary, end - size)
      if (start >= end) break
      const result = await handle.read(start, end - start, { signal })
      const events = Array.isArray(result?.events) ? result.events : null
      if (!events || events.length === 0) break
      const pair = pickPair(events, boundary, start)
      if (pair) return pair
      end = start
    }
    return null
  }

  resolvePersistence() {
    try {
      const persistence = this.persistence()
      return persistence && typeof persistence === 'object' ? persistence : undefined
    } catch {
      return undefined
    }
  }

  dispose() {
    this.closed = true
    this.cache.clear()
    /* Answer every pending caller with no history; any work still running keeps
     * its permit and closes its own handle. */
    for (const entry of this.inflight.values()) {
      try { entry.controller?.abort() } catch {}
    }
  }
}
