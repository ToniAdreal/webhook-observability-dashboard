import { describe, expect, it } from "vitest";
import {
  bucketAttempts,
  crossCheckOutbox,
  deriveOutboxStats,
  endpointHealth,
  formatPercent,
  recentFailures,
  sparklinePoints,
  sparklinePolyline,
  successRate,
  summarizeAttempts,
  validateSnapshot,
  type DeliveryAttempt,
  type DeliveryStatsSnapshot,
} from "./stats";
import { emptySnapshot, incidentSnapshot } from "../fixtures";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 19, 8, 0, 0);

function attempt(partial: Partial<DeliveryAttempt> & { at: number }): DeliveryAttempt {
  return { endpoint: "https://hooks.example/a", eventId: "evt-1", ok: true, status: 200, ...partial };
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

describe("successRate", () => {
  it("divides successes by total attempts", () => {
    expect(successRate(3, 4)).toBe(0.75);
    expect(successRate(39, 50)).toBe(0.78);
    expect(successRate(0, 5)).toBe(0);
    expect(successRate(5, 5)).toBe(1);
  });

  it("returns null for an empty window instead of 0", () => {
    expect(successRate(0, 0)).toBeNull();
  });

  it("rejects impossible counts", () => {
    expect(() => successRate(6, 5)).toThrow(RangeError);
    expect(() => successRate(-1, 5)).toThrow(RangeError);
    expect(() => successRate(1.5, 5)).toThrow(RangeError);
  });
});

describe("summarizeAttempts", () => {
  it("counts totals, endpoints and the time window", () => {
    const s = summarizeAttempts([
      attempt({ at: T0 + 10 }),
      attempt({ at: T0, ok: false, status: 500, endpoint: "https://hooks.example/b" }),
      attempt({ at: T0 + 20 }),
    ]);
    expect(s).toEqual({
      total: 3,
      succeeded: 2,
      failed: 1,
      successRate: 2 / 3,
      endpoints: 2,
      firstAt: T0,
      lastAt: T0 + 20,
    });
  });

  it("summarizes an empty log without inventing a rate", () => {
    expect(summarizeAttempts([])).toEqual({
      total: 0,
      succeeded: 0,
      failed: 0,
      successRate: null,
      endpoints: 0,
      firstAt: null,
      lastAt: null,
    });
  });
});

describe("deriveOutboxStats / crossCheckOutbox", () => {
  it("derives pending vs dead-lettered at the maxAttempts boundary", () => {
    const stats = deriveOutboxStats(
      [
        { endpoint: "e", eventId: "a", attempts: 2, lastAt: T0 },
        { endpoint: "e", eventId: "b", attempts: 3, lastAt: T0 },
        { endpoint: "e", eventId: "c", attempts: 5, lastAt: T0 },
        { endpoint: "e", eventId: "d", attempts: 0, lastAt: T0 },
      ],
      3,
    );
    expect(stats).toEqual({ size: 4, pending: 2, deadLettered: 2, totalAttempts: 10 });
  });

  it("flags a declared stats block that disagrees with its entries", () => {
    const snap = snapshot({
      outbox: { size: 1, pending: 1, deadLettered: 0, totalAttempts: 99 },
      entries: [{ endpoint: "e", eventId: "a", attempts: 3, lastAt: T0 }],
    });
    const check = crossCheckOutbox(snap);
    expect(check.matches).toBe(false);
    expect(check.mismatches).toContain("deadLettered: snapshot declares 0, entries derive 1");
    expect(check.mismatches).toContain("totalAttempts: snapshot declares 99, entries derive 3");
  });

  it("accepts a consistent snapshot", () => {
    const snap = snapshot({
      outbox: { size: 1, pending: 1, deadLettered: 0, totalAttempts: 2 },
      entries: [{ endpoint: "e", eventId: "a", attempts: 2, lastAt: T0 }],
    });
    expect(crossCheckOutbox(snap)).toEqual({
      matches: true,
      derived: { size: 1, pending: 1, deadLettered: 0, totalAttempts: 2 },
      mismatches: [],
    });
  });
});

describe("endpointHealth", () => {
  it("classifies a sustained 5xx endpoint as failing and sorts it first", () => {
    const snap = snapshot({
      attempts: [
        attempt({ at: T0, endpoint: "https://hooks.example/ok" }),
        attempt({ at: T0, endpoint: "https://hooks.example/down", ok: false, status: 500 }),
        attempt({ at: T0 + 1, endpoint: "https://hooks.example/down", ok: false, status: 500 }),
        attempt({ at: T0 + 2, endpoint: "https://hooks.example/down", ok: false, status: 502 }),
      ],
    });
    const rows = endpointHealth(snap);
    expect(rows.map((r) => r.endpoint)).toEqual([
      "https://hooks.example/down",
      "https://hooks.example/ok",
    ]);
    expect(rows[0].health).toBe("failing");
    expect(rows[0].consecutiveFailures).toBe(3);
    expect(rows[0].lastStatus).toBe(502);
    expect(rows[1].health).toBe("healthy");
  });

  it("resets consecutive failures on a trailing success and degrades on rate", () => {
    const snap = snapshot({
      attempts: [
        attempt({ at: T0, ok: false, status: 500 }),
        attempt({ at: T0 + 1, ok: false, status: 500 }),
        attempt({ at: T0 + 2 }),
        attempt({ at: T0 + 3 }),
      ],
    });
    const [row] = endpointHealth(snap);
    expect(row.consecutiveFailures).toBe(0);
    expect(row.successRate).toBe(0.5);
    expect(row.health).toBe("degraded");
  });

  it("keeps an outbox-only endpoint visible as unknown", () => {
    const snap = snapshot({
      entries: [{ endpoint: "https://hooks.example/ghost", eventId: "evt-9", attempts: 3, lastAt: T0 }],
    });
    const [row] = endpointHealth(snap);
    expect(row.health).toBe("unknown");
    expect(row.successRate).toBeNull();
    expect(row.deadLettered).toBe(1);
    expect(row.lastAt).toBeNull();
  });

  it("treats a dead letter with a currently failing endpoint as failing below 3 in a row", () => {
    const snap = snapshot({
      attempts: [attempt({ at: T0, ok: false, status: 503 })],
      entries: [{ endpoint: "https://hooks.example/a", eventId: "evt-1", attempts: 3, lastAt: T0 }],
    });
    expect(endpointHealth(snap)[0].health).toBe("failing");
  });
});

describe("bucketAttempts", () => {
  it("aligns buckets to the epoch and puts boundary attempts in the new bucket", () => {
    const buckets = bucketAttempts(
      [attempt({ at: T0 }), attempt({ at: T0 + H - 1 }), attempt({ at: T0 + H, ok: false, status: 500 })],
      H,
    );
    expect(buckets).toEqual([
      { start: T0, total: 2, succeeded: 2, failed: 0, successRate: 1 },
      { start: T0 + H, total: 1, succeeded: 0, failed: 1, successRate: 0 },
    ]);
  });

  it("fills traffic gaps with null-rate buckets instead of compressing time", () => {
    const buckets = bucketAttempts([attempt({ at: T0 }), attempt({ at: T0 + 2 * H })], H);
    expect(buckets).toHaveLength(3);
    expect(buckets[1]).toEqual({ start: T0 + H, total: 0, succeeded: 0, failed: 0, successRate: null });
  });

  it("returns no buckets for an empty log and rejects a bad width", () => {
    expect(bucketAttempts([], H)).toEqual([]);
    expect(() => bucketAttempts([], 0)).toThrow(RangeError);
    expect(() => bucketAttempts([], Number.NaN)).toThrow(RangeError);
  });
});

describe("sparkline geometry", () => {
  it("maps rate 1 to the top edge and rate 0 to the bottom edge", () => {
    const buckets = bucketAttempts(
      [attempt({ at: T0 }), attempt({ at: T0 + H, ok: false, status: 500 })],
      H,
    );
    expect(sparklinePoints(buckets, 100, 40, 2)).toEqual([
      { x: 2, y: 2 },
      { x: 98, y: 38 },
    ]);
    expect(sparklinePolyline(buckets, 100, 40, 2)).toBe("2,2 98,38");
  });

  it("skips null-rate buckets and centers a single rated bucket", () => {
    const buckets = bucketAttempts([attempt({ at: T0 }), attempt({ at: T0 + 2 * H, ok: false, status: 500 })], H);
    expect(sparklinePoints(buckets, 100, 40, 2)).toEqual([
      { x: 2, y: 2 },
      { x: 98, y: 38 },
    ]);
    const single = bucketAttempts([attempt({ at: T0 })], H);
    expect(sparklinePoints(single, 100, 40, 2)).toEqual([{ x: 50, y: 2 }]);
    expect(sparklinePoints([], 100, 40)).toEqual([]);
  });
});

describe("recentFailures", () => {
  it("returns newest failures first, capped, with deterministic ties", () => {
    const failures = recentFailures(
      [
        attempt({ at: T0, ok: false, status: 500, eventId: "evt-b" }),
        attempt({ at: T0 + 5, ok: false, status: 500, eventId: "evt-c" }),
        attempt({ at: T0 + 5, ok: false, status: 500, eventId: "evt-a" }),
        attempt({ at: T0 + 9 }),
      ],
      2,
    );
    expect(failures.map((f) => f.eventId)).toEqual(["evt-a", "evt-c"]);
  });
});

describe("formatPercent", () => {
  it("formats rates to one decimal and null as an em dash", () => {
    expect(formatPercent(0.78)).toBe("78.0%");
    expect(formatPercent(1)).toBe("100.0%");
    expect(formatPercent(0)).toBe("0.0%");
    expect(formatPercent(null)).toBe("—");
  });
});

describe("validateSnapshot", () => {
  it("accepts the bundled incident fixture and round-trips its numbers", () => {
    const snap = validateSnapshot(JSON.parse(JSON.stringify(incidentSnapshot)));
    expect(snap.attempts).toHaveLength(50);
    expect(snap.outbox).toEqual({ size: 5, pending: 3, deadLettered: 2, totalAttempts: 10 });
  });

  it("rejects malformed fields naming the offending path", () => {
    const bad = JSON.parse(JSON.stringify(incidentSnapshot));
    bad.attempts[3].ok = "yes";
    expect(() => validateSnapshot(bad)).toThrow(/attempts\[3\]\.ok/);
    const badStatus = JSON.parse(JSON.stringify(incidentSnapshot));
    badStatus.attempts[0].status = 99;
    expect(() => validateSnapshot(badStatus)).toThrow(/attempts\[0\]\.status/);
    expect(() => validateSnapshot(null)).toThrow(TypeError);
    expect(() => validateSnapshot({ ...incidentSnapshot, maxAttempts: 0 })).toThrow(/maxAttempts/);
  });
});

describe("bundled fixture (sustained 5xx incident)", () => {
  it("is internally consistent: declared outbox stats derive from its entries", () => {
    expect(crossCheckOutbox(incidentSnapshot).matches).toBe(true);
  });

  it("aggregates to 50 attempts, 39 successes, 78.0%", () => {
    const s = summarizeAttempts(incidentSnapshot.attempts);
    expect(s.total).toBe(50);
    expect(s.succeeded).toBe(39);
    expect(s.failed).toBe(11);
    expect(formatPercent(s.successRate)).toBe("78.0%");
  });

  it("shows billing failing, alerts degraded, orders healthy", () => {
    const rows = endpointHealth(incidentSnapshot);
    expect(rows.map((r) => [r.endpoint, r.health])).toEqual([
      ["https://hooks.acme.example/billing", "failing"],
      ["https://hooks.acme.example/alerts", "degraded"],
      ["https://hooks.acme.example/orders", "healthy"],
    ]);
    const billing = rows[0];
    expect(billing.consecutiveFailures).toBe(9);
    expect(billing.deadLettered).toBe(2);
    expect(billing.pending).toBe(2);
    expect(formatPercent(billing.successRate)).toBe("25.0%");
  });

  it("buckets the incident dip into the 10:00 UTC hour", () => {
    const buckets = bucketAttempts(incidentSnapshot.attempts, H);
    expect(buckets.map((b) => [b.total, b.succeeded])).toEqual([
      [10, 9],
      [8, 7],
      [10, 6],
      [8, 6],
      [7, 5],
      [7, 6],
    ]);
    expect(formatPercent(buckets[2].successRate)).toBe("60.0%");
  });

  it("empty fixture aggregates to the no-traffic state", () => {
    expect(summarizeAttempts(emptySnapshot.attempts).successRate).toBeNull();
    expect(endpointHealth(emptySnapshot)).toEqual([]);
    expect(bucketAttempts(emptySnapshot.attempts, H)).toEqual([]);
  });
});
