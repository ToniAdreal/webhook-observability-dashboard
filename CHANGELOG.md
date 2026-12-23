# Changelog

## Unreleased

### Added

- Alert silences and maintenance windows (`src/lib/silences.ts`): scoped, expiring silences matched by alert name, scope, notification kind, and labels, active on `[startsAt, endsAt)` so they expire without a manual step; the notification planner honours them with a `silence` suppression reason counted separately from cooldown, configurable resolved handling (`silenceResolved`, default suppress, episode still closes), and untouched cooldown clocks so delivery resumes at exact expiry. Maintenance windows expand into per-scope or all-scopes tagged silences with a post-window summary recomputed from transitions and plan. The dashboard gains a silence panel (active / expiring soon / scheduled / expired) with demo silences around the fixture; alert state is never hidden by a silence.

- Alert notification dispatch (`src/lib/notifications.ts`): pure cooldown-aware planner over alert lifecycle transitions — entering firing notifies, repeat firing inside the 30m cooldown is suppressed and counted, escalation bypasses the firing cooldown, resolved notifies once and resets the episode clocks; Slack-shaped payloads (fallback line + Block Kit evidence blocks, golden-tested), injected sink interface with an in-memory outbox for the demo and sequential `dispatchNotifications` with error propagation. The dashboard gains a notification outbox panel; on the incident fixture it holds the single global firing delivery.

- Multi-window SLO burn-rate alerting (`src/lib/alerts.ts`): pure burn-rate engine over 1h/6h windows with a dual-window firing rule, sparse-data guards (`insufficient-data` instead of paging on thin samples), per-endpoint and global verdicts with window evidence, and a firing/resolved lifecycle reducer. The dashboard gains an SLO alert panel (firing scopes highlighted with burn rates and evidence); on the incident fixture the global scope fires (1h 14.3×, 6h 22.0×) while billing is held as insufficient-data and the recovered alerts endpoint stays ok under the dual-window rule.

- Hookscope dashboard (React + Vite + TypeScript): success-rate / attempts / retrying / dead-lettered summary cards, hourly success-rate sparkline, per-endpoint health table (worst first), most-recent-failures list, and a dataset switcher between the incident fixture and an empty snapshot.
- Pure aggregation core in `src/lib/stats.ts`: success-rate math with empty-window `null` semantics, outbox stats derivation and declared-vs-derived cross-check, endpoint health classification, epoch-aligned time bucketing with gap filling, sparkline geometry, recent-failure ordering, and fail-closed snapshot validation.
- Bundled incident fixture (`src/fixtures/delivery-stats.json`): six-hour window where the billing endpoint answers sustained 5xx (2 dead-lettered pairs), alerts is flaky but recovering, and orders stays healthy; snapshot shape aligned to the sibling escrow/dataquest outbox `stats()`.
- Vitest suite: aggregation and validation unit tests plus React Testing Library component tests.
