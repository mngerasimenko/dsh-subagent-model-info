# Changelog

Versions up to 0.1.3 come from the upstream project [`AGSQ11/dsh-subagent-model-visibility`](https://github.com/AGSQ11/dsh-subagent-model-visibility).

## [0.2.4] - 2027-01-01

### Added
- Show a subagent's own configured route before it answers: the hover card falls back to the child session's own record (`model/selection` in current logs, `agentProvider`/`agentModel` of the creation descriptor in older ones) instead of leaving a still-running row empty.
- Take the newest own route in the child's log: a selection written after the last answer is the route the child is configured with now, while an answer newer than a selection still wins; a descriptor written by the child's own subagent is never taken as this child's route, and a partial tail chunk no longer speaks for the creation record.

## [0.2.3] - 2026-12-30

### Added
- Localize the hover-card labels and the plugin's display metadata for every DSH UI language: zh, en, ja, es, fr, de, ru, pt.
- Add Chinese and Russian detail documents for the plugin page.

## [0.2.2] - 2026-12-30

### Changed
- Rename the package to `dsh-subagent-model-info` and the GitHub repository to `mngerasimenko/dsh-subagent-model-info`; the npm name `dsh-subagent-model-badge` is taken by an unrelated package.

## [0.2.1] - 2026-12-30

### Fixed
- Keep the history lookup timeout timer referenced so the lookup stays alive on Node 22 (the Node 22 CI run cancelled tests 52–57 because the unref'd timer let the event loop drain).

## [0.2.0] - 2026-12-30

### Added
- Show provider and model for older subagents when their own saved responses identify both values.

### Changed
- Show provider and model on separate lines in the native Subagents hover card, without changing the agent name or replacing the row's controls.
- Remove the old dropdown and tool-row DOM decoration.

### Fixed
- Allow the authenticated Desktop owner to load model observations through the Desktop proxy without relying on browser origin headers.

## 0.1.3

- Add `screens/slave-models.png` showing the native DSH subagent catalog with live `Slave:` model labels.
- Reorganize README examples around the two operator-visible surfaces: native subagent dropdown and native tool-call row.

## 0.1.2

- Fix Firefox tab crash when opening the native subagent catalog.
- Make catalog and tool-row DOM decoration idempotent: text/HTML is only written when the rendered value actually changes.
- Coalesce MutationObserver work to at most one render per animation frame, preventing self-triggered mutation feedback loops.
- Remove stale packaged-release install instructions; source-directory installation remains canonical.

## 0.1.1

- Show the actual current subagent model directly in DSH's native subagent header catalog as `Slave: <model>`.
- Update catalog rows live when a subagent starts using a model or Phoenix changes its route.
- Map rows by DSH catalog/session identity and catalog order rather than task-title text, so duplicate labels remain safe.
- Preserve the existing tool-call model strip and route-history tooltip.

## 0.1.0 - 2026-08-21

- Initial release.
- Correlates native DSH tool calls to `subagent/start` with `AsyncLocalStorage`.
- Observes the actual child provider/model at `llm/stream`, after route selection/failover.
- Tracks route changes and repeated model requests per subagent.
- Decorates native `[data-chat-call-id]` rows live without altering tool results or prompts.
- Explicitly avoids guessing the model for opaque remote subagent transports.
