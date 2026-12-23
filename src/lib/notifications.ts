/**
 * Alert notification dispatch: the last mile between the SLO
 * burn-rate engine (`alerts.ts`) and a human.
 *
 * The planner is a pure function. It takes alert lifecycle
 * transitions (plus the notification state left by earlier
 * batches) and decides which notifications to deliver and which
 * to suppress, building a Slack-shaped payload for each delivery.
 * Delivery itself goes through an injected sink: the browser demo
 * uses an in-memory outbox, a real deployment would POST the
 * payload to a Slack webhook (or adapt it to email/PagerDuty).
 * Nothing in this module performs network I/O.
 *
 * Trigger rules, mirroring incident-response practice:
 *
 * - Entering `firing` notifies. Repeated firing evaluations are
 *   reminders, not new pages: they re-notify only once the
 *   cooldown since the last firing notification has elapsed, and
 *   are suppressed (and counted) inside it.
 * - `escalated` notifies immediately and is never blocked by the
 *   firing cooldown — an escalation that waits out a reminder
 *   cooldown is not an escalation. Repeated escalations carry
 *   their own cooldown so escalation spam is still bounded.
 * - `resolved` notifies once, when a firing/escalated alert
 *   recovers, and closes the episode: the firing/escalated
 *   cooldown clocks reset, so a genuinely new episode after
 *   recovery pages immediately instead of being mistaken for a
 *   repeat of the old one.
 * - `ok` and `insufficient-data` never notify. Sparse data held a
 *   firing alert in the lifecycle reducer; it must not page, and
 *   it must not announce a recovery it cannot evidence.
 *
 * Silences (`silences.ts`) layer on top: an active silence whose
 * matcher covers the notification suppresses it with reason
 * `silence` — distinguishable from `cooldown` in every count —
 * without touching the cooldown clocks, so delivery resumes the
 * instant the silence expires. Alert state itself is never
 * silenced: evaluation and the lifecycle reducer run exactly as
 * they would without a silence, and a silenced `resolved` still
 * closes the episode (its clocks reset) even when the recovery
 * notification itself is suppressed.
 */

import {
  formatBurnRate,
  type AlertLifecycle,
  type AlertLifecycleState,
  type ScopeAlert,
} from "./alerts";
import {
  matchingSilences,
  validateSilences,
  type AlertSilence,
} from "./silences";

export type AlertNotificationKind = "firing" | "escalated" | "resolved";

/** Lifecycle states plus `escalated`, which callers may layer on top. */
export type AlertTransitionState = AlertLifecycleState | "escalated";

const TRANSITION_STATES: readonly AlertTransitionState[] = [
  "ok",
  "firing",
  "resolved",
  "insufficient-data",
  "escalated",
];

export interface AlertTransition {
  /** Alert scope: "global" or an endpoint URL. Must match `evidence.scope`. */
  scope: string;
  /** State before this evaluation; null when never evaluated before. */
  from: AlertTransitionState | null;
  to: AlertTransitionState;
  /** Transition instant, ms since epoch. Batches must be chronological. */
  at: number;
  evidence: ScopeAlert;
  /** Alert name for silence matching. Default "slo-burn-rate". */
  alertName?: string;
  /** Labels for silence matching (e.g. { team: "payments" }). */
  labels?: Readonly<Record<string, string>>;
}

/** Adapt a lifecycle reducer result into a planner transition. */
export function transitionFromLifecycle(
  lifecycle: AlertLifecycle,
  at: number,
  identity: { alertName?: string; labels?: Readonly<Record<string, string>> } = {},
): AlertTransition {
  return {
    scope: lifecycle.evidence.scope,
    from: lifecycle.previous,
    to: lifecycle.state,
    at,
    evidence: lifecycle.evidence,
    ...(identity.alertName === undefined ? {} : { alertName: identity.alertName }),
    ...(identity.labels === undefined ? {} : { labels: identity.labels }),
  };
}

export interface AlertNotificationState {
  /** Last delivered notification instant per kind, ms since epoch. */
  lastNotifiedAt: Partial<Record<AlertNotificationKind, number>>;
  /** Cumulative delivered notifications for this scope. */
  delivered: number;
  /** Cumulative suppressed notifications (cooldown + silence). */
  suppressed: number;
  /** Cumulative silence-suppressed notifications for this scope. */
  silenced: number;
}

/** Per-scope planner state, threaded from batch to batch by the caller. */
export type NotificationState = Record<string, AlertNotificationState>;

export interface SlackPayload {
  text: string;
  blocks: Array<Record<string, unknown>>;
}

export interface AlertNotification {
  /** Deterministic id: `${scope}:${kind}:${at}`. */
  id: string;
  scope: string;
  kind: AlertNotificationKind;
  at: number;
  from: AlertTransitionState | null;
  to: AlertTransitionState;
  evidence: ScopeAlert;
  payload: SlackPayload;
}

export interface SuppressedNotification {
  scope: string;
  kind: AlertNotificationKind;
  at: number;
  /** Why delivery was suppressed: reminder cooldown, or an active silence. */
  reason: "cooldown" | "silence";
  /** Cooldown only: when the blocking notification was delivered. */
  lastNotifiedAt?: number;
  /** Silence only: the first matching silence that suppressed this. */
  silenceId?: string;
  /** Silence only: when that silence expires and delivery resumes. */
  silenceEndsAt?: number;
  /** Silence only: maintenance window the silence came from, if any. */
  maintenanceWindowId?: string;
  /** Ms until a repeat of this kind would be delivered. */
  retryAfterMs: number;
}

export interface NotificationPlan {
  notifications: AlertNotification[];
  suppressed: SuppressedNotification[];
  /** State to pass to the next batch. The input state is not mutated. */
  state: NotificationState;
  /** Counts for this batch only; cumulative counts live in `state`. */
  counts: { delivered: number; suppressed: number; silenced: number };
}

export interface NotificationOptions {
  /**
   * Minimum gap between repeat notifications of the same kind for
   * the same scope. Default 30 minutes. `0` disables suppression.
   * Escalations ignore the firing cooldown (see module header).
   */
  cooldownMs?: number;
  /**
   * Dashboard link embedded in payloads. Default is a placeholder
   * on the reserved `.example` TLD — set this to the real panel
   * URL before wiring a real sink.
   */
  dashboardUrl?: string;
  /**
   * Active silences / maintenance-window silences to honour.
   * A notification matched by an active silence is suppressed
   * with reason `silence` and counted separately; the cooldown
   * clocks are not touched, so the first evaluation at or after
   * expiry delivers. See `silences.ts`.
   */
  silences?: readonly AlertSilence[];
  /**
   * Whether silences also suppress `resolved` notifications.
   * Default true (a maintenance window stays quiet end to
   * end). Set false when recovery news should always deliver,
   * even mid-window. Either way a silenced resolved still
   * closes the episode and resets the cooldown clocks.
   */
  silenceResolved?: boolean;
}

export const DEFAULT_COOLDOWN_MS = 30 * 60_000;
export const DEFAULT_DASHBOARD_URL = "https://hookscope.example/dashboard";

const KIND_LABEL: Record<AlertNotificationKind, string> = {
  firing: "FIRING",
  escalated: "ESCALATED",
  resolved: "RESOLVED",
};

function scopeName(scope: string): string {
  return scope === "global" ? "All endpoints" : scope;
}

function resolveDashboardUrl(url: string | undefined): string {
  const value = url ?? DEFAULT_DASHBOARD_URL;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new RangeError(`planNotifications: dashboardUrl must be a valid URL, got ${value}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RangeError(
      `planNotifications: dashboardUrl must use http(s), got ${parsed.protocol}`,
    );
  }
  return value;
}

/**
 * Slack-shaped payload for one notification: a plain-text fallback
 * line plus Block Kit blocks carrying the scope, both windows'
 * burn-rate evidence, the engine's reason line, and the dashboard
 * link. Deterministic for a given transition — golden-tested.
 */
export function buildSlackPayload(
  notification: Pick<AlertNotification, "scope" | "kind" | "at" | "evidence">,
  dashboardUrl?: string,
): SlackPayload {
  const url = resolveDashboardUrl(dashboardUrl);
  const { scope, kind, at, evidence } = notification;
  const label = KIND_LABEL[kind];
  const { short, long } = evidence;
  const burnLine =
    `${short.label} ${formatBurnRate(short.burnRate)} ` +
    `(${short.failed}/${short.total} failed) · ` +
    `${long.label} ${formatBurnRate(long.burnRate)} ` +
    `(${long.failed}/${long.total} failed)`;
  const text = `[${label}] ${scopeName(scope)} — burn rate ${burnLine}`;
  return {
    text,
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: `[${label}] ${scopeName(scope)}` },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Scope:*\n${scope}` },
          { type: "mrkdwn", text: `*Burn rate:*\n${burnLine}` },
          { type: "mrkdwn", text: `*Reason:*\n${evidence.reason}` },
        ],
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `<${url}|Open dashboard> · ${new Date(at).toISOString()}`,
          },
        ],
      },
    ],
  };
}

function cloneState(state: NotificationState): NotificationState {
  const copy: NotificationState = {};
  for (const [scope, entry] of Object.entries(state)) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      !Number.isInteger(entry.delivered) ||
      entry.delivered < 0 ||
      !Number.isInteger(entry.suppressed) ||
      entry.suppressed < 0 ||
      (entry.silenced !== undefined &&
        (!Number.isInteger(entry.silenced) || entry.silenced < 0)) ||
      entry.lastNotifiedAt === null ||
      typeof entry.lastNotifiedAt !== "object"
    ) {
      throw new RangeError(`planNotifications: malformed prior state for scope ${scope}`);
    }
    for (const [kind, at] of Object.entries(entry.lastNotifiedAt)) {
      if (at !== undefined && !Number.isFinite(at)) {
        throw new RangeError(
          `planNotifications: malformed lastNotifiedAt.${kind} for scope ${scope}`,
        );
      }
    }
    copy[scope] = {
      lastNotifiedAt: { ...entry.lastNotifiedAt },
      delivered: entry.delivered,
      suppressed: entry.suppressed,
      // Prior state written before silences existed has no
      // silenced counter; it reads as zero, not as malformed.
      silenced: entry.silenced ?? 0,
    };
  }
  return copy;
}

function validateTransition(t: AlertTransition, index: number): void {
  if (typeof t.scope !== "string" || t.scope.length === 0) {
    throw new RangeError(`planNotifications: transitions[${index}].scope must be a non-empty string`);
  }
  if (!Number.isFinite(t.at)) {
    throw new RangeError(`planNotifications: transitions[${index}].at must be finite, got ${t.at}`);
  }
  if (t.from !== null && !TRANSITION_STATES.includes(t.from)) {
    throw new RangeError(`planNotifications: transitions[${index}].from is not a known state: ${t.from}`);
  }
  if (!TRANSITION_STATES.includes(t.to)) {
    throw new RangeError(`planNotifications: transitions[${index}].to is not a known state: ${t.to}`);
  }
  if (t.alertName !== undefined && (typeof t.alertName !== "string" || t.alertName.length === 0)) {
    throw new RangeError(`planNotifications: transitions[${index}].alertName must be a non-empty string`);
  }
  if (t.labels !== undefined) {
    if (t.labels === null || typeof t.labels !== "object" || Array.isArray(t.labels)) {
      throw new RangeError(`planNotifications: transitions[${index}].labels must be an object`);
    }
    for (const [key, value] of Object.entries(t.labels)) {
      if (typeof value !== "string") {
        throw new RangeError(`planNotifications: transitions[${index}].labels.${key} must be a string`);
      }
    }
  }
  if (t.evidence === null || typeof t.evidence !== "object" || t.evidence.scope !== t.scope) {
    throw new RangeError(
      `planNotifications: transitions[${index}].evidence.scope must match scope ${t.scope}`,
    );
  }
}

/**
 * Decide deliveries for one chronological batch of transitions.
 * Pure: the input state is cloned, never mutated, and the returned
 * state is what the caller threads into the next batch.
 */
export function planNotifications(
  transitions: readonly AlertTransition[],
  priorState: NotificationState = {},
  options: NotificationOptions = {},
): NotificationPlan {
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  if (!Number.isFinite(cooldownMs) || cooldownMs < 0) {
    throw new RangeError(
      `planNotifications: cooldownMs must be a non-negative finite number, got ${cooldownMs}`,
    );
  }
  const dashboardUrl = resolveDashboardUrl(options.dashboardUrl);
  const silences = validateSilences(options.silences ?? []);
  const silenceResolved = options.silenceResolved ?? true;
  const state = cloneState(priorState);
  const notifications: AlertNotification[] = [];
  const suppressed: SuppressedNotification[] = [];

  let previousAt = -Infinity;
  transitions.forEach((t, index) => {
    validateTransition(t, index);
    if (t.at < previousAt) {
      throw new RangeError(
        `planNotifications: transitions must be chronological (transitions[${index}].at ${t.at} < ${previousAt})`,
      );
    }
    previousAt = t.at;

    // Which notification kind, if any, this transition asks for.
    let kind: AlertNotificationKind | null = null;
    if (t.to === "firing" || t.to === "escalated") {
      kind = t.to;
    } else if (t.to === "resolved" && (t.from === "firing" || t.from === "escalated")) {
      kind = "resolved";
    }
    if (kind === null) return;

    const entry = (state[t.scope] ??= {
      lastNotifiedAt: {},
      delivered: 0,
      suppressed: 0,
      silenced: 0,
    });

    // Silence gate, before cooldown: operator intent outranks
    // reminder spacing, and the reason must say so. A silenced
    // notification never sets a cooldown clock, so the first
    // evaluation at expiry (exactly endsAt counts as expired)
    // delivers instead of waiting out a phantom cooldown.
    if (kind !== "resolved" || silenceResolved) {
      const [silence] = matchingSilences(silences, {
        scope: t.scope,
        kind,
        at: t.at,
        alertName: t.alertName,
        labels: t.labels,
      });
      if (silence !== undefined) {
        entry.suppressed++;
        entry.silenced++;
        suppressed.push({
          scope: t.scope,
          kind,
          at: t.at,
          reason: "silence",
          silenceId: silence.id,
          silenceEndsAt: silence.endsAt,
          ...(silence.maintenanceWindowId === undefined
            ? {}
            : { maintenanceWindowId: silence.maintenanceWindowId }),
          retryAfterMs: silence.endsAt - t.at,
        });
        if (kind === "resolved") {
          // The episode still closes: state advances under a
          // silence, only the notification is held.
          delete entry.lastNotifiedAt.firing;
          delete entry.lastNotifiedAt.escalated;
        }
        return;
      }
    }

    // Cooldown gate. Resolved always delivers (recovery news is
    // never stale); firing/escalated check only their own kind's
    // clock, so an escalation is never blocked by a firing page.
    if (kind !== "resolved") {
      const last = entry.lastNotifiedAt[kind];
      if (last !== undefined && t.at - last < cooldownMs) {
        entry.suppressed++;
        suppressed.push({
          scope: t.scope,
          kind,
          at: t.at,
          reason: "cooldown",
          lastNotifiedAt: last,
          retryAfterMs: last + cooldownMs - t.at,
        });
        return;
      }
    }

    const notification: AlertNotification = {
      id: `${t.scope}:${kind}:${t.at}`,
      scope: t.scope,
      kind,
      at: t.at,
      from: t.from,
      to: t.to,
      evidence: t.evidence,
      payload: buildSlackPayload({ scope: t.scope, kind, at: t.at, evidence: t.evidence }, dashboardUrl),
    };
    notifications.push(notification);
    entry.delivered++;
    entry.lastNotifiedAt[kind] = t.at;
    if (kind === "resolved") {
      // Episode closed: the next firing is a new episode, not a
      // repeat, and must page without waiting out the old cooldown.
      delete entry.lastNotifiedAt.firing;
      delete entry.lastNotifiedAt.escalated;
    }
  });

  return {
    notifications,
    suppressed,
    state,
    counts: {
      delivered: notifications.length,
      suppressed: suppressed.length,
      silenced: suppressed.filter((entry) => entry.reason === "silence").length,
    },
  };
}

/**
 * Delivery seam. A real sink POSTs `notification.payload` to a
 * Slack incoming webhook (or adapts it to another channel); the
 * demo uses {@link MemoryNotificationOutbox}. Sinks may be sync
 * or async — {@link dispatchNotifications} awaits each in order.
 */
export interface NotificationSink {
  deliver(notification: AlertNotification): void | Promise<void>;
}

/** In-memory sink for the browser demo and tests. No network I/O. */
export class MemoryNotificationOutbox implements NotificationSink {
  #items: AlertNotification[] = [];

  deliver(notification: AlertNotification): void {
    this.#items.push(notification);
  }

  /** Delivered notifications in delivery order (defensive copy). */
  get notifications(): AlertNotification[] {
    return [...this.#items];
  }

  get size(): number {
    return this.#items.length;
  }
}

/**
 * Deliver a plan's notifications through a sink, sequentially and
 * in plan order. A sink error propagates immediately: notifications
 * already delivered stay delivered, later ones are not attempted —
 * the caller decides whether to retry the remainder. Suppressed
 * notifications are never handed to the sink.
 */
export async function dispatchNotifications(
  plan: NotificationPlan,
  sink: NotificationSink,
): Promise<{ delivered: number }> {
  if (sink === null || typeof sink !== "object" || typeof sink.deliver !== "function") {
    throw new TypeError("dispatchNotifications: sink must implement deliver(notification)");
  }
  let delivered = 0;
  for (const notification of plan.notifications) {
    await sink.deliver(notification);
    delivered++;
  }
  return { delivered };
}
