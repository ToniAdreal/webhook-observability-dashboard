/**
 * Alert fingerprint grouping and storm suppression.
 *
 * Cooldowns (`notifications.ts`) space repeat pages for one
 * scope, and silences (`silences.ts`) hold pages an operator
 * asked to hold. Neither answers the storm question: when the
 * same fault re-fires every evaluation cycle, how many pages
 * should a human get? This module's answer is one per incident.
 *
 * Every alert event is fingerprinted from its identity — alert
 * name, scope, and scope labels, normalised (name and label
 * keys trimmed and lower-cased, label values trimmed, pairs
 * sorted, volatile labels such as `instance`/`pod`/`request_id`
 * excluded) and hashed. Events sharing a fingerprint inside
 * the grouping window aggregate into one incident: the first
 * firing event notifies, every later firing/escalated event in
 * the window is suppressed and counted on the incident instead
 * of paging again. A different fingerprint is a different
 * fault and never aggregates.
 *
 * The window slides: it is measured from the incident's most
 * recent event, so a storm that keeps firing stays one
 * incident however long it runs, and only a quiet gap of at
 * least `groupWindowMs` ends it. A firing event after such a
 * gap starts a new incident (and pages again); the superseded
 * incident is marked `expired`. The boundary is exact: a gap
 * of precisely `groupWindowMs` is a new incident.
 *
 * Recovery is per incident, not per event: the first resolved
 * event matching an active incident notifies once (carrying
 * the suppressed count, so the recovery message can say how
 * many repeats were folded in) and closes it. Duplicate
 * resolved events, and resolved events with no active
 * incident, never notify. A resolved event closes its
 * incident even after the grouping window has elapsed — the
 * window governs firing aggregation, not whether recovery
 * news is owed for a page already sent.
 *
 * Everything is pure and in-memory: callers thread the returned
 * state from batch to batch, exactly like the notification
 * planner. There is no persistence and no on-call system
 * integration; see the README honest boundaries.
 */

import { DEFAULT_ALERT_NAME } from "./silences";

export type AlertEventKind = "firing" | "escalated" | "resolved";

export interface AlertEvent {
  /** Alert scope: "global" or an endpoint URL. */
  scope: string;
  kind: AlertEventKind;
  /** Event instant, ms since epoch. Batches must be chronological. */
  at: number;
  /** Alert name. Default "slo-burn-rate". */
  alertName?: string;
  /** Scope labels (e.g. { team: "payments", endpoint: "billing" }). */
  labels?: Readonly<Record<string, string>>;
}

export interface GroupingOptions {
  /**
   * Quiet gap that ends an incident, in ms. A same-fingerprint
   * firing event joins the active incident while the gap since
   * its last event is strictly below this; at or above it, a
   * new incident starts. Default 15 minutes.
   */
  groupWindowMs?: number;
  /**
   * Label keys excluded from the fingerprint because they
   * identify an occurrence, not the fault. Matched after
   * key normalisation. Default: instance, pod, request_id.
   */
  ignoreLabels?: readonly string[];
}

export const DEFAULT_GROUP_WINDOW_MS = 15 * 60_000;
export const DEFAULT_IGNORE_LABELS: readonly string[] = ["instance", "pod", "request_id"];

const KINDS: readonly AlertEventKind[] = ["firing", "escalated", "resolved"];

function normaliseName(value: string | undefined, field: string): string {
  const name = (value ?? DEFAULT_ALERT_NAME).trim().toLowerCase();
  if (name.length === 0) {
    throw new RangeError(`grouping: ${field} must be a non-empty string`);
  }
  return name;
}

function normaliseScope(scope: string): string {
  if (typeof scope !== "string" || scope.trim().length === 0) {
    throw new RangeError("grouping: scope must be a non-empty string");
  }
  return scope.trim();
}

/**
 * Normalised scope labels: keys trimmed and lower-cased, values
 * trimmed, volatile keys dropped, empty values dropped. Two
 * source keys normalising to the same key with different
 * values are ambiguous identity and are rejected rather than
 * silently merged.
 */
export function normaliseLabels(
  labels: Readonly<Record<string, string>> | undefined,
  ignoreLabels: readonly string[] = DEFAULT_IGNORE_LABELS,
): Record<string, string> {
  const ignored = new Set(ignoreLabels.map((key) => key.trim().toLowerCase()));
  const normalised: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(labels ?? {})) {
    if (typeof rawValue !== "string") {
      throw new RangeError(`grouping: labels.${rawKey} must be a string`);
    }
    const key = rawKey.trim().toLowerCase();
    const value = rawValue.trim();
    if (key.length === 0) {
      throw new RangeError("grouping: label keys must be non-empty");
    }
    if (ignored.has(key) || value.length === 0) continue;
    if (normalised[key] !== undefined && normalised[key] !== value) {
      throw new RangeError(
        `grouping: labels normalise to conflicting values for key ${key}`,
      );
    }
    normalised[key] = value;
  }
  return normalised;
}

/**
 * The canonical identity string behind a fingerprint: alert
 * name, scope, and sorted normalised label pairs. Exported so
 * grouping decisions can be audited without reversing a hash.
 */
export function canonicalAlertKey(
  event: Pick<AlertEvent, "scope" | "alertName" | "labels">,
  options: Pick<GroupingOptions, "ignoreLabels"> = {},
): string {
  const labels = normaliseLabels(event.labels, options.ignoreLabels);
  const pairs = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([
    normaliseName(event.alertName, "alertName"),
    normaliseScope(event.scope),
    pairs,
  ]);
}

/** FNV-1a 64-bit over the canonical key, as 16 hex chars. */
export function fingerprintAlert(
  event: Pick<AlertEvent, "scope" | "alertName" | "labels">,
  options: Pick<GroupingOptions, "ignoreLabels"> = {},
): string {
  const key = canonicalAlertKey(event, options);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < key.length; i++) {
    hash ^= BigInt(key.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

export type IncidentStatus = "active" | "resolved" | "expired";

export interface AlertIncident {
  /** Deterministic id: `${fingerprint}:${firstSeenAt}`. */
  id: string;
  fingerprint: string;
  alertName: string;
  scope: string;
  /** Normalised scope labels (volatile labels excluded). */
  labels: Record<string, string>;
  status: IncidentStatus;
  firstSeenAt: number;
  lastSeenAt: number;
  /** All events folded into this incident, resolved included. */
  eventCount: number;
  /** Firing/escalated events suppressed instead of paging. */
  suppressedCount: number;
  /** Escalated events seen, delivered or suppressed. */
  escalatedCount: number;
  /** Notifications sent for this incident (first firing + recovery). */
  notificationCount: number;
  resolvedAt?: number;
}

/** Grouping state threaded from batch to batch by the caller. */
export interface GroupingState {
  /** Every incident ever opened, in creation order. */
  incidents: AlertIncident[];
}

export interface IncidentNotification {
  incidentId: string;
  fingerprint: string;
  scope: string;
  kind: "firing" | "resolved";
  at: number;
  /** Repeats folded into the incident up to this notification. */
  suppressedCount: number;
}

export interface SuppressedAlertEvent {
  incidentId: string | null;
  fingerprint: string;
  scope: string;
  kind: AlertEventKind;
  at: number;
  reason: "storm" | "duplicate-resolved" | "orphan-resolved";
  /** Incident suppressed count after this event (storm only). */
  suppressedCount?: number;
}

export interface GroupingResult {
  notifications: IncidentNotification[];
  suppressed: SuppressedAlertEvent[];
  /** State to pass to the next batch. The input state is not mutated. */
  state: GroupingState;
  /** Counts for this batch only. */
  counts: { delivered: number; suppressed: number; incidentsOpened: number };
}

function cloneState(state: GroupingState): GroupingState {
  if (state === null || typeof state !== "object" || !Array.isArray(state.incidents)) {
    throw new RangeError("groupAlerts: prior state must hold an incidents array");
  }
  return {
    incidents: state.incidents.map((incident) => ({
      ...incident,
      labels: { ...incident.labels },
    })),
  };
}

function validateEvent(event: AlertEvent, index: number): void {
  normaliseScope(event.scope);
  normaliseName(event.alertName, `events[${index}].alertName`);
  if (!KINDS.includes(event.kind)) {
    throw new RangeError(`groupAlerts: events[${index}].kind is not a known kind: ${event.kind}`);
  }
  if (!Number.isFinite(event.at)) {
    throw new RangeError(`groupAlerts: events[${index}].at must be finite, got ${event.at}`);
  }
}

/**
 * Fold one chronological batch of alert events into incidents.
 * Pure: prior state is cloned, never mutated.
 */
export function groupAlerts(
  events: readonly AlertEvent[],
  priorState: GroupingState = { incidents: [] },
  options: GroupingOptions = {},
): GroupingResult {
  const groupWindowMs = options.groupWindowMs ?? DEFAULT_GROUP_WINDOW_MS;
  if (!Number.isFinite(groupWindowMs) || groupWindowMs <= 0) {
    throw new RangeError(
      `groupAlerts: groupWindowMs must be a positive finite number, got ${groupWindowMs}`,
    );
  }
  const state = cloneState(priorState);
  const notifications: IncidentNotification[] = [];
  const suppressed: SuppressedAlertEvent[] = [];
  let incidentsOpened = 0;

  const activeByFingerprint = (fingerprint: string) =>
    state.incidents.find(
      (incident) => incident.fingerprint === fingerprint && incident.status === "active",
    );

  let previousAt = -Infinity;
  events.forEach((event, index) => {
    validateEvent(event, index);
    if (event.at < previousAt) {
      throw new RangeError(
        `groupAlerts: events must be chronological (events[${index}].at ${event.at} < ${previousAt})`,
      );
    }
    previousAt = event.at;

    const scope = normaliseScope(event.scope);
    const alertName = normaliseName(event.alertName, "alertName");
    const labels = normaliseLabels(event.labels, options.ignoreLabels);
    const fingerprint = fingerprintAlert(event, options);
    const active = activeByFingerprint(fingerprint);

    if (event.kind === "resolved") {
      if (active === undefined) {
        const closed = [...state.incidents]
          .reverse()
          .find((incident) => incident.fingerprint === fingerprint);
        suppressed.push({
          incidentId: closed?.id ?? null,
          fingerprint,
          scope,
          kind: event.kind,
          at: event.at,
          reason: closed === undefined ? "orphan-resolved" : "duplicate-resolved",
        });
        return;
      }
      active.status = "resolved";
      active.resolvedAt = event.at;
      active.lastSeenAt = event.at;
      active.eventCount++;
      active.notificationCount++;
      notifications.push({
        incidentId: active.id,
        fingerprint,
        scope,
        kind: "resolved",
        at: event.at,
        suppressedCount: active.suppressedCount,
      });
      return;
    }

    // Firing / escalated. Join the active incident while the
    // quiet gap since its last event is inside the window;
    // the window slides with every folded event.
    if (active !== undefined && event.at - active.lastSeenAt < groupWindowMs) {
      active.lastSeenAt = event.at;
      active.eventCount++;
      active.suppressedCount++;
      if (event.kind === "escalated") active.escalatedCount++;
      suppressed.push({
        incidentId: active.id,
        fingerprint,
        scope,
        kind: event.kind,
        at: event.at,
        reason: "storm",
        suppressedCount: active.suppressedCount,
      });
      return;
    }

    if (active !== undefined) {
      // Quiet gap reached the window: the old incident ends
      // without a recovery event and this firing is a new one.
      active.status = "expired";
    }
    const incident: AlertIncident = {
      id: `${fingerprint}:${event.at}`,
      fingerprint,
      alertName,
      scope,
      labels,
      status: "active",
      firstSeenAt: event.at,
      lastSeenAt: event.at,
      eventCount: 1,
      suppressedCount: 0,
      escalatedCount: event.kind === "escalated" ? 1 : 0,
      notificationCount: 1,
    };
    state.incidents.push(incident);
    incidentsOpened++;
    notifications.push({
      incidentId: incident.id,
      fingerprint,
      scope,
      kind: "firing",
      at: event.at,
      suppressedCount: 0,
    });
  });

  return {
    notifications,
    suppressed,
    state,
    counts: {
      delivered: notifications.length,
      suppressed: suppressed.length,
      incidentsOpened,
    },
  };
}

export interface IncidentView extends AlertIncident {
  /** Status at the view instant; active incidents past the window read expired. */
  viewStatus: IncidentStatus;
}

/**
 * Incident view at `now`: active groups first (most suppressed
 * first, so the loudest storm leads), then resolved, then
 * expired. An active incident whose quiet gap has reached the
 * grouping window reads as `expired` in the view even before a
 * later event supersedes it in state; the state itself is not
 * mutated.
 */
export function listIncidents(
  state: GroupingState,
  now: number,
  options: GroupingOptions = {},
): IncidentView[] {
  const groupWindowMs = options.groupWindowMs ?? DEFAULT_GROUP_WINDOW_MS;
  if (!Number.isFinite(now)) {
    throw new RangeError(`listIncidents: now must be finite, got ${now}`);
  }
  if (!Number.isFinite(groupWindowMs) || groupWindowMs <= 0) {
    throw new RangeError(
      `listIncidents: groupWindowMs must be a positive finite number, got ${groupWindowMs}`,
    );
  }
  const rank: Record<IncidentStatus, number> = { active: 0, resolved: 1, expired: 2 };
  return state.incidents
    .map((incident) => ({
      ...incident,
      labels: { ...incident.labels },
      viewStatus:
        incident.status === "active" && now - incident.lastSeenAt >= groupWindowMs
          ? ("expired" as const)
          : incident.status,
    }))
    .sort(
      (a, b) =>
        rank[a.viewStatus] - rank[b.viewStatus] ||
        b.suppressedCount - a.suppressedCount ||
        a.firstSeenAt - b.firstSeenAt,
    );
}
