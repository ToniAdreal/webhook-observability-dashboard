import { describe, expect, it } from "vitest";
import type { ScopeAlert } from "./alerts";
import {
  buildSlackPayload,
  dispatchNotifications,
  MemoryNotificationOutbox,
  planNotifications,
  transitionFromLifecycle,
  type AlertTransition,
  type AlertTransitionState,
} from "./notifications";

const T0 = Date.parse("2026-12-23T14:00:00.000Z");
const MIN = 60_000;

function evidence(scope = "global"): ScopeAlert {
  return {
    scope,
    status: "firing",
    short: {
      windowMs: 3_600_000,
      label: "1h",
      total: 7,
      failed: 1,
      errorRate: 1 / 7,
      burnRate: 100 / 7,
      minSamples: 2,
      sufficient: true,
      overThreshold: true,
    },
    long: {
      windowMs: 21_600_000,
      label: "6h",
      total: 50,
      failed: 11,
      errorRate: 11 / 50,
      burnRate: 22,
      minSamples: 10,
      sufficient: true,
      overThreshold: true,
    },
    reason: "both windows burn above 2× (1h 14.3×, 6h 22.0×)",
  };
}

function transition(
  from: AlertTransitionState | null,
  to: AlertTransitionState,
  at: number,
  scope = "global",
): AlertTransition {
  return { scope, from, to, at, evidence: evidence(scope) };
}

describe("planNotifications trigger rules", () => {
  it("notifies on entering firing, and only then", () => {
    const plan = planNotifications([
      transition(null, "ok", T0),
      transition("ok", "insufficient-data", T0 + MIN),
      transition("insufficient-data", "firing", T0 + 2 * MIN),
    ]);
    expect(plan.counts).toEqual({ delivered: 1, suppressed: 0 });
    expect(plan.notifications[0].kind).toBe("firing");
    expect(plan.notifications[0].id).toBe(`global:firing:${T0 + 2 * MIN}`);
  });

  it("suppresses repeat firing inside the cooldown and counts it", () => {
    const plan = planNotifications(
      [
        transition("ok", "firing", T0),
        transition("firing", "firing", T0 + 10 * MIN),
        transition("firing", "firing", T0 + 29 * MIN),
      ],
      {},
      { cooldownMs: 30 * MIN },
    );
    expect(plan.counts).toEqual({ delivered: 1, suppressed: 2 });
    expect(plan.suppressed[0]).toEqual({
      scope: "global",
      kind: "firing",
      at: T0 + 10 * MIN,
      reason: "cooldown",
      lastNotifiedAt: T0,
      retryAfterMs: 20 * MIN,
    });
    // Suppression count is recomputable from the returned state.
    expect(plan.state.global.suppressed).toBe(2);
    expect(plan.state.global.delivered).toBe(1);
  });

  it("re-notifies a still-firing alert once the cooldown exactly elapses", () => {
    const plan = planNotifications(
      [transition("ok", "firing", T0), transition("firing", "firing", T0 + 30 * MIN)],
      {},
      { cooldownMs: 30 * MIN },
    );
    expect(plan.counts).toEqual({ delivered: 2, suppressed: 0 });
  });

  it("notifies recovery once and ignores repeat resolved / ok", () => {
    const plan = planNotifications([
      transition("ok", "firing", T0),
      transition("firing", "resolved", T0 + 5 * MIN),
      transition("resolved", "resolved", T0 + 6 * MIN),
      transition("resolved", "ok", T0 + 7 * MIN),
    ]);
    expect(plan.notifications.map((n) => n.kind)).toEqual(["firing", "resolved"]);
  });

  it("pages a new episode immediately after recovery, inside the old cooldown", () => {
    const plan = planNotifications(
      [
        transition("ok", "firing", T0),
        transition("firing", "resolved", T0 + 5 * MIN),
        transition("resolved", "firing", T0 + 10 * MIN),
      ],
      {},
      { cooldownMs: 30 * MIN },
    );
    expect(plan.notifications.map((n) => n.kind)).toEqual(["firing", "resolved", "firing"]);
    expect(plan.counts.suppressed).toBe(0);
  });

  it("escalation bypasses the firing cooldown but carries its own", () => {
    const plan = planNotifications(
      [
        transition("ok", "firing", T0),
        transition("firing", "escalated", T0 + 5 * MIN),
        transition("escalated", "escalated", T0 + 10 * MIN),
        transition("escalated", "resolved", T0 + 15 * MIN),
      ],
      {},
      { cooldownMs: 30 * MIN },
    );
    expect(plan.notifications.map((n) => n.kind)).toEqual(["firing", "escalated", "resolved"]);
    expect(plan.suppressed).toEqual([
      expect.objectContaining({ kind: "escalated", at: T0 + 10 * MIN, retryAfterMs: 25 * MIN }),
    ]);
  });

  it("keeps cooldowns per scope: one endpoint's page never suppresses another's", () => {
    const billing = "https://hooks.acme.example/billing";
    const plan = planNotifications([
      transition("ok", "firing", T0),
      transition("ok", "firing", T0 + MIN, billing),
      transition("firing", "firing", T0 + 2 * MIN, billing),
    ]);
    expect(plan.counts).toEqual({ delivered: 2, suppressed: 1 });
    expect(plan.suppressed[0].scope).toBe(billing);
  });

  it("threads state across batches without mutating the input state", () => {
    const first = planNotifications([transition("ok", "firing", T0)]);
    const frozen = JSON.stringify(first.state);
    const second = planNotifications(
      [transition("firing", "firing", T0 + 10 * MIN)],
      first.state,
    );
    expect(second.counts).toEqual({ delivered: 0, suppressed: 1 });
    expect(JSON.stringify(first.state)).toBe(frozen);
    expect(second.state.global).toEqual({
      lastNotifiedAt: { firing: T0 },
      delivered: 1,
      suppressed: 1,
    });
  });

  it("cooldownMs 0 disables suppression", () => {
    const plan = planNotifications(
      [transition("ok", "firing", T0), transition("firing", "firing", T0 + MIN)],
      {},
      { cooldownMs: 0 },
    );
    expect(plan.counts).toEqual({ delivered: 2, suppressed: 0 });
  });
});

describe("planNotifications validation", () => {
  it("rejects out-of-order, malformed, and mismatched transitions", () => {
    expect(() =>
      planNotifications([transition("ok", "firing", T0 + MIN), transition("firing", "resolved", T0)]),
    ).toThrow(/chronological/);
    expect(() => planNotifications([transition("ok", "firing", Number.NaN)])).toThrow(/\.at/);
    const mismatched = transition("ok", "firing", T0);
    mismatched.evidence = evidence("https://hooks.acme.example/orders");
    expect(() => planNotifications([mismatched])).toThrow(/evidence\.scope/);
    expect(() => planNotifications([], {}, { cooldownMs: -1 })).toThrow(/cooldownMs/);
    expect(() => planNotifications([], {}, { dashboardUrl: "ftp://x.example" })).toThrow(
      /dashboardUrl/,
    );
    expect(() =>
      planNotifications([], { global: { lastNotifiedAt: {}, delivered: -1, suppressed: 0 } }),
    ).toThrow(/malformed prior state/);
  });
});

describe("buildSlackPayload", () => {
  it("matches the golden Slack-shaped payload byte for byte", () => {
    const payload = buildSlackPayload({
      scope: "global",
      kind: "firing",
      at: T0,
      evidence: evidence(),
    });
    expect(payload).toEqual({
      text: "[FIRING] All endpoints — burn rate 1h 14.3× (1/7 failed) · 6h 22.0× (11/50 failed)",
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: "[FIRING] All endpoints" },
        },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: "*Scope:*\nglobal" },
            {
              type: "mrkdwn",
              text: "*Burn rate:*\n1h 14.3× (1/7 failed) · 6h 22.0× (11/50 failed)",
            },
            {
              type: "mrkdwn",
              text: "*Reason:*\nboth windows burn above 2× (1h 14.3×, 6h 22.0×)",
            },
          ],
        },
        {
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: "<https://hookscope.example/dashboard|Open dashboard> · 2026-12-23T14:00:00.000Z",
            },
          ],
        },
      ],
    });
  });

  it("labels resolved payloads and honours a custom dashboard URL", () => {
    const payload = buildSlackPayload(
      { scope: "https://hooks.acme.example/billing", kind: "resolved", at: T0, evidence: evidence("https://hooks.acme.example/billing") },
      "https://ops.example.com/hookscope",
    );
    expect(payload.text).toContain("[RESOLVED] https://hooks.acme.example/billing");
    expect(JSON.stringify(payload.blocks)).toContain("https://ops.example.com/hookscope");
  });
});

describe("sink dispatch", () => {
  it("delivers through the memory outbox in order, never the suppressed", async () => {
    const plan = planNotifications([
      transition("ok", "firing", T0),
      transition("firing", "firing", T0 + MIN),
      transition("firing", "resolved", T0 + 2 * MIN),
    ]);
    const outbox = new MemoryNotificationOutbox();
    const result = await dispatchNotifications(plan, outbox);
    expect(result).toEqual({ delivered: 2 });
    expect(outbox.size).toBe(2);
    expect(outbox.notifications.map((n) => n.kind)).toEqual(["firing", "resolved"]);
    // Defensive copy: mutating the returned list does not drain the outbox.
    outbox.notifications.pop();
    expect(outbox.size).toBe(2);
  });

  it("propagates sink errors and stops at the failure", async () => {
    const plan = planNotifications([
      transition("ok", "firing", T0),
      transition("firing", "resolved", T0 + MIN),
    ]);
    const seen: string[] = [];
    await expect(
      dispatchNotifications(plan, {
        deliver(n) {
          seen.push(n.kind);
          throw new Error("slack webhook 500");
        },
      }),
    ).rejects.toThrow("slack webhook 500");
    expect(seen).toEqual(["firing"]);
    await expect(dispatchNotifications(plan, {} as never)).rejects.toThrow(/deliver/);
  });

  it("transitionFromLifecycle adapts reducer output", () => {
    const t = transitionFromLifecycle(
      { state: "firing", previous: "ok", transitioned: true, held: false, evidence: evidence() },
      T0,
    );
    expect(t).toEqual({ scope: "global", from: "ok", to: "firing", at: T0, evidence: evidence() });
  });
});
