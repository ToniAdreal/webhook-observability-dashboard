import { formatPercent, sparklinePoints, type TimeBucket } from "../lib/stats";

const WIDTH = 560;
const HEIGHT = 120;
const PADDING = 6;

function hourLabel(start: number): string {
  return new Date(start).toISOString().slice(11, 16);
}

/**
 * Success-rate sparkline over time buckets. Pure rendering of
 * `sparklinePoints`: the geometry (and its null-rate gap handling)
 * is unit-tested in the stats module, this component only draws.
 */
export function Sparkline({ buckets }: { buckets: TimeBucket[] }) {
  const points = sparklinePoints(buckets, WIDTH, HEIGHT, PADDING);
  const rated = buckets.filter((b) => b.successRate !== null);
  const worst = rated.reduce<TimeBucket | null>(
    (acc, b) => (acc === null || (b.successRate as number) < (acc.successRate as number) ? b : acc),
    null,
  );
  const label =
    worst === null
      ? "Success rate over time: no rated buckets"
      : `Success rate over time across ${rated.length} buckets; lowest ${formatPercent(worst.successRate)} at ${hourLabel(worst.start)} UTC`;
  return (
    <figure className="sparkline">
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={label}
        className="sparkline-svg"
        preserveAspectRatio="none"
      >
        <line x1={PADDING} y1={PADDING} x2={WIDTH - PADDING} y2={PADDING} className="sparkline-grid" />
        <line
          x1={PADDING}
          y1={HEIGHT - PADDING}
          x2={WIDTH - PADDING}
          y2={HEIGHT - PADDING}
          className="sparkline-grid"
        />
        {points.length > 1 && (
          <polyline
            points={points.map((p) => `${p.x},${p.y}`).join(" ")}
            className="sparkline-line"
            fill="none"
          />
        )}
        {points.map((p, i) => (
          <circle key={i} cx={p.x} cy={p.y} r={3} className="sparkline-dot" />
        ))}
      </svg>
      <figcaption className="sparkline-axis">
        {buckets.map((b) => (
          <span key={b.start} className="sparkline-tick">
            {hourLabel(b.start)}
            <small>{formatPercent(b.successRate)}</small>
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
