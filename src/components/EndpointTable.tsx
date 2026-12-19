import { formatPercent, type EndpointHealth } from "../lib/stats";

const HEALTH_LABEL: Record<EndpointHealth["health"], string> = {
  healthy: "Healthy",
  degraded: "Degraded",
  failing: "Failing",
  unknown: "Unknown",
};

/**
 * Per-endpoint health table, worst first. Health is carried by
 * text (the badge label) as well as color, and failing rows are
 * marked with a `data-health` attribute so tests and assistive
 * tooling do not depend on styling alone.
 */
export function EndpointTable({ rows }: { rows: EndpointHealth[] }) {
  return (
    <table className="endpoint-table">
      <caption>Endpoint health, worst first</caption>
      <thead>
        <tr>
          <th scope="col">Endpoint</th>
          <th scope="col">Health</th>
          <th scope="col">Success rate</th>
          <th scope="col">Attempts</th>
          <th scope="col">Retrying</th>
          <th scope="col">Dead-lettered</th>
          <th scope="col">Failures in a row</th>
          <th scope="col">Last status</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.endpoint} data-health={r.health} className={`row-${r.health}`}>
            <th scope="row" className="endpoint-cell">
              {r.endpoint}
            </th>
            <td>
              <span className={`badge badge-${r.health}`}>{HEALTH_LABEL[r.health]}</span>
            </td>
            <td>{formatPercent(r.successRate)}</td>
            <td>
              {r.succeeded}/{r.total}
            </td>
            <td>{r.pending}</td>
            <td>{r.deadLettered}</td>
            <td>{r.consecutiveFailures}</td>
            <td>{r.lastStatus ?? "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
