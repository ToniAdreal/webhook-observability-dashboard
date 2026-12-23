import { describe, expect, it } from "vitest";
import {
  createMaintenanceWindow,
  createSilence,
  isExpiringSoon,
  matchingSilences,
  silenceMatches,
  silenceStatus,
  summarizeMaintenanceWindow,
  validateSilences,
  type AlertSilence,
} from "./silences";

const T0 = Date.parse("2026-12-23T22:00:00.000Z");
const MIN = 60_000;

function silence(overrides: Partial<AlertSilence> = {}): AlertSilence {
  return createSilence({
    id: "maint-1",
    matcher: { scopes: ["global"] },
    startsAt: T0,
    endsAt: T0 + 60 * MIN,
    createdBy: "on-call",
    reason: "database upgrade",
    ...overrides,
  });
}

describe("silence lifecycle", () => {
  it("is scheduled before start, active on [startsAt, endsAt), expired at exactly endsAt", () => {
    const s = silence();
    expect(silenceStatus(s, T0 - 1)).toBe("scheduled");
    expect(silenceStatus(s, T0)).toBe("active");
    expect(silenceStatus(s, T0 + 60 * MIN - 1)).toBe("active");
    expect(silenceStatus(s, T0 + 60 * MIN)).toBe("expired");
  });

  it("flags expiring-soon only while active and inside the horizon", () => {
    const s = silence();
    expect(isExpiringSoon(s, T0 + 45 * MIN, 30 * MIN)).toBe(true);
    expect(isExpiringSoon(s, T0 + 10 * MIN, 30 * MIN)).toBe(false);
    expect(isExpiringSoon(s, T0 + 60 * MIN, 30 * MIN)).toBe(false);
    expect(() => isExpiringSoon(s, T0, -1)).toThrow(/withinMs/);
  });
});

describe("silence matching", () => {
  it("matches scope, wildcard, and unconfigured dimensions", () => {
    const target = { scope: "global", kind: "firing" as const, at: T0 + MIN };
    expect(silenceMatches(silence(), target)).toBe(true);
    expect(silenceMatches(silence(), { ...target, scope: "https://hooks.example/x" })).toBe(false);
    expect(silenceMatches(silence({ matcher: { scopes: ["*"] } }), { ...target, scope: "any" })).toBe(true);
    expect(silenceMatches(silence({ matcher: {} }), { ...target, scope: "any" })).toBe(true);
    expect(silenceMatches(silence(), { ...target, at: T0 + 60 * MIN })).toBe(false);
  });

  it("requires every configured dimension: name, kind, and labels", () => {
    const s = silence({
      matcher: {
        alertNames: ["slo-burn-rate"],
        kinds: ["firing", "escalated"],
        labels: { team: "payments", severity: "page" },
      },
    });
    const base = {
      scope: "global",
      kind: "firing" as const,
      at: T0 + MIN,
      labels: { team: "payments", severity: "page" },
    };
    expect(silenceMatches(s, base)).toBe(true); // default alert name applies
    expect(silenceMatches(s, { ...base, alertName: "other-alert" })).toBe(false);
    expect(silenceMatches(s, { ...base, kind: "resolved" })).toBe(false);
    expect(silenceMatches(s, { ...base, labels: { team: "payments" } })).toBe(false);
    expect(silenceMatches(s, { ...base, labels: undefined })).toBe(false);
  });

  it("returns all matching silences in declaration order", () => {
    const a = silence({ id: "a" });
    const b = silence({ id: "b", matcher: {} });
    const c = silence({ id: "c", matcher: { scopes: ["elsewhere"] } });
    const matches = matchingSilences([a, b, c], { scope: "global", kind: "firing", at: T0 });
    expect(matches.map((s) => s.id)).toEqual(["a", "b"]);
  });
});

describe("silence validation", () => {
  it("rejects empty identity fields, inverted windows, and bad matchers", () => {
    expect(() => silence({ id: " " })).toThrow(/id/);
    expect(() => silence({ createdBy: "" })).toThrow(/createdBy/);
    expect(() => silence({ reason: "" })).toThrow(/reason/);
    expect(() => silence({ endsAt: T0 })).toThrow(/endsAt/);
    expect(() => silence({ startsAt: Number.NaN })).toThrow(/finite/);
    expect(() => silence({ matcher: { scopes: [] } })).toThrow(/scopes/);
    expect(() => silence({ matcher: { kinds: ["paged" as never] } })).toThrow(/unknown kind/);
    expect(() => silence({ matcher: { labels: {} } })).toThrow(/labels/);
  });

  it("defensively copies the declaration and rejects duplicate ids", () => {
    const scopes = ["global"];
    const s = createSilence({
      id: "copy-check",
      matcher: { scopes },
      startsAt: T0,
      endsAt: T0 + MIN,
      createdBy: "on-call",
      reason: "copy check",
    });
    scopes.push("https://hooks.example/other");
    expect(s.matcher.scopes).toEqual(["global"]);
    expect(() => validateSilences([s, s])).toThrow(/duplicate silence id/);
    expect(validateSilences([s])).toHaveLength(1);
  });
});

describe("maintenance windows", () => {
  it("expands a scope list into one tagged silence per scope", () => {
    const { window, silences } = createMaintenanceWindow({
      id: "maint-night",
      startsAt: T0,
      endsAt: T0 + 120 * MIN,
      createdBy: "on-call",
      reason: "database upgrade",
      scopes: ["global", "https://hooks.acme.example/billing"],
    });
    expect(window.scopes).toEqual(["global", "https://hooks.acme.example/billing"]);
    expect(silences.map((s) => s.id)).toEqual([
      "maint-night:global",
      "maint-night:https://hooks.acme.example/billing",
    ]);
    expect(silences.every((s) => s.maintenanceWindowId === "maint-night")).toBe(true);
    expect(silences.every((s) => s.endsAt === T0 + 120 * MIN)).toBe(true);
  });

  it("without scopes, one all-scopes silence covers everything and auto-expires", () => {
    const { silences } = createMaintenanceWindow({
      id: "maint-all",
      startsAt: T0,
      endsAt: T0 + 30 * MIN,
      createdBy: "on-call",
      reason: "network work",
    });
    expect(silences).toHaveLength(1);
    expect(silenceMatches(silences[0], { scope: "anything", kind: "escalated", at: T0 + MIN })).toBe(true);
    expect(silenceStatus(silences[0], T0 + 30 * MIN)).toBe("expired");
  });

  it("rejects repeated scopes and inverted windows", () => {
    expect(() =>
      createMaintenanceWindow({
        id: "bad",
        startsAt: T0,
        endsAt: T0 + MIN,
        createdBy: "on-call",
        reason: "x",
        scopes: ["global", "global"],
      }),
    ).toThrow(/must not repeat/);
    expect(() =>
      createMaintenanceWindow({
        id: "bad",
        startsAt: T0 + MIN,
        endsAt: T0,
        createdBy: "on-call",
        reason: "x",
      }),
    ).toThrow(/endsAt/);
  });

  it("summarises the window by recomputing from transitions and plan", () => {
    const { window } = createMaintenanceWindow({
      id: "maint-night",
      startsAt: T0,
      endsAt: T0 + 120 * MIN,
      createdBy: "on-call",
      reason: "database upgrade",
    });
    const transitions = [
      { scope: "global", to: "firing", at: T0 - MIN }, // before: excluded
      { scope: "global", to: "firing", at: T0 + 10 * MIN },
      { scope: "https://hooks.acme.example/billing", to: "firing", at: T0 + 20 * MIN },
      { scope: "global", to: "resolved", at: T0 + 119 * MIN },
      { scope: "global", to: "firing", at: T0 + 120 * MIN }, // at end: excluded
    ];
    const summary = summarizeMaintenanceWindow(window, transitions, {
      suppressed: [
        { at: T0 + 10 * MIN, reason: "silence", maintenanceWindowId: "maint-night" },
        { at: T0 + 20 * MIN, reason: "silence", maintenanceWindowId: "maint-night" },
        { at: T0 + 25 * MIN, reason: "cooldown" },
        { at: T0 + 30 * MIN, reason: "silence", maintenanceWindowId: "other-window" },
      ],
      notifications: [{ at: T0 + 40 * MIN }, { at: T0 + 130 * MIN }],
    });
    expect(summary).toEqual({
      windowId: "maint-night",
      startsAt: T0,
      endsAt: T0 + 120 * MIN,
      transitionsInWindow: 3,
      firingTransitions: 2,
      escalatedTransitions: 0,
      resolvedTransitions: 1,
      scopesAffected: ["global", "https://hooks.acme.example/billing"],
      silencedNotifications: 2,
      deliveredInWindow: 1,
    });
  });
});
