import { formatBurnRate, type ScopeAlert, type SloAlertReport } from "../lib/alerts";

const STATUS_LABEL: Record<ScopeAlert["status"], string> = {
  firing: "Firing",
  ok: "OK",
  "insufficient-data": "Insufficient data",
};

const STATUS_BADGE: Record<ScopeAlert["status"], string> = {
  firing: "badge badge-failing",
  ok: "badge badge-healthy",
  "insufficient-data": "badge badge-unknown",
};

function scopeName(scope: string): string {
  return scope === "global" ? "All endpoints" : scope;
}

function evidenceLine(alert: ScopeAlert): string {
  const { short, long } = alert;
  return (
    `${short.label} burn ${formatBurnRate(short.burnRate)} ` +
    `(${short.failed} failed / ${short.total} attempts) · ` +
    `${long.label} burn ${formatBurnRate(long.burnRate)} ` +
    `(${long.failed} failed / ${long.total} attempts)`
  );
}

/**
 * SLO burn-rate alert panel. Rendering only: every verdict, burn
 * rate, and reason line comes from the pure engine in
 * `src/lib/alerts.ts`. Firing scopes are highlighted; sparse
 * scopes say so instead of borrowing a verdict from thin data.
 */
export function AlertPanel({ report }: { report: SloAlertReport }) {
  const { config } = report;
  const rows = [report.global, ...report.endpoints];
  const evaluated = new Date(report.evaluatedAt).toISOString().slice(11, 16);
  return (
    <section className="panel" aria-labelledby="alerts-heading">
      <h2 id="alerts-heading">SLO burn-rate alerts</h2>
      <p className="alert-meta">
        SLO {(config.sloTarget * 100).toFixed(1)}% · pages only when both the{" "}
        {report.global.short.label} and {report.global.long.label} windows burn above{" "}
        {config.burnThreshold}× · evaluated {evaluated} UTC ·{" "}
        {report.firing.length === 0
          ? "no scope is firing"
          : `${report.firing.length} scope${report.firing.length === 1 ? "" : "s"} firing`}
      </p>
      <div className="alert-rows">
        {rows.map((alert) => (
          <article
            key={alert.scope}
            className={`alert-row alert-${alert.status}`}
            data-status={alert.status}
            data-scope={alert.scope}
          >
            <div className="alert-row-head">
              <span className="alert-scope">{scopeName(alert.scope)}</span>
              <span className={STATUS_BADGE[alert.status]}>{STATUS_LABEL[alert.status]}</span>
            </div>
            <p className="alert-evidence">{evidenceLine(alert)}</p>
            <p className="alert-reason">{alert.reason}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
