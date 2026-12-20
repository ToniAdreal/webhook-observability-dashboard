import { describe, expect, it } from "vitest";
import {
  advanceAlertState,
  burnRate,
  evaluateSloAlerts,
  formatBurnRate,
  formatWindowLabel,
  windowEvidence,
  type ScopeAlert,
} from "./alerts";
import type { DeliveryAttempt, DeliveryStatsSnapshot } from "./stats";
import { emptySnapshot, incidentSnapshot } from "../fixtures";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 19, 14, 0, 0);
const EP = "https://hooks.example/a";
const EP_B = "https://hooks.example/b";

function attempt(partial: Partial<DeliveryAttempt> & { at: number }): DeliveryAttempt {
  return { endpoint: EP, eventId: "evt-1", ok: true, status: 200, ...partial };
}

/** `count` attempts ending `ageMs` before NOW, the first `failed` of them failed. */
function batch(count: number, failed: number, ageMs: number, endpoint = EP): DeliveryAttempt[] {
  return Array.from({ length: count }, (_, i) =>
    attempt({
      endpoint,
      eventId: `evt-${ageMs}-${i}`,
      ok: i >= failed,
      status: i >= failed ? 200 : 500,
      at: NOW - ageMs + i,
    }),
  );
}

function snapshot(partial: Partial<DeliveryStatsSnapshot>): DeliveryStatsSnapshot {
  return {
    generatedAt: "2026-12-19T14:00:00.000Z",
    maxAttempts: 3,
    outbox: { size: 0, pending: 0, deadLettered: 0, totalAttempts: 0 },
    entries: [],
    attempts: [],
    ...partial,
  };
}

const CONFIG = { now: NOW, sloTarget: 0.99, burnThreshold: 2 };

describe("burnRate", () => {
  it("divides the observed error rate by the SLO error budget", () => {
    // 99.0% SLO -> 1% budget. 5% observed errors burn at 5x.
    expect(burnRate(5, 100, 0.99)).toBeCloseTo(5, 10);
    expect(burnRate(1, 7, 0.99)).toBeCloseTo(100 / 7, 10);
    expect(burnRate(11, 50, 0.99)).toBeCloseTo(22, 10);
    expect(burnRate(0, 10, 0.99)).toBe(0);
    // A looser SLO widens the budget: 5% errors against 95% target burn at 1x.
    expect(burnRate(5, 100, 0.95)).toBeCloseTo(1, 10);
  });

  it("returns null for an empty window instead of inventing a rate", () => {
    expect(burnRate(0, 0, 0.99)).toBeNull();
  });

  it("rejects impossible counts and degenerate targets", () => {
    expect(() => burnRate(6, 5, 0.99)).toThrow(RangeError);
    expect(() => burnRate(-1, 5, 0.99)).toThrow(RangeError);
    expect(() => burnRate(1, 5, 1)).toThrow(RangeError);
    expect(() => burnRate(1, 5, 0)).toThrow(RangeError);
    expect(() => burnRate(1, 5, 1.5)).toThrow(RangeError);
  });
});

describe("windowEvidence", () => {
  it("counts the half-open window (now - windowMs, now]", () => {
    const ev = windowEvidence(
      [
        attempt({ at: NOW - H }), // exactly one window old: aged out
        attempt({ at: NOW - H + 1, ok: false, status: 500 }),
        attempt({ at: NOW }), // exactly now: counts
        attempt({ at: NOW + 1, ok: false, status: 500 }), // future: never counts
      ],
      CONFIG,
      H,
      2,
    );
    expect(ev.total).toBe(2);
    expect(ev.failed).toBe(1);
    expect(ev.errorRate).toBe(0.5);
    expect(ev.burnRate).toBeCloseTo(50, 10);
    expect(ev.sufficient).toBe(true);
    expect(ev.overThreshold).toBe(true);
    expect(ev.label).toBe("1h");
  });

  it("marks a window under its sample floor insufficient", () => {
    const ev = windowEvidence([attempt({ at: NOW - 1, ok: false, status: 500 })], CONFIG, H, 2);
    expect(ev.total).toBe(1);
    expect(ev.burnRate).toBeCloseTo(100, 10);
    expect(ev.sufficient).toBe(false);
  });

  it("reports an empty window with null rates", () => {
    const ev = windowEvidence([], CONFIG, 6 * H, 10);
    expect(ev).toMatchObject({ total: 0, failed: 0, errorRate: null, burnRate: null, sufficient: false, overThreshold: false, label: "6h" });
  });
});

describe("evaluateSloAlerts dual-window rule", () => {
  it("fires when both windows burn above the threshold", () => {
    // Short: 1/10 failed -> 10% errors -> burn 10. Long: 10/100 -> burn 10.
    const snap = snapshot({ attempts: [...batch(90, 9, 5 * H), ...batch(10, 1, 30 * 60_000)] });
    const report = evaluateSloAlerts(snap);
    expect(report.global.status).toBe("firing");
    expect(report.global.short.burnRate).toBeCloseTo(10, 10);
    expect(report.global.long.burnRate).toBeCloseTo(10, 10);
    expect(report.global.reason).toContain("both windows burn above 2×");
    expect(report.firing).toEqual(["global", EP]);
    expect(report.evaluatedAt).toBe(NOW);
  });

  it("holds the page when only the long window is over (recovered endpoint)", () => {
    // Long: 10/100 -> burn 10. Short: 0/10 -> burn 0. One window is not a page.
    const snap = snapshot({ attempts: [...batch(90, 10, 5 * H), ...batch(10, 0, 30 * 60_000)] });
    const report = evaluateSloAlerts(snap);
    expect(report.global.status).toBe("ok");
    expect(report.global.long.overThreshold).toBe(true);
    expect(report.global.short.overThreshold).toBe(false);
    expect(report.global.reason).toContain("dual-window rule holds the page");
    expect(report.firing).toEqual([]);
  });

  it("holds the page when only the short window is over (fresh blip)", () => {
    // Short: 5/10 -> burn 50. Long: 5/1000 -> 0.5% errors -> burn 0.5.
    const snap = snapshot({ attempts: [...batch(990, 0, 5 * H), ...batch(10, 5, 30 * 60_000)] });
    const report = evaluateSloAlerts(snap);
    expect(report.global.status).toBe("ok");
    expect(report.global.short.burnRate).toBeCloseTo(50, 10);
    expect(report.global.long.burnRate).toBeCloseTo(0.5, 10);
    expect(report.firing).toEqual([]);
  });

  it("treats burn exactly at the threshold as not firing (strictly above)", () => {
    // 2% errors against a 1% budget burns at exactly 2x in both windows.
    const atThreshold = snapshot({ attempts: [...batch(50, 1, 5 * H), ...batch(50, 1, 30 * 60_000)] });
    const report = evaluateSloAlerts(atThreshold);
    expect(report.global.short.burnRate).toBeCloseTo(2, 10);
    expect(report.global.long.burnRate).toBeCloseTo(2, 10);
    expect(report.global.status).toBe("ok");
    // One more short-window failure pushes both windows strictly above.
    const above = snapshot({ attempts: [...batch(50, 1, 5 * H), ...batch(50, 2, 30 * 60_000)] });
    expect(evaluateSloAlerts(above).global.status).toBe("firing");
  });

  it("never pages on sparse data, however extreme the burn", () => {
    // Long window screams (9/12 -> burn 75) but the last hour holds one sample.
    const snap = snapshot({ attempts: [...batch(11, 8, 5 * H), ...batch(1, 1, 30 * 60_000)] });
    const report = evaluateSloAlerts(snap);
    expect(report.global.status).toBe("insufficient-data");
    expect(report.global.long.burnRate).toBeCloseTo(75, 10);
    expect(report.global.reason).toContain("1h window has 1 sample (needs 2)");
    expect(report.firing).toEqual([]);
  });

  it("reports insufficient-data when the long window is under its floor", () => {
    const snap = snapshot({ attempts: batch(5, 5, 30 * 60_000) });
    const report = evaluateSloAlerts(snap);
    expect(report.global.status).toBe("insufficient-data");
    expect(report.global.reason).toContain("6h window has 5 samples (needs 10)");
  });

  it("honours a raised threshold", () => {
    const snap = snapshot({ attempts: [...batch(90, 9, 5 * H), ...batch(10, 1, 30 * 60_000)] });
    expect(evaluateSloAlerts(snap, { burnThreshold: 25 }).global.status).toBe("ok");
    expect(evaluateSloAlerts(snap, { burnThreshold: 9 }).global.status).toBe("firing");
  });

  it("keeps entry-only endpoints visible as insufficient-data", () => {
    const snap = snapshot({
      entries: [{ endpoint: EP_B, eventId: "evt-dead", attempts: 3, lastAt: NOW - H }],
      attempts: [...batch(90, 9, 5 * H), ...batch(10, 1, 30 * 60_000)],
    });
    const report = evaluateSloAlerts(snap);
    const orphan = report.endpoints.find((e) => e.scope === EP_B);
    expect(orphan?.status).toBe("insufficient-data");
    expect(orphan?.long.total).toBe(0);
    // Firing endpoint sorts before the insufficient-data one.
    expect(report.endpoints[0].scope).toBe(EP);
    expect(report.endpoints[0].status).toBe("firing");
  });

  it("evaluates an empty snapshot without inventing verdicts", () => {
    const report = evaluateSloAlerts(emptySnapshot);
    expect(report.global.status).toBe("insufficient-data");
    expect(report.global.short.burnRate).toBeNull();
    expect(report.endpoints).toEqual([]);
    expect(report.firing).toEqual([]);
  });

  it("rejects invalid configuration fail-closed", () => {
    const snap = snapshot({});
    expect(() => evaluateSloAlerts(snap, { sloTarget: 1 })).toThrow(RangeError);
    expect(() => evaluateSloAlerts(snap, { burnThreshold: 0 })).toThrow(RangeError);
    expect(() => evaluateSloAlerts(snap, { shortWindowMs: 6 * H, longWindowMs: H })).toThrow(RangeError);
    expect(() => evaluateSloAlerts(snap, { minShortSamples: 0 })).toThrow(RangeError);
    expect(() => evaluateSloAlerts(snap, { now: Number.NaN })).toThrow(RangeError);
  });
});

describe("evaluateSloAlerts on the incident fixture", () => {
  const report = evaluateSloAlerts(incidentSnapshot);

  it("fires globally: 1h burn 100/7, 6h burn 22", () => {
    expect(report.global.status).toBe("firing");
    expect(report.global.short).toMatchObject({ total: 7, failed: 1 });
    expect(report.global.short.burnRate).toBeCloseTo(100 / 7, 10);
    expect(report.global.long).toMatchObject({ total: 50, failed: 11 });
    expect(report.global.long.burnRate).toBeCloseTo(22, 10);
    expect(report.firing).toEqual(["global"]);
  });

  it("holds billing as insufficient-data: 6h burn 75 on a one-sample last hour", () => {
    const billing = report.endpoints.find((e) => e.scope === "https://hooks.acme.example/billing");
    expect(billing?.status).toBe("insufficient-data");
    expect(billing?.short).toMatchObject({ total: 1, failed: 1 });
    expect(billing?.long).toMatchObject({ total: 12, failed: 9 });
    expect(billing?.long.burnRate).toBeCloseTo(75, 10);
  });

  it("keeps the recovered alerts endpoint ok under the dual-window rule", () => {
    const alerts = report.endpoints.find((e) => e.scope === "https://hooks.acme.example/alerts");
    expect(alerts?.status).toBe("ok");
    expect(alerts?.short.burnRate).toBe(0);
    expect(alerts?.long.burnRate).toBeCloseTo(100 / 7, 10);
    expect(alerts?.reason).toContain("dual-window rule holds the page");
  });

  it("keeps orders ok at zero burn and orders endpoints worst first", () => {
    const orders = report.endpoints.find((e) => e.scope === "https://hooks.acme.example/orders");
    expect(orders?.status).toBe("ok");
    expect(orders?.long.burnRate).toBe(0);
    expect(report.endpoints.map((e) => e.scope)).toEqual([
      "https://hooks.acme.example/billing",
      "https://hooks.acme.example/alerts",
      "https://hooks.acme.example/orders",
    ]);
  });
});

function scope(status: ScopeAlert["status"]): ScopeAlert {
  const snap =
    status === "firing"
      ? snapshot({ attempts: [...batch(90, 9, 5 * H), ...batch(10, 1, 30 * 60_000)] })
      : status === "ok"
        ? snapshot({ attempts: [...batch(90, 0, 5 * H), ...batch(10, 0, 30 * 60_000)] })
        : snapshot({ attempts: batch(1, 1, 30 * 60_000) });
  return evaluateSloAlerts(snap).global;
}

describe("advanceAlertState", () => {
  it("fires from ok and reports the transition", () => {
    const next = advanceAlertState("ok", scope("firing"));
    expect(next.state).toBe("firing");
    expect(next.transitioned).toBe(true);
    expect(next.held).toBe(false);
  });

  it("resolves a firing alert on an ok evaluation", () => {
    const next = advanceAlertState("firing", scope("ok"));
    expect(next.state).toBe("resolved");
    expect(next.transitioned).toBe(true);
  });

  it("keeps a resolved alert resolved until it burns again", () => {
    expect(advanceAlertState("resolved", scope("ok")).state).toBe("resolved");
    expect(advanceAlertState("resolved", scope("ok")).transitioned).toBe(false);
    const refired = advanceAlertState("resolved", scope("firing"));
    expect(refired.state).toBe("firing");
    expect(refired.transitioned).toBe(true);
  });

  it("holds a firing alert through sparse evaluations", () => {
    const next = advanceAlertState("firing", scope("insufficient-data"));
    expect(next.state).toBe("firing");
    expect(next.held).toBe(true);
    expect(next.transitioned).toBe(false);
  });

  it("reports insufficient-data from a quiet start and recovers from it", () => {
    const sparse = advanceAlertState(null, scope("insufficient-data"));
    expect(sparse.state).toBe("insufficient-data");
    expect(sparse.previous).toBeNull();
    expect(advanceAlertState("insufficient-data", scope("ok")).state).toBe("ok");
    expect(advanceAlertState("insufficient-data", scope("firing")).state).toBe("firing");
  });

  it("carries the evaluation evidence through", () => {
    const ev = scope("firing");
    expect(advanceAlertState("ok", ev).evidence).toBe(ev);
  });
});

describe("formatting", () => {
  it("renders burn rates with one decimal and null as an em dash", () => {
    expect(formatBurnRate(100 / 7)).toBe("14.3×");
    expect(formatBurnRate(22)).toBe("22.0×");
    expect(formatBurnRate(0)).toBe("0.0×");
    expect(formatBurnRate(null)).toBe("—");
  });

  it("labels window widths", () => {
    expect(formatWindowLabel(H)).toBe("1h");
    expect(formatWindowLabel(6 * H)).toBe("6h");
    expect(formatWindowLabel(30 * 60_000)).toBe("30m");
    expect(formatWindowLabel(90_000)).toBe("90000ms");
  });
});
