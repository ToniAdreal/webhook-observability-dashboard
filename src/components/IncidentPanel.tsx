import type { IncidentView } from "../lib/grouping";

const STATUS_LABEL = {
  active: "Active",
  resolved: "Resolved",
  expired: "Expired",
} as const;

const STATUS_BADGE = {
  active: "badge badge-failing",
  resolved: "badge badge-healthy",
  expired: "badge badge-unknown",
} as const;

function timeLabel(at: number): string {
  return new Date(at).toISOString().slice(11, 16);
}

/**
 * Incident grouping panel. Rendering only: fingerprinting,
 * storm suppression, and recovery-once live in
 * `src/lib/grouping.ts`. One row per incident — same-source
 * repeats show as a suppressed count on the group, not as
 * extra pages.
 */
export function IncidentPanel({
  incidents,
  groupWindowMs,
}: {
  incidents: readonly IncidentView[];
  groupWindowMs: number;
}) {
  const active = incidents.filter((incident) => incident.viewStatus === "active").length;
  const suppressed = incidents.reduce((sum, incident) => sum + incident.suppressedCount, 0);
  return (
    <section className="panel" aria-labelledby="incidents-heading">
      <h2 id="incidents-heading">Alert incidents (fingerprint grouping)</h2>
      <p className="alert-meta">
        {active} active incident{active === 1 ? "" : "s"} · {suppressed} repeat
        {suppressed === 1 ? "" : "s"} suppressed by storm grouping · {groupWindowMs / 60_000}m
        sliding window · same fingerprint pages once per incident
      </p>
      {incidents.length === 0 ? (
        <p className="alert-reason">No alert incidents in this snapshot.</p>
      ) : (
        <ul className="silence-list" aria-label="Alert incidents">
          {incidents.map((incident) => (
            <li key={incident.id} data-incident={incident.id} data-status={incident.viewStatus}>
              <span className={STATUS_BADGE[incident.viewStatus]}>
                {STATUS_LABEL[incident.viewStatus]}
              </span>
              <span className="silence-main">
                <span className="silence-scope">
                  {incident.scope === "global" ? "All endpoints" : incident.scope}
                </span>
                <span className="silence-reason">
                  {incident.alertName} · fingerprint {incident.fingerprint} ·{" "}
                  {incident.eventCount} event{incident.eventCount === 1 ? "" : "s"} ·{" "}
                  {incident.suppressedCount} suppressed · {incident.notificationCount}{" "}
                  notification{incident.notificationCount === 1 ? "" : "s"}
                </span>
              </span>
              <span className="silence-time">
                {timeLabel(incident.firstSeenAt)}–{timeLabel(incident.lastSeenAt)} UTC
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
