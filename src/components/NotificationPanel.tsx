import type { AlertNotification, NotificationPlan } from "../lib/notifications";

const KIND_BADGE: Record<AlertNotification["kind"], string> = {
  firing: "badge badge-failing",
  escalated: "badge badge-failing",
  resolved: "badge badge-healthy",
};

/**
 * Alert notification outbox panel. Rendering only: the planner in
 * `src/lib/notifications.ts` decided what was delivered vs
 * suppressed by cooldown, and the demo sink is an in-memory
 * outbox — no real Slack/email delivery happens in the browser.
 */
export function NotificationPanel({
  plan,
  delivered,
  cooldownMs,
}: {
  plan: NotificationPlan;
  delivered: readonly AlertNotification[];
  cooldownMs: number;
}) {
  return (
    <section className="panel" aria-labelledby="notifications-heading">
      <h2 id="notifications-heading">Alert notifications</h2>
      <p className="alert-meta">
        {delivered.length} delivered to the in-memory outbox ·{" "}
        {plan.counts.suppressed - plan.counts.silenced} suppressed by the{" "}
        {Math.round(cooldownMs / 60_000)}m cooldown · {plan.counts.silenced} silenced ·
        Slack-shaped payloads, no real delivery in this demo
      </p>
      {delivered.length === 0 ? (
        <p className="alert-reason">
          No alert transition asked for a notification in this snapshot.
        </p>
      ) : (
        <ul className="notification-list" aria-label="Delivered alert notifications">
          {delivered.map((n) => (
            <li key={n.id} data-kind={n.kind} data-scope={n.scope}>
              <span className={KIND_BADGE[n.kind]}>{n.kind}</span>
              <span className="notification-text">{n.payload.text}</span>
              <span className="notification-time">
                {new Date(n.at).toISOString().slice(11, 16)} UTC
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
