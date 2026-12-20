# Changelog

## Unreleased

### Added

- Multi-window SLO burn-rate alerting (`src/lib/alerts.ts`): pure burn-rate engine over 1h/6h windows with a dual-window firing rule, sparse-data guards (`insufficient-data` instead of paging on thin samples), per-endpoint and global verdicts with window evidence, and a firing/resolved lifecycle reducer. The dashboard gains an SLO alert panel (firing scopes highlighted with burn rates and evidence); on the incident fixture the global scope fires (1h 14.3×, 6h 22.0×) while billing is held as insufficient-data and the recovered alerts endpoint stays ok under the dual-window rule.

- Hookscope dashboard (React + Vite + TypeScript): success-rate / attempts / retrying / dead-lettered summary cards, hourly success-rate sparkline, per-endpoint health table (worst first), most-recent-failures list, and a dataset switcher between the incident fixture and an empty snapshot.
- Pure aggregation core in `src/lib/stats.ts`: success-rate math with empty-window `null` semantics, outbox stats derivation and declared-vs-derived cross-check, endpoint health classification, epoch-aligned time bucketing with gap filling, sparkline geometry, recent-failure ordering, and fail-closed snapshot validation.
- Bundled incident fixture (`src/fixtures/delivery-stats.json`): six-hour window where the billing endpoint answers sustained 5xx (2 dead-lettered pairs), alerts is flaky but recovering, and orders stays healthy; snapshot shape aligned to the sibling escrow/dataquest outbox `stats()`.
- Vitest suite: aggregation and validation unit tests plus React Testing Library component tests.
