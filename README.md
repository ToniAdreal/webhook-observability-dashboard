# webhook-observability-dashboard

**Hookscope** — a webhook delivery observability dashboard built with **React + Vite + TypeScript**. It renders delivery health from a stats snapshot: overall success rate, retrying vs dead-lettered counts, per-endpoint health, an hourly success-rate sparkline, the most recent failures, multi-window SLO burn-rate alerts that page only when both a short and a long window burn above threshold, and cooldown-aware alert notification dispatch with Slack-shaped payloads.

The snapshot shape deliberately matches the outbox observability surface of the sibling state-machine repos (`escrow-state-machine-ts`, `dataquest-task-lifecycle`), so the dashboard reads the same numbers those systems already produce.

## What it demonstrates

- **Pure aggregation core** — every number on screen is derived by framework-free functions in `src/lib/stats.ts` (summaries, per-endpoint health, time bucketing, sparkline geometry, snapshot validation). The React layer only renders; the math is unit-tested without a browser.
- **Honest empty-window semantics** — a window with no attempts has a `null` success rate rendered as "—", never 0%. "No traffic" and "all traffic failed" are different operational facts.
- **Snapshot cross-check** — the declared outbox stats (`size / pending / deadLettered / totalAttempts`) are re-derived from the tracked entries and compared. A snapshot that disagrees with itself renders a visible warning instead of silently wrong numbers.
- **Explainable endpoint health** — `failing` (≥3 failures in a row right now, or a dead letter while still failing), `degraded` (rate under 95%, a trailing failure, or a recovered dead letter), `healthy`, `unknown` (in the outbox but no attempts in window). Worst first, so the incident is the first row.
- **Multi-window SLO burn-rate alerts** — a pure alerting engine (`src/lib/alerts.ts`) computes error-budget burn rates over 1h and 6h windows per endpoint and globally, and fires only when both windows burn above threshold. Sparse windows report `insufficient-data` instead of paging on one sample, and a lifecycle reducer (`advanceAlertState`) carries firing → resolved transitions with their window evidence.
- **Alert notification dispatch** — a pure planner (`src/lib/notifications.ts`) turns alert lifecycle transitions into deliveries: entering `firing` notifies, repeat firing inside the cooldown (default 30m) is suppressed and counted, `escalated` bypasses the firing cooldown, and `resolved` notifies once and closes the episode. Payloads are Slack-shaped (plain-text fallback + Block Kit evidence blocks, golden-tested) and delivery goes through an injected sink — an in-memory outbox in the demo, a Slack webhook POST in a real deployment.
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

## SLO burn-rate alerts

The alert panel answers the question the health table cannot: *is the error budget burning fast enough to page someone?* For an SLO target of 99.0% the allowed error rate (the budget) is 1%, so a window with a 5% observed error rate burns at **5×** — it spends the budget five times faster than the SLO allows. Burn rate is `observed error rate / (1 - sloTarget)`, computed per window from the raw attempt log.

One window makes a poor pager, so the engine follows multi-window practice: it fires only when **both** windows burn strictly above the threshold at the same evaluation instant (the snapshot's `generatedAt`). A single window over the line is shown as evidence with the reason the page was held, never as a firing alert. Windows are `(now - windowMs, now]`, and each window needs a minimum sample count before it can support any verdict:

| Knob | Default | Meaning |
| --- | --- | --- |
| `sloTarget` | 0.99 | Success-rate SLO; the budget is `1 - sloTarget` |
| `burnThreshold` | 2 | Both windows must burn strictly above this |
| `shortWindowMs` / `longWindowMs` | 1h / 6h | Recency confirmer / statistical mass |
| `minShortSamples` / `minLongSamples` | 2 / 10 | Sparse windows report `insufficient-data` |

### Worked example: the incident fixture at 14:00 UTC

| Scope | 1h burn (failed/total) | 6h burn (failed/total) | Verdict |
| --- | ---: | ---: | --- |
| All endpoints | 14.3× (1/7) | 22.0× (11/50) | **Firing** — both windows above 2× |
| `hooks.acme.example/billing` | 100.0× (1/1) | 75.0× (9/12) | Insufficient data — the last hour holds a single attempt, and sparse windows never page |
| `hooks.acme.example/alerts` | 0.0× (0/2) | 14.3× (2/14) | OK — the 6h window is over but the endpoint recovered; the dual-window rule holds the page |
| `hooks.acme.example/orders` | 0.0× (0/4) | 0.0× (0/24) | OK |

Billing is the instructive row: its 6h burn is extreme and the health table correctly marks it failing on consecutive failures, but the alert engine refuses to page on a one-sample hour. The global alert fires instead, on evidence that can carry the verdict. For streaming callers, `advanceAlertState(previous, evaluation)` folds each new snapshot into a firing/resolved lifecycle: an ok evaluation resolves a firing alert, and an insufficient-data evaluation holds it — absence of evidence is not recovery.

## Alert notifications

An alert panel nobody is paged from is a dashboard, not an alerting system. `planNotifications(transitions, priorState, options)` is the pure planner between the lifecycle reducer and a human: it takes chronological transitions (adapt reducer output with `transitionFromLifecycle`), the per-scope state left by earlier batches, and returns the notifications to deliver, the ones suppressed, and the next state. The input state is never mutated, so a streaming caller threads `plan.state` from snapshot to snapshot.

| Transition | Notification |
| --- | --- |
| → `firing` | Delivered; repeat firing evaluations re-notify only after the cooldown (default 30m, `cooldownMs`) and are suppressed + counted inside it |
| → `escalated` | Delivered immediately — never blocked by the firing cooldown; repeat escalations carry their own cooldown |
| `firing`/`escalated` → `resolved` | Delivered once; closes the episode and resets the firing/escalated cooldown clocks, so a new episode pages at once |
| → `ok` / `insufficient-data` | Never — sparse data neither pages nor announces a recovery it cannot evidence |

Each delivery carries a Slack-shaped payload: a `[FIRING] All endpoints — burn rate 1h 14.3× (1/7 failed) · 6h 22.0× (11/50 failed)` fallback line plus Block Kit blocks with scope, both windows' evidence, the engine's reason, and a dashboard link (`dashboardUrl`, placeholder `.example` by default). `dispatchNotifications(plan, sink)` delivers sequentially through an injected `NotificationSink`; sink errors propagate and stop the batch. The demo sink is `MemoryNotificationOutbox`, rendered as the outbox panel under the alert panel — on the incident fixture it holds exactly one delivery, the global firing page (billing is insufficient-data and never notifies).

Worked planner example (one scope, 30m cooldown): firing at 14:00 delivers; still firing at 14:10 is suppressed (`retryAfterMs` 20m, suppression counted in state); escalated at 14:15 delivers despite the firing cooldown; resolved at 14:40 delivers and resets the clocks, so a refire at 14:50 pages immediately as a new episode.

## Architecture

```mermaid
flowchart LR
  JSON[delivery-stats.json<br/>or live stats endpoint] --> Validate[validateSnapshot<br/>fail-closed]
  Validate --> Stats[src/lib/stats.ts<br/>pure aggregation]
  Stats --> Summary[Summary cards]
  Validate --> Alerts[src/lib/alerts.ts<br/>SLO burn-rate engine]
  Alerts --> Panel[SLO alert panel]
  Alerts --> Notify[src/lib/notifications.ts<br/>cooldown planner + Slack payloads]
  Notify --> Outbox[Notification outbox panel<br/>in-memory sink]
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
- **Static alert evaluation, demo notification sink.** Alerts are evaluated once per snapshot at its `generatedAt` instant; there is no streaming evaluation or silencing. The notification planner, cooldown rules, and Slack-shaped payloads are real and tested, but the demo sink is an in-memory outbox — no Slack message, email, or page is actually sent. A real deployment threads planner state across snapshots and implements the sink as a webhook POST; `escalated` is a transition state callers may layer on, not something the burn-rate engine emits by itself.
- **Alert defaults are webhook-scale heuristics.** A 2-sample floor for the 1h window suits low-volume senders where the 6h window carries the statistical mass; high-traffic senders should raise `minShortSamples`/`minLongSamples` and retune `burnThreshold` against their own paging history. The defaults are constants in one options object, not tuned against production traffic.
- **Client-side only.** There is no auth and no persistence; this is a read-only observability view, not an incident-management system.
- **Hourly buckets are fixed** in the demo shell (`BUCKET_MS` in `App.tsx`); the bucketing function itself takes any width and is tested at boundaries.

## Tests

`npm test` runs 77 tests covering: success-rate denominator and empty-window semantics, outbox derivation at the `maxAttempts` boundary, declared-vs-derived cross-check mismatches, endpoint health classification (sustained 5xx, recovery reset, outbox-only endpoints, dead-letter escalation), epoch-aligned bucketing with gap filling, sparkline geometry, deterministic recent-failure ordering, snapshot validation error paths, fixture internal consistency, SLO burn-rate math against hand-computed values, the dual-window firing rule (both-over fires, single-window holds, exact-threshold boundary), sparse-window guards, the firing/resolved lifecycle reducer, fixture alert verdicts, notification trigger/cooldown/escalation/recovery rules with suppression counting, the golden Slack payload, sink dispatch order and error propagation, and React Testing Library rendering (KPIs, failing-row highlight, sparkline labelling, SLO panel verdicts, notification outbox delivery, dataset switching to the empty state).
