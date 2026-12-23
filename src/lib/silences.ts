/**
 * Alert silences and maintenance windows: the on-call surface
 * that lets a planned maintenance night not page anyone, without
 * hiding the alert state itself.
 *
 * A silence is a scoped, expiring suppression rule. It matches a
 * notification by alert name, scope, notification kind, and
 * labels (every configured matcher dimension must match; an
 * unconfigured dimension matches everything), and it is active
 * on the half-open interval `[startsAt, endsAt)`: at exactly
 * `endsAt` the silence has expired and delivery resumes, so a
 * maintenance window never needs a manual "unsilence" step.
 *
 * Silences suppress notifications only. Alert evaluation and
 * the firing/resolved lifecycle (`alerts.ts`) know nothing
 * about them, so a silenced alert still shows as firing on the
 * dashboard — the state is never hidden, only the page is.
 *
 * A maintenance window is the batch form: one declaration
 * (window, creator, reason, optional scope list) expands into
 * one silence per scope — or a single all-scopes silence when
 * no scopes are listed — each tagged with the window id so the
 * planner's suppressed entries can be attributed back to the
 * window and summarised after it ends.
 *
 * Everything here is pure and in-memory: no persistence, no
 * clock of its own. Callers pass instants in, which keeps the
 * expiry boundary exactly testable.
 */

export type SilenceNotificationKind = "firing" | "escalated" | "resolved";

/** Alert name assumed when a transition does not carry one. */
export const DEFAULT_ALERT_NAME = "slo-burn-rate";

export interface SilenceMatcher {
  /** Alert names to match (e.g. "slo-burn-rate"). Absent = any. */
  alertNames?: readonly string[];
  /**
   * Scopes to match: "global", endpoint URLs, or "*" for every
   * scope. Absent = any scope.
   */
  scopes?: readonly string[];
  /** Notification kinds to match. Absent = any kind. */
  kinds?: readonly SilenceNotificationKind[];
  /** Labels that must all be present with exactly these values. */
  labels?: Readonly<Record<string, string>>;
}

export interface AlertSilence {
  id: string;
  matcher: SilenceMatcher;
  /** Active from this instant, ms since epoch (inclusive). */
  startsAt: number;
  /** Expires at this instant, ms since epoch (exclusive). */
  endsAt: number;
  createdBy: string;
  reason: string;
  /** Set when this silence was expanded from a maintenance window. */
  maintenanceWindowId?: string;
}

export type SilenceStatus = "scheduled" | "active" | "expired";

const KINDS: readonly SilenceNotificationKind[] = ["firing", "escalated", "resolved"];

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RangeError(`silence: ${field} must be a non-empty string`);
  }
  return value;
}

function validateMatcher(matcher: SilenceMatcher, owner: string): SilenceMatcher {
  if (matcher === null || typeof matcher !== "object" || Array.isArray(matcher)) {
    throw new RangeError(`silence: ${owner}.matcher must be an object`);
  }
  const copy: SilenceMatcher = {};
  for (const field of ["alertNames", "scopes"] as const) {
    const values = matcher[field];
    if (values === undefined) continue;
    if (!Array.isArray(values) || values.length === 0) {
      throw new RangeError(
        `silence: ${owner}.matcher.${field} must be a non-empty array when present`,
      );
    }
    for (const value of values) requireNonEmpty(value, `${owner}.matcher.${field}[]`);
    copy[field] = [...values];
  }
  if (matcher.kinds !== undefined) {
    if (!Array.isArray(matcher.kinds) || matcher.kinds.length === 0) {
      throw new RangeError(`silence: ${owner}.matcher.kinds must be a non-empty array when present`);
    }
    for (const kind of matcher.kinds) {
      if (!KINDS.includes(kind)) {
        throw new RangeError(`silence: ${owner}.matcher.kinds has unknown kind: ${kind}`);
      }
    }
    copy.kinds = [...matcher.kinds];
  }
  if (matcher.labels !== undefined) {
    if (
      matcher.labels === null ||
      typeof matcher.labels !== "object" ||
      Array.isArray(matcher.labels) ||
      Object.keys(matcher.labels).length === 0
    ) {
      throw new RangeError(
        `silence: ${owner}.matcher.labels must be a non-empty object when present`,
      );
    }
    for (const [key, value] of Object.entries(matcher.labels)) {
      requireNonEmpty(key, `${owner}.matcher.labels key`);
      if (typeof value !== "string") {
        throw new RangeError(`silence: ${owner}.matcher.labels.${key} must be a string`);
      }
    }
    copy.labels = { ...matcher.labels };
  }
  return copy;
}

/**
 * Validate and normalise one silence declaration. Returns a
 * defensive copy: later mutation of the input (or its matcher
 * arrays) cannot change the silence the planner holds.
 */
export function createSilence(input: AlertSilence): AlertSilence {
  if (input === null || typeof input !== "object") {
    throw new RangeError("silence: declaration must be an object");
  }
  const id = requireNonEmpty(input.id, "id");
  const createdBy = requireNonEmpty(input.createdBy, `silence ${id}.createdBy`);
  const reason = requireNonEmpty(input.reason, `silence ${id}.reason`);
  if (!Number.isFinite(input.startsAt) || !Number.isFinite(input.endsAt)) {
    throw new RangeError(`silence ${id}: startsAt/endsAt must be finite instants`);
  }
  if (input.endsAt <= input.startsAt) {
    throw new RangeError(
      `silence ${id}: endsAt (${input.endsAt}) must be after startsAt (${input.startsAt})`,
    );
  }
  const silence: AlertSilence = {
    id,
    matcher: validateMatcher(input.matcher ?? {}, `silence ${id}`),
    startsAt: input.startsAt,
    endsAt: input.endsAt,
    createdBy,
    reason,
  };
  if (input.maintenanceWindowId !== undefined) {
    silence.maintenanceWindowId = requireNonEmpty(
      input.maintenanceWindowId,
      `silence ${id}.maintenanceWindowId`,
    );
  }
  return silence;
}

/** Validate a silence list: every entry valid, ids unique. */
export function validateSilences(silences: readonly AlertSilence[]): AlertSilence[] {
  if (!Array.isArray(silences)) {
    throw new RangeError("silence: silences must be an array");
  }
  const seen = new Set<string>();
  return silences.map((input) => {
    const silence = createSilence(input);
    if (seen.has(silence.id)) {
      throw new RangeError(`silence: duplicate silence id: ${silence.id}`);
    }
    seen.add(silence.id);
    return silence;
  });
}

/**
 * Lifecycle of a silence at `now`. The active interval is
 * `[startsAt, endsAt)`: exactly at `endsAt` the silence is
 * expired, so a notification at the expiry instant delivers.
 */
export function silenceStatus(silence: AlertSilence, now: number): SilenceStatus {
  if (!Number.isFinite(now)) {
    throw new RangeError(`silenceStatus: now must be finite, got ${now}`);
  }
  if (now < silence.startsAt) return "scheduled";
  if (now < silence.endsAt) return "active";
  return "expired";
}

/** True when the silence is active and about to expire within `withinMs`. */
export function isExpiringSoon(silence: AlertSilence, now: number, withinMs: number): boolean {
  if (!Number.isFinite(withinMs) || withinMs < 0) {
    throw new RangeError(`isExpiringSoon: withinMs must be non-negative, got ${withinMs}`);
  }
  return silenceStatus(silence, now) === "active" && silence.endsAt - now <= withinMs;
}

export interface SilenceMatchTarget {
  scope: string;
  kind: SilenceNotificationKind;
  at: number;
  alertName?: string;
  labels?: Readonly<Record<string, string>>;
}

/** Does this silence suppress this notification at this instant? */
export function silenceMatches(silence: AlertSilence, target: SilenceMatchTarget): boolean {
  if (silenceStatus(silence, target.at) !== "active") return false;
  const { matcher } = silence;
  if (matcher.alertNames !== undefined) {
    const alertName = target.alertName ?? DEFAULT_ALERT_NAME;
    if (!matcher.alertNames.includes(alertName)) return false;
  }
  if (
    matcher.scopes !== undefined &&
    !matcher.scopes.includes("*") &&
    !matcher.scopes.includes(target.scope)
  ) {
    return false;
  }
  if (matcher.kinds !== undefined && !matcher.kinds.includes(target.kind)) return false;
  if (matcher.labels !== undefined) {
    for (const [key, value] of Object.entries(matcher.labels)) {
      if (target.labels?.[key] !== value) return false;
    }
  }
  return true;
}

/** All silences suppressing this notification, in declaration order. */
export function matchingSilences(
  silences: readonly AlertSilence[],
  target: SilenceMatchTarget,
): AlertSilence[] {
  return silences.filter((silence) => silenceMatches(silence, target));
}

export interface MaintenanceWindow {
  id: string;
  startsAt: number;
  endsAt: number;
  createdBy: string;
  reason: string;
  /** Scopes covered; absent = every scope. */
  scopes?: readonly string[];
}

export interface MaintenanceWindowPlan {
  window: MaintenanceWindow;
  /** One silence per listed scope, or one all-scopes silence. */
  silences: AlertSilence[];
}

/**
 * Expand a maintenance window into its silences. With a scope
 * list the window silences exactly those scopes (one silence
 * each, so per-scope expiry and attribution stay visible);
 * without one it silences every scope. Either way the silences
 * expire with the window — the end of maintenance is the end
 * of suppression, with no manual step to forget.
 */
export function createMaintenanceWindow(input: MaintenanceWindow): MaintenanceWindowPlan {
  if (input === null || typeof input !== "object") {
    throw new RangeError("maintenance window: declaration must be an object");
  }
  const id = requireNonEmpty(input.id, "maintenance window id");
  const createdBy = requireNonEmpty(input.createdBy, `maintenance window ${id}.createdBy`);
  const reason = requireNonEmpty(input.reason, `maintenance window ${id}.reason`);
  if (!Number.isFinite(input.startsAt) || !Number.isFinite(input.endsAt)) {
    throw new RangeError(`maintenance window ${id}: startsAt/endsAt must be finite instants`);
  }
  if (input.endsAt <= input.startsAt) {
    throw new RangeError(
      `maintenance window ${id}: endsAt (${input.endsAt}) must be after startsAt (${input.startsAt})`,
    );
  }
  let scopes: string[] | undefined;
  if (input.scopes !== undefined) {
    if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
      throw new RangeError(
        `maintenance window ${id}: scopes must be a non-empty array when present`,
      );
    }
    for (const scope of input.scopes) requireNonEmpty(scope, `maintenance window ${id}.scopes[]`);
    if (new Set(input.scopes).size !== input.scopes.length) {
      throw new RangeError(`maintenance window ${id}: scopes must not repeat`);
    }
    scopes = [...input.scopes];
  }
  const window: MaintenanceWindow = {
    id,
    startsAt: input.startsAt,
    endsAt: input.endsAt,
    createdBy,
    reason,
    ...(scopes === undefined ? {} : { scopes }),
  };
  const silences = (scopes ?? [undefined]).map((scope) =>
    createSilence({
      id: scope === undefined ? `${id}:all` : `${id}:${scope}`,
      matcher: scope === undefined ? { scopes: ["*"] } : { scopes: [scope] },
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      createdBy,
      reason,
      maintenanceWindowId: id,
    }),
  );
  return { window, silences };
}

export interface MaintenanceWindowSummary {
  windowId: string;
  startsAt: number;
  endsAt: number;
  /** Alert transitions observed inside `[startsAt, endsAt)`. */
  transitionsInWindow: number;
  firingTransitions: number;
  escalatedTransitions: number;
  resolvedTransitions: number;
  /** Scopes with at least one transition in the window, sorted. */
  scopesAffected: string[];
  /** Notifications this window's silences suppressed (from the plan). */
  silencedNotifications: number;
  /** Notifications still delivered inside the window (from the plan). */
  deliveredInWindow: number;
}

/**
 * Post-window summary: what happened while maintenance ran.
 * Counts are recomputed from the transitions and the planner's
 * suppressed/delivered lists handed in — the summary stores
 * nothing of its own, so it cannot disagree with the plan it
 * summarises. Structural parameter types keep this module free
 * of a dependency on the planner.
 */
export function summarizeMaintenanceWindow(
  window: MaintenanceWindow,
  transitions: readonly { scope: string; to: string; at: number }[],
  plan: {
    suppressed?: readonly { at: number; reason: string; maintenanceWindowId?: string }[];
    notifications?: readonly { at: number }[];
  } = {},
): MaintenanceWindowSummary {
  const inWindow = (at: number) => at >= window.startsAt && at < window.endsAt;
  const observed = transitions.filter((t) => inWindow(t.at));
  return {
    windowId: window.id,
    startsAt: window.startsAt,
    endsAt: window.endsAt,
    transitionsInWindow: observed.length,
    firingTransitions: observed.filter((t) => t.to === "firing").length,
    escalatedTransitions: observed.filter((t) => t.to === "escalated").length,
    resolvedTransitions: observed.filter((t) => t.to === "resolved").length,
    scopesAffected: [...new Set(observed.map((t) => t.scope))].sort(),
    silencedNotifications: (plan.suppressed ?? []).filter(
      (s) => s.reason === "silence" && s.maintenanceWindowId === window.id,
    ).length,
    deliveredInWindow: (plan.notifications ?? []).filter((n) => inWindow(n.at)).length,
  };
}
