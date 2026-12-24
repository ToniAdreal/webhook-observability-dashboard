import { useMemo, useState } from "react";
import {
  bucketAttempts,
  crossCheckOutbox,
  endpointHealth,
  formatPercent,
  recentFailures,
  summarizeAttempts,
  type DeliveryStatsSnapshot,
} from "./lib/stats";
import { advanceAlertState, evaluateSloAlerts } from "./lib/alerts";
import {
  DEFAULT_COOLDOWN_MS,
  MemoryNotificationOutbox,
  planNotifications,
  transitionFromLifecycle,
} from "./lib/notifications";
import { createMaintenanceWindow, createSilence, type AlertSilence } from "./lib/silences";
import { DEFAULT_GROUP_WINDOW_MS, groupAlerts, listIncidents } from "./lib/grouping";
import { emptySnapshot, incidentSnapshot } from "./fixtures";
import { AlertPanel } from "./components/AlertPanel";
import { NotificationPanel } from "./components/NotificationPanel";
import { SilencePanel } from "./components/SilencePanel";
import { IncidentPanel } from "./components/IncidentPanel";
import { EndpointTable } from "./components/EndpointTable";
import { Sparkline } from "./components/Sparkline";

const BUCKET_MS = 3_600_000; // one-hour buckets

type Dataset = "incident" | "empty";

const DATASETS: Record<Dataset, { label: string; snapshot: DeliveryStatsSnapshot }> = {
  incident: { label: "Incident fixture", snapshot: incidentSnapshot },
  empty: { label: "Empty snapshot", snapshot: emptySnapshot },
};

/**
 * Demo silences around the fixture's 14:00 UTC evaluation: an
 * active billing maintenance silence (billing is
 * insufficient-data, so its verdict still shows — silences hold
 * pages, not state), an alerts silence expiring soon, an expired
 * orders silence, and tonight's all-scopes maintenance window.
 * None of them matches the global scope, so the global firing
 * page still delivers — scope matching, demonstrated live.
 */
function demoSilences(evaluatedAt: number): AlertSilence[] {
  const minute = 60_000;
  const tonight = createMaintenanceWindow({
    id: "maint-tonight",
    startsAt: evaluatedAt + 8 * 60 * minute,
    endsAt: evaluatedAt + 9 * 60 * minute,
    createdBy: "on-call",
    reason: "database upgrade",
  });
  return [
    createSilence({
      id: "billing-provider-maintenance",
      matcher: { scopes: ["https://hooks.acme.example/billing"] },
      startsAt: evaluatedAt - 60 * minute,
      endsAt: evaluatedAt + 60 * minute,
      createdBy: "on-call",
      reason: "billing provider maintenance",
    }),
    createSilence({
      id: "alerts-deploy-freeze",
      matcher: { scopes: ["https://hooks.acme.example/alerts"] },
      startsAt: evaluatedAt - 15 * minute,
      endsAt: evaluatedAt + 20 * minute,
      createdBy: "release-manager",
      reason: "deploy freeze",
    }),
    createSilence({
      id: "orders-morning-work",
      matcher: { scopes: ["https://hooks.acme.example/orders"] },
      startsAt: evaluatedAt - 6 * 60 * minute,
      endsAt: evaluatedAt - 5 * 60 * minute,
      createdBy: "on-call",
      reason: "orders endpoint certificate rotation",
    }),
    ...tonight.silences,
  ];
}

function timeLabel(at: number): string {
  return new Date(at).toISOString().slice(11, 16);
}

export default function App() {
  const [dataset, setDataset] = useState<Dataset>("incident");
  const snapshot = DATASETS[dataset].snapshot;

  const summary = useMemo(() => summarizeAttempts(snapshot.attempts), [snapshot]);
  const rows = useMemo(() => endpointHealth(snapshot), [snapshot]);
  const buckets = useMemo(() => bucketAttempts(snapshot.attempts, BUCKET_MS), [snapshot]);
  const failures = useMemo(() => recentFailures(snapshot.attempts, 5), [snapshot]);
  const crossCheck = useMemo(() => crossCheckOutbox(snapshot), [snapshot]);
  const alerts = useMemo(() => evaluateSloAlerts(snapshot), [snapshot]);
  // Notification demo: fold this snapshot's verdicts through the
  // lifecycle reducer, plan deliveries (cooldown-aware), and hand
  // them to the in-memory outbox sink. A real deployment would
  // thread planner state across snapshots and POST payloads to a
  // Slack webhook instead.
  const silences = useMemo(() => demoSilences(alerts.evaluatedAt), [alerts]);
  const notificationPlan = useMemo(() => {
    const transitions = [alerts.global, ...alerts.endpoints].map((alert) =>
      transitionFromLifecycle(advanceAlertState(null, alert), alerts.evaluatedAt),
    );
    return planNotifications(transitions, {}, { silences });
  }, [alerts, silences]);
  const outbox = useMemo(() => {
    const box = new MemoryNotificationOutbox();
    for (const n of notificationPlan.notifications) box.deliver(n);
    return box;
  }, [notificationPlan]);
  // Incident grouping demo: fold this snapshot's firing scopes
  // into fingerprint groups. A streaming caller would feed
  // every evaluation's events through groupAlerts and thread
  // the state, so same-source repeats suppress instead of
  // paging per event.
  const incidents = useMemo(() => {
    const events = [alerts.global, ...alerts.endpoints]
      .filter((alert) => alert.status === "firing")
      .map((alert) => ({
        scope: alert.scope,
        kind: "firing" as const,
        at: alerts.evaluatedAt,
      }));
    const grouped = groupAlerts(events);
    return listIncidents(grouped.state, alerts.evaluatedAt);
  }, [alerts]);
  const hasTraffic = summary.total > 0;

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <svg viewBox="0 0 32 32" className="brand-mark" aria-hidden="true">
            <path
              d="M4 20 L11 20 L14 10 L19 25 L22 20 L28 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <div>
            <h1>Hookscope</h1>
            <p className="tagline">Webhook delivery observability</p>
          </div>
        </div>
        <div className="dataset-switch" role="group" aria-label="Dataset">
          {(Object.keys(DATASETS) as Dataset[]).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={dataset === key}
              className={dataset === key ? "switch-active" : ""}
              onClick={() => setDataset(key)}
            >
              {DATASETS[key].label}
            </button>
          ))}
        </div>
      </header>

      <p className="snapshot-meta">
        Snapshot generated {snapshot.generatedAt} · retry budget {snapshot.maxAttempts} attempts per
        event pair · {summary.endpoints} endpoint{summary.endpoints === 1 ? "" : "s"} in window
      </p>

      <p className={crossCheck.matches ? "cross-check ok" : "cross-check warn"} role="status">
        {crossCheck.matches
          ? `Outbox snapshot cross-check: consistent (size ${snapshot.outbox.size} = retrying ${snapshot.outbox.pending} + dead-lettered ${snapshot.outbox.deadLettered})`
          : `Outbox snapshot cross-check: INCONSISTENT — ${crossCheck.mismatches.join("; ")}`}
      </p>

      {!hasTraffic ? (
        <section className="empty-state" aria-label="No delivery data">
          <h2>No delivery attempts in this snapshot</h2>
          <p>
            The attempt log is empty, so there is no success rate to report. An empty window is
            shown as “—”, never as 0%: no traffic and total failure are different operational
            facts.
          </p>
        </section>
      ) : (
        <>
          <section className="cards" aria-label="Delivery summary">
            <article className="card">
              <h2>Success rate</h2>
              <p className="card-value">{formatPercent(summary.successRate)}</p>
              <p className="card-note">
                {summary.succeeded} of {summary.total} attempts succeeded
              </p>
            </article>
            <article className="card">
              <h2>Attempts</h2>
              <p className="card-value">{summary.total}</p>
              <p className="card-note">
                {summary.failed} failed · window {timeLabel(summary.firstAt as number)}–
                {timeLabel(summary.lastAt as number)} UTC
              </p>
            </article>
            <article className="card">
              <h2>Retrying</h2>
              <p className="card-value">{snapshot.outbox.pending}</p>
              <p className="card-note">event pairs inside their retry budget</p>
            </article>
            <article className="card">
              <h2>Dead-lettered</h2>
              <p className="card-value">{snapshot.outbox.deadLettered}</p>
              <p className="card-note">event pairs that exhausted retries and need a human</p>
            </article>
          </section>

          <AlertPanel report={alerts} />

          <NotificationPanel
            plan={notificationPlan}
            delivered={outbox.notifications}
            cooldownMs={DEFAULT_COOLDOWN_MS}
          />

          <SilencePanel
            silences={silences}
            now={alerts.evaluatedAt}
            silencedCount={notificationPlan.counts.silenced}
          />

          <IncidentPanel incidents={incidents} groupWindowMs={DEFAULT_GROUP_WINDOW_MS} />

          <section className="panel" aria-labelledby="trend-heading">
            <h2 id="trend-heading">Success rate by hour (UTC)</h2>
            <Sparkline buckets={buckets} />
          </section>

          <section className="panel" aria-labelledby="endpoints-heading">
            <h2 id="endpoints-heading">Endpoint health</h2>
            <EndpointTable rows={rows} />
          </section>

          <section className="panel" aria-labelledby="failures-heading">
            <h2 id="failures-heading">Most recent failures</h2>
            {failures.length === 0 ? (
              <p>No failed attempts in this snapshot.</p>
            ) : (
              <ul className="failure-list" aria-label="Most recent failures">
                {failures.map((f) => (
                  <li key={`${f.endpoint}-${f.eventId}-${f.at}`}>
                    <span className="failure-time">{timeLabel(f.at)} UTC</span>
                    <span className="failure-endpoint">{f.endpoint}</span>
                    <span className="failure-event">{f.eventId}</span>
                    <span className="failure-status">{f.status !== undefined ? `HTTP ${f.status}` : "network error"}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      <footer className="app-footer">
        <p>
          Fixture-driven demo: the snapshot shape matches the outbox <code>stats()</code> surface of
          the sibling escrow / dataquest state machines. Point the loader at a real stats endpoint
          returning the same shape to watch live deliveries — see the README adaptation notes.
        </p>
      </footer>
    </div>
  );
}
