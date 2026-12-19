import { validateSnapshot, type DeliveryStatsSnapshot } from "../lib/stats";
import incidentJson from "./delivery-stats.json";

/**
 * The bundled incident fixture, validated at load: a malformed
 * fixture fails loudly here instead of rendering wrong numbers.
 * The scenario: `orders` is healthy, `alerts` is flaky but
 * recovering, and `billing` has answered 5xx continuously since
 * 09:38 UTC — two of its event pairs already exhausted their
 * retry budget into the dead letter.
 */
export const incidentSnapshot: DeliveryStatsSnapshot = validateSnapshot(incidentJson);

/** The no-traffic state: a valid snapshot with nothing in it. */
export const emptySnapshot: DeliveryStatsSnapshot = validateSnapshot({
  generatedAt: "2026-12-19T14:00:00.000Z",
  maxAttempts: 3,
  outbox: { size: 0, pending: 0, deadLettered: 0, totalAttempts: 0 },
  entries: [],
  attempts: [],
});
