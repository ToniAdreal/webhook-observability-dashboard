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
import { advanceAlertState } from "./alerts";
import { createMaintenanceWindow, createSilence, summarizeMaintenanceWindow } from "./silences";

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
    expect(plan.counts).toEqual({ delivered: 1, suppressed: 0, silenced: 0 });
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
    expect(plan.counts).toEqual({ delivered: 1, suppressed: 2, silenced: 0 });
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
    expect(plan.counts).toEqual({ delivered: 2, suppressed: 0, silenced: 0 });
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
    expect(plan.counts).toEqual({ delivered: 2, suppressed: 1, silenced: 0 });
    expect(plan.suppressed[0].scope).toBe(billing);
  });

  it("threads state across batches without mutating the input state", () => {
    const first = planNotifications([transition("ok", "firing", T0)]);
    const frozen = JSON.stringify(first.state);
    const second = planNotifications(
      [transition("firing", "firing", T0 + 10 * MIN)],
      first.state,
    );
    expect(second.counts).toEqual({ delivered: 0, suppressed: 1, silenced: 0 });
    expect(JSON.stringify(first.state)).toBe(frozen);
    expect(second.state.global).toEqual({
      lastNotifiedAt: { firing: T0 },
      delivered: 1,
      suppressed: 1,
      silenced: 0,
    });
  });

  it("cooldownMs 0 disables suppression", () => {
    const plan = planNotifications(
      [transition("ok", "firing", T0), transition("firing", "firing", T0 + MIN)],
      {},
      { cooldownMs: 0 },
    );
    expect(plan.counts).toEqual({ delivered: 2, suppressed: 0, silenced: 0 });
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
      planNotifications([], { global: { lastNotifiedAt: {}, delivered: -1, suppressed: 0, silenced: 0 } }),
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

describe("planNotifications silences", () => {
  const maintenance = createSilence({
    id: "maint-billing",
    matcher: { scopes: ["global"] },
    startsAt: T0,
    endsAt: T0 + 60 * MIN,
    createdBy: "on-call",
    reason: "provider maintenance",
  });

  it("suppresses firing inside a silence while alert state still advances", () => {
    const lifecycle = advanceAlertState("ok", evidence());
    expect(lifecycle.state).toBe("firing"); // state is never silenced
    const plan = planNotifications([transition("ok", "firing", T0 + 10 * MIN)], {}, {
      silences: [maintenance],
    });
    expect(plan.counts).toEqual({ delivered: 0, suppressed: 1, silenced: 1 });
    expect(plan.suppressed[0]).toEqual({
      scope: "global",
      kind: "firing",
      at: T0 + 10 * MIN,
      reason: "silence",
      silenceId: "maint-billing",
      silenceEndsAt: T0 + 60 * MIN,
      retryAfterMs: 50 * MIN,
    });
    expect(plan.state.global).toEqual({
      lastNotifiedAt: {},
      delivered: 0,
      suppressed: 1,
      silenced: 1,
    });
  });

  it("delivers at exactly the silence expiry, with no phantom cooldown", () => {
    const plan = planNotifications(
      [
        transition("ok", "firing", T0 + 59 * MIN),
        transition("firing", "firing", T0 + 60 * MIN),
      ],
      {},
      { silences: [maintenance], cooldownMs: 30 * MIN },
    );
    expect(plan.notifications.map((n) => n.at)).toEqual([T0 + 60 * MIN]);
    expect(plan.counts).toEqual({ delivered: 1, suppressed: 1, silenced: 1 });
  });

  it("does not suppress a scope the silence does not match", () => {
    const billing = "https://hooks.acme.example/billing";
    const plan = planNotifications([transition("ok", "firing", T0 + MIN, billing)], {}, {
      silences: [maintenance],
    });
    expect(plan.counts).toEqual({ delivered: 1, suppressed: 0, silenced: 0 });
  });

  it("distinguishes silence suppression from cooldown suppression", () => {
    const plan = planNotifications(
      [
        transition("ok", "firing", T0 - 10 * MIN), // delivered, starts cooldown
        transition("firing", "firing", T0 + 5 * MIN), // both gates apply: silence wins
        transition("firing", "firing", T0 + 65 * MIN), // silence over, cooldown over
      ],
      {},
      { silences: [maintenance], cooldownMs: 30 * MIN },
    );
    expect(plan.suppressed.map((s) => s.reason)).toEqual(["silence"]);
    expect(plan.notifications).toHaveLength(2);
    const cooldownOnly = planNotifications(
      [transition("ok", "firing", T0), transition("firing", "firing", T0 + 5 * MIN)],
      {},
      { cooldownMs: 30 * MIN },
    );
    expect(cooldownOnly.suppressed[0].reason).toBe("cooldown");
    expect(cooldownOnly.counts.silenced).toBe(0);
  });

  it("suppresses escalated too, and resolved by default while closing the episode", () => {
    const plan = planNotifications(
      [
        transition("ok", "firing", T0 - 40 * MIN),
        transition("firing", "escalated", T0 + 5 * MIN),
        transition("escalated", "resolved", T0 + 10 * MIN),
        transition("resolved", "firing", T0 + 65 * MIN),
      ],
      {},
      { silences: [maintenance], cooldownMs: 30 * MIN },
    );
    expect(plan.notifications.map((n) => n.kind)).toEqual(["firing", "firing"]);
    expect(plan.suppressed.map((s) => [s.kind, s.reason])).toEqual([
      ["escalated", "silence"],
      ["resolved", "silence"],
    ]);
    expect(plan.counts.silenced).toBe(2);
  });

  it("delivers resolved mid-silence when silenceResolved is false", () => {
    const plan = planNotifications(
      [
        transition("ok", "firing", T0 + 5 * MIN),
        transition("firing", "resolved", T0 + 10 * MIN),
      ],
      {},
      { silences: [maintenance], silenceResolved: false },
    );
    expect(plan.notifications.map((n) => n.kind)).toEqual(["resolved"]);
    expect(plan.counts).toEqual({ delivered: 1, suppressed: 1, silenced: 1 });
  });

  it("matches by alert name and labels when the silence declares them", () => {
    const labelled = createSilence({
      id: "payments-team",
      matcher: { alertNames: ["slo-burn-rate"], labels: { team: "payments" } },
      startsAt: T0,
      endsAt: T0 + 60 * MIN,
      createdBy: "on-call",
      reason: "payments deploy freeze",
    });
    const withLabels = transition("ok", "firing", T0 + MIN);
    withLabels.labels = { team: "payments" };
    const otherTeam = transition("ok", "firing", T0 + 2 * MIN);
    otherTeam.labels = { team: "growth" };
    const plan = planNotifications([withLabels, otherTeam], {}, { silences: [labelled] });
    expect(plan.counts).toEqual({ delivered: 1, suppressed: 1, silenced: 1 });
    expect(plan.notifications[0].at).toBe(T0 + 2 * MIN);
  });

  it("attributes maintenance-window suppressions and summarises the window", () => {
    const { window, silences } = createMaintenanceWindow({
      id: "maint-night",
      startsAt: T0,
      endsAt: T0 + 120 * MIN,
      createdBy: "on-call",
      reason: "database upgrade",
    });
    const transitions = [
      transition("ok", "firing", T0 + 10 * MIN),
      transition("firing", "escalated", T0 + 20 * MIN),
      transition("escalated", "resolved", T0 + 90 * MIN),
      transition("resolved", "firing", T0 + 130 * MIN),
    ];
    const plan = planNotifications(transitions, {}, { silences });
    expect(plan.suppressed.every((s) => s.maintenanceWindowId === "maint-night")).toBe(true);
    const summary = summarizeMaintenanceWindow(window, transitions, plan);
    expect(summary).toEqual({
      windowId: "maint-night",
      startsAt: T0,
      endsAt: T0 + 120 * MIN,
      transitionsInWindow: 3,
      firingTransitions: 1,
      escalatedTransitions: 1,
      resolvedTransitions: 1,
      scopesAffected: ["global"],
      silencedNotifications: 3,
      deliveredInWindow: 0,
    });
    // After the window the same alert pages again: auto-release.
    expect(plan.notifications.map((n) => n.at)).toEqual([T0 + 130 * MIN]);
  });

  it("rejects malformed silences instead of silently ignoring them", () => {
    expect(() =>
      planNotifications([], {}, {
        silences: [{ ...maintenance, endsAt: maintenance.startsAt }],
      }),
    ).toThrow(/endsAt/);
    expect(() =>
      planNotifications([], {}, { silences: [maintenance, maintenance] }),
    ).toThrow(/duplicate silence id/);
  });

  it("reads prior state written before silences existed", () => {
    const legacy = {
      global: { lastNotifiedAt: { firing: T0 }, delivered: 1, suppressed: 0 },
    } as never;
    const plan = planNotifications([transition("firing", "firing", T0 + 40 * MIN)], legacy);
    expect(plan.counts.delivered).toBe(1);
    expect(plan.state.global.silenced).toBe(0);
  });
});

describe("silenced resolved episode reset", () => {
  it("a silenced resolved resets clocks so a refire at expiry pages inside the old cooldown", () => {
    const short = createSilence({
      id: "short-window",
      matcher: { scopes: ["global"] },
      startsAt: T0,
      endsAt: T0 + 10 * MIN,
      createdBy: "on-call",
      reason: "brief maintenance",
    });
    const plan = planNotifications(
      [
        transition("ok", "firing", T0 - 5 * MIN),
        transition("firing", "resolved", T0 + 5 * MIN),
        transition("resolved", "firing", T0 + 10 * MIN),
      ],
      {},
      { silences: [short], cooldownMs: 30 * MIN },
    );
    // Without the reset, the refire would be cooldown-suppressed
    // (15m since the firing page, inside the 30m cooldown).
    expect(plan.notifications.map((n) => n.kind)).toEqual(["firing", "firing"]);
    expect(plan.suppressed.map((s) => s.reason)).toEqual(["silence"]);
  });
});
