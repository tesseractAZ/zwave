/**
 * A NODE-DOWN WAITS FOR AUTO-PING'S FIRST REVIVE ATTEMPT (v0.80.1) before it
 * counts in `binary_sensor.zwave_tui_degraded`. node-down is raised after 5
 * minutes Dead and auto-ping's first ping goes out after its own dwell (10
 * minutes by default), so a Dead flag that the first ping clears set the
 * alarm for those minutes while auto-ping logged that no human was needed (on
 * the reference mesh, 5 to 6 minutes for one node flagged Dead by the morning
 * commands and revived by the first ping). Only the alarm and its reason wait;
 * the symptom count does not.
 *
 * ONE PLACE, ONE PHASE. Both surfaces that report `degraded` — the Home
 * Assistant publisher and `/api/health` — build it with haStates buildStates,
 * a pure function each calls on its own schedule. A latch updated from those
 * calls would depend on which surface asked when, and a GET would change
 * state. So the engine owns one hold and judges it once per engine tick, from
 * that tick's symptom list and the auto-ping snapshot read on the same tick
 * (zwaveData runEngine), and both surfaces read the result.
 */

import type { Symptom } from './symptoms';
import { ANSWER_GRACE_MS, AUTO_PING_TICK_MS, type AutoPingSnapshot } from './autoPing';

/** How long past auto-ping's dwell (`afterMs`) a node-down may be held,
 *  measured from the node-down's own start: the answer grace and two ticks.
 *  An episode auto-ping restarts (a node reading Unknown across a driver
 *  restart ends one) cannot hold an old node-down past it. */
export const NODE_DOWN_HOLD_PAST_DWELL_MS = ANSWER_GRACE_MS + 2 * AUTO_PING_TICK_MS;

/**
 * Whether the alarm may hold node-down `s` now: auto-ping is running (not
 * suppressed or paused) and tracks the node in a dead episode it has not given
 * up on, no launch to the node has failed, the first attempt is not yet made
 * or its ping is still out, and the node-down has not outlasted auto-ping's
 * dwell by more than NODE_DOWN_HOLD_PAST_DWELL_MS. The caller passes only
 * node-downs (createNodeDownHold).
 */
export function firstAttemptPending(s: Symptom, ap: AutoPingSnapshot | null, now: number): boolean {
  return ap != null && ap.suppressed === 'none' &&
    now - s.sinceMs <= ap.config.afterMs + NODE_DOWN_HOLD_PAST_DWELL_MS &&
    ap.nodes.some((n) => n.nodeId === s.nodeId && n.deadSinceMs != null && !n.gaveUp && !n.launchGaveUp &&
      n.launchFailures === 0 && (n.attempts === 0 || n.firstPingOut));
}

export interface NodeDownHold {
  /** Judge one engine tick: the node ids whose node-down the alarm holds. */
  judge(symptoms: readonly Symptom[], ap: AutoPingSnapshot | null, now: number): number[];
}

/**
 * The hold with its latch. A node-down that has counted in the alarm keeps
 * counting until it ends, so a hold condition that returns (a pause lifted
 * during the first attempt, an episode auto-ping restarts) cannot withdraw an
 * alarm already raised. Keyed by node and the node-down's own start
 * (`sinceMs`), so a new node-down on the same node starts unlatched. In memory
 * only; after an add-on restart a raised node-down counts at the engine's first
 * tick, since the restarted runner tracks no node before its own first tick
 * and is then in its boot window.
 *
 * A node-down lasts while the engine holds its dwell (v0.82.0): `dwells` gives
 * them, nodeId → start. The engine does not judge a node off the roster, so
 * its node-down is missing from that tick's symptoms though it has not ended,
 * and the latch went with it: off the roster for one tick, and the node-down
 * was held again when the node came back. Its dwell ends when the node reads
 * Alive, Awake or Asleep, and goes at its eviction, a device swap and a
 * home-id change.
 */
export function createNodeDownHold(dwells: () => ReadonlyMap<number, number> = () => new Map()): NodeDownHold {
  /** nodeId → the start (`sinceMs`) of the node-down that has counted. */
  const counted = new Map<number, number>();
  return {
    judge(symptoms, ap, now): number[] {
      const live = new Map<number, number>();
      const held: number[] = [];
      for (const s of symptoms) {
        if (s.kind !== 'node-down' || s.nodeId == null) continue;
        live.set(s.nodeId, s.sinceMs);
        if (counted.get(s.nodeId) === s.sinceMs) continue;
        if (firstAttemptPending(s, ap, now)) held.push(s.nodeId);
        else counted.set(s.nodeId, s.sinceMs);
      }
      for (const [id, since] of dwells()) live.set(id, since);
      for (const [id, since] of counted) if (live.get(id) !== since) counted.delete(id);
      return held;
    },
  };
}
