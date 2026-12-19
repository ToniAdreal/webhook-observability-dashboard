# Changelog

## Unreleased

### Added

- Hookscope dashboard (React + Vite + TypeScript): success-rate / attempts / retrying / dead-lettered summary cards, hourly success-rate sparkline, per-endpoint health table (worst first), most-recent-failures list, and a dataset switcher between the incident fixture and an empty snapshot.
- Pure aggregation core in `src/lib/stats.ts`: success-rate math with empty-window `null` semantics, outbox stats derivation and declared-vs-derived cross-check, endpoint health classification, epoch-aligned time bucketing with gap filling, sparkline geometry, recent-failure ordering, and fail-closed snapshot validation.
- Bundled incident fixture (`src/fixtures/delivery-stats.json`): six-hour window where the billing endpoint answers sustained 5xx (2 dead-lettered pairs), alerts is flaky but recovering, and orders stays healthy; snapshot shape aligned to the sibling escrow/dataquest outbox `stats()`.
- Vitest suite: aggregation and validation unit tests plus React Testing Library component tests.
