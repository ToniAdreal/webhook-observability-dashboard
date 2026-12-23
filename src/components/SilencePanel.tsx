import {
  isExpiringSoon,
  silenceStatus,
  type AlertSilence,
} from "../lib/silences";

/** Active silences ending within this horizon render as expiring soon. */
export const EXPIRING_SOON_MS = 30 * 60_000;

type Bucket = "active" | "expiring-soon" | "scheduled" | "expired";

const BUCKET_LABEL: Record<Bucket, string> = {
  active: "Active",
  "expiring-soon": "Expiring soon",
  scheduled: "Scheduled",
  expired: "Expired",
};

const BUCKET_BADGE: Record<Bucket, string> = {
  active: "badge badge-degraded",
  "expiring-soon": "badge badge-failing",
  scheduled: "badge badge-unknown",
  expired: "badge badge-healthy",
};

function bucketOf(silence: AlertSilence, now: number): Bucket {
  const status = silenceStatus(silence, now);
  if (status === "active" && isExpiringSoon(silence, now, EXPIRING_SOON_MS)) {
    return "expiring-soon";
  }
  return status;
}

function matcherLabel(silence: AlertSilence): string {
  const { matcher } = silence;
  const parts: string[] = [];
  parts.push(
    matcher.scopes === undefined || matcher.scopes.includes("*")
      ? "all scopes"
      : matcher.scopes.join(", "),
  );
  if (matcher.alertNames !== undefined) parts.push(`alert ${matcher.alertNames.join(", ")}`);
  if (matcher.kinds !== undefined) parts.push(matcher.kinds.join("/"));
  if (matcher.labels !== undefined) {
    parts.push(
      Object.entries(matcher.labels)
        .map(([key, value]) => `${key}=${value}`)
        .join(", "),
    );
  }
  return parts.join(" · ");
}

function timeLabel(at: number): string {
  return new Date(at).toISOString().slice(11, 16);
}

/**
 * Silence / maintenance-window panel. Rendering only: matching
 * and expiry live in `src/lib/silences.ts`, suppression in the
 * notification planner. Silences hold notifications, never
 * alert state — a silenced scope still shows its real verdict
 * in the SLO panel above.
 */
export function SilencePanel({
  silences,
  now,
  silencedCount,
}: {
  silences: readonly AlertSilence[];
  now: number;
  silencedCount: number;
}) {
  const buckets = silences.map((silence) => ({ silence, bucket: bucketOf(silence, now) }));
  const count = (bucket: Bucket) => buckets.filter((entry) => entry.bucket === bucket).length;
  return (
    <section className="panel" aria-labelledby="silences-heading">
      <h2 id="silences-heading">Alert silences &amp; maintenance windows</h2>
      <p className="alert-meta">
        {count("active")} active · {count("expiring-soon")} expiring soon · {count("scheduled")}{" "}
        scheduled · {count("expired")} expired · {silencedCount} notification
        {silencedCount === 1 ? "" : "s"} silenced in this snapshot · silences hold pages, never
        alert state
      </p>
      {silences.length === 0 ? (
        <p className="alert-reason">No silences declared. Every firing alert pages.</p>
      ) : (
        <ul className="silence-list" aria-label="Alert silences">
          {buckets.map(({ silence, bucket }) => (
            <li key={silence.id} data-silence={silence.id} data-status={bucket}>
              <span className={BUCKET_BADGE[bucket]}>{BUCKET_LABEL[bucket]}</span>
              <span className="silence-main">
                <span className="silence-scope">{matcherLabel(silence)}</span>
                <span className="silence-reason">
                  {silence.reason} — {silence.createdBy}
                  {silence.maintenanceWindowId === undefined
                    ? ""
                    : ` · maintenance window ${silence.maintenanceWindowId}`}
                </span>
              </span>
              <span className="silence-time">
                {timeLabel(silence.startsAt)}–{timeLabel(silence.endsAt)} UTC
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
