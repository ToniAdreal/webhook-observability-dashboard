/**
 * Pure aggregation logic for webhook delivery observability.
 *
 * The snapshot shape deliberately mirrors the outbox observability
 * surface of the sibling state-machine repos
 * (`escrow-state-machine-ts` / `dataquest-task-lifecycle`):
 *
 * - `outbox` is exactly their `stats()` result:
 *   `{ size, pending, deadLettered, totalAttempts }`, where
 *   `size = pending + deadLettered` and `totalAttempts` sums the
 *   consecutive-failure count of every tracked pair.
 * - `entries` are their outbox entries
 *   (`{ endpoint, eventId, attempts, lastError?, lastAt }`); a pair
 *   is pending while `attempts < maxAttempts` and dead-lettered once
 *   `attempts >= maxAttempts`.
 * - `attempts` is the raw delivery-attempt log those outboxes are
 *   fed from (`{ endpoint, eventId, ok, status?, error?, at }`).
 *
 * Everything in this module is a pure function over plain data: no
 * fetching, no clocks, no framework. The React layer only renders
 * what these functions derive, so every number on the dashboard is
 * unit-testable without a browser.
 */

export interface DeliveryAttempt {
  endpoint: string;
  eventId: string;
  /** Whether the attempt succeeded (2xx). */
  ok: boolean;
  /** HTTP status when known; a network failure has none. */
  status?: number;
  /** Human-readable failure reason, when the sender recorded one. */
  error?: string;
  /** Attempt time, ms since the epoch. */
  at: number;
}

export interface OutboxEntry {
  endpoint: string;
  eventId: string;
  /** Consecutive failures recorded for this pair since last success. */
  attempts: number;
  lastError?: string;
  /** ms since the epoch of the most recent failed attempt. */
  lastAt: number;
}

export interface OutboxStats {
  size: number;
  pending: number;
  deadLettered: number;
  totalAttempts: number;
}

export interface DeliveryStatsSnapshot {
  /** ISO-8601 timestamp of when the snapshot was taken. */
  generatedAt: string;
  /** Retry budget: `attempts >= maxAttempts` means dead-lettered. */
  maxAttempts: number;
  outbox: OutboxStats;
  entries: OutboxEntry[];
  attempts: DeliveryAttempt[];
}

/**
 * Delivery success rate in [0, 1], or `null` when there is nothing
 * to rate. The denominator is every attempt made — successes over
 * total — never successes over failures. An empty window is `null`,
 * not 0: "no traffic" and "all traffic failed" are different
 * operational facts and must not render the same.
 */
export function successRate(succeeded: number, total: number): number | null {
  if (!Number.isInteger(succeeded) || !Number.isInteger(total) || succeeded < 0 || total < 0) {
    throw new RangeError(`successRate: counts must be non-negative integers, got ${succeeded}/${total}`);
  }
  if (succeeded > total) {
    throw new RangeError(`successRate: succeeded (${succeeded}) exceeds total (${total})`);
  }
  if (total === 0) return null;
  return succeeded / total;
}

export interface AttemptsSummary {
  total: number;
  succeeded: number;
  failed: number;
  successRate: number | null;
  /** Distinct endpoints seen in the attempt log. */
  endpoints: number;
  firstAt: number | null;
  lastAt: number | null;
}

export function summarizeAttempts(attempts: readonly DeliveryAttempt[]): AttemptsSummary {
  let succeeded = 0;
  let firstAt: number | null = null;
  let lastAt: number | null = null;
  const endpoints = new Set<string>();
  for (const a of attempts) {
    if (a.ok) succeeded++;
    endpoints.add(a.endpoint);
    if (firstAt === null || a.at < firstAt) firstAt = a.at;
    if (lastAt === null || a.at > lastAt) lastAt = a.at;
  }
  const total = attempts.length;
  return {
    total,
    succeeded,
    failed: total - succeeded,
    successRate: successRate(succeeded, total),
    endpoints: endpoints.size,
    firstAt,
    lastAt,
  };
}

/**
 * Re-derive the outbox stats from the tracked entries, exactly as
 * the sibling outboxes' `stats()` does: pending is
 * `attempts < maxAttempts`, dead-lettered is
 * `attempts >= maxAttempts`, `size` is their sum and
 * `totalAttempts` sums every entry's failure count.
 */
export function deriveOutboxStats(
  entries: readonly OutboxEntry[],
  maxAttempts: number,
): OutboxStats {
  let pending = 0;
  let deadLettered = 0;
  let totalAttempts = 0;
  for (const e of entries) {
    totalAttempts += e.attempts;
    if (e.attempts >= maxAttempts) deadLettered++;
    else pending++;
  }
  return { size: pending + deadLettered, pending, deadLettered, totalAttempts };
}

export interface OutboxCrossCheck {
  matches: boolean;
  derived: OutboxStats;
  /** One human-readable line per disagreeing field; empty when consistent. */
  mismatches: string[];
}

/**
 * Cross-check a snapshot's declared `outbox` stats against the
 * entries it carries. A dashboard that silently renders a stats
 * block disagreeing with its own entry list would mislead an
 * operator during an incident, so the mismatch is surfaced, not
 * smoothed over.
 */
export function crossCheckOutbox(snapshot: DeliveryStatsSnapshot): OutboxCrossCheck {
  const derived = deriveOutboxStats(snapshot.entries, snapshot.maxAttempts);
  const declared = snapshot.outbox;
  const mismatches: string[] = [];
  const fields: (keyof OutboxStats)[] = ["size", "pending", "deadLettered", "totalAttempts"];
  for (const f of fields) {
    if (declared[f] !== derived[f]) {
      mismatches.push(`${f}: snapshot declares ${declared[f]}, entries derive ${derived[f]}`);
    }
  }
  return { matches: mismatches.length === 0, derived, mismatches };
}

export type EndpointHealthLevel = "healthy" | "degraded" | "failing" | "unknown";

export interface EndpointHealth {
  endpoint: string;
  total: number;
  succeeded: number;
  failed: number;
  successRate: number | null;
  /** Outbox pairs for this endpoint still inside their retry budget. */
  pending: number;
  /** Outbox pairs for this endpoint that exhausted retries. */
  deadLettered: number;
  /**
   * Failures in a row ending at the most recent attempt. A trailing
   * success resets this to 0 — it measures "is it failing *now*",
   * not "did it ever fail".
   */
  consecutiveFailures: number;
  lastStatus: number | null;
  lastAt: number | null;
  health: EndpointHealthLevel;
}

const HEALTH_RANK: Record<EndpointHealthLevel, number> = {
  failing: 0,
  degraded: 1,
  healthy: 2,
  unknown: 3,
};

/**
 * Per-endpoint health, worst first.
 *
 * Classification (deliberately simple and explainable in an
 * incident review):
 *
 * - `unknown` — the endpoint appears in the outbox entries but has
 *   no attempts in the log window, so there is nothing to rate.
 * - `failing` — at least 3 failures in a row right now, or a
 *   dead-lettered pair while the latest attempt also failed: the
 *   endpoint is down and the retry budget is already burning.
 * - `degraded` — any of: success rate under 95%, a trailing
 *   failure, or a dead-lettered pair that has since recovered.
 *   Worth watching, not yet an outage.
 * - `healthy` — none of the above.
 *
 * Endpoints are the union of the attempt log and the outbox
 * entries, so an endpoint whose traffic aged out of the log window
 * but still holds dead letters stays visible.
 */
export function endpointHealth(snapshot: DeliveryStatsSnapshot): EndpointHealth[] {
  const byEndpoint = new Map<string, DeliveryAttempt[]>();
  for (const a of snapshot.attempts) {
    const list = byEndpoint.get(a.endpoint) ?? [];
    list.push(a);
    byEndpoint.set(a.endpoint, list);
  }
  const outboxByEndpoint = new Map<string, { pending: number; deadLettered: number }>();
  for (const e of snapshot.entries) {
    const agg = outboxByEndpoint.get(e.endpoint) ?? { pending: 0, deadLettered: 0 };
    if (e.attempts >= snapshot.maxAttempts) agg.deadLettered++;
    else agg.pending++;
    outboxByEndpoint.set(e.endpoint, agg);
    if (!byEndpoint.has(e.endpoint)) byEndpoint.set(e.endpoint, []);
  }

  const rows: EndpointHealth[] = [];
  for (const [endpoint, list] of byEndpoint) {
    const sorted = [...list].sort((x, y) => x.at - y.at || x.eventId.localeCompare(y.eventId));
    const total = sorted.length;
    const succeeded = sorted.filter((a) => a.ok).length;
    const rate = successRate(succeeded, total);
    let consecutiveFailures = 0;
    for (let i = sorted.length - 1; i >= 0; i--) {
      if (sorted[i].ok) break;
      consecutiveFailures++;
    }
    const last = sorted[sorted.length - 1];
    const outbox = outboxByEndpoint.get(endpoint) ?? { pending: 0, deadLettered: 0 };
    let health: EndpointHealthLevel;
    if (total === 0) health = "unknown";
    else if (consecutiveFailures >= 3 || (outbox.deadLettered > 0 && consecutiveFailures >= 1)) health = "failing";
    else if ((rate !== null && rate < 0.95) || consecutiveFailures >= 1 || outbox.deadLettered > 0) health = "degraded";
    else health = "healthy";
    rows.push({
      endpoint,
      total,
      succeeded,
      failed: total - succeeded,
      successRate: rate,
      pending: outbox.pending,
      deadLettered: outbox.deadLettered,
      consecutiveFailures,
      lastStatus: last?.status ?? null,
      lastAt: last?.at ?? null,
      health,
    });
  }
  rows.sort(
    (a, b) => HEALTH_RANK[a.health] - HEALTH_RANK[b.health] || a.endpoint.localeCompare(b.endpoint),
  );
  return rows;
}

export interface TimeBucket {
  /** Bucket start, ms since the epoch, aligned to `bucketMs`. */
  start: number;
  total: number;
  succeeded: number;
  failed: number;
  successRate: number | null;
}

/**
 * Bucket attempts into fixed-width, epoch-aligned time buckets.
 * An attempt exactly on a boundary belongs to the bucket starting
 * there. Buckets between the first and last non-empty bucket are
 * filled even when empty (rate `null`): a traffic gap must read as
 * a gap in the series, not silently compress the timeline.
 */
export function bucketAttempts(
  attempts: readonly DeliveryAttempt[],
  bucketMs: number,
): TimeBucket[] {
  if (!Number.isFinite(bucketMs) || bucketMs <= 0) {
    throw new RangeError(`bucketAttempts: bucketMs must be a positive finite number, got ${bucketMs}`);
  }
  if (attempts.length === 0) return [];
  const counts = new Map<number, { total: number; succeeded: number }>();
  let min = Infinity;
  let max = -Infinity;
  for (const a of attempts) {
    const start = Math.floor(a.at / bucketMs) * bucketMs;
    const c = counts.get(start) ?? { total: 0, succeeded: 0 };
    c.total++;
    if (a.ok) c.succeeded++;
    counts.set(start, c);
    if (start < min) min = start;
    if (start > max) max = start;
  }
  const buckets: TimeBucket[] = [];
  for (let start = min; start <= max; start += bucketMs) {
    const c = counts.get(start) ?? { total: 0, succeeded: 0 };
    buckets.push({
      start,
      total: c.total,
      succeeded: c.succeeded,
      failed: c.total - c.succeeded,
      successRate: successRate(c.succeeded, c.total),
    });
  }
  return buckets;
}

export interface SparklinePoint {
  x: number;
  y: number;
}

/**
 * Map bucket success rates to sparkline coordinates. Rate 1 sits
 * at the top padding edge, rate 0 at the bottom. Buckets with a
 * `null` rate (no traffic) produce no point — the line breaks
 * across the gap rather than inventing a value. A single rated
 * bucket is centered horizontally.
 */
export function sparklinePoints(
  buckets: readonly TimeBucket[],
  width: number,
  height: number,
  padding = 2,
): SparklinePoint[] {
  const rated = buckets.filter((b) => b.successRate !== null);
  if (rated.length === 0) return [];
  const innerW = Math.max(width - padding * 2, 0);
  const innerH = Math.max(height - padding * 2, 0);
  return rated.map((b, i) => {
    const x = rated.length === 1 ? width / 2 : padding + (innerW * i) / (rated.length - 1);
    const y = padding + innerH * (1 - (b.successRate as number));
    return { x: round2(x), y: round2(y) };
  });
}

export function sparklinePolyline(
  buckets: readonly TimeBucket[],
  width: number,
  height: number,
  padding = 2,
): string {
  return sparklinePoints(buckets, width, height, padding)
    .map((p) => `${p.x},${p.y}`)
    .join(" ");
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Most recent failed attempts first; ties broken deterministically. */
export function recentFailures(
  attempts: readonly DeliveryAttempt[],
  limit = 5,
): DeliveryAttempt[] {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError(`recentFailures: limit must be a non-negative integer, got ${limit}`);
  }
  return attempts
    .filter((a) => !a.ok)
    .sort((x, y) => y.at - x.at || x.endpoint.localeCompare(y.endpoint) || x.eventId.localeCompare(y.eventId))
    .slice(0, limit);
}

/** `null` (no traffic to rate) renders as an em dash, never as 0%. */
export function formatPercent(rate: number | null): string {
  if (rate === null) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

function fail(path: string, expectation: string): never {
  throw new TypeError(`invalid delivery stats snapshot: ${path} ${expectation}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonNegativeInt(v: unknown, path: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) fail(path, "must be a non-negative integer");
  return v as number;
}

function nonEmptyString(v: unknown, path: string): string {
  if (typeof v !== "string" || v.length === 0) fail(path, "must be a non-empty string");
  return v as string;
}

function finiteNumber(v: unknown, path: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) fail(path, "must be a finite number");
  return v as number;
}

/**
 * Validate an untrusted snapshot (parsed JSON) and return a
 * normalized copy. Fail-closed: any malformed field throws a
 * `TypeError` naming the offending path, because rendering
 * half-valid observability data during an incident is worse than
 * rendering an error.
 */
export function validateSnapshot(input: unknown): DeliveryStatsSnapshot {
  if (!isRecord(input)) fail("(root)", "must be an object");
  const generatedAt = nonEmptyString(input.generatedAt, "generatedAt");
  if (Number.isNaN(Date.parse(generatedAt))) fail("generatedAt", "must be a parseable ISO-8601 timestamp");
  const maxAttempts = input.maxAttempts;
  if (typeof maxAttempts !== "number" || !Number.isInteger(maxAttempts) || maxAttempts < 1) {
    fail("maxAttempts", "must be a positive integer");
  }
  if (!isRecord(input.outbox)) fail("outbox", "must be an object");
  const outbox: OutboxStats = {
    size: nonNegativeInt(input.outbox.size, "outbox.size"),
    pending: nonNegativeInt(input.outbox.pending, "outbox.pending"),
    deadLettered: nonNegativeInt(input.outbox.deadLettered, "outbox.deadLettered"),
    totalAttempts: nonNegativeInt(input.outbox.totalAttempts, "outbox.totalAttempts"),
  };
  if (!Array.isArray(input.entries)) fail("entries", "must be an array");
  const entries: OutboxEntry[] = input.entries.map((raw, i) => {
    const path = `entries[${i}]`;
    if (!isRecord(raw)) fail(path, "must be an object");
    const entry: OutboxEntry = {
      endpoint: nonEmptyString(raw.endpoint, `${path}.endpoint`),
      eventId: nonEmptyString(raw.eventId, `${path}.eventId`),
      attempts: nonNegativeInt(raw.attempts, `${path}.attempts`),
      lastAt: finiteNumber(raw.lastAt, `${path}.lastAt`),
    };
    if (raw.lastError !== undefined) {
      if (typeof raw.lastError !== "string") fail(`${path}.lastError`, "must be a string when present");
      entry.lastError = raw.lastError;
    }
    return entry;
  });
  if (!Array.isArray(input.attempts)) fail("attempts", "must be an array");
  const attempts: DeliveryAttempt[] = input.attempts.map((raw, i) => {
    const path = `attempts[${i}]`;
    if (!isRecord(raw)) fail(path, "must be an object");
    if (typeof raw.ok !== "boolean") fail(`${path}.ok`, "must be a boolean");
    const attempt: DeliveryAttempt = {
      endpoint: nonEmptyString(raw.endpoint, `${path}.endpoint`),
      eventId: nonEmptyString(raw.eventId, `${path}.eventId`),
      ok: raw.ok,
      at: finiteNumber(raw.at, `${path}.at`),
    };
    if (raw.status !== undefined) {
      const s = raw.status;
      if (typeof s !== "number" || !Number.isInteger(s) || s < 100 || s > 599) {
        fail(`${path}.status`, "must be an HTTP status integer (100-599) when present");
      }
      attempt.status = s;
    }
    if (raw.error !== undefined) {
      if (typeof raw.error !== "string") fail(`${path}.error`, "must be a string when present");
      attempt.error = raw.error;
    }
    return attempt;
  });
  return { generatedAt, maxAttempts: maxAttempts as number, outbox, entries, attempts };
}
