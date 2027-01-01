# dsh-subagent-model-info

English · [中文](docs/DETAIL.zh.md) · [Русский](docs/DETAIL.ru.md)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin that shows the **Provider** and **Model** of a subagent as two extra lines in the native **Subagents hover card** of the session panel. Works for subagents running now and for older subagents from their own saved session history.

## Features

- Open the **Subagents** section of the session panel and hover a subagent row. The native hover card gets two separate lines — Provider and Model — when both values are known for that subagent.
- **Live**: the last observed provider/model route of a model request from the child session. An observation appears after the first finished request attempt in a subagent loop (`agent/request-finish`); service requests such as title generation are ignored. The hover card updates on the next poll.
- **Historical**: when no live observation is in memory, the plugin reads the child's own saved log and takes the newest own route recorded in it — the later of a complete answer pair (`assistant/message` -> `source.kind = 'model'`) and a `model/selection`, never anything from the parent's inherited events. The newest `model/selection` is used as-is: if it is not a complete pair, nothing is shown rather than an older route. Older logs that carry no selection fall back to the `agentProvider`/`agentModel` of the child's own creation descriptor. If no pair exists, the native hover card stays unchanged.
- Agent names, buttons, routing, tool results and prompts are untouched. DOM decorators from the upstream plugin were replaced by the public session-panel slot.
- Data is available only to the authenticated owner. Prompt and response text, as well as API keys, are never sent to the hover card.
- The two hover-card labels and the plugin's title and description follow the active DSH UI language: zh, en, ja, es, fr, de, ru, pt.

## Requirements

- DSH Desktop `0.4.0-alpha.1` (`engines.dsh: ^0.4.0-alpha.1`). The plugin uses public DSH contracts (`sessionPersistence`, the `conversation.session.panel.activity.item.details` slot, and the `agent/request-finish` event).

## Install

```bash
# from npm
dsh plugin --profile <profile> add dsh-subagent-model-info

# or straight from this repository
dsh plugin --profile <profile> add github:mngerasimenko/dsh-subagent-model-info
```

If the CLI is not installed globally:

```bash
npx @deepseek-ai/dsh plugin --profile <profile> add dsh-subagent-model-info
# or:
npx @deepseek-ai/dsh plugin --profile <profile> add github:mngerasimenko/dsh-subagent-model-info
```

Replace `<profile>` with the target profile name (for example `desktop` or `web`). Restart the Harness process if the plugin was not hot-loaded.

### From the plugin index (Discover)

Turn on **Plugins → Experimental plugins → Custom plugin indexes**, open **Discover**, choose **Add index source**, and enter:

```text
https://mngerasimenko.github.io/dsh-subagent-model-info/index.json
```

Pick **Subagent model info** and install the latest version shown in Discover. The index is served from GitHub Pages; it lists the plugin by its npm package name.

## Settings

The config row `subagent-model-visibility` accepts:

| Option | Default | Meaning |
|---|---|---|
| `retentionMs` | `86400000` | How long live observations are kept, ms. |
| `maxEntries` | `1000` | Maximum number of live observations. |
| `uiRefreshMs` | `1000` | Poll interval of an open hover card, ms. |

See `cordis.patch.yml` for the bundled defaults.

The historical lookup has its own bounds, all optional:

| Option | Default | Meaning |
|---|---|---|
| `historyTimeoutMs` | `2000` | Whole lookup, including opening the log, ms. |
| `historyCacheMs` | `60000` | How long a settled answer is reused. |
| `historyNegativeCacheMs` | `10000` | How long a "no pair" answer is reused. |
| `historyMaxCached` | `128` | Cached answers before the oldest is dropped. |
| `historyMaxConcurrent` | `2` | Logs decoded at once; the rest fail closed. |
| `historyMaxBytes` | `4194304` | Largest log opened, when the backend publishes a size. |
| `historyMaxEvents` | `4000` | Longest single read of the child's own events. |
| `historyChunkEvents` | `400` | Chunk size when the backend publishes an event count. |
| `historyMaxChunks` | `3` | Tail chunks walked before failing closed. |

A lookup that cannot prove it holds the newest own route within these bounds shows nothing rather than an older route.

## Data sources in detail

- The badge shows the latest observed route of a model request from the child session. It is not the value from settings, and it is not a confirmation that the provider received the request or answered successfully. For a subagent that has not answered yet, the badge shows the route its session is configured with.
- The historical lookup opens one persisted session (`sessionPersistence.open(id, 'read')`), reads only the child's own events starting at `inheritedEventCount`, and closes the handle in `finally`. Reading is bounded by timeout, byte/event budget and concurrency; repeated opens are cached for a short TTL. No message text is returned.
- Host routes: `GET /api/subagent-model-visibility/v1/state` and `GET /api/subagent-model-visibility/v1/history?childId=<id>`. Both require an authenticated owner; the history route responds `{ "ok": true, "current": { "provider": "...", "model": "..." } }` or `current: null`.

## Development

```bash
node --check lib/index.js && node --check lib/history.js && node --check lib/client.js
node --test test/client.test.mjs test/desktop-route.test.js test/history-route.test.js
```

## Credits and license

MIT — see [LICENSE](LICENSE). Fork of [`AGSQ11/dsh-subagent-model-visibility`](https://github.com/AGSQ11/dsh-subagent-model-visibility) 0.1.3 (MIT). Upstream model-request observation is preserved; DOM decorators were replaced by the public session-panel slot.

## По-русски

Плагин для DSH Desktop `0.4.0-alpha.1`. В панели сессии откройте раздел «Субагенты» и наведите курсор на строку: в штатной подсказке отдельно показаны **Провайдер** и **Модель**, если оба значения известны. Для старых субагентов пара берётся из их собственного сохранённого журнала по новейшему собственному маршруту — ответу или более позднему выбору модели; в старых журналах без выбора — из дескриптора создания. История родителя не используется; данные доступны только авторизованному владельцу. Подписи полей и карточка плагина следуют языку интерфейса DSH (ru, en, zh, ja, es, fr, de, pt). Установка — командой `dsh plugin --profile <profile> add dsh-subagent-model-info` (или `github:mngerasimenko/dsh-subagent-model-info`) либо из индекса Discover: включите **Plugins → Experimental plugins → Custom plugin indexes**, в **Discover** нажмите **Add index source** и укажите `https://mngerasimenko.github.io/dsh-subagent-model-info/index.json`.
