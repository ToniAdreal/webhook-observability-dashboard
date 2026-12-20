/**
 * Multi-window SLO burn-rate alerting over delivery attempts.
 *
 * Burn rate answers "how fast is the error budget being spent?"
 * For an SLO target of 99.0% the allowed error rate (the budget)
 * is 1%, so a window with a 5% observed error rate burns at 5x:
 * it consumes the budget five times faster than the SLO allows.
 *
 * A single window makes a poor pager: a short window reacts fast
 * but fires on noise, a long window is stable but slow. This
 * engine therefore pages only when BOTH a short window (default
 * 1h) and a long window (default 6h) burn above the threshold at
 * the same evaluation instant — the multi-window rule used by
 * Google SRE practice. One window over the line is reported as
 * evidence, never as a page.
 *
 * Two honesty guards, in the same spirit as the rest of this
 * codebase:
 *
 * - Sparse data never pages. A window with fewer than its minimum
 *   sample count yields `insufficient-data`, even when its burn
 *   rate is extreme: one failed attempt in an hour is a burn rate
 *   of 100x and almost no information. The long window carries
 *   the statistical mass; the short window is a recency confirmer.
 * - Insufficient data never resolves a firing alert either. The
 *   lifecycle reducer holds a firing alert through sparse
 *   evaluations, because "no evidence" is not "recovered".
 *
 * Everything here is a pure function over a snapshot: evaluation
 * happens at the snapshot's `generatedAt` instant (or an explicit
 * `now`), windows are `(now - windowMs, now]`, and attempts after
 * `now` are ignored. This is static snapshot evaluation, not a
 * streaming alert system — see the README honest boundaries.
 */

import type { DeliveryAttempt, DeliveryStatsSnapshot } from "./stats";

export interface SloAlertOptions {
  /** SLO success target in (0, 1). Default 0.99 (99.0%). */
  sloTarget?: number;
  /** Page when both windows burn strictly above this. Default 2. */
  burnThreshold?: number;
  /** Short (recency) window width in ms. Default 1h. */
  shortWindowMs?: number;
  /** Long (mass) window width in ms. Default 6h. */
  longWindowMs?: number;
  /** Minimum attempts for the short window to count. Default 2. */
  minShortSamples?: number;
  /** Minimum attempts for the long window to count. Default 10. */
  minLongSamples?: number;
  /** Evaluation instant, ms since epoch. Default: snapshot `generatedAt`. */
  now?: number;
}

export interface SloAlertConfig {
  sloTarget: number;
  burnThreshold: number;
  shortWindowMs: number;
  longWindowMs: number;
  minShortSamples: number;
  minLongSamples: number;
  now: number;
}

const HOUR_MS = 3_600_000;

function resolveConfig(snapshot: DeliveryStatsSnapshot, options: SloAlertOptions): SloAlertConfig {
  const config: SloAlertConfig = {
    sloTarget: options.sloTarget ?? 0.99,
    burnThreshold: options.burnThreshold ?? 2,
    shortWindowMs: options.shortWindowMs ?? HOUR_MS,
    longWindowMs: options.longWindowMs ?? 6 * HOUR_MS,
    minShortSamples: options.minShortSamples ?? 2,
    minLongSamples: options.minLongSamples ?? 10,
    now: options.now ?? Date.parse(snapshot.generatedAt),
  };
  if (!Number.isFinite(config.sloTarget) || config.sloTarget <= 0 || config.sloTarget >= 1) {
    throw new RangeError(
      `evaluateSloAlerts: sloTarget must be in (0, 1), got ${config.sloTarget}`,
    );
  }
  if (!Number.isFinite(config.burnThreshold) || config.burnThreshold <= 0) {
    throw new RangeError(
      `evaluateSloAlerts: burnThreshold must be a positive finite number, got ${config.burnThreshold}`,
    );
  }
  for (const [name, value] of [
    ["shortWindowMs", config.shortWindowMs],
    ["longWindowMs", config.longWindowMs],
  ] as const) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`evaluateSloAlerts: ${name} must be a positive finite number, got ${value}`);
    }
  }
  if (config.shortWindowMs >= config.longWindowMs) {
    throw new RangeError(
      `evaluateSloAlerts: shortWindowMs (${config.shortWindowMs}) must be smaller than longWindowMs (${config.longWindowMs})`,
    );
  }
  for (const [name, value] of [
    ["minShortSamples", config.minShortSamples],
    ["minLongSamples", config.minLongSamples],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) {
      throw new RangeError(`evaluateSloAlerts: ${name} must be a positive integer, got ${value}`);
    }
  }
  if (!Number.isFinite(config.now)) {
    throw new RangeError(`evaluateSloAlerts: now must be a finite number, got ${config.now}`);
  }
  return config;
}

/**
 * Burn rate for a window: observed error rate divided by the
 * error budget implied by the SLO target. `null` when the window
 * has no attempts — there is no rate to burn. A target of 1 (or
 * outside (0, 1)) is rejected: a zero budget makes the ratio
 * meaningless rather than infinite.
 */
export function burnRate(failed: number, total: number, sloTarget: number): number | null {
  if (!Number.isFinite(sloTarget) || sloTarget <= 0 || sloTarget >= 1) {
    throw new RangeError(`burnRate: sloTarget must be in (0, 1), got ${sloTarget}`);
  }
  if (!Number.isInteger(failed) || !Number.isInteger(total) || failed < 0 || total < 0) {
    throw new RangeError(`burnRate: counts must be non-negative integers, got ${failed}/${total}`);
  }
  if (failed > total) {
    throw new RangeError(`burnRate: failed (${failed}) exceeds total (${total})`);
  }
  if (total === 0) return null;
  return failed / total / (1 - sloTarget);
}

export interface WindowEvidence {
  windowMs: number;
  /** Human label such as "1h" or "6h". */
  label: string;
  total: number;
  failed: number;
  /** Observed error rate in [0, 1], or null for an empty window. */
  errorRate: number | null;
  /** Burn rate against the SLO budget, or null for an empty window. */
  burnRate: number | null;
  minSamples: number;
  /** True when the window holds at least `minSamples` attempts. */
  sufficient: boolean;
  /** True when sufficient evidence is not required to know: burn > threshold. */
  overThreshold: boolean;
}

/** "1h" / "6h" / "30m" style label for a window width. */
export function formatWindowLabel(windowMs: number): string {
  if (windowMs % HOUR_MS === 0) return `${windowMs / HOUR_MS}h`;
  if (windowMs % 60_000 === 0) return `${windowMs / 60_000}m`;
  return `${windowMs}ms`;
}

/**
 * Evidence for one window ending at `now`. The window is
 * `(now - windowMs, now]`: an attempt exactly `windowMs` old has
 * aged out, an attempt at exactly `now` counts, and attempts
 * after `now` (clock skew, future-dated log lines) never count.
 */
export function windowEvidence(
  attempts: readonly DeliveryAttempt[],
  config: Pick<SloAlertConfig, "now" | "sloTarget" | "burnThreshold">,
  windowMs: number,
  minSamples: number,
): WindowEvidence {
  let total = 0;
  let failed = 0;
  for (const a of attempts) {
    if (a.at > config.now - windowMs && a.at <= config.now) {
      total++;
      if (!a.ok) failed++;
    }
  }
  const burn = burnRate(failed, total, config.sloTarget);
  return {
    windowMs,
    label: formatWindowLabel(windowMs),
    total,
    failed,
    errorRate: total === 0 ? null : failed / total,
    burnRate: burn,
    minSamples,
    sufficient: total >= minSamples,
    overThreshold: burn !== null && burn > config.burnThreshold,
  };
}

export type AlertStatus = "firing" | "ok" | "insufficient-data";

export interface ScopeAlert {
  /** "global" for all endpoints combined, otherwise the endpoint URL. */
  scope: string;
  status: AlertStatus;
  short: WindowEvidence;
  long: WindowEvidence;
  /** One deterministic line explaining the verdict from the evidence. */
  reason: string;
}

const STATUS_RANK: Record<AlertStatus, number> = {
  firing: 0,
  "insufficient-data": 1,
  ok: 2,
};

function evaluateScope(
  scope: string,
  attempts: readonly DeliveryAttempt[],
  config: SloAlertConfig,
): ScopeAlert {
  const short = windowEvidence(attempts, config, config.shortWindowMs, config.minShortSamples);
  const long = windowEvidence(attempts, config, config.longWindowMs, config.minLongSamples);
  const threshold = config.burnThreshold;

  let status: AlertStatus;
  let reason: string;
  if (!short.sufficient || !long.sufficient) {
    status = "insufficient-data";
    const lacking = [
      !short.sufficient ? `${short.label} window has ${short.total} sample${short.total === 1 ? "" : "s"} (needs ${short.minSamples})` : null,
      !long.sufficient ? `${long.label} window has ${long.total} sample${long.total === 1 ? "" : "s"} (needs ${long.minSamples})` : null,
    ].filter((s): s is string => s !== null);
    reason = `insufficient data: ${lacking.join("; ")} — sparse windows never page`;
  } else if (short.overThreshold && long.overThreshold) {
    status = "firing";
    reason = `both windows burn above ${threshold}× (${short.label} ${formatBurnRate(short.burnRate)}, ${long.label} ${formatBurnRate(long.burnRate)})`;
  } else if (short.overThreshold || long.overThreshold) {
    status = "ok";
    const over = short.overThreshold ? short : long;
    const under = short.overThreshold ? long : short;
    reason = `${over.label} window over threshold (${formatBurnRate(over.burnRate)}) but ${under.label} window under (${formatBurnRate(under.burnRate)}) — the dual-window rule holds the page`;
  } else {
    status = "ok";
    reason = `both windows at or under ${threshold}× (${short.label} ${formatBurnRate(short.burnRate)}, ${long.label} ${formatBurnRate(long.burnRate)})`;
  }
  return { scope, status, short, long, reason };
}

export interface SloAlertReport {
  config: SloAlertConfig;
  /** Evaluation instant (ms since epoch); equals `config.now`. */
  evaluatedAt: number;
  global: ScopeAlert;
  /** Per-endpoint verdicts, firing first, then insufficient-data, then ok. */
  endpoints: ScopeAlert[];
  /** Scopes currently firing, "global" first when present. */
  firing: string[];
}

/**
 * Evaluate the global scope and every endpoint scope in a
 * snapshot. Endpoints are the union of the attempt log and the
 * outbox entries, so an endpoint holding dead letters but no
 * in-window attempts still gets an (insufficient-data) verdict
 * instead of vanishing from the alert surface.
 */
export function evaluateSloAlerts(
  snapshot: DeliveryStatsSnapshot,
  options: SloAlertOptions = {},
): SloAlertReport {
  const config = resolveConfig(snapshot, options);
  const global = evaluateScope("global", snapshot.attempts, config);

  const byEndpoint = new Map<string, DeliveryAttempt[]>();
  for (const a of snapshot.attempts) {
    const list = byEndpoint.get(a.endpoint) ?? [];
    list.push(a);
    byEndpoint.set(a.endpoint, list);
  }
  for (const e of snapshot.entries) {
    if (!byEndpoint.has(e.endpoint)) byEndpoint.set(e.endpoint, []);
  }
  const endpoints = [...byEndpoint.entries()]
    .map(([endpoint, list]) => evaluateScope(endpoint, list, config))
    .sort(
      (a, b) =>
        STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.scope.localeCompare(b.scope),
    );

  const firing = [
    ...(global.status === "firing" ? ["global"] : []),
    ...endpoints.filter((e) => e.status === "firing").map((e) => e.scope),
  ];
  return { config, evaluatedAt: config.now, global, endpoints, firing };
}

export type AlertLifecycleState = "ok" | "firing" | "resolved" | "insufficient-data";

export interface AlertLifecycle {
  state: AlertLifecycleState;
  /** State before this evaluation; null when never evaluated before. */
  previous: AlertLifecycleState | null;
  /** True when this evaluation moved the alert to a different state. */
  transitioned: boolean;
  /**
   * True when sparse data held a firing/resolved alert in place:
   * the evaluation carried no evidence either way, so the alert
   * neither resolved nor re-fired.
   */
  held: boolean;
  evidence: ScopeAlert;
}

/**
 * Advance one alert's lifecycle with a fresh evaluation — the
 * state machine a streaming caller runs per snapshot:
 *
 * - a firing evaluation always lands in `firing` (a resolved
 *   alert that burns again starts a new episode);
 * - an ok evaluation resolves a firing alert (`resolved`) and
 *   leaves a resolved alert resolved until it burns again;
 * - an insufficient-data evaluation holds `firing` and `resolved`
 *   alerts (absence of evidence is not recovery) and otherwise
 *   reports `insufficient-data`.
 */
export function advanceAlertState(
  previous: AlertLifecycleState | null,
  evaluation: ScopeAlert,
): AlertLifecycle {
  const before: AlertLifecycleState = previous ?? "ok";
  let state: AlertLifecycleState;
  let held = false;
  if (evaluation.status === "firing") {
    state = "firing";
  } else if (evaluation.status === "ok") {
    state = before === "firing" || before === "resolved" ? "resolved" : "ok";
  } else if (before === "firing" || before === "resolved") {
    state = before;
    held = true;
  } else {
    state = "insufficient-data";
  }
  return { state, previous, transitioned: state !== before, held, evidence: evaluation };
}

/** Burn rates render as "14.3×"; an empty window renders as "—". */
export function formatBurnRate(burn: number | null): string {
  if (burn === null) return "—";
  return `${burn.toFixed(1)}×`;
}
