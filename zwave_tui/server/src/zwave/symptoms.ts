/**
 * Symptom engine (M3, DESIGN.md §3.3) — pure functions that turn evidence +
 * baselines into ranked, provenance-carrying symptoms. Advisory-first: this
 * module only DESCRIBES what it sees; it never acts.
 *
 * Structure (from the design review):
 *  - Every detector always COMPUTES; dwell accumulates continuously and is never
 *    reset by another symptom (detection ≠ advice).
 *  - A correlation LADDER classifies mesh-level events by evidence strength —
 *    controller-degraded > flooding > interference(residual) — and demotes (not
 *    deletes) per-node symptoms under an active mesh event via `subsumedBy`.
 *  - Each symptom carries `basis` (measured vs inferred) so the UI never renders
 *    an inference in the same voice as a measurement.
 *
 * The dwell state that must persist across ticks lives in a caller-owned
 * `SymptomState` map (so this module stays pure); `detectSymptoms` reads and
 * updates it and returns the current symptom list.
 */

import type { SleeperWatch } from './missedReport';
import { repeatsFrames, type Burst } from './repeatedFrames';
import type { NodeSnapshot, ControllerSnapshot, NodeStatus } from '../types';
import { NodeStatus as NS } from '../types';
import { rawRttFrames, routeKeyVia, COARSE_BUCKET_MS, type CoarseBucket, type EvidenceSample, type ControllerSample, type NodeCoverage, type RateRun, type RttSeed } from './evidenceStore';
import type { BaselineStore, ContNormal } from './baselines';
import { medianNoiseFloor, DEFAULT_NOISE_FLOOR } from './health';

export type SymptomKind =
  | 'return-path-degraded'
  | 'chronic-return-path'
  | 'dead-flap'
  /**
   * A mains/listening node the driver has marked Dead, past a dwell (v0.37).
   *
   * Distinct from `dead-flap`, which needs three Alive↔Dead transitions and so
   * only ever fires on a node that is oscillating. The ordinary outage — node
   * dies, stays dead, is probed, comes back — produces one or two transitions
   * and was therefore invisible to this engine entirely: the symptom list never
   * mentioned it, and the M5 ledger never opened an episode, which meant
   * auto-ping's own efficacy against deadness could never accrue a single data
   * point. That is a strange gap for the one action allowed to run without a
   * human, whose autonomy this file justifies on the grounds that it
   * instruments itself.
   *
   * Also distinct from `quiet-node`, which is about SILENCE past a cadence on a
   * node that still reads Alive. Deadness is a driver verdict; silence is not.
   */
  | 'node-down'
  /**
   * A mains node that has not been HEARD FROM in far longer than the liveness
   * sweep's own cadence (v0.38) — reserved in DESIGN §3.3 and unemitted until
   * now, the last of the declared-but-unreachable kinds this cycle cleared.
   *
   * Distinct from `node-down`, which is the driver's own verdict after a failed
   * transmission. This fires EARLIER and from the opposite direction: the sweep
   * asks every listening node every `staleMs`, and an answered probe refreshes
   * `lastSeen`. So a mains node whose `lastSeen` has aged past several sweep
   * cadences means the probes are not landing — while the driver, which only
   * marks Dead REACTIVELY, still reports it Alive. That gap is the window in
   * which a node is already unreachable and nothing has said so yet.
   *
   * Gated on `isListening === true`: a battery or FLiRS device is silent
   * between wakeups by design, and calling that a symptom would make every
   * sleeping sensor a standing alert.
   */
  | 'quiet-node'
  /**
   * A SLEEPING node silent past the report interval it declares (v0.73.0):
   * its Wake Up interval, or a Configuration parameter labelled as a
   * heartbeat, read from the driver's value DB. `watch` past 1.5 intervals,
   * `warn` past 2.5, with one more interval when the silence spans the
   * controller's nightly radio-off (see missedReport.ts). The sleeping
   * counterpart of `quiet-node`; nothing is learned from traffic, so a device
   * that declares no interval is never watched.
   */
  | 'missed-report'
  /**
   * A node that keeps repeating its frames (v0.74.0): the driver dropped its S2
   * frames as duplicates in bursts, because the node did not hear the
   * controller's acknowledgement. The link works one way. `watch` while it has
   * had two bursts in 24 h, or one large one (see repeatedFrames.ts).
   */
  | 'repeated-frames'
  /**
   * A listening node that acknowledges the controller's requests while the
   * replies it owes keep going missing (v0.82.0), judged over the last 24 h of
   * the coarse tier. The return-path detectors read a 10-minute window that
   * needs 20 sends, which a quiet node never has, so a device that answered
   * none of its reads for a day was never judged. Opens no ledger episode:
   * an episode's verification reads would go to a node whose replies to them
   * go missing.
   */
  | 'missed-replies'
  | 'rate-fallback'
  | 'route-churn'
  | 's2-desync'
  | 'rtt-degraded'
  | 'weak-signal'
  | 'chatty-device'
  | 'ghost-suspect'
  | 'controller-degraded'
  | 'edge-cluster'
  | 'mesh-interference';

export type Severity = 'watch' | 'warn' | 'crit';

export interface EvidenceRef {
  label: string;
  value: string;
}

export interface Symptom {
  kind: SymptomKind;
  nodeId: number | null; // null = mesh/controller-scoped
  severity: Severity;
  sinceMs: number; // dwell start (epoch ms)
  basis: 'measured' | 'inferred';
  evidence: EvidenceRef[];
  narrative: string;
  /** id of an active mesh-level event this per-node symptom is demoted under. */
  subsumedBy?: string;
  /** For a multi-node symptom (edge-cluster): the affected member node ids.
   *  `nodeId` is then the SHARED node they depend on (the suspect), not a member. */
  members?: number[];
  /** Emitted from a HELD reading (v0.79.1: an rtt-degraded breach between
   *  sweeps). It keeps an episode that is already open alive and is shown, but
   *  never opens one: there is no new evidence to open it on. */
  held?: true;
  /** A member's own card under an edge cluster HELD because its head is off
   *  the roster (v0.82.0 review): that cluster's key. Shown, since no card
   *  for the cluster can be, but the cluster that would subsume it is live
   *  with its episode open, so the engine passes the card to the episode
   *  lifecycle as held: it keeps an open episode alive and opens none. */
  heldUnder?: string;
  /** A node-down that a shown quiet-node, or missed-report (v0.82.3), was
   *  handed to (v0.82.0 review): when the problem began, the earlier of that
   *  symptom's start and node-down's
   *  own (a node-down armed before an Unknown spell the quiet-node matured in
   *  began first). HA's recommendation measures its persistence from it;
   *  `sinceMs` stays node-down's own dwell start. */
  problemSinceMs?: number;
  /** A quiet-node judged on a tick its node read Dead (v0.82.0 review), still
   *  shown while node-down arms. Its card and HA's recommendation take
   *  node-down's step from this, not from the live roster, which is refreshed
   *  apart from the tick, so they agree with the narrative and evidence the
   *  same tick wrote. */
  nodeDead?: true;
}

/** Caller-owned dwell state — one entry per (nodeId,kind) currently breaching.
 *  `hits` counts EVALUABLE breaching observations (not wall-clock ticks) so a
 *  "chronic" verdict means the badness was actually seen repeatedly, never just
 *  "first seen N days ago with an unknown quiet middle" (v0.14 review). */
export interface DwellEntry {
  since: number;
  lastSeen: number;
  hits: number;
  /** A matured symptom HELD: not emitted while held, but live for the episode
   *  lifecycle and the activity log. Either it cannot be judged: s2-desync
   *  (v0.76.0) through a dark lane, its 30-min window judged on recency alone
   *  until no unseen sample is left in it; missed-replies (v0.82.0) while its
   *  24 h window cannot be judged, for up to MISSED_REPLY_WINDOW_MS after it
   *  was last judged. Or it is not shown while its breach (the cluster's
   *  quorum, the mesh breadth), still checked on every tick, goes on (v0.82.0
   *  review): a shown edge-cluster under a mesh or controller event or with
   *  its head off the roster, a shown mesh-interference under
   *  controller-degraded. */
  held?: true;
  /** missed-replies (v0.82.0): matured once, so the hold rule judges it from
   *  then on and it is shown with its first `since`, whatever the clock does. */
  raised?: true;
  /** node-down (v0.82.0 review): the earlier of its own `since` and that of
   *  the shown quiet-node handed to it, carried onto the symptom as
   *  `problemSinceMs`. In memory only. */
  handedSince?: number;
  /** edge-cluster (v0.82.1): when each member's route in use last ran through
   *  the head while the cluster was shown or held, so it outlives a member's
   *  brief failover. */
  onHead?: Map<number, number>;
  /** rtt-degraded (v0.79.1): the newest fresh reading of a MATURED breach —
   *  the average, what was judged against the line after the restart
   *  allowance, its time, and the two newest raw round trips — kept so the
   *  breach can be held and shown through the silence between sweeps, which
   *  outlasts the fine ring. */
  rtt?: { avg: number; judged: number; residue: number; t: number; raw: number[]; answeredAt?: number };
  /** rtt-degraded (v0.79.2): a round trip that may end or stretch the hold
   *  and is waiting for its confirmation probe. `normal`: a normal one with no
   *  normal one behind it; while it waits, silence does not hold the breach.
   *  `reroute`: a slow one read across a route change; it does not refresh the
   *  kept reading, which holds to its own deadline meanwhile. */
  rttDoubt?: { t: number; kind: 'normal' | 'reroute' };
  /** node-down (v0.79.2): raised once, so a later change of the node's
   *  capability flags cannot lengthen its dwell and withdraw it. */
  latched?: true;
  /** node-down (v0.79.3): judged a start death once, so it stays one — a
   *  later driver restart, or a deploy that carries only the newest, cannot
   *  shorten its dwell to the 5-minute one. Its absence is a verdict too
   *  (v0.79.5): the host's boot is judged at the death's first Dead reading
   *  only, so a dwell without it is not judged against the boot again. */
  start?: true;
}
/** Since when a node has had a problem of one kind (v0.82.2), and when it was
 *  last seen; keyed as the dwells are. It outlives the dwell, which ends on the
 *  first tick without the breach: a loss rate about its limit crosses it many
 *  times an hour, and dated anew each time it began with nothing. */
export interface ProblemSpan { first: number; last: number }
/** A node's part in the fault of a repeater (v0.82.2): when the problem that
 *  linked it to another node's began, and when it last counted in the
 *  repeater's edge-cluster, shown or held. Keyed `node:repeater`, apart from
 *  the cluster's dwell, which goes when the cluster is cleared. */
export interface SharedFault { began: number; at: number }
export type SymptomState = Map<string, DwellEntry> & { problems?: Map<string, ProblemSpan>; shared?: Map<string, SharedFault> };

/** A span the Z-Wave JS driver started within (v0.79.3): `from` ≤ the start ≤
 *  `to`. A host boot is a point (from = to); a restart seen over the driver
 *  link runs from the server ending the link to the next handshake. `boot`
 *  marks the host's boot (v0.79.5), which node-down judges at a death's first
 *  Dead reading only. */
export interface DriverStart { from: number; to: number; boot?: true }

/** One node's node-down dwell, carried across a restart of this add-on
 *  (v0.79.3). */
export interface NodeDownCarry { nodeId: number; since: number; latched: boolean; start: boolean }

/** One node's part in a repeater's fault, carried the same way (v0.82.2). */
export interface SharedFaultCarry { nodeId: number; rep: number; began: number; at: number }

export interface DetectInput {
  now: number;
  nodes: NodeSnapshot[];
  controller: ControllerSnapshot | null;
  baselines: BaselineStore;
  /** Latest fine sample per node (newest). */
  latest: (nodeId: number) => EvidenceSample | undefined;
  /** Recent fine ring per node (for windowed rates + flaps). */
  recent: (nodeId: number) => EvidenceSample[];
  controllerSamples: () => ControllerSample[];
  coverage: (nodeId: number) => NodeCoverage | null;
  /** The node's per-route rate run (v0.64.6) — what that route has carried in
   *  acknowledged transmissions, kept by the store so it outlives the fine
   *  window a sweep-only node's next transmission does not arrive inside. */
  rateRun: (nodeId: number) => RateRun | null;
  /** The first fresh RTT reading of the driver's current lifetime (v0.77.1),
   *  which bounds what the restart burst can still add to the average. */
  rttSeed: (nodeId: number) => RttSeed | null;
  /** Whether a one-probe confirmation can ever reach this node (v0.78.0): a
   *  ping candidate on an install whose auto-ping runner exists. Where none can,
   *  rtt-degraded starts on the newest round trip alone. Absent reads as no. */
  rttConfirmable?: (node: NodeSnapshot) => boolean;
  /** Told when the average breaches on ONE slow round trip that nothing backs
   *  yet, on a node a confirmation can reach (v0.78.0) — and, in a matured
   *  breach that can still be held, about one normal round trip or one slow
   *  one read across a route change (v0.79.2) — and about our probe's answer
   *  that the driver counted no transmission for (v0.80.3), whose frame has
   *  no round trip (`raw` null). The caller decides whether a probe may be
   *  owed for it; the detector only says so. */
  rttSuspect?: (nodeId: number, frame: { t: number; raw: number | null }) => void;
  /** Told on every tick a node's RTT average is over the line, started or not
   *  (v0.78.0). Until then the average alone armed the dwell, and arming is
   *  what kept such a reading out of the baseline; the caller now holds it out
   *  on this. Absent, nothing is told. */
  rttOverLine?: (nodeId: number) => void;
  /** Told each node missed-replies judged this tick (v0.82.0), so the engine's
   *  unmeasured count reads the verdict of the tick whose symptoms are shown,
   *  not one recomputed later against a roster that has moved on (review). */
  missedReplyRated?: (nodeId: number) => void;
  /** Told the key of a MATURED held entry dropped with no verdict, neither
   *  seen to end nor shown again (v0.82.0 review): its hold ran out with no
   *  tick able to judge it (s2-desync a whole window through a dark lane,
   *  missed-replies a day), or the controller event a shown mesh-interference
   *  was held under ended with its breadth between the release and raise
   *  lines. The Log calls it withdrawn, not cleared: nothing saw it end. */
  heldExpired?: (key: string) => void;
  /** Told the key of a SHOWN symptom dropped because another kind on the same
   *  node took it over this tick (v0.82.0 review): a quiet-node whose node
   *  reads Dead, on the tick node-down is raised on it. The Log calls it
   *  handed over, not cleared: the node did not come back. */
  handedOver?: (key: string, to: SymptomKind) => void;
  /** The CONFIGURED liveness-sweep cadence in ms (v0.63.0), or undefined when
   *  the sweep is off. quiet-node's dwell is derived from this rather than from
   *  the default the constant was written against — on an install that
   *  lengthened the cadence, the detector fired before one sweep had asked. */
  sweepMs?: number;
  /** When our own measurement read last re-routed this node (v0.79.2). A
   *  failover of our routed read changes the route without a driver-reported
   *  route change in the sample, and its round trip carries the failed first
   *  attempt. Absent reads as never. */
  ownRerouteAt?: (nodeId: number) => number | null;
  /** When our own measurement probe (sweep or verification) was last sent to
   *  this node (v0.80.3). An answered probe whose frame the driver counted no
   *  transmission for carries no round trip; this tells such an answer apart
   *  from the node's own receive-only report. Absent reads as never. */
  measuredProbeAt?: (nodeId: number) => number | null;
  /** How long after such a probe its answer can land on a sample (v0.80.3):
   *  the engine's probe settle span. Absent: PROBE_ANSWER_SPAN_MS. */
  probeAnswerSpanMs?: number;
  /** When the Z-Wave JS driver is KNOWN to have started (v0.79.3), each as the
   *  span it started within. A node auto-ping does not probe that this run
   *  first sees Dead inside a span, or up to NODE_DOWN_START_WINDOW_MS after
   *  it, gets the long node-down dwell. Only positive evidence is a start: the
   *  host's boot, a driver link the server ended and a later handshake, or
   *  such a span carried from the previous run on the same boot. This
   *  add-on's own start is NOT one (v0.79.2 read every handshake as a start,
   *  its own first included), though its first handshake can close a span
   *  the previous run opened (v0.79.5). The boot (`boot`) is judged at a
   *  death's first Dead reading only, the other spans on every tick
   *  (v0.79.5). Absent or empty reads as no known start. */
  driverStarts?: readonly DriverStart[];
  /** Store-level: epoch ms evidence collection began (coverage floor). */
  recordingSince: () => number | null;
  /** A sleeping node's missed-report watch status, or null for a node that
   *  does not sleep (v0.73.0). */
  sleeperWatch: (node: NodeSnapshot) => SleeperWatch | null;
  /** The node's duplicate-frame bursts in the last 24 h (v0.74.0). */
  duplicateBursts: (nodeId: number) => Burst[];
  // No `hasRealNoise` (removed v0.75.2): whether the floor is measured is read
  // from `controller.backgroundRSSI` by the same rule that computes it.
  /** The node's coarse tier, sorted ascending by t0 (v0.82.0: missed-replies
   *  reads it; removed in v0.79.5 when no detector did). Read-only. */
  coarse: (nodeId: number) => readonly CoarseBucket[];
}

// ── Tunables (documented; ship as constants — shareability rule) ─────────────
export const DWELL_MS = 5 * 60_000; // a breach must persist 5 min to surface
/**
 * Counted below-100k readings on one route before rate-fallback may arm
 * (v0.64.6). One is a single-exchange retry, which DESIGN §3.3 names as a
 * confound: on the reference mesh every onset through v0.64.5 was one sweep
 * ping going out at 40 kbit/s with 3 routing attempts, and the next frame was
 * back at 100k. What counts as a reading is decided in evidenceStore.foldRateRun.
 */
const RATE_FALLBACK_MIN_TX = 2;
/**
 * Silence past which a MAINS node is a `quiet-node` (v0.38).
 *
 * Deliberately several times the liveness sweep's default cadence (120 min), so
 * this only fires once at least two sweeps have asked and produced nothing —
 * one unanswered probe is ordinary transient loss, measured at ~2 % on the
 * reference mesh, and would make this a nightly false alarm.
 */
const QUIET_MS = 6 * 60 * 60_000;
/**
 * The multiple of the sweep cadence this dwell represents (v0.63.0).
 *
 * `QUIET_MS` was a hardcoded 6 h chosen as "several times the liveness sweep's
 * DEFAULT cadence (120 min)" — but the cadence is configurable, and on an
 * install that lengthened it this detector fired before even one sweep had
 * asked, which is precisely the false alarm the constant exists to prevent.
 * Derived from the live config instead, with the old value as the floor so no
 * existing install becomes MORE trigger-happy.
 */
const QUIET_SWEEPS = 3;
export const WINDOW_MS = 10 * 60_000; // windowed-rate lookback
const MIN_WINDOW_TX = 20; // minimum successful sends for a rate to be meaningful
const TIMEOUT_RATE_ABS = 0.15; // chronic absolute threshold (health-check rubric)
/** The tolerance a SUM of per-half-hour shares is held to the absolute line
 *  with (v0.82.0 review). The rule is inclusive, and shares such as 3/10 are
 *  inexact in binary: ten half-hours of 3/10 and ten answered sum to
 *  2.9999999999999996, under the 3 of 0.15 × 20, so a node exactly on
 *  the line was cleared or never raised. 1e-9 is orders above the
 *  rounding of 48 summed shares and far below any difference the 15 %
 *  line is meant to draw. */
const SHARE_SUM_TOLERANCE = 1e-9;
const TIMEOUT_RATE_MULT = 3; // relative: window rate ≫ this × baseline
export const CHRONIC_DAYS_MS = 2 * 24 * 60_000 * 60; // 2 days sustained → chronic
// missed-replies (v0.82.0): requests acknowledged, replies missing, over a day.
// Read from the coarse tier (30-min buckets): a quiet node never fills the
// 10-minute window the return-path detectors need (MIN_WINDOW_TX). Over 14
// days of the reference mesh no healthy node's 24 h window reached 25 %; the
// worst was 9 % (3 timeouts in 35 sends).
export const MISSED_REPLY_WINDOW_MS = 24 * 60 * 60_000;
const MISSED_REPLY_MIN_TIMEOUTS = 4; // at least this many missed replies…
const MISSED_REPLY_MIN_RATE = 0.25; // …at least this share of acknowledged sends…
const MISSED_REPLY_MIN_BUCKETS = 3; // …in at least this many half-hours…
const MISSED_REPLY_IN_A_ROW = 2; // …the newest this many judged half-hours all missed
const MISSED_REPLY_HEAVY_SHARE = 0.5; // …and the misses at the hold line per half-hour, or the newest MISSED_REPLY_IN_A_ROW closed judged ones each this share missed with every miss of the day in the newest run
const MISSED_REPLY_CLEAR_IN_A_ROW = 3; // a raised one clears after this many answered in a row…
const MISSED_REPLY_CLEAR_AFTER_MS = 6 * 60 * 60_000; // …the newest begun at least this long after the newest miss's half-hour began
const MISSED_REPLY_RECENT_MS = 3 * 60 * 60_000; // to RAISE, the newest miss's half-hour begun less than this ago…
const MISSED_REPLY_RECENT_MARGIN_MS = 60 * 60_000; // …or than the sweep cadence plus this
const RTT_Z = 4; // z-score over route-stratified baseline
/**
 * The fixed RTT ceiling (v0.79.0): a raw round trip over it is slow on any
 * route, so it needs no learned normal to be called slow.
 *
 * WHY A CEILING AT ALL. The learned normal is route-stratified: `baselines.ts`
 * empties a node's RTT bands on every route change, and a band needs about 23
 * fresh readings to graduate — about 12 days for a node that only the 2-hourly
 * sweep talks to. A node that re-routes even once a week therefore never has a
 * normal, and the routed nodes, the ones most likely to degrade, re-route
 * most. On the reference mesh (2026-11-13) 23 of 38 nodes had no graduated RTT
 * band at all. The nodes that slow down are the ones that re-route, so a
 * slowdown tends to arrive with no yardstick. In the days that followed, mains
 * nodes with no graduated band ran 370–880 ms round trips with no verdict, one
 * of them 880 and then 837 ms on consecutive readings.
 *
 * WHY 300 ms. Every graduated line on that mesh was 57–124 ms (median + 4
 * scales), so the ceiling sits more than twice over the highest. Over 14 days
 * of the coarse tier, none of the nine nodes that held one direct route and a
 * graduated normal throughout had two consecutive round trips over 250 ms.
 * Replayed over the same 14 days under the rule below (average over the line,
 * two round trips over it), the ceiling starts 37 breaches on 10 mains nodes,
 * among them a slowdown of 378–525 ms round trips on six consecutive sweeps
 * that no learned line was there to see. A slowdown under the ceiling on a
 * node with no normal is still not flagged: this catches the severe ones.
 *
 * The same start rule applies as against a learned line: the AVERAGE must be
 * over the ceiling, and the two newest raw round trips too. From a 30 ms
 * average that takes several slow round trips in a row (two at 880 and 837 ms,
 * three at 525 ms, five at 400 ms). One frame over about 1.1 s lifts the
 * average over on its own, but it cannot start a breach: the pair rule asks
 * for a confirmation probe, and the probe's answer must be slow too.
 *
 * It applies only where a confirmation probe can reach the node (a mains
 * ping candidate): a sleeping or FLiRS node's round trips can include its
 * wake-up, and the two-round-trip start rule needs the probe to pair them.
 */
export const RTT_CEILING_MS = 300;

/**
 * How far past the sweep's cadence a MATURED rtt-degraded breach is held when
 * no fresh reading is left in the window (v0.79.1).
 *
 * RTT is a level, read only when something talks to the node. On a node only
 * the sweep talks to, the breach's last reading leaves the 10-minute window
 * long before the next one arrives. Until v0.79.1 that cleared the symptom as
 * if the node had recovered: the episode's confirmation burst then found it
 * still slow, a new breach started, and one slowdown became an episode about
 * every 27 minutes, 10 probes each. On the reference mesh one 4.75-hour
 * slowdown became 10 episodes and 113 probes, and the symptom read absent for
 * 43 % of it.
 *
 * Held, the breach stands on its last slow round trip. The hold ends at the
 * configured sweep cadence plus this margin after that round trip, or, once
 * per kept reading, after our own probe's answer that the driver counted no
 * transmission for (v0.80.3, unmeasuredProbeAnswer); a newer
 * round trip decides it sooner, and the breach lets go as before. A read that
 * comes after the deadline (a pause, a probe hold, a long sweep queue) finds it
 * let go, and the pair rule starts it again. With the sweep off, or on a node
 * no probe can reach, nothing is held.
 */
export const RTT_HOLD_MARGIN_MS = 30 * 60_000;

/**
 * How long a node auto-ping does not probe must read Dead, when this run first
 * saw it Dead within NODE_DOWN_START_WINDOW_MS of a known driver start
 * (`DetectInput.driverStarts`), before node-down (v0.79.2; v0.79.3: known
 * starts only). Any other death keeps DWELL_MS.
 *
 * After a driver start the driver marks some FLiRS nodes Dead and they read
 * Alive again on their own later: on the reference mesh one FLiRS motion
 * sensor read Dead after each of four driver restarts in eight days and was
 * back 13, 38, 46 and 48 minutes later, another once for 9 minutes, and each
 * time node-down raised a critical card and the degraded alarm. The cost: a
 * real outage of such a node right at a driver start is raised after 90
 * minutes instead of 5, while Home Assistant's own status shows it Dead. A
 * reading that is still Dead past 90 minutes is raised then.
 */
export const NODE_DOWN_START_DWELL_MS = 90 * 60_000;
/** How long after a known driver start a death first seen counts as a start
 *  death (v0.79.2). */
export const NODE_DOWN_START_WINDOW_MS = 10 * 60_000;

/**
 * The line an RTT reading is judged against (v0.79.0), and where it came from.
 *  - `learned`: the band's median + RTT_Z scales.
 *  - `capped`: that learned line was over RTT_CEILING_MS, so the ceiling is
 *    the line (a band can graduate while the node is already slow).
 *  - `ceiling`: the current time-of-day band has not graduated, so the
 *    ceiling alone is the line.
 */
export interface RttYardstick {
  line: number;
  basis: 'learned' | 'capped' | 'ceiling';
}

/**
 * Pick the line for one node (v0.79.0). `norm` is the node's RTT normal for the
 * current time-of-day band (null when the store has never seen the node), and
 * `confirmable` whether a confirmation probe can reach it. Null means the node
 * is not judged at all: no graduated band, and no probe to pair a ceiling
 * breach with.
 *
 * One definition, used by the detector, the engine's coverage count and the
 * DETAIL row, so the three cannot disagree about which nodes are judged.
 */
export function rttYardstick(norm: ContNormal | null, confirmable: boolean): RttYardstick | null {
  if (norm?.ready) {
    const learned = norm.median + RTT_Z * norm.scale;
    // Equal is not over: only a line strictly above the ceiling is capped. A
    // node no probe can reach keeps its learned line, since nothing could pair
    // a ceiling breach for it.
    return confirmable && learned > RTT_CEILING_MS
      ? { line: RTT_CEILING_MS, basis: 'capped' }
      : { line: learned, basis: 'learned' };
  }
  return confirmable ? { line: RTT_CEILING_MS, basis: 'ceiling' } : null;
}
/**
 * The highest first-after-restart RTT the fixed half of `rttRestartResidue`
 * allows for (v0.77.1). The highest restart-seeded reading in the reference
 * mesh's 14-day store, across four driver restarts (10-16..10-26), was about
 * 1.39 s (node 63, rebuilt from a two-reading 30-min bucket and the decay that
 * followed it), and 2 s is the RTT histogram's top finite edge.
 */
export const RTT_SEED_MAX_MS = 2000;

/**
 * How far above `median` a node's RTT average can still be pushed by what the
 * driver measured right after it started (v0.77.1).
 *
 * The average lives in driver memory only, so every restart re-seeds it with
 * one measurement taken inside the restart's own burst, and each acknowledged
 * transmission after that keeps 0.75 of it (the source is cited at
 * evidenceStore.rawRttOf). With `commandsTX` measurements in the average the seed
 * still weighs 0.75^(commandsTX − 1), so a seed of at most RTT_SEED_MAX_MS adds
 * at most 0.75^(commandsTX − 1) × (RTT_SEED_MAX_MS − median).
 *
 * When the store holds the first fresh reading of this lifetime (`seed`: the
 * average `a0` at `k0` transmissions), everything measured up to it adds
 * exactly 0.75^(commandsTX − k0) × (a0 − median), and the smaller of the two is
 * used. Most nodes' first reading after a restart is already normal (27–33 of
 * 38 per restart on the reference mesh), so their allowance is gone within a
 * few transmissions. The store carries the seed over an add-on restart
 * (v0.77.3); when it cannot, `a0` is the first reading after that restart,
 * whose excess this then allows for at that reading, up to the ceiling — all
 * of it while the lifetime is young.
 *
 * On the reference mesh the large seeds were about 0.7–1.4 s on nodes that sit
 * at 20–60 ms and decayed along that curve (node 63 after the 10-24 restart:
 * about 1390 → 1046 → 798 → 612 → … → 65 ms by its 17th reading). Every fresh
 * stats event from such a quiet node re-tripped rtt-degraded for hours: nine
 * 5–8 min blips in the 5 h after that restart, against 1–7 symptom onsets a
 * day before.
 *
 * No transmission yet in this lifetime (commandsTX 0, which is also what a node
 * with no statistics reads) means no measurement for the seed to be in, so no
 * allowance: a reading still held from before the restart is not this
 * lifetime's.
 */
export function rttRestartResidue(commandsTX: number, median: number, seed?: RttSeed | null): number {
  if (!Number.isFinite(commandsTX) || commandsTX < 1) return 0;
  const k = Math.floor(commandsTX);
  const ceiling = 0.75 ** (k - 1) * Math.max(0, RTT_SEED_MAX_MS - median);
  if (!seed || seed.k0 > k) return ceiling;
  return Math.min(ceiling, 0.75 ** (k - seed.k0) * Math.max(0, seed.a0 - median));
}

/**
 * What the RTT baseline fold holds a reading `rtt` back on (v0.77.3): the
 * restart residue against the band's median, or, when the band has learned
 * nothing, against the node's own average since the seed. The detector
 * (v0.79.0) takes this allowance for a graduated band, where it is exactly
 * `rttRestartResidue` against that band's median, and for an empty one. For a
 * band that has not graduated it passes no normal, so the seed is measured
 * against the average since the seed even where this fold uses the median.
 *
 * A band with any data has a median of at least 5 ms (the first bin's centre);
 * an empty one reports 0. A route change empties every band of a node, so a
 * re-routed node measured against 0 had its whole round trip counted as
 * restart and a normal reading held until 0.75^(commandsTX − k0) × a0 fell
 * under 8 ms (live 10-28: four of 38 nodes held for that alone). An empty band
 * is never ready, so this only ever cost learning.
 *
 * Instead: with r = 0.75^(commandsTX − k0), the average is r × a0 plus (1 − r)
 * × the weighted mean of what the driver measured after the seed, so that mean
 * is (rtt − r × a0) / (1 − r), free of everything measured up to k0. Against it
 * the seed's share of `rtt` is exactly rtt − mean: about zero for a node whose
 * seed was normal, the decaying excess for one whose seed was not. At the seed
 * reading itself nothing has been measured since, and a node with no seed has
 * nothing to measure it against, so both are held against 0 while the restart
 * can still be in them.
 *
 * Like the bound itself, this takes the reading's count and average to be from
 * the same statistics event, with one measurement per transmission. A sample
 * that caught commandsTX moved ahead of the average (the settle rule keeps most
 * out) reads the seed as the node's own average and lets one reading into an
 * empty band; the old measure against 0 held it.
 */
export function rttFoldResidue(commandsTX: number, rtt: number, norm: { median: number } | null, seed: RttSeed | null): number {
  if (norm != null && norm.median > 0) return rttRestartResidue(commandsTX, norm.median, seed);
  if (!seed || Math.floor(commandsTX) <= seed.k0) return rttRestartResidue(commandsTX, 0, seed);
  const r = 0.75 ** (Math.floor(commandsTX) - seed.k0);
  return rttRestartResidue(commandsTX, (rtt - r * seed.a0) / (1 - r), seed);
}
const WEAK_MARGIN_DB = 7; // direct-node weak-signal margin
const WEAK_TIMEOUT_RATE = 0.05; // weak-signal corroboration on a MEASURED window (≥ MIN_WINDOW_TX sends)
// weak-signal corroboration on an UNMEASURED window: a delivery-failure EVENT this recent.
// = MAX_DETECTOR_WINDOW_MS in evidenceStore, so the fine ring is guaranteed to hold it.
export const WEAK_EVENT_LOOKBACK_MS = 30 * 60_000;
const FLAPS_WINDOW = 3; // ≥3 Alive↔Dead transitions in the window
// Route churn: the mesh re-deciding how to reach a node. A single change is
// normal (that IS the mesh healing); repeated changes inside one window mean it
// cannot settle. Set above FLAPS_WINDOW because a route change is a cheaper,
// more common event than a Dead transition — 2 would fire on healthy re-routing.
const ROUTE_CHURN_WINDOW = 4; // ≥4 LWR changes in the window
const S2_WINDOW_MS = 30 * 60_000; // S2 SPAN-resync lookback (sparser than counters)
const S2_ABS = 12; // resyncs in the window before it is a symptom (occasional resync is normal S2)
const S2_WARN_MULT = 3; // 3× the threshold escalates watch → warn
// Recency conjunct = DWELL_MS, deliberately: a recency window LONGER than the
// dwell recreates the illusory-dwell flaw in miniature (a burst stays "recent"
// past the dwell and matures anyway). An ongoing storm at ≥12/30m has events
// in any 5-min slice; one that pauses longer has, for now, stopped.
const S2_RECENT_MS = DWELL_MS;
const RX_FLOOD_MULT = 20; // dRx rate orders-of-magnitude over the mesh median
const GHOST_MIN_COVERAGE_MS = 3 * 24 * 60_000 * 60; // ≥3 days observed, zero comms
const CTRL_DEGRADED_ABS = 5; // controller NAK+CAN+timeoutACK per window
const MESH_ACTIVE_FRACTION = 0.35; // fire: ≥35% of ACTIVE nodes degraded
const MESH_RELEASE_FRACTION = 0.2; // hold: stays active until it dips below this (hysteresis)
const MESH_MIN_ACTIVE = 8; // never call it "mesh-wide" on a handful of active nodes
const MESH_MIN_DEGRADED = 3; // and never on a coincidental pair
const CHRONIC_MIN_HITS = 400; // evaluable-bad observations before "chronic" (≫ wall-clock alone)
const EDGE_MIN_MEMBERS = 2; // a shared-repeater cluster needs ≥2 degrading dependents (a single is a per-node symptom)
const EDGE_SUFFIX = ':edge-cluster'; // dwell-key suffix for edge-cluster (for stale-key cleanup)
const SWEEP_DEFAULT_MS = 120 * 60_000; // the liveness sweep's default cadence, the edge-cluster span's with the sweep off
/**
 * How long a node that counted in a repeater's shown cluster is part of that
 * fault (v0.82.2 review): it counts there with any problem it has, without a
 * start near another node's.
 *
 * A failing repeater still lets frames through at 100k. Two sweeps of those end
 * a slow stretch (RATE_STEADY_MS), and the next one is dated hours after its
 * neighbours': of three devices slow behind one repeater for three days, two
 * read 100k twice, half a day apart, and the card was logged cleared for good
 * with all three slow again. At the default cadence a sweep-read device needs
 * six hours at least to be read slow twice after that, more when another frame
 * gets through; a day covers it. A cluster its members make again, by whatever
 * problems, starts the day anew: two devices whose own troubles overlap daily
 * stay paired until a day has passed without.
 */
export const SHARED_FAULT_MS = 24 * 60 * 60_000;

function key(nodeId: number | null, kind: SymptomKind): string {
  return `${nodeId ?? 'mesh'}:${kind}`;
}

/** A time apart, rounded up (v0.82.2): minutes below ten hours, then hours. */
function apartText(ms: number): string {
  const min = Math.max(1, Math.ceil(ms / 60_000));
  return min < 600 ? `${min} min` : `${Math.ceil(min / 60)} h`;
}

/** Update dwell for a (node,kind) breach; return the dwell-start once it has
 *  persisted ≥ DWELL_MS, else null (still arming). Clears when not breaching. */
function dwell(state: SymptomState, k: string, breaching: boolean, now: number, dwellMs = DWELL_MS): number | null {
  if (!breaching) {
    state.delete(k);
    return null;
  }
  const e = state.get(k);
  if (!e) {
    state.set(k, { since: now, lastSeen: now, hits: 1 });
    return null;
  }
  e.lastSeen = now;
  e.hits += 1;
  return now - e.since >= dwellMs ? e.since : null;
}

/** Whether a round trip was read across a route change (v0.79.2): the sample
 *  that carried it, or the next one (the trailing statistics emit carries the
 *  route), reported one, or our own routed read failed over within the same
 *  span (the store books that one apart from the driver's route changes). */
function routeChangedOn(samples: EvidenceSample[], t: number, ownRerouteAt: number | null): boolean {
  if (ownRerouteAt != null && Math.abs(ownRerouteAt - t) <= ROUTE_READ_SPAN_MS) return true;
  return samples.some((s) => s.t >= t && s.t - t <= ROUTE_READ_SPAN_MS && (s.dRouteChanges ?? 0) > 0);
}
const ROUTE_READ_SPAN_MS = 15_000;

/**
 * How long after our probe is sent its answer can still land on a sample
 * (v0.80.3), when the caller does not say: the reply arrives within seconds,
 * and the next evidence sample (10 s by default) carries it. The engine passes
 * its own probe settle span, which grows with a slower sample cadence.
 */
export const PROBE_ANSWER_SPAN_MS = 30_000;

/**
 * Whether `s` is our own probe's answer that the driver counted no
 * transmission for (v0.80.3): the node replied, but no round trip was
 * measured, so the reply cannot refresh a held breach's reading.
 *
 * `s` is the newest fresh sample in the window; `probeAt` is when our last
 * sweep or verification probe to the node was sent (null: none known);
 * `keptT` is the time of the held reading's last counted round trip;
 * `spanMs` is how long after the probe its answer can land on a sample.
 */
export function unmeasuredProbeAnswer(s: EvidenceSample, probeAt: number | null, keptT: number, spanMs = PROBE_ANSWER_SPAN_MS): boolean {
  // A probe at or before the kept round trip is the one that measured it: its
  // answer is already counted, and extending from it would chain on old evidence.
  if (probeAt == null || probeAt <= keptT) return false;
  // The answer lands on a sample after the probe left, inside the span; a reply
  // later than that is the node's own report, not ours.
  if (s.t < probeAt || s.t - probeAt > spanMs) return false;
  // Answered (a frame came back) with no transmission counted. An unknown
  // count (dTx null: a counter reset or an implausible window) is not a zero.
  return s.fresh && s.dTx === 0 && (s.dRx ?? 0) > 0;
}

/** The newest sample within the window that is FRESH and has a usable value —
 *  so a dwell gated on a per-tick freshness flag isn't reset every non-fresh
 *  tick (v0.14 review: rtt/weak-signal almost never matured). */
function latestFresh<T>(samples: EvidenceSample[], now: number, pick: (s: EvidenceSample) => T | null, windowMs = WINDOW_MS): T | null {
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i];
    if (now - s.t > windowMs) break;
    if (!s.fresh) continue;
    const v = pick(s);
    if (v != null) return v;
  }
  return null;
}

/** Windowed timeout rate over a node's recent fine ring — Σtimeout/Σtx across
 *  valid windows, null when traffic is below the meaningfulness floor. */
export function windowTimeoutRate(samples: EvidenceSample[], now: number, windowMs = WINDOW_MS): { rate: number; tx: number } | null {
  let tx = 0;
  let to = 0;
  for (const s of samples) {
    if (now - s.t > windowMs) continue;
    if (s.dTx == null || s.dTimeout == null) continue; // invalid window
    tx += s.dTx;
    to += s.dTimeout;
  }
  if (tx < MIN_WINDOW_TX) return null;
  return { rate: to / tx, tx };
}

/** A node's last 24 h of coarse buckets, judged for missed replies (v0.82.0).
 *  A bucket is MISSED when it booked a reply timeout (at once, the open bucket
 *  included); ANSWERED when it booked none, at least one acknowledged send and
 *  at least one received command, and it is closed with its settle span past;
 *  otherwise it gives no verdict and is skipped. missedReplyScan gives null
 *  with no acknowledged send in the window or a bucket dated after now (the
 *  clock stepped back); missedReplyWindow also when the window cannot hold a
 *  raise: fewer sends or misses than the timeouts a raise needs, or fewer
 *  half-hours with a send or a miss than the missed half-hours it needs (a
 *  timeout booked in the half-hour after its send makes a missed half-hour
 *  with no send, so the gate counts what the raise counts — review). */
export interface MissedReplyWindow {
  tx: number;
  timeouts: number;
  rx: number;
  missedBuckets: number;
  /** Half-hours with an acknowledged send or a miss. */
  activeBuckets: number;
  /** The newest judged half-hours that all missed, counted from the newest. */
  missedInARow: number;
  /** The newest judged half-hours that were all answered, counted from the newest. */
  answeredInARow: number;
  /** Half-hours that gave a verdict (missed or answered). */
  judgedBuckets: number;
  /** Over the missed half-hours, the share of each one's sends that missed
   *  (a timeout booked after its send counts its half-hour as fully missed). */
  missShareSum: number;
  /** The newest judged half-hour's own share of missed sends; 0 when it was
   *  answered or nothing was judged. */
  newestShare: number;
  /** The newest CLOSED judged half-hours that each missed at least
   *  MISSED_REPLY_HEAVY_SHARE of their sends, counted from the newest closed
   *  judged one. The open half-hour is skipped: one lost send in it reads 100 %. */
  heavyInARow: number;
  /** Start of the newest bucket with a miss. */
  newestMissAt: number | null;
  /** Start of the newest answered bucket. */
  newestAnsweredAt: number | null;
  /** Half-hours in the window the add-on recorded (a bucket exists when the
   *  node was sampled in it); 48 is the whole day, and so is 47 while the open
   *  half-hour has no bucket yet. The served text says "the last 24 hours" only
   *  then (v0.82.0 review: on a younger store it stated a day's total for the
   *  hours it held). */
  recordedBuckets: number;
}
export function missedReplyScan(buckets: readonly CoarseBucket[], now: number, settleMs = PROBE_ANSWER_SPAN_MS): MissedReplyWindow | null {
  let tx = 0;
  let timeouts = 0;
  let rx = 0;
  let missedBuckets = 0;
  let activeBuckets = 0;
  let missedInARow = 0;
  let answeredInARow = 0;
  let streak: 'missed' | 'answered' | 'done' | null = null;
  let newestMissAt: number | null = null;
  let newestAnsweredAt: number | null = null;
  let judgedBuckets = 0;
  let missShareSum = 0;
  let newestShare: number | null = null;
  let heavyInARow = 0;
  let heavyRun = true;
  let recordedBuckets = 0;
  for (let i = buckets.length - 1; i >= 0; i--) {
    const b = buckets[i];
    if (b.t0 > now) return null; // the clock stepped back
    if (now - b.t0 >= MISSED_REPLY_WINDOW_MS) break;
    recordedBuckets += 1;
    tx += b.dTx;
    timeouts += b.dTimeout;
    rx += b.dRx;
    if (b.dTx >= 1 || b.dTimeout >= 1) activeBuckets += 1;
    const missed = b.dTimeout >= 1;
    const answered = !missed && b.dTx >= 1 && b.dRx >= 1 && b.t0 + COARSE_BUCKET_MS + settleMs <= now;
    if (missed) {
      missedBuckets += 1;
      if (newestMissAt == null) newestMissAt = b.t0;
    }
    if (answered && newestAnsweredAt == null) newestAnsweredAt = b.t0;
    if (!missed && !answered) continue;
    judgedBuckets += 1;
    const share = missed ? Math.min(1, b.dTimeout / Math.max(1, b.dTx)) : 0;
    missShareSum += share;
    if (newestShare == null) newestShare = share;
    if (heavyRun && b.t0 + COARSE_BUCKET_MS <= now) {
      if (share >= MISSED_REPLY_HEAVY_SHARE) heavyInARow += 1;
      else heavyRun = false;
    }
    if (streak == null) streak = missed ? 'missed' : 'answered';
    if (streak === 'missed' && missed) missedInARow += 1;
    else if (streak === 'answered' && answered) answeredInARow += 1;
    else streak = 'done';
  }
  if (tx === 0) return null;
  return { tx, timeouts, rx, missedBuckets, activeBuckets, missedInARow, answeredInARow, judgedBuckets, missShareSum, newestShare: newestShare ?? 0, heavyInARow, newestMissAt, newestAnsweredAt, recordedBuckets };
}
export function missedReplyWindow(buckets: readonly CoarseBucket[], now: number, settleMs = PROBE_ANSWER_SPAN_MS): MissedReplyWindow | null {
  const w = missedReplyScan(buckets, now, settleMs);
  if (w == null || Math.max(w.tx, w.timeouts) < MISSED_REPLY_MIN_TIMEOUTS || w.activeBuckets < MISSED_REPLY_MIN_BUCKETS) return null;
  return w;
}

/** The window a node's missed-replies verdict reads now (v0.82.0), or null
 *  when it cannot be judged. To RAISE, the window must be able to hold a raise;
 *  a raised one is judged on any window with an acknowledged send and a
 *  half-hour that gave a verdict, so a node read four times a day does not drop
 *  out each time its oldest read leaves the day (review: it hid four times a
 *  day). A window whose every half-hour gave none
 *  (sends that owe no reply: Sets, a sweep's NoOp pings) judges nothing: it
 *  rates no node, and a raised one is held, not cleared (review). */
function missedReplyJudged(node: NodeSnapshot, buckets: readonly CoarseBucket[], now: number, settleMs: number, raised: boolean): MissedReplyWindow | null {
  if (!missedReplyEligible(node)) return null;
  const w = raised ? missedReplyScan(buckets, now, settleMs) : missedReplyWindow(buckets, now, settleMs);
  return w == null || w.judgedBuckets === 0 ? null : w;
}


/** Whether a node is judged for missed replies at all (v0.82.0): always
 *  listening, and not Dead (node-down owns that). No `ready` gate: a failed
 *  interview on the faulty node must not blind the detector. */
function missedReplyEligible(node: NodeSnapshot): boolean {
  return node.isListening === true && node.status !== NS.Dead;
}

/** A fresh missed-replies breach (v0.82.0): enough misses, at a high enough
 *  share, spread over separate half-hours, the newest judged ones missed, the
 *  half-hour of the newest miss begun recently — within the larger of 3 h and
 *  the sweep cadence plus an hour — then either the hold's per-half-hour average at the line or the
 *  newest two closed judged half-hours each missing at least half their sends
 *  with every miss of the day in the newest run of misses
 *  (`missedReplyHeavyPair`), and the hold rule true on the same window. A raise never rests on one
 *  lightly missed half-hour: on the per-send share alone, a dense burst lifted
 *  a busy node's day over the line, and each routine missed pair raised it
 *  until the next answered half-hour cleared it (review). The heavy pair
 *  (`missedReplyHeavyPair`) stands in for the average when a node that
 *  answered all day has stopped: the average alone waited for the answered
 *  half-hours to leave the day, two read intervals at a 3 h sweep (review).
 *  The rest of the rule still applies, so the third missed half-hour, the
 *  fourth timeout and 25 % of the day's sends set the time. The hold rule on
 *  the same window keeps a raise on the pair from clearing at once when the
 *  open half-hour misses lightly. A raise can still clear on a later tick,
 *  whenever the window changes: an old half-hour leaves the day, or the open
 *  one closes or books another send, a lost one included (a lightly missed
 *  open half-hour joins the average and becomes the newest judged one). A
 *  node read only by a sweep of 8 h or slower
 *  never has 4 reads, so 4 timeouts, inside one 24 h window, and is never
 *  raised; a slower sweep below that delays the first raise, as it takes
 *  longer to collect them. */
function missedReplyRaises(w: MissedReplyWindow, now: number, sweepMs: number | undefined): boolean {
  return w.timeouts >= MISSED_REPLY_MIN_TIMEOUTS
    && w.timeouts >= MISSED_REPLY_MIN_RATE * w.tx
    && w.missedBuckets >= MISSED_REPLY_MIN_BUCKETS
    && w.missedInARow >= MISSED_REPLY_IN_A_ROW
    && w.newestMissAt != null
    && now - w.newestMissAt < Math.max(MISSED_REPLY_RECENT_MS, (sweepMs ?? 0) + MISSED_REPLY_RECENT_MARGIN_MS)
    && (w.missShareSum >= TIMEOUT_RATE_ABS * w.judgedBuckets - SHARE_SUM_TOLERANCE || missedReplyHeavyPair(w))
    && missedReplyHolds(w);
}

/** The heavy pair (v0.82.0): the newest MISSED_REPLY_IN_A_ROW closed judged
 *  half-hours each missed at least MISSED_REPLY_HEAVY_SHARE of their sends,
 *  and every missed half-hour in the day is in the newest run of misses: a
 *  device that answered and has stopped. The open half-hour is not one of the
 *  pair, since one lost send in it reads 100 %. A miss before that run marks
 *  a node that loses replies now and then, and there one lost poll of a
 *  half-hour that holds two is half its sends: with a burst lifting the day
 *  over 25 %, each routine pair raised it until the next answered half-hour
 *  cleared it, and a refresh that never answers, straddling two half-hours,
 *  did so four times a day (review). Such a node waits for the average. */
function missedReplyHeavyPair(w: MissedReplyWindow): boolean {
  return w.heavyInARow >= MISSED_REPLY_IN_A_ROW && w.missedInARow >= w.missedBuckets;
}

/** A raised missed-replies symptom holds (v0.82.0) while its misses, averaged
 *  over the half-hours that gave a verdict, stay at the absolute timeout line,
 *  or its newest judged half-hour missed at that share, until the newest three
 *  judged half-hours were
 *  answered AND the newest of them began 6 h or more after the half-hour of
 *  the newest miss began.
 *  Both halves are EVIDENCE, not elapsed time: two answered half-hours let a
 *  node that loses replies in pairs clear and re-raise a dozen times a day,
 *  and "6 h since the miss" let a node read every 2 h clear on the clock just
 *  before its next read missed again (review). A run of three answered reads
 *  that reaches 6 h past the last miss is what a working device produces; one
 *  losing every other pair never does. No recency rule to hold: the next sweep
 *  may be hours off. The window has a judged half-hour (`missedReplyJudged`
 *  gives none without), so with no miss the share is 0 and nothing holds. */
function missedReplyHolds(w: MissedReplyWindow): boolean {
  const recovered = w.answeredInARow >= MISSED_REPLY_CLEAR_IN_A_ROW
    && (w.newestMissAt == null || (w.newestAnsweredAt != null && w.newestAnsweredAt - w.newestMissAt >= MISSED_REPLY_CLEAR_AFTER_MS));
  // Per half-hour, not per send: each judged half-hour counts once, a missed
  // one by the share of its own sends that missed. A half-hour of Sets gives
  // no verdict, and one of Sets the device reported back is ONE answered
  // half-hour however many it holds, so such traffic dilutes it only by the
  // half-hours it fills (review: Set traffic cleared a failing node, with or
  // without the status reports), while a busy node losing 5 % of every half-hour's
  // sends still clears (review: "the newest half-hour missed" kept it at any
  // share). The newest half-hour's own share keeps it while it still misses
  // after old misses leave the day (review: a raise resting on a burst at the
  // 24 h edge cleared the next tick).
  return !recovered
    && (w.missShareSum >= TIMEOUT_RATE_ABS * w.judgedBuckets - SHARE_SUM_TOLERANCE || w.newestShare >= TIMEOUT_RATE_ABS);
}

/** Count Alive↔Dead flap transitions in the window (event-driven dFlaps). */
function windowFlaps(samples: EvidenceSample[], now: number, windowMs = WINDOW_MS): number {
  let f = 0;
  for (const s of samples) if (now - s.t <= windowMs) f += s.dFlaps;
  return f;
}

/** Windowed LWR route-change count — the `dRouteChanges` event-accumulator
 *  drain, summed the same way windowFlaps sums `dFlaps`. */
function windowRouteChanges(samples: EvidenceSample[], now: number, windowMs = WINDOW_MS): number {
  let r = 0;
  for (const s of samples) if (now - s.t <= windowMs) r += s.dRouteChanges;
  return r;
}

/** Windowed S2 SPAN-resync count. `null` samples mean the log lane was NOT
 *  listening — they are skipped, and a window with no listening sample at all
 *  yields `null` (unknown) rather than 0, so a dormant lane can never look
 *  like a clean one. */
function windowS2(samples: EvidenceSample[], now: number, windowMs = S2_WINDOW_MS): number | null {
  let n = 0;
  let known = 0;
  for (const s of samples) {
    if (now - s.t > windowMs || s.dS2Resync == null) continue;
    n += s.dS2Resync;
    known += 1;
  }
  return known > 0 ? n : null;
}

/** RECENCY CONJUNCT (v0.26, assessment fix): a windowed breach must also show
 *  evidence inside the recent sub-window, or it de-asserts. Without this, the
 *  lookback (10–30 min) outlives the 5-min dwell, so ONE transient burst stays
 *  "breaching" for the whole lookback and matures a "persistent" symptom off
 *  evidence that already stopped — the dwell was armed by the calendar, not by
 *  the mesh. */
function hadRecent(samples: EvidenceSample[], now: number, recentMs: number, pick: (s: EvidenceSample) => number): boolean {
  for (const s of samples) if (now - s.t <= recentMs && pick(s) > 0) return true;
  return false;
}

/** Windowed dRx rate (reports/min) — for chatty-device detection. */
function windowRxRate(samples: EvidenceSample[], now: number, windowMs = WINDOW_MS): number | null {
  let rx = 0;
  let spanMs = 0;
  let first: number | null = null;
  for (const s of samples) {
    if (now - s.t > windowMs) continue;
    if (s.dRx == null) continue;
    rx += s.dRx;
    if (first == null) first = s.t;
    spanMs = s.t - first;
  }
  if (spanMs < 60_000) return null;
  return rx / (spanMs / 60_000);
}

const RATE_LABEL: Record<number, string> = { 1: '9.6k', 2: '40k', 3: '100k', 4: 'LR-100k' };

/** A route that carried 100k and has since read below it often enough. */
const rateRegressed = (run: RateRun): boolean => run.sawHundred && run.belowTx >= RATE_FALLBACK_MIN_TX;

/** Poisson upper-tail-ish anomaly: is observing ≥ `obs` events surprising under
 *  expected `exp`? Cheap proxy: obs beyond exp by ≥ mult× and ≥ a floor margin. */
function rateAnomalous(windowRate: number, baseRate: number, mult: number): boolean {
  // Guard the near-zero baseline: require an absolute floor too so a baseline of
  // 0.001 doesn't make 0.01 "10× anomalous".
  return windowRate >= Math.max(baseRate * mult, TIMEOUT_RATE_ABS * 0.5) && windowRate > baseRate + 0.02;
}

/**
 * The main entry point. Returns the current symptom list (dwell-gated) and
 * mutates `state` for the next tick. Pure w.r.t. the inputs otherwise.
 */
export function detectSymptoms(input: DetectInput, state: SymptomState): Symptom[] {
  const { now, nodes, baselines } = input;
  const out: Symptom[] = [];
  // Correlation-gate substrate: RAW (pre-dwell) per-node RF degradation, so the
  // mesh gate has its OWN dwell decoupled from per-node dwell (design review:
  // detection ≠ advice; the gate must not wait two stacked dwells to fire).
  const degradingNow = new Map<number, boolean>();
  // By which kinds, and since when: an edge cluster asks when each problem
  // began, not only whether there is one (v0.82.2). One that is back within the
  // cluster's span has not ended.
  const degradingBy = new Map<number, SymptomKind[]>();
  const problems = (state.problems ??= new Map<string, ProblemSpan>());
  const spanMs = (input.sweepMs || SWEEP_DEFAULT_MS) + RTT_HOLD_MARGIN_MS;
  const markDegrading = (id: number, cond: boolean, kind: SymptomKind): void => {
    if (!cond) return;
    degradingNow.set(id, true);
    degradingBy.set(id, [...(degradingBy.get(id) ?? []), kind]);
    const p = problems.get(key(id, kind));
    problems.set(key(id, kind), { first: p != null && now - p.last <= spanMs ? p.first : now, last: now });
  };

  // ── controller-degraded (deterministic serial-link evidence) ──────────────
  let controllerEvent: string | null = null;
  {
    const cs = input.controllerSamples();
    const recent = cs.filter((s) => now - s.t <= WINDOW_MS && s.fresh);
    let nak = 0;
    let can = 0;
    let tack = 0;
    let any = false;
    for (const s of recent) {
      if (s.dNak != null) { nak += s.dNak; any = true; }
      if (s.dCan != null) can += s.dCan;
      if (s.dTimeoutAck != null) tack += s.dTimeoutAck;
    }
    const total = nak + can + tack;
    const breaching = any && total >= CTRL_DEGRADED_ABS;
    const since = dwell(state, key(null, 'controller-degraded'), breaching, now);
    if (since != null) {
      controllerEvent = 'ctrl';
      out.push({
        kind: 'controller-degraded', nodeId: null, severity: total >= CTRL_DEGRADED_ABS * 3 ? 'crit' : 'warn',
        sinceMs: since, basis: 'measured',
        evidence: [{ label: 'serial NAK/CAN/tmoACK', value: `${nak}/${can}/${tack} in 10m` }],
        narrative: 'Controller serial link is struggling (host↔stick). Suspect the stick: USB-2 port + a passive extension cable away from USB-3, or relocate it — not a per-node RF fault.',
      });
    }
  }

  // ── per-node detectors ────────────────────────────────────────────────────
  for (const node of nodes) {
    if (node.isController) continue;
    const id = node.nodeId;
    const samples = input.recent(id);
    const last = input.latest(id);
    let breaching = false;

    // dead-flap — the hard RF-failure event, from the event-driven flap counter.
    {
      const flaps = windowFlaps(samples, now);
      // Recency conjunct: still flapping within the dwell horizon (see hadRecent).
      const b = flaps >= FLAPS_WINDOW && hadRecent(samples, now, DWELL_MS, (s) => s.dFlaps);
      markDegrading(id, b, 'dead-flap');
      const since = dwell(state, key(id, 'dead-flap'), b, now);
      if (since != null) {
        breaching = true;
        out.push({
          kind: 'dead-flap', nodeId: id, severity: 'crit', sinceMs: since, basis: 'measured',
          evidence: [{ label: 'Alive↔Dead flaps', value: `${flaps} in 10m` }],
          narrative: `${node.name} is flapping between Alive and Dead — a hard link failure. Runbook: ping → power-cycle the device → exclude/re-include. A route rebuild cannot repair a node that can't be reached.`,
        });
      }
    }

    // A Dead node is node-down's, below. A symptom already SHOWN on it is
    // held, still shown, while node-down arms, then handed to it: a mains
    // node's quiet-node (v0.82.0 review), a sleeping node's missed-report
    // (v0.82.3). A node is one or the other, so one slot serves both.
    const dead = node.status === NS.Dead;
    const downRaised = state.get(key(id, 'node-down'))?.latched === true;
    let toDown: { key: string; sym: Symptom } | null = null;

    // quiet-node — heard from far past the sweep's cadence (v0.38). The sweep
    // asks every listening node every staleMs and an answered probe refreshes
    // lastSeen, so silence this long means probes are not landing — yet the
    // driver has not marked it Dead, because Dead is set only on a failed
    // transmission it actually attempted. With no sweep the bar is the
    // QUIET_MS floor alone.
    {
      const seen = node.stats?.lastSeen ?? null;
      const qk = key(id, 'quiet-node');
      const qe = state.get(qk);
      // Mains only, and never for a node already Dead — node-down owns that,
      // and stacking both on one device would be two cards for one fault. One
      // already SHOWN is held, still shown, while node-down arms on the node,
      // and handed to it when it is raised (v0.82.0 review, below): dropped at
      // the first Dead reading, it was logged "cleared" and the symptom count
      // lost it for node-down's dwell, though the node had only got worse.
      // Nor while node-down stays raised on the node through an Unknown
      // reading (`latched`, v0.79.3): two cards for one fault again, and the
      // next Dead reading would hand it over a second time (v0.82.0 review).
      const shownQuiet = qe != null && qe.lastSeen - qe.since >= DWELL_MS;
      const eligible = node.isListening === true && !downRaised && (!dead || shownQuiet);
      // A node with NO lastSeen at all is not evidence of silence: it may
      // simply never have been heard from since a restart cleared the roster.
      // Fail closed rather than accuse on absence.
      const quietMs = Math.max(QUIET_MS, (input.sweepMs ?? 0) * QUIET_SWEEPS);
      const b = eligible && seen != null && now - seen >= quietMs;
      const since = dwell(state, qk, b, now);
      if (since != null) {
        breaching = true;
        const silentH = Math.round(((now - (seen as number)) / 3_600_000) * 10) / 10;
        const sweep = input.sweepMs ? ", far past the liveness sweep's cadence" : '';
        const sym: Symptom = {
          kind: 'quiet-node', nodeId: id, severity: 'warn', sinceMs: since, basis: 'measured',
          evidence: [{ label: 'last heard', value: `${silentH}h ago` }, ...(dead ? [{ label: 'driver status', value: 'Dead' }] : [])],
          // The card and the recommendation read the Dead variant from here,
          // the tick's own reading, as the narrative and evidence do.
          ...(dead ? { nodeDead: true as const } : {}),
          // The sweep is named only when one runs (v0.79.9): with no sweep the
          // threshold is the bare QUIET_MS floor, and nothing asked the node.
          // "Not marked Dead", not "Alive": eligibility admits Unknown too.
          narrative: dead
            ? `${node.name} is now marked Dead by the driver — a transmission to it failed. It is a mains node that has not been heard from in ${silentH}h${sweep}.`
            : `${node.name} is a mains node that has not been heard from in ${silentH}h${sweep}. The driver has not marked it Dead, because it does so only when a transmission it attempted fails. Silence this long on a device that never sleeps is the earlier signal.`,
        };
        if (dead) toDown = { key: qk, sym };
        else out.push(sym);
      }
    }

    // missed-report — a sleeping node silent past its DECLARED report
    // interval (v0.73.0). The decision is missedReport.ts's; this block only
    // dwells it and words it.
    {
      const w = input.sleeperWatch(node);
      const mk = key(id, 'missed-report');
      const me = state.get(mk);
      // One already SHOWN goes on while the watch cannot judge its node
      // (`held`, v0.82.3): the driver link is down, a restarted driver has not
      // read the node's values yet, or the node reads Dead and node-down has
      // not been raised. Each was taken for its end: the Log said "cleared"
      // with nothing heard, and a sleeper found Dead at a driver start then
      // had no card for node-down's 90 minutes. Not beside a raised node-down
      // that an Unknown reading keeps: two cards for one fault.
      const shownMissed = me != null && me.lastSeen - me.since >= DWELL_MS;
      const r = downRaised ? null
        : w?.severity != null && w.periodMs != null && w.silentMs != null ? { severity: w.severity, periodMs: w.periodMs, silentMs: w.silentMs, source: w.source }
          : shownMissed && w?.held != null ? { ...w.held, silentMs: Math.max(0, now - w.held.seen) }
            : null;
      const since = dwell(state, mk, r != null, now);
      if (since != null && r != null && w != null) {
        breaching = true;
        const periodMin = Math.round(r.periodMs / 60_000);
        const silentMin = Math.round(r.silentMs / 60_000);
        const what = r.source === 'wake-up' ? 'Wake Up interval' : 'heartbeat interval';
        const silence = `a sleeping device that declares a ${what} of ${periodMin} min and has not been heard from in ${silentMin} min.`;
        const unread = w.watched || dead ? null : w.reason === 'link-not-live' ? 'the driver link is down' : 'the driver has not read the device\'s values yet';
        const sym: Symptom = {
          kind: 'missed-report', nodeId: id, severity: r.severity, sinceMs: since, basis: 'measured',
          evidence: [
            { label: 'last heard', value: `${silentMin} min ago` },
            { label: 'declared', value: `${what} ${periodMin} min` },
            ...(dead ? [{ label: 'driver status', value: 'Dead' }] : unread != null ? [{ label: 'checked now', value: `no, ${unread}` }] : []),
          ],
          narrative: dead
            ? `${node.name} is now marked Dead by the driver — a transmission to it failed. It is ${silence}`
            : `${node.name} is ${silence}` +
              (w.radioAllowance ? ' One extra interval was allowed because a controller radio-off, or a stretch the driver\'s log stream did not watch, falls inside the silence, and a report sent then can be lost.' : '') +
              (unread != null ? ` It cannot be checked now (${unread}), and nothing has shown that it is back.` : '') +
              ' A battery that has run down, or a device out of range, stops reporting before the driver can mark it Dead.',
        };
        if (dead) toDown = { key: mk, sym };
        else out.push(sym);
      }
    }

    // repeated-frames — a link that works one way (v0.74.0). The bursts are
    // repeatedFrames.ts's; this block dwells and words them.
    {
      const bursts = input.duplicateBursts(id);
      const b = node.status !== NS.Dead && repeatsFrames(bursts);
      const since = dwell(state, key(id, 'repeated-frames'), b, now);
      if (since != null) {
        breaching = true;
        const largest = Math.max(...bursts.map((x) => x.n));
        out.push({
          kind: 'repeated-frames', nodeId: id, severity: 'watch', sinceMs: since, basis: 'measured',
          evidence: [
            { label: 'bursts (24 h)', value: String(bursts.length) },
            { label: 'largest burst', value: `${largest} repeats in 1 min` },
          ],
          narrative: `${node.name} repeated the same frame up to ${largest} times within a minute, ${bursts.length === 1 ? 'once' : `${bursts.length} times`} in the last 24 hours, and the driver dropped the copies as duplicates. A device repeats a frame when it does not hear the controller's acknowledgement, so the controller hears this node but its replies do not reliably reach it: the link works one way. Each burst also crowds the mesh for everyone.`,
        });
      }
    }

    // node-down — the ordinary outage (v0.37). Dead is set REACTIVELY by the
    // driver (only on a failed transmission), so this is a measured verdict
    // about the node, not an inference from silence. Dwelled SHORTER than
    // auto-ping's probe threshold at its default (10 minutes), so the card and
    // the symptom count show the outage before the first ping goes out, except
    // after a death on this add-on's own sweep or verification probe, which
    // skips auto-ping's dwell. It opens no episode (zwaveData
    // updateEpisodes, v0.37), so the ledger does not attribute that ping to
    // it, and the degraded alarm can hold it back while auto-ping's first
    // revive attempt for the node is pending (nodeDownHold.ts, v0.80.1).
    {
      const b = node.status === NS.Dead;
      // NOT markDegrading: a dead node contributes no RF readings, and feeding
      // it to the mesh-correlation gate would let a single dead device look
      // like environmental degradation.
      // A death at a known driver start on a node auto-ping does not probe
      // (FLiRS or sleeping, or capability not yet known; v0.79.2) dwells for
      // NODE_DOWN_START_DWELL_MS, and once judged a start death stays one
      // (`start`, v0.79.3). Any other death keeps DWELL_MS. One already
      // raised stays raised (`latched`): it is raised at once while it reads
      // Dead, whatever dwell its flags now ask for, and carried across a
      // restart of this add-on too (v0.79.3, see nodeDownCarry). Unknown is no reading (v0.79.3): a driver restart reads
      // its nodes Unknown for seconds, and that neither ends a dwell nor
      // advances it, and a raised one stays raised through it.
      const nk = key(id, 'node-down');
      const ne = state.get(nk);
      const noReading = node.status === NS.Unknown && ne != null;
      let since: number | null = null;
      if (noReading) {
        if (ne.latched === true) since = ne.since;
      } else {
        const onset = ne?.since ?? now;
        // The host's boot is judged at the first Dead reading only (v0.79.5):
        // there the onset is `now`, so onset − boot is the host's uptime
        // whatever the wall clock reads, and the verdict then stays both ways.
        // Judged again on later ticks, a forward clock step during the dwell
        // moved the boot to within the window before the onset and made a
        // real outage a start death. A restart span is judged on every tick:
        // its handshake can come after the first reading.
        const known = (input.driverStarts ?? []).filter((s) => ne == null || s.boot !== true);
        const atStart = b && node.isListening !== true
          && (ne?.start === true || known.some((s) => onset >= s.from && onset - s.to <= NODE_DOWN_START_WINDOW_MS));
        since = dwell(state, nk, b, now, atStart ? NODE_DOWN_START_DWELL_MS : DWELL_MS);
        const e = state.get(nk);
        if (e != null && atStart) e.start = true;
        if (since == null && e?.latched === true) since = e.since;
      }
      // The shown quiet-node or missed-report held above is handed to node-down
      // on the tick node-down is raised (v0.82.0 review, v0.82.3): dropped
      // then, and told, so the Log says so instead of "cleared". Until then it
      // stays shown. The problem is dated from the earlier start: a node-down
      // armed by a Dead reading before an Unknown spell the quiet-node matured
      // in began first.
      if (toDown != null) {
        if (since != null) {
          state.delete(toDown.key);
          input.handedOver?.(toDown.key, 'node-down');
          state.get(nk)!.handedSince = Math.min(toDown.sym.sinceMs, since);
        } else out.push(toDown.sym);
      }
      if (since != null) {
        state.get(nk)!.latched = true;
        breaching = true;
        // Dead time only: an Unknown stretch is no reading (v0.79.3).
        const downFor = Math.max(0, Math.round(((noReading ? state.get(nk)!.lastSeen : now) - since) / 60_000));
        const handedSince = state.get(nk)!.handedSince;
        out.push({
          kind: 'node-down', nodeId: id, severity: 'crit', sinceMs: since, basis: 'measured',
          ...(handedSince != null ? { problemSinceMs: handedSince } : {}),
          evidence: [{ label: 'driver status', value: noReading ? `Unknown now; Dead for ${downFor}m before` : `Dead for ${downFor}m` }],
          narrative: noReading
            ? `${node.name} read Dead for ${downFor} min and its status is now Unknown, which is no reading: the node-down stays raised until the node reads Alive, Awake or Asleep.`
            : `${node.name} is marked Dead by the driver — a transmission to it failed and has not since succeeded. Silence alone would not prove this; the status is a measured verdict. ${node.battery != null || node.isListening === false
              ? 'It saves its battery by sleeping or by listening only in short intervals, so this add-on does not ping it: a report from the device itself returns it to Alive.'
              : 'A ping often revives a node whose radio is still there.'}`,
        });
      }
    }

    // s2-desync — S2 SPAN-resync storm (v0.26). Nonce desync surfaces ONLY in
    // route-churn — the mesh cannot settle on a path to this node.
    //
    // v0.30.0: this SymptomKind has existed since the planner was written, with
    // a full remediation card and outcomes handling — but nothing ever emitted
    // it, so the card was unreachable and REMEDY could never surface churn. The
    // evidence was already being collected the whole time: `dRouteChanges` is an
    // event-accumulator drain on every sample, exactly like `dFlaps`.
    //
    // Long-Range nodes are EXCLUDED. They hold one direct link to the controller
    // and have no mesh routes to churn, so a change there is a data quirk — the
    // planner card already says so, and firing on it would make the screen argue
    // with itself.
    if (!node.isLongRange) {
      const churn = windowRouteChanges(samples, now);
      const b = churn >= ROUTE_CHURN_WINDOW && hadRecent(samples, now, DWELL_MS, (x) => x.dRouteChanges);
      markDegrading(id, b, 'route-churn');
      const since = dwell(state, key(id, 'route-churn'), b, now);
      if (since != null) {
        breaching = true;
        out.push({
          kind: 'route-churn', nodeId: id, severity: 'warn', sinceMs: since, basis: 'measured',
          evidence: [{ label: 'LWR route changes', value: `${churn} in 10m` }],
          narrative: `${node.name} keeps being re-routed — the mesh cannot settle on a stable path. Usually one intermediate repeater is marginal, or there is intermittent interference on that path. A rebuild re-shuffles the same unstable links and the churn returns.`,
        });
      }
    }

    // driver log events (no statistics counter moves), fed via the driver-ws
    // log listener into the same event-accumulator discipline as flaps. An
    // occasional resync is normal S2 behaviour after a missed frame; a storm
    // means the link is dropping frames faster than the nonce sync can hold —
    // usually marginal RF on a secure link, sometimes a rebooting device.
    // Absolute threshold (like chronic-return-path): resyncs are rare-normal,
    // so a baseline would learn a bad link as "its normal" and never fire.
    {
      const s2 = windowS2(samples, now);
      const k2 = key(id, 's2-desync');
      const e = state.get(k2);
      const recentPos = hadRecent(samples, now, S2_RECENT_MS, (s) => s.dS2Resync ?? 0);
      const recentDark = samples.some((s) => now - s.t <= S2_RECENT_MS && s.dS2Resync == null);
      // The lane goes dark one sample at a time while the known ones age out of
      // the window (v0.76.0: a storm pause, a silent or refused lane, a level
      // below info), so the recent slice turns unseen long before the whole
      // window does. Unseen with no resync in it says nothing either way: a
      // MATURED s2-desync is HELD as it stands — neither cleared (a fresh dwell
      // and a new episode on resume) nor advanced (there is nothing to emit) —
      // and lets go once nothing has breached for a whole window: holds need
      // deadlines. An ARMED one is dropped: maturing on resume from its pre-dark
      // start would be a dwell nobody watched.
      if (s2 == null || (!recentPos && recentDark)) {
        markDegrading(id, false, 's2-desync');
        if (e) {
          if (e.lastSeen - e.since < DWELL_MS) state.delete(k2);
          // A matured one whose window ran out dark is withdrawn, not cleared (v0.82.0 review).
          else if (now - e.lastSeen > S2_WINDOW_MS) { state.delete(k2); input.heldExpired?.(k2); }
          else e.held = true;
        }
      } else {
        // After a hold, the window's known sum covers only part of it, and a
        // storm that never stopped reads under the threshold: a held key lets go
        // only on a fully seen recent slice with no resync, until no unseen
        // sample is left in the window.
        const unseen = samples.some((s) => now - s.t <= S2_WINDOW_MS && s.dS2Resync == null);
        const carried = e?.held === true && unseen;
        if (e && !unseen) delete e.held;
        const b = recentPos && (carried || s2 >= S2_ABS);
        markDegrading(id, b, 's2-desync');
        const since = dwell(state, k2, b, now);
        if (since != null) {
          breaching = true;
          out.push({
            kind: 's2-desync', nodeId: id, severity: s2 >= S2_ABS * S2_WARN_MULT ? 'warn' : 'watch',
            sinceMs: since, basis: 'measured',
            evidence: [{ label: 'S2 SPAN resyncs', value: `${s2} in 30m${unseen ? ' (part of it unseen)' : ''}` }],
            narrative: `${node.name} is repeatedly losing S2 nonce sync — the encrypted link is dropping frames faster than SPAN resynchronisation can hold. Usually marginal RF on a secure link (distance, interference), occasionally a device that keeps rebooting. Fix the link quality; re-interviewing or rebuilding routes does not repair RF.`,
          });
        }
      }
    }

    // return-path-degraded (relative) + chronic-return-path (absolute).
    {
      const w = windowTimeoutRate(samples, now);
      const norm = baselines.timeoutNormal(id, now);
      if (w) {
        // Recency conjunct: a rate whose bad half has scrolled past the dwell
        // horizon (zero timeouts in the last 5 min) is history, not a breach.
        const stillTimingOut = hadRecent(samples, now, DWELL_MS, (s) => s.dTimeout ?? 0);
        const relBreach = (norm?.ready ? rateAnomalous(w.rate, norm.rate, TIMEOUT_RATE_MULT) : false) && stillTimingOut;
        markDegrading(id, relBreach, 'return-path-degraded');
        markDegrading(id, w.rate >= TIMEOUT_RATE_ABS, 'chronic-return-path');
        const since = dwell(state, key(id, 'return-path-degraded'), relBreach, now);
        if (since != null) {
          breaching = true;
          out.push({
            kind: 'return-path-degraded', nodeId: id, severity: w.rate >= TIMEOUT_RATE_ABS ? 'warn' : 'watch',
            sinceMs: since, basis: 'measured',
            evidence: [
              { label: 'timeout rate (10m)', value: `${(w.rate * 100).toFixed(1)}% of ${w.tx} tx` },
              { label: 'own baseline', value: `${((norm?.rate ?? 0) * 100).toFixed(1)}%` },
            ],
            narrative: `${node.name}'s reply-timeout rate is well above its own normal — a return-path problem: the node acknowledges the request but its report is lost. Typical of a marginal link (distance, an RF-hostile wall) rather than a routing-table issue.`,
          });
        }
        // Chronic-absolute: sustained high rate regardless of baseline. Requires
        // both wall-clock age AND repeated EVALUABLE-bad observations (hits), so
        // a node quiet for 2 days then briefly bad is NOT called "chronic since
        // setup" (v0.14 review). The chronic dwell is only advanced on evaluable
        // windows (this `if (w)` block), so hits accrue only when we can see it.
        const chronicBreach = w.rate >= TIMEOUT_RATE_ABS;
        const ck = key(id, 'chronic-return-path');
        const cSince = dwell(state, ck, chronicBreach, now);
        const cHits = state.get(ck)?.hits ?? 0;
        if (cSince != null && now - cSince >= CHRONIC_DAYS_MS && cHits >= CHRONIC_MIN_HITS) {
          breaching = true;
          out.push({
            kind: 'chronic-return-path', nodeId: id, severity: 'warn', sinceMs: cSince, basis: 'measured',
            evidence: [{ label: 'timeout rate (sustained)', value: `${(w.rate * 100).toFixed(1)}% for ${Math.floor((now - cSince) / 86_400_000)}d` }],
            narrative: `${node.name} has been chronically slow to respond for days — bad since it was set up, not a recent change. Consider repeater coverage or relocating the device.`,
          });
        }
      } else {
        // UNDECIDABLE: under MIN_WINDOW_TX sends in WINDOW_MS neither detector
        // can judge the node, and dwell() is not called. Without this branch
        // an entry armed before the window went quiet was neither advanced nor
        // cleared: it held the node in zwaveData's quarantine (qArm, every
        // baseline frozen) until its next busy window, and a
        // return-path-degraded entry carried over the gap matured on the first
        // evaluable breach after it, dated from before the gap — a dwell
        // nobody watched, the case s2-desync drops an armed entry for.
        // The relative entry goes once no tick has judged it breaching for
        // longer than the dwell itself. Not at the first thin tick: a node
        // whose traffic hovers about the floor would never mature.
        // The chronic entry stays: its verdict is built from separate
        // evaluable bursts days apart (v0.14 review), so a gap is part of its
        // dwell. armingNodes() leaves it out of the quarantine once it is that
        // stale.
        const rk = key(id, 'return-path-degraded');
        const r = state.get(rk);
        if (r && now - r.lastSeen > DWELL_MS) state.delete(rk);
      }
    }

    // missed-replies (v0.82.0): requests acknowledged, replies missing, over a
    // day. The 10-minute window above needs 20 sends; a quiet node never has
    // them, so this reads the coarse tier. No markDegrading: a 24 h verdict
    // says nothing about the mesh in the last ten minutes.
    {
      const mk = key(id, 'missed-replies');
      const me = state.get(mk);
      // Raised is read from the entry's own flag, not from its clocks: a clock
      // stepped back must not send it through the dwell again (review: it was
      // withdrawn as "cleared").
      const raised = me?.raised === true;
      const coarse = input.coarse(id);
      const mw = missedReplyJudged(node, coarse, now, input.probeAnswerSpanMs ?? PROBE_ANSWER_SPAN_MS, raised);
      if (mw == null) {
        // Cannot judge (sleeping or FLiRS, Dead, listening flag unknown, clock
        // behind; no half-hour that gave a verdict; to raise, too few sends or
        // half-hours with a send). An arming entry goes after the dwell; a
        // raised one is HELD (not shown, still live) for a day after it was
        // last judged, then goes.
        if (me) {
          if (raised && now - me.lastSeen > MISSED_REPLY_WINDOW_MS) input.heldExpired?.(mk);
          if (now - me.lastSeen > (raised ? MISSED_REPLY_WINDOW_MS : DWELL_MS)) state.delete(mk);
          else if (raised) me.held = true;
        }
      } else {
        input.missedReplyRated?.(id);
        // A raised one is judged by the hold rule and shown with its first since.
        const b = raised ? missedReplyHolds(mw) : missedReplyRaises(mw, now, input.sweepMs);
        let since: number | null = null;
        if (!b) state.delete(mk);
        else if (raised && me) {
          delete me.held;
          me.lastSeen = now;
          me.hits += 1;
          since = me.since;
        } else {
          since = dwell(state, mk, true, now);
          const e = state.get(mk);
          if (since != null && e) e.raised = true;
        }
        if (since != null) {
          breaching = true;
          // A timeout can be booked in the half-hour after its send; for the
          // half-hour after the send's leaves the day, the window holds more
          // misses than sends. Counted as sent, never "4 of 3" (review).
          const sends = Math.max(mw.tx, mw.timeouts);
          const pct = Math.round((100 * mw.timeouts) / sends); // multiply first: (23 / 40) * 100 is 57.49999…
          // Never rounded into a claim (review): a share with a miss is never
          // "0%", one with an answered send never "100%". The card's own end
          // rule, after honestPct (ledgerText, v0.74.1; DETAIL's shares) but
          // tested on the ROUNDED share where honestPct tests the exact ratio:
          // 1 of 150 reads 1% here, where honestPct gives <1%.
          const pctText = pct === 0 ? '<1' : pct === 100 && mw.timeouts < sends ? '>99' : `${pct}`;
          const times = mw.timeouts === 1 ? 'once' : `${mw.timeouts} times`;
          const halves = mw.missedBuckets === 1 ? 'in one half-hour' : `in ${mw.missedBuckets} separate half-hours`;
          // The span the counts cover: a day only when every half-hour of it
          // was recorded (a fresh install, a reset store, add-on downtime). The
          // open one has no bucket until the node's first sample in it, which
          // the statistics settle rule can put off by a tick: at a half-hour
          // boundary a whole day read "47 recorded half-hours" for that tick,
          // and an onset maturing on it was logged so.
          const openUnsampled = now - coarse[coarse.length - 1].t0 >= COARSE_BUCKET_MS;
          const whole = mw.recordedBuckets + (openUnsampled ? 1 : 0) >= MISSED_REPLY_WINDOW_MS / COARSE_BUCKET_MS;
          const rec = mw.recordedBuckets === 1 ? 'one recorded half-hour' : `${mw.recordedBuckets} recorded half-hours`;
          const span = whole ? '24h' : rec;
          const spanText = whole ? 'in the last 24 hours' : `in the ${rec} of the last 24 hours`;
          out.push({
            kind: 'missed-replies', nodeId: id, severity: 'warn', sinceMs: since, basis: 'measured',
            evidence: [
              { label: `missed replies (${span})`, value: `${mw.timeouts} of ${sends} acknowledged sends (${pctText}%)` },
              { label: 'half-hours with a miss', value: `${mw.missedBuckets}; ${mw.answeredInARow > 1 ? `the newest ${mw.answeredInARow} answered` : mw.answeredInARow === 1 ? 'the newest was answered' : mw.missedInARow > 1 ? `newest ${mw.missedInARow} in a row` : 'the newest missed'}` },
              { label: `commands received (${span})`, value: `${mw.rx}` },
            ],
            narrative: `${node.name} acknowledged ${sends} of the controller's transmissions ${spanText}, but ${times} the reply the driver waited for did not come in time (${pctText}%), ${halves}. `
              + 'Each of those requests was acknowledged, so it reached the device; what goes missing is the reply. '
              + 'The counters cannot tell whether a reply was never sent, was lost on the way back, or came too late. '
              + (mw.rx > 0
                ? `${mw.rx} command${mw.rx === 1 ? '' : 's'} from it reached the controller in that time, so some of its frames do get through.`
                : 'No command from it reached the controller in that time, only its acknowledgements.'),
          });
        }
      }
    }

    // rate-fallback — a SAME-ROUTE REGRESSION that PERSISTS (v0.64.6). The route
    // the node is on now must have carried an acknowledged transmission at 100k,
    // and at least RATE_FALLBACK_MIN_TX separate acknowledged transmissions since
    // that route's newest 100k reading must have gone below it (DESIGN §3.3:
    // "persistently below 100k"; a single-exchange retry is a confound). A route
    // never seen at 100k is capability, not a fault, and cannot fire (fail-closed;
    // RESEARCH §2.2); a route change starts over with no capability, unless the
    // node is back on the route it left last (RATE_RETURN_MS, v0.82.2), and a route
    // the driver no longer reports is not asserted as regressed. Through v0.64.5
    // this scanned 30 min of samples for any sub-100k value — but the store copies
    // the cached rate onto every sample, so ONE retried frame matured the symptom
    // on its own and held it ~30 min after the link was back at 100k.
    {
      const run = input.rateRun(id);
      const b = !node.isLongRange && run != null && last?.routeKey === run.routeKey &&
        rateRegressed(run);
      markDegrading(id, b, 'rate-fallback');
      const since = dwell(state, key(id, 'rate-fallback'), b, now);
      if (since != null) {
        breaching = true;
        // The run's newest reading, not the newest sample: a send cut short by
        // the node's S0 nonce report or S2 SOS nonce report also rewrites the
        // cached rate without being a reading.
        const rate = run?.rateKbps ?? null;
        const proto = rate === 9.6 ? 1 : rate === 40 ? 2 : 0;
        out.push({
          kind: 'rate-fallback', nodeId: id, severity: rate === 9.6 ? 'warn' : 'watch',
          sinceMs: since, basis: 'measured',
          evidence: [{ label: 'negotiated rate', value: RATE_LABEL[proto] ?? `${rate}k` }, { label: 'route', value: last?.routeKey ?? '—' }],
          narrative: `${node.name} regressed below 100 kbps on a route that previously sustained it — a degraded link on that path (not a device whose ceiling is 40k/9.6k, which this detector excludes).`,
        });
      }
    }

    // rtt-degraded — route-stratified median ≫ baseline, or, where the current
    // time-of-day band has not graduated, a fixed ceiling (v0.79.0, `rttYardstick`). Uses the
    // newest FRESH RTT in the window (not `last`), so a non-fresh tick doesn't
    // reset the dwell.
    {
      const norm = baselines.rttNormal(id, now);
      const confirmable = input.rttConfirmable?.(node) === true;
      const yard = rttYardstick(norm, confirmable);
      const obs = latestFresh(samples, now, (s) => (s.rtt != null && s.rtt >= 0 ? { rtt: s.rtt, t: s.t } : null));
      // NO recency conjunct here — RTT is a LEVEL, not an event count.
      //
      // v0.26 briefly added `now - obs.t <= DWELL_MS`, which silently disabled
      // this detector for any node that communicates less often than every
      // 5 minutes: dwell() stamps `since` on the tick the reading lands, so
      // maturing needs `now - since >= DWELL_MS` while the conjunct needs
      // `now - obs.t <= DWELL_MS` — satisfiable only if a SECOND fresh
      // breaching reading arrives inside the same 5 minutes. A battery or
      // low-traffic node reporting every 6-10 min could never fire again.
      //
      // The staleness bound the conjunct was reaching for already exists:
      // latestFresh only scans within WINDOW_MS, so the newest fresh reading
      // is at most 10 min old, and for a level signal the newest reading IS
      // the current best estimate — unlike flaps/timeouts/resyncs, where a
      // count from a burst that has stopped is stale evidence of a past event.
      // That bound applies to STARTING a breach. A matured one outlives the
      // window on its last slow round trip for a bounded time (v0.79.1, the
      // hold below): silence is not a reading, so it cannot end a level.
      //
      // The reading is tested with the restart's seed taken out (v0.77.1): an
      // excess that seed alone could produce is the restart, not the link.
      // Against a GRADUATED band's median (v0.79.0), which is exactly the
      // v0.77.1 allowance. A band that has not graduated is measured against
      // what the driver averaged after the seed instead, even when it holds a
      // few readings: its median is not a yardstick, and the ceiling judges the
      // node. Against 0, or against a few-reading median, a slow node's own
      // slow seed would be allowed for nearly in full, and the ceiling would
      // sleep for hours after every restart. (The baseline fold still
      // uses the median of a band with data; that is a learning question, not
      // a verdict.)
      const residue = obs != null ? rttFoldResidue(node.stats.commandsTX, obs.rtt, norm?.ready ? norm : null, input.rttSeed(id)) : 0;
      const b = !!(yard && obs != null && obs.rtt - residue > yard.line);
      // ONE SLOW ROUND TRIP IS NOT A LEVEL (v0.78.0). The average keeps 0.75 of
      // itself per transmission, so one frame above median + 16 scales lifts it
      // over the line alone, and a larger one keeps it there: a 700 ms frame on
      // 25±8 ms holds it over for six readings, its own and five more.
      // In the 13-day reference archive 14 of 30 rtt-degraded episodes were one
      // such frame, and their verification bursts spent 140 probes on it.
      // A breach therefore STARTS only when the two newest raw round trips in
      // the window are both over the same line; one that nothing backs asks the
      // caller for one confirmation probe. Where no probe can ever reach the
      // node, the newest round trip alone starts it. Once started, the average
      // alone holds it, as before: a level is not re-proven on every frame.
      const rk = key(id, 'rtt-degraded');
      // HELD THROUGH SILENCE (v0.79.1, RTT_HOLD_MARGIN_MS). A matured breach
      // with no fresh reading left in the window stands on its last SLOW round
      // trip, judged against the yardstick of now, for the sweep's cadence plus
      // the margin after it (or, once, after an unmeasured answer to our probe,
      // v0.80.3), and not on a Dead node (node-down
      // owns that one, and the sweep does not read a Dead node). It is shown,
      // marked held: it keeps its episode open and can open none.
      // Only a slow round trip carries a breach into the hold. The driver's
      // average keeps 0.75 of itself per transmission, so a sweep-only node that
      // has recovered still reads over the line for several sweeps on its
      // average alone, and a hold kept on the average showed such a node as
      // degraded for hours. Two newer round trips under the line drop the kept
      // reading (one owes a confirmation first, v0.79.2), so the next silence
      // clears the breach and its closing burst measures the node. An armed
      // breach keeps nothing.
      const kept = state.get(rk)?.rtt;
      const doubt = state.get(rk)?.rttDoubt;
      const holdMs = confirmable && input.sweepMs ? input.sweepMs + RTT_HOLD_MARGIN_MS : 0;
      // The deadline runs from the last counted round trip, or once (v0.80.3)
      // from our probe's answer that the driver counted no transmission for.
      const deadline = (k: { t: number; answeredAt?: number }): number => (k.answeredAt ?? k.t) + holdMs;
      const held = obs == null && kept != null && doubt?.kind !== 'normal' && yard != null && node.status !== NS.Dead && holdMs > 0 && now <= deadline(kept) && kept.judged > yard.line;
      const line = b ? yard!.line : Infinity;
      const frames = b ? rawRttFrames(samples).filter((f) => now - f.t <= WINDOW_MS) : [];
      const r1 = frames[frames.length - 1];
      const r2 = frames[frames.length - 2];
      const slow = r1 != null && r1.raw > line;
      const pair = slow && r2 != null && r2.raw > line;
      const armed = state.has(rk);
      if (b) input.rttOverLine?.(id);
      if (b && !armed && slow && !pair && confirmable) input.rttSuspect?.(id, r1);
      const since = held ? state.get(rk)!.since : dwell(state, rk, b && (armed || pair || (slow && !confirmable)), now);
      if (since != null) {
        const e = state.get(rk)!;
        // Live, the reading shown is timed from its newest round trip, and it is
        // kept for a hold only while that round trip is slow (above).
        const live = held ? null : { avg: obs!.rtt, judged: obs!.rtt - residue, residue, t: r1?.t ?? obs!.t, raw: frames.slice(-2).reverse().map((f) => f.raw) };
        if (live != null) {
          // CONFIRMED BOTH WAYS (v0.79.2). A breach starts on two slow round
          // trips, and the hold now ends on two normal ones. One normal round
          // trip, or one slow one read across a route change, owes one
          // confirmation probe and keeps the kept reading meanwhile; while it
          // waits the breach is not held, so a confirmation that never comes
          // lets it go at the window's end as before. On the reference mesh a
          // lone 178 ms read on a node still at 493 ms split one slowdown, and a
          // 1194 ms read taken as a node re-routed may have stretched another;
          // the confirmation now decides.
          const rerouted = r1 != null && routeChangedOn(samples, r1.t, input.ownRerouteAt?.(id) ?? null);
          // A doubt is asked only where a hold can still matter (the sweep on,
          // the kept reading inside its deadline and over the line of now);
          // elsewhere the v0.79.1 rule stands. A normal answer to a re-route
          // doubt is the second normal round trip: the re-route read was not one.
          const holdable = e.rtt != null && confirmable && holdMs > 0 && now <= deadline(e.rtt) && e.rtt.judged > line;
          const reroutedBefore = e.rttDoubt?.kind === 'reroute' && r2 != null && r2.t === e.rttDoubt.t;
          // A slow round trip refreshes the reading only once ROUTE_READ_SPAN_MS
          // old: its route change, or our read's failover, can land on the next
          // sample, after the tick that first sees the round trip.
          if (slow && !rerouted) { if (now - r1!.t >= ROUTE_READ_SPAN_MS) { e.rtt = live; delete e.rttDoubt; } }
          else if (r1 != null && !slow && r2 != null && (r2.raw <= line || reroutedBefore)) { delete e.rtt; delete e.rttDoubt; }
          else if (r1 != null && holdable) { e.rttDoubt = { t: r1.t, kind: slow ? 'reroute' : 'normal' }; input.rttSuspect?.(id, r1); }
          else if (r1 != null && !slow) { delete e.rtt; delete e.rttDoubt; }
          else if (r1 == null && holdable) {
            // ANSWERED, NOT MEASURED (v0.80.3). Our probe was answered but the
            // driver counted no transmission for it, so no round trip refreshes
            // the kept reading and its deadline would lapse while the node is
            // still slow. Once per kept reading, the deadline runs from this
            // answer instead, and one confirmation probe is asked for, to
            // measure the node rather than assume it. The ask stands while the
            // answer is in the window, or the caller withdraws it unsent; the
            // caller's cooldown, counted from the answer, spends one probe on it.
            const k = e.rtt!;
            if (k.answeredAt == null) {
              const s = latestFresh(samples, now, (x) => x);
              const probeAt = input.measuredProbeAt?.(id) ?? null;
              // Not after a Dead crossing since the probe: a NoAck moves no
              // counter, and what revived the node, its own report included,
              // cannot be told from our answer (the post-kill probe hold would
              // also keep the confirmation from being sent).
              if (s != null && unmeasuredProbeAnswer(s, probeAt, k.t, input.probeAnswerSpanMs) &&
                !samples.some((x) => x.t >= probeAt! && x.t <= s.t && x.dFlaps > 0)) k.answeredAt = s.t;
            }
            if (k.answeredAt != null && now - k.answeredAt <= WINDOW_MS) input.rttSuspect?.(id, { t: k.answeredAt, raw: null });
          }
        }
        const shown = held ? e.rtt! : live!;
        const ageMin = Math.round((now - shown.t) / 60_000);
        breaching = true;
        out.push({
          kind: 'rtt-degraded', nodeId: id, severity: 'watch', sinceMs: since, basis: 'measured',
          ...(held ? { held: true as const } : {}),
          evidence: [
            { label: 'RTT', value: held ? `${Math.round(shown.avg)}ms · ${ageMin}m ago` : `${Math.round(shown.avg)}ms` },
            // The yardstick it was judged against (v0.79.0): a ceiling breach
            // has no baseline to show, and printing the empty band's 0±8 would
            // claim one.
            yard!.basis === 'ceiling'
              ? { label: 'ceiling', value: `${RTT_CEILING_MS}ms · no normal for this band yet` }
              : { label: 'baseline', value: `${Math.round(norm!.median)}±${Math.round(norm!.scale)}ms${yard!.basis === 'capped' ? ` · capped at ${RTT_CEILING_MS}ms` : ''}` },
            ...(shown.residue >= 1 ? [{ label: 'restart allowance', value: `${Math.round(shown.residue)}ms (${node.stats.commandsTX} tx since driver start)` }] : []),
            // Last (v0.78.0): REMEDY cuts the evidence row at the screen's width,
            // and the yardstick must not be what falls off.
            ...(shown.raw.length > 0 ? [{ label: 'newest round trips', value: `${shown.raw.map((x) => Math.round(x)).join(', ')}ms` }] : []),
          ],
          narrative: (yard!.basis === 'learned'
            ? `${node.name}'s round-trip time is far above its normal for this route and time of day.`
            : yard!.basis === 'capped'
              ? `${node.name}'s round trips are over ${RTT_CEILING_MS} ms, slow on any route, although the normal learned for this route and time of day is wide enough to allow them.`
              : `${node.name}'s round trips are over ${RTT_CEILING_MS} ms, slow on any route. Its current route has no learned normal for this time of day yet (the RTT normal restarts on every route change), so the fixed ceiling is the yardstick.`)
            + (held ? ` No round trip has been measured for ${ageMin} min; the breach is held on the last slow one.` : ''),
        });
      }
    }

    // weak-signal — DIRECT nodes only (a routed node's rssi is its LAST HOP, not
    // the device). Requires timeout CORROBORATION (DESIGN §3.3): a thin margin
    // that isn't actually costing deliveries is not yet a problem. Uses the
    // newest fresh RSSI (dwell-stable). Honest basis: 'measured' only when the
    // noise floor is a real reading; against the −95 fallback it is 'inferred'.
    {
      // UNKNOWN IS NOT A ROUTE (v0.54.0). A null routeKey means the statistics
      // event carried no `lwr`, not that the node is direct — the same value
      // rate-fallback already treats fail-closed. This detector then asserted
      // "(direct route)" with basis 'measured' about a route it never saw, and
      // the margin it reported was a REPEATER's last hop, not the device's.
      // Resolved through latestFresh, not the raw `last`: dwell() clears on any
      // non-breaching tick, so gating on the newest sample would let one `lwr`
      // blink (the v0.47.0 nullable-routeKey shape) reset the dwell and stop
      // this detector maturing at all.
      const w = windowTimeoutRate(samples, now);
      // UNMEASURED IS NOT "NOT SUFFERING". Under MIN_WINDOW_TX sends there is no
      // rate, and on a mesh whose per-node traffic is the sweep ping that is every
      // node, always — so `w != null &&` made this detector unreachable. A failed
      // delivery is still an EVENT the store records: a send that exhausted its
      // retries marks the node Dead (dFlaps — RESEARCH §0's reliable RF-failure
      // signal; it moves no counter), and an ACKed reply-expecting send that went
      // unanswered moves dTimeout. One such event inside the lookback corroborates,
      // and the level inputs read the same lookback so the breach does not clear
      // ten minutes after the one fresh sample a sparse node produces. A measured
      // window still decides on its rate. Never for a node that is Dead now:
      // node-down owns that, and two cards for one fault is noise.
      const lookback = w != null ? WINDOW_MS : WEAK_EVENT_LOOKBACK_MS;
      const routeKey = latestFresh(samples, now, (s) => s.routeKey, lookback);
      const routed = routeKey !== 'direct';
      const rssi = latestFresh(samples, now, (s) => s.rssi, lookback);
      const { floor, measured: realFloor } = representativeFloor(input);
      const margin = rssi != null ? rssi - floor : null;
      let failures = 0;
      for (const s of samples) if (now - s.t <= WEAK_EVENT_LOOKBACK_MS) failures += s.dFlaps + (s.dTimeout ?? 0);
      const timeoutCorrob = w != null ? w.rate >= WEAK_TIMEOUT_RATE : failures > 0 && node.status !== NS.Dead;
      const b = !routed && !node.isLongRange && margin != null && margin < WEAK_MARGIN_DB && timeoutCorrob;
      const since = dwell(state, key(id, 'weak-signal'), b, now);
      if (since != null) {
        markDegrading(id, true, 'weak-signal');
        out.push({
          kind: 'weak-signal', nodeId: id, severity: 'watch', sinceMs: since,
          basis: realFloor ? 'measured' : 'inferred',
          evidence: [
            { label: 'SNR margin', value: `${Math.round(margin!)}dB${realFloor ? '' : ' (vs assumed −95 floor)'}` },
            w != null
              ? { label: 'timeouts', value: `${(w.rate * 100).toFixed(0)}%` }
              : { label: 'failed deliveries', value: `${failures} in 30m (too few sends for a rate)` },
          ],
          narrative: `${node.name} (direct route) has a thin signal margin over the noise floor and is losing replies — the classic RF-marginal-link pattern for a device far from the controller or behind an RF-hostile wall.`,
        });
      }
    }

    // chatty-device — dRx flood vs the mesh median (computed once below).
    // (breach evaluated in the second pass; see meshRxMedian.)

    // ghost-suspect — coverage-PROVEN, zero comms (destructive rec ⇒ strict).
    // INTENTIONALLY conservative (v0.14 review, accepted): keying on cumulative
    // freshSamples===0 flags only NEVER-communicated dead nodes, so a device
    // that once worked then died is NOT called a ghost here. That is the safe
    // bias — the eventual remediation (remove-failed) is destructive, and a
    // missed ghost costs far less than wrongly recommending removal of a real
    // device. A once-working dead node surfaces as dead-flap / plain-dead instead.
    {
      const cov = input.coverage(id);
      const rec = input.recordingSince();
      const observedMs = cov ? now - cov.firstSeenAt : rec ? now - rec : 0;
      const dead = node.status === NS.Dead;
      const noComms = cov != null && cov.freshSamples === 0;
      const b = dead && noComms && observedMs >= GHOST_MIN_COVERAGE_MS;
      const since = dwell(state, key(id, 'ghost-suspect'), b, now);
      if (since != null) {
        out.push({
          kind: 'ghost-suspect', nodeId: id, severity: 'warn', sinceMs: since, basis: 'inferred',
          evidence: [{ label: 'observed', value: `${Math.floor(observedMs / 86_400_000)}d, 0 successful comms` }],
          narrative: `${node.name} has been dead with no successful communication for days — possibly a ghost (a device removed without exclusion). Removing a failed node is destructive and only succeeds if the controller already considers it failed; verify before confirming.`,
        });
        breaching = true;
      }
    }

    void breaching; // per-node dwell drives emission; the gate uses degradingNow
  }

  // ── chatty-device (needs the mesh median) ─────────────────────────────────
  const rxRates = nodes
    .filter((n) => !n.isController)
    .map((n) => windowRxRate(input.recent(n.nodeId), now))
    .filter((r): r is number => r != null && r > 0)
    .sort((a, b) => a - b);
  const rxMedian = rxRates.length ? rxRates[rxRates.length >> 1] : 0;
  let floodNode: number | null = null;
  for (const node of nodes) {
    if (node.isController) continue;
    const rr = windowRxRate(input.recent(node.nodeId), now);
    const b = rr != null && rxMedian > 0 && rr >= rxMedian * RX_FLOOD_MULT && rr >= 6; // ≥6 reports/min AND ≫ median
    const since = dwell(state, key(node.nodeId, 'chatty-device'), b, now);
    if (since != null) {
      floodNode = node.nodeId;
      out.push({
        kind: 'chatty-device', nodeId: node.nodeId, severity: 'watch', sinceMs: since, basis: 'measured',
        evidence: [{ label: 'report rate', value: `${rr!.toFixed(1)}/min vs mesh ${rxMedian.toFixed(1)}/min` }],
        narrative: `${node.name} is flooding the mesh with reports (orders of magnitude over the median). Tune its reporting thresholds (change-based, not timed) or re-include without S0 — traffic like this degrades everyone.`,
      });
    }
  }

  // ── correlation ladder: is this a MESH-level event? ───────────────────────
  // Breadth over ACTIVE nodes, with hard floors so a coincidental pair on a
  // quiet mesh can't be called mesh-wide (v0.14 review: the K=2 dichotomy), and
  // HYSTERESIS (fire high, release low) so a momentary breadth dip doesn't drop
  // the event — which would regress the Remedy screen to N independent faults.
  const meshKey = key(null, 'mesh-interference');
  const wasMeshActive = state.has(meshKey);
  const activeNodes = nodes.filter((n) => !n.isController && input.recent(n.nodeId).some((s) => now - s.t <= WINDOW_MS && s.dTx != null && s.dTx > 0));
  const degradedActive = activeNodes.filter((n) => degradingNow.get(n.nodeId)).length;
  const frac = activeNodes.length > 0 ? degradedActive / activeNodes.length : 0;
  const threshold = wasMeshActive ? MESH_RELEASE_FRACTION : MESH_ACTIVE_FRACTION;
  const meshBreach =
    activeNodes.length >= MESH_MIN_ACTIVE && degradedActive >= MESH_MIN_DEGRADED && frac >= threshold;
  // A SHOWN mesh-interference whose breach goes on while controller-degraded
  // is matured is HELD (v0.82.0 review): not shown, as the ladder shows one
  // mesh-scoped event at a time, but live for the Log and the episode, with
  // its since kept. Its breach is still checked on every tick, against the
  // release fraction and the floors (MESH_MIN_ACTIVE, MESH_MIN_DEGRADED) as an
  // unheld event's is; once it ends the key goes (a real end, logged cleared).
  // Reset, it was logged "cleared" while the breadth that raised it went on,
  // and raised afresh five minutes after the controller event. A dwell still
  // arming is reset as before: no mesh event starts under one.
  // On the tick the controller event ends, the breadth it held through is
  // judged afresh: the serial fault outranks it as a cause, so the hold
  // proves nothing about it. At the raise line it is shown again at once,
  // from its first since. Under the raise line but over the release line it
  // is neither raised nor ended: the key goes as withdrawn unjudged
  // (`heldExpired`), not cleared. Under the release line or a floor it has
  // ended.
  const meshEntry = state.get(meshKey);
  const meshShown = meshEntry != null && meshEntry.lastSeen - meshEntry.since >= DWELL_MS;
  let meshSince: number | null = null;
  if (controllerEvent && meshBreach && meshShown) {
    dwell(state, meshKey, true, now);
    meshEntry.held = true;
  } else if (meshEntry?.held === true && meshBreach && frac < MESH_ACTIVE_FRACTION) {
    state.delete(meshKey);
    input.heldExpired?.(meshKey);
  } else {
    meshSince = dwell(state, meshKey, meshBreach && !controllerEvent, now);
    if (meshSince != null) delete state.get(meshKey)!.held;
  }

  let meshEventId: string | null = controllerEvent;
  if (meshSince != null) {
    meshEventId = 'mesh';
    // Disambiguate: flooding (a chatty offender) vs interference (the residual).
    if (floodNode != null) {
      out.push({
        kind: 'mesh-interference', nodeId: null, severity: 'warn', sinceMs: meshSince, basis: 'measured',
        evidence: [{ label: 'active nodes degraded', value: `${degradedActive}/${activeNodes.length}` }, { label: 'flooding node', value: `#${floodNode}` }],
        narrative: `Many nodes degraded together AND node #${floodNode} is flooding the mesh — the likely cause is that traffic, not RF interference. Fix the chatty device first.`,
      });
    } else {
      out.push({
        kind: 'mesh-interference', nodeId: null, severity: 'warn', sinceMs: meshSince, basis: 'inferred',
        evidence: [{ label: 'active nodes degraded', value: `${degradedActive}/${activeNodes.length} in the same window` }],
        narrative: 'Many nodes degraded together with no controller-serial or flooding cause — likely an RF-environment event (interference). No noise-floor measurement is used to confirm this yet; treat as a lead, not a verdict.',
      });
    }
  }

  // ── edge-cluster: a small correlated subset sharing ONE upstream repeater ──
  // The middle scale between a per-node symptom and a mesh-wide event: when the
  // degradation is NOT mesh-wide but ≥EDGE_MIN_MEMBERS nodes that all route
  // through a COMMON repeater are degrading together — AND that repeater itself
  // looks healthy — the shared dependency (its link, power, or placement) is the
  // single likely cause, not each node individually. Requiring the repeater to be
  // NON-degrading is the sharp signal: a repeater that is itself failing already
  // shows its own card, and the interesting case is the SILENT shared dependency.
  // TOGETHER is judged, not assumed (v0.82.2). Through v0.82.1 "degrading" was
  // enough. A slow run has no window, so one door sensor silent for five hours,
  // then for eleven, made a quorum twice in a day, each time with another one
  // that had just gone slow, and the card said the two were degrading together.
  // Now a node counts by a problem it has on this tick that began within one
  // sweep (`spanMs`: the sweep's cadence plus the margin of a late read) of
  // another node's on that repeater: a node only the sweep reads is first seen
  // to share a fault up to a sweep after its neighbour. When a slow route was
  // last read plays no part. A sleeping sensor speaks when it is used, its
  // silence ends no problem, and a neighbour that only the sweep reads is
  // marked at its SECOND slow reading, two sweeps on (review: a limit on that
  // age kept the card away for hours, or for good). Any other node will do, so
  // no device takes another's place: two pairs that failed five hours apart are
  // the four members of the repeater's one card. A node that counted in the
  // cluster SHOWN is part of the fault (`shared`) for SHARED_FAULT_MS after it
  // last did, and counts by any problem it has there: a marginal repeater ends
  // its slow stretch and begins it anew, hours after the others'. Dropped for
  // that, the cluster was logged cleared with its fault going on.
  // Not shown while a mesh/controller event owns the story. A cluster already
  // SHOWN is still judged then, and HELD while it keeps its quorum (v0.82.0
  // review): live for the Log and its episode, its since kept, shown again at
  // once when the event ends. Deleted, it was logged "cleared" though its
  // members were unchanged and still breaching, and raised afresh five minutes
  // after the event. No cluster starts or matures under an event: only the
  // shown ones compete for members then, and an arming one is dropped. A held
  // one is judged on its members alone: its head degrading too belongs to the
  // event (in a mesh-wide RF event the head is as likely to degrade as any
  // node), so the head-healthy gate applies again on the tick the event ends.
  // A head OFF the roster cannot be gated either (v0.82.0 review: a roster
  // blink, the gap of a replace_failed_node), but its members are on the
  // roster and judged. A cluster SHOWN before the head left is HELD the same
  // way: ranked among the candidates on its members alone, claiming them in
  // the same order (so a repeater that loses to it with the head present
  // cannot form over them meanwhile, and a larger one still wins),
  // never shown, and kept only while it claims a quorum. Its members' own
  // cards are shown, as no card for the cluster can be, each marked
  // `heldUnder` it, so none opens an episode while the cluster's is held
  // open. One still arming is dropped, as under an event: none arms or
  // matures over ticks its head was not judged. The head back, the gate
  // applies again on that tick. The data layer drops the key, as every key
  // of the head, at the eviction (the head off the roster ROSTER_DEPART_MS,
  // back later or not) and at a device swap (forgetSwappedDevice).
  const edgeShown = (rep: number): boolean => {
    const e = state.get(key(rep, 'edge-cluster'));
    return e != null && e.lastSeen - e.since >= DWELL_MS;
  };
  // The shown clusters each node was a member of, its route through the head,
  // less than DWELL_MS ago (v0.82.1). Off every one of those heads, it still
  // counts for them, and for them alone. The driver rewrites `lwr` from every
  // transmit report, so one send that failed over and a next one that did not
  // ended the cluster, logged "cleared" with its members still breaching,
  // opened an episode for each and raised the cluster again a dwell later.
  // Counted for the repeater that one send went through as well, it could be
  // claimed there by a cluster of the same size or larger, with the same end
  // (review). A route given up for good stops counting a dwell after it was
  // last used, as a breach starts to after one. A cluster still arming has no
  // such grace: it needs its quorum on the head itself on every tick.
  const lately = new Map<number, number[]>();
  for (const [k, e] of state) {
    if (e.onHead == null) continue; // only a cluster shown or held has one
    const rep = Number(k.slice(0, -EDGE_SUFFIX.length));
    for (const [id, at] of e.onHead) {
      if (Math.abs(now - at) < DWELL_MS) (lately.get(id) ?? lately.set(id, []).get(id)!).push(rep);
    }
  }
  const shared = (state.shared ??= new Map<string, SharedFault>());
  for (const [k, f] of shared) if (Math.abs(now - f.at) > SHARED_FAULT_MS) shared.delete(k);
  /** When each problem `id` has on this tick that counts toward repeater `rep`
   *  began, earliest first: a slow run on a route through it, and every other
   *  kind. */
  const problemStarts = (id: number, rep: number): number[] => {
    const kinds = degradingBy.get(id) ?? [];
    // A slow run belongs to its route: it counts where that runs through the
    // head. A member seen on the head less than a dwell ago is judged on the
    // run it left there as well, for a dwell: one send that failed over puts
    // another run in its place, be the route it took through the head too, or
    // the roster a poll behind it.
    const run = input.rateRun(id);
    const member = lately.get(id)?.includes(rep) === true;
    const left = member && run?.left != null && Math.abs(now - run.left.at) < DWELL_MS ? run.left.run : null;
    const slow = [member || kinds.includes('rate-fallback') ? run : null, left].flatMap((r) =>
      r?.firstBelowTxAt != null && rateRegressed(r) && routeKeyVia(r.routeKey, rep) ? [r.firstBelowTxAt] : []);
    return [...kinds.filter((k) => k !== 'rate-fallback').map((k) => problems.get(key(id, k))!.first), ...slow].sort((a, b) => a - b);
  };
  /** The members of `rep`'s cluster among `starts`, ids ascending. `present` is
   *  the start of the first problem a member has now that began within the span
   *  of another node's, else of its first; `began` that of the one its part in
   *  the fault began with, as remembered, else the same. */
  const together = (rep: number, starts: ReadonlyMap<number, readonly number[]>): { id: number; began: number; present: number }[] => {
    const linked = (id: number, t: number): boolean => [...starts].some(([o, ts]) => o !== id && ts.some((u) => Math.abs(u - t) <= spanMs));
    return [...starts].flatMap(([id, ts]) => {
      const link = ts.find((t) => linked(id, t));
      const began = ts.length === 0 ? undefined : shared.get(`${id}:${rep}`)?.began ?? link;
      return began == null ? [] : [{ id, began, present: link ?? ts[0] }];
    }).sort((x, y) => x.id - y.id);
  };
  const edgeReps = new Set<number>(); // repeater ids that head a cluster judged at quorum this tick
  const edgeClusters: { rep: number; repName: string; key: string; members: number[]; away: number; apartMs: number; since: number }[] = [];
  const heldOffRoster: { key: string; members: number[] }[] = []; // held this tick with its head off the roster
  {
    const nodeById = new Map(nodes.map((n) => [n.nodeId, n] as const));
    // repeater id → its degrading downstream nodes, each with when its problems were first seen.
    const byRepeater = new Map<number, Map<number, number[]>>();
    for (const node of nodes) {
      if (node.isController) continue;
      // The route in use only (v0.82.1), or for a dwell after leaving it the
      // one it was in a shown cluster by. The previous one (`nlwr`) counted too, for as long as
      // the driver kept it, and the card says its members route through the
      // head. In a 10-day reference log every cluster (3, 17 h of warning)
      // reached its quorum through a previous route. A node on another route
      // shows its own card.
      const inUse = node.stats.lwr?.repeaters ?? [];
      const kept = lately.get(node.nodeId) ?? [];
      const onRoute = kept.length === 0 || kept.some((h) => inUse.includes(h));
      for (const r of new Set(onRoute ? inUse : kept)) {
        if (r === node.nodeId) continue; // never cluster a node under itself
        const head = nodeById.get(r);
        if (head == null && !edgeShown(r)) continue; // off the roster: only a shown cluster's head, judged on its members alone
        if (head?.isController) continue; // head must be a non-controller node
        if (degradingNow.get(r) && !(meshEventId && edgeShown(r))) continue; // ← the head repeater must itself look healthy (a held cluster's head: the event's)
        (byRepeater.get(r) ?? byRepeater.set(r, new Map()).get(r)!).set(node.nodeId, problemStarts(node.nodeId, r));
      }
    }
    // Greedy DISJOINT assignment: largest cluster first, so a node routed
    // through two shared repeaters is credited to exactly ONE cluster — never
    // double-counted, double-subsumed, or double-carded. Of two the same size a
    // shown one keeps its members (v0.82.2: it ended for one not yet shown),
    // then the lower repeater id.
    const candidates = [...byRepeater.entries()]
      .map(([rep, starts]) => ({ rep, starts, size: together(rep, starts).length }))
      .filter(({ rep, size }) => size >= EDGE_MIN_MEMBERS && (!meshEventId || edgeShown(rep)))
      .sort((a, b) => b.size - a.size || Number(edgeShown(b.rep)) - Number(edgeShown(a.rep)) || a.rep - b.rep);
    const claimed = new Set<number>();
    for (const { rep, starts } of candidates) {
      const parts = together(rep, new Map([...starts].filter(([m]) => !claimed.has(m))));
      const members = parts.map((x) => x.id);
      if (members.length < EDGE_MIN_MEMBERS) continue; // dropped below quorum after earlier claims
      // The closer of the two: the present problems, or the ones the parts began
      // with. A repeater that lets frames through has the first hours apart, and
      // a fault that comes back, with another node in it, the second (review).
      const spread = (at: readonly number[]): number => Math.max(...at) - Math.min(...at);
      const apartMs = Math.min(spread(parts.map((x) => x.began)), spread(parts.map((x) => x.present)));
      members.forEach((m) => claimed.add(m));
      const k = key(rep, 'edge-cluster');
      const since = dwell(state, k, true, now);
      edgeReps.add(rep);
      const e = state.get(k)!;
      const here = members.filter((m) => nodeById.get(m)?.stats.lwr?.repeaters.includes(rep));
      if (since != null) {
        const onHead = (e.onHead ??= new Map<number, number>());
        for (const m of here) onHead.set(m, now);
        for (const { id, began } of parts) shared.set(`${id}:${rep}`, { began, at: now });
      }
      if (!nodeById.has(rep)) {
        e.held = true;
        heldOffRoster.push({ key: k, members });
      } else if (meshEventId) e.held = true;
      else {
        delete e.held;
        if (since != null) edgeClusters.push({ rep, repName: nodeById.get(rep)?.name ?? `#${rep}`, key: k, members, away: members.length - here.length, apartMs, since });
      }
    }
  }
  // Clear the dwell for any edge-cluster key that lost quorum or vanished this
  // tick, or was still arming when a mesh event held the clusters or its head
  // left the roster — else a stale `since` would let a re-formed cluster
  // mature instantly (and the map would leak keys). A held one at quorum,
  // its head off the roster or not, is among `edgeReps`.
  {
    const stale: string[] = [];
    for (const k of state.keys()) {
      if (!k.endsWith(EDGE_SUFFIX)) continue;
      if (edgeReps.has(Number(k.slice(0, -EDGE_SUFFIX.length)))) continue;
      stale.push(k);
    }
    for (const k of stale) state.delete(k);
  }
  // The own cards of the members a cluster held with its head off the roster
  // claims are shown, not subsumed: no card for the cluster can be (v0.82.0
  // review). The ones it would subsume (chatty-device exempt) are marked held
  // under it, for the episode lifecycle alone. No edge-cluster card is in
  // `out` yet. Under an event the event's subsumption below applies as well.
  for (const { key: clusterKey, members } of heldOffRoster) {
    for (const s of out) {
      if (s.nodeId != null && s.kind !== 'chatty-device' && members.includes(s.nodeId)) s.heldUnder = clusterKey;
    }
  }
  // Emit matured clusters and COLLAPSE their members' per-node RF faults under the
  // cluster (mirrors the mesh subsumption) so the operator sees one shared cause,
  // not N scattered cards. chatty-device is exempt (a flooding member is its own
  // story), as is the head repeater (nodeId), which is never a member.
  for (const { rep, repName, key: clusterKey, members, away, apartMs, since } of edgeClusters) {
    // The head passed the gate, so nothing marked it degrading, but it can still
    // show a card of a kind that does not mark (missed-replies, quiet-node,
    // node-down …). Every per-node card is in `out` by now: name it, rather
    // than say the repeater is not flagged beside its own card (review).
    const headKinds = [...new Set(out.filter((s) => s.nodeId === rep).map((s) => s.kind))].sort();
    const headClause = headKinds.length === 0
      ? 'and that repeater itself is not flagged'
      : `and that repeater is not marked degrading (its own card${headKinds.length === 1 ? '' : 's'}: ${headKinds.join(', ')})`;
    // What speaks for the head (v0.82.2): the other nodes on it, heard
    // within the span, that do well. Counted for the reader; it decides nothing.
    // One that was on this card within the span is left out, as its members are,
    // whose parts were stamped above: with some frames getting through it comes
    // and goes, and spoke for the head each time it was off (review).
    // One with a card of its own does not do well, though its kind marks no
    // node degrading (missed-replies, a node-down kept through Unknown): the row
    // read "2 of 2" above the missed-replies card of one of the two (review). A
    // flooding node's link is fine, and another cluster's card says its head is.
    const carded = new Set(out.filter((s) => s.kind !== 'chatty-device' && s.kind !== 'edge-cluster').map((s) => s.nodeId));
    const others = nodes.filter((n) => n.stats.lwr?.repeaters.includes(rep) &&
      n.stats.lastSeen != null && now - n.stats.lastSeen <= spanMs && now - (shared.get(`${n.nodeId}:${rep}`)?.at ?? -Infinity) > spanMs);
    const well = others.filter((n) => n.status !== NS.Dead && !degradingNow.get(n.nodeId) && !carded.has(n.nodeId)).length;
    // The count comes before the name: REMEDY shows the narrative's first line
    // only, and after a long name an 80-column card cut it off (review).
    const via = away === 0
      ? `that all route through repeater #${rep} (${repName})`
      : `(${away} not seen on it now) that route through repeater #${rep} (${repName})`;
    out.push({
      kind: 'edge-cluster', nodeId: rep, members, severity: 'warn', sinceMs: since, basis: 'measured',
      // What the claim rests on (v0.82.2). The repeater, the count and the
      // members are on the lines around this row on REMEDY, and it holds both
      // of these at 80 columns. A member's id is never in one: the list was,
      // and a clipped `#23` read `#2`, an innocent node (v0.45.0).
      evidence: [
        { label: 'first seen', value: `≤${apartText(apartMs)} apart` },
        ...(others.length > 0 ? [{ label: 'others on it', value: `${well} of ${others.length} not degrading` }] : []),
      ],
      narrative: `${members.length} nodes ${via} are degrading together, ${headClause} — the shared dependency (its link, power, or placement) is the likely common cause, not each node individually. Check that repeater before touching the downstream devices.`,
    });
    for (const s of out) {
      if (s.nodeId != null && s.kind !== 'chatty-device' && s.kind !== 'edge-cluster' && members.includes(s.nodeId)) {
        s.subsumedBy = clusterKey;
      }
    }
  }

  // Detection ≠ advice: under an active mesh event, DEMOTE per-node symptoms
  // (annotate, never delete) so the operator sees one event, not N faults.
  if (meshEventId) {
    for (const s of out) {
      if (s.nodeId != null && s.kind !== 'chatty-device') s.subsumedBy = meshEventId;
    }
  }

  // Rank: crit > warn > watch, then mesh/controller first, then by dwell age.
  const sevRank: Record<Severity, number> = { crit: 0, warn: 1, watch: 2 };
  out.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || (a.nodeId == null ? -1 : 1) - (b.nodeId == null ? -1 : 1) || a.sinceMs - b.sinceMs);
  return out;
}

/** Representative noise floor for margin math — the controller's measured floor
 *  if present, else the −95 dBm fallback — and whether it was measured. ONE
 *  source for both (v0.75.2): the "measured" basis had come from whether a
 *  driver sample existed at all, so a −95 fallback was labelled measured. */
function representativeFloor(input: DetectInput): { floor: number; measured: boolean } {
  const m = medianNoiseFloor(input.controller?.backgroundRSSI ?? []);
  return { floor: m ?? DEFAULT_NOISE_FLOOR, measured: m != null };
}

/** Forgets what the detector keeps about a node: its dwells, since when it has
 *  had each problem, its place in the clusters it was in, and its part in the
 *  faults of repeaters, its own among them (v0.82.2). */
export function forgetNode(state: SymptomState, nodeId: number): void {
  for (const m of [state, state.problems, state.shared]) for (const k of [...(m?.keys() ?? [])]) if (k.startsWith(`${nodeId}:`)) m!.delete(k);
  for (const k of [...(state.shared?.keys() ?? [])]) if (k.endsWith(`:${nodeId}`)) state.shared!.delete(k);
  for (const e of state.values()) e.onHead?.delete(nodeId);
}

/** The set of node ids with an ACTIVE (non-subsumed) symptom — for quarantine
 *  (baselines must not learn while a node is symptomatic). */
export function symptomaticNodes(symptoms: Symptom[]): Set<number> {
  const s = new Set<number>();
  for (const sym of symptoms) if (sym.nodeId != null) s.add(sym.nodeId);
  return s;
}

/**
 * Node ids with ANY active dwell entry — i.e. currently breaching a detector,
 * whether or not it has matured to a surfaced symptom. This is the correct
 * quarantine set (v0.14 review): the DESIGN invariant is that windows INSIDE a
 * symptom's dwell are excluded from the baseline, but the arming window (5 min
 * of breach before emission) is exactly "inside the dwell" — folding those bad
 * samples ratchets the baseline toward the pathology and desensitizes the very
 * detector that would catch it next time.
 */
/** Symptoms HELD (v0.76.0: s2-desync through a dark lane; v0.82.0:
 *  missed-replies while its 24 h window cannot be judged, a shown
 *  edge-cluster that keeps its quorum under a larger event or with its head
 *  off the roster, and a shown mesh-interference whose breach goes on under
 *  a larger event): not emitted — there is nothing to show, no node to show
 *  it on, or a larger event owns the story — but still live, so the episode
 *  lifecycle and the activity log neither close them during the gap nor
 *  reopen them after it. A mesh-scoped key (`mesh:`) has no node (null). */
export function heldSymptoms(state: SymptomState): { key: string; nodeId: number | null; kind: SymptomKind }[] {
  const out: { key: string; nodeId: number | null; kind: SymptomKind }[] = [];
  for (const [k, e] of state) {
    if (e.held !== true) continue;
    const i = k.indexOf(':');
    const head = k.slice(0, i);
    const id = Number(head);
    if (head === 'mesh') out.push({ key: k, nodeId: null, kind: k.slice(i + 1) as SymptomKind });
    else if (Number.isInteger(id) && id > 0) out.push({ key: k, nodeId: id, kind: k.slice(i + 1) as SymptomKind });
  }
  return out;
}

/**
 * The node-down dwells to carry across a restart of this add-on (v0.79.3).
 * The dwell state lives in memory: without this a restart withdrew a raised
 * node-down (`latched`) and re-armed it from the restart, so an outage already
 * known read clear until it matured again — and, while v0.79.2 read the
 * add-on's own start as a driver start, for 90 minutes on a FLiRS node.
 *
 * `waiting` false (v0.79.5) leaves out a dwell still on its 5-minute dwell,
 * neither raised nor a start death: a copy of one written while the add-on
 * runs goes stale within the dwell, and after a crash restart one that had
 * ended came back with its old onset and was raised at once if the node read
 * Dead again. Once the engine has taken the carry, only the shutdown save
 * carries those.
 */
export function nodeDownCarry(state: SymptomState, waiting = true): NodeDownCarry[] {
  const out: NodeDownCarry[] = [];
  for (const [k, e] of state) {
    if (!k.endsWith(NODE_DOWN_SUFFIX)) continue;
    if (!waiting && e.latched !== true && e.start !== true) continue;
    const id = Number(k.slice(0, -NODE_DOWN_SUFFIX.length));
    if (Number.isInteger(id) && id > 0) out.push({ nodeId: id, since: e.since, latched: e.latched === true, start: e.start === true });
  }
  return out;
}

/**
 * Seed carried node-down dwells (v0.79.3) for the nodes `keep` admits, never
 * over an entry this run already holds. Their status is not trusted: the
 * detector reads each one again on its next tick, and a node read Alive,
 * Awake or Asleep there drops it, as any dwell is dropped (Unknown is no
 * reading). A `since` ahead of `now` (a host without a clock battery boots
 * behind its last save) is taken as `now`; a raised one is raised at once all
 * the same, dated from the restart. Each keeps the boot verdict it carries
 * (v0.79.5), the one taken at its first Dead reading, in whichever run first
 * read it (for a dwell 0.79.3 or 0.79.4 wrote, the verdict that version last
 * took): the boot is judged at a death's first reading only. Returns how many
 * were seeded.
 */
export function seedNodeDown(state: SymptomState, carried: readonly NodeDownCarry[], keep: (nodeId: number) => boolean, now: number): number {
  let n = 0;
  for (const c of carried) {
    const k = key(c.nodeId, 'node-down');
    if (!keep(c.nodeId) || state.has(k)) continue;
    const since = Math.min(c.since, now);
    // lastSeen: Dead as of the restart, as far as this run knows.
    state.set(k, { since, lastSeen: now, hits: 1, ...(c.latched ? { latched: true as const } : {}), ...(c.start ? { start: true as const } : {}) });
    n += 1;
  }
  return n;
}
const NODE_DOWN_SUFFIX = ':node-down';

/**
 * The parts nodes have in the faults of repeaters, to carry across a restart of
 * this add-on (v0.82.2 review). The evidence file keeps slow runs with their
 * starts, but not when a problem of another kind began, nor who was linked to
 * whom. Without the parts a cluster was not raised again after an update of the
 * add-on, though nothing had changed, when one member was slow and another lost
 * replies, when one had gone slow anew, or when two were linked through a
 * device well again since.
 */
export function sharedFaultCarry(state: SymptomState): SharedFaultCarry[] {
  return [...(state.shared ?? [])].map(([k, f]) => {
    const [nodeId, rep] = k.split(':').map(Number);
    return { nodeId, rep, began: f.began, at: f.at };
  });
}

/** Seed them, where `keep` admits the node and the repeater. The next tick
 *  drops any that has run out, and counts no node without a problem. */
export function seedSharedFaults(state: SymptomState, carried: readonly SharedFaultCarry[], keep: (nodeId: number) => boolean): void {
  const shared = (state.shared ??= new Map<string, SharedFault>());
  for (const c of carried) if (keep(c.nodeId) && keep(c.rep)) shared.set(`${c.nodeId}:${c.rep}`, { began: c.began, at: c.at });
}

const CHRONIC_RP_SUFFIX = ':chronic-return-path';
const MISSED_REPLIES_SUFFIX = ':missed-replies';

/**
 * The keys whose breach has begun and has not been seen to last DWELL_MS yet
 * (v0.82.1): the symptom is not shown, but its problem is there. The episode
 * lifecycle holds a close that falls due over one (planEpisodeLifecycle). A
 * judged tick without the breach deletes the entry, and so the key. A tick
 * that could not judge it (too few sends in the window, the node off the
 * roster) does not: the detector keeps such an entry and matures it from its
 * first `since`. It stops counting DWELL_MS after it was last judged, as the
 * detector's own keep rule does. A kind with a longer dwell counts for its
 * first DWELL_MS only.
 */
export function armingKeys(state: SymptomState, now: number): Set<string> {
  const s = new Set<string>();
  for (const [k, e] of state) {
    if (e.held !== true && e.lastSeen - e.since < DWELL_MS && now - e.lastSeen <= DWELL_MS) s.add(k);
  }
  return s;
}

/**
 * Nodes with a dwell entry: the arming half of zwaveData's quarantine, whose
 * baselines are not folded. Every entry counts, armed, matured or held, but a
 * chronic-return-path or missed-replies entry no tick has judged breaching
 * for longer than the dwell: detectSymptoms keeps it across windows too thin
 * to judge (missed-replies for up to a day, v0.82.0), so its verdict survives
 * them, and it says nothing about the node now.
 */
export function armingNodes(state: SymptomState, now: number): Set<number> {
  const s = new Set<number>();
  for (const [k, e] of state) {
    if (k.endsWith(CHRONIC_RP_SUFFIX) && now - e.lastSeen > DWELL_MS) continue;
    // A clock stepped back behind its last judgement leaves it unjudged too.
    if (k.endsWith(MISSED_REPLIES_SUFFIX) && (now - e.lastSeen > DWELL_MS || now < e.lastSeen)) continue;
    const idPart = k.slice(0, k.indexOf(':'));
    const id = Number(idPart);
    if (Number.isInteger(id) && id > 0) s.add(id);
  }
  return s;
}

/**
 * The nodes armingNodes counts only for HELD entries (v0.82.0 review): a
 * matured symptom kept live but not shown, either while it cannot be judged
 * (s2-desync through a dark lane, missed-replies while its window cannot be
 * judged) or while a larger event owns the cause (the head of an edge cluster
 * under a mesh or controller event; a held mesh-interference has no node and
 * is not counted). Their baseline is held as an arming node's is, and the
 * quarantine is the same set, but nothing on them is arming, so DETAIL names
 * this hold apart. A node with any other counted entry is arming. An s2-desync
 * can be SHOWN while its entry is still flagged held (a carried tick), so
 * baselineHold asks symptomatic first. Built from armingNodes, so the two
 * share its skip rules.
 */
export function heldOnlyNodes(state: SymptomState, now: number): Set<number> {
  const notHeld = armingNodes(new Map([...state].filter(([, e]) => e.held !== true)), now);
  return new Set([...armingNodes(state, now)].filter((id) => !notHeld.has(id)));
}
