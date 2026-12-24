import { describe, expect, it } from "vitest";
import {
  canonicalAlertKey,
  fingerprintAlert,
  groupAlerts,
  listIncidents,
  type AlertEvent,
} from "./grouping";

const MIN = 60_000;
const T0 = Date.parse("2026-12-24T14:00:00Z");
const BILLING = "https://hooks.acme.example/billing";
const ORDERS = "https://hooks.acme.example/orders";

function firing(at: number, extra: Partial<AlertEvent> = {}): AlertEvent {
  return { scope: BILLING, kind: "firing", at, labels: { team: "payments" }, ...extra };
}

describe("alert fingerprint", () => {
  it("is stable across label order, key case, and whitespace", () => {
    const a = fingerprintAlert({
      scope: BILLING,
      alertName: "SLO-Burn-Rate",
      labels: { Team: " payments ", endpoint: "billing" },
    });
    const b = fingerprintAlert({
      scope: ` ${BILLING} `,
      labels: { endpoint: "billing", team: "payments" },
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it("ignores volatile occurrence labels by default", () => {
    const a = fingerprintAlert({ scope: BILLING, labels: { team: "payments", instance: "i-1" } });
    const b = fingerprintAlert({
      scope: BILLING,
      labels: { team: "payments", instance: "i-2", pod: "p-9", request_id: "r-1" },
    });
    expect(a).toBe(b);
  });

  it("differs by scope, alert name, and label value", () => {
    const base = fingerprintAlert({ scope: BILLING, labels: { team: "payments" } });
    expect(fingerprintAlert({ scope: ORDERS, labels: { team: "payments" } })).not.toBe(base);
    expect(
      fingerprintAlert({ scope: BILLING, alertName: "dead-letter", labels: { team: "payments" } }),
    ).not.toBe(base);
    expect(fingerprintAlert({ scope: BILLING, labels: { team: "growth" } })).not.toBe(base);
  });

  it("exposes the canonical key for audit", () => {
    expect(
      canonicalAlertKey({ scope: BILLING, labels: { team: "payments", instance: "i-1" } }),
    ).toBe(JSON.stringify(["slo-burn-rate", BILLING, [["team", "payments"]]]));
  });

  it("rejects label keys that normalise to conflicting values", () => {
    expect(() =>
      fingerprintAlert({ scope: BILLING, labels: { Team: "payments", team: "growth" } }),
    ).toThrow(/conflicting values/);
  });
});

describe("storm suppression", () => {
  it("aggregates same-fingerprint repeats into one incident and pages once", () => {
    const result = groupAlerts([
      firing(T0),
      firing(T0 + 2 * MIN),
      firing(T0 + 5 * MIN, { labels: { team: "payments", instance: "i-7" } }),
      firing(T0 + 9 * MIN),
    ]);
    expect(result.notifications).toHaveLength(1);
    expect(result.notifications[0].kind).toBe("firing");
    expect(result.suppressed).toHaveLength(3);
    expect(result.suppressed.every((s) => s.reason === "storm")).toBe(true);
    expect(result.counts).toEqual({ delivered: 1, suppressed: 3, incidentsOpened: 1 });
    const [incident] = result.state.incidents;
    expect(incident.eventCount).toBe(4);
    expect(incident.suppressedCount).toBe(3);
    expect(incident.firstSeenAt).toBe(T0);
    expect(incident.lastSeenAt).toBe(T0 + 9 * MIN);
    expect(incident.notificationCount).toBe(1);
    // Suppressed count recomputes from the suppressed list.
    expect(result.suppressed.filter((s) => s.incidentId === incident.id)).toHaveLength(
      incident.suppressedCount,
    );
    expect(result.suppressed.map((s) => s.suppressedCount)).toEqual([1, 2, 3]);
  });

  it("never aggregates different fingerprints", () => {
    const result = groupAlerts([
      firing(T0),
      firing(T0 + MIN, { scope: ORDERS }),
      firing(T0 + 2 * MIN, { labels: { team: "growth" } }),
      firing(T0 + 3 * MIN, { alertName: "dead-letter" }),
    ]);
    expect(result.notifications).toHaveLength(4);
    expect(result.suppressed).toHaveLength(0);
    expect(result.state.incidents).toHaveLength(4);
    expect(new Set(result.state.incidents.map((i) => i.fingerprint)).size).toBe(4);
  });

  it("suppresses escalations inside the storm but counts them", () => {
    const result = groupAlerts([
      firing(T0),
      firing(T0 + MIN, { kind: "escalated" }),
      firing(T0 + 2 * MIN, { kind: "escalated" }),
    ]);
    expect(result.notifications).toHaveLength(1);
    const [incident] = result.state.incidents;
    expect(incident.suppressedCount).toBe(2);
    expect(incident.escalatedCount).toBe(2);
  });

  it("slides the window: a storm outliving the window stays one incident", () => {
    // 15m window, events every 10m: total span 40m, never a 15m gap.
    const result = groupAlerts([
      firing(T0),
      firing(T0 + 10 * MIN),
      firing(T0 + 20 * MIN),
      firing(T0 + 30 * MIN),
      firing(T0 + 40 * MIN),
    ]);
    expect(result.state.incidents).toHaveLength(1);
    expect(result.notifications).toHaveLength(1);
    expect(result.state.incidents[0].suppressedCount).toBe(4);
  });

  it("opens a new incident after a quiet gap of exactly the window", () => {
    const result = groupAlerts([firing(T0), firing(T0 + 15 * MIN)]);
    expect(result.notifications).toHaveLength(2);
    expect(result.state.incidents).toHaveLength(2);
    expect(result.state.incidents[0].status).toBe("expired");
    expect(result.state.incidents[1].status).toBe("active");
    expect(result.state.incidents[1].firstSeenAt).toBe(T0 + 15 * MIN);
  });

  it("keeps aggregating one millisecond inside the window boundary", () => {
    const result = groupAlerts([firing(T0), firing(T0 + 15 * MIN - 1)]);
    expect(result.state.incidents).toHaveLength(1);
    expect(result.notifications).toHaveLength(1);
    expect(result.suppressed).toHaveLength(1);
  });
});

describe("incident recovery", () => {
  it("sends recovery once per incident, carrying the suppressed count", () => {
    const result = groupAlerts([
      firing(T0),
      firing(T0 + 2 * MIN),
      firing(T0 + 4 * MIN),
      firing(T0 + 30 * MIN, { kind: "resolved" }),
      firing(T0 + 31 * MIN, { kind: "resolved" }),
    ]);
    expect(result.notifications.map((n) => n.kind)).toEqual(["firing", "resolved"]);
    expect(result.notifications[1].suppressedCount).toBe(2);
    expect(result.suppressed.map((s) => s.reason)).toEqual([
      "storm",
      "storm",
      "duplicate-resolved",
    ]);
    const [incident] = result.state.incidents;
    expect(incident.status).toBe("resolved");
    expect(incident.resolvedAt).toBe(T0 + 30 * MIN);
    expect(incident.notificationCount).toBe(2);
  });

  it("never notifies an orphan resolved event", () => {
    const result = groupAlerts([firing(T0, { kind: "resolved" })]);
    expect(result.notifications).toHaveLength(0);
    expect(result.suppressed[0].reason).toBe("orphan-resolved");
    expect(result.suppressed[0].incidentId).toBeNull();
  });

  it("pages again for a new episode after recovery", () => {
    const result = groupAlerts([
      firing(T0),
      firing(T0 + 5 * MIN, { kind: "resolved" }),
      firing(T0 + 6 * MIN),
    ]);
    expect(result.notifications.map((n) => n.kind)).toEqual(["firing", "resolved", "firing"]);
    expect(result.state.incidents.map((i) => i.status)).toEqual(["resolved", "active"]);
  });
});

describe("state threading and validation", () => {
  it("threads state across batches without mutating the input", () => {
    const first = groupAlerts([firing(T0)]);
    const second = groupAlerts([firing(T0 + 3 * MIN), firing(T0 + 6 * MIN)], first.state);
    expect(second.notifications).toHaveLength(0);
    expect(second.suppressed).toHaveLength(2);
    expect(second.state.incidents[0].suppressedCount).toBe(2);
    expect(first.state.incidents[0].suppressedCount).toBe(0);
    expect(first.state.incidents[0].eventCount).toBe(1);
  });

  it("rejects out-of-order batches and invalid options", () => {
    expect(() => groupAlerts([firing(T0 + MIN), firing(T0)])).toThrow(/chronological/);
    expect(() => groupAlerts([firing(T0)], { incidents: [] }, { groupWindowMs: 0 })).toThrow(
      /groupWindowMs/,
    );
    expect(() => groupAlerts([firing(T0, { scope: "  " })])).toThrow(/scope/);
  });
});

describe("incident view", () => {
  it("lists active groups first with suppressed counts and first/last seen", () => {
    const result = groupAlerts([
      firing(T0),
      firing(T0 + MIN, { scope: ORDERS }),
      firing(T0 + 2 * MIN),
      firing(T0 + 3 * MIN),
      firing(T0 + 4 * MIN, { scope: ORDERS, kind: "resolved" }),
    ]);
    const view = listIncidents(result.state, T0 + 5 * MIN);
    expect(view.map((i) => i.viewStatus)).toEqual(["active", "resolved"]);
    expect(view[0].scope).toBe(BILLING);
    expect(view[0].suppressedCount).toBe(2);
    expect(view[0].firstSeenAt).toBe(T0);
    expect(view[0].lastSeenAt).toBe(T0 + 3 * MIN);
  });

  it("reads an active incident past the quiet window as expired in the view", () => {
    const result = groupAlerts([firing(T0)]);
    expect(listIncidents(result.state, T0 + 14 * MIN)[0].viewStatus).toBe("active");
    expect(listIncidents(result.state, T0 + 15 * MIN)[0].viewStatus).toBe("expired");
    // The view does not mutate state.
    expect(result.state.incidents[0].status).toBe("active");
  });
});

describe("worked example: billing alert storm", () => {
  it("folds six firings into one page and one recovery", () => {
    // README example: 15m grouping window, billing fires at
    // 14:00 and repeats at 14:02/14:05/14:09/14:14/14:20
    // (sliding window), resolves 14:35, duplicate resolved 14:36.
    const at = (hhmm: string) => Date.parse(`2026-12-24T${hhmm}:00Z`);
    const result = groupAlerts([
      firing(at("14:00")),
      firing(at("14:02")),
      firing(at("14:05")),
      firing(at("14:09")),
      firing(at("14:14")),
      firing(at("14:20")),
      firing(at("14:35"), { kind: "resolved" }),
      firing(at("14:36"), { kind: "resolved" }),
    ]);
    expect(result.notifications.map((n) => n.kind)).toEqual(["firing", "resolved"]);
    expect(result.notifications[1].suppressedCount).toBe(5);
    expect(result.counts).toEqual({ delivered: 2, suppressed: 6, incidentsOpened: 1 });
    const [incident] = result.state.incidents;
    expect(incident.eventCount).toBe(7);
    expect(incident.suppressedCount).toBe(5);
    expect(incident.status).toBe("resolved");
  });
});
