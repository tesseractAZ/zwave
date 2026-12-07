/**
 * Composite RF health model for a single Z-Wave node.
 *
 * `scoreNode(node, noiseFloor)` maps one {@link NodeSnapshot} to a
 * {@link HealthResult}: a 0..100 score, an A..F grade, a
 * discrete `state`, and a set of single-char `flags`. It is a pure function —
 * the render loop calls it every frame via `DataProvider.scoreFor()`, so it
 * must never throw and must be robust to null/partial statistics.
 *
 * DESIGN (merged from the mesh + ops TUI designs):
 *
 *   Hard gates (evaluated first, before any lane math):
 *     • DEAD   → score 0 (the node is unreachable; nothing else matters).
 *     • UNKNOWN status OR missing stats → score capped at 15, state 'unknown'.
 *     • ASLEEP within its wake interval is NOT penalised — a sleeping FLiRS /
 *       battery node is *supposed* to be unreachable, so its Reachability lane
 *       is credited in full.
 *
 *   Weighted RF lanes (each earns 0..1 of its weight; sum = 100):
 *     • Reachability 30%  — lastSeen staleness vs an expected freshness window.
 *     • Signal       25%  — (RSSI − noiseFloor) SNR margin. W flag < 7 dB.
 *     • Route        20%  — hop count / data rate / rtt / routeFailedBetween.
 *     • Response Reliability 20% — timeoutResponse / commandsTX. F flag > 15%.
 *     • Interview     5%  — node fully interviewed (`ready`). I flag if not.
 *
 *   ★ Why `timeoutResponse`, not `commandsDroppedTX` (RESEARCH.md §0): the drop
 *     counter does NOT track RF ACK failures — when a listening node stops
 *     acknowledging, the driver retries then marks it DEAD (handled by the DEAD
 *     gate), and `commandsDroppedTX` stays 0. That near-silence was reproduced
 *     against zwave-js@15.25.3 (NoAck, controller-cannot-send, and Get-timeout
 *     each incremented it in none of the cases). It only ticks on a NOK transmit
 *     report fed back through the message generator, and can false-positive on a
 *     premature-response abort that actually succeeded — on zwave-js 15.27.1
 *     (source reading, not reproduced) only one triggered by the node's S0 nonce
 *     report or S2 SOS nonce report; a Get's report or a Supervision Report
 *     beating the ACK aborts the transaction before either send counter moves
 *     (RESEARCH.md §2.2). Any nonzero value is weak evidence at most. So it is
 *     near-silent for the failure it appears to name and noisy otherwise. The
 *     real, node-stays-Alive degradation signal is `timeoutResponse`: the node
 *     MAC-ACKed a reply-expecting command (a Get, a supervised Set, or a secure
 *     send's nonce Get), so the RF link up to the ACK works, but the expected
 *     report never arrived — a return-path / responsiveness problem. The raw
 *     `commandsDroppedTX`/`commandsDroppedRX` counts are still shown on the
 *     Detail TRAFFIC row as honest context, just never folded into the score.
 *     (The hard RF-failure event — Alive↔Dead flapping — is the symptom
 *     engine's `dead-flap` detector; the SCORE still does not fold it in, and
 *     here a currently-DEAD node is the D gate.)
 *
 *   Long-Range (nodeId ≥ 256) nodes talk *directly* to the controller in a
 *   star — mesh routing is meaningless — so the 20% Route weight is
 *   redistributed evenly into Signal (→35%) and TX Reliability (→30%).
 *
 *   RSSI sentinels 127 / 126 / 125 (not-available / saturated / no-signal) are
 *   excluded from the margin math rather than treated as real dBm.
 *
 *   Battery is a SEPARATE, ADVISORY lane: a low battery raises a B flag but is
 *   NEVER folded into the RF score — a healthy radio on a dying cell is still a
 *   healthy radio, and conflating the two hides both problems.
 *
 * Flags are single chars, rendered in the Overview table:
 *   D dead · S stale (reachability) · W weak signal · F flaky (response timeouts) ·
 *   R route failed · I interview incomplete · B battery low.
 */

import { NodeStatus, type NodeSnapshot, type NodeStats, type HealthResult } from '../types';

// ── Tunables ────────────────────────────────────────────────────────────────

/** RSSI values the driver uses as sentinels, not real dBm (excluded from math). */
const RSSI_SENTINELS = new Set([125, 126, 127]);

/** Fallback background-RSSI when the caller can't supply a real noise floor. */
/** Fallback noise floor (dBm) when the controller reports no background RSSI.
 *  Shared with dataProvider so the scorer's margin math and the displayed noise
 *  agree on one value. */
export const DEFAULT_NOISE_FLOOR = -95;

/** SNR margin (dB) below which the Signal lane raises the W flag. */
/**
 * SNR margin below which a node raises the `W` (weak signal) flag.
 *
 * EXPORTED because bands.ts derives its red cut from it: a red margin on any
 * screen must mean the same node carries a W flag. They were independent
 * numbers (7 here, 10 there) and drifted, so 7-9 dB rendered red while the
 * health model called it fine.
 */
export const WEAK_MARGIN_DB = 7;

/** Margin window mapped onto [0,1]. The W threshold (7 dB) lands at the midpoint. */
const SIGNAL_MARGIN_LO = 0;
const SIGNAL_MARGIN_HI = 14;

/** Response-timeout fraction above which the F (flaky) flag fires. */
const TX_ERR_THRESHOLD = 0.15;
/**
 * Minimum DENOMINATOR for the response-reliability rate.
 *
 * The driver's counters RESET on restart, so a 1–6 tx denominator is routine,
 * not exotic — and without a floor one timeout out of two sends read 50%,
 * raised the F flag, set state 'flaky', and OUTRANKED a node failing 4% of
 * 30,000 sends on a worst-first roster. The evidence for the thin node is one
 * packet; the evidence against the busy one is twelve hundred.
 *
 * A hard sample floor (ignore nodes below N) was rejected: it silences 19
 * timeouts out of 19 tx, which is decisive, and it docks a clean quiet node for
 * being quiet. Flooring the DENOMINATOR instead keeps the rate monotone in
 * evidence — 1-of-2 reads 5%, 19-of-19 still reads 95% — so a verdict only ever
 * strengthens as samples arrive (v0.54.0).
 */
export const MIN_TX_FOR_RATE = 20;

/** Response-timeout fraction that scores the reliability lane to zero. */
const TX_ERR_FLOOR = 0.3;

/** Battery percent at/under which the advisory B flag fires. */
const BATTERY_LOW_PCT = 25;

/** Reachability freshness window (ms): full credit up to FRESH, zero by STALE. */
const REACH_FRESH_MS = 30 * 60_000; // 30 min → still fresh
const REACH_STALE_MS = 6 * 60 * 60_000; // 6 h → fully stale
/** Age past which the S (stale) flag fires. */
const STALE_FLAG_MS = 2 * 60 * 60_000; // 2 h

/** Round-trip window (ms) mapped onto the route lane. */
const RTT_LO_MS = 100;
const RTT_HI_MS = 1000;

/** UNKNOWN hard-gate score ceiling. */
const UNKNOWN_SCORE_CAP = 15;

/** LR (nodeId ≥ 256) threshold. */
const LR_NODE_ID = 256;

/** Documented render order for the flag column. */
const FLAG_ORDER = ['D', 'S', 'W', 'F', 'R', 'L', 'I', 'B', 'U'] as const;

/**
 * Response-timeout rate (%) — the ONE definition shared by the Overview TMO
 * column and the Detail 'Timeouts' row so the same node never shows two figures.
 * It is `timeoutResponse / commandsTX`: the fraction of successfully-sent
 * commands that were reply-expecting traffic (a Get, a supervised Set, or a
 * secure send's nonce Get) whose reply never came back while the node stayed
 * reachable. `commandsDroppedTX` is deliberately EXCLUDED — it does not measure
 * RF loss and is noisy (RESEARCH.md §0). null when the node has sent nothing yet.
 *
 * Denominator caveat: `timeoutResponse` accrues only for that reply-expecting
 * traffic while `commandsTX` counts all successful sends, so for a node whose
 * traffic is mostly unsupervised Sets that need no nonce this rate is a
 * conservative under-estimate of its true reply-failure rate — an honest floor,
 * never an over-statement.
 */
export function responseTimeoutPct(stats: NodeStats): number | null {
  const tx = stats.commandsTX;
  if (tx <= 0) return null;
  const timeouts = Math.min(stats.timeoutResponse, tx);
  // Same floored denominator the SCORE uses (v0.54.0) — the displayed rate and
  // the graded one must not be two different numbers about the same node.
  return Math.min(100, (timeouts / Math.max(tx, MIN_TX_FOR_RATE)) * 100);
}

// ── Small numeric helpers ────────────────────────────────────────────────────

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Linear ramp: `lo` → 0, `hi` → 1, clamped to [0,1]. Robust to lo === hi. */
function linstep(x: number, lo: number, hi: number): number {
  if (!(hi > lo)) return x >= hi ? 1 : 0;
  return clamp((x - lo) / (hi - lo), 0, 1);
}

function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/**
 * A received-signal reading in real dBm, or null when the driver supplied none.
 *
 * THE CANONICAL TEST — every screen, sort key and statistic goes through this.
 *
 * Received signal strength on this radio is always NEGATIVE. The driver marks
 * "no reading" with reserved POSITIVE values, and the documented set
 * (127 not-available / 126 receiver-saturated / 125 no-signal) is not the whole
 * story: a live probe of the mesh on 2026-08-02 found `repeaterRSSI` entries of
 * plain `0` on two hops, amid real readings clustered between -68 and -86.
 * Every call site that enumerated the reserved values let that 0 through, and
 * it rendered as a +100 dB margin — the strongest link on the mesh — on a row
 * whose genuine hops read +14 to +32.
 *
 * Enumerating markers can only ever be as current as the last driver release.
 * The domain rule cannot go stale, so the test is the RULE: a reading is a
 * finite negative number. `RSSI_SENTINELS` is kept below purely as documentation
 * of the named cases.
 */
export function rssiReading(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v < 0 ? v : null;
}

/** The lowest background-noise value that is a measurement (v0.75.2). zwave-js
 *  stands -128 dBm in for "no signal detected" (averageRSSI), and its EMA mixes
 *  that stand-in into the readings around it; a real 900 MHz floor sits far
 *  above this line (the reference controller reads -105 to -94 dBm). */
export const NOISE_FLOOR_MIN_DBM = -120;

/**
 * A background-RSSI channel value that is a noise-floor READING (v0.75.2):
 * finite, negative — 0 is the driver's "no value yet" seed and its stand-in for
 * a saturated receiver — and above NOISE_FLOOR_MIN_DBM.
 *
 * THE rule. The screens' floor and their "measured" tags, the health score,
 * the detectors' margins, the Interference floor and the persisted trend all
 * take their floor from `medianNoiseFloor` below. Before v0.75.2 three of them
 * kept -128 while two dropped it, so with every channel at "no signal detected"
 * the screens showed `-128 dBm (measured)`, the health score used -95, and the
 * weak-signal detector called its -95 fallback "measured".
 */
export function noiseReading(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v < 0 && v > NOISE_FLOOR_MIN_DBM ? v : null;
}

/** The representative noise floor: the median of the noise readings in the
 *  LEADING contiguous run of channels (a null ends the run — the driver's own
 *  convention for absent trailing channels), or null when there is none.
 *
 *  A channel 2 identical to channel 1 is counted once (v0.80.3). The reference
 *  controller reports channel 2 as a copy of channel 1 on every sample, and
 *  counted twice that one reading held the median of four: with channel 0 at
 *  -90, channels 1 and 2 at -102 and channel 3 at -94 the floor read -98,
 *  "clean", where the three channels read -94, "elevated". Only that pair is
 *  merged: two other channels that read the same are two readings. */
export function medianNoiseFloor(channels: readonly (number | null | undefined)[]): number | null {
  const v: number[] = [];
  for (let i = 0; i < channels.length; i++) {
    const ch = channels[i];
    if (ch == null) break;
    if (i === 2 && ch === channels[1]) continue;
    const r = noiseReading(ch);
    if (r != null) v.push(r);
  }
  if (v.length === 0) return null;
  v.sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

function validRssi(v: number | null | undefined): number | null {
  return rssiReading(v);
}

/** A..F grade band from a 0..100 score. */
function gradeFor(score: number): string {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 55) return 'D';
  return 'F';
}

/** Sort raw flags into the documented render order and drop dupes. */
function orderFlags(flags: Set<string>): string[] {
  const out: string[] = [];
  for (const f of FLAG_ORDER) if (flags.has(f)) out.push(f);
  return out;
}

// ── Scorer ───────────────────────────────────────────────────────────────────

/**
 * Score one node's RF health. Pure and total — never throws; a missing/partial
 * stats object degrades to state 'unknown' with a sensible low score rather
 * than an exception.
 */
export function scoreNode(node: NodeSnapshot, noiseFloor: number): HealthResult {
  const stats = node.stats;

  // Battery is advisory and lane-independent — compute once, append to any state.
  const batteryLow =
    node.battery != null &&
    (node.battery.level <= BATTERY_LOW_PCT || node.battery.isLow === true);
  // Firmware-update-available is likewise advisory: it flags maintenance, never
  // a fault, so like 'B' it appends to any state WITHOUT changing the score.
  const updateAvail = node.firmware?.updateAvailable === true;

  // ── Gate 1: DEAD → 0. Nothing else is meaningful once the node is unreachable.
  if (node.status === NodeStatus.Dead) {
    const flags = new Set<string>(['D']);
    if (batteryLow) flags.add('B');
    if (updateAvail) flags.add('U');
    return { score: 0, grade: 'F', state: 'dead', flags: orderFlags(flags) };
  }

  // ── Gate 2a: NO MEASUREMENTS YET → we simply don't know (state 'unknown').
  //
  // The old guard was `!stats`, which the type system makes unreachable: the
  // data layer always substitutes emptyStats() (a real object of zeros), so a
  // never-contacted Alive node fell straight through the neutral lanes to a
  // fabricated 84/B "ok" with "RF health nominal" (v0.26 assessment fix). The
  // honest gate is the never-measured FINGERPRINT of emptyStats(): no lastSeen
  // and zero traffic in either direction. A node that has actually communicated
  // has a lastSeen or non-zero counters and is scored normally below. This is
  // reachable in production briefly on every boot before the first stats
  // replay, and permanently for a roster node with no HA device entry.
  // ── Controller (node 1) FIRST. Its health lives on the Controller screen, not
  // here: it has no upstream link or route to score, so a live controller is
  // simply OK. This MUST precede the never-measured gate below — node 1 is
  // deliberately excluded from per-node statistics subscriptions, so it always
  // carries emptyStats() and matches the never-measured fingerprint exactly.
  // Ordered the other way (v0.26, caught in review) every mesh's controller
  // graded F/unknown on the roster.
  if (node.isController && (node.status === NodeStatus.Alive || node.status === NodeStatus.Awake)) {
    const flags = new Set<string>();
    if (batteryLow) flags.add('B'); // controllers are mains-powered, but stay honest
    if (updateAvail) flags.add('U');
    return { score: 100, grade: 'A', state: 'ok', flags: orderFlags(flags) };
  }

  // "Never measured" must mean NO evidence of contact of any kind: zero
  // traffic AND no cached RF reading. A node can carry a real rssi/rtt/route
  // from the driver's stats cache while its counters read zero (the counters
  // reset on driver restart; the readings survive) — that node HAS been
  // measured, and gating it to 'unknown' would hide a real weak-signal W.
  const neverMeasured =
    stats.lastSeen == null && stats.commandsTX === 0 && stats.commandsRX === 0 &&
    stats.rssi == null && stats.rtt == null && stats.lwr == null;
  if (!stats || neverMeasured) {
    const flags = new Set<string>();
    if (!node.ready) flags.add('I');
    if (batteryLow) flags.add('B');
    if (updateAvail) flags.add('U');
    const score = 10; // ≤ UNKNOWN_SCORE_CAP by construction
    return {
      score,
      grade: gradeFor(score),
      state: 'unknown',
      flags: orderFlags(flags),
    };
  }

  const isLR = node.isLongRange || node.nodeId >= LR_NODE_ID;
  const isAsleep = node.status === NodeStatus.Asleep;
  const flags = new Set<string>();

  // ── Lane: Reachability (30%).
  // The controller's alive-poll (network_status) is AUTHORITATIVE: an Alive/Awake
  // node is reachable and earns full credit — regardless of how long ago we last
  // received detailed STATISTICS (those push only on node activity, so a
  // quiet-but-alive mains node must NOT decay into a false 'S' stale flag).
  // The lastSeen-age decay + S flag are reserved for a node NOT confirmed alive.
  const aliveNow = node.status === NodeStatus.Alive || node.status === NodeStatus.Awake;
  let reachFrac: number;
  if (isAsleep || aliveNow) {
    reachFrac = 1;
  } else if (stats.lastSeen == null) {
    reachFrac = 0.5;
  } else {
    const age = Math.max(0, Date.now() - stats.lastSeen);
    reachFrac =
      age <= REACH_FRESH_MS
        ? 1
        : clamp((REACH_STALE_MS - age) / (REACH_STALE_MS - REACH_FRESH_MS), 0, 1);
    if (age > STALE_FLAG_MS) flags.add('S');
  }

  // ── Lane: Signal (25%, 35% for LR) — SNR margin over the live noise floor.
  // ROUTED-NODE BRANCH (RESEARCH §1.3, design review): NodeStatistics.rssi is
  // fed exclusively from the ACK's RSSI as measured at the CONTROLLER — for a
  // routed node that ACK's final hop is repeater→controller, so the value
  // describes the LAST HOP, not the end device. Scoring the device's "signal"
  // from it (or raising W) would be confidently wrong; score neutral instead.
  const nf = noiseReading(noiseFloor) ?? DEFAULT_NOISE_FLOOR;
  const routed = !isLR && (stats.lwr?.repeaters?.length ?? 0) > 0;
  const rssi = validRssi(stats.rssi) ?? validRssi(stats.lwr?.rssi ?? null);
  // HOW MUCH OF THIS SCORE IS ASSUMED (v0.61.0). Signal (25%) and Route (20%)
  // both fall back to a NEUTRAL 0.7 when there is nothing to measure — so up to
  // 45% of a grade could be credited from an assumption, and the composite
  // discarded every lane contribution, leaving nothing on any screen to say so.
  // A `B` built half out of defaults and a `B` built out of measurements are
  // different claims about a device.
  const assumedLanes: string[] = [];
  let signalFrac: number;
  if (rssi == null || routed) {
    assumedLanes.push('signal');
    signalFrac = 0.7; // no usable RSSI, or routed (last-hop RSSI): neutral, no W
  } else {
    const margin = rssi - nf;
    signalFrac = linstep(margin, SIGNAL_MARGIN_LO, SIGNAL_MARGIN_HI);
    if (margin < WEAK_MARGIN_DB) flags.add('W');
  }

  // ── Lane: Route (20%; folded away for LR star nodes).
  // hop count + data rate + rtt, hard-docked when a route failed between two nodes.
  let routeFrac = 0;
  if (!isLR) {
    const lwr = stats.lwr;
    if (!lwr) {
      assumedLanes.push('route');
      routeFrac = 0.7; // no route info yet: neutral
    } else {
      const hops = Array.isArray(lwr.repeaters) ? lwr.repeaters.length : 0;
      const hopFrac = clamp(1 - hops * 0.2, 0.2, 1); // direct → 1, each hop −0.2
      const rate = lwr.protocolDataRate;
      const rateFrac =
        rate === 3 || rate === 4 ? 1 : rate === 2 ? 0.6 : rate === 1 ? 0.3 : 0.7;
      const rttFrac = stats.rtt == null ? 0.7 : 1 - linstep(stats.rtt, RTT_LO_MS, RTT_HI_MS);
      let base = mean([hopFrac, rateFrac, rttFrac]);
      const failed =
        lwr.routeFailedBetween != null || stats.nlwr?.routeFailedBetween != null;
      if (failed) {
        base *= 0.4;
        flags.add('R');
      }
      routeFrac = base;
    }
  }

  // Latency advisory: a sustained multi-second round-trip is worth surfacing
  // even when the weighted route lane alone can't drop the grade.
  if (stats.rtt != null && stats.rtt > RTT_HI_MS) flags.add('L');

  // ── Lane: Response Reliability (20%, 30% for LR) — response timeouts over sent.
  // Uses timeoutResponse ONLY, not commandsDroppedTX (RESEARCH.md §0): the drop
  // counter is near-silent for RF failures (they mark the node DEAD → handled by
  // the DEAD gate) and noisy otherwise, so folding it in would both miss real
  // trouble and false-alarm on premature-response aborts that actually succeeded
  // (on zwave-js 15.27.1 only those triggered by an S0 nonce report or S2 SOS
  // nonce report).
  let txFrac: number;
  let flaky = false;
  if (stats.commandsTX <= 0) {
    txFrac = 0.85; // nothing sent yet: give the benefit of the doubt, no flag
  } else {
    const errRate = stats.timeoutResponse / Math.max(stats.commandsTX, MIN_TX_FOR_RATE);
    txFrac = 1 - linstep(errRate, 0, TX_ERR_FLOOR);
    if (errRate > TX_ERR_THRESHOLD) {
      flags.add('F');
      flaky = true;
    }
  }

  // ── Lane: Interview (5%) — is the node fully interviewed?
  const interviewFrac = node.ready ? 1 : 0;
  if (!node.ready) flags.add('I');

  // ── Battery + firmware (advisory) — never folded into the RF score.
  if (batteryLow) flags.add('B');
  if (updateAvail) flags.add('U');

  // ── Weighted composite. LR redistributes the Route weight into Signal + TX.
  const w = isLR
    ? { reach: 0.3, signal: 0.35, route: 0, tx: 0.3, interview: 0.05 }
    : { reach: 0.3, signal: 0.25, route: 0.2, tx: 0.2, interview: 0.05 };

  let score = Math.round(
    100 *
      (reachFrac * w.reach +
        signalFrac * w.signal +
        routeFrac * w.route +
        txFrac * w.tx +
        interviewFrac * w.interview),
  );
  score = clamp(score, 0, 100);

  // The share of the WEIGHT (not of the score) standing on a neutral default.
  const assumedFrac = assumedLanes.reduce(
    (acc, lane) => acc + (lane === 'signal' ? w.signal : lane === 'route' ? w.route : 0), 0);
  const assumedPct = Math.round(assumedFrac * 100);

  // ── Gate 2b: UNKNOWN status caps the score regardless of the lanes.
  if (node.status === NodeStatus.Unknown) score = Math.min(score, UNKNOWN_SCORE_CAP);

  // ── State (first match wins). Problems outrank the benign 'asleep' descriptor,
  // but 'asleep' still outranks a merely-weak last-known signal.
  const weak = flags.has('W');
  let state: HealthResult['state'];
  if (node.status === NodeStatus.Unknown) state = 'unknown';
  else if (flaky) state = 'flaky';
  else if (isAsleep) state = 'asleep';
  else if (weak) state = 'weak';
  else state = 'ok';

  return {
    score,
    grade: gradeFor(score),
    state,
    flags: orderFlags(flags),
    assumedPct,
    assumedLanes,
  };
}
