# webhook-observability-dashboard

**Hookscope** — a webhook delivery observability dashboard built with **React + Vite + TypeScript**. It renders delivery health from a stats snapshot: overall success rate, retrying vs dead-lettered counts, per-endpoint health, an hourly success-rate sparkline, and the most recent failures.

The snapshot shape deliberately matches the outbox observability surface of the sibling state-machine repos (`escrow-state-machine-ts`, `dataquest-task-lifecycle`), so the dashboard reads the same numbers those systems already produce.

## What it demonstrates

- **Pure aggregation core** — every number on screen is derived by framework-free functions in `src/lib/stats.ts` (summaries, per-endpoint health, time bucketing, sparkline geometry, snapshot validation). The React layer only renders; the math is unit-tested without a browser.
- **Honest empty-window semantics** — a window with no attempts has a `null` success rate rendered as "—", never 0%. "No traffic" and "all traffic failed" are different operational facts.
- **Snapshot cross-check** — the declared outbox stats (`size / pending / deadLettered / totalAttempts`) are re-derived from the tracked entries and compared. A snapshot that disagrees with itself renders a visible warning instead of silently wrong numbers.
- **Explainable endpoint health** — `failing` (≥3 failures in a row right now, or a dead letter while still failing), `degraded` (rate under 95%, a trailing failure, or a recovered dead letter), `healthy`, `unknown` (in the outbox but no attempts in window). Worst first, so the incident is the first row.
- **Fail-closed input validation** — `validateSnapshot()` rejects malformed JSON with a `TypeError` naming the offending path (`attempts[3].ok`), because rendering half-valid observability data during an incident is worse than rendering an error.

## The bundled incident fixture

`src/fixtures/delivery-stats.json` is a deterministic six-hour window (08:00–14:00 UTC) with a built-in fault scenario:

| Endpoint | Attempts | Success rate | Story |
| --- | ---: | ---: | --- |
| `hooks.acme.example/orders` | 24 | 100.0% | Healthy throughout |
| `hooks.acme.example/alerts` | 14 | 85.7% | Flaky early, recovered; one pair still retrying |
| `hooks.acme.example/billing` | 12 | 25.0% | Sustained 5xx from 09:38 UTC; 9 failures in a row, 2 pairs dead-lettered |

Overall: 50 attempts, 39 succeeded (**78.0%**), 3 pairs retrying, 2 dead-lettered. The hourly sparkline dips to 60.0% in the 10:00 bucket as the billing outage bites. Use the dataset switcher in the header to flip to an empty snapshot and see the no-traffic state.

## Data contract

```ts
interface DeliveryStatsSnapshot {
  generatedAt: string;          // ISO-8601
  maxAttempts: number;          // retry budget; attempts >= maxAttempts = dead-lettered
  outbox: {                     // exactly the sibling outboxes' stats()
    size: number;               // tracked (endpoint, eventId) pairs = pending + deadLettered
    pending: number;            // pairs still inside their retry budget
    deadLettered: number;       // pairs that exhausted retries
    totalAttempts: number;      // sum of consecutive-failure counts over all pairs
  };
  entries: OutboxEntry[];       // { endpoint, eventId, attempts, lastError?, lastAt }
  attempts: DeliveryAttempt[];  // { endpoint, eventId, ok, status?, error?, at }
}
```

### Adapting to a live backend

The dashboard is fixture-driven. To watch real deliveries, serve the snapshot shape above from your webhook sender (the sibling outboxes already expose `stats()`, `pending()`, and `deadLetter()` — one endpoint that assembles those plus your attempt log is enough) and replace the fixture import in `src/fixtures/index.ts` with a `fetch` + `validateSnapshot()` call. No component changes are needed: everything downstream consumes the validated snapshot.

## Architecture

```mermaid
flowchart LR
  JSON[delivery-stats.json<br/>or live stats endpoint] --> Validate[validateSnapshot<br/>fail-closed]
  Validate --> Stats[src/lib/stats.ts<br/>pure aggregation]
  Stats --> Summary[Summary cards]
  Stats --> Spark[Sparkline<br/>hourly buckets]
  Stats --> Table[Endpoint health table]
  Stats --> Failures[Recent failures]
```

## Run it

```bash
npm install
npm test        # vitest: aggregation math, health rules, bucketing, validation, component rendering
npm run build   # tsc --noEmit && vite build
npm run dev     # local dev server
```

## Honest boundaries

- **Static fixture, no live connection.** The bundled data is a hand-built incident scenario, not production traffic. The live adaptation point is documented above but not wired.
- **Health thresholds are heuristics**, chosen to be explainable in an incident review (95% rate, 3-in-a-row), not tuned against real traffic. They are constants in one function, easy to change.
- **Client-side only.** There is no auth, no persistence, and no alerting; this is a read-only observability view, not an incident-management system.
- **Hourly buckets are fixed** in the demo shell (`BUCKET_MS` in `App.tsx`); the bucketing function itself takes any width and is tested at boundaries.

## Tests

`npm test` runs 31 tests covering: success-rate denominator and empty-window semantics, outbox derivation at the `maxAttempts` boundary, declared-vs-derived cross-check mismatches, endpoint health classification (sustained 5xx, recovery reset, outbox-only endpoints, dead-letter escalation), epoch-aligned bucketing with gap filling, sparkline geometry, deterministic recent-failure ordering, snapshot validation error paths, fixture internal consistency, and React Testing Library rendering (KPIs, failing-row highlight, sparkline labelling, dataset switching to the empty state).
