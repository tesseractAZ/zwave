/**
 * Persistent per-node EVIDENCE store (M2, rev 2 — post design-review) — the
 * trustworthy time-series substrate the symptom engine and baselines (M3),
 * the outcome learner (M5) and the interference view (M6) read from.
 * DESIGN.md §3.1 is the contract; this file implements it.
 *
 * Two tiers, both first-class:
 *   - FINE ring: one sample / node / tick (default 10 s), ~40 min horizon —
 *     recent-window detectors, the baseline fold (each engine tick folds the
 *     sample it just recorded; baselines.ts persists its own aggregates) and
 *     the outcome after-window verifier.
 *   - COARSE tier: 30-min buckets × 14 days / node — multi-day history for
 *     the screens: INTERFERENCE's diurnal heatmap, measured route stability
 *     (TOPOLOGY's panel, DETAIL's RTT-normal note) and DETAIL's EVIDENCE
 *     section. One detector reads it (missed-replies, v0.82.0); baselines are
 *     not built from it.
 *     Staleness is PER-TIER: the 1 h maxAge kills only the fine ring; coarse
 *     buckets are pruned individually to the horizon. Under boot-grace (host
 *     just booted, no-RTC clock may be pre-NTP) the coarse tier + coverage
 *     metadata still load — only the recency-dependent fine ring is dropped,
 *     so a daily power blip cannot wipe two weeks of coarse history.
 *
 * Counter discipline (RESEARCH.md §0/§1.11 + design review):
 *   - The zwave-js counters are CUMULATIVE SINCE DRIVER START; per-window
 *     rates are deltas between snapshots.
 *   - WHOLE-WINDOW invalidation: if ANY counter moved backwards, ALL deltas
 *     for that sample are null — one driver, one restart, one shared lifetime
 *     (per-field nulling let cross-lifetime deltas masquerade as valid).
 *   - MAX-WINDOW bound: a gap > ~3× the cadence since the previous sample
 *     nulls all deltas — long gaps are not time-attributable.
 *   - PLAUSIBILITY bound: a delta exceeding what Z-Wave's shared ~10–20 msg/s
 *     bandwidth could carry in the window is nulled — the backstop against
 *     fabricated deltas (e.g. a malformed event coerced to 0 turning the next
 *     sample into a full-lifetime delta).
 *   - `null` means "cannot know this window" — absence of evidence, never
 *     evidence of health.
 *
 * Event-derived series (the design review's core catch): Alive↔Dead flaps and
 * route changes are EVENT-ACCUMULATED by the caller (subscribe_node_status +
 * the route-change diff) and drained into each sample as concrete counts —
 * level-sampling the status column misses sub-window flaps by construction.
 * `fresh` marks whether a stats event actually arrived in the window; rssi/rtt
 * are re-sampled driver EMAs and carry information ONLY when fresh
 * (pseudo-replication otherwise collapses MAD to 0 downstream).
 *
 * Integrity: the envelope is bound to the controller homeId (a stick swap
 * while the add-on is stopped must not resurrect another network's evidence
 * under new node ids); reset() clears memory AND immediately rewrites disk.
 * Coverage metadata (recordingSince, per-node firstSeenAt + cumulative counts)
 * survives ring eviction so "no evidence rows" is distinguishable from "node
 * never communicated" — the ghost detector depends on that distinction.
 *
 * Driver-WS fields (populated since v0.13 by `driverWsClient`):
 * per-sample lastSeen, controller per-channel bgRssi. Reserving them now means
 * v0.13 lands without a schema migration or baseline re-learn.
 */

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import type { LogSink } from '../logger';
import { uptime as osUptime } from 'node:os';
import { rssiReading, medianNoiseFloor, noiseReading } from './health';
import { NodeStatus, type NodeStats, type RouteStat, type ControllerSnapshot } from '../types';
import { tagToWrite } from './homeTag';

/** The controller serial-link counters (nullable on the snapshot; non-null here). */
type CtrlStats = NonNullable<ControllerSnapshot['statistics']>;

/** RSSI values the driver uses as sentinels, not real dBm (RESEARCH.md §1.11). */
// No local sentinel list: health.rssiReading is the domain rule — RESEARCH.md §1.11.
// (125 no-signal / 126 saturated / 127 not-available are all >= 0, so the rule covers them.)

/** protocolDataRate enum → link rate in kbps (4 = Long-Range 100k). */
const RATE_KBPS: Record<number, number> = { 1: 9.6, 2: 40, 3: 100, 4: 100 };

/**
 * One captured fine-tier sample. Counter deltas are `null` for an invalid
 * window (first sample / reset / over-long gap / implausible) — "unknown",
 * never zero. `dFlaps`/`dRouteChanges` are event-accumulator drains and are
 * always concrete. `rtt`/`rssi`/route fields are meaningful ONLY when `fresh`.
 */
export interface EvidenceSample {
  t: number;
  dTx: number | null;
  dTimeout: number | null;
  dDropTx: number | null;
  dRx: number | null;
  /** Alive↔Dead transitions since the previous sample (event-driven). */
  dFlaps: number;
  /** LWR route changes since the previous sample (event-driven). */
  dRouteChanges: number;
  /** S2 SPAN-resync log events since the previous sample (event-driven, v0.26).
   *  **NULL = the log lane was not listening** (never started, refused, or the
   *  storm backstop stopped it) — an honest unknown, the same discipline the
   *  driver-WS noise floor uses. It must NOT be 0: "switched off" reading as
   *  "none happened" let a storm-stop mid-episode fabricate an `improved`
   *  outcome verdict (v0.26 review). 0 means the lane WAS listening and saw
   *  nothing. */
  dS2Resync: number | null;
  /** Did a stats event arrive since the previous sample? */
  fresh: boolean;
  rtt: number | null;
  rssi: number | null;
  rateKbps: number | null;
  routeKey: string | null;
  status: NodeStatus;
  /** Reserved for the driver-WS client (v0.13); null until then. */
  lastSeen: number | null;
  /** Reserved for the driver-WS client (v0.13); null until then. */
  isListening: boolean | null;
  /** FLiRS (frequently-listening) capability — driver-WS (v0.13). Distinguishes
   *  a beaming lock (isListening:false, isFrequentListening:true) from a plain
   *  sleeping battery node — load-bearing for the battery/FLiRS executor guard. */
  isFrequentListening: boolean | null;
}

/**
 * Per-route rate memory behind rate-fallback (v0.64.6): what ONE route has
 * carried in acknowledged transmissions, independent of the fine ring.
 *
 * zwave-js rewrites a node's cached lwr rate only when a transmit report
 * arrives (Node.ts updateRouteStatistics: `protocolDataRate: txReport.routeSpeed`,
 * called under Driver.ts `if (hasTXReport(result))`), and record() copies that
 * cached value onto every sample. So a sample's rate is a READING only on a tick
 * where an acknowledged transmission landed (fresh, dTx > 0). A send cut short
 * because the node's S0 nonce report or S2 SOS nonce report arrived before the
 * ACK reports NoAck yet still rewrites the rate without moving commandsTX, so it
 * is not a reading either. A plain NoAck throws first, and any other premature
 * response (a Get's report, a Supervision Report) aborts the transaction, so
 * neither reaches the route statistics (zwave-js 15.27.1).
 */
export interface RateRun {
  routeKey: string;
  /** This route carried an acknowledged transmission at >= 100 kbit/s. */
  sawHundred: boolean;
  /** Separate below-100k readings since that route's newest 100k reading. */
  belowTx: number;
  /** When the slow stretch began (v0.82.2): its first below-100k reading. One
   *  100k reading ends the count above but not the stretch (RATE_STEADY_MS).
   *  Null with none, and for a run loaded from a file written before it was
   *  saved, whose start is unknown. */
  firstBelowTxAt: number | null;
  /** When the newest counted below-100k reading landed. */
  lastBelowTxAt: number | null;
  /** The newest reading's rate. */
  rateKbps: number | null;
  /** Since when every reading was at 100k (v0.82.2); absent while the newest is
   *  below it. In memory only: after a load, longer ago than RATE_STEADY_MS. */
  steadySince?: number;
  /** The run of the route used just before this one, and when the first reading
   *  off it came (v0.82.2, RATE_RETURN_MS). In memory only; never nested. */
  left?: { run: RateRun; at: number };
}

/** One exchange can produce several transmit reports seconds apart; readings
 *  closer than this to the previous counted one are the same exchange (v0.64.6). */
export const RATE_FALLBACK_MIN_GAP_MS = 30_000;

/**
 * How long a route has to have read 100k, with nothing slower between, before a
 * slow stretch on it is over (v0.82.2 review).
 *
 * A failing link still carries a frame at 100k now and then. Dated anew by each
 * one, a device no longer counted as having gone slow with its neighbours, and
 * a shared repeater's card went for good while its fault went on: of two
 * devices read every two hours and slow for 84, one read at 100k in the
 * thirteenth ended it. Two readings at least, then, and as far apart as a
 * problem has to last to be shown: a busy link that is slow nineteen times in
 * twenty reads 100k twice in a row every few hours, never for five minutes.
 */
export const RATE_STEADY_MS = 5 * 60_000;

/**
 * How long the run of a route the node left waits for its return (v0.82.2).
 *
 * The driver rewrites `lwr` from every transmit report, so one send that fails
 * over puts a node on another route and the next may put it back. Through
 * v0.82.1 that erased what the route was known to carry: on the reference mesh
 * a node left, for one minute, a route that had just carried 100k; back on it,
 * it read 40k, still did ten hours later, and raised nothing. The liveness
 * sweep's default cadence (120 min) plus the 30 min a late read is allowed: a
 * node only the sweep reads is back on its route one read later. One route is
 * kept, the last one left; a route never used before still starts with no
 * capability.
 */
export const RATE_RETURN_MS = 150 * 60_000;

/**
 * The first fresh RTT reading this store saw in the driver's current lifetime
 * (v0.77.1): the average `a0` as it stood at `commandsTX = k0`. It bounds what
 * the restart burst can still be adding to the average (symptoms
 * rttRestartResidue). Dropped when the node's counters go backwards (a new
 * driver), so the next fresh reading starts the new lifetime's.
 *
 * Saved with the counters of each node's newest sample, and carried over an
 * add-on restart while the driver can still be the one that measured it
 * (v0.77.3): the host is still on the boot that wrote the file, the save is
 * young enough for the fine ring to load, and no node's first sample after
 * the load has a counter below its saved one — one driver keeps every node's
 * counters, so one node going backwards means none of the saved seeds is this
 * driver's. v0.77.1 kept seeds in memory only, so after every deploy the first
 * reading became its own seed and its excess over the median counted as
 * restart, up to the 2 s ceiling. The ceiling is under 8 ms once the driver
 * has made about 20 transmissions to the node, but on a quiet mesh that takes
 * hours, and until then a slowdown first measured on that reading was masked
 * and fired a reading late: the morning after a host restart the re-taken seed
 * was the smaller bound on 37 of 38 reference-mesh nodes. A seed that cannot
 * be carried is re-taken that way, as before.
 */
export interface RttSeed {
  k0: number;
  a0: number;
}

/** The mean raw round-trip time of the k transmissions between two samples,
 *  recovered from the driver's running average (v0.74.3). zwave-js updates
 *  `rtt` once per acknowledged transmission, the same event that counts
 *  `commandsTX` (Driver.ts handleSerialAPICommandResult), as
 *  `0.75 * rtt + 0.25 * new` (Node.ts updateRTT). Scoring the average itself
 *  let a verdict "improve" because more commands were sent — the average
 *  forgets a slow command faster the more commands follow it — so an action
 *  that sends many reads would look effective for its traffic alone. Null when
 *  there is nothing new to recover (no previous average, no transmission) or
 *  the counters disagree (a negative estimate). Lives here since v0.78.0, so the
 *  detector and the ledger (outcomes.ts re-exports it) read one implementation
 *  without an import cycle. */
export function rawRttOf(prevAvg: number | null, avg: number, k: number | null): number | null {
  if (prevAvg == null || k == null || !(k >= 1)) return null;
  const keep = 0.75 ** k;
  const raw = (avg - keep * prevAvg) / (1 - keep);
  return Number.isFinite(raw) && raw >= 0 ? Math.round(raw * 10) / 10 : null;
}

/** One raw RTT reading (v0.78.0): the mean round trip of the transmissions one
 *  sample carried, at that sample's time. */
export interface RttFrame {
  t: number;
  raw: number;
}

/**
 * The raw RTT readings a node's fine ring carries, oldest first (v0.78.0) —
 * what rtt-degraded needs two of before one slow round trip may start a breach.
 *
 * One reading per FRESH sample whose transmissions MOVED the average, read
 * against the average of the sample before it (`rawRttOf`); a sample with k > 1
 * transmissions is ONE reading, their mean, so a slow frame inside a burst can
 * never corroborate itself. Not readings:
 *  - a sample whose transmissions are unknown (`dTx` null: a driver restart's
 *    counter reset, the first sample after a load, an over-long or implausible
 *    window). The chain restarts at that sample's own average, so a new
 *    lifetime's seed is never read against the old lifetime's average, and the
 *    reading after it is read against the seed. (windowMetrics carries the last
 *    non-null average across such a sample instead; the ledger is unchanged.)
 *  - a sample with no transmission (`dTx` 0: a receive-only statistics event);
 *  - a non-fresh re-read of cached statistics;
 *  - a sample whose average did not move although commandsTX did. zwave-js
 *    counts the transmission and updates the average in two separate
 *    statistics updates (Driver.ts handleSerialAPICommandResult, then Node.ts
 *    updateRTT, which also does nothing without `sentMessage.rtt`), so a sample
 *    that caught the first without the second would read the elevated average
 *    itself as a round trip — one slow frame corroborating itself. A round trip
 *    within 0.2 ms of the rounded average looks the same and is lost with it:
 *    that only delays a reading, and reading it would let one slow frame back
 *    itself (v0.78.0);
 *  - a negative estimate (counters that disagree).
 */
export function rawRttFrames(samples: readonly EvidenceSample[]): RttFrame[] {
  const out: RttFrame[] = [];
  let prev: number | null = null;
  for (const s of samples) {
    if (s.dTx == null) { prev = s.rtt; continue; }
    if (s.fresh && s.rtt != null && s.rtt !== prev) {
      const raw = rawRttOf(prev, s.rtt, s.dTx);
      if (raw != null) out.push({ t: s.t, raw });
    }
    if (s.rtt != null) prev = s.rtt;
  }
  return out;
}

/** Fold one sample into a node's rate run (pure, v0.64.6). Only reading ticks
 *  move it: a reading at >= 100 proves the route and clears the count, and the
 *  stretch's start once the route has been steady (RATE_STEADY_MS, v0.82.2); a
 *  reading below counts once when separate from the previous counted one; a
 *  reading on a different route starts a new run with no capability, unless it
 *  is the one left last, no longer than RATE_RETURN_MS ago: its run goes on
 *  (v0.82.2). A tick with no route visibility, or no reading, leaves the run as
 *  it was. */
export function foldRateRun(prev: RateRun | null, s: EvidenceSample): RateRun | null {
  if (s.routeKey == null) return prev; // a route we cannot see has not moved
  const transmitted = s.fresh && s.dTx != null && s.dTx > 0;
  if (!transmitted || s.rateKbps == null) return prev; // a copied or aborted-transmission rate is not a reading
  const back = prev?.left != null && prev.left.run.routeKey === s.routeKey && Math.abs(s.t - prev.left.at) <= RATE_RETURN_MS ? prev.left.run : null;
  const onRoute = prev != null && prev.routeKey === s.routeKey ? prev : back;
  const left = leftRun(prev, s);
  const began = onRoute?.firstBelowTxAt ?? null;
  if (s.rateKbps >= 100) {
    const steadySince = onRoute?.belowTx === 0 ? onRoute.steadySince ?? 0 : s.t;
    const over = Math.abs(s.t - steadySince) >= RATE_STEADY_MS;
    return { routeKey: s.routeKey, sawHundred: true, belowTx: 0, firstBelowTxAt: over ? null : began, lastBelowTxAt: null, rateKbps: s.rateKbps, steadySince, ...left };
  }
  const separate = onRoute?.lastBelowTxAt == null || s.t - onRoute.lastBelowTxAt >= RATE_FALLBACK_MIN_GAP_MS;
  return {
    routeKey: s.routeKey,
    sawHundred: onRoute?.sawHundred === true,
    belowTx: (onRoute?.belowTx ?? 0) + (separate ? 1 : 0),
    firstBelowTxAt: onRoute != null && onRoute.belowTx > 0 ? began : began ?? s.t,
    lastBelowTxAt: separate ? s.t : (onRoute?.lastBelowTxAt ?? s.t),
    rateKbps: s.rateKbps,
    ...left,
  };
}

/** The `left` of the run a reading makes (v0.82.2): unchanged on the same
 *  route, else the run just left, without its own `left`. */
function leftRun(prev: RateRun | null, s: EvidenceSample): Pick<RateRun, 'left'> {
  if (prev == null) return {};
  const { left, ...run } = prev;
  if (prev.routeKey === s.routeKey) return left ? { left } : {};
  return { left: { run, at: s.t } };
}

/** One controller-level sample (serial-link health), same delta discipline. */
export interface ControllerSample {
  t: number;
  dMsgTx: number | null;
  dMsgDroppedTx: number | null;
  dNak: number | null;
  dCan: number | null;
  dTimeoutAck: number | null;
  dTimeoutResponse: number | null;
  fresh: boolean;
  /** Reserved per-channel background RSSI (v0.13); null until then. */
  bg0: number | null;
  bg1: number | null;
  bg2: number | null;
  bg3: number | null;
}

/** One 30-minute coarse bucket (DESIGN §3.1): multi-day history for the
 *  screens. Baselines are not built from it; they fold fine samples (§3.2). */
export interface CoarseBucket {
  /** Bucket start (aligned to COARSE_BUCKET_MS). */
  t0: number;
  /** Samples folded in / how many were fresh / how many had invalid windows. */
  n: number;
  freshN: number;
  invalidW: number;
  /** Sums of VALID deltas only. */
  dTx: number;
  dTimeout: number;
  dDropTx: number;
  dRx: number;
  flaps: number;
  routeChanges: number;
  /** S2 SPAN-resync events folded into this bucket (v0.26). */
  s2: number;
  /** How many of its samples had a KNOWN S2 reading (v0.76.1): `s2` sums only
   *  those, so 0 resyncs over 0 known samples was blind, not clean. Null in a
   *  bucket restored from before v0.76.1, whose count was never recorded. */
  s2N: number | null;
  /** Aggregates over FRESH rssi/rtt observations only. */
  rssiN: number;
  rssiSum: number;
  rssiMin: number | null;
  rssiMax: number | null;
  rttN: number;
  rttSum: number;
  /** Worst (lowest) negotiated rate seen in the bucket. */
  rateMin: number | null;
}

/** A 30-min downsampled bucket of the CONTROLLER's background-noise floor — the
 *  long-horizon (multi-day) tier behind the ~40-min fine controller ring, so the
 *  interference screen's noise trend survives restarts and spans days. Each fold
 *  is one sample's median-of-channels floor (dBm); the bucket keeps the sum+count
 *  (→ mean) plus the quietest/noisiest extremes. */
export interface CtrlCoarseBucket {
  t0: number; // bucket start (aligned to COARSE_BUCKET_MS)
  floorN: number; // samples that carried a real noise-floor reading
  floorSum: number; // Σ per-sample median floor (dBm, negative) → mean = floorSum/floorN
  floorMin: number | null; // most-negative (quietest) floor in the bucket
  floorMax: number | null; // least-negative (noisiest) floor in the bucket
}

/** An event-captured route failure (transient — latched on appearance). */
export interface RouteFailureEvent {
  t: number;
  /** [last-functional, first-non-functional] node ids. */
  between: [number, number];
}

/** Per-node coverage metadata — survives ring eviction and restarts. */
/** The sweep's per-probe verdict, mirrored from autoPing's `ProbeClass` — kept
 *  structural rather than imported so the store does not depend on the runner. */
export type ProbeClassLite = 'self-proven' | 'echo-only' | 'attribution-unknown' | 'unheard';
/** What a sweep probe sent, mirrored from autoPing's `ProbeFrame` for the same
 *  reason (v0.71.0). */
export type ProbeFrameLite = 'read' | 'ping';

export interface NodeCoverage {
  /** First time this node appeared on the roster (registerNode). */
  firstSeenAt: number;
  /** Store-level: when single-lane probe counting began (v0.63.1), or null on a
   *  store that predates the stamp. A node first seen at or after this has no
   *  pre-v0.40.2 counts to disclose. */
  laneEpoch?: number | null;
  /** Store-level: when a probe that knocked its node Dead stopped being
   *  countable as ANSWERED (v0.64.4), or null on a store that predates the
   *  stamp. A node first seen at or after this has no such credits to disclose. */
  creditEpoch?: number | null;
  /** Cumulative counts since firstSeenAt (not ring-bounded). */
  samples: number;
  freshSamples: number;
  /**
   * Liveness-probe outcomes (v0.37). Cumulative, persisted, never ring-bounded.
   *
   * From v0.37 the liveness sweep asks EVERY listening node on a fixed cadence
   * rather than only the ones that have gone quiet, which is what makes these
   * counts comparable between nodes: the same question, at the same interval,
   * of every device. "Answered 3 of 20" is then a fact about the node rather
   * than about how talkative it happens to be.
   *
   * This measures something the driver's Dead flag cannot. Dead is set
   * REACTIVELY — only when a transmission fails — so a node nobody addresses
   * reads Alive indefinitely; the sweep converts that silence into evidence.
   */
  probesAsked: number;
  probesAnswered: number;
  /**
   * Probes where the node had ALREADY proved itself since the previous sweep,
   * by communicating on its own (v0.37).
   *
   * A high count means the probe is redundant for this device — its own traffic
   * is the liveness evidence and the sweep is only confirming it. That is worth
   * distinguishing from a node whose ONLY proof of life is the probe, because
   * the two look identical in a bare answered/asked ratio.
   */
  probesSelfProven: number;
  /**
   * The other three arms of the SAME four-way judgment (v0.49.0).
   *
   * `probesSelfProven` was the only one ever recorded; the rest were computed,
   * described in a log line, and discarded on every tick — so "why is this
   * node's evidence thin" was answerable only by grepping prose out of a
   * container log the TUI cannot read. They are what separates "this node never
   * speaks except to answer us" from "this node is genuinely silent", and those
   * are opposite conclusions from the same answered/asked ratio.
   */
  probesEchoOnly: number;
  probesAttribUnknown: number;
  probesUnheard: number;
  /**
   * The sweep probes sent as a ROUTED READ, and how many were answered — a
   * subset of `probesAsked`/`probesAnswered` (v0.71.0).
   *
   * Kept apart because the two frames ask different questions. An answered
   * NoOp means the controller reached the node on a STORED route; an answered
   * read means it reached the node by any route it could find in one send,
   * including one it computed. A lifetime ratio blending both would describe
   * neither. The lifetime counters are deliberately not migrated (they never
   * are); the split starts at the first read.
   */
  probesReadAsked: number;
  probesReadAnswered: number;
  /**
   * Times a SWEEP routed read failed over — its stored route failed on the way
   * and the controller delivered it by another (v0.71.0). The stored-route
   * failures a NoOp sweep used to turn into a missed probe and a Dead episode,
   * now counted without killing the node.
   */
  probeReroutes: number;
}

export type EvidenceMap = Map<number, EvidenceSample[]>;

/** Extra per-sample inputs the caller accumulates event-driven. */
export interface SampleExtras {
  flaps?: number;
  routeChanges?: number;
  /** S2 SPAN-resync events since the last sample (v0.26). `null` ⇒ the lane
   *  was not listening (unknown); absent ⇒ same. */
  s2Resyncs?: number | null;
  fresh?: boolean;
  /** Driver-WS telemetry (v0.13); absent ⇒ recorded null (honest unknown). */
  lastSeen?: number | null;
  isListening?: boolean | null;
  isFrequentListening?: boolean | null;
}

export interface EvidenceStoreOptions {
  path: string;
  /** Fine-ring cap per node. */
  maxSamples?: number;
  /** Expected sampling cadence (ms) — drives the max-window bound. */
  cadenceMs?: number;
  /** Fine-tier only: discard persisted fine rings older than this. 0 = never. */
  maxAgeMs?: number;
  /** Coarse-tier horizon (ms) — buckets older than this are pruned. */
  coarseHorizonMs?: number;
  /** Distrust recency (fine tier) when host uptime is below this. 0 = off. */
  bootGraceMs?: number;
  /** Plausibility cap for counter deltas (messages/second). */
  maxDeltaPerSec?: number;
  now?: () => number;
  uptimeMs?: () => number;
  /** Widened to LogSink (v0.53.0) so a failed save can claim `error` — it was
   *  the only report of a store that stopped persisting, and it vanished at
   *  `log_level: warning` along with the routine chatter. */
  log?: LogSink;
  /** What the symptom engine carries across a restart (v0.79.3), read at each
   *  save once the engine has taken the restored carry (`takeCarry`). Until
   *  then a save writes back what was restored, except the driver link's part,
   *  which is read from the engine at every save (v0.79.5) and still holds the
   *  restored drop or the span its handshake closed; so a second restart
   *  before the engine's first tick loses nothing. */
  carry?: () => EvidenceCarry;
}

/**
 * The symptom engine's state carried across a restart of this add-on
 * (v0.79.3): the node-down dwells the engine hands it — while it runs the
 * raised ones and the start deaths, at its shutdown save those still waiting
 * too (v0.79.5) — the nodes that counted in a repeater's shown cluster
 * (v0.82.2), and the newest driver start known over the driver link. On
 * the boot that saved them every dwell written loads, and the driver start.
 * The nodes of a cluster load on any boot: a reboot ends no repeater's fault.
 * On another boot only the raised dwells load — an outage raised before
 * a host restart is the same outage after it until a reading says otherwise,
 * while one still waiting began before that boot's own driver start, and the
 * next Dead reading starts it again inside the boot's window. The engine
 * reads each dwell again on its next tick (a node read Alive, Awake or Asleep
 * there drops it; Unknown is no reading); the boot verdict it carries is kept
 * (v0.79.5). A driver link the server ended that had not come back at the
 * save (v0.79.5) loads only on the same boot, and only when the add-on was
 * down no longer than DRIVER_DROP_CARRY_MS.
 */
export interface EvidenceCarry {
  /** The network the engine state belongs to; a carry for another network than
   *  the store's is not written (a mid-run home-id change resets the store
   *  before the engine has wiped its state). Null or absent: not checked. */
  homeId?: number | null;
  nodeDown: { nodeId: number; since: number; latched: boolean; start: boolean }[];
  /** Which nodes had a part in which repeater's fault, since when and until
   *  when (v0.82.2; symptoms.ts SharedFault). Absent: none. */
  shared?: { nodeId: number; rep: number; began: number; at: number }[];
  driverStart: { from: number; to: number } | null;
  /** When the server ended a driver link that no handshake has followed
   *  (v0.79.5); absent or null when there is none. The next run's first
   *  handshake closes it into a driver start. */
  driverDrop?: number | null;
}

export interface EvidenceStore {
  readonly path: string;
  /** Register a roster node for coverage tracking (idempotent). */
  registerNode(nodeId: number, at?: number): void;
  /**
   * Remove ALL evidence for a node that left the network, or whose Home
   * Assistant device changed (a replace by another product, caught at a
   * registry load while the add-on keeps running; v0.79.5). A same-product
   * replace is not seen and keeps its evidence. Node-id reuse the add-on sees
   * (a departure, a device change) starts from a clean slate — inherited
   * history would merge two physical devices' evidence and pre-satisfy the
   * ghost detector's coverage precondition (review).
   */
  evictNode(nodeId: number): void;
  /** Capture one fine sample + fold it into the coarse tier. Never throws. */
  record(nodeId: number, stats: NodeStats, status: NodeStatus, extras?: SampleExtras, at?: number): EvidenceSample;
  /** Capture one controller sample through the same delta guards. `bg` is the
   *  driver-WS per-channel background RSSI (v0.13); omitted ⇒ nulls. */
  recordController(stats: CtrlStats, fresh: boolean, at?: number, bg?: (number | null)[] | null): ControllerSample;
  /** Latch a route failure the moment it appears (event-driven, deduped by caller). */
  recordRouteFailure(nodeId: number, between: [number, number], at?: number): void;
  forNode(nodeId: number): EvidenceSample[];
  /** The node's per-route rate run (v0.64.6) — folded from every recorded
   *  sample, so it outlives the fine window. Saved with the snapshot and
   *  restored on load even when the fine ring is not; re-folded from the ring
   *  for a file written without it; dropped by evictNode and reset. */
  rateRun(nodeId: number): RateRun | null;
  /** The first fresh RTT reading of the driver's current lifetime (v0.77.1). */
  rttSeed(nodeId: number): RttSeed | null;
  /** commandsTX as recorded with the node's newest sample (v0.77.3), or null
   *  before its first one here. */
  lastTx(nodeId: number): number | null;
  coarseForNode(nodeId: number): CoarseBucket[];
  controllerSamples(): ControllerSample[];
  /** The long-horizon (multi-day) controller noise-floor tier (30-min buckets). */
  controllerCoarse(): CtrlCoarseBucket[];
  routeFailures(nodeId: number): RouteFailureEvent[];
  coverage(nodeId: number): NodeCoverage | null;
  /** Record one liveness-probe outcome for a node (v0.37). `selfProven` means
   *  the node had already communicated on its own since the previous sweep. */
  recordProbe(nodeId: number, answered: boolean, cls: ProbeClassLite, at?: number, frame?: ProbeFrameLite): void;
  /** One sweep routed read that failed over to another route (v0.71.0). */
  recordProbeReroute(nodeId: number, at?: number): void;
  /** Store-level: when evidence collection first began (survives restarts). */
  recordingSince(): number | null;
  all(): EvidenceMap;
  /**
   * Bind the live controller home id. On mismatch with persisted/loaded
   * evidence the store resets (memory + disk) — different network, different
   * node-id meanings.
   */
  bindHomeId(homeId: number): void;
  /** Load persisted state. Boot-grace drops only the fine tier. */
  load(): EvidenceMap;
  /** Persist (dirty-flagged; no-op when nothing changed). Never throws. */
  save(): void;
  /** Drop everything (memory) and immediately rewrite disk. */
  reset(): void;
  /** The carry restored by load() (v0.79.3), once: later calls return null,
   *  and later saves write `opts.carry()`. A reset (another network) drops it. */
  takeCarry(): EvidenceCarry | null;
  /** The driver drop load() restored (v0.79.5), or null, without taking the
   *  carry: the driver client needs it when it is built, before its first
   *  handshake, while the engine takes the carry at its first tick. */
  carriedDriverDrop(): number | null;
}

/* ── On-disk columnar shapes ────────────────────────────────────────────── */

interface FineCols {
  t: number[];
  dTx: (number | null)[];
  dTo: (number | null)[];
  dDr: (number | null)[];
  dRx: (number | null)[];
  dF: number[];
  dRC: number[];
  /** Optional: absent in pre-v0.26 snapshots (revives as 0s). */
  dS2?: (number | null)[];
  fr: (0 | 1)[];
  rtt: (number | null)[];
  rssi: (number | null)[];
  rate: (number | null)[];
  rk: (string | null)[];
  st: number[];
  ls: (number | null)[];
  il: (0 | 1 | null)[];
  ifl: (0 | 1 | null)[];
}

interface CoarseCols {
  t0: number[];
  n: number[];
  fN: number[];
  iW: number[];
  dTx: number[];
  dTo: number[];
  dDr: number[];
  dRx: number[];
  fl: number[];
  rc: number[];
  /** Optional: absent in pre-v0.26 snapshots (revives as 0s). */
  s2?: number[];
  /** Optional: absent before v0.76.1 (revives as null — unknown, not 0). */
  s2N?: (number | null)[];
  rN: number[];
  rS: number[];
  rMin: (number | null)[];
  rMax: (number | null)[];
  ttN: number[];
  ttS: number[];
  rate: (number | null)[];
}

interface CtrlCols {
  t: number[];
  dTx: (number | null)[];
  dDr: (number | null)[];
  nak: (number | null)[];
  can: (number | null)[];
  tAck: (number | null)[];
  tRes: (number | null)[];
  fr: (0 | 1)[];
  bg0: (number | null)[];
  bg1: (number | null)[];
  bg2: (number | null)[];
  bg3: (number | null)[];
}

interface CtrlCoarseCols {
  t0: number[];
  fN: number[]; // floorN
  fS: number[]; // floorSum
  fMin: (number | null)[];
  fMax: (number | null)[];
}

interface Persisted {
  v: number;
  savedAt: number;
  homeId: number | null;
  recordingSince: number | null;
  /**
   * When this install began counting probes on the SWEEP LANE ONLY (v0.63.1).
   *
   * Before v0.40.2 the probe counters blended three lanes and per-boot
   * fabricated credits, so DETAIL carries a caveat saying so — and that caveat
   * was unconditional, which meant a node first seen long after the upgrade
   * carried a disclosure about data it does not contain, permanently.
   *
   * OPTIONAL, and deliberately NOT a schema bump: `load` discards the entire
   * store on a version mismatch, and wiping weeks of evidence to retire a
   * caveat would be a bad trade. Absent ⇒ undefined ⇒ the caveat stays, which
   * is the conservative direction.
   */
  laneEpoch?: number;
  /**
   * When this install stopped crediting a probe that knocked its node Dead
   * (v0.64.4). v0.50.0–v0.64.2 retried such a node one tick later, the revival
   * landed inside the answer grace, and the probe that killed it was counted
   * answered. Same shape and same reasoning as `laneEpoch`: optional, stamped
   * on save, absent keeps the caveat.
   */
  creditEpoch?: number;
  nodes: Record<string, FineCols>;
  coarse: Record<string, CoarseCols>;
  controller: CtrlCols | null;
  /** Optional (added within v2, read defensively): the long-horizon controller
   *  noise-floor tier. Absent in a pre-tier v2 file ⇒ the tier loads empty. */
  controllerCoarse?: CtrlCoarseCols | null;
  routeFails: Record<string, { t: number[]; a: number[]; b: number[] }>;
  meta: Record<string, { firstSeenAt: number; samples: number; fresh: number; pa?: number; pk?: number; ps?: number; pe?: number; pu?: number; pn?: number; ra?: number; rk?: number; rr?: number }>;
  /** Per-node rate runs (v0.64.6 review). OPTIONAL, no schema bump: a sustained
   *  same-route fallback's 100k proof is older than the fine ring, so a restart
   *  that kept only the ring forgot the regression and could never re-arm while
   *  it lasted. Absent in older files ⇒ re-folded from the restored ring. */
  rateRuns?: Record<string, { rk: string; sh: number; bt: number; lb: number | null; r: number | null;
    /** `firstBelowTxAt` (v0.82.2). Absent in older files ⇒ null, unknown. */
    fb?: number | null }>;
  /** Per node, the counters of its newest sample and its RTT seed, if any
   *  (v0.77.3). OPTIONAL, no schema bump: absent in older files ⇒ no seed is
   *  carried, and each is re-taken from the next fresh reading. */
  lives?: Record<string, { tx: number; to: number; dr: number; rx: number; k0?: number; a0?: number }>;
  /** When the host booted, by the clock at save time: now − uptime (v0.77.3).
   *  Optional; absent ⇒ `lives` are not carried. */
  bootAt?: number;
  /** The symptom engine's node-down dwells (v0.79.3): since, l=1 once
   *  raised, st=1 once judged a start death. OPTIONAL, no schema bump: absent
   *  ⇒ nothing is carried. */
  nodeDown?: Record<string, { s: number; l?: 1; st?: 1 }>;
  /** Nodes' parts in the faults of repeaters (v0.82.2): node, repeater, began,
   *  last counted. OPTIONAL, no schema bump: absent ⇒ none. */
  shared?: [number, number, number, number][];
  /** The newest driver start known over the driver link (v0.79.3): it
   *  started between f and t. Optional; read only on the same boot. */
  driverStart?: { f: number; t: number };
  /** When the server ended a driver link no handshake has followed (v0.79.5).
   *  Optional; read only on the same boot, within DRIVER_DROP_CARRY_MS of the
   *  save. */
  driverDrop?: number;
}

const SCHEMA_V = 2;
/**
 * How long this add-on may have been down, after a driver link the server
 * ended with no handshake since, for the next run to still carry it (v0.79.5):
 * that run's first handshake closes it into a driver start for node-down's
 * start window. Measured from the file's save, which is written at every save
 * while the drop is open, so the shutdown save, to the load. The driver started
 * between the drop and that handshake, and the window runs 10 minutes past the
 * handshake (NODE_DOWN_START_WINDOW_MS in symptoms.ts, which imports this file):
 * a longer absence could put the start further back than the window allows. A
 * deploy or a restart takes seconds.
 */
export const DRIVER_DROP_CARRY_MS = 10 * 60_000;
const DEFAULT_MAX_SAMPLES = 240; // ~40 min at the 10 s cadence
/**
 * The longest lookback any detector asks of the FINE ring (symptoms.ts
 * `S2_WINDOW_MS`, 30 min). The ring is capped in SAMPLES; its consumers think
 * in TIME. Keep these two in step or a fast poll silently shortens the horizon
 * a detector believes it has (v0.63.0).
 */
const MAX_DETECTOR_WINDOW_MS = 30 * 60_000;
const DEFAULT_CADENCE_MS = 10_000;
const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000; // fine tier only
export const COARSE_BUCKET_MS = 30 * 60 * 1000;
/** Every half-hour sampled this recently is persisted, empty or not (v0.82.0
 *  review). The missed-replies card counts the half-hours the add-on sampled
 *  a node in over the last day (symptoms.ts MISSED_REPLY_WINDOW_MS, which this
 *  must cover): save() dropped the quiet ones, so after any restart a day the
 *  add-on had sampled throughout read as one it had held for a few hours. */
export const SAMPLED_KEEP_MS = 24 * 60 * 60_000;
const DEFAULT_COARSE_HORIZON_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_BOOT_GRACE_MS = 180 * 1000;
/** Z-Wave's shared bandwidth is ~10–20 msg/s mesh-wide; 40/s per node is safely impossible. */
const DEFAULT_MAX_DELTA_PER_SEC = 40;
/** Max-window bound = this many cadences without a sample ⇒ deltas not attributable. */
const MAX_WINDOW_CADENCES = 3;
export const ROUTE_FAIL_RING = 20;
const CTRL_MAX_SAMPLES = 240;

interface CounterSnapshot {
  t: number;
  tx: number;
  timeout: number;
  dropTx: number;
  rx: number;
}

interface CtrlSnapshot {
  t: number;
  msgTx: number;
  msgDroppedTx: number;
  nak: number;
  can: number;
  timeoutAck: number;
  timeoutResponse: number;
}

/**
 * The CANONICAL RSSI domain rule, not a local copy of it.
 *
 * This enumerated the driver's sentinel markers (>= 125) and let everything
 * below through — so `0 dBm`, and any positive reading short of the sentinel
 * band, was folded into the baselines and the persisted envelopes as if it
 * were a real measurement. A received-signal strength is negative by physics;
 * `health.rssiReading` has said so since v0.10 and is what every SCREEN uses.
 * A store that admits values its own renderer would reject writes a lie that
 * outlives the sample (v0.53.0 → v0.54.0).
 */
function cleanRssi(v: number | null | undefined): number | null {
  return rssiReading(v);
}

/**
 * The ONE definition of "which path is this node reached by".
 *
 * NULL MEANS UNKNOWN, AND UNKNOWN IS NOT A ROUTE. The driver may report node
 * statistics with no `lwr` at all — after a re-interview, on a partial stats
 * event, or simply before the first successful transmission. That is LOST
 * VISIBILITY, not a change of path, and the distinction is the whole point of
 * returning `null` rather than a string: `'direct'` is a fact about the mesh,
 * `null` is a fact about our knowledge of it. This is the same discipline as
 * `dS2Resync: null` ("the log lane was not listening") versus `0` ("it was
 * listening and saw nothing").
 *
 * It lives here, exported, because a SECOND copy in zwaveData used to collapse
 * both cases to `''`. Under that copy a routed node whose `lwr` blinked scored
 * TWO route changes — one when the data vanished and one when it returned —
 * and route-churn fires at four. Two driver hiccups could therefore light up
 * every routed node at once with an entirely fabricated symptom. Two
 * definitions of one concept is a bug with a delay on it.
 */
export function routeKeyOfLwr(lwr: RouteStat | null | undefined): string | null {
  if (!lwr) return null;
  const reps = Array.isArray(lwr.repeaters) ? lwr.repeaters : [];
  return reps.length === 0 ? 'direct' : 'r' + reps.join('-');
}

/** Whether the route `routeKey` names runs through repeater `id` (v0.82.2);
 *  `direct` runs through none. */
export function routeKeyVia(routeKey: string, id: number): boolean {
  return routeKey.slice(1).split('-').includes(String(id));
}

/**
 * Did the mesh actually re-route this node between two statistics events?
 *
 * A pure predicate rather than an inline comparison at the call site, because
 * the call site is a private method on the live data layer and a guard nothing
 * can reach is a guard nothing can prove. The rule it encodes — a change is
 * only a change when BOTH endpoints are known — is the entire fix, so it gets
 * to be a function with tests rather than two `!= null` clauses in a condition.
 */
export function isRouteChange(
  before: RouteStat | null | undefined,
  after: RouteStat | null | undefined,
): boolean {
  const a = routeKeyOfLwr(before);
  const b = routeKeyOfLwr(after);
  return a != null && b != null && a !== b;
}

function routeKeyOf(stats: NodeStats): string | null {
  return routeKeyOfLwr(stats.lwr);
}

/** What a carry says, independent of its entries' order or its home stamp
 *  (v0.79.3): the file returns them by node id, the engine in its own order.
 *  The parts in repeaters' faults are left out (v0.82.2): stamped anew on every
 *  tick a cluster is shown, they would rewrite the file with no new sample, and
 *  a node's problem comes with one. */
function carryKeyOf(c: EvidenceCarry): string {
  const n = [...c.nodeDown].sort((a, b) => a.nodeId - b.nodeId).map((d) => [d.nodeId, d.since, d.latched ? 1 : 0, d.start ? 1 : 0]);
  return JSON.stringify([n, c.driverStart ? [c.driverStart.from, c.driverStart.to] : null]);
}
function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
/** A driver counter (or an RTT average) as persisted: finite and not negative. */
function countOrNull(v: unknown): number | null {
  const n = numOrNull(v);
  return n != null && n >= 0 ? n : null;
}

/** The per-sample noise floor: `medianNoiseFloor`, the one rule (health.ts,
 *  v0.75.2) — so the persisted coarse trend, the live fine trend and the
 *  masthead never disagree on "the floor". Imported from health.ts, not the
 *  interference module, so the store stays free of it. */
function medFloor(chs: (number | null)[]): number | null {
  return medianNoiseFloor(chs);
}

/** A zeroed coverage record. One constructor, so a new counter cannot be added
 *  to the type and forgotten at one of the three construction sites. */
function emptyMeta(t: number): NodeCoverage {
  return {
    firstSeenAt: t, samples: 0, freshSamples: 0,
    probesAsked: 0, probesAnswered: 0, probesSelfProven: 0,
    probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0,
    probesReadAsked: 0, probesReadAnswered: 0, probeReroutes: 0,
  };
}

export function createEvidenceStore(opts: EvidenceStoreOptions): EvidenceStore {
  const path = opts.path;
  const tmp = `${path}.tmp`;
  // THE RING IS CAPPED IN SAMPLES, AND ITS CONSUMERS THINK IN TIME (v0.63.0).
  // 240 samples is ~40 min at the 10 s default — comfortably more than the
  // 30-minute S2 lookback that reads it. But the cadence follows
  // `route_poll_interval`, and below ~7.5 s the ring spans LESS than that
  // window: `windowS2` then counts over a shorter period than it believes,
  // under-reporting resyncs with nothing saying the horizon shrank. Floor the
  // cap so the ring always covers the longest window any detector asks of it.
  const cadence = opts.cadenceMs ?? DEFAULT_CADENCE_MS;
  // +1: N samples span N-1 intervals, so covering a 30-minute window at a 4 s
  // cadence needs 451 samples, not 450. Off by one sample is off by one
  // interval at the far edge of the window the detector is about to read.
  const neededForWindows = Math.ceil(MAX_DETECTOR_WINDOW_MS / Math.max(1, cadence)) + 1;
  // The floor applies to the DEFAULT only: an explicit `maxSamples` is a
  // deliberate constraint (the ring-bounding tests set it to 2 and 3) and
  // silently overriding it would make the option a lie.
  const maxSamples = opts.maxSamples ?? Math.max(DEFAULT_MAX_SAMPLES, neededForWindows);
  const cadenceMs = opts.cadenceMs ?? DEFAULT_CADENCE_MS;
  const maxWindowMs = cadenceMs * MAX_WINDOW_CADENCES;
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const coarseHorizonMs = opts.coarseHorizonMs ?? DEFAULT_COARSE_HORIZON_MS;
  const bootGraceMs = opts.bootGraceMs ?? DEFAULT_BOOT_GRACE_MS;
  const maxDeltaPerSec = opts.maxDeltaPerSec ?? DEFAULT_MAX_DELTA_PER_SEC;
  const now = opts.now ?? Date.now;
  const uptimeMs = opts.uptimeMs ?? (() => osUptime() * 1000);
  const log: LogSink = opts.log ?? (() => {});

  const fine: EvidenceMap = new Map();
  const coarse = new Map<number, CoarseBucket[]>();
  const ctrlRing: ControllerSample[] = [];
  const ctrlCoarse: CtrlCoarseBucket[] = []; // long-horizon controller noise-floor tier
  const routeFails = new Map<number, RouteFailureEvent[]>();
  const rateRuns = new Map<number, RateRun>();
  const rttSeeds = new Map<number, RttSeed>();
  /** What a load restored of the previous run's driver lifetime (v0.77.3):
   *  per node, the counters its first sample here is held against and the seed
   *  it takes up. Kept until any node proves a new driver. */
  const carriedLives = new Map<number, { at: Omit<CounterSnapshot, 't'>; seed: RttSeed | null }>();
  const meta = new Map<number, NodeCoverage>();
  const lastCounters = new Map<number, CounterSnapshot>();
  let lastCtrl: CtrlSnapshot | null = null;
  let homeId: number | null = null;
  let loadedHomeId: number | null = null;
  /** Restored by load() and not yet taken by the engine (v0.79.3). */
  let pendingCarry: EvidenceCarry | null = null;
  /** The driver drop load() restored (v0.79.5), read by carriedDriverDrop(). */
  let carriedDrop: number | null = null;
  /** The carry as last written or restored, so a change in it alone saves. */
  let savedCarryKey: string | null = null;
  let since: number | null = null;
  let laneEpoch: number | null = null;
  let creditEpoch: number | null = null;
  let dirty = false;
  let implausibleLogged = false;

  /**
   * Windowed deltas with the three guards. Returns null-everything when the
   * window is invalid; the boolean reports whether it was invalid (for the
   * coarse tier's invalidW count).
   */
  function guardedDeltas(prev: CounterSnapshot | undefined, cur: CounterSnapshot):
    { dTx: number | null; dTimeout: number | null; dDropTx: number | null; dRx: number | null; invalid: boolean } {
    if (!prev) return { dTx: null, dTimeout: null, dDropTx: null, dRx: null, invalid: true };
    const windowMs = cur.t - prev.t;
    // Over-long or non-positive window: deltas are not time-attributable.
    if (windowMs <= 0 || windowMs > maxWindowMs) {
      return { dTx: null, dTimeout: null, dDropTx: null, dRx: null, invalid: true };
    }
    // Whole-window invalidation: ANY counter backwards ⇒ driver restart ⇒ all null.
    if (cur.tx < prev.tx || cur.timeout < prev.timeout || cur.dropTx < prev.dropTx || cur.rx < prev.rx) {
      return { dTx: null, dTimeout: null, dDropTx: null, dRx: null, invalid: true };
    }
    const dTx = cur.tx - prev.tx;
    const dTimeout = cur.timeout - prev.timeout;
    const dDropTx = cur.dropTx - prev.dropTx;
    const dRx = cur.rx - prev.rx;
    // Plausibility: more messages than the RF could physically carry ⇒ fabricated.
    const cap = (windowMs / 1000) * maxDeltaPerSec;
    if (dTx > cap || dTimeout > cap || dDropTx > cap || dRx > cap) {
      if (!implausibleLogged) {
        implausibleLogged = true;
        log(`evidence: implausible counter delta (window ${Math.round(windowMs / 1000)}s, cap ${Math.round(cap)}) — nulling; check the stats feed`);
      }
      return { dTx: null, dTimeout: null, dDropTx: null, dRx: null, invalid: true };
    }
    return { dTx, dTimeout, dDropTx, dRx, invalid: false };
  }

  /** A new driver (v0.77.3): no seed saved before the add-on restart is its
   *  own, whether a node already took one up or has yet to sample. */
  function dropCarried(): void {
    for (const [id, c] of carriedLives) if (c.seed && rttSeeds.get(id) === c.seed) rttSeeds.delete(id);
    carriedLives.clear();
  }

  /** Fold one sample into its node's 30-min coarse bucket. */
  function foldCoarse(nodeId: number, s: EvidenceSample, invalid: boolean): void {
    const t0 = Math.floor(s.t / COARSE_BUCKET_MS) * COARSE_BUCKET_MS;
    const ring = coarse.get(nodeId) ?? [];
    const last = ring.length > 0 ? ring[ring.length - 1] : null;
    let b: CoarseBucket | null = null;
    if (last && last.t0 === t0) {
      b = last;
    } else if (last && t0 < last.t0) {
      // BACKWARD CLOCK STEP (review): a sample landing in an EARLIER bucket
      // than the ring's last must never append out-of-order/duplicate t0s —
      // one NTP step-back would corrupt every node's persisted ring at once.
      // Fold into the existing exact-match bucket if it's nearby; otherwise
      // drop the fold (the fine tier already nulls this sample's deltas).
      for (let i = ring.length - 1; i >= 0 && i >= ring.length - 4; i--) {
        if (ring[i].t0 === t0) { b = ring[i]; break; }
        if (ring[i].t0 < t0) break;
      }
      if (!b) return;
    }
    if (!b) {
      b = {
        t0, n: 0, freshN: 0, invalidW: 0, dTx: 0, dTimeout: 0, dDropTx: 0, dRx: 0,
        flaps: 0, routeChanges: 0, s2: 0, s2N: 0, rssiN: 0, rssiSum: 0, rssiMin: null, rssiMax: null,
        rttN: 0, rttSum: 0, rateMin: null,
      };
      ring.push(b);
      // Prune to horizon on bucket rollover (cheap: only when a bucket is born).
      const cutoff = s.t - coarseHorizonMs;
      while (ring.length > 0 && ring[0].t0 < cutoff) ring.shift();
      coarse.set(nodeId, ring);
    }
    b.n += 1;
    if (s.fresh) b.freshN += 1;
    if (invalid) b.invalidW += 1;
    if (s.dTx != null) b.dTx += s.dTx;
    if (s.dTimeout != null) b.dTimeout += s.dTimeout;
    if (s.dDropTx != null) b.dDropTx += s.dDropTx;
    if (s.dRx != null) b.dRx += s.dRx;
    b.flaps += s.dFlaps;
    b.routeChanges += s.dRouteChanges;
    if (s.dS2Resync != null) {
      b.s2 += s.dS2Resync; // null = lane dark, not zero
      if (b.s2N != null) b.s2N += 1; // a restored bucket's count stays unknown
    }
    // rssi/rtt carry information only when fresh (pseudo-replication guard).
    if (s.fresh && s.rssi != null) {
      b.rssiN += 1;
      b.rssiSum += s.rssi;
      b.rssiMin = b.rssiMin == null ? s.rssi : Math.min(b.rssiMin, s.rssi);
      b.rssiMax = b.rssiMax == null ? s.rssi : Math.max(b.rssiMax, s.rssi);
    }
    if (s.fresh && s.rtt != null) {
      b.rttN += 1;
      b.rttSum += Math.round(s.rtt);
    }
    if (s.fresh && s.rateKbps != null) {
      b.rateMin = b.rateMin == null ? s.rateKbps : Math.min(b.rateMin, s.rateKbps);
    }
  }

  /** Fold one controller noise-floor reading into the 30-min coarse tier. Mirrors
   *  `foldCoarse`'s single-ring bucketing + backward-clock discipline + prune. */
  function foldCtrlCoarse(t: number, floor: number): void {
    const t0 = Math.floor(t / COARSE_BUCKET_MS) * COARSE_BUCKET_MS;
    const last = ctrlCoarse.length > 0 ? ctrlCoarse[ctrlCoarse.length - 1] : null;
    let b: CtrlCoarseBucket | null = null;
    if (last && last.t0 === t0) {
      b = last;
    } else if (last && t0 < last.t0) {
      // Backward clock step: fold into a nearby exact-match bucket or drop the
      // fold (never append an out-of-order/duplicate t0).
      for (let i = ctrlCoarse.length - 1; i >= 0 && i >= ctrlCoarse.length - 4; i--) {
        if (ctrlCoarse[i].t0 === t0) { b = ctrlCoarse[i]; break; }
        if (ctrlCoarse[i].t0 < t0) break;
      }
      if (!b) return;
    }
    if (!b) {
      b = { t0, floorN: 0, floorSum: 0, floorMin: null, floorMax: null };
      ctrlCoarse.push(b);
      const cutoff = t - coarseHorizonMs;
      while (ctrlCoarse.length > 0 && ctrlCoarse[0].t0 < cutoff) ctrlCoarse.shift();
    }
    b.floorN += 1;
    b.floorSum += floor;
    b.floorMin = b.floorMin == null ? floor : Math.min(b.floorMin, floor);
    b.floorMax = b.floorMax == null ? floor : Math.max(b.floorMax, floor);
  }

  /** Sort a loaded controller-coarse ring by t0 and merge duplicate-t0 buckets. */
  function normalizeCtrlCoarse(ring: CtrlCoarseBucket[]): CtrlCoarseBucket[] {
    ring.sort((a, b) => a.t0 - b.t0);
    const out: CtrlCoarseBucket[] = [];
    for (const b of ring) {
      const prev = out[out.length - 1];
      if (!prev || prev.t0 !== b.t0) { out.push(b); continue; }
      prev.floorN += b.floorN;
      prev.floorSum += b.floorSum;
      prev.floorMin = prev.floorMin == null ? b.floorMin : b.floorMin == null ? prev.floorMin : Math.min(prev.floorMin, b.floorMin);
      prev.floorMax = prev.floorMax == null ? b.floorMax : b.floorMax == null ? prev.floorMax : Math.max(prev.floorMax, b.floorMax);
    }
    return out;
  }

  /** A bucket that witnessed something: a fresh observation, an event or
   *  traffic. No age term: save() also keeps a bucket that witnessed nothing
   *  while it is younger than SAMPLED_KEEP_MS, so the recorded half-hours of
   *  the last day survive a restart (v0.82.0). */
  function bucketWorthPersisting(b: CoarseBucket): boolean {
    return (
      b.freshN > 0 || b.flaps > 0 || b.routeChanges > 0 || b.s2 > 0 || b.invalidW > 0 ||
      b.dTx > 0 || b.dRx > 0 || b.dTimeout > 0 || b.dDropTx > 0
    );
  }

  /** Sort a loaded coarse ring by t0 and merge duplicate-t0 buckets (repairs
   *  rings written by the pre-fix foldCoarse after a backward clock step). */
  function normalizeCoarseRing(ring: CoarseBucket[]): CoarseBucket[] {
    ring.sort((a, b) => a.t0 - b.t0);
    const out: CoarseBucket[] = [];
    for (const b of ring) {
      const last = out[out.length - 1];
      if (!last || last.t0 !== b.t0) {
        out.push(b);
        continue;
      }
      last.n += b.n;
      last.freshN += b.freshN;
      last.invalidW += b.invalidW;
      last.dTx += b.dTx;
      last.dTimeout += b.dTimeout;
      last.dDropTx += b.dDropTx;
      last.dRx += b.dRx;
      last.flaps += b.flaps;
      last.routeChanges += b.routeChanges;
      last.s2 += b.s2;
      last.s2N = last.s2N == null || b.s2N == null ? null : last.s2N + b.s2N;
      last.rssiN += b.rssiN;
      last.rssiSum += b.rssiSum;
      last.rssiMin = last.rssiMin == null ? b.rssiMin : b.rssiMin == null ? last.rssiMin : Math.min(last.rssiMin, b.rssiMin);
      last.rssiMax = last.rssiMax == null ? b.rssiMax : b.rssiMax == null ? last.rssiMax : Math.max(last.rssiMax, b.rssiMax);
      last.rttN += b.rttN;
      last.rttSum += b.rttSum;
      last.rateMin = last.rateMin == null ? b.rateMin : b.rateMin == null ? last.rateMin : Math.min(last.rateMin, b.rateMin);
    }
    return out;
  }

  return {
    path,

    registerNode(nodeId, at): void {
      if (!Number.isInteger(nodeId) || nodeId <= 0) return;
      if (meta.has(nodeId)) return;
      const t = at ?? now();
      meta.set(nodeId, emptyMeta(t));
      if (since == null) since = t;
      dirty = true;
    },

    evictNode(nodeId): void {
      const had = fine.delete(nodeId);
      const hadC = coarse.delete(nodeId);
      routeFails.delete(nodeId);
      rateRuns.delete(nodeId);
      rttSeeds.delete(nodeId);
      carriedLives.delete(nodeId);
      meta.delete(nodeId);
      lastCounters.delete(nodeId);
      if (had || hadC) dirty = true;
    },

    record(nodeId, stats, status, extras, at): EvidenceSample {
      const t = at ?? now();
      if (since == null) since = t;
      const cur: CounterSnapshot = {
        t,
        tx: stats.commandsTX,
        timeout: stats.timeoutResponse,
        dropTx: stats.commandsDroppedTX,
        rx: stats.commandsRX,
      };
      const prev = lastCounters.get(nodeId);
      const d = guardedDeltas(prev, cur);
      const fresh = extras?.fresh ?? false;
      const sample: EvidenceSample = {
        t,
        dTx: d.dTx,
        dTimeout: d.dTimeout,
        dDropTx: d.dDropTx,
        dRx: d.dRx,
        dFlaps: extras?.flaps ?? 0,
        dRouteChanges: extras?.routeChanges ?? 0,
        dS2Resync: extras?.s2Resyncs ?? null,
        fresh,
        rtt: stats.rtt != null && Number.isFinite(stats.rtt) ? Math.round(stats.rtt * 10) / 10 : null,
        rssi: cleanRssi(stats.rssi),
        rateKbps: stats.lwr?.protocolDataRate != null ? RATE_KBPS[stats.lwr.protocolDataRate] ?? null : null,
        routeKey: routeKeyOf(stats),
        status,
        lastSeen: extras?.lastSeen ?? null, // driver-WS (v0.13); null when absent
        isListening: extras?.isListening ?? null,
        isFrequentListening: extras?.isFrequentListening ?? null,
      };
      lastCounters.set(nodeId, cur);
      // A new driver (any counter backwards, the guardedDeltas rule) starts a
      // new RTT average, so its first fresh reading is the one to keep. A
      // node's first sample after a load has no `prev`, and is held against the
      // counters saved with it instead (v0.77.3).
      const life = prev ? undefined : carriedLives.get(nodeId);
      const ref = prev ?? life?.at;
      if (ref && (cur.tx < ref.tx || cur.timeout < ref.timeout || cur.dropTx < ref.dropTx || cur.rx < ref.rx)) {
        rttSeeds.delete(nodeId);
        dropCarried();
      } else if (life?.seed) {
        rttSeeds.set(nodeId, life.seed);
      }
      if (fresh && sample.rtt != null && stats.commandsTX >= 1 && !rttSeeds.has(nodeId)) {
        rttSeeds.set(nodeId, { k0: stats.commandsTX, a0: sample.rtt });
      }
      const ring = fine.get(nodeId) ?? [];
      ring.push(sample);
      if (ring.length > maxSamples) ring.splice(0, ring.length - maxSamples);
      fine.set(nodeId, ring);
      foldCoarse(nodeId, sample, d.invalid);
      const nextRun = foldRateRun(rateRuns.get(nodeId) ?? null, sample);
      if (nextRun) rateRuns.set(nodeId, nextRun);
      else rateRuns.delete(nodeId);
      const m = meta.get(nodeId) ?? emptyMeta(t);
      m.samples += 1;
      if (fresh) m.freshSamples += 1;
      meta.set(nodeId, m);
      dirty = true;
      return sample;
    },

    recordController(stats, fresh, at, bg): ControllerSample {
      const bg0 = bg?.[0] ?? null;
      const bg1 = bg?.[1] ?? null;
      const bg2 = bg?.[2] ?? null;
      const bg3 = bg?.[3] ?? null;
      const t = at ?? now();
      const cur: CtrlSnapshot = {
        t,
        msgTx: stats.messagesTX,
        msgDroppedTx: stats.messagesDroppedTX,
        nak: stats.NAK,
        can: stats.CAN,
        timeoutAck: stats.timeoutACK,
        timeoutResponse: stats.timeoutResponse,
      };
      let s: ControllerSample;
      const invalidOut = { dMsgTx: null, dMsgDroppedTx: null, dNak: null, dCan: null, dTimeoutAck: null, dTimeoutResponse: null } as const;
      // Serial-link plausibility (review: 'same delta discipline' means the
      // controller gets the fabrication backstop too). The host↔stick serial
      // link carries more than any one node's RF, so the cap is looser — but a
      // lifetime-sized jump is still orders of magnitude beyond it.
      const ctrlCap = lastCtrl ? ((cur.t - lastCtrl.t) / 1000) * maxDeltaPerSec * 10 : 0;
      if (!lastCtrl || cur.t - lastCtrl.t <= 0 || cur.t - lastCtrl.t > maxWindowMs ||
          cur.msgTx < lastCtrl.msgTx || cur.msgDroppedTx < lastCtrl.msgDroppedTx ||
          cur.nak < lastCtrl.nak || cur.can < lastCtrl.can ||
          cur.timeoutAck < lastCtrl.timeoutAck || cur.timeoutResponse < lastCtrl.timeoutResponse ||
          cur.msgTx - lastCtrl.msgTx > ctrlCap) {
        s = { t, ...invalidOut, fresh, bg0, bg1, bg2, bg3 };
      } else {
        s = {
          t,
          dMsgTx: cur.msgTx - lastCtrl.msgTx,
          dMsgDroppedTx: cur.msgDroppedTx - lastCtrl.msgDroppedTx,
          dNak: cur.nak - lastCtrl.nak,
          dCan: cur.can - lastCtrl.can,
          dTimeoutAck: cur.timeoutAck - lastCtrl.timeoutAck,
          dTimeoutResponse: cur.timeoutResponse - lastCtrl.timeoutResponse,
          fresh,
          bg0, bg1, bg2, bg3, // driver-WS noise floor (v0.13); nulls when absent
        };
      }
      lastCtrl = cur;
      ctrlRing.push(s);
      if (ctrlRing.length > CTRL_MAX_SAMPLES) ctrlRing.splice(0, ctrlRing.length - CTRL_MAX_SAMPLES);
      // Fold the noise floor into the long-horizon tier (bg is already staleness-
      // gated to null upstream, so a non-null median = a real, recent reading).
      const floor = medFloor([bg0, bg1, bg2, bg3]);
      if (floor != null) foldCtrlCoarse(t, floor);
      dirty = true;
      return s;
    },

    recordRouteFailure(nodeId, between, at): void {
      if (!Number.isInteger(nodeId) || nodeId <= 0) return;
      const ring = routeFails.get(nodeId) ?? [];
      ring.push({ t: at ?? now(), between });
      if (ring.length > ROUTE_FAIL_RING) ring.splice(0, ring.length - ROUTE_FAIL_RING);
      routeFails.set(nodeId, ring);
      dirty = true;
    },

    forNode: (nodeId) => fine.get(nodeId) ?? [],
    rateRun: (nodeId) => rateRuns.get(nodeId) ?? null,
    rttSeed: (nodeId) => rttSeeds.get(nodeId) ?? null,
    lastTx: (nodeId) => lastCounters.get(nodeId)?.tx ?? null,
    coarseForNode: (nodeId) => coarse.get(nodeId) ?? [],
    controllerSamples: () => ctrlRing,
    controllerCoarse: () => ctrlCoarse,
    routeFailures: (nodeId) => routeFails.get(nodeId) ?? [],
    recordProbe(nodeId, answered, cls, at, frame): void {
      const t = at ?? now();
      const m = meta.get(nodeId) ?? emptyMeta(t);
      m.probesAsked += 1;
      if (answered) m.probesAnswered += 1;
      if (frame === 'read') { m.probesReadAsked += 1; if (answered) m.probesReadAnswered += 1; }
      // Exactly one arm per probe: the four are mutually exclusive by
      // construction upstream, and counting two would make the shares sum past
      // the asked total.
      if (cls === 'self-proven') m.probesSelfProven += 1;
      else if (cls === 'echo-only') m.probesEchoOnly += 1;
      else if (cls === 'attribution-unknown') m.probesAttribUnknown += 1;
      else m.probesUnheard += 1;
      meta.set(nodeId, m);
      dirty = true;
    },
    recordProbeReroute(nodeId, at): void {
      const m = meta.get(nodeId) ?? emptyMeta(at ?? now());
      m.probeReroutes += 1;
      meta.set(nodeId, m);
      dirty = true;
    },
    coverage: (nodeId) => {
      const m = meta.get(nodeId);
      return m ? { ...m, laneEpoch, creditEpoch } : null;
    },
    recordingSince: () => since,
    all: () => fine,

    bindHomeId(id: number): void {
      if (homeId === id) return;
      const conflict = (loadedHomeId != null && loadedHomeId !== id) || (homeId != null && homeId !== id);
      homeId = id;
      loadedHomeId = id;
      if (conflict) {
        log(`evidence: controller home id changed — discarding evidence for the previous network`);
        this.reset();
      }
    },

    load(): EvidenceMap {
      fine.clear();
      coarse.clear();
      ctrlRing.length = 0;
      ctrlCoarse.length = 0;
      routeFails.clear();
      meta.clear();
      carriedLives.clear();
      lastCounters.clear();
      rttSeeds.clear();
      lastCtrl = null;
      rateRuns.clear();
      try {
        if (!existsSync(path)) return fine;
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object') return fine;
        const obj = parsed as Partial<Persisted>;
        if (obj.v !== SCHEMA_V) {
          log(`evidence: schema ${String(obj.v)} unsupported — starting fresh`);
          return fine;
        }
        const savedAt = typeof obj.savedAt === 'number' ? obj.savedAt : 0;
        const ageMs = now() - savedAt;
        // GRACE FIRST (review: the ordering here was a data-destroyer). On a
        // no-RTC host the boot clock restores BEHIND the last flush's savedAt,
        // so ageMs < 0 at load time is the NORMAL post-power-blip state — it
        // means the clock is bogus NOW, not that the file is bad. Under grace,
        // recency judgments (future-dated, fine-ring age) are all untrusted;
        // only an unstamped file (bogus at SAVE time) is discarded outright.
        //
        // v0.40: grace lifts only for a clock that PROVABLY CARRIED through
        // the outage — age reading strictly greater than this boot's uptime
        // plus a minute of slack, which only a clock that kept running while
        // the host was down can show (the Pi 5's RTC held to 0.2 s across a
        // 59-minute cut while the uptime-only guard dropped the fine ring
        // anyway). A file-restored RTC-less clock reads age ≈ uptime and
        // stays under grace, exactly as before v0.40. See historyStore for
        // the shared rationale and the save-cadence-bounded residual.
        const clockCarried = ageMs > uptimeMs() + 60_000;
        const grace = bootGraceMs > 0 && uptimeMs() < bootGraceMs && !clockCarried;
        if (savedAt <= 0) {
          log('evidence: snapshot has no savedAt — starting fresh');
          return fine;
        }
        if (!grace && ageMs < 0) {
          log('evidence: snapshot is future-dated (clock trusted) — starting fresh');
          return fine;
        }
        loadedHomeId = typeof obj.homeId === 'number' ? obj.homeId : null;
        if (homeId != null && loadedHomeId != null && loadedHomeId !== homeId) {
          log(`evidence: persisted home id ${loadedHomeId} ≠ live ${homeId} — starting fresh`);
          return fine;
        }
        since = typeof obj.recordingSince === 'number' ? obj.recordingSince : null;
        // Absent on a store written before v0.63.1 — left null, so the caveat
        // stays for every node on that install (the conservative direction).
        //
        // NO MUTANT PINS save-time vs load-time stamping, deliberately: both
        // are defensible. A node registered after the upgrade has single-lane
        // counters whichever instant the stamp takes, and the difference only
        // moves nodes registered in the window between load and first save.
        // Save-time is the more conservative of two correct answers, and an
        // entry asserting one over the other would be pinning taste as truth.
        laneEpoch = typeof obj.laneEpoch === 'number' ? obj.laneEpoch : null;
        // Read, never re-taken (v0.64.4): a later stamp would bring the credit
        // caveat back for nodes registered between the upgrade and this boot.
        creditEpoch = typeof obj.creditEpoch === 'number' ? obj.creditEpoch : null;
        // Boot-grace: the coarse tier + coverage metadata are age-judgment-free
        // history — load them; drop only the recency-dependent fine ring.
        const fineTooOld = grace || (maxAgeMs > 0 && ageMs > maxAgeMs) || ageMs < 0;
        if (grace) log(`evidence: host up ${Math.round(uptimeMs() / 1000)}s without proof the clock carried through the outage — loading coarse tier only`);
        else if (fineTooOld) log(`evidence: snapshot is ${Math.round(ageMs / 60000)}m old — fine ring discarded, coarse tier kept`);

        // Coverage metadata.
        if (obj.meta && typeof obj.meta === 'object') {
          for (const [k, v] of Object.entries(obj.meta)) {
            const id = Number(k);
            if (!Number.isInteger(id) || id <= 0 || !v || typeof v !== 'object') continue;
            const fm = v as { firstSeenAt?: unknown; samples?: unknown; fresh?: unknown; pa?: unknown; pk?: unknown; ps?: unknown; pe?: unknown; pu?: unknown; pn?: unknown; ra?: unknown; rk?: unknown; rr?: unknown };
            if (typeof fm.firstSeenAt !== 'number') continue;
            const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 0);
            meta.set(id, {
              firstSeenAt: fm.firstSeenAt,
              samples: typeof fm.samples === 'number' ? fm.samples : 0,
              freshSamples: typeof fm.fresh === 'number' ? fm.fresh : 0,
              // Absent in pre-v0.37 files — an older store simply starts these at 0.
              probesAsked: num(fm.pa), probesAnswered: num(fm.pk), probesSelfProven: num(fm.ps),
              // Absent in pre-v0.49.0 files — an older store starts these at 0
              // rather than being rejected, so an upgrade keeps its history.
              probesEchoOnly: num(fm.pe), probesAttribUnknown: num(fm.pu), probesUnheard: num(fm.pn),
              // Absent in pre-v0.71.0 files — the read split starts at zero.
              probesReadAsked: num(fm.ra), probesReadAnswered: num(fm.rk), probeReroutes: num(fm.rr),
            });
          }
        }
        // Coarse tier (pruned to horizon).
        if (obj.coarse && typeof obj.coarse === 'object') {
          const cutoff = now() - coarseHorizonMs;
          for (const [k, cols] of Object.entries(obj.coarse)) {
            const id = Number(k);
            if (!Number.isInteger(id) || id <= 0 || !cols || !Array.isArray(cols.t0)) continue;
            const ring: CoarseBucket[] = [];
            for (let i = 0; i < cols.t0.length; i++) {
              const t0 = cols.t0[i];
              if (typeof t0 !== 'number' || !Number.isFinite(t0)) continue;
              if (!grace && t0 < cutoff) continue; // prune (skip pruning under grace — clock untrusted)
              ring.push({
                t0,
                n: cols.n?.[i] ?? 0,
                freshN: cols.fN?.[i] ?? 0,
                invalidW: cols.iW?.[i] ?? 0,
                dTx: cols.dTx?.[i] ?? 0,
                dTimeout: cols.dTo?.[i] ?? 0,
                dDropTx: cols.dDr?.[i] ?? 0,
                dRx: cols.dRx?.[i] ?? 0,
                flaps: cols.fl?.[i] ?? 0,
                routeChanges: cols.rc?.[i] ?? 0,
                s2: cols.s2?.[i] ?? 0,
                s2N: cols.s2N == null ? null : numOrNull(cols.s2N[i]),
                rssiN: cols.rN?.[i] ?? 0,
                rssiSum: cols.rS?.[i] ?? 0,
                rssiMin: numOrNull(cols.rMin?.[i]),
                rssiMax: numOrNull(cols.rMax?.[i]),
                rttN: cols.ttN?.[i] ?? 0,
                rttSum: cols.ttS?.[i] ?? 0,
                rateMin: numOrNull(cols.rate?.[i]),
              });
            }
            if (ring.length > 0) coarse.set(id, normalizeCoarseRing(ring));
          }
        }
        // Controller ring — restored symmetrically with save() (review: it was
        // write-only, silently dropped on every restart).
        if (obj.controller && Array.isArray(obj.controller.t)) {
          const c = obj.controller;
          for (let i = 0; i < c.t.length && i < CTRL_MAX_SAMPLES; i++) {
            const t = c.t[i];
            if (typeof t !== 'number' || !Number.isFinite(t)) continue;
            ctrlRing.push({
              t,
              dMsgTx: numOrNull(c.dTx?.[i]),
              dMsgDroppedTx: numOrNull(c.dDr?.[i]),
              dNak: numOrNull(c.nak?.[i]),
              dCan: numOrNull(c.can?.[i]),
              dTimeoutAck: numOrNull(c.tAck?.[i]),
              dTimeoutResponse: numOrNull(c.tRes?.[i]),
              fresh: c.fr?.[i] === 1,
              bg0: numOrNull(c.bg0?.[i]),
              bg1: numOrNull(c.bg1?.[i]),
              bg2: numOrNull(c.bg2?.[i]),
              bg3: numOrNull(c.bg3?.[i]),
            });
          }
        }
        // Controller noise-floor coarse tier — age-judgment-free history (like the
        // node coarse tier): loaded regardless of grace/staleness, pruned to
        // horizon (skip pruning under grace — the clock is untrusted). Optional
        // key: a pre-tier v2 file simply loads it empty.
        if (obj.controllerCoarse && Array.isArray(obj.controllerCoarse.t0)) {
          const cc = obj.controllerCoarse;
          const cutoff = now() - coarseHorizonMs;
          const ring: CtrlCoarseBucket[] = [];
          for (let i = 0; i < cc.t0.length; i++) {
            const t0 = cc.t0[i];
            if (typeof t0 !== 'number' || !Number.isFinite(t0)) continue;
            if (!grace && t0 < cutoff) continue;
            // A bucket folded under the pre-v0.75.2 rule may hold a driver
            // stand-in (-128 "no signal detected") in its min, max and sum. A sum
            // cannot be un-folded, so such a bucket is dropped rather than shown
            // as a "quietest -128 dBm" beside a live floor that excludes it.
            const fMin = numOrNull(cc.fMin?.[i]), fMax = numOrNull(cc.fMax?.[i]);
            if ((cc.fN?.[i] ?? 0) > 0 && (noiseReading(fMin) == null || noiseReading(fMax) == null)) continue;
            ring.push({
              t0,
              floorN: cc.fN?.[i] ?? 0,
              floorSum: cc.fS?.[i] ?? 0,
              floorMin: fMin,
              floorMax: fMax,
            });
          }
          if (ring.length > 0) ctrlCoarse.push(...normalizeCtrlCoarse(ring));
        }
        // Route-failure rings (small, kept both tiers' rules aside — event history).
        if (obj.routeFails && typeof obj.routeFails === 'object') {
          for (const [k, v] of Object.entries(obj.routeFails)) {
            const id = Number(k);
            if (!Number.isInteger(id) || id <= 0 || !v || !Array.isArray(v.t)) continue;
            const ring: RouteFailureEvent[] = [];
            for (let i = 0; i < v.t.length && i < ROUTE_FAIL_RING; i++) {
              if (typeof v.t[i] !== 'number' || typeof v.a?.[i] !== 'number' || typeof v.b?.[i] !== 'number') continue;
              ring.push({ t: v.t[i], between: [v.a[i], v.b[i]] });
            }
            if (ring.length > 0) routeFails.set(id, ring);
          }
        }
        // Fine tier — only when the clock is trusted AND the snapshot is recent.
        if (!grace && !fineTooOld && obj.nodes && typeof obj.nodes === 'object') {
          for (const [k, cols] of Object.entries(obj.nodes)) {
            const id = Number(k);
            if (!Number.isInteger(id) || id <= 0 || !cols || !Array.isArray(cols.t)) continue;
            const ring: EvidenceSample[] = [];
            for (let i = 0; i < cols.t.length; i++) {
              const t = cols.t[i];
              if (typeof t !== 'number' || !Number.isFinite(t)) continue;
              const st = cols.st?.[i];
              ring.push({
                t,
                dTx: numOrNull(cols.dTx?.[i]),
                dTimeout: numOrNull(cols.dTo?.[i]),
                dDropTx: numOrNull(cols.dDr?.[i]),
                dRx: numOrNull(cols.dRx?.[i]),
                dFlaps: typeof cols.dF?.[i] === 'number' ? cols.dF[i] : 0,
                dRouteChanges: typeof cols.dRC?.[i] === 'number' ? cols.dRC[i] : 0,
                dS2Resync: typeof cols.dS2?.[i] === 'number' ? cols.dS2[i] : null,
                fresh: cols.fr?.[i] === 1,
                rtt: numOrNull(cols.rtt?.[i]),
                rssi: numOrNull(cols.rssi?.[i]),
                rateKbps: numOrNull(cols.rate?.[i]),
                routeKey: typeof cols.rk?.[i] === 'string' ? cols.rk[i] : null,
                status: typeof st === 'number' && st >= 0 && st <= 4 ? (st as NodeStatus) : NodeStatus.Unknown,
                lastSeen: numOrNull(cols.ls?.[i]),
                isListening: cols.il?.[i] == null ? null : cols.il[i] === 1,
                isFrequentListening: cols.ifl?.[i] == null ? null : cols.ifl[i] === 1,
              });
            }
            const bounded = ring.length > maxSamples ? ring.slice(ring.length - maxSamples) : ring;
            if (bounded.length > 0) fine.set(id, bounded);
            // Re-fold the rate run from the restored ring (v0.64.6), so a restart
            // does not blind rate-fallback until the route is seen at 100k again.
            const seeded = bounded.reduce<RateRun | null>(foldRateRun, null);
            if (seeded) rateRuns.set(id, seeded);
          }
        }
        // Rate runs (v0.64.6 review) — restored whatever the fine tier's fate,
        // overriding any run re-folded from the ring above: they exist precisely
        // for evidence older than the ring. A file written before they were
        // persisted keeps the re-fold.
        if (obj.rateRuns && typeof obj.rateRuns === 'object') {
          for (const [k, v] of Object.entries(obj.rateRuns)) {
            const id = Number(k);
            if (!Number.isInteger(id) || id <= 0 || !v || typeof v.rk !== 'string') continue;
            const bt = typeof v.bt === 'number' && Number.isFinite(v.bt) && v.bt >= 0 ? v.bt : 0;
            rateRuns.set(id, { routeKey: v.rk, sawHundred: v.sh === 1, belowTx: bt, firstBelowTxAt: numOrNull(v.fb), lastBelowTxAt: numOrNull(v.lb), rateKbps: numOrNull(v.r) });
          }
        }
        // Driver lifetimes (v0.77.3) — only while the driver can still be the
        // one the file describes: the host is on the boot that wrote it (a host
        // restart restarts a driver on it) and the save is young enough for
        // the fine ring. The boot is told by its start, now − uptime, within a
        // minute of the one saved: unlike the file's age against uptime, that
        // does not pass a reboot whose clock was restored behind the save.
        // Each node's first sample then checks its counters.
        const bootAt = numOrNull(obj.bootAt);
        const sameBoot = bootAt != null && Math.abs(now() - uptimeMs() - bootAt) <= 60_000;
        if (!fineTooOld && sameBoot && obj.lives && typeof obj.lives === 'object') {
          for (const [k, v] of Object.entries(obj.lives)) {
            const id = Number(k);
            if (!Number.isInteger(id) || id <= 0 || !v || typeof v !== 'object') continue;
            const tx = countOrNull(v.tx), to = countOrNull(v.to), dr = countOrNull(v.dr), rx = countOrNull(v.rx);
            if (tx == null || to == null || dr == null || rx == null) continue;
            const k0 = countOrNull(v.k0), a0 = countOrNull(v.a0);
            carriedLives.set(id, { at: { tx, timeout: to, dropTx: dr, rx }, seed: k0 != null && k0 >= 1 && a0 != null ? { k0, a0 } : null });
          }
        }
        // The symptom engine's carry (v0.79.3), at any age: the engine reads
        // each dwell again at its next tick, keeping the boot verdict it
        // carries (v0.79.5). On another boot only raised dwells, and no driver
        // start: that boot is a newer start of its own.
        const nodeDown: EvidenceCarry['nodeDown'] = [];
        if (obj.nodeDown && typeof obj.nodeDown === 'object') {
          for (const [k, v] of Object.entries(obj.nodeDown)) {
            const id = Number(k);
            if (!Number.isInteger(id) || id <= 0 || !v || typeof v !== 'object') continue;
            const s = numOrNull(v.s);
            if (s == null || s <= 0) continue;
            if (!sameBoot && v.l !== 1) continue;
            nodeDown.push({ nodeId: id, since: s, latched: v.l === 1, start: v.st === 1 });
          }
        }
        // The parts in repeaters' faults (v0.82.2), on any boot: the engine
        // drops the ones that have run out.
        const shared: NonNullable<EvidenceCarry['shared']> = [];
        for (const e of Array.isArray(obj.shared) ? obj.shared : []) {
          if (!Array.isArray(e) || e.length !== 4 || !e.every((v) => Number.isFinite(v) && v > 0)) continue;
          shared.push({ nodeId: e[0], rep: e[1], began: e[2], at: e[3] });
        }
        const df = numOrNull(obj.driverStart?.f), dt = numOrNull(obj.driverStart?.t);
        const driverStart = sameBoot && df != null && dt != null && df <= dt ? { from: df, to: dt } : null;
        // A driver link the server ended that the previous run saw no
        // handshake after (v0.79.5): on the same boot, and only when this
        // add-on was down no longer than DRIVER_DROP_CARRY_MS after the save
        // that wrote it.
        const dd = numOrNull(obj.driverDrop);
        carriedDrop = sameBoot && dd != null && dd > 0 && ageMs <= DRIVER_DROP_CARRY_MS ? dd : null;
        pendingCarry = { homeId: loadedHomeId, nodeDown, ...(shared.length > 0 ? { shared } : {}), driverStart };
        savedCarryKey = carryKeyOf(pendingCarry);
        log(`evidence: restored ${coarse.size} node(s) coarse${grace || fineTooOld ? '' : ` + ${fine.size} fine`} from ${path}`);
      } catch (e) {
        log(`evidence: load failed (${(e as Error).message}) — starting fresh`);
        fine.clear();
        coarse.clear();
        meta.clear();
        routeFails.clear();
        rateRuns.clear();
      }
      dirty = false;
      return fine;
    },

    save(): void {
      // The carry dirties the store too (v0.79.3): a driver restart seen, or a
      // node-down raised, while no sample was recorded (HA's roster stale
      // through a Z-Wave JS restart) must still reach disk.
      // Until the engine takes the carry a save writes back what was restored,
      // except the driver link's part (v0.79.5): the driver client was seeded
      // with the restored drop and ends it at its first handshake, so that
      // drop, written back as open after the handshake and re-stamped at every
      // save, would never age out, and the span the handshake closed it into
      // would be lost.
      const live = pendingCarry && opts.carry ? opts.carry() : null;
      const offered = pendingCarry && live
        ? { ...pendingCarry, driverStart: live.driverStart ?? pendingCarry.driverStart, driverDrop: live.driverDrop ?? null }
        : pendingCarry ?? opts.carry?.() ?? null;
      const carry = offered && offered.homeId != null && homeId != null && offered.homeId !== homeId ? null : offered;
      const carryKey = carry ? carryKeyOf(carry) : null;
      // An open driver drop is written at every save (v0.79.5), so the file's
      // save time is the last moment this run watched the link.
      if (!dirty && carryKey === savedCarryKey && carry?.driverDrop == null) return;
      try {
        const nodes: Persisted['nodes'] = {};
        for (const [id, ring] of fine) {
          if (!Number.isInteger(id) || id <= 0 || ring.length === 0) continue;
          const cols: FineCols = { t: [], dTx: [], dTo: [], dDr: [], dRx: [], dF: [], dRC: [], dS2: [], fr: [], rtt: [], rssi: [], rate: [], rk: [], st: [], ls: [], il: [], ifl: [] };
          for (const s of ring.slice(-maxSamples)) {
            cols.t.push(s.t);
            cols.dTx.push(s.dTx);
            cols.dTo.push(s.dTimeout);
            cols.dDr.push(s.dDropTx);
            cols.dRx.push(s.dRx);
            cols.dF.push(s.dFlaps);
            cols.dRC.push(s.dRouteChanges);
            cols.dS2!.push(s.dS2Resync);
            cols.fr.push(s.fresh ? 1 : 0);
            cols.rtt.push(s.rtt);
            cols.rssi.push(s.rssi);
            cols.rate.push(s.rateKbps);
            cols.rk.push(s.routeKey);
            cols.st.push(s.status);
            cols.ls.push(s.lastSeen);
            cols.il.push(s.isListening == null ? null : s.isListening ? 1 : 0);
            cols.ifl.push(s.isFrequentListening == null ? null : s.isFrequentListening ? 1 : 0);
          }
          nodes[String(id)] = cols;
        }
        const coarseOut: Persisted['coarse'] = {};
        // Prune at save time too, so the FILE never keeps a beyond-horizon
        // bucket. Memory is pruned only when a bucket is born (foldCoarse), so a
        // node that stopped sampling serves its old buckets until a restart.
        const saveCutoff = now() - coarseHorizonMs;
        for (const [id, ring] of coarse) {
          if (!Number.isInteger(id) || id <= 0) continue;
          const keep = ring.filter((b) => (bucketWorthPersisting(b) || now() - b.t0 < SAMPLED_KEEP_MS) && b.t0 >= saveCutoff);
          if (keep.length === 0) continue;
          const cols: CoarseCols = { t0: [], n: [], fN: [], iW: [], dTx: [], dTo: [], dDr: [], dRx: [], fl: [], rc: [], s2: [], s2N: [], rN: [], rS: [], rMin: [], rMax: [], ttN: [], ttS: [], rate: [] };
          for (const b of keep) {
            cols.t0.push(b.t0);
            cols.n.push(b.n);
            cols.fN.push(b.freshN);
            cols.iW.push(b.invalidW);
            cols.dTx.push(b.dTx);
            cols.dTo.push(b.dTimeout);
            cols.dDr.push(b.dDropTx);
            cols.dRx.push(b.dRx);
            cols.fl.push(b.flaps);
            cols.rc.push(b.routeChanges);
            cols.s2!.push(b.s2);
            cols.s2N!.push(b.s2N);
            cols.rN.push(b.rssiN);
            cols.rS.push(b.rssiSum);
            cols.rMin.push(b.rssiMin);
            cols.rMax.push(b.rssiMax);
            cols.ttN.push(b.rttN);
            cols.ttS.push(b.rttSum);
            cols.rate.push(b.rateMin);
          }
          coarseOut[String(id)] = cols;
        }
        let controller: CtrlCols | null = null;
        if (ctrlRing.length > 0) {
          controller = { t: [], dTx: [], dDr: [], nak: [], can: [], tAck: [], tRes: [], fr: [], bg0: [], bg1: [], bg2: [], bg3: [] };
          for (const s of ctrlRing) {
            controller.t.push(s.t);
            controller.dTx.push(s.dMsgTx);
            controller.dDr.push(s.dMsgDroppedTx);
            controller.nak.push(s.dNak);
            controller.can.push(s.dCan);
            controller.tAck.push(s.dTimeoutAck);
            controller.tRes.push(s.dTimeoutResponse);
            controller.fr.push(s.fresh ? 1 : 0);
            controller.bg0.push(s.bg0);
            controller.bg1.push(s.bg1);
            controller.bg2.push(s.bg2);
            controller.bg3.push(s.bg3);
          }
        }
        // Controller noise-floor coarse tier — pruned to horizon at save time
        // (mirrors the node coarse tier); empty buckets are omitted.
        let controllerCoarse: CtrlCoarseCols | null = null;
        const keepCtrl = ctrlCoarse.filter((b) => b.floorN > 0 && b.t0 >= now() - coarseHorizonMs);
        if (keepCtrl.length > 0) {
          controllerCoarse = { t0: [], fN: [], fS: [], fMin: [], fMax: [] };
          for (const b of keepCtrl) {
            controllerCoarse.t0.push(b.t0);
            controllerCoarse.fN.push(b.floorN);
            controllerCoarse.fS.push(b.floorSum);
            controllerCoarse.fMin.push(b.floorMin);
            controllerCoarse.fMax.push(b.floorMax);
          }
        }
        const rf: Persisted['routeFails'] = {};
        for (const [id, ring] of routeFails) {
          if (ring.length === 0) continue;
          rf[String(id)] = { t: ring.map((x) => x.t), a: ring.map((x) => x.between[0]), b: ring.map((x) => x.between[1]) };
        }
        const metaOut: Persisted['meta'] = {};
        for (const [id, m] of meta) {
          metaOut[String(id)] = { firstSeenAt: m.firstSeenAt, samples: m.samples, fresh: m.freshSamples, pa: m.probesAsked, pk: m.probesAnswered, ps: m.probesSelfProven, pe: m.probesEchoOnly, pu: m.probesAttribUnknown, pn: m.probesUnheard };
          Object.assign(metaOut[String(id)], { ra: m.probesReadAsked, rk: m.probesReadAnswered, rr: m.probeReroutes });
        }
        const runsOut: NonNullable<Persisted['rateRuns']> = {};
        for (const [id, run] of rateRuns) {
          runsOut[String(id)] = { rk: run.routeKey, sh: run.sawHundred ? 1 : 0, bt: run.belowTx, lb: run.lastBelowTxAt, r: run.rateKbps, fb: run.firstBelowTxAt };
        }
        // A node that has not sampled since the load keeps what was carried for
        // it, so a second restart before its first sample does not lose it; one
        // that has is written over with its own below.
        const livesOut: NonNullable<Persisted['lives']> = {};
        for (const [id, c] of carriedLives) {
          livesOut[String(id)] = { tx: c.at.tx, to: c.at.timeout, dr: c.at.dropTx, rx: c.at.rx, ...(c.seed ? { k0: c.seed.k0, a0: c.seed.a0 } : {}) };
        }
        for (const [id, c] of lastCounters) {
          const seed = rttSeeds.get(id);
          livesOut[String(id)] = { tx: c.tx, to: c.timeout, dr: c.dropTx, rx: c.rx, ...(seed ? { k0: seed.k0, a0: seed.a0 } : {}) };
        }
        const payload: Persisted = {
          v: SCHEMA_V,
          savedAt: now(),
          // The sibling stores' tag rule: a save before the bind (an open
          // driver drop forces one, v0.79.5) writes the tag the file was
          // loaded with. A null here would make the next run adopt the file
          // whatever network it binds, so a stick swapped meanwhile would
          // inherit this network's evidence and node-down dwells.
          homeId: tagToWrite(homeId, loadedHomeId),
          recordingSince: since,
          // Stamped on the FIRST save after the upgrade, so every node already
          // on the roster keeps the caveat and only nodes first seen from here
          // on shed it. Stamping at load instead would retire it for nodes
          // whose counters really do blend lanes.
          laneEpoch: laneEpoch ?? (laneEpoch = now()),
          // Same rule, same reason (v0.64.4).
          creditEpoch: creditEpoch ?? (creditEpoch = now()),
          nodes,
          coarse: coarseOut,
          controller,
          controllerCoarse,
          routeFails: rf,
          meta: metaOut,
          rateRuns: runsOut,
          lives: livesOut,
          bootAt: now() - uptimeMs(),
          ...(carry ? {
            nodeDown: Object.fromEntries(carry.nodeDown.map((d) => [String(d.nodeId), { s: d.since, ...(d.latched ? { l: 1 as const } : {}), ...(d.start ? { st: 1 as const } : {}) }])),
            ...(carry.shared?.length ? { shared: carry.shared.map((f): [number, number, number, number] => [f.nodeId, f.rep, f.began, f.at]) } : {}),
            ...(carry.driverStart ? { driverStart: { f: carry.driverStart.from, t: carry.driverStart.to } } : {}),
            ...(carry.driverDrop != null ? { driverDrop: carry.driverDrop } : {}),
          } : {}),
        };
        writeFileSync(tmp, JSON.stringify(payload), 'utf8');
        renameSync(tmp, path);
        dirty = false;
        savedCarryKey = carryKey;
      } catch (e) {
        (log.error ?? log)(`evidence: save failed (${(e as Error).message})`);
      }
    },

    reset(): void {
      fine.clear();
      coarse.clear();
      ctrlRing.length = 0;
      ctrlCoarse.length = 0;
      routeFails.clear();
      meta.clear();
      carriedLives.clear();
      lastCounters.clear();
      rttSeeds.clear();
      lastCtrl = null;
      rateRuns.clear();
      since = null;
      loadedHomeId = homeId;
      // Another network's node-down dwells and driver start are not this one's.
      pendingCarry = null;
      // Rewrite disk NOW — a crash between reset and the next flush must not
      // resurrect the previous network's evidence.
      dirty = true;
      this.save();
    },

    takeCarry(): EvidenceCarry | null {
      const c = pendingCarry;
      pendingCarry = null;
      return c;
    },

    carriedDriverDrop: () => carriedDrop,
  };
}
