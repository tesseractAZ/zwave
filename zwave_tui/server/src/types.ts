/**
 * Shared type contract for the Z-Wave TUI add-on.
 *
 * This file is the load-bearing interface every other module codes against:
 *   • zwave/zwaveData.ts   PRODUCES NodeSnapshot[] / ControllerSnapshot
 *   • zwave/health.ts      MAPS NodeSnapshot -> HealthResult
 *   • telnet/dataProvider  EXPOSES the DataProvider surface to the render loop
 *   • telnet/screens/*     CONSUME (view, DataProvider) -> string[]
 *
 * Keep it stable. Adding optional fields is safe; renaming/removing breaks
 * every consumer at once (which is the point — the typecheck catches it).
 */

/** Z-Wave JS NodeStatus enum (from the driver). */
export enum NodeStatus {
  Unknown = 0,
  Asleep = 1,
  Awake = 2,
  Dead = 3,
  Alive = 4,
}

export const NODE_STATUS_LABEL: Record<number, string> = {
  0: 'unknown',
  1: 'asleep',
  2: 'awake',
  3: 'dead',
  4: 'alive',
};

/** One HA entity belonging to a Z-Wave node. */
export interface NodeEntity {
  entityId: string;
  domain: string; // light | switch | sensor | binary_sensor | button | number | select | update | event | fan
  name?: string;
  // No `state` here (dropped v0.35): the registry roster is identity only and
  // never carried one. Live state is EntityLiveState below, which the Detail
  // screen actually reads — two places to look for a state, one of them always
  // undefined, is worse than one.
}

/** A node entity joined with its CURRENT live state (Detail entity list, v0.22).
 *  `state` is null when the entity is unavailable/unknown or not yet fetched;
 *  `attrs` carries the handful of attributes the renderer formats per-domain
 *  (brightness, current_temperature, unit_of_measurement, current_position …). */
export interface EntityLiveState {
  entityId: string;
  domain: string;
  name: string;
  state: string | null;
  attrs: Record<string, unknown>;
}

/** One Z-Wave device configuration parameter (zwave_js/get_config_parameters). */
export interface ConfigParam {
  key: string; // stable HA param key, e.g. "3-112-0-3"
  label: string; // metadata.label
  value: number | null; // current value
  valueLabel: string | null; // enum label for `value`, when the param is an enum
  unit: string | null;
  writeable: boolean;
  min: number | null;
  max: number | null;
  // ── addressing + options for set_config_parameter (v0.23 writes) ──
  property: number; // config-parameter number
  propertyKey: number | null; // partial-parameter bitmask key, when present
  endpoint: number; // device endpoint (0 = root)
  states: Record<string, string> | null; // enum value→label options, when an enum
}

export type ConfigStatus = 'idle' | 'loading' | 'ready' | 'error' | 'unsupported';
/** Result of a per-node config-parameter fetch (lazy, cached). */
export interface ConfigParamsResult {
  status: ConfigStatus;
  params: ConfigParam[];
  error?: string;
}

/** Live routing statistics for one route (LWR or NLWR). */
export interface RouteStat {
  repeaters: number[]; // node ids of repeaters in the route (empty = direct)
  protocolDataRate: number | null; // 1=9.6k 2=40k 3=100k 4=LR
  rssi: number | null; // dBm of the route
  repeaterRSSI: number[]; // per-hop rssi
  routeFailedBetween: [number, number] | null; // [a,b] node ids the route failed between
}

/** Per-node link/RF statistics (from subscribe_node_statistics; may be partial). */
export interface NodeStats {
  rtt: number | null; // ms round-trip
  rssi: number | null; // last dBm
  lwr: RouteStat | null; // last working route
  nlwr: RouteStat | null; // next-to-last working route
  commandsTX: number;
  commandsRX: number;
  commandsDroppedTX: number;
  commandsDroppedRX: number;
  timeoutResponse: number;
  lastSeen: number | null; // epoch ms
}

/** Firmware-update status for a node, from its `update.*` firmware entity/-ies. */
export interface FirmwareInfo {
  current: string | null; // installed_version
  latest: string | null; // latest_version
  updateAvailable: boolean; // any firmware target reports an update (state 'on')
  inProgress: boolean; // a firmware update is currently applying
  progressPct: number | null; // update_percentage while inProgress (0..100)
  targets: number; // number of firmware update entities on this node (≥1)
}

/** A single Z-Wave node as the TUI sees it (controller = node 1). */
export interface NodeSnapshot {
  nodeId: number;
  deviceId: string; // HA device_registry id
  name: string; // friendly name (name_by_user || name)
  area: string | null; // HA area id
  status: NodeStatus; // 0..4
  statusLabel: string; // NODE_STATUS_LABEL[status]
  ready: boolean;
  isRouting: boolean;
  isListening: boolean | null; // false = sleeping/FLiRS
  isLongRange: boolean; // nodeId >= 256 (LR)
  isController: boolean; // node 1
  isSecure: boolean | null;
  securityClass: string | null;
  manufacturer: string | null;
  model: string | null;
  battery: { level: number; isLow: boolean } | null; // null = mains-powered
  firmware: FirmwareInfo | null; // null = no firmware update entity / unknown
  stats: NodeStats;
  entities: NodeEntity[];
}

/** Controller / network-level snapshot (node 1). */
export interface ControllerSnapshot {
  homeId: number | null;
  nodeId: number; // own_node_id (1)
  sdkVersion: string | null;
  firmwareVersion: string | null;
  rfRegion: string | null;
  isPrimary: boolean;
  isSUC: boolean;
  isSISPresent: boolean;
  manufacturer: string | null;
  model: string | null;
  isRebuildingRoutes: boolean;
  rebuildStartedAt: number | null; // epoch ms the current rebuild-routes began (null = idle)
  firmwareUpdatesAvailable: number; // fleet count: nodes with a firmware update available
  backgroundRSSI: number[]; // per-channel noise floor (dBm), ch0..n
  statistics: {
    messagesTX: number;
    messagesRX: number;
    messagesDroppedTX: number;
    messagesDroppedRX: number;
    NAK: number;
    CAN: number;
    timeoutACK: number;
    timeoutResponse: number; // note: driver misspells the raw key 'timout_response'
    // Nullable: HA forwards `timeout_callback` (RESEARCH §1.5), but treating a
    // missing one as a malformed event would reject the WHOLE statistics
    // payload and freeze every counter on this screen.
    timeoutCallback: number | null;
  } | null;
}

/** Health scoring output for one node. */
export interface HealthResult {
  score: number; // 0..100
  grade: string; // A..F
  state: 'ok' | 'weak' | 'flaky' | 'asleep' | 'dead' | 'unknown';
  flags: string[]; // e.g. ['W','F'] — single-char flags rendered in the table
  /**
   * Percent of the score's WEIGHT credited from a neutral default rather than
   * a measurement (v0.61.0).
   *
   * Signal (25%) and Route (20%) both fall back to 0.7 when there is nothing to
   * measure, so up to 45% of a grade can be assumption — and the composite
   * discarded every lane contribution, so no screen could say so. A `B` built
   * half out of defaults and a `B` built out of measurements are different
   * claims about a device. Optional so a provider predating this still type-checks.
   */
  assumedPct?: number;
  /** WHICH lanes were assumed — a percentage with no names is not actionable. */
  assumedLanes?: string[];
}

/** The category of a log event — drives the glyph, colour, and detail pane. */
export type LogKind =
  | 'status' // node alive/dead/asleep/awake transition
  | 'route' // last-working-route (repeater chain) change
  | 'value' // a device entity's state changed (light on, sensor read, lock…)
  | 'notification' // a zwave_js_notification (entry control, keypad, tamper…)
  | 'action' // operator command outcome (ping/heal/rebuild/…)
  | 'symptom' // engine-detected mesh/node symptom (M3)
  | 'system'; // add-on/connection lifecycle

// Type-only import (no runtime cycle): the symptom engine's output shape, read
// by DataProvider.symptoms() and the REMEDY screen.
import type { IdentityChoice, IdentityDecision } from './zwave/homeTag';
import type { Symptom, SymptomKind } from './zwave/symptoms';
import type { AutoPingSnapshot } from './zwave/autoPing';
import type { TrialView } from './zwave/refreshTrial';
import type { SleeperWatch } from './zwave/missedReport';
import type { PauseState } from './zwave/autonomyPause';
import type { ActorArmView, LiveSpanView } from './zwave/outcomes';
import type { DriverWsState, S2LaneFault, DriverLogWatch } from './zwave/driverWsClient';
export type { DriverWsState } from './zwave/driverWsClient';
import type { CoarseBucket } from './zwave/evidenceStore';
export type { CoarseBucket } from './zwave/evidenceStore';
import type { OpenEpisodeSummary, UnshownSymptom } from './zwave/zwaveData';
export type { AutoPingSnapshot, AutoPingNodeState } from './zwave/autoPing';
export type { OpenEpisodeSummary } from './zwave/zwaveData';
export type { Symptom, SymptomKind, Severity } from './zwave/symptoms';

/**
 * What the engine has actually LEARNED, per series and per time-of-day band
 * (widened v0.43.1).
 *
 * The old shape was `{enabled, ready, total}`, and `ready` counted exactly one
 * thing: nodes whose TIMEOUT baseline has graduated IN THE BAND CONTAINING NOW.
 * REMEDY rendered that as "N nodes have a graduated baseline" and, at N ===
 * total, as "Every node has a graduated baseline" — a claim over all three
 * series and all six bands, from a measurement of one series in one band. A
 * node could read fully learned at 03:00 and unlearned at 15:00 with nothing
 * on screen having changed, and the RSSI series could be empty throughout.
 *
 * `ready` is retained as an alias of `timeoutReady` so no caller regresses.
 */
export interface EngineStatus {
  enabled: boolean;
  /**
   * Alias of `timeoutReady`, kept so the widening is not a breaking rename.
   *
   * No production code reads it — REMEDY uses the per-series fields — so it is
   * a compatibility shim for the shape, not for a caller.
   */
  ready: number;
  total: number;
  /** Nodes whose timeout baseline has graduated in `band`. */
  timeoutReady: number;
  /** Nodes no timeout detector could rate this tick: the 10-minute window
   *  held fewer than the minimum transmissions AND missed-replies gives no
   *  24 h verdict (too few sends or half-hours with a send, no half-hour that
   *  gave a verdict, sleeping, FLiRS or Dead, listening flag unknown, a clock
   *  stepped back, or `stale`; v0.82.0). They are NOT clear — they are
   *  unmeasured. `weak-signal` falls back to a recent failed delivery (v0.67.0,
   *  v0.69.0). */
  timeoutWindowBlind: number;
  /** Nodes whose RTT baseline has graduated in `band`. */
  rttReady: number;
  /** Of the rest, nodes rtt-degraded still judges against the fixed ceiling
   *  (v0.79.0): no graduated band, but a probe can reach them. The remainder,
   *  `total − rttReady − rttCeiling`, are not judged on RTT at all. */
  rttCeiling: number;
  /** Nodes whose RSSI baseline has graduated in `band`. */
  rssiReady: number;
  /** The time-of-day band these counts were measured in (0-indexed). */
  band: number;
  /** How many bands exist — every count above is scoped to 1 of these. */
  bands: number;
  /** The symptom engine has run since this add-on started (v0.79.3). Until it
   *  has, the symptom list is empty — a carried node-down is seeded only at
   *  the first tick — so Home Assistant is not sent the states yet. Absent
   *  reads as true. */
  ran?: boolean;
  /** No statistics, or no engine tick, for over 10 minutes (v0.82.0 review):
   *  a 24 h verdict reached before that rates no node now. */
  stale?: boolean;
}

/** M5 learned efficacy of an action against a symptom kind — read by the planner
 *  so a recommendation can say "beat self-healing N×" or "not distinguishable". */
export interface Efficacy {
  /** P(improved | action), but null until it beats the no-action arm with enough n. */
  expectedEfficacy: number | null;
  /** Decayed episode count backing the estimate. */
  n: number;
  /**
   * The Wilson 95% LOWER bound on the action's success rate (v0.43.1), or null
   * before the arm is ready.
   *
   * This number decides every efficacy claim the engine makes — `expectedEfficacy`
   * is withheld until `lowerBound >= baseRate + minEffect` — and it used to be
   * computed and discarded at the return statement. A screen could print
   * "helped 75%" with no way to say how pessimistic the evidence allows that to
   * be, and no way at all to explain why a good-LOOKING arm was still withheld.
   * Carrying it lets a screen say "even pessimistically, N%".
   */
  lowerBound: number | null;
  /**
   * The readiness threshold this arm's `n` must reach (v0.44.0).
   *
   * Carried on the VALUE, not read from a screen-side constant: the store can
   * be constructed with a non-default cfg, so a constant in a screen would
   * silently disagree with the ledger that produced the number beside it.
   */
  minN: number;
  /**
   * Decayed count of episodes this action left MEASURABLY WORSE (v0.44.0).
   *
   * `scoreRecovery` distinguishes `worse` from `no-change` at eight sites, and
   * the tally used to discard that: an action that harms 40% of the time and
   * one that is merely useless both rendered as "not distinguishable from
   * self-healing". Advisory-first only means something if the advice can say
   * "this made it worse", so this is the one number that can argue against an
   * action the planner is otherwise offering.
   */
  harmed: number;
  /**
   * Decayed count of NO-ACTION episodes of this kind that got worse on their
   * own (v0.44.0) — the control arm's regression rate, the only fair
   * comparison for `harmed`.
   *
   * Without it, "this action made it worse 21% of the time" is not a finding:
   * if the symptom self-worsens 35% of the time, an action that worsens 21% is
   * BETTER than doing nothing. Comparing `harmed/n` against `baseRate` (the
   * control's IMPROVEMENT rate) compares two different quantities and reads as
   * an indictment either way.
   */
  baseHarmed: number;
  /** Decayed episode weight behind `baseRate` (v0.44.0) — the control arm's own
   *  `n`. A self-heal rate from one episode is not a fact about the kind. */
  baseN: number;
  /** DISTINCT nodes behind `baseRate` (v0.44.0). `0` means UNKNOWN, never
   *  "zero nodes" — the same contract as `nodes`, rendered by the same helper. */
  baseNodes: number;
  /**
   * The success rate `lowerBound` had to CLEAR for the claim to be made
   * (v0.43.1): `baseRate + minEffect`, null when no base rate is measured.
   *
   * Reporting `lowerBound` against `baseRate` alone omits the effect-size
   * margin (0.05) that actually decided the gate, so any arm landing in
   * `[base, base + minEffect)` reads as a win under a verdict that withheld it
   * — "even pessimistically 63% vs 60% self-heal", not distinguishable. The
   * screen must be able to name the bar it fell short of.
   */
  bar: number | null;
  /** The kind's spontaneous-recovery base rate (control arm), for context. */
  baseRate: number | null;
  /**
   * How many DISTINCT nodes fed this action arm (v0.36.5); 0 when unknown
   * (a ledger file written before this was tracked).
   *
   * The arms are marginal by design, so one pathological device can saturate
   * one — observed live, a single flapping node taught the fleet-wide
   * (rtt-degraded, ping) arm six episodes on its own. `n=6` reads as six nodes
   * agreeing when it was one node repeating, and only this number tells them
   * apart.
   */
  nodes: number;
  // NOTE: there is deliberately no `beatsSelfHealing` flag (dropped v0.35). It
  // was `expectedEfficacy != null` by construction — two fields encoding one
  // fact, read by nothing but its own tests, and one refactor away from
  // disagreeing with each other about whether an action works.
  /** Enough episodes to have an opinion at all (n ≥ min). Distinguishes
   *  "still learning" from "learned: not distinguishable from self-healing". */
  ready: boolean;
}

/** An event/log line (driver event or operator command outcome). */
export interface LogEvent {
  seq: number; // monotonic id (newest = highest) — a STABLE selection anchor as the ring grows
  ts: number; // epoch ms
  /** Who caused this event: a driver/network event, an action YOU ran, or a
   *  write the ENGINE made on its own (v0.41). Auto-ping's probes and give-up
   *  notices were logged as `you` — the Log screen rendered every autonomous
   *  write as "operator", telling you that you had pinged a node the engine
   *  pinged. Provenance is the one thing an activity log must not fabricate. */
  source: 'net' | 'you' | 'engine';
  severity: 'info' | 'warn' | 'error';
  kind: LogKind;
  nodeId: number | null;
  text: string;
  acked?: boolean; // RED latch: an error stays until acknowledged
  // ── optional enrichment (the detail pane + device association read these) ──
  entityId?: string; // the HA entity that changed (value events)
  entityName?: string; // its friendly name
  domain?: string; // light | switch | sensor | binary_sensor | lock | climate…
  oldState?: string; // previous entity state (value events)
  newState?: string; // new entity state (value events)
}

/**
 * The read surface the render loop consumes each frame. Implemented by
 * telnet/dataProvider. Accessors return the last CACHED values — never
 * recompute inside draw().
 */
export interface DataProvider {
  nodes(): NodeSnapshot[];
  nodeById(nodeId: number): NodeSnapshot | undefined;
  controller(): ControllerSnapshot | null;
  events(): LogEvent[];
  /**
   * Acknowledge an error event by its `seq` — release its RED latch (v0.33).
   * Returns true only when the event exists, is an error, and was not already
   * acked. The ring is ONE shared control-room log, so an ack clears the latch
   * for every session — acknowledged means a human has seen it, not this
   * terminal has. Optional so read-only harnesses/mocks need not provide it;
   * the Log screen no-ops when it is absent.
   */
  ackEvent?(seq: number): boolean;
  scoreFor(nodeId: number): HealthResult;
  noiseFloor(): number; // representative background RSSI (dBm) for SNR-margin math
  hasRealNoise(): boolean; // true when noiseFloor() is a real reading, not the fallback
  history(nodeId: number): { rssi: readonly number[]; rtt: readonly number[] }; // rolling fine trend (READONLY view — do not mutate)
  historyLong(nodeId: number): { rssi: readonly number[]; rtt: readonly number[] }; // coarse long-horizon (~2h) trend
  /**
   * Measured route stability for a node, from the persisted coarse tier (v0.34).
   *
   * `route-churn` has had a detector and a planner card since v0.30 and has
   * never fired on the reference mesh — and until now there was no way to tell
   * whether that meant "the mesh is stable" or "the detector cannot see". This
   * exposes the SAME `dRouteChanges` accumulator the detector sums, over the
   * multi-day coarse window, so the absence is a measurement rather than an
   * assumption.
   *
   * `null` when no evidence store is configured. `hours: 0` means the store is
   * present but has no coarse history for this node yet — which must render as
   * "no history", never as "0 changes".
   */
  routeStability?(nodeId: number): { changes: number; hours: number } | null;
  /**
   * Persisted route-failure events for a node (v0.35): each carries the PAIR
   * the transmission died between, which is the one thing a topology screen
   * most wants and never had — "the route failed" is a symptom, "it failed
   * between n3 and n7" names the suspect link. Recorded since v0.13 and read
   * by nothing until now.
   */
  routeFailures?(nodeId: number): { t: number; between: [number, number] }[];
  /**
   * What the engine can actually SEE for this node (v0.35).
   *
   * The evidence store has tracked cumulative sample counts and feed liveness
   * per node since M2 and no screen has read them back. That matters more than
   * it sounds: "no evidence for n27" from a node whose status/stats feeds are
   * DOWN is a monitoring hole, and rendering it the same as genuine node
   * silence is how a blind spot passes for a clean bill of health.
   *
   * `firstSeenAt`/`samples`/`freshSamples` are cumulative since roster
   * registration and survive both ring eviction and restarts.
   */
  evidenceCoverage?(nodeId: number): {
    firstSeenAt: number;
    samples: number;
    freshSamples: number;
    statusFeedLive: boolean;
    statsFeedLive: boolean;
    /** Liveness-sweep outcomes (v0.37): every listening node asked the same
     *  question on the same cadence, which is what makes the rate a fact about
     *  the node rather than about how talkative it is. */
    probesAsked: number;
    probesAnswered: number;
    /** Of those, how many the node had already answered for itself by
     *  communicating since the previous sweep. */
    probesSelfProven: number;
    /** The other three arms of the same four-way sweep judgment (v0.49.0).
     *  They separate "never speaks except to answer us" from "genuinely
     *  silent" — opposite readings of the same answered/asked ratio. */
    probesEchoOnly: number;
    probesAttribUnknown: number;
    probesUnheard: number;
    /** Of the sweep probes, those sent as a routed read and answered (v0.71.0):
     *  "answered" there means reached by ANY route, where a NoOp answers only
     *  on a stored one. Optional so a provider predating them still type-checks. */
    probesReadAsked?: number;
    probesReadAnswered?: number;
    /** Sweep routed reads that failed over from a stored route (v0.71.0). */
    probeReroutes?: number;
    /** Store-level: when single-lane probe counting began (v0.63.1), or
     *  null/absent on a store predating the stamp. Optional so a provider that
     *  predates it still type-checks; absent means the caveat stays. */
    laneEpoch?: number | null;
    /** Store-level: when a probe that knocked its node Dead stopped counting as
     *  answered (v0.64.4), or null/absent on a store predating the stamp.
     *  Absent means the revival-credit caveat stays. */
    creditEpoch?: number | null;
  } | null;
  /** Persisted long-horizon buckets for a node (v0.35) — the tier that outlives
   *  the fine ring, so the dossier can state the window behind its numbers. */
  /** Long-horizon buckets for a node. Declared as the REAL CoarseBucket
   *  (v0.43.0): the old inline shape named a `samples` field the runtime
   *  object does not have — its count is `n` — so the compiler asserted a
   *  member that would have read `undefined`, and the whole RF content of the
   *  persisted multi-day tier (per-bucket rssi min/mean/max, rtt, timeouts,
   *  drops, flaps, S2 resyncs, worst negotiated rate) was unreachable BY
   *  CONTRACT from any screen. */
  evidenceCoarse?(nodeId: number): CoarseBucket[];
  lastUpdated(): number | null; // epoch ms of the last successful roster refresh
  ready(): boolean; // has the first roster load completed?
  lastError(): string | null;
  /** Engine-detected symptoms (M3), ranked; empty when the engine is off or
   *  nothing is wrong. Read by the REMEDY screen. */
  symptoms(): Symptom[];
  /** Engine state: enabled + graduated-baseline count, for the REMEDY empty
   *  state to tell "off" from "learning" from "all healthy". */
  engineStatus(): EngineStatus;
  /** The mesh-identity decision awaiting an operator answer, or null (v0.64.0). */
  pendingIdentity(): IdentityDecision | null;
  /** Every actor's arm for a kind (v0.72.0). */
  actorArms(kind: SymptomKind): ActorArmView[];
  /** The pooled, all-origin arm (v0.72.0) — what v0.71.0 and earlier learned. */
  pooledArm(kind: SymptomKind, action: ActionKind): { n: number; lastAt: number | null; nodes: number; legacyN: number; legacyNodes: number } | null;
  /** How long closed episodes of a kind were live (v0.72.0). */
  liveSpan(kind: SymptomKind): LiveSpanView | null;
  /** Route-kind episodes opened ≤15 min after this actor's action (v0.72.0). */
  routeSymptomsAfter(action: ActionKind, origin: 'you' | 'engine'): number;
  /** The owner's pause on every autonomous write, or null when running (v0.72.0). */
  autonomyPause(): PauseState | null;
  /** Every sleeping node's missed-report watch status (v0.73.0). */
  sleeperWatches(): SleeperWatch[];
  /** Pause from the TUI. Idempotent; sends nothing. */
  pauseAutonomy(by: 'tui'): PauseState;
  /** Lift the TUI pause; says whether Home Assistant's toggle still holds one. */
  resumeAutonomy(): { resumed: boolean; stillPausedBy: 'ha' | null };
  /** True once a pause has outlived PAUSE_ESCALATE_MS (v0.72.0). */
  autonomyPauseOverdue(now: number): boolean;
  /** Answer it: `keep` re-adopts the old learning, `fresh` archives it. */
  resolveIdentityDecision(choice: IdentityChoice): boolean;
  /** M5 learned efficacy of an action against a symptom kind, or null when the
   *  outcome ledger is off / has no estimate yet. Read by the REMEDY screen so
   *  the planner's candidates can carry an evidence-backed efficacy note. */
  efficacyFor(kind: SymptomKind, action: ActionKind): Efficacy | null;
  /**
   * How many episodes of this symptom kind the outcome ledger closed as
   * `refused-misdiagnosis` (v0.35) — the engine's own tally of when this
   * detector cried wolf.
   *
   * Recorded since M5 and read by nothing, which is a strange gap for an
   * ADVISORY engine: the one number that says "be sceptical of this card" was
   * the one the card would not show you.
   */
  falsePositives?(kind: SymptomKind): number;
  /**
   * How many episodes of this kind the ledger closed `unverifiable` (v0.36).
   *
   * The counter that makes a structurally-inert learning loop legible. An
   * empty efficacy table reads identically whether the ledger is patiently
   * gathering data or has been discarding every episode it ever closed; this
   * is the number that tells those two apart, and on the live mesh it was 16
   * out of 16 before anything surfaced it.
   */
  unverifiableCount?(kind: SymptomKind): number;
  /** Of those, episodes on a node that cannot be probed at all (v0.38) — a
   *  sleeping battery/FLiRS device, whose windows can never be filled. A
   *  different fact from thin evidence, and previously indistinguishable. */
  unverifiableUnprobeableCount?(kind: SymptomKind): number;
  /** Can the liveness sweep probe this node at all (v0.47.0)? */
  probeable?(nodeId: number): boolean;
  /** Verification probes still owed for THIS node (v0.47.0). */
  verifyOwedFor?(nodeId: number): number;
  /** Whether those probes are held, not sent: the last drain found the node
   *  one auto-ping does not probe at all (v0.82.0 review). */
  verifyHeld?(nodeId: number): boolean;
  /** Verification probes owed across the fleet (v0.47.0). */
  verifyOwedCount?(): number;
  /** Why the driver link is degraded, when the cause is ours to name (v0.47.0). */
  driverLinkFault?(): string | null;
  /** Of the unverifiable, transient blinks — the degraded state ended before
   *  its evidence floor could fill (v0.39). Unscoreable by construction. */
  unverifiableTransientCount?(kind: SymptomKind): number;
  /** Of those, episodes the node reports too rarely to ever score (v0.41.2). */
  unverifiableUndersampledCount?(kind: SymptomKind): number;
  /** Scoreable no-action closures whose node died or was remediated
   *  mid-episode (v0.40) — credited to neither arm. */
  confoundedCount?(kind: SymptomKind): number;
  /** The ledger's LIVE workload — open episodes and whether each is in its
   *  confirmation window (v0.41). Absent ⇒ no ledger. */
  openEpisodes(): OpenEpisodeSummary[] | null;
  /** The control arm with its provenance (v0.41) — the n and node count behind
   *  `baseRate`, without which an efficacy claim has no context. */
  controlArm(kind: SymptomKind): { n: number; ok: number; bad: number; nodes: number; minN: number } | null;
  /** Auto-ping's live runtime state (v0.41), or null when the feature is off. */
  autoPingState(): AutoPingSnapshot | null;
  /** The node ids whose node-down the degraded alarm holds while auto-ping's
   *  first revive attempt is pending (v0.80.1), judged on the engine tick that
   *  produced symptoms(). Optional so the screen fixtures need not grow it;
   *  absent, nothing is held. */
  nodeDownHeld?(): number[];
  /** When the problem behind a node's raised node-down began, from the dwell
   *  the engine keeps off the roster too (v0.82.0 review), or null. Optional
   *  so the screen fixtures need not grow it; absent, none is known. */
  nodeDownSince?(nodeId: number): number | null;
  /** The symptoms the Log holds open that the last engine tick did not show
   *  (v0.82.0 review). Optional, as nodeDownSince. */
  unshownSymptoms?(): UnshownSymptom[];
  /** A node's name, off the roster too while the data layer still holds the
   *  node (v0.82.0 review), or null. Optional, as nodeDownSince. */
  nodeName?(nodeId: number): string | null;
  /** The refresh trial's state (v0.75.0), null when none is attached.
   *  Optional so the screen fixtures need not grow it. */
  refreshTrial?(now?: number): TrialView | null;
  /** Driver-WS lifecycle, one line (v0.43.0). The accessor existed since the
   *  client shipped and NOTHING read it, so a dormant, wedged or
   *  schema-mismatched driver socket — the source of bgRSSI, S2 resync
   *  detection and real lastSeen — was invisible on every surface. */
  driverWsStatus?(): string;
  /** The same link as a STATE (v0.43.0) — classify on this, never on the prose. */
  driverWsState?(): DriverWsState;
  /** WHY the S2 log lane is dark, or null when live/pending (v0.62.0). */
  s2LaneFault?(): S2LaneFault | null;
  /** When a storm pause of the S2 lane ends (v0.76.0), or null. */
  s2LaneResumeAt?(): number | null;
  /** The driver log lane at a glance (v0.76.1), or null without a driver client. */
  driverLogWatch?(): DriverLogWatch | null;
  /**
   * The engine's LEARNED RSSI normal for a node (v0.35): median, MAD-derived
   * scale, whether it has graduated, and the days behind it.
   *
   * BAND-DEPENDENT: the store keeps a separate normal per 4-hour time-of-day
   * band, and this answers for the band containing NOW — the same call at 3am
   * and 3pm legitimately returns different yardsticks. Any rendering must say
   * so, or the baseline reads as contradicting itself across the day.
   *
   * This is the yardstick every per-node signal verdict is measured against.
   * It was computed and persisted since M3 and readable from nothing, which
   * made "n27's signal is below its own normal" an unfalsifiable claim on
   * screen — the operator could see the verdict but never the baseline.
   */
  rssiNormal?(nodeId: number): { median: number; scale: number; ready: boolean; days: number } | null;
  /** The learned RTT yardstick for this node's CURRENT time-of-day band
   *  (v0.48.0). Same band caveat as `rssiNormal`: the store keeps a separate
   *  normal per 4-hour band, so the same call at 03:00 and 15:00 legitimately
   *  differs — any rendering must say which band it is quoting. */
  rttNormal?(nodeId: number): { median: number; scale: number; ready: boolean; days: number } | null;
  /** The line rtt-degraded judges the node against right now (v0.79.0):
   *  the learned one, that line capped at the fixed ceiling, or the ceiling
   *  alone where the current time-of-day band has not graduated. Null = not
   *  judged at all. */
  rttYardstick?(nodeId: number): { line: number; basis: 'learned' | 'capped' | 'ceiling' } | null;
  /** The learned reply-timeout yardstick for this node's current band
   *  (v0.48.0). Same band caveat as `rssiNormal`. */
  timeoutNormal?(nodeId: number): { rate: number; trials: number; ready: boolean; days: number } | null;
  /** Whether baseline learning is PAUSED for this node, and why (v0.48.0) —
   *  as of the last engine tick, not as of now. */
  baselineHold?(nodeId: number): 'symptomatic' | 'held' | 'arming' | 'rtt-over-line' | null;
  /** Transmissions since the driver restarted, while that restart still holds
   *  this node's RTT out of the baseline (v0.77.1); else null. */
  rttSeedHold?(nodeId: number): number | null;
  /** Epoch ms of the last node-or-controller STATISTICS event (v0.48.0). */
  lastStatsUpdated?(): number | null;
  /** M6 interference view (cached) — the noise floor, its trend, controller
   *  serial-link health, the diurnal timeout-rate heatmap, and the current
   *  correlated-degradation state. Read by the INTERFERENCE screen. */
  interference(): InterferenceView;
  /** v0.22: a node's entities joined with their CURRENT live state (light on/off,
   *  sensor readings, dimmer level …). Read by the DETAIL screen. Empty when the
   *  node has no entities or states haven't loaded yet. */
  entityStates(nodeId: number): EntityLiveState[];
  /** v0.22: the node's Z-Wave configuration parameters (lazy per-node fetch;
   *  status reflects idle/loading/ready/error/unsupported). Read by DETAIL. */
  configParams(nodeId: number): ConfigParamsResult;
  /** v0.22: idempotently trigger the (async) config-parameter fetch for a node —
   *  the DETAIL screen calls this when a node is shown; the result surfaces via
   *  configParams() on a later frame. No-op if already loading/loaded. */
  requestConfigParams(nodeId: number): void;
}

/** M6 interference-watch view — a pre-computed summary the INTERFERENCE screen
 *  renders purely (aggregating the coarse buckets per frame would be too heavy). */
export interface InterferenceView {
  /** Background 900 MHz noise floor (dBm) — the driver-WS measurement. */
  noise: {
    channels: (number | null)[]; // per-channel ch0..3 current
    floor: number | null; // representative floor (null when no real reading)
    real: boolean; // true = a live driver-WS reading, false = fallback/absent
    trend: number[]; // recent representative-floor samples (~40-min fine ring, for a sparkline)
    /** Long-horizon (multi-day) floor: one point per 30-min coarse bucket, oldest
     *  first — the persisted tier, so the trend survives restarts and spans days. */
    trendCoarse: number[];
    /**
     * The NOISIEST single sample inside each 30-minute bucket (v0.49.0),
     * index-aligned with `trendCoarse`.
     *
     * A five-minute interference burst diluted across 30 minutes of quiet
     * vanishes from the mean — and the burst is the event worth seeing. Where
     * a bucket has no recorded max, this carries that bucket's MEAN rather
     * than 0: a 0 dBm entry would paint the top of a -110..-80 scale as a
     * permanent alarm.
     */
    trendCoarseMax: number[];
    /** Per-bucket QUIETEST floor (v0.62.0) — a rising floor here is a
     *  persistent background change, not a burst. */
    trendCoarseMin: number[];
    /** Days of coarse noise-floor history behind `trendCoarse` (honest "n days" label). */
    trendCoarseDays: number;
    band: 'clean' | 'elevated' | 'noisy' | 'unknown';
  };
  /** Controller serial-link health (host↔stick), as per-hour event rates. */
  serial: {
    nakPerH: number | null;
    canPerH: number | null;
    tmoAckPerH: number | null;
    tmoRespPerH: number | null;
    band: 'healthy' | 'strained' | 'unknown';
    spanH: number; // hours of controller-sample history backing the rates
  };
  /** Diurnal (hour-of-day) mesh-wide RAW timeout rate — never baseline-relative;
   *  a persistently hot hour reveals recurring interference the bands absorbed. */
  diurnal: { hour: number; rate: number | null; tx: number }[]; // length 24
  /** Days of coarse history backing the heatmap (for an honest "n days" label). */
  coverageDays: number;
  /** Current correlated-degradation state. When a mesh event is active the
   *  `narrative` carries the DETECTOR's own coherent "degraded X of Y active"
   *  ratio. `degradedNodes` is a plain count of distinct nodes carrying ANY
   *  per-node symptom (controller-degraded and edge-cluster excluded) — read
   *  by the inactive narrative, and from v0.35 also rendered during an ACTIVE
   *  event as the mesh-wide symptom count. It is NOT the event's reach: nodes
   *  with unrelated faults are in it, which is why the screen labels it
   *  "across ALL detectors" rather than as scope. */
  correlated: {
    active: boolean;
    /** A shown mesh-interference HELD under controller-degraded (v0.82.0
     *  review): live and not emitted, so `active` is false; `narrative` says
     *  so. Absent reads as false. */
    held?: boolean;
    degradedNodes: number;
    narrative: string;
  };
}

/** Which screen is active. Overview is home; the rest are overlays. */
export type ScreenView =
  | 'overview'
  | 'detail'
  | 'controller'
  | 'topology'
  | 'heatmap'
  | 'log'
  | 'remedy'
  | 'interference'
  | 'engine';

export const SCREENS: ScreenView[] = [
  'overview',
  'detail',
  'controller',
  'topology',
  'heatmap',
  'log',
  'remedy',
  'interference',
  'engine',
];

/** Log-screen date window. `all` = the whole in-memory ring. */
export type LogRange = 'all' | 'hour' | '24h' | 'today' | 'yesterday' | '7d';

/** Human labels for the log date ranges (header chip + tests). */
export const LOG_RANGE_LABEL: Record<LogRange, string> = {
  all: 'all time',
  hour: 'last hour',
  '24h': 'last 24h',
  today: 'today',
  yesterday: 'yesterday',
  '7d': 'last 7 days',
};

/** Order the `d` key cycles the log date ranges. */
export const LOG_RANGE_ORDER: LogRange[] = ['all', 'hour', '24h', 'today', 'yesterday', '7d'];

/** Per-session view state passed to screen renderers. */
export interface ViewState {
  screen: ScreenView;
  cols: number;
  rows: number;
  selected: number; // index into the sorted node list
  scroll: number;
  filter: string; // substring filter on the overview
  sortKey: 'health' | 'id' | 'name' | 'rssi' | 'seen' | 'symptom';
  signalDisplay: 'margin' | 'dbm';
  errorsOnly: boolean; // log screen
  // ── Detail screen: dossier scroll offset (v0.22) ──
  detailScroll: number; // index of the first visible dossier row (renderer clamps + writes back)
  remedyCursor: number; // selected symptom card on REMEDY — this is the ACTION TARGET there
  /**
   * Identity of the symptom under the Remedy cursor, so a re-sort between
   * frames cannot slide the cursor onto a different node. A bare index aims
   * `p` — which runs with no CONFIRM box — at whatever now occupies that slot.
   * Null = follow the top card. (Same discipline as `logAnchorSeq`.)
   */
  remedyAnchorId: string | null;
  topologyScroll: number; // index of the first visible route-tree row (renderer clamps + writes back)
  // ── Log screen navigation (independent of the node cursor) ──
  logCursor: number; // DERIVED index into the FILTERED event list (0 = newest)
  logScroll: number; // index of the first visible event row (sticky window)
  logRange: LogRange; // active date-window filter
  /** The `seq` of the highlighted event — the STABLE selection anchor, re-derived
   *  into logCursor each frame so new events prepending don't drift the cursor.
   *  `null` = follow the newest (cursor pinned to the top). */
  logAnchorSeq: number | null;
}

/** Transport-agnostic input event (telnet & xterm feed the same shapes). */
export type InputEvent =
  | { type: 'char'; ch: string }
  | { type: 'arrow'; dir: 'up' | 'down' | 'left' | 'right' }
  | { type: 'enter' }
  | { type: 'tab' }
  | { type: 'escape' }
  | { type: 'ctrlc' };

/** Outcome of a remediation action. */
export interface ActionResult {
  ok: boolean;
  message: string;
  /** Home Assistant stopped answering before the driver did (v0.72.0): the
   *  action may still be running, and its result is not known. Never learned. */
  unknown?: boolean;
}

/** The kinds of mutating action the TUI can request. The first seven are
 *  mesh-maintenance verbs (M5 remediation ledger tracks these); the last two are
 *  v0.23 operator device-control ops (NOT remediation — never fed to the ledger). */
export type ActionKind =
  | 'ping'
  | 'refreshValues'
  | 'reInterview'
  | 'healNode'
  | 'rebuildAll'
  | 'stopRebuild'
  | 'removeFailed'
  | 'controlEntity'
  | 'setConfigParam'
  | 'routedRead';

/** A device-control verb (v0.23). Domain→service mapping lives in
 *  `zwave/entityControl.ts`; this union is the vocabulary. */
export type EntityVerb = 'on' | 'off' | 'toggle' | 'lock' | 'unlock' | 'open' | 'close';

/**
 * Mutating-action surface (v0.3). Implemented by the data layer, passed to the
 * session ONLY when `write_actions_enabled`. Every method logs its outcome into
 * the event ring so the Log screen closes the loop. Node-scoped actions take a
 * node id; network-wide ones take none.
 */
export interface ActionRunner {
  /** Master gate — false = read-only, the session must not offer actions. */
  readonly enabled: boolean;
  /** `origin` marks WHO asked (v0.41.0): the dead-remediation ladder calls this
   *  autonomously, and its lines must not be logged as the operator's. */
  ping(nodeId: number, origin?: 'you' | 'engine'): Promise<ActionResult>;
  /**
   * The same NoOp ping, but NEVER attributed to the outcome ledger (v0.38.1) —
   * since v0.71.0 the measurement lanes' FALLBACK frame, for a node with no
   * switch/light value to read, or for 30 min after its read could not be sent
   * (see `routedRead`'s 'probe' purpose).
   *
   * The audit finding this exists for: all three auto-ping lanes shared the
   * learning `ping`, so every liveness sweep and every verification burst
   * stamped `ping` as the remediation action on any open episode — the
   * measurement instrument WAS the recorded treatment. Since v0.36 guarantees
   * every listening-node episode receives open-burst probes while its symptom
   * is live, not one scoreable "(no action)" closure exists in the entire
   * retained log: the control arm was structurally starved and
   * `expectedEfficacy` could never be computed. Measurement probes use this;
   * only a ping fired AS a remediation (the dead-node ladder, or an operator
   * keypress) uses the learning verb.
   */
  probe(nodeId: number): Promise<ActionResult>;
  /**
   * One ROUTED READ (v0.70.0): `zwave_js.refresh_value` on the node's own
   * switch/light value — a single Get, read-only, sent with the driver's
   * default routing where a ping may use only the stored routes. Engine-only and
   * never learned. The result proves only that the request was queued (HA
   * returns before the Get is sent); the answer is judged from lastSeen.
   *
   * `purpose` (v0.71.0) changes only the log line: 'probe' is the liveness
   * sweep's and the verification bursts' use — "probe node N (routed read)" —
   * and 'revive' (the default) the dead ladder's follow-up.
   */
  routedRead(nodeId: number, purpose?: 'revive' | 'probe'): Promise<ActionResult>;
  /** `origin` on every learned verb (v0.72.0): the ledger keeps an arm per
   *  actor, and a verb with no origin could only ever be booked to the operator. */
  /** `trial` (v0.75.0): the refresh trial's narrowed handle — see refreshTrial.ts. */
  refreshValues(nodeId: number, origin?: 'you' | 'engine' | 'trial'): Promise<ActionResult>;
  reInterview(nodeId: number, origin?: 'you' | 'engine'): Promise<ActionResult>;
  healNode(nodeId: number, origin?: 'you' | 'engine'): Promise<ActionResult>;
  rebuildAll(origin?: 'you' | 'engine'): Promise<ActionResult>;
  stopRebuild(origin?: 'you' | 'engine'): Promise<ActionResult>;
  removeFailed(nodeId: number, origin?: 'you' | 'engine'): Promise<ActionResult>;
  /** A single-device route rebuild or removal the runner is waiting on
   *  (v0.72.0), or null. Auto-ping stands down for it — a probe sent while the
   *  driver deletes and reassigns a node's routes measures the rebuild. */
  operatorActionInFlight(): { kind: 'healNode' | 'removeFailed'; nodeId: number; since: number } | null;
  /** v0.23: actuate a device entity (on/off/toggle/lock/unlock/open/close) via
   *  call_service. `nodeId` is for logging/attribution only; the entity's domain
   *  (from `entityId`) selects the service. */
  controlEntity(nodeId: number, entityId: string, verb: EntityVerb): Promise<ActionResult>;
  /** v0.23: write a Z-Wave configuration parameter (zwave_js/set_config_parameter). */
  setConfigParam(nodeId: number, param: ConfigParam, value: number): Promise<ActionResult>;
}

/** Context handed to each screen renderer. */
export interface ScreenCtx {
  view: ViewState;
  data: DataProvider;
  /** sorted+filtered node list the overview/selection operate on */
  visibleNodes: NodeSnapshot[];
  /** true while the `/` filter-capture mode is active (shows the live prompt) */
  filtering?: boolean;
  /** true when mutating actions (ping/heal/…) are available (write_actions on) */
  actionsEnabled?: boolean;
}
