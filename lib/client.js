window.__ModuleLoader__.load({ id: "dsh-subagent-model-info", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
const React = require('react');
const { useEffect, useState, useSyncExternalStore } = React;

const BASE = '/api/subagent-model-visibility/v1';
const API = `${BASE}/state`;
const HISTORY = `${BASE}/history`;
const SLOT = 'conversation.session.panel.activity.item.details';
const KEY = 'subagents';
const NS = 'dsh-subagent-model-info';
const DEFAULT_REFRESH_MS = 1000;
const MIN_REFRESH_MS = 250;
const MAX_REFRESH_MS = 30000;
const EMPTY_STATE = Object.freeze({ children: Object.freeze({}) });
const LABELS = Object.freeze({
  zh: Object.freeze({ provider: '提供方', model: '模型' }),
  en: Object.freeze({ provider: 'Provider', model: 'Model' }),
  ja: Object.freeze({ provider: 'プロバイダー', model: 'モデル' }),
  es: Object.freeze({ provider: 'Proveedor', model: 'Modelo' }),
  fr: Object.freeze({ provider: 'Fournisseur', model: 'Modèle' }),
  de: Object.freeze({ provider: 'Anbieter', model: 'Modell' }),
  ru: Object.freeze({ provider: 'Провайдер', model: 'Модель' }),
  pt: Object.freeze({ provider: 'Provedor', model: 'Modelo' }),
});

/* A badge is only a complete observed pair. Missing, blank or partial route
 * fields mean "not observed" and must stay invisible. */
function pairOf(value) {
  if (!value || typeof value !== 'object') return null;
  const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  return provider && model ? { provider, model } : null;
}

/* Show only a provider/model pair the host actually observed for this child.
 * `current` is the last route seen at `agent/request-finish`; configured
 * defaults and route history are deliberately not used as substitutes. */
function selectObservedModel(children, itemId) {
  if (!children || typeof children !== 'object' || itemId === undefined || itemId === null) return null;
  const entry = children[String(itemId)];
  return entry ? pairOf(entry.current) : null;
}

function modelText(current) {
  const pair = pairOf(current);
  return pair ? `${pair.provider}/${pair.model}` : '';
}

/* Re-render the hover card only when a visible provider/model changes. The
 * host snapshot carries timestamps that move on every poll; comparing those
 * would repaint an open card for nothing. */
function modelSignature(children) {
  if (!children || typeof children !== 'object') return '';
  const parts = [];
  for (const id of Object.keys(children).sort()) {
    const current = selectObservedModel(children, id);
    if (current) parts.push(`${id}\u0000${current.provider}\u0000${current.model}`);
  }
  return parts.join('\u0001');
}

function clampRefresh(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms)) return DEFAULT_REFRESH_MS;
  return Math.max(MIN_REFRESH_MS, Math.min(MAX_REFRESH_MS, ms));
}

/* Historical lookup asks for one exact child id. Encoding the id keeps a row
 * whose id contains spaces or slashes from opening a different record. */
function historyUrl(itemId) {
  return `${HISTORY}?childId=${encodeURIComponent(String(itemId))}`;
}

/* One poller per loaded plugin instance. It stays idle until a hover detail
 * mounts, then serves every mounted detail from the same request; the last
 * unmount aborts an in-flight request and stops the timer. The history lookup
 * below is per mount and never polled. */
function createModelBadgeClient(options = {}) {
  const fetchImpl = options.fetch
    || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const schedule = options.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
  const cancel = options.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);
  const listeners = new Set();
  let state = EMPTY_STATE;
  let signature = '';
  let refreshMs = DEFAULT_REFRESH_MS;
  let timer = null;
  let inflight = null;
  let busy = false;
  let epoch = 0;

  const getSnapshot = () => state;

  function stop() {
    epoch += 1;
    if (timer !== null && cancel) {
      cancel(timer);
      timer = null;
    }
    if (inflight) {
      const controller = inflight;
      inflight = null;
      controller.abort();
    }
  }

  async function tick(myEpoch) {
    if (myEpoch !== epoch || listeners.size === 0 || busy) return;
    busy = true;
    if (!fetchImpl) {
      busy = false;
      return;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    inflight = controller;
    try {
      const res = await fetchImpl(API, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
        signal: controller ? controller.signal : undefined,
      });
      if (myEpoch !== epoch || !res || res.ok === false) return;
      const body = await res.json();
      if (myEpoch !== epoch || !body || body.ok !== true) return;
      const children = body.children && typeof body.children === 'object' ? body.children : {};
      refreshMs = clampRefresh(body.config && body.config.uiRefreshMs);
      const nextSignature = modelSignature(children);
      if (nextSignature !== signature) {
        signature = nextSignature;
        state = { children };
        for (const listener of [...listeners]) listener();
      }
    } catch (error) {
      if (error && error.name === 'AbortError') return;
    } finally {
      busy = false;
      if (inflight === controller) inflight = null;
      if (myEpoch !== epoch) {
        /* The last subscriber left while this request was still settling, and
         * a new subscriber has already arrived: its start() was refused while
         * `busy` was true, so the current epoch needs its own first tick now.
         * start() still enforces the single-fetch rule (busy/timer). */
        if (listeners.size > 0) start();
        return;
      }
      if (listeners.size > 0 && schedule) {
        timer = schedule(() => {
          timer = null;
          void tick(epoch);
        }, refreshMs);
      }
    }
  }

  function start() {
    if (listeners.size === 0 || busy || timer !== null) return;
    void tick(epoch);
  }

  function subscribe(listener) {
    listeners.add(listener);
    start();
    return () => {
      if (!listeners.delete(listener)) return;
      if (listeners.size === 0) stop();
    };
  }

  /* One history read for one mounted row. The caller owns the AbortSignal and
   * ignores the result after unmount, so a slow answer never repaints a row
   * that is already gone. */
  async function fetchHistory(itemId, signal) {
    if (!fetchImpl || itemId === undefined || itemId === null) return null;
    const res = await fetchImpl(historyUrl(itemId), {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal,
    });
    if (!res || res.ok === false) return null;
    const body = await res.json();
    if (!body || body.ok !== true) return null;
    return pairOf(body.current);
  }

  function dispose() {
    listeners.clear();
    stop();
  }

  return { subscribe, getSnapshot, fetchHistory, dispose };
}

function localeOf(ctx) {
  try {
    return ctx && ctx.locale;
  } catch {
    return undefined;
  }
}

function isRussian() {
  const documentLanguage = typeof document !== 'undefined'
    ? String(document.documentElement && document.documentElement.lang || '')
    : '';
  const language = documentLanguage || (typeof navigator !== 'undefined'
    ? String(navigator.language || (navigator.languages && navigator.languages[0]) || '')
    : '');
  return /^ru(?:-|$)/i.test(language);
}

/* Each label is resolved on its own: a locale may translate one key and fall
 * back for another, and the host's language decides the fallback. */
function labelText(ctx, key) {
  const locale = localeOf(ctx);
  if (locale && typeof locale.bind === 'function') {
    try {
      const text = locale.bind(NS)(key);
      if (typeof text === 'string' && text !== '' && text !== key) return text;
    } catch {
      /* A missing locale service must not hide an observed pair. */
    }
  }
  return (isRussian() ? LABELS.ru : LABELS.en)[key];
}

function badgeLabels(ctx) {
  return { provider: labelText(ctx, 'provider'), model: labelText(ctx, 'model') };
}

function installLocale(ctx) {
  const locale = localeOf(ctx);
  if (!locale || typeof locale.register !== 'function') return undefined;
  return locale.register(NS, LABELS);
}

function useBadgeLabels(ctx) {
  const [labels, setLabels] = useState(() => badgeLabels(ctx));
  useEffect(() => {
    const locale = localeOf(ctx);
    if (!locale || typeof locale.subscribe !== 'function') return undefined;
    const update = () => setLabels(badgeLabels(ctx));
    update();
    return locale.subscribe(update);
  }, [ctx]);
  return labels;
}

/* A hover decides about history when its row mounts: no live pair at that
 * moment means one read for exactly its own row. Later live changes (a pair
 * appearing or disappearing) never start another read. Cleanup aborts the
 * request, and the entry's key keeps an answer for a previous row from
 * painting the current one. Live data always wins when it arrives. */
function useHistoricalPair(itemId, live, client) {
  const [entry, setEntry] = useState(null);
  useEffect(() => {
    // `live` is read on mount on purpose: the row's opening state decides.
    if (live || itemId === undefined || itemId === null) return undefined;
    const key = String(itemId);
    let cancelled = false;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    void (async () => {
      try {
        const pair = await client.fetchHistory(key, controller ? controller.signal : undefined);
        if (!cancelled) setEntry({ key, pair });
      } catch (error) {
        if (!cancelled && (!error || error.name !== 'AbortError')) setEntry({ key, pair: null });
      }
    })();
    return () => {
      cancelled = true;
      if (controller) controller.abort();
    };
    // Deliberately not keyed on `live`: a later pair must not refetch.
  }, [itemId, client]);
  return entry && entry.key === String(itemId) ? entry.pair : null;
}

function ModelDetails({ itemId, client, ctx }) {
  const labels = useBadgeLabels(ctx);
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  const live = selectObservedModel(snapshot.children, itemId);
  const historical = useHistoricalPair(itemId, live, client);
  const pair = live || historical;
  if (!pair) return null;
  const line = (label, value) => React.createElement('div',
    { style: { color: 'var(--dsw-alias-label-tertiary)' } },
    React.createElement('span', null, `${label}: `),
    React.createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, value));
  return React.createElement('div', {
    'data-subagent-provider': pair.provider,
    'data-subagent-model': pair.model,
    'data-subagent-source': live ? 'live' : 'history',
    style: { minWidth: 0, fontSize: '12px', lineHeight: '16px', overflowWrap: 'anywhere' },
  },
  line(labels.provider, pair.provider),
  line(labels.model, pair.model));
}

exports.inject = ['slots', 'locale'];
exports.apply = function apply(ctx) {
  const client = createModelBadgeClient();
  ctx.effect(() => () => client.dispose(), 'subagent-model-visibility: stop model poll with the plugin');
  ctx.effect(() => installLocale(ctx), 'subagent-model-visibility: badge label dictionaries');
  ctx.slots.inject(SLOT, () => {
    function HoverDetail(props) {
      return React.createElement(ModelDetails, { itemId: props.itemId, client, ctx });
    }
    return ctx.slots.register({ name: SLOT, key: KEY }, HoverDetail);
  });
};

exports.API = API;
exports.HISTORY = HISTORY;
exports.SLOT = SLOT;
exports.KEY = KEY;
exports.NS = NS;
exports.historyUrl = historyUrl;
exports.badgeLabels = badgeLabels;
exports.selectObservedModel = selectObservedModel;
exports.modelText = modelText;
exports.modelSignature = modelSignature;
exports.createModelBadgeClient = createModelBadgeClient;
exports.ModelDetails = ModelDetails;
return module.exports; } });
