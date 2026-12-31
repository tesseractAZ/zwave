/**
 * The Z-Wave data layer.
 *
 * Turns Home Assistant's `zwave_js/*` WebSocket surface into the cheap, cached
 * `NodeSnapshot[]` / `ControllerSnapshot` the render loop reads every frame
 * (the `createTuiDataProvider` pattern from ecoflow-panel).
 *
 * Startup sequence:
 *   1. Resolve the config-entry id. If none was supplied (option/env empty),
 *      auto-discover it via `config_entries/get` filtered to `domain==='zwave_js'`
 *      — survives a re-add of the integration.
 *   2. Join the device + entity registries ONCE. Z-Wave JS device identifiers
 *      look like `['zwave_js','<home_id>-<node_id>', ...]`, so the node id is
 *      `Number(identifier.split('-')[1])`; the controller is node 1
 *      (`is_controller_node` / `via_device_id === null`). This gives us the
 *      node_id ↔ device_id ↔ entities map that `network_status` (which only
 *      knows numeric node ids) can't provide.
 *   3. Poll `zwave_js/network_status {entry_id}` every `refreshMs` — the cheapest
 *      complete mesh snapshot (full roster with the 0..4 status enum,
 *      is_routing, is_secure, ready, security class, is_rebuilding_routes). Join
 *      each node against the registry maps → `NodeSnapshot`. Build one
 *      `ControllerSnapshot` from `controller` + the controller device.
 *
 * Live statistics are wired: `subscribeStatistics()` subscribes
 * `zwave_js/subscribe_controller_statistics`, `zwave_js/subscribe_node_statistics`
 * and the activity events, so `NodeSnapshot.stats` and the controller's
 * `statistics` / `backgroundRSSI` carry real readings.
 *
 * ANTI-FOOTGUN: `zwave_js/network_status` takes `entry_id`, NOT `config_entry_id`
 * (the latter rejects with `invalid_format`).
 */

import { uptime as osUptime } from 'node:os';
import type { IdentityChoice, IdentityDecision } from './homeTag';
import type { HaWsClient, HaSubscription } from '../ha/haWsClient';
import { subsumptionLabel, firstSentence } from '../telnet/ledgerText';
import {
  NodeStatus,
  NODE_STATUS_LABEL,
  type NodeSnapshot,
  type NodeStats,
  type NodeEntity,
  type FirmwareInfo,
  type ControllerSnapshot,
  type RouteStat,
  type LogEvent,
  type LogKind,
  type ActionKind,
  type InterferenceView,
  type EntityLiveState,
  type ConfigParam,
  type ConfigParamsResult,
  EngineStatus,
} from '../types';
import { createHistoryStore, type HistoryStore, type HistoryMap } from './historyStore';
import {
  createEvidenceStore,
  type EvidenceStore,
  type EvidenceSample,
  COARSE_BUCKET_MS,
  type CoarseBucket,
  type RouteFailureEvent,
  type NodeCoverage,
  isRouteChange,
  type ProbeClassLite,
  type ProbeFrameLite,
  type RttSeed,
} from './evidenceStore';
import { ControllerStatusLog, type CtrlLine } from './controllerStatus';
import { createDriverWsClient, type DriverWsClient, type BgRssiChannels, type DriverLogWatch } from './driverWsClient';
import { createBaselineStore, bandOf, N_BANDS, RTT_MAD_FLOOR, type BaselineStore } from './baselines';
import { refusalScope } from './planner';
import { noteDrop, burstsOf, type Burst } from './repeatedFrames';
import { sleeperWatch, latchWatch, type Declared, type SleeperWatch, type WatchLatch } from './missedReport';
import { detectSymptoms, forgetNode, symptomaticNodes, armingKeys, armingNodes, heldOnlyNodes, heldSymptoms, nodeDownCarry, seedNodeDown, sharedFaultCarry, seedSharedFaults, type DriverStart, windowTimeoutRate, rttFoldResidue, rttYardstick, type RttYardstick, WINDOW_MS as SYMPTOM_WINDOW_MS, DWELL_MS as SYMPTOM_DWELL_MS, WEAK_EVENT_LOOKBACK_MS, CHRONIC_DAYS_MS, type Symptom, type SymptomKind, type SymptomState, type Severity } from './symptoms';
import { createOutcomeStore, windowMetrics, degradedSpan, confirmBurstDue, planEpisodeLifecycle, metricOf, type OutcomeStore, type Efficacy, rttSeedBefore } from './outcomes';
import { isPingCandidate, ANSWER_GRACE_MS, ROSTER_DEPART_MS, type AutoPingSnapshot } from './autoPing';
import { createNodeDownHold } from './nodeDownHold';
import type { ActionRefusal, ActionOrigin, ActionEffect } from './zwaveActions';
import type { DriverWsState, LogGap, S2LaneFault } from './driverWsClient';
import { KILLED_AFTER_MS, type OpenEpisodeView, type ActorArmView, type LiveSpanView } from './outcomes';
import { createAutonomyPause, PAUSE_ENTITY, type AutonomyPause, type PauseState } from './autonomyPause';
import { refreshDiffers, type RefreshTrial, type TrialCandidate, type TrialView } from './refreshTrial';
import type { LogSink } from '../logger';

/** An open episode plus the confirmation-window flag only this layer knows. */
export interface OpenEpisodeSummary extends OpenEpisodeView {
  /** The symptom has gone absent and the ledger is waiting out CONFIRM_MS
   *  before scoring it — the node is recovering, not currently degraded. */
  confirming: boolean;
  /** Set while the episode is open only because nothing judges its symptom
   *  (v0.82.0 review): why, as of now. */
  unjudged?: Unjudged;
}
/** Why the last engine tick did not judge a symptom's node, as of now: it is
 *  off the roster, or a roster poll missed it and the interview of the device
 *  now on the id is not finished, or it is but the registry load that shows a
 *  swap has yet to run, or none of these any more: the next tick reads it. */
export type Unjudged = 'off-roster' | 'interview' | 'registry' | 'back';

/** A symptom the Log holds open that the last engine tick did not show, and
 *  why: its node, or the detector held it at that tick (v0.82.0 review). */
export interface UnshownSymptom { nodeId: number | null; kind: SymptomKind; why: Unjudged | 'held' }
import { computeInterference } from './interference';

/**
 * Rolling per-node RSSI/RTT sample-ring depth. Shared by the live ring in
 * `onNodeStats` AND the persistence store's `maxSamples`, so the on-disk cap
 * and the in-memory cap can never drift apart.
 */
const HIST_MAX = 60;

/**
 * Activity-log ring depth (in-memory, session-scoped — not persisted). Larger
 * than the v0.2 value so the date filter has real material to work with; 2000
 * events at ~120 B each is ~240 KB, trivial. Oldest fall off the tail.
 */
const LOG_MAX = 2000;

/** Min gap between logged updates of the SAME numeric `sensor` entity (ms). */
const VALUE_SENSOR_MIN_GAP_MS = 10_000;

/** True when a state string is a finite number (telemetry vs a discrete label). */
export function isFiniteNumeric(s: string): boolean {
  if (s === '') return false;
  const n = Number(s);
  return Number.isFinite(n);
}

/** One entry of the entity index: which node an entity belongs to + its label. */
export interface EntityIndexEntry {
  nodeId: number;
  name: string;
  domain: string;
}

/** The value-log payload a state_changed event maps to (null = skip). */
export interface ValueEventPayload {
  nodeId: number;
  text: string;
  entityId: string;
  entityName: string;
  domain: string;
  oldState?: string;
  newState: string;
}

/**
 * Pure mapping: an HA `state_changed` event → a value-log payload, or `null` to
 * skip it. Skips: unknown/untracked entities, entity removals (new_state null),
 * no-op transitions (old===new), and rapid numeric-`sensor` telemetry (throttled
 * to `minGapMs` per entity — discrete events are NEVER throttled). Mutates
 * `lastValueAt` only when it accepts a throttled numeric update. Exported so the
 * mapping + throttle are unit-tested without standing up the whole data layer.
 */
export function mapStateChanged(
  ev: unknown,
  entityIndex: Map<string, EntityIndexEntry>,
  now: number,
  lastValueAt: Map<string, number>,
  minGapMs: number = VALUE_SENSOR_MIN_GAP_MS,
): ValueEventPayload | null {
  const data = (ev as { data?: { entity_id?: string; old_state?: { state?: string } | null; new_state?: { state?: string } | null } } | null)?.data;
  const eid = data?.entity_id;
  if (!eid) return null;
  const idx = entityIndex.get(eid);
  if (!idx) return null; // not a tracked device entity of this mesh
  const oldS = data.old_state?.state ?? undefined;
  const newS = data.new_state?.state ?? undefined;
  if (newS == null) return null; // entity removed — not activity
  if (oldS === newS) return null; // attribute-only change, no state transition
  if (idx.domain === 'sensor' && isFiniteNumeric(newS)) {
    // First-ever update always passes; only rapid REPEAT updates are throttled.
    const last = lastValueAt.get(eid);
    if (last != null && now - last < minGapMs) return null;
    lastValueAt.set(eid, now);
  }
  // The state strings come straight from HA — sanitize before they reach a TUI
  // frame (strip control/ANSI, fold wide chars), same boundary as device names.
  const oldC = oldS != null ? sanitizeLabel(oldS) : undefined;
  const newC = sanitizeLabel(newS);
  return {
    nodeId: idx.nodeId,
    text: `${idx.name}: ${oldC ?? '—'} → ${newC}`,
    entityId: eid,
    entityName: idx.name,
    domain: idx.domain,
    oldState: oldC,
    newState: newC,
  };
}
/** Coarse (long-horizon) ring depth + cadence: 1 downsampled point per minute
 *  × 120 ≈ a 2-hour trend. Shared with the store's `coarseMax`. */
const COARSE_MAX = 120;
/** Battery/firmware re-read cadence (v0.26) — slow-moving by nature. */
const ENTITY_REFRESH_MS = 10 * 60_000;
/** No statistics event from ANY node for this long, while the HA socket is up
 *  and the roster poll is succeeding, means the feeds are dead however healthy
 *  the bookkeeping looks (v0.65.0). The live audit of 2026-09-15 found the
 *  engine blind for 22 h 48 m after a config-entry reload, with `statsSubscribed`
 *  still true and 38 node feeds still on the books. Ten minutes is the same
 *  threshold the TUI already calls a stale statistics feed (telnet/chrome.ts). */
const STATS_FEED_DEAD_MS = 10 * 60_000;
/** How long after a (re)subscribe its replayed snapshots keep arriving. 39
 *  nodes land within seconds; generous, and bounded so a wedged rebuild cannot
 *  suppress the liveness stamp indefinitely (v0.67.0). */
const STATS_REPLAY_GRACE_MS = 15_000;
/** The two activity feeds (v0.8), both `subscribe_events` on Home Assistant's
 *  core event bus: the value log and the live-state cache, and the
 *  notification log. */
type ActivityFeed = 'state_changed' | 'zwave_js_notification';
const ACTIVITY_FEEDS: readonly ActivityFeed[] = ['state_changed', 'zwave_js_notification'];
/** The least time between two attempts at an activity feed the feed set was
 *  left without (v0.79.7, retryActivityFeeds), on the host's uptime: the
 *  per-node retry's period. */
const ACTIVITY_RETRY_MS = 60_000;
const COARSE_INTERVAL_MS = 60_000;
/** v0.22: min gap before a FAILED config-param fetch is retried, so a Detail
 *  screen that re-requests every frame can't hammer a flaky device. */
/**
 * Verification probes requested per episode boundary.
 *
 * v0.36 used 3 — "exactly the verifier's evidence floor (MIN_OBS), and no more
 * traffic than that requires". Measured in production, that reasoning was
 * wrong: choosing exactly the floor leaves no room for the ordinary. Three
 * readings must all land, all be sampled, and all carry a non-null RTT inside
 * one 300 s window, from a burst whose effective spacing is ~120 s (the 70 s
 * request spacing rounding up to the next tick) and which therefore already
 * spans 240 s. Lose one probe to transient RF — measured at ~2 % of probes on
 * this mesh — or slip a single tick, and the window holds 2 of 3 and the
 * verdict fails closed.
 *
 * Five gives margin for one lost probe plus jitter, at one extra ping per
 * episode boundary. The alternative diagnosis (contention between nodes owed
 * bursts) was measured and REFUTED: at 1-3 nodes owed the spacing held at a
 * steady +120 s, and a node scored `improved` at the highest contention seen.
 */
const VERIFY_BURST = 5;
// Span check, because the count alone was twice not enough: at the 60 s
// tick-limited spacing a 5-probe burst spans 4 x 60 = 240 s, inside the 300 s
// window it must fill, with two readings spare over the verifier's floor of 3.
// v0.36 raised the COUNT against MIN_OBS and never checked the SPAN against
// WINDOW_MS; at the then-effective 120 s spacing the burst ran 480 s and the
// window could never hold more than two or three of its readings, so adding
// probes made the stream longer without ever making the window fuller.
/**
 * Spacing between probes in one burst.
 *
 * Deliberately BELOW the 60 s engine tick, so the tick is the limiter and the
 * effective spacing is 60 s. v0.36 used 70 s, reasoning only about "far enough
 * apart to be separate observations" — but 70 s rounds UP to the next tick,
 * making the real spacing 120 s, and nothing checked that against the window
 * the burst has to land in. Measured live: a steady `+120s` between probes.
 */
const VERIFY_SPACING_MS = 30_000;

/**
 * Verification probes released per tick, across all nodes owed a burst.
 *
 * One-per-tick globally was the v0.36 rule, inherited from the liveness sweep
 * where it exists to stop 36 probes firing at once. For bursts it is the wrong
 * limiter: with N nodes owed, each node's probes stretch to N x 60 s apart and
 * the burst outgrows its window again — contention re-serialises exactly what
 * the tighter spacing just fixed. Releasing up to four keeps each node at the
 * 60 s tick cadence for the usual case. Bursts are episode-scoped and brief,
 * so the peak is a few extra pings for a few minutes, not a standing load.
 */
const VERIFY_MAX_PER_TICK = 4;
/**
 * How long owed verification probes are kept for a node the lane will not
 * probe at all (v0.82.0 review): one that reads Dead, is off the roster, is
 * not an auto-ping candidate or is not ready (autoPing's `notProbed`).
 * Through v0.81.0 the queue handed such a node's probes out one per tick and
 * auto-ping dropped each unsent, so a five-probe burst was gone in five ticks
 * with nothing on the air, while REMEDY called the score pending. They are
 * now left owed, as the post-kill hold leaves them (v0.71.0), and go out if
 * the node can be probed again first. The span counts from the first of the
 * drains in a row that found the node unprobeable; a drain that finds it
 * probeable (whether or not a probe goes) and a fresh booking
 * (requestVerification, which asks about a new window) start it again. The
 * withdrawal comes at the first drain at least this long after the span
 * began: a gated tick reads no queue, so held probes outlast a gate, and go
 * if the node can be probed when it opens. A held burst goes sooner when the
 * node's last open episode closes (updateEpisodes): nothing it was booked for
 * can use it then.
 *
 * Ten minutes, the episode's confirmation window, outlasts the window a
 * confirmation burst is booked for: it is booked five minutes into the
 * confirmation window, and its episode closes at that window's end, or up to
 * EPISODE_SETTLE_CAP_MS later while a probe settles. So a node back while that
 * window is open still gets the burst into it. A close a breach already back
 * holds (v0.82.1) can fall past the span. An open
 * burst's degraded window stays open while the symptom is live, but an
 * episode whose node reads Dead is confounded, credited to neither arm,
 * except dead-flap's, whose before-window is its flaps, which no probe adds
 * to. Past the span the probes are withdrawn unsent, with one Log line,
 * rather than kept for a node that may not come back. A held rtt-degraded
 * confirmation normally goes before that, silently, when the detector stops
 * asking for it (requestRttConfirms): a node that sends no newer frame has
 * its round trip leave the 10-minute lookback no later than the span ends.
 */
const VERIFY_HELD_MS = 10 * 60_000;
/**
 * After an rtt-degraded confirmation probe, no other for the node until the
 * round trip it was asked about is this old (v0.78.0). It equals the
 * detector's 10-minute lookback and is inclusive at the edge, as the lookback
 * is, so that round trip has left the window before another probe could be
 * asked: one slow round trip buys at most one probe, answered or not. Counted
 * from the round trip, not the hand-out, so a probe handed out late cannot
 * outlast it and refuse the next slow round trip, which is always newer.
 * Stamped when the runner takes the probe: one refused, withdrawn, absorbed by
 * a burst or cleared by the pause before then leaves no cooldown behind.
 */
const RTT_CONFIRM_COOLDOWN_MS = 10 * 60_000;
const CONFIG_RETRY_MS = 15_000;

/* ─── raw HA response shapes (only the fields we read) ──────────────────── */

interface RawNode {
  node_id: number;
  is_routing?: boolean;
  status?: number; // 0..4
  is_secure?: boolean | null;
  ready?: boolean;
  highest_security_class?: number | null;
  is_controller_node?: boolean;
}

interface RawController {
  home_id?: number;
  sdk_version?: string | null;
  own_node_id?: number;
  is_primary?: boolean;
  is_sis_present?: boolean; // NOTE: lowercase 'sis' in the raw key
  is_suc?: boolean;
  firmware_version?: string | null;
  rf_region?: number;
  is_rebuilding_routes?: boolean;
  nodes?: RawNode[];
}

interface RawNetworkStatus {
  controller?: RawController;
}

interface RawDevice {
  id: string;
  identifiers?: unknown;
  name?: string | null;
  name_by_user?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  area_id?: string | null;
  via_device_id?: string | null;
  /** The config entries the device belongs to: listed for a main device, and
   *  the only entry field before HA 2026.8. */
  config_entries?: string[] | null;
  /** The device's config entry (HA 2026.8+); a child device lists only this. */
  config_entry_id?: string | null;
  /** The device a child device belongs to (HA 2026.9+; null on a main
   *  device). From HA 2026.11 the zwave_js integration files a labelled
   *  endpoint's entities on a child device of the node's own device. */
  parent_device_id?: string | null;
}

interface RawEntity {
  entity_id: string;
  device_id?: string | null;
  platform?: string;
  disabled_by?: string | null;
  name?: string | null;
  original_name?: string | null;
  /** HA's `${home_id}.${value_id}` for a value-backed zwave_js entity (v0.70.0). */
  unique_id?: string | null;
}

interface RawConfigEntry {
  entry_id: string;
  domain: string;
  state?: string;
}

/** Registry-derived per-node metadata (the half `network_status` lacks). */
interface DeviceRec {
  id: string;
  /** The node's own device (v0.79.5): identified exactly `<home_id>-<node_id>`. */
  main: boolean;
  /** The home id its zwave_js identifier names (v0.79.5), or null. */
  home: string | null;
  /** Its hardware identifier `<home_id>-<node_id>-<mfr>:<type>:<id>`, if
   *  Home Assistant gave it one (v0.79.5). */
  hw: string | null;
  name: string;
  area: string | null;
  manufacturer: string | null;
  model: string | null;
}

/** A node's own device as a registry load listed it (v0.79.5): ownByNode. */
interface OwnRecord {
  id: string;
  hw: string | null;
  /** The home id the device's identifier named. */
  home: string | null;
}

/** One node's statistics and status subscription handles (v0.79.6), and the
 *  order mark (`feedSeq`) of the earliest send among them. */
interface NodeFeedRec {
  subs: HaSubscription[];
  at: number;
}

/** Where a per-node subscribe keeps its handles (v0.79.6), and the feed
 *  generation and connection it was made for: a handle that resolves under
 *  another is released, not kept. `fleet`: made by a rebuild of the feed set,
 *  so its statistics events stamp the fleet's liveness clock (outside the
 *  replay window). A node's own re-subscribe and the retry make feeds that
 *  never do: one node's feed made again alone must not keep the clock fresh
 *  while the rest of the feed set, the controller's included, is dead, and
 *  that clock is the dead-feed watchdog's whole signal (§2.1). */
interface NodeSubRun {
  sink: Map<number, NodeFeedRec>;
  gen: number;
  epoch: number;
  fleet: boolean;
}

/** The least time between two registry loads asked for by a node's ready
 *  false→true change, by a poll succeeding after failed ones, or by the first
 *  poll that succeeds after a reconnect (v0.79.5). One asked sooner waits for
 *  the first poll past it, so a node whose ready flaps, or a link that keeps
 *  failing, costs one such load a minute at most (a reconnect's own load at
 *  onReady is apart from these). */
const ROSTER_LOAD_SPACING_MS = 60_000;

/**
 * The episode kinds our own read's failover confounds (v0.71.0). Five because
 * their recovery metric — data rate, RTT, ACK RSSI, reply timeouts — moves when
 * the controller starts using a better route, so a recovery our read caused must
 * not be booked to the control arm. And `route-churn`, because our failover is
 * kept OUT of its accumulator (see onNodeStats): its after-window, filled by the
 * very verification reads that failed over, would otherwise count no changes
 * and score `improved` on a node whose routes never settled. `dead-flap` is left
 * out — a flap is its own measured signal (the v0.40 rule) — and `quiet-node`
 * and `s2-desync` do not depend on the route.
 */
const MEASUREMENT_REROUTE_KINDS: ReadonlySet<SymptomKind> = new Set<SymptomKind>([
  'rate-fallback', 'rtt-degraded', 'weak-signal', 'return-path-degraded', 'chronic-return-path', 'route-churn',
]);
/** Alive→Dead transitions kept for the auto-ping runner between drains
 *  (v0.71.0); the runner drains every tick, so this only bounds a stall. */
const DEAD_EVENTS_MAX = 200;
/** How long after our measurement frame's TX counters arrive its route may
 *  still arrive (v0.71.0). zwave-js throttles node statistics to one emit per
 *  250 ms with a trailing call: on a quiet node the counter increment is emitted
 *  at once, with the OLD route, and the route that TX report carried follows in
 *  the trailing emit ~250 ms later. Two seconds covers that and HA's hop. */
const OUR_TX_TRAIL_MS = 2_000;

export interface ZwaveDataOptions {
  /** How long a node must be absent from the roster before its learning is
   *  discarded (default 5 min). Injectable ONLY so a test can drive the
   *  eviction path without five minutes of wall clock — production never
   *  passes it. */
  evictAfterMs?: number;
  client: HaWsClient;
  /** Explicit config-entry id; empty/undefined → auto-discover. */
  entryId?: string | null;
  /** network_status poll cadence (ms). */
  refreshMs?: number;
  /** Expensive route/controller-stats cadence (ms) — v0.2 subscriptions. */
  routePollMs?: number;
  /**
   * Path for the persistent RSSI/RTT sparkline history (JSON ring on /data).
   * Empty/null → in-memory only (dev/test). Falls back to `HISTORY_PATH` env.
   */
  historyPath?: string | null;
  /** How often to flush history to disk (ms). Falls back to env; default 30s. */
  historyFlushMs?: number;
  /**
   * Path for the persistent per-node EVIDENCE store (M2 — the symptom engine's
   * time-series substrate; JSON ring on /data). Empty/null → in-memory only.
   * Falls back to `EVIDENCE_PATH` env.
   */
  evidencePath?: string | null;
  /** Evidence sample cadence (ms) — one sample per node per tick. Default = routePollMs. */
  evidenceSampleMs?: number;
  /** How often to flush evidence to disk (ms). Falls back to env; default 30s. */
  evidenceFlushMs?: number;
  /** The evidence store's boot-grace window (ms); default its own 180 s. Tests
   *  that restore a ring set 0, so a freshly booted CI runner does not drop it. */
  evidenceBootGraceMs?: number;
  /** Host uptime (ms), for the host boot as a known driver start (v0.79.3).
   *  Default os.uptime(). Tests set it: a freshly booted CI runner would
   *  otherwise open the start window in every test. */
  uptimeMs?: () => number;
  /** The driver client's liveness timeout (ms; v0.79.5). Absent: the client's
   *  own 5 minutes, which the add-on keeps. Tests shrink it to end a wedged
   *  link through this layer. */
  driverWsLivenessMs?: number;
  /**
   * READ-ONLY zwave-js driver WS (v0.13, DESIGN §2.1) — feeds background RSSI
   * (real noise floor), node lastSeen, and listening/FLiRS flags. Empty/null ⇒
   * disabled; the add-on runs fine without it (dependent telemetry stays null).
   */
  driverWsUrl?: string | null;
  /** The driver's log stream, for the durable log archive (v0.75.4). */
  onDriverLog?: (ev: Record<string, unknown>) => void;
  /** Gaps in the driver's log stream, for the archive (v0.76.0). */
  onDriverLogGap?: (gap: LogGap) => void;
  /** Persistent BASELINES store (M3). Empty/null ⇒ in-memory only. */
  baselinesPath?: string | null;
  /** Persistent OUTCOMES ledger (M5). Empty/null ⇒ in-memory (re-learns on restart). */
  outcomesPath?: string | null;
  /** The owner's pause file (v0.72.0). Empty/null ⇒ a TUI pause lasts until restart. */
  autonomyPath?: string | null;
  log?: LogSink;
}

export interface ZwaveData {
  /** Begin discovery + polling (idempotent). */
  start(): void;
  /** Last cached node roster (sorted by node id). */
  snapshot(): NodeSnapshot[];
  /** Last cached controller snapshot, or null before the first poll. */
  controller(): ControllerSnapshot | null;
  /** True once the first roster load has completed. */
  ready(): boolean;
  /** Last poll/discovery error, or null. */
  lastError(): string | null;
  /** Epoch ms of the last successful roster refresh (null before the first). */
  lastUpdated(): number | null;
  /** Epoch ms of the last statistics event of the feed set (node or
   *  controller), or null: not a replayed snapshot, nor an event of a feed a
   *  node's own re-subscribe or the retry made (v0.79.6). */
  lastStatsUpdated(): number | null;
  /** The newer of the latest driver-WS handshake and zwave_js entry reload
   *  (v0.65.0), or null. A driver restart moves it, and so does this add-on's
   *  own first handshake: auto-ping's burst refusal only. */
  driverReconnectedAt(): number | null;
  /** The driver starts known to this run, for node-down's start window
   *  (v0.79.3): the host boot (now − uptime, marked `boot`: judged at a
   *  death's first reading only, v0.79.5), a restart seen over the driver
   *  link, one carried from the previous run on this boot. */
  driverStarts(now?: number): DriverStart[];
  /** When the controller's receiver went off and has not come back (v0.65.0). */
  controllerRfOffSince(): number | null;
  /** Rolling RSSI/RTT history for a node (for sparklines). */
  history(nodeId: number): { rssi: readonly number[]; rtt: readonly number[] };
  /** Coarse long-horizon RSSI/RTT trend for a node (~2h). */
  historyLong(nodeId: number): { rssi: readonly number[]; rtt: readonly number[] };
  /** Per-node evidence samples (M2) — windowed counter deltas + instantaneous
   *  values, newest last. Read by the symptom engine (M3). Empty if unavailable. */
  evidence(nodeId: number): EvidenceSample[];
  /** Coarse 30-min evidence buckets (up to 14 days): DETAIL's EVIDENCE
   *  section. Baselines are not built from them. */
  evidenceCoarse(nodeId: number): CoarseBucket[];
  /** Controller serial-link evidence samples. */
  /** Event-latched route failures for a node (newest last). */
  routeFailures(nodeId: number): RouteFailureEvent[];
  /** Coverage metadata — how long/how much the store has observed this node,
   *  plus live subscription state (a coverage hole ≠ node silence). */
  evidenceCoverage(nodeId: number): (NodeCoverage & { statusFeedLive: boolean; statsFeedLive: boolean }) | null;
  /** node id → HA device_id (for mutating actions). */
  deviceIdOf(nodeId: number): string | null;
  /** node id → its ping button entity_id. */
  pingEntityOf(nodeId: number): string | null;
  /** node id → the switch/light value entity a routed read targets (v0.70.0). */
  readEntityOf(nodeId: number): string | null;
  /** Append an operator-action outcome to the event ring. */
  logAction(severity: LogEvent['severity'], nodeId: number | null, text: string): void;
  logEngineAction(severity: LogEvent['severity'], nodeId: number | null, text: string): void;
  logByOrigin(severity: LogEvent['severity'], nodeId: number | null, text: string, origin?: 'you' | 'engine' | 'trial'): void;
  /** Event + command log ring (newest first). */
  events(): LogEvent[];
  /** Release an error event's RED latch by seq (v0.33) — see the impl. */
  ackEvent(seq: number): boolean;
  /** Measured route stability from the coarse tier (v0.34). */
  routeStability(nodeId: number): { changes: number; hours: number } | null;
  /** Persisted route-failure events (v0.35) — the link each failure died on. */
  /** The resolved config-entry id (null until discovered). */
  getEntryId(): string | null;
  /** Engine-detected symptoms (M3), ranked. */
  symptoms(): Symptom[];
  /** The node ids whose node-down the degraded alarm holds, judged on the
   *  engine tick that produced symptoms() (v0.80.1, nodeDownHold). */
  nodeDownHeld(): number[];
  /** When the problem behind a node's raised node-down began, as the engine
   *  holds its dwell, off the roster too (v0.82.0 review); null when none is
   *  raised. */
  nodeDownSince(nodeId: number): number | null;
  /** The symptoms the Log holds open that the last engine tick did not show
   *  (v0.82.0 review), each with why. */
  unshownSymptoms(): UnshownSymptom[];
  /** A node's name: the roster's; else, for a node the data layer still holds
   *  off the roster, its own registry device's, or the one the roster last gave
   *  it when Home Assistant lists none (v0.82.0 review); null otherwise. */
  nodeName(nodeId: number): string | null;
  /** Engine enabled + graduated-baseline count (M3 Remedy empty state). */
  engineStatus(): EngineStatus;
  /** The mesh-identity decision waiting on the operator, or null (v0.64.0). */
  pendingIdentity(): IdentityDecision | null;
  /** The owner's pause on every autonomous write, or null when running (v0.72.0). */
  autonomyPause(): PauseState | null;
  /** Pause from the TUI. Idempotent; sends nothing. */
  pauseAutonomy(by: 'tui'): PauseState;
  /** Lift the TUI pause; says whether Home Assistant's toggle still holds one. */
  resumeAutonomy(): { resumed: boolean; stillPausedBy: 'ha' | null };
  /** True once a pause has outlived PAUSE_ESCALATE_MS (v0.72.0). */
  autonomyPauseOverdue(now: number): boolean;
  /** Answer it: `keep` re-adopts the old learning, `fresh` archives it. */
  resolveIdentityDecision(choice: IdentityChoice): boolean;
  /** M5: fold an operator action's outcome into the learning ledger. `sentAt`
   *  is when the runner launched the action (v0.64.5). */
  recordActionOutcome(actionKind: ActionKind, nodeId: number | null, ok: boolean, refusal?: ActionRefusal, origin?: ActionOrigin, sentAt?: number, aliveAtLaunch?: boolean): void;
  /** A learned action was launched / has settled (v0.72.0 review) — the ledger
   *  dates its harm windows from the launch, and an episode on that node is
   *  held open while the action runs. */
  noteActionLaunched(kind: ActionKind, nodeId: number | null, origin: ActionOrigin, at: number, aliveAtLaunch: boolean): void;
  noteActionSettled(kind: ActionKind, nodeId: number | null, origin: ActionOrigin, at: number, settledAt: number, effect?: ActionEffect): void;
  /** The node's command class of listening: mains or FLiRS (true), a sleeper
   *  (false), or unknown (null) — from the driver-WS flag dump (v0.72.0 review). */
  listensForCommands(nodeId: number): boolean | null;
  /** Every actor's arm for a kind (v0.72.0). */
  actorArms(kind: SymptomKind): ActorArmView[];
  /** The pooled, all-origin arm (v0.72.0). */
  pooledArm(kind: SymptomKind, action: ActionKind): { n: number; lastAt: number | null; nodes: number; legacyN: number; legacyNodes: number } | null;
  /** How long closed episodes of a kind were live (v0.72.0). */
  liveSpan(kind: SymptomKind): LiveSpanView | null;
  /** Route-kind episodes opened soon after this actor's action (v0.72.0). */
  routeSymptomsAfter(action: ActionKind, origin: 'you' | 'engine'): number;
  /** Register the probe-pending hook the auto-ping runner owns (v0.47.0), so a
   *  MANUAL ping is judged by the same machinery as an engine one. It receives
   *  the runner's launch stamp (v0.64.5). */
  setProbeNotePending(fn: ((nodeId: number, sentAt?: number) => void) | null): void;
  /** M5: learned efficacy of an action against a symptom kind (null if off). */
  efficacyFor(kind: SymptomKind, action: ActionKind): Efficacy | null;
  falsePositives(kind: SymptomKind): number;
  /** Episodes of this kind the ledger closed `unverifiable` (v0.36). */
  unverifiableCount(kind: SymptomKind): number;
  /** Of those, on nodes that cannot be probed at all (v0.38). */
  unverifiableUnprobeableCount(kind: SymptomKind): number;
  /** Can the liveness sweep probe this node AT ALL (v0.47.0)?
   *
   *  The counter for unprobeable closures has existed since v0.38 but the
   *  PREDICATE never reached a screen, so a node whose evidence can never be
   *  filled looked identical to one that simply has not been probed yet. One
   *  predicate, published — never a second copy in a screen module. */
  probeable(nodeId: number): boolean;
  /** How many verification probes are still owed for THIS node (v0.47.0).
   *  `verifyOwedCount()` is the fleet total; a per-node debt is what explains
   *  a specific card's missing score. */
  verifyOwedFor(nodeId: number): number;
  /** Whether those probes are HELD (v0.82.0 review): the last drain that
   *  reached them found the node one auto-ping does not probe at all, so none
   *  is being sent. */
  verifyHeld(nodeId: number): boolean;
  /** Why the driver link is degraded, if the cause is ours to name (v0.47.0).
   *  Kept apart from `driverWsStatus()`, which is documented as prose that is
   *  consumed verbatim — state, prose and fault stay three distinct channels. */
  driverLinkFault(): string | null;
  unverifiableTransientCount(kind: SymptomKind): number;
  unverifiableUndersampledCount(kind: SymptomKind): number;
  confoundedCount(kind: SymptomKind): number;
  driverWsStatus(): string;
  driverWsState(): DriverWsState;
  /** Every sleeping node's missed-report watch status (v0.73.0). */
  sleeperWatches(now?: number): SleeperWatch[];
  /** A node's duplicate-frame bursts in the last 24 h (v0.74.0). */
  duplicateBursts(nodeId: number, now?: number): Burst[];
  s2LaneFault(): S2LaneFault | null;
  /** When a storm pause of the S2 log lane ends (v0.76.0), or null. */
  s2LaneResumeAt(): number | null;
  /** The driver log lane at a glance, or null without a driver client (v0.76.1). */
  driverLogWatch(): DriverLogWatch | null;
  openEpisodes(): OpenEpisodeSummary[] | null;
  controlArm(kind: SymptomKind): { n: number; ok: number; bad: number; nodes: number; minN: number } | null;
  autoPingState(): AutoPingSnapshot | null;
  setAutoPingSnapshot(fn: (() => AutoPingSnapshot) | null): void;
  /** The refresh trial's state (v0.75.0), or null when none is attached. */
  refreshTrial(now?: number): TrialView | null;
  /** index.ts hands the trial down after the runner exists (v0.75.0): the
   *  engine tick decides its episodes, and the death feed and the ledger's
   *  closures reach it. `writeActions` is the master gate it also needs. */
  attachRefreshTrial(trial: RefreshTrial | null, opts: { writeActions: boolean; operatorBusy?: () => boolean }): void;
  /** Drain the nodes owed a verification probe this tick (v0.36). Each entry
   *  carries `first` — whether this is the first probe of that node's burst —
   *  straight from the queue's own bookkeeping (v0.38.2). The runner's label
   *  used a TIME heuristic before, and it lied: a symptom clearing mid-burst
   *  makes the open→confirm pause ~180s, under the 240s threshold, so a burst
   *  BOUNDARY printed as "+180s" and read as slow spacing in an audit. */
  /** `skip` (v0.71.0): nodes whose probes stay OWED this call, not drained.
   *  `notProbed` (v0.82.0 review): why auto-ping will not probe a node at all
   *  (Dead, off the roster, not an auto-ping candidate, not ready), or null.
   *  Its probes stay owed too, HELD, and are withdrawn unsent, on the record,
   *  at the first drain VERIFY_HELD_MS into the hold. */
  drainVerifyRequests(now?: number, skip?: (nodeId: number) => boolean, notProbed?: (nodeId: number) => string | null): { id: number; first: boolean; confirm?: true }[];
  /** How many nodes have an outstanding verification burst (v0.37.1). */
  verifyOwedCount(): number;
  /** Record one liveness-probe outcome for the persisted reply rate (v0.37);
   *  `frame` (v0.71.0) is what the probe sent. */
  recordProbeResult(nodeId: number, answered: boolean, cls: ProbeClassLite, frame?: ProbeFrameLite): void;
  /** A sweep or verification probe is about to be sent (v0.71.0). */
  noteMeasurementProbe(nodeId: number, at: number, lane: 'sweep' | 'verify', frame: ProbeFrameLite): void;
  noteMeasurementPlanned(nodeId: number, at: number): void;
  /** That probe never left (v0.71.0): withdraw its stamp. */
  clearMeasurementProbe(nodeId: number, at: number): void;
  /** Drain the Alive→Dead transitions the feed has since seen clear, with the
   *  node's lastSeen at the death (v0.71.0). */
  drainDeadEvents(): { nodeId: number; at: number; seen: number | null; feedLive: boolean; clearedAt: number | null }[];
  /** Drain the nodes handed over as gone since the last call (v0.82.0): an
   *  eviction, a device swap, a home-id change (every node of the old
   *  network) and the operator's own removal, once the roster no longer lists
   *  the node. Auto-ping drops what it holds for each. */
  drainDepartedNodes(): number[];
  /** The operator's own removal succeeded (v0.82.0): the node is handed to
   *  auto-ping at the first roster poll that no longer lists it. */
  noteNodeRemoved(nodeId: number): void;
  rssiNormal(nodeId: number): { median: number; scale: number; ready: boolean; days: number } | null;
  /** The learned RTT yardstick for this node's CURRENT time-of-day band (v0.48.0). */
  rttNormal(nodeId: number): { median: number; scale: number; ready: boolean; days: number } | null;
  /** The line rtt-degraded judges the node against now, and its basis (v0.79.0). */
  rttYardstick(nodeId: number): RttYardstick | null;
  /** The learned reply-timeout yardstick for this node's current band (v0.48.0). */
  timeoutNormal(nodeId: number): { rate: number; trials: number; ready: boolean; days: number } | null;
  /** Is this node's baseline learning currently PAUSED, and why (v0.48.0)? */
  baselineHold(nodeId: number): 'symptomatic' | 'held' | 'arming' | 'rtt-over-line' | null;
  /** Transmissions since the driver restarted, when that restart held this
   *  node's newest RTT reading out of the baseline in this lifetime (v0.77.1). */
  rttSeedHold(nodeId: number): number | null;
  forgetNodeBaselines(nodeId: number): void;
  /** M6: interference view (noise floor, serial health, diurnal heatmap). */
  interference(): InterferenceView;
  /** v0.22: a node's entities joined with their current live state (DETAIL). */
  entityStates(nodeId: number): EntityLiveState[];
  /** v0.22: cached config-parameter result for a node (DETAIL). */
  configParams(nodeId: number): ConfigParamsResult;
  /** v0.22: idempotently trigger a node's async config-param fetch. */
  requestConfigParams(nodeId: number): void;
  /** v0.23: drop a node's cached config params after a write (forces re-fetch). */
  invalidateConfigParams(nodeId: number): void;
  /** Stop polling and clear timers. */
  stop(): void;
}

/* ─── label maps (zwave-js enums) ───────────────────────────────────────── */

const SECURITY_CLASS_LABEL: Record<number, string> = {
  [-1]: 'None',
  0: 'S2 Unauthenticated',
  1: 'S2 Authenticated',
  2: 'S2 Access Control',
  7: 'S0 Legacy',
};

const RF_REGION_LABEL: Record<number, string> = {
  0: 'Europe',
  1: 'USA',
  2: 'Australia/New Zealand',
  3: 'Hong Kong',
  5: 'India',
  6: 'Israel',
  7: 'Russia',
  8: 'China',
  9: 'USA (Long Range)',
  11: 'Europe (Long Range)',
  32: 'Default (EU)',
  254: 'Unknown',
};

function securityClassLabel(n: number | null | undefined): string | null {
  if (n == null) return null;
  return SECURITY_CLASS_LABEL[n] ?? `class ${n}`;
}

function rfRegionLabel(n: number | null | undefined): string | null {
  if (n == null) return null;
  return RF_REGION_LABEL[n] ?? `region ${n}`;
}

/**
 * Sanitize an externally-sourced label (Z-Wave node/entity names come from the
 * device database and user renames — untrusted). Strips C0 control bytes + DEL
 * (which includes ESC 0x1b, so a crafted name can't inject ANSI escapes into a
 * TUI frame) and caps the length so one long name can't blow the layout.
 */
/**
 * East-Asian-WIDE + unknown-width code points, folded to a single-cell
 * placeholder so they cannot desync the fixed-width column accounting.
 *
 * ★ Written with \u ESCAPES ON PURPOSE. Both call sites below used to carry this
 *   class as literal characters and had silently DIVERGED: one range began at
 *   U+F900 (CJK Compatibility Ideographs — the intended start) and the other at
 *   U+8C48, a homoglyph that renders identically, so the event-text sanitizer
 *   was folding thousands of NARROW code points (Vai, Lisu, Latin Extended-D…)
 *   to '?'. Escapes make that kind of drift visible in review; literals hid it
 *   from every reader of this file for five releases.
 *
 * Blocks (UAX #11 East_Asian_Width = W/F) plus two unknowable-width ranges:
 *   1100-115F Hangul Jamo            2E80-A4CF CJK/Kangxi/radicals/kana/Yi
 *   A960-A97F Hangul Jamo Ext-A      AC00-D7A3 Hangul syllables
 *   E000-F8FF Private Use            F900-FAFF CJK Compatibility ideographs
 *   FE10-FE19 Vertical forms         FE30-FE4F CJK Compatibility forms
 *   FF00-FF60 Fullwidth              FFE0-FFE6 Fullwidth signs
 *   D800-DFFF lone surrogates (an astral half that would break slice()/width)
 *
 * A960-A97F and FE10-FE19 were MISSING before v0.26 — both are Wide, so a
 * device named with them overflowed the row on a real terminal. Private Use is
 * folded because its width is font-defined (a Nerd-Font icon is double-width),
 * i.e. unknowable here, and an unknowable width is exactly what the frame
 * contract cannot absorb.
 */
const WIDE_GLYPHS = /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\ud800-\udfff\ue000-\uf8ff\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/g;

function sanitizeLabel(s: string): string {
  return s
    // Strip C0 + DEL + C1 controls (incl. ESC 0x1b and the 8-bit CSI 0x9b) so a
    // crafted device name can't inject ANSI escapes into a TUI frame.
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    // Fold wide / unknown-width code points (see WIDE_GLYPHS).
    .replace(WIDE_GLYPHS, '?')
    .slice(0, 48);
}

/**
 * Sanitize log-event text. Same control-byte and wide-glyph discipline as
 * `sanitizeLabel`, but with a length cap sized for a sentence rather than a
 * name — the Log's detail pane wraps long text across several rows, so it does
 * not need to be as short as a table cell.
 */
export function sanitizeEventText(s: string): string {
  return s
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(WIDE_GLYPHS, '?')
    .slice(0, 300);
}

/** All-null stats — the per-node fallback for a node that has not reported yet.
 *  (The live subscriptions are set up in `subscribeStatistics()`.) */
function emptyStats(): NodeStats {
  return {
    rtt: null,
    rssi: null,
    lwr: null,
    nlwr: null,
    commandsTX: 0,
    commandsRX: 0,
    commandsDroppedTX: 0,
    commandsDroppedRX: 0,
    timeoutResponse: 0,
    lastSeen: null,
  };
}

/** Highest node id a Z-Wave network can hold (Long Range ends at 4000). */
const MAX_NODE_ID = 4000;

/** Extract the numeric node id from a device's zwave_js identifiers.
 *  Only `<home_id>-<node_id>` (optionally followed by `-…`) names a node. A
 *  SmartStart provisioning entry is also a zwave_js device, identified
 *  `provision_<DSK>`, and splitting that on '-' read the DSK's second block
 *  as a node id (v0.73.2: a provisioned thermostat became "node 23456"). */
export function nodeIdOfDevice(d: RawDevice): number | null {
  const ids = d.identifiers;
  if (!Array.isArray(ids)) return null;
  for (const id of ids) {
    if (Array.isArray(id) && id[0] === 'zwave_js' && typeof id[1] === 'string') {
      const m = /^\d+-(\d+)(?:-|$)/.exec(id[1]);
      const n = m ? Number(m[1]) : NaN;
      if (Number.isInteger(n) && n >= 1 && n <= MAX_NODE_ID) return n;
    }
  }
  return null;
}

/** The home id a device's zwave_js identifier names (v0.79.5): the
 *  `<home_id>` of the identifier nodeIdOfDevice reads the node id from, as
 *  the decimal string Home Assistant builds it from the controller's home id. */
export function homeIdOfDevice(d: RawDevice): string | null {
  const ids = d.identifiers;
  if (!Array.isArray(ids)) return null;
  for (const id of ids) {
    if (Array.isArray(id) && id[0] === 'zwave_js' && typeof id[1] === 'string') {
      const m = /^(\d+)-(\d+)(?:-|$)/.exec(id[1]);
      const n = m ? Number(m[2]) : NaN;
      if (Number.isInteger(n) && n >= 1 && n <= MAX_NODE_ID) return m![1]!;
    }
  }
  return null;
}

/** Whether a device is a node's own device (v0.79.5): one of its zwave_js
 *  identifiers is exactly `<home_id>-<node_id>`, not an endpoint child
 *  (`-<endpoint>`, `-g<group>`) nor the orphan Home Assistant leaves when an
 *  interview reports other hardware ids (`-<mfr>:<type>:<id>`). That happens on
 *  a replacement by another product, and also when a node in poor RF misreports
 *  its ids: HA's zwave_js async_register_node_in_dev_reg says it cannot tell
 *  the two apart. */
export function isMainNodeDevice(d: RawDevice): boolean {
  const ids = d.identifiers;
  return Array.isArray(ids) && ids.some((id) => Array.isArray(id) && id[0] === 'zwave_js' && typeof id[1] === 'string' && /^\d+-\d+$/.test(id[1]));
}

/** A device's hardware identifier (v0.79.5), or null: HA's zwave_js
 *  get_device_id_ext, `<home_id>-<node_id>-<manufacturer_id>:<product_type>:<product_id>`,
 *  each part a decimal integer. */
export function hardwareIdOfDevice(d: RawDevice): string | null {
  const ids = d.identifiers;
  if (!Array.isArray(ids)) return null;
  for (const id of ids) {
    if (Array.isArray(id) && id[0] === 'zwave_js' && typeof id[1] === 'string' && /^\d+-\d+-\d+:\d+:\d+$/.test(id[1])) return id[1];
  }
  return null;
}

/** Whether a device belongs to the zwave_js config entry the add-on reads
 *  (v0.79.5). Another zwave_js entry is another network, whose devices carry
 *  node ids of their own. A device that lists no entry is kept, and so is
 *  every device while the entry is not known. */
export function deviceInEntry(d: RawDevice, entryId: string | null): boolean {
  if (entryId == null) return true;
  const listed: unknown[] = [];
  if (Array.isArray(d.config_entries)) listed.push(...d.config_entries);
  if (typeof d.config_entry_id === 'string') listed.push(d.config_entry_id);
  return listed.length === 0 || listed.includes(entryId);
}

export function errMsg(e: unknown): string {
  // SANITIZED AT THE CHOKEPOINT. These strings come from Home Assistant, the
  // Z-Wave JS driver, or a device — none of them ours — and they reach the TUI
  // frame (`configuration unavailable: <error>`, the roster's LINK LOST token,
  // the action-result card). Every other mesh string is scrubbed at a data
  // boundary; error text was the gap. All 9 call sites, `lastErr` included,
  // route through here.
  return sanitizeEventText(e instanceof Error ? e.message : String(e));
}

/** Shared frozen empty series so absent-node reads allocate nothing. */
const EMPTY_SERIES: readonly number[] = Object.freeze([]);

class ZwaveDataImpl implements ZwaveData {
  private readonly client: HaWsClient;
  private readonly refreshMs: number;
  private readonly evictAfterMs: number;
  private readonly routePollMs: number;
  private readonly log: LogSink;

  private entryId: string | null;
  private registriesLoaded = false;
  /** True when the entry_id was explicitly configured (not auto-discovered) —
   *  a seeded id is never cleared by the self-heal path. */
  private entrySeeded = false;
  private lastOkAt: number | null = null;
  private deviceByNodeId = new Map<number, DeviceRec>();
  private deviceIdToNodeId = new Map<string, number>();
  /** Each node's entity list (v0.79.5): its slot device's entities and its
   *  endpoint children's. */
  private entitiesByNodeId = new Map<number, NodeEntity[]>();
  private entityCount = 0;
  /** v0.8 entity_id → {node, friendly name, domain} for the activity log's
   *  state_changed → value-event mapping. Only ENABLED zwave entities land here
   *  (disabled ones emit no state), so this covers exactly what can fire. */
  private entityIndex = new Map<string, { nodeId: number; name: string; domain: string }>();
  /** Last time a chatty numeric `sensor` entity was logged — throttles telemetry
   *  streams so one power/energy sensor can't flood the activity ring. Discrete
   *  events (binary_sensor/lock/light/…) are NEVER throttled. */
  private lastValueAt = new Map<string, number>();

  // v0.2 live statistics, merged into each NodeSnapshot / ControllerSnapshot.
  private statsByNode = new Map<number, NodeStats>();
  /** v0.4 rolling per-node RSSI/RTT history for sparklines (bounded ring). */
  private histByNode = new Map<number, { rssi: number[]; rtt: number[] }>();
  /** New history samples since the last flush (v0.26 dirty gate). */
  private histDirty = false;
  /** Periodic battery/firmware re-read (v0.26) — see fetchEntityStates. */
  private entityRefreshTimer: ReturnType<typeof setInterval> | null = null;
  /** v0.5 disk persistence for `histByNode` (null → in-memory only). */
  private readonly historyStore: HistoryStore | null;
  private readonly historyFlushMs: number;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  /** v0.7 coarse long-horizon ring (1 downsampled pt/min) + its interval mean
   *  accumulator (per node, since the last coarse tick). */
  private histLongByNode = new Map<number, { rssi: number[]; rtt: number[] }>();
  private coarseAccum = new Map<number, { rssiSum: number; rssiN: number; rttSum: number; rttN: number }>();
  private coarseTimer: ReturnType<typeof setInterval> | null = null;
  /** M2 evidence store (null → in-memory only) + its sample/flush cadence timers. */
  private readonly evidenceStore: EvidenceStore | null;
  private readonly evidenceSampleMs: number;
  private readonly evidenceFlushMs: number;
  private evidenceSampleTimer: ReturnType<typeof setInterval> | null = null;
  private evidenceFlushTimer: ReturnType<typeof setInterval> | null = null;
  /** Event-driven per-node accumulators, drained into each evidence sample
   *  (DESIGN §3.1): Alive↔Dead transitions must be counted from EVENTS —
   *  level-sampling the roster status misses sub-window flaps by construction. */
  private flapAccum = new Map<number, number>();
  /** nodeId → Alive↔Dead transitions drained on THIS tick (v0.40.2), so the
   *  confound guard can see a sub-tick death the level-sampled status missed.
   *  Cleared at the end of each engine pass. */
  private flapsThisTick = new Map<number, number>();
  private routeChangeAccum = new Map<number, number>();
  /** nodeId → the latest sweep or verification probe the runner sent (v0.71.0),
   *  with the node's TX counters (`commandsTX + commandsDroppedTX`) at that
   *  moment, so the ONE statistics event that carries its TX report can be told
   *  from every other frame's. Consumed by that event. */
  private readonly measurementSent = new Map<number, { at: number; lane: 'sweep' | 'verify'; frame: ProbeFrameLite; tx0: number | null }>();
  /** Send time of the latest measurement probe per node (v0.75.3) — unlike
   *  measurementSent, kept after the probe's report is matched, so an episode's
   *  close can wait for that probe's outcome. */
  private readonly lastProbeAt = new Map<number, number>();
  /** The controller's jams and silences as log lines (v0.82.3). */
  private readonly ctrlStatus = new ControllerStatusLog();
  /** nodeId → when its route change was last logged, and the changes held
   *  back since (v0.80.3, see logRouteChange). */
  private readonly routeLog = new Map<number, { at: number; held: { n: number; firstAt: number; lastAt: number; lwr: RouteStat | null } | null }>();
  /** Slot time of the latest PLANNED measurement probe per node (v0.79.2), kept
   *  apart from lastProbeAt so withdrawing a plan never erases the sent probe
   *  before it. The settle guard waits for whichever is later. */
  private readonly plannedProbeAt = new Map<number, number>();
  /** nodeId → our measurement frame's TX report once its counters have arrived
   *  (`txAt`), held open for the trailing statistics emit that carries its route,
   *  until the counters move again or `until` passes (v0.71.0). */
  private readonly ourTxReport = new Map<number, { at: number; txAt: number; lane: 'sweep' | 'verify'; frame: ProbeFrameLite; sinceMs: number; until: number }>();
  /** nodeId → what the route-failure latch has taken (v0.80.1, see
   *  onNodeStats): `tx`, the TX count (`commandsTX + commandsDroppedTX`) of the
   *  TX report whose failure in `lwr` was last recorded, or seen on a first
   *  event's replay; `route`, the newest failed-over route seen in `lwr` or
   *  taken from `nlwr`, as its JSON. Dropped with the node's statistics cache,
   *  and when the counters go backwards (a new driver). */
  private readonly routeFailMark = new Map<number, { tx: number | null; route: string | null }>();
  /** Nodes whose route our own routed read changed since the last engine pass
   *  (v0.71.0) — consumed by the confound guard in updateEpisodes. */
  private readonly measurementReroutes = new Set<number>();
  /** When our own routed read last re-routed each node (v0.78.0) — kept past
   *  the engine pass that consumes measurementReroutes, so an episode that
   *  opens AFTER the failover is still confounded by it (see updateEpisodes). */
  private readonly measurementRerouteAt = new Map<number, number>();
  /** Alive→Dead transitions for the auto-ping runner (v0.71.0), from the same
   *  sources that count flaps: the status feed, or the roster diff for a node
   *  without one. `seen` is the node's lastSeen at the death (this feed's own
   *  stamp, so a later frame cannot move it); `cleared` is set when the same
   *  source sees the node leave Dead. See `drainDeadEvents`. */
  private deadEvents: { nodeId: number; at: number; seen: number | null; feedLive: boolean; cleared: boolean; clearedAt: number | null }[] = [];
  /** Nodes handed over as gone, not yet drained by auto-ping (v0.82.0). See
   *  `drainDepartedNodes`. */
  private readonly departedNodes = new Set<number>();
  /** Nodes the operator removed, still listed by the last roster poll
   *  (v0.82.0). See `noteNodeRemoved`. */
  private readonly removedNodes = new Set<number>();
  /** S2 SPAN-resync log events per node since the last evidence sample (v0.26).
   *  Fed by the driver-ws log listener; drains beside flapAccum. Nonce desync
   *  appears ONLY in driver logs — no statistics counter moves — so without
   *  this accumulator the engine is blind to a failing S2 link's first symptom. */
  private s2Accum = new Map<number, number>();

  /** Nodes with a live `subscribe_node_status` subscription. Which nodes the
   *  missed-status judge and the roster baseline apply to (refresh); since
   *  v0.79.8 it no longer decides which source counts a crossing
   *  (countedStatus). */
  private statusSubbed = new Set<number>();
  /** The status a node's status SUBSCRIPTION holds, for the missed-status
   *  judge alone (v0.79.8): its last event, or the roster reading a poll gave
   *  it as its baseline (v0.79.6 review; each poll since v0.79.7, unless a
   *  status event was heard after both the poll and the node's live status
   *  feed were sent: statusHeardAt). A new feed starts with none: the judge
   *  reads only a feed live since before the last roster poll, whose reading
   *  is its baseline by then. */
  private subStatus = new Map<number, NodeStatus>();
  /** The status each node's Dead-boundary count stands at (v0.79.8): the
   *  status of the latest observation of the node that was taken, whichever
   *  source gave it: a status event on any of the node's status feeds, or a
   *  roster reading not overtaken by a status event heard since the poll was
   *  sent (heardSince in refresh). Home Assistant sends one connection's
   *  answers and events in order and forwards a node object's events only on
   *  feeds bound to the object it holds, so each such observation is a status
   *  that object held, in the order it held them, and a crossing counted
   *  between two of them is a crossing it made. Kept across a reconnect, a
   *  re-arm, a node's own re-subscribe and a failed status subscribe; cleared
   *  at the node's eviction and a home id change. See countStatus. */
  private readonly countedStatus = new Map<number, NodeStatus>();
  /** Freshness signature at the previous evidence sample: fresh requires BOTH
   *  a new stats event (lastSeen advanced) AND counter movement — a
   *  (re)subscribe redelivers the current snapshot with a fresh lastSeen but
   *  unchanged counters, which must NOT count as an observation (review). */
  private prevSampleSig = new Map<number, SampleSig>();
  /** Wall-clock arrival of each node's latest statistics event (v0.64.6 review),
   *  so a sample is not taken inside zwave-js's statistics throttle window. */
  private readonly statsArrivedAt = new Map<number, number>();
  /** Nodes whose sample was deferred on the previous tick — never twice in a row. */
  private readonly sampleDeferred = new Set<number>();
  /** Nodes with a live node-STATISTICS subscription (per-feed retry tracking). */
  private statsSubbedNodes = new Set<number>();
  /** Roster ids currently absent → first-absent timestamp (eviction timer). */
  private missingSince = new Map<number, number>();
  /** Ids the departed branch evicted since the last registry load (v0.79.5):
   *  their state is gone already, so a new device on the id at the next load
   *  is not a swap whose state is still to drop. The load consumes the mark;
   *  an evicted id back on the roster asks for that load (refresh). */
  private readonly evictedSinceLoad = new Set<number>();
  /** Ids back on the roster after an absence a poll saw, read not ready
   *  (v0.82.0): another node object on the id, interviewed, such as a
   *  replace_failed_node's replacement, which zwave-js marks alive before it
   *  adds it. Each holds the Log keys the id had when it came back: those of
   *  the device that left. Home Assistant files the new hardware ids only
   *  once the node is ready, so a swap shows only at a registry load sent
   *  while it reads ready, which lifts the mark; until then the Log does not
   *  judge those keys (runEngine), and the replacement's Alive reading does
   *  not log the failed device's node-down as cleared. A key not among them
   *  is judged as usual; one among them that the replacement raises itself
   *  goes on under the failed device's Log entry. */
  private readonly returnedUnready = new Map<number, Set<string>>();
  /** Ids off the roster that read ready at the last poll to list them
   *  (v0.82.0 review): one back not ready is another node object, whatever
   *  it reads. One that never was ready may be the same. */
  private readonly readyAtLoss = new Set<number>();
  /** When another device was last known to be on each id whose dwells and
   *  evidence are still the failed one's (v0.82.0 review). Gone with them: at
   *  the eviction, a device swap or a home-id change. See `noteOtherDevice`. */
  private readonly otherDeviceAt = new Map<number, number>();
  /** Each node's own device as of the last registry load that listed one
   *  (v0.79.5): the device the held state belongs to, by device id and
   *  hardware id, tagged with the home id its identifier names. A record of
   *  another home id's device counts as none. A load that lists no device on
   *  the id, or only a child or an orphan, leaves it. Forgotten with
   *  hwSeenByNode when the node's eviction is consumed at a load, and for
   *  every node when the registry's config entry or network changes. */
  private readonly ownByNode = new Map<number, OwnRecord>();
  /** Roster ids with no own-device record of this network, or with one but
   *  no device as last loaded (v0.79.6 review), that asked for a registry
   *  load (v0.79.5): one ask per id while it stays on the roster. */
  private readonly askedUnrecorded = new Set<number>();
  /** Each roster id's `ready` at the last poll (v0.79.5); an id off the
   *  roster reads false, so it coming back ready inside the eviction dwell is
   *  a false→true change (an evicted id asks through its eviction mark). */
  private readonly prevReady = new Map<number, boolean>();
  /** A ready false→true change waiting for the spacing (v0.79.5). */
  private readyLoadHeld = false;
  /** When the last spaced roster ask was made (v0.79.5): ROSTER_LOAD_SPACING_MS. */
  private rosterLoadAt = Number.NEGATIVE_INFINITY;
  /** Failed polls so far, and the count when the last registry fetch was
   *  sent (v0.79.5): a poll that succeeds with the two apart asks for a load. */
  private failSeq = 0;
  private failSeqAtLoad = 0;
  /** Home Assistant reconnects so far, the first connection not counted, and
   *  the count at the last successful poll that asked for a registry load
   *  (v0.79.5): a poll that succeeds with the two apart asks for one. */
  private reconnects = 0;
  private reconnectsAtAsk = 0;
  /** Registry loads asked for (v0.79.5): a fetch already out when an ask is
   *  made does not serve it (askRegistryLoad). */
  private registryAsks = 0;
  /** The home ids of the devices the last load admitted (v0.79.5). */
  private loadedHomes = new Set<string>();
  /** The config entry ownByNode and hwSeenByNode were recorded under (v0.79.5). */
  private ownEntryId: string | null = null;
  /** Hardware identifiers each node's own device has carried since the node's
   *  eviction was last consumed at a registry load (v0.79.5): they are
   *  forgotten there, once the node has been off the roster for evictAfterMs
   *  (5 minutes), not when it merely leaves. An own device that carries one of
   *  them again is taken for the same hardware filed again, not a swap. Held
   *  in memory only, so an add-on restart starts with none. */
  private readonly hwSeenByNode = new Map<number, Set<string>>();
  /** ctrlStats object identity at the previous evidence sample (freshness). */
  private prevCtrlStatsRef: ControllerSnapshot['statistics'] = null;
  /** Devices whose per-node subscriptions failed — retried on a slow timer. */
  private pendingNodeSubs = new Map<number, string>();
  private subRetryTimer: ReturnType<typeof setInterval> | null = null;
  /** Each node's statistics and status subscription handles (v0.79.6). The
   *  controller and activity feeds' are in ownedStatsSubs. A node's own
   *  re-subscribe, its eviction and a re-arm release them. */
  private nodeFeedSubs = new Map<number, NodeFeedRec>();
  /** Order marks (v0.79.6): taken at each per-node subscribe sent, at each
   *  status feed's answer, at each roster poll's send, at each roster poll
   *  or registry load that shows a node's Home Assistant node object may have
   *  changed, and at each status event that sets a node's status (v0.79.7).
   *  A count, not a clock, so a wall-clock step cannot reorder a send and a
   *  mark. */
  private feedSeq = 0;
  /** Nodes whose node object in Home Assistant may be another than the one
   *  their feeds were bound to (v0.79.6): node → the mark of the poll or load
   *  that showed it. Home Assistant binds a feed to the node object it
   *  resolves at subscribe time (api.py: `node.on(...)`), and zwave-js-server-
   *  python routes the driver's events to the node object now held for the id
   *  (`controller.nodes`), so a feed made before a replacement or an inclusion
   *  on the id hears nothing. Marked when a node reads not ready after reading
   *  ready (an interview started: a re-interview, or a node added), when the
   *  roster shows a status change the node's status feed did not deliver (a
   *  node added on the id that no poll read not ready), when an id leaves the
   *  roster, at a device swap, and when the retry drops a node with no device
   *  as last loaded (v0.79.6 review). A node whose feeds were sent before its
   *  mark is re-subscribed (rearmNodeFeeds). */
  private readonly feedSuspect = new Map<number, number>();
  /** The order mark taken when each node's status feed answered its subscribe
   *  (v0.79.6): Home Assistant attached the listener before that answer. */
  private readonly statusLiveAt = new Map<number, number>();
  /** The order mark taken at each node's latest status event that set its
   *  status (v0.79.7): alive, dead, sleep or wake up. A ready event sets none,
   *  and takes none. A roster poll compares it with its own send's mark and
   *  with the send of the node's live status feed (statusSentAt): an event
   *  heard after both may be newer than the poll's reading, as `ws` hands
   *  each uncompressed frame of one read to its handler before the poll
   *  resumes, and it is the status the live feed holds. Never pruned, as
   *  statusLiveAt: a mark is only compared with sends, and every poll or feed
   *  sent after an event has a later one. */
  private readonly statusHeardAt = new Map<number, number>();
  /** The order mark of the send of each node's live status feed (v0.79.7),
   *  recorded when it answers. A roster poll acts on its reading with that
   *  feed live only once the feed's answer was handled, and the poll's own
   *  answer then came after the feed was sent: an event heard before the
   *  send (an earlier feed of the node delivered it) is in the reading. */
  private readonly statusSentAt = new Map<number, number>();
  /** The order mark taken as the last roster poll that read statuses sent its
   *  `network_status` (v0.79.6). A status feed live before it hears every
   *  status change the next poll shows; one made after it may have missed a
   *  change made before its listener was attached. */
  private rosterSentSeq = 0;
  /** Bumped when a feed set is rebuilt (v0.79.6): a per-node subscribe that
   *  resolves under another generation, or on another connection, is released
   *  and not kept. */
  private feedGen = 0;
  /** A per-node re-subscribe or retry is running (v0.79.6): one at a time. */
  private nodeSubsBusy = false;
  /** Last destructive self-heal (re-discovery) — rate-limits it during a
   *  continuous failure episode (v0.26). */
  private lastSelfHealAt = 0;
  /** v0.13 read-only driver-WS telemetry (null = disabled). */
  private readonly driverWs: DriverWsClient | null;
  /** Latest driver background RSSI (per-channel averages) + arrival time. */
  private driverBgRssi: { channels: BgRssiChannels; at: number } | null = null;
  /** Driver-side lastSeen per node (epoch ms — REAL last communication). */
  private driverLastSeen = new Map<number, number>();
  /** Driver-reported capability flags per node. */
  private driverListening = new Map<number, { isListening: boolean | null; isFrequentListening: boolean | null }>();
  /** Each sleeping node's declared report interval (v0.73.0), from the
   *  driver's value DB. Cleared with the capability flags it depends on. */
  private driverDeclared = new Map<number, Declared>();
  /** CC instances a user refresh of each node queries (v0.75.0), from the
   *  driver dump: the refresh trial's revisit-condition check. */
  private driverRefreshQueries = new Map<number, number>();
  /** When the driver dropped each node's S2 frames as duplicates (v0.74.0). */
  private dupDrops = new Map<number, number[]>();
  /** The missed-report severity each sleeper last raised (v0.73.4). */
  private sleeperLatch = new Map<number, WatchLatch>();
  /** homeId the driver server reported — cross-checked against HA's. */
  private driverHomeId: number | null = null;
  /** Latched once a driver/HA homeId mismatch is proven (permanent this run —
   *  the driver_ws_url points at a different network; a config fix + restart
   *  clears it). Once set, ALL driver telemetry is rejected. */
  private driverHomeMismatch = false;
  /** M3 engine: learned baselines, dwell state, and the last computed symptoms. */
  private readonly baselines: BaselineStore | null;
  private readonly symptomState: SymptomState = new Map();
  private lastSymptoms: Symptom[] = [];
  /** Nodes missed-replies judged on the tick that produced lastSymptoms (v0.82.0). */
  private missedReplyRatedIds: ReadonlySet<number> = new Set();
  /** The engine's first and last tick since start (v0.82.0 review). */
  private firstEngineAt: number | null = null;
  private lastEngineAt: number | null = null;
  /** The degraded alarm's node-down hold (v0.80.1), judged once per engine
   *  tick, and what it held on the last one. It reads the engine's node-down
   *  dwells (v0.82.0), so a counted node-down stays counted while its dwell
   *  lasts, through ticks its node is off the roster and not judged. */
  private readonly nodeDownHold = createNodeDownHold(() => new Map(nodeDownCarry(this.symptomState).map((d) => [d.nodeId, d.since])));
  private lastNodeDownHeld: number[] = [];
  /** Keys of symptoms already logged, so only NEW ones emit a log line. */
  /** What was last LOGGED about each live symptom (v0.45.0) — a Map, not a Set,
   *  because a Set cannot tell a `watch` that became `crit` from one that never
   *  moved, and cannot name the node when the symptom later clears. */
  private loggedSymptomKeys = new Map<string, LoggedSymptom>();
  /** See unshownSymptoms; `held` by the detector, its node judged. */
  private lastUnshown: { key: string; nodeId: number | null; kind: SymptomKind; held: boolean }[] = [];
  /** M5 outcome LEDGER (learned efficacy vs the no-action control arm). */
  private readonly outcomes: OutcomeStore | null;
  /** Symptom key → first tick it went absent, for the confirmation-window before
   *  an episode is resolved (an improvement must HOLD, not just blink). */
  private readonly pendingResolve = new Map<string, number>();
  /** Closes held because the same symptom's breach is arming again (v0.82.1);
   *  planEpisodeLifecycle owns it, and drops a key whose timer is gone. */
  private readonly closeHeldRearming = new Map<string, number>();
  /** Episode key → the first engine tick nothing judged its symptom (v0.82.0
   *  review); why is read at the frame, `unjudgedWhy`. Kept through the confirmation window that follows an
   *  unjudged span: a symptom absent when it is judged again was last seen
   *  before the span, so that is where its live time ends, and an action sent
   *  since is not what ended it. Dropped when the symptom is live again. */
  private readonly unjudgedSince = new Map<string, number>();
  /** nodeId → the start of each node-down raised before the last engine tick,
   *  as it was served until then (v0.82.0 review), shown or its node off the
   *  roster; and of one that has ended, until auto-ping drops its summons for
   *  the node. See `nodeDownSince`. */
  private readonly endedDownSince = new Map<number, number>();
  /**
   * Nodes owed verification probes, and how many are still owed (v0.36).
   *
   * The learning loop's evidence floor is >=3 fresh readings in each of the
   * before/after windows, while a quiet node's only traffic is the add-on's own
   * 2-hourly liveness probe — so on the live mesh every closed episode scored
   * `unverifiable` and the ledger learned nothing in 39 hours. These requests
   * manufacture the missing observations at exactly the two moments a verdict
   * depends on them, and are drained through the SAME gate ladder as auto-ping
   * (write actions, boot window, rebuild, storm) so nothing here can probe a
   * mesh auto-ping itself would have left alone.
   */
  /** `heldAt` (v0.82.0 review): the first tick the probes were held back for
   *  a node the lane does not probe at all — see VERIFY_HELD_MS. */
  private readonly verifyOwed = new Map<number, { left: number; nextAt: number; confirm?: true; frameAt?: number; heldAt?: number }>();
  /** The round trip each node's last handed-out rtt-degraded confirmation was
   *  asked about (v0.78.0): its time, which the cooldown runs from. */
  private readonly rttConfirmAt = new Map<number, number>();
  /** Each node's newest reading restored at load (v0.78.0): no confirmation
   *  is asked about a round trip from then or before. */
  private readonly restoredUntil = new Map<number, number>();
  /** The dwell start of the last episode opened on each symptom key
   *  (v0.78.0): an episode opened again on the same dwell counts the
   *  open-time confound from its re-open, not from that dwell's start. */
  private readonly episodeDwellStart = new Map<string, number>();
  /** Episode keys whose after-window burst has already been requested (v0.36.3),
   *  so the timed request fires once per confirmation window rather than every
   *  tick from the moment it comes due. */
  private readonly confirmBurstSent = new Map<string, number>();
  /** Per node: was its LAST Alive→Dead crossing on one of our own measurement
   *  probes (v0.72.0)? A probe still unanswered inside ANSWER_GRACE_MS when the
   *  node died. Such a death is not charged to an operator's action. */
  private readonly lastDeathOwnProbe = new Map<number, boolean>();
  /** Per node: learned actions, launch → settle time (Infinity while in
   *  flight), kept an hour past the settle so a later reply can tell it
   *  overlapped them. An episode on the node is held open until they settle. */
  private readonly opsOnNode = new Map<number, Map<number, number>>();
  /** A mesh-wide route rebuild: Infinity while the controller reports one, the
   *  time it ended after, null once that is an hour old (v0.72.0 review). */
  private meshRebuildUntil: number | null = null;
  /** Per node: until when an action whose effect is unknown may still be
   *  acting (third review) — episodes open on the node then are confounded. */
  private readonly maybeUntil = new Map<number, number>();
  /** The owner's pause on every autonomous write (v0.72.0) — see autonomyPause.ts. */
  private readonly autonomy: AutonomyPause;
  private outcomesFlushTimer: ReturnType<typeof setInterval> | null = null;
  private baselineFlushTimer: ReturnType<typeof setInterval> | null = null;
  /** M6 interference view, memoized on the sample cadence (heavy coarse fold),
   *  and the symptom list it was built from: a tick replaces that list. */
  private lastInterference: { at: number; symptoms: Symptom[]; view: InterferenceView } | null = null;
  /** Controller home_id from the last poll — a change means a different Z-Wave
   *  network (stick swap / different NVM backup), so node-keyed caches alias. */
  private lastHomeId: number | null = null;
  /** The refresh trial (v0.75.0), attached by index.ts; null = none. */
  private trial: RefreshTrial | null = null;
  private trialWriteActions = false;
  private trialOperatorBusy: (() => boolean) | null = null;
  /** Latch so the pending-decision announcement is made once, not per poll. */
  private identityAsked = false;
  /** Epoch ms the current rebuild-routes began (null = idle) — set on the
   *  is_rebuilding_routes false→true edge so the UI can show elapsed time. */
  private rebuildStartedAt: number | null = null;
  private ctrlStats: ControllerSnapshot['statistics'] = null;
  /** Battery level (%) per node, from get_states of the *_battery entities. */
  private batteryByNode = new Map<number, number>();
  /** Battery-level sensor entity_id → node id (built with the registry join). */
  private batteryEntityToNode = new Map<string, number>();
  /** node id → its `button.*_ping` entity_id (for the ping action). */
  private pingEntityByNode = new Map<number, string>();
  /** node → the one entity a routed read targets (v0.70.0); see `readEntityOf`. */
  private readEntityByNode = new Map<number, string>();
  /** node id → its `update.*` firmware entity_ids (a node may have >1 target). */
  private updateEntitiesByNode = new Map<number, string[]>();
  /** `update.*` firmware entity_id → node id (for the get_states join). */
  private updateEntityToNode = new Map<string, number>();
  /** Firmware-update status per node, from get_states of the update entities. */
  private firmwareByNode = new Map<number, FirmwareInfo>();
  /** v0.22: LIVE state per entity_id (state string + selected attributes),
   *  seeded from get_states and kept fresh by the state_changed subscription.
   *  Read by entityStates(node) — the DETAIL screen's live entity list. */
  private stateByEntityId = new Map<string, { state: string; attrs: Record<string, unknown> }>();
  /** v0.22: lazy per-node config-parameter cache (zwave_js/get_config_parameters).
   *  Keyed by node id; absent = never requested. A fetch flips it through
   *  loading → ready|error|unsupported so the DETAIL screen can show progress. */
  private configByNode = new Map<number, ConfigParamsResult>();
  /** v0.22: epoch ms of the last config-param fetch attempt per node — throttles
   *  error retries so a Detail screen that re-requests every frame can't hammer. */
  private configFetchAt = new Map<number, number>();
  /** Epoch ms of the last statistics event of the feed set (node or
   *  controller) — freeze/health probe. Not a replay, nor an event of a feed
   *  a node's own re-subscribe or the retry made (v0.79.6, NodeSubRun). */
  private lastStatsAt: number | null = null;
  /** The statistics subscriptions this connection owns (v0.65.0), retained so
   *  they can be RELEASED and rebuilt without tearing down the socket: the
   *  controller and activity feeds' (the nodes' are in nodeFeedSubs, v0.79.6). */
  private ownedStatsSubs: HaSubscription[] = [];
  /** The activity feeds the feed set on this connection was left without
   *  (v0.79.7): a subscribe that failed (no answer within the client's
   *  timeout, a connection down or closed under it, or an error answer) while
   *  the rest of the rebuild stood, and with the connection down, the feeds
   *  after it, not tried (v0.79.7 review). Through
   *  v0.79.6 nothing made them before the next rebuild (a reconnect, the
   *  self-heal or a re-arm), and a failed state_changed subscribe skipped the
   *  notification one. Set by each rebuild that keeps its feeds; emptied by
   *  retryActivityFeeds as it makes them. */
  private activityOwed = new Set<ActivityFeed>();
  /** The host's uptime at the last attempt at the activity feeds (v0.79.7). */
  private activityTriedAt = 0;
  /** A retry of the activity feeds is out (v0.79.7): one at a time. */
  private activityRetryBusy = false;
  /** A zwave_js config-entry reload was seen; re-arm the feeds once the roster
   *  poll succeeds again (v0.65.0). Consumed INSIDE `rearmStatsFeeds`, past the
   *  throttle — clearing it at the call site swallowed a second reload that
   *  arrived inside the window, leaving those feeds orphaned with nothing
   *  scheduled to repair them (v0.65.0 review). */
  private entryReloadSeen = false;
  /** …and WHEN it was seen. A config-entry reload is the teardown half of a
   *  driver restart, and it is observable on the HA socket even when the
   *  driver-WS link is down — which is exactly when the driver-WS handshake
   *  stamp is missing (v0.65.0 review). Bounded by construction: auto-ping
   *  compares a node's `lastSeen` against this stamp, so a stale one matches
   *  nothing and expires on its own. */
  private entryReloadAt: number | null = null;
  private lastFeedRearmAt = 0;
  /** A rebuild is running right now (v0.65.0 review). `statsSubscribed` says
   *  "this connection HAS a feed set"; this says "a run is building one".
   *
   *  `connEpoch` cannot tell two runs on ONE connection apart — both capture the
   *  same epoch, so `superseded()` is false for both and neither stands down,
   *  which is how the re-arm reproduced the v0.26 double subscribe. Set and
   *  cleared in a `finally` around a body whose every await is bounded by the WS
   *  client's 10 s command timeout, so it cannot stick. Cleared only by the
   *  newest run (`rebuildRun`, v0.79.6 review): a run a reconnect superseded
   *  can stand down while the new connection's run is still building. Before,
   *  its `finally` cleared it there too, which let a node's re-subscribe or
   *  the retry run beside that run and keep handles in the map the run then
   *  replaced, where nothing released them. */
  private rebuildInFlight = false;
  /** The newest rebuild's number (v0.79.6 review): see rebuildInFlight. */
  private rebuildRun = 0;
  /** A (re)subscribe REPLAYS every node's snapshot, so events inside this
   *  window prove nothing about the feed being alive (v0.67.0). */
  private statsReplayUntil = 0;
  /** When the driver-WS link last completed its version handshake (v0.65.0):
   *  a driver (re)start, but also this process's own first connection and a
   *  reconnect after our own liveness teardown, which are not (v0.79.3). */
  private driverWsConnAt: number | null = null;
  /** The newest driver restart seen over the link (v0.79.3): the server ended
   *  a handshaken link at `from` and handshook again at `to` — in this run, or
   *  (v0.79.5) the previous run saw the end and this run the handshake. */
  private driverRestart: DriverStart | null = null;
  /** A driver restart the previous run of this add-on saw on this boot. */
  private carriedDriverStart: DriverStart | null = null;
  /** The engine has taken the evidence store's restored carry (v0.79.3). */
  private carryTaken = false;
  /** What a crash or power cut must not lose, as last saved (v0.79.3): a
   *  change saves the evidence store at once, at most once a minute, except
   *  that the first tick's write-out of a restored carry does not start the
   *  minute (v0.79.5). The minute is the host's uptime (v0.79.5), which a
   *  wall-clock step does not move (inferred: os.uptime() reads /proc/uptime
   *  on Linux), so `promptSavedAt` is an uptime reading. */
  private promptSavedKey = promptCarryKey([], null);
  private promptSavedAt = -Infinity;
  private readonly uptimeMs: () => number;
  /** Node status from the previous poll — diffed to log alive/dead/wake events. */
  private prevStatus = new Map<number, NodeStatus>();
  /** Node name as the roster last listed it (v0.82.0 review), kept as long as
   *  `prevStatus` is. See `nodeName`. */
  private readonly rosterName = new Map<number, string>();
  /** Event + command log ring (newest first), consumed by the Log screen. */
  private logRing: LogEvent[] = [];
  /** Monotonic event-id source (see pushEvent). Session-scoped; resets on boot. */
  private logSeq = 0;
  /** True once statistics subscriptions are live on the CURRENT connection. */
  private statsSubscribed = false;
  /** Monotonic connection epoch (v0.26). Bumped on every onReady; a
   *  subscribeStatistics run that AWAITS across a reconnect checks this before
   *  landing its activity subscription, so a run spanning the reconnect does
   *  not double-subscribe the state_changed feed on the new socket (which
   *  duplicated every activity-log row until the next disconnect). */
  private connEpoch = 0;

  private lastNodes: NodeSnapshot[] = [];
  private lastController: ControllerSnapshot | null = null;
  private isReady = false;
  private lastErr: string | null = null;

  private started = false;
  private stopped = false;
  private errStreak = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: ZwaveDataOptions) {
    this.client = opts.client;
    this.refreshMs = opts.refreshMs ?? Number(process.env.REFRESH_INTERVAL_MS ?? 2000);
    this.evictAfterMs = opts.evictAfterMs ?? ROSTER_DEPART_MS;
    this.routePollMs = opts.routePollMs ?? Number(process.env.ROUTE_POLL_INTERVAL_MS ?? 10_000);
    this.log = opts.log ?? (() => {});
    // Transitions go to BOTH sinks at WARN: the add-on log and the Log screen.
    const pauseLog: LogSink = Object.assign((m: string) => this.log(m), {
      warn: (m: string) => { (this.log.warn ?? this.log)(m); this.pushEvent('engine', 'warn', 'system', null, m); },
      error: (m: string) => { (this.log.error ?? this.log)(m); this.pushEvent('engine', 'error', 'system', null, m); },
    });
    this.autonomy = createAutonomyPause({
      path: (opts.autonomyPath ?? process.env.AUTONOMY_PATH) || null,
      log: pauseLog,
      // Nothing is owed from a paused period: a burst requested before the
      // pause would otherwise drain the moment it lifts, against episodes whose
      // windows it no longer fits.
      onChange: (st) => { if (st) this.verifyOwed.clear(); },
    });
    this.autonomy.load();
    const seed = opts.entryId ?? process.env.ZWAVE_ENTRY_ID ?? '';
    this.entrySeeded = seed !== '';
    this.entryId = this.entrySeeded ? seed : null;

    // Persistent sparkline history: seed the in-memory rings from the last
    // on-disk snapshot so a restart isn't visually empty. Disabled (null) in
    // dev/test where no path is configured.
    const histPath = (opts.historyPath ?? process.env.HISTORY_PATH) || null;
    // A garbage HISTORY_FLUSH_MS must fall back to the default, not NaN (which
    // would silently disable the periodic flush via the `> 0` guard in start()).
    // 30 s → 120 s in v0.26: with the dirty gate below, the old cadence was
    // ~2 880 unconditional ~75 KB writes/day (~215 MB) to /data — real wear on
    // an SD-card host — for a display ring where 2-minute persistence lag is
    // invisible (the ring only matters across a restart).
    const flushMs = opts.historyFlushMs ?? Number(process.env.HISTORY_FLUSH_MS ?? 120_000);
    this.historyFlushMs = Number.isFinite(flushMs) ? flushMs : 120_000;
    this.historyStore = histPath
      ? createHistoryStore({ path: histPath, maxSamples: HIST_MAX, log: this.log })
      : null;
    if (this.historyStore) {
      for (const [id, h] of this.historyStore.load()) {
        this.histByNode.set(id, { rssi: h.rssi, rtt: h.rtt });
        if (h.crssi.length || h.crtt.length) this.histLongByNode.set(id, { rssi: h.crssi, rtt: h.crtt });
      }
    }

    // M2 evidence store: the symptom engine's persistent per-node time series.
    // Sampled on its own cadence (default = the route-poll cadence) from the
    // latest cached stats, so windows are regular even though the driver pushes
    // statistics event-driven. load() restores prior samples; the in-memory
    // counter baselines re-establish on the first post-restart sample per node.
    const evPath = (opts.evidencePath ?? process.env.EVIDENCE_PATH) || null;
    const evSample = opts.evidenceSampleMs ?? Number(process.env.EVIDENCE_SAMPLE_MS ?? this.routePollMs);
    this.evidenceSampleMs = Number.isFinite(evSample) && evSample > 0 ? evSample : this.routePollMs;
    // Flush is dirty-flagged in the store; 5 min default bounds crash loss to a
    // few samples without grinding SD cards with full-file rewrites (DR).
    // 5 min → 15 min in v0.26: the store's save() is already dirty-gated, but
    // a live mesh records samples every ~30 s so it was effectively always
    // dirty — a multi-MB synchronous stringify + write 288×/day (~600-900 MB).
    // At 15 min the loss window is still small (the fine ring is display +
    // recent-window evidence; baselines/outcomes flush separately) and /data
    // writes drop by ~3×. Shutdown still flushes unconditionally.
    const evFlush = opts.evidenceFlushMs ?? Number(process.env.EVIDENCE_FLUSH_MS ?? 900_000);
    this.evidenceFlushMs = Number.isFinite(evFlush) ? evFlush : 900_000;
    this.uptimeMs = opts.uptimeMs ?? (() => osUptime() * 1000);
    this.evidenceStore = evPath
      ? createEvidenceStore({
          path: evPath, cadenceMs: this.evidenceSampleMs, log: this.log, bootGraceMs: opts.evidenceBootGraceMs,
          ...(opts.uptimeMs ? { uptimeMs: opts.uptimeMs } : {}),
          // v0.79.3: node-down dwells and the newest known driver restart
          // outlive this process, so a restart neither withdraws a raised
          // node-down nor reads as a driver start. Once the engine has taken
          // the carry, a dwell still on its 5-minute dwell is written by the
          // shutdown save only (v0.79.5; stop() sets `stopped` before it
          // saves): a copy a save wrote while the engine ran could outlive the
          // dwell, and a crash restart brought it back. So do the devices that
          // counted in a repeater's shown cluster (v0.82.2), at every save: one
          // that went slow hours after the others would not count in it on the
          // next run.
          carry: () => ({ homeId: this.lastHomeId, nodeDown: nodeDownCarry(this.symptomState, this.stopped), shared: sharedFaultCarry(this.symptomState), driverStart: this.newestDriverRestart(), driverDrop: this.driverWs?.peerClosedAt() ?? null }),
        })
      : null;
    const restored = this.evidenceStore?.load();
    // The ring is restored across an add-on restart and the confirmation
    // cooldown is not (v0.78.0 review): a round trip restored from before this
    // start may already have had its probe, so it gets no other.
    for (const [id, samples] of restored ?? []) {
      const last = samples.at(-1)?.t;
      if (last != null) this.restoredUntil.set(id, last);
    }
    // M3 engine: per-node learned baselines (persisted; boot-grace KEEPS them).
    const blPath = (opts.baselinesPath ?? process.env.BASELINES_PATH) || null;
    this.baselines = blPath ? createBaselineStore({ path: blPath, log: this.log }) : null;
    this.baselines?.load();
    this.log(`M3 engine: ${this.baselines ? 'baselines enabled' : 'baselines disabled (no BASELINES_PATH)'}`);
    // M5 outcome ledger — only meaningful when the engine (baselines+evidence)
    // runs, so gate it on the same substrate. Persists if OUTCOMES_PATH is set,
    // else in-memory (re-learns after a restart — honest, not a fault).
    const ocPath = (opts.outcomesPath ?? process.env.OUTCOMES_PATH) || undefined;
    this.outcomes = this.baselines ? createOutcomeStore({ path: ocPath, log: this.log }) : null;
    this.outcomes?.load();
    // A ledger from before v0.64.6 has its transient/undersampled split discarded
    // (outcomes.loadJSON). Say so where an operator looks, not only on stdout —
    // the ENGINE and REMEDY rows would otherwise just vanish.
    const ocNotice = this.outcomes?.takeLoadNotice?.() ?? null;
    if (ocNotice) this.pushEvent('engine', 'info', 'system', null, ocNotice);
    this.log(`M5 engine: ${this.outcomes ? `outcome learning enabled${ocPath ? ' (persisted)' : ' (in-memory)'}` : 'outcome learning off (no baselines)'}`);
    // v0.13: READ-ONLY driver-WS telemetry client (DESIGN §2.1). Dormant-not-
    // fatal by construction; its feeds are guarded by the homeId cross-check
    // (a misconfigured URL pointing at a DIFFERENT network's server must never
    // pollute this network's evidence).
    const driverUrl = (opts.driverWsUrl ?? process.env.DRIVER_WS_URL ?? '').trim() || null;
    // v0.79.5: a link the server ended that the previous run on this boot saw
    // no handshake after, with the add-on down only briefly since: the client
    // starts as if it had seen the close, so its first handshake is read as the
    // driver start it is (onHomeId below).
    const carriedDrop = driverUrl ? this.evidenceStore?.carriedDriverDrop() ?? null : null;
    if (carriedDrop != null) this.log(`driver-ws: a link the server ended ${Math.max(0, Math.round((Date.now() - carriedDrop) / 1000))}s ago had not come back when this add-on stopped — its next handshake is read as a driver start for the node-down start window`);
    this.driverWs = driverUrl
      ? createDriverWsClient({
          url: driverUrl,
          log: this.log,
          peerClosedAt: carriedDrop,
          ...(opts.driverWsLivenessMs != null ? { livenessMs: opts.driverWsLivenessMs } : {}),
          callbacks: {
            onDriverLog: opts.onDriverLog,
            onDriverLogGap: opts.onDriverLogGap,
            onHomeId: (id, link) => {
              this.driverHomeId = id;
              // A handshake means a NEW connection to the driver. After a driver
              // restart the driver pings the mesh as it comes up, and auto-ping
              // must not read those answers as the nodes' own voices (v0.65.0);
              // after this add-on's own start it does not, but a stamp there
              // withholds nothing (the boot window has sent no probe yet).
              const at = Date.now();
              this.driverWsConnAt = at;
              // Only a link this add-on did not end itself shows the driver went
              // away and came back (v0.79.3): its own first handshake does not,
              // unless the previous run saw the server end the link and stopped
              // before it came back (v0.79.5, the client's peerClosedAt seed).
              if (link?.peerClosedAt != null) {
                this.driverRestart = { from: link.peerClosedAt, to: at };
                this.log(`driver-ws: the link ended ${Math.max(0, Math.round((at - link.peerClosedAt) / 1000))}s ago, not by this add-on, and is back — a driver start for the node-down start window`);
              }
            },
            onBgRssi: (channels, at) => {
              if (!this.driverHomeOk()) return;
              this.driverBgRssi = { channels, at };
            },
            onControllerStatus: (status, at) => {
              if (!this.driverHomeOk()) return;
              this.sayController(this.ctrlStatus.note(status, at));
            },
            onNodeLastSeen: (nodeId, seen) => {
              if (!this.driverHomeOk()) return;
              const prev = this.driverLastSeen.get(nodeId);
              if (prev == null || seen > prev) this.driverLastSeen.set(nodeId, seen);
            },
            onNodeFlags: (nodeId, flags) => {
              if (!this.driverHomeOk()) return;
              this.driverListening.set(nodeId, flags);
            },
            onDuplicateDrop: (nodeId) => {
              if (!this.driverHomeOk()) return;
              this.dupDrops.set(nodeId, noteDrop(this.dupDrops.get(nodeId) ?? [], Date.now()));
            },
            onNodeDeclared: (nodeId, declared) => {
              if (!this.driverHomeOk()) return;
              this.driverDeclared.set(nodeId, declared);
            },
            onNodeRefreshQueries: (nodeId, queries) => {
              if (!this.driverHomeOk()) return;
              if (queries == null) this.driverRefreshQueries.delete(nodeId);
              else this.driverRefreshQueries.set(nodeId, queries);
            },
            onS2Resync: (nodeId) => {
              // S2 SPAN-resync log event (v0.26). Same event-accumulator
              // discipline as flaps: count now, drain into the next evidence
              // sample. No log-ring entry here — the matured s2-desync symptom
              // is the honest, throttled surface for the operator.
              if (!this.driverHomeOk()) return;
              this.s2Accum.set(nodeId, (this.s2Accum.get(nodeId) ?? 0) + 1);
            },
          },
        })
      : null;
  }

  /** Combine the fine + coarse rings into the store's two-tier shape. */
  private buildHistoryMap(): HistoryMap {
    const m: HistoryMap = new Map();
    const ids = new Set<number>([...this.histByNode.keys(), ...this.histLongByNode.keys()]);
    for (const id of ids) {
      const fine = this.histByNode.get(id) ?? { rssi: [], rtt: [] };
      const coarse = this.histLongByNode.get(id) ?? { rssi: [], rtt: [] };
      m.set(id, { rssi: fine.rssi, rtt: fine.rtt, crssi: coarse.rssi, crtt: coarse.rtt });
    }
    return m;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    // Every (re)authentication reloads the registry join (an HA Core restart
    // can rename/re-area devices) and re-establishes the statistics
    // subscriptions (they are per-connection and die when the socket closes).
    this.client.onReady(() => {
      this.registriesLoaded = false;
      this.statsSubscribed = false;
      // A reconnect's own load can run before Home Assistant has set zwave_js
      // up again (v0.79.5): the poll that succeeds after it asks for one more
      // (refresh). The first connection is not a reconnect.
      if (this.connEpoch > 0) this.reconnects += 1;
      this.connEpoch += 1;
      this.autonomy.newConnection();
      void this.subscribeStatistics();
    });
    void this.tick();

    // Periodically flush the sparkline rings to /data so a restart is seamless.
    // `.unref()` keeps this timer from holding the event loop open at shutdown.
    if (this.historyStore && !this.flushTimer && this.historyFlushMs > 0) {
      this.flushTimer = setInterval(() => {
        // Dirty gate (v0.26): a quiet mesh (or a lost HA connection) pushes no
        // samples — rewriting an identical file every tick was pure SD wear.
        if (!this.histDirty) return;
        this.histDirty = false;
        this.historyStore!.save(this.buildHistoryMap());
      }, this.historyFlushMs);
      this.flushTimer.unref?.();
    }

    // Coarse downsampler: once a minute, fold each node's interval mean into its
    // long-horizon ring. Always runs (in-memory even without a store) so the
    // Detail long-trend sparkline works regardless of persistence.
    if (!this.coarseTimer) {
      this.coarseTimer = setInterval(() => this.rollCoarse(), COARSE_INTERVAL_MS);
      this.coarseTimer.unref?.();
    }

    // Slow-moving entity states (battery %, firmware-update availability) are
    // NOT delivered by the live state_changed path for every integration and
    // were previously read only on (re)subscribe — frozen on a stable
    // connection (v0.26 assessment fix). 10 min is generous for signals that
    // move on the scale of weeks.
    if (!this.entityRefreshTimer) {
      this.entityRefreshTimer = setInterval(() => {
        if (this.statsSubscribed) void this.fetchEntityStates();
      }, ENTITY_REFRESH_MS);
      this.entityRefreshTimer.unref?.();
    }

    // M2 evidence: sample every node with cached stats on a regular cadence, and
    // periodically flush the store to /data. Both timers `.unref()` so they never
    // hold the event loop open at shutdown.
    this.driverWs?.start();
    if (this.baselines && !this.baselineFlushTimer) {
      this.baselineFlushTimer = setInterval(() => this.baselines!.save(), 5 * 60_000);
      this.baselineFlushTimer.unref?.();
    }
    if (this.outcomes && !this.outcomesFlushTimer) {
      this.outcomesFlushTimer = setInterval(() => this.outcomes!.save(), 5 * 60_000);
      this.outcomesFlushTimer.unref?.();
    }
    if (this.evidenceStore) {
      if (!this.evidenceSampleTimer && this.evidenceSampleMs > 0) {
        this.evidenceSampleTimer = setInterval(() => this.sampleEvidence(), this.evidenceSampleMs);
        this.evidenceSampleTimer.unref?.();
      }
      if (!this.evidenceFlushTimer && this.evidenceFlushMs > 0) {
        this.evidenceFlushTimer = setInterval(() => this.evidenceStore!.save(), this.evidenceFlushMs);
        this.evidenceFlushTimer.unref?.();
      }
    }
  }

  /**
   * Record one evidence sample per node that has reported statistics, from the
   * latest cached NodeStats and the authoritative roster status.
   *
   * DISCIPLINES (DESIGN §3.1, from the design review):
   *  - WEDGE GUARD: when the roster feed itself is stale (no successful poll
   *    within ~2× refreshMs) the whole tick is SKIPPED — a gap in the ring is
   *    honest; re-recording stale caches under fresh timestamps fabricates
   *    healthy-looking windows.
   *  - FRESHNESS: `fresh` is true iff the node was HEARD since the previous
   *    sample (the arrival stamp advanced — it moves only on commands TX, RX or
   *    dropped-RX, see onNodeStats) and a counter moved. rssi/rtt are driver EMAs — re-sampling
   *    them without a new event is pseudo-replication, which downstream
   *    collapses MAD to 0. Baselines must ingest fresh samples only.
   *  - FLAPS/ROUTE CHANGES are drained from EVENT-driven accumulators — the
   *    status column in the sample is dwell context only; sub-window Alive↔Dead
   *    flaps are invisible to level-sampling by construction.
   *  - COVERAGE: every roster node is registered (even before its first stats
   *    event) so "no evidence rows" is distinguishable from "node unknown".
   */
  /**
   * May driver-WS telemetry be applied? Only when the driver server's homeId
   * matches HA's. We are OPTIMISTIC while either side is still unknown (the
   * driver's fast state dump often lands before HA's first network_status
   * poll), so data admitted during that startup window must be PURGED the
   * moment a mismatch becomes provable — otherwise a driver_ws_url pointing at
   * a DIFFERENT Z-Wave network would leave that network's lastSeen/isListening
   * aliased under this network's node ids for the life of the process (v0.13
   * review, high). On first mismatch we also QUIESCE the client so it stops
   * parsing the foreign event stream entirely.
   */
  private driverHomeOk(): boolean {
    const g = driverHomeGuard(this.driverHomeId, this.lastHomeId, this.driverHomeMismatch);
    if (g.newlyMismatched) {
      // First provable mismatch: the URL is misconfigured. Latch it, scrub every
      // datum admitted during the optimistic acceptance window, and stop the
      // client so it stops parsing the foreign network's event stream.
      this.driverHomeMismatch = true;
      this.driverBgRssi = null;
      this.driverLastSeen.clear();
      this.driverListening.clear();
      this.driverDeclared.clear();
      this.driverRefreshQueries.clear();
      this.sleeperLatch.clear();
      this.dupDrops.clear();
      this.driverWs?.stop();
      this.log(`driver-ws: server homeId ${this.driverHomeId} ≠ HA homeId ${this.lastHomeId} — telemetry PURGED + client stopped (check driver_ws_url)`);
    }
    return g.ok;
  }

  /** Driver-WS status line for logs/diagnostics (never payload data). */
  driverWsStatus(): string {
    return this.driverWs?.status() ?? 'disabled (no driver_ws_url)';
  }

  /** The driver-WS lifecycle as a STATE, not prose (v0.43.0).
   *
   *  A screen must not classify this link's health by pattern-matching the
   *  human sentence: `'not started'` and every backoff line (`${reason} —
   *  retry in Ns (attempt N)`) contain none of the words a naive regex looks
   *  for, so all of them read as healthy. The client has carried a proper
   *  enum since it shipped; publish that and let the prose stay prose. */
  /** One sleeping node's missed-report watch status (v0.73.0). */
  private sleeperWatchFor(node: NodeSnapshot, now: number): SleeperWatch | null {
    // The watch hears through the driver link, so the driver's own lastSeen
    // counts even where HA has no statistics for the node yet — the merged
    // stats drop it in that case.
    const drv = this.driverHomeOk() ? this.driverLastSeen.get(node.nodeId) ?? null : null;
    const ha = node.stats?.lastSeen ?? null;
    const seen = drv == null ? ha : ha == null ? drv : Math.max(ha, drv);
    const w = sleeperWatch({
      node: seen === ha ? node : { ...node, stats: { ...node.stats, lastSeen: seen } },
      declared: this.driverDeclared.get(node.nodeId) ?? null,
      linkLive: this.driverWs?.state() === 'live' && this.driverHomeOk(),
      lastRfOnAt: this.driverWs?.lastRfOnAt() ?? null,
      rfWatchSince: this.driverWs?.rfWatchSince() ?? null,
      now,
    });
    if (w == null) { this.sleeperLatch.delete(node.nodeId); return null; }
    const l = latchWatch(w, seen, this.sleeperLatch.get(node.nodeId));
    if (l.next) this.sleeperLatch.set(node.nodeId, l.next); else this.sleeperLatch.delete(node.nodeId);
    return l.w;
  }

  /** A node's duplicate-frame bursts in the last 24 h (v0.74.0). */
  duplicateBursts(nodeId: number, now: number = Date.now()): Burst[] {
    return burstsOf(this.dupDrops.get(nodeId) ?? [], now);
  }

  /** Every sleeping node's missed-report watch status (v0.73.0). */
  sleeperWatches(now: number = Date.now()): SleeperWatch[] {
    return this.lastNodes.map((n) => this.sleeperWatchFor(n, now)).filter((w): w is SleeperWatch => w != null);
  }

  driverWsState(): DriverWsState {
    return this.driverWs?.state() ?? 'disabled';
  }

  /** WHY the S2 log lane is dark (v0.62.0). No driver client — an install that
   *  opted out — is null, so it is never nagged about a lane it never had. */
  s2LaneFault(): S2LaneFault | null {
    return this.driverWs?.s2LaneFault() ?? null;
  }

  s2LaneResumeAt(): number | null {
    return this.driverWs?.s2LaneResumeAt() ?? null;
  }

  driverLogWatch(): DriverLogWatch | null {
    return this.driverWs?.logWatch() ?? null;
  }

  private sampleEvidence(): void {
    // Before the stale-cache guard below: a held route change is a log line,
    // not evidence, and is due whether or not this tick samples.
    this.flushRouteLog(Date.now());
    this.sayController(this.ctrlStatus.tick(Date.now(), this.driverWs?.state() === 'live'));
    if (!this.evidenceStore) return;
    const now = Date.now();
    // Wedge guard: don't synthesize samples out of a stale cache.
    if (this.lastOkAt == null || now - this.lastOkAt > Math.max(2 * this.refreshMs, 10_000)) return;
    for (const n of this.lastNodes) {
      this.evidenceStore.registerNode(n.nodeId, now);
      const stats = this.statsByNode.get(n.nodeId);
      // A node with NO cached stats yet cannot produce a sample (fabricating
      // zero counters would poison the delta guards). Its flap/route events
      // stay accumulated and drain into its FIRST real sample — attributed to
      // a longer-than-usual window, whose length is visible via the t gap.
      if (!stats) continue;
      // SETTLE (v0.64.6 review). zwave-js throttles statistics to one event per
      // 250 ms and emits the FIRST change at once, and it increments commandsTX
      // before it rewrites the route statistics the transmission produced
      // (Driver.ts handleSerialAPICommandResult). So the counter can arrive in a
      // leading event while the new rate follows in a trailing one, and a
      // sample between them reads the PREVIOUS frame's rate as this
      // transmission's — which the rate run counts. A node whose latest event is
      // younger than that window is sampled on the next tick instead; its
      // counter deltas carry into that sample. At most one tick in a row, so a
      // node that talks continuously cannot starve its own evidence.
      const arrived = this.statsArrivedAt.get(n.nodeId);
      if (arrived != null && now - arrived < STATS_SETTLE_MS && !this.sampleDeferred.has(n.nodeId)) {
        this.sampleDeferred.add(n.nodeId);
        continue;
      }
      this.sampleDeferred.delete(n.nodeId);
      const prev = this.prevSampleSig.get(n.nodeId);
      const fresh = isFreshSample(prev, stats);
      this.prevSampleSig.set(n.nodeId, {
        seen: stats.lastSeen ?? 0, tx: stats.commandsTX, rx: stats.commandsRX,
        to: stats.timeoutResponse, dr: stats.commandsDroppedTX, t: now,
      });
      const flaps = this.flapAccum.get(n.nodeId) ?? 0;
      // Carried for the confound guard below (v0.40.2): the guard LEVEL-samples
      // status, so a Dead excursion that opens and closes between two samples is
      // invisible to it — while this event-driven counter saw it. Same argument
      // the evidence tier already makes for flaps generally.
      if (flaps > 0) this.flapsThisTick.set(n.nodeId, flaps);
      const routeChanges = this.routeChangeAccum.get(n.nodeId) ?? 0;
      // null unless the S2 log lane was watched without a break since before
      // this sample's window began — "switched off" must not read as "no
      // resyncs" (v0.26 review), and a window dark for part of it is not a
      // count (v0.76.0: a storm pause, a silence, a reconnect, a stretch below
      // info, a node-filter change). Null too for a node the driver log's node
      // filter leaves out: it logs nothing. Same
      // honest-unknown rule the driver-WS noise floor uses two blocks below.
      const filter = this.driverWs?.logNodeFilter() ?? null;
      const s2Resyncs = s2WindowKnown(this.driverWs?.s2WatchSince() ?? null, prev?.t ?? null) && (filter == null || filter.has(n.nodeId))
        ? (this.s2Accum.get(n.nodeId) ?? 0) : null;
      this.flapAccum.delete(n.nodeId);
      this.routeChangeAccum.delete(n.nodeId);
      this.s2Accum.delete(n.nodeId);
      // Driver-WS telemetry (v0.13): the REAL last-communication time and the
      // listening/FLiRS capability — null when the client is absent/dormant.
      const drvSeen = this.driverLastSeen.get(n.nodeId) ?? null;
      const drvFlags = this.driverListening.get(n.nodeId);
      this.evidenceStore.record(
        n.nodeId, stats, n.status,
        { flaps, routeChanges, s2Resyncs, fresh, lastSeen: drvSeen, isListening: drvFlags?.isListening ?? null, isFrequentListening: drvFlags?.isFrequentListening ?? null },
        now,
      );
    }
    // Controller serial-link sample through the same delta guards, carrying the
    // driver-WS noise floor when it is FRESH (driver auto-polls ~30s on idle;
    // a stale reading is recorded as null, not re-used — honest unknown).
    if (this.ctrlStats) {
      const ctrlFresh = this.ctrlStats !== this.prevCtrlStatsRef;
      this.prevCtrlStatsRef = this.ctrlStats;
      const bg =
        this.driverBgRssi && now - this.driverBgRssi.at <= 90_000 && this.driverHomeOk()
          ? this.driverBgRssi.channels
          : null;
      this.evidenceStore.recordController(this.ctrlStats, ctrlFresh, now, bg);
    }
    this.runEngine(now);
  }

  /**
   * M3 engine tick: detect symptoms from the current evidence + baselines, log
   * newly-appeared ones to the Activity Log, then fold the just-recorded samples
   * into the baselines — QUARANTINING nodes that currently have a symptom so the
   * baseline never chases the pathology (DESIGN §3.2/§3.3).
   */
  private runEngine(now: number): void {
    if (!this.evidenceStore || !this.baselines) return;
    const ev = this.evidenceStore;
    const bl = this.baselines;
    // One slow round trip the detector wants a second look at, and every node
    // whose RTT average is over the line (v0.78.0).
    const suspects = new Map<number, { t: number; raw: number | null }>();
    const rttOver = new Set<number>();
    // Matured held keys the detector dropped this tick with no verdict, neither
    // seen to end nor shown again (heldExpired, v0.82.0 review).
    const expired = new Set<string>();
    // Shown keys another kind on the same node took over this tick (v0.82.0 review).
    const handed = new Map<string, SymptomKind>();
    const mrRated = new Set<number>();
    // The tick that takes a restored carry (v0.79.5): its write-out does not start the prompt save's minute.
    let tookCarry = false;
    // v0.79.3: on the first tick — after the home id was bound, so another
    // network's carry is already gone — take what the previous run carried.
    if (!this.carryTaken) {
      this.carryTaken = true;
      const carry = ev.takeCarry();
      if (carry) {
        tookCarry = true;
        this.carriedDriverStart = carry.driverStart;
        const onRoster = new Set(this.lastNodes.map((n) => n.nodeId));
        // As written to disk, off-roster entries included: one dropped on this
        // tick is a change, and is saved below. So is a dwell still waiting,
        // which, once the engine has taken the carry, only the shutdown save
        // writes (v0.79.5): the first tick's save takes it off the disk, so a
        // crash after it cannot bring it back.
        this.promptSavedKey = promptCarryKey(carry.nodeDown, carry.driverStart);
        seedSharedFaults(this.symptomState, carry.shared ?? [], (id) => onRoster.has(id));
        const n = seedNodeDown(this.symptomState, carry.nodeDown, (id) => onRoster.has(id), now);
        if (n > 0) {
          const raised = carry.nodeDown.filter((d) => d.latched && onRoster.has(d.nodeId)).length;
          this.log(`node-down: carried ${n} dwell(s) across the restart (${raised} already raised) — each is read again on this tick`);
        }
      }
    }
    // The raised node-downs as `nodeDownSince` served them until this tick. Read
    // from the dwells, not from the symptoms shown (v0.82.0 review): one whose
    // node is off the roster is kept, not shown. An ended one's date is kept
    // while auto-ping still holds the summons, not for one engine tick: the
    // engine ticks every 10 s by default and auto-ping every 60, so the date
    // moved from the second engine tick to the end of the summons.
    const summoned = new Set((this.autoPingState()?.nodes ?? []).filter((n) => n.gaveUp || n.launchGaveUp).map((n) => n.nodeId));
    for (const id of this.endedDownSince.keys()) if (!summoned.has(id)) this.endedDownSince.delete(id);
    for (const [k, e] of this.symptomState) {
      if (e.latched === true && k.endsWith(':node-down')) this.endedDownSince.set(Number(k.slice(0, k.indexOf(':'))), e.handedSince ?? e.since);
    }
    const symptoms = detectSymptoms(
      {
        now,
        nodes: this.lastNodes,
        controller: this.lastController,
        baselines: bl,
        latest: (id) => { const r = ev.forNode(id); return r.length ? r[r.length - 1] : undefined; },
        recent: (id) => ev.forNode(id),
        controllerSamples: () => ev.controllerSamples(),
        coverage: (id) => ev.coverage(id),
        rateRun: (id) => ev.rateRun(id),
        rttSeed: (id) => ev.rttSeed(id),
        rttConfirmable: (n) => this.rttConfirmable(n),
        rttSuspect: (id, f) => { suspects.set(id, f); },
        rttOverLine: (id) => { rttOver.add(id); },
        missedReplyRated: (id) => { mrRated.add(id); },
        heldExpired: (k) => { expired.add(k); },
        handedOver: (k, to) => { handed.set(k, to); },
        // The CONFIGURED sweep cadence (v0.63.0) — quiet-node's dwell derives
        // from it rather than from the default its constant was written
        // against. 0/absent when the sweep is off, which floors the dwell at
        // the old constant.
        sweepMs: this.autoPingSnapshotFn?.()?.config.staleMs || undefined,
        // v0.79.2: our own routed read's failover is a route change too, and a
        // FLiRS node read Dead at a known driver start dwells longer (v0.79.3:
        // known starts only — never this add-on's own).
        ownRerouteAt: (id) => this.measurementRerouteAt.get(id) ?? null,
        // v0.80.3: when our sweep or verification probe last left for the node,
        // so an answer the driver counted no transmission for can be told
        // apart from the node's own report.
        measuredProbeAt: (id) => this.lastProbeAt.get(id) ?? null,
        probeAnswerSpanMs: this.probeSettleSpanMs(),
        driverStarts: this.driverStarts(now),
        recordingSince: () => ev.recordingSince(),
        sleeperWatch: (n) => this.sleeperWatchFor(n, now),
        duplicateBursts: (id) => this.duplicateBursts(id, now),
        // v0.82.0: missed-replies judges the last 24 h of the coarse tier.
        coarse: (id) => this.coarseOf(id),
      },
      this.symptomState,
    );
    this.lastSymptoms = symptoms;
    this.missedReplyRatedIds = mrRated;
    this.firstEngineAt ??= now;
    this.lastEngineAt = now;
    this.lastNodeDownHeld = this.nodeDownHold.judge(symptoms, this.autoPingState(), now);
    // v0.79.3: a raised node-down, a start death or a driver restart seen —
    // what a crash restart or a power cut must not lose — reaches disk within
    // a minute, not at the next 15-minute flush. A node-down still on its
    // 5-minute dwell is not written while the engine runs (v0.79.5, the carry
    // getter): after a crash it starts again at the next reading. The spacing
    // keeps a flapping node from rewriting the store every tick. It is
    // measured on the host's uptime (v0.79.5): on the wall clock, a step back
    // of X right after a save held the next one off for X + 60 s.
    const promptKey = promptCarryKey(nodeDownCarry(this.symptomState, false), this.newestDriverRestart());
    const upNow = this.uptimeMs();
    if (promptKey !== this.promptSavedKey && upNow - this.promptSavedAt >= PROMPT_SAVE_SPACING_MS) {
      this.promptSavedKey = promptKey;
      if (!tookCarry) this.promptSavedAt = upNow;
      ev.save();
    }
    this.requestRttConfirms(suspects, now);
    // Held while it cannot be judged (s2-desync through a dark lane, v0.76.0;
    // missed-replies, v0.82.0), under a larger event, or an edge cluster with
    // its head off the roster (v0.82.0 review): live for the log and the
    // episodes.
    const held = heldSymptoms(this.symptomState);
    // Log NEW symptoms once (source 'net', kind 'symptom'); prune resolved keys.
    // A node off the roster is not judged at all, so its logged symptoms are
    // kept, not cleared: none ended (v0.82.0 review: an excluded node, a
    // roster blink and a replace_failed_node gap each logged "cleared"). Its
    // eviction drops them with no Log event, as a device swap does (the
    // add-on's own log says dropped, v0.82.1). An edge cluster is
    // judged on its members, which are on the roster: the detector holds an
    // off-roster head's cluster while they still make a quorum (it is among
    // `held` then) and drops the key when they do not, so the Log follows the
    // detector alone and logs the end when it drops the key.
    // Nor are the keys an id had logged when it came back on the roster
    // interviewed (returnedUnready, v0.82.0): a replacement reads Alive
    // before the load that shows it a swap. A key not logged then is judged.
    const unjudged = new Set(held.map((h) => h.key));
    const onRoster = new Set(this.lastNodes.map((n) => n.nodeId));
    const notJudged = (k: string, nodeId: number | null, kind: SymptomKind): boolean => {
      if (nodeId == null || (onRoster.has(nodeId) && !this.returnedUnready.get(nodeId)?.has(k))) return false;
      if (kind === 'edge-cluster') return false;
      // A hold that ran out, or a hand-over, is reported on a judged tick.
      return !expired.has(k) && !handed.has(k);
    };
    for (const [k, was] of this.loggedSymptomKeys) if (notJudged(k, was.nodeId, was.kind)) unjudged.add(k);
    const { next, events, lines } = diffSymptomLog(this.loggedSymptomKeys, symptoms, unjudged, expired, handed);
    this.loggedSymptomKeys = next;
    for (const e of events) this.pushEvent('net', e.severity, 'symptom', e.nodeId, e.text);
    // The add-on log too (v0.82.1): the ring is in memory and holds the newest
    // LOG_MAX events, so once a card was gone nothing told when it had been up.
    for (const l of lines) this.log(l);
    const shownKeys = new Set(symptoms.map((s) => `${s.nodeId ?? 'mesh'}:${s.kind}`));
    this.lastUnshown = [...next].filter(([k]) => !shownKeys.has(k)).map(([k, was]) => ({ key: k, nodeId: was.nodeId, kind: was.kind,
      held: !notJudged(k, was.nodeId, was.kind) && (was.nodeId == null || onRoster.has(was.nodeId)) }));
    // M5: advance the outcome ledger's episode lifecycle off the same signal.
    // The ledger follows the Log (v0.82.0 review): an open episode whose symptom
    // is not judged this tick goes on, held. It entered its confirmation window
    // as if the symptom had ended, while the Log kept it. One already confirming
    // had ended on a judged tick, so its window runs on.
    const waiting = (this.outcomes?.openEpisodes() ?? [])
      .filter((ep) => !this.pendingResolve.has(ep.key) && notJudged(ep.key, ep.nodeId, ep.kind));
    // A symptom shown on the id is live, so its mark goes below: the device on
    // it raises it, or its detector still reads the failed device's samples. A
    // HELD one is not: an edge cluster is never waiting, and s2-desync's flag,
    // its node not judged, is what the last judged tick left.
    for (const ep of waiting) if (!this.unjudgedSince.has(ep.key)) this.unjudgedSince.set(ep.key, now);
    this.updateEpisodes(symptoms, now, [...held, ...waiting]);
    const waitingKeys = new Set(waiting.map((ep) => ep.key));
    for (const k of [...this.unjudgedSince.keys()]) if (shownKeys.has(k) || !(waitingKeys.has(k) || this.pendingResolve.has(k))) this.unjudgedSince.delete(k);
    // Consumed by the confound guard inside updateEpisodes; one pass only.
    this.flapsThisTick.clear();
    this.measurementReroutes.clear();
    // Fold the freshest sample per node into the baselines, quarantining nodes
    // that are SYMPTOMATIC OR ARMING (any live dwell, see armingNodes) —
    // folding the pre-dwell breach would ratchet the baseline toward the
    // pathology (v0.14 review).
    // RETAINED, not just used (v0.48.0). The tick computed these two sets every
    // pass and discarded them, so DETAIL rendered "still learning · 3d so far"
    // for a node whose learning is FROZEN — the baseline is deliberately not
    // folded while a symptom is live or arming, so that day count is not
    // advancing and the row implied it was.
    //
    // Kept APART so the screen can say WHICH hold applies; the union below is
    // built exactly as before, so folding is bit-identical.
    const qSym = symptomaticNodes(symptoms);
    const qArm = new Set(armingNodes(this.symptomState, now));
    // Of those, the nodes counted only for a held symptom: the same hold, named apart (v0.82.0 review).
    const qHeld = heldOnlyNodes(this.symptomState, now);
    // An RTT average over the line is held out whether or not its breach has
    // started (v0.78.0). Until then the average alone armed the dwell, which is
    // what kept it out; one slow round trip no longer arms it, and the tail it
    // leaves (a normal answer after a 300 ms frame keeps a 30 ms node's average
    // over the line for several readings) would pull the median toward it.
    const qRtt = new Set([...rttOver].filter((id) => !qArm.has(id)));
    this.lastQuarantineSym = qSym;
    this.lastQuarantineArm = qArm;
    this.lastQuarantineHeld = qHeld;
    this.lastQuarantineRtt = qRtt;
    const quarantine = new Set(qSym);
    for (const id of qArm) quarantine.add(id);
    for (const id of qRtt) quarantine.add(id);
    for (const n of this.lastNodes) {
      if (n.isController) continue;
      const ring = ev.forNode(n.nodeId);
      if (ring.length === 0) continue;
      // Only a sample this tick recorded (v0.77.3). A node the settle rule
      // deferred, or one with no statistics yet, recorded none, and its newest
      // sample was folded on the tick that took it: folding it again counted
      // the same reading twice.
      const s = ring[ring.length - 1];
      if (s.t !== now) continue;
      // Nor an RTT reading the driver's post-restart measurements can still
      // move by more than the RTT baseline resolves (v0.77.1). Quarantine used
      // to hold those out because they tripped rtt-degraded; they no longer do.
      // Judged at the count the sample was recorded with, which the roster's
      // copy can trail by a poll (v0.77.3).
      const k = ev.lastTx(n.nodeId) ?? n.stats.commandsTX;
      const seeded = s.rtt != null &&
        rttFoldResidue(k, s.rtt, bl.rttNormal(n.nodeId, s.t), ev.rttSeed(n.nodeId)) > RTT_MAD_FLOOR;
      // DETAIL reports the verdict on the newest RTT reading (v0.77.3): a tick
      // with no new reading withholds nothing, and leaves that verdict standing.
      if (s.fresh && s.rtt != null) {
        if (seeded) this.lastRttSeedHold.set(n.nodeId, { k, seed: ev.rttSeed(n.nodeId) });
        else this.lastRttSeedHold.delete(n.nodeId);
      }
      bl.observe(n.nodeId, seeded ? { ...s, rtt: null } : s, quarantine.has(n.nodeId));
    }
  }

  /** M5 episode lifecycle (called each engine tick). Opens an episode when a
   *  NON-subsumed symptom appears (a subsumed one's fate belongs to the mesh
   *  event, so counting it would pollute the base rate), and resolves it only
   *  after the symptom has stayed gone for a CONFIRMATION window — a blink of
   *  improvement is not a recovery, and the extra dwell also lets the
   *  after-window settle past the transition. */
  private updateEpisodes(symptoms: Symptom[], now: number, held: readonly { nodeId: number | null; kind: SymptomKind }[] = []): void {
    const oc = this.outcomes;
    if (!oc) return;
    const CONFIRM_MS = 10 * 60_000;
    // A mesh-wide route rebuild (v0.72.0 second review): every node's routes
    // are being rewritten, so no episode may close as spontaneous meanwhile.
    const meshRebuilding = this.lastController?.isRebuildingRoutes === true;
    if (meshRebuilding) this.meshRebuildUntil = Infinity;
    else if (this.meshRebuildUntil === Infinity) this.meshRebuildUntil = now;
    else if (this.meshRebuildUntil != null && now - this.meshRebuildUntil > OPS_KEEP_MS) this.meshRebuildUntil = null;
    // A member's card under an edge cluster held with its head off the roster
    // goes as held (v0.82.0 review): the cluster's episode, held open, is the
    // experiment for it, as it is for a subsumed one.
    const live = symptoms.map((s) => (s.heldUnder != null ? { ...s, held: true } : s));
    const { toOpen, toResolve } = planEpisodeLifecycle([...live, ...held.map((h) => ({ nodeId: h.nodeId, kind: h.kind, held: true }))], oc.openEpisodes(), this.pendingResolve, now, CONFIRM_MS,
      (nodeId) => this.holdRelease(nodeId, now), (nodeId) => this.probeSettleAt(nodeId),
      { arming: armingKeys(this.symptomState, now), held: this.closeHeldRearming });
    // Capture the degraded before-window at onset and the settled after-window
    // at resolution (well past the transition, thanks to the confirm window).
    //
    // The before-window is anchored at the symptom's DWELL START, not at this
    // tick (v0.36). A symptom is emitted at dwell maturity — five minutes after
    // the reading that breached — and the window only looks five minutes back,
    // so anchoring at emission excluded the very observation that fired the
    // episode and left `before` empty on any node too quiet to speak twice in
    // five minutes. The whole span from just before the breach through to
    // emission is the degraded period, so all of it is fair evidence.
    const sinceOf = new Map<string, number>();
    for (const s of symptoms) sinceOf.set(`${s.nodeId ?? 'mesh'}:${s.kind}`, s.sinceMs);
    for (const s of toOpen) {
      // node-down opens NO episode (v0.37). The ledger cannot score it — see
      // outcomes.metricOf — and opening episodes that are unscoreable by
      // construction would inflate both the episode count and the
      // "could not be scored" counter with a permanent, expected condition,
      // draining the meaning from a signal added precisely to flag evidence
      // starvation. The symptom still surfaces on REMEDY; it simply does not
      // pretend to be an experiment.
      if (s.kind === 'node-down') continue;
      // Nor does repeated-frames (v0.74.0 review): it is a 24 h count of
      // duplicate bursts, which no per-sample metric can score, and an episode
      // would queue verification reads to the very node whose link is failing.
      if (s.kind === 'repeated-frames') continue;
      // Nor does missed-replies (v0.82.0): a 24 h count of missed replies that
      // no per-sample window can score, and its verification reads would go to
      // a node whose replies to them go missing.
      if (s.kind === 'missed-replies') continue;
      // An UNPROBEABLE node opens no episode either (v0.38.1). Its evidence
      // windows can never be filled — no lane may wake a sleeping battery or
      // FLiRS device — so every episode it opened closed `unverifiable` by
      // construction (node 61 alone: 16 such closures in one retained buffer).
      // The SYMPTOM still renders on REMEDY; only the pretence of an
      // experiment is dropped. Mesh-scoped symptoms (nodeId null) still open.
      // The structural counter stays: it holds history, and still catches the
      // edge where a node's isListening flips mid-episode.
      if (s.nodeId != null) {
        const node = this.snapshot().find((x) => x.nodeId === s.nodeId);
        if (!(node && isPingCandidate(node))) continue;
      }
      const since = sinceOf.get(`${s.nodeId ?? 'mesh'}:${s.kind}`) ?? now;
      // The dwell start rides along (v0.64.6): the transient/undersampled split
      // measures how long the symptom was live FROM it, so a late open tick
      // cannot carry an aged-out reading back across the boundary.
      oc.open(s.nodeId, s.kind, now, this.degradedWindow(s.nodeId, since, now), { dwellStartMs: since });
      // …confounded from the start when our own read re-routed the node inside
      // the detectors' lookback before its dwell began, or since (v0.78.0). The
      // guard below sees only episodes already open on the failover's pass, so
      // a breach that failover helped start (a confirmation's answer pairing
      // with the slow round trip it was sent to check, a sweep read during the
      // dwell) was booked to the control arm. The reach counts at most the
      // last DWELL_MS of the dwell's own length: a chronic dwell runs for
      // days, and a failover that long before it could mature neither started
      // the breach nor can end it. It is anchored at that nominal maturity, not
      // at the open, so an open held late (subsumed by a mesh event, a node
      // not yet a ping candidate, a window too thin to evaluate, a missed pass)
      // keeps the whole dwell. An episode re-opened on a dwell that already
      // had one counts from the re-open. weak-signal on a node too quiet for a
      // rate reads its route, RSSI and failures over WEAK_EVENT_LOOKBACK_MS,
      // so it reaches back that far.
      if (s.nodeId != null && MEASUREMENT_REROUTE_KINDS.has(s.kind)) {
        const key = `${s.nodeId}:${s.kind}`;
        const rr = this.measurementRerouteAt.get(s.nodeId);
        const matures = since + (s.kind === 'chronic-return-path' ? CHRONIC_DAYS_MS : SYMPTOM_DWELL_MS);
        const anchor = this.episodeDwellStart.get(key) === since ? now : Math.min(now, matures);
        const lookback = s.kind === 'weak-signal' ? WEAK_EVENT_LOOKBACK_MS : SYMPTOM_WINDOW_MS;
        if (rr != null && rr >= Math.max(since, anchor - SYMPTOM_DWELL_MS) - lookback) oc.markConfounded(s.nodeId, s.kind);
        this.episodeDwellStart.set(key, since);
      }
      // …and from the start too when the id became another device's (v0.82.0
      // review, `noteOtherDevice`) since the breach began, or within the longest
      // window of samples a scored detector reads (s2-desync's, a quiet
      // weak-signal's) before it: the samples that raised it may be the failed
      // device's. A rate-fallback's run has no window, so one that begins later
      // on the failed device's 100k reading is not marked (DOCS §9.2).
      if (s.nodeId != null) {
        const other = this.otherDeviceAt.get(s.nodeId);
        if (other != null && since - other <= WEAK_EVENT_LOOKBACK_MS) oc.markConfounded(s.nodeId, s.kind);
      }
      // Ask for verification probes while the symptom is LIVE, so the degraded
      // window can reach the verifier's evidence floor before it is scored.
      this.requestEpisodeBurst(s.nodeId, s.kind);
    }
    // A node going Dead mid-episode confounds any later "no action" credit
    // (v0.40) — marked here, where node status is in front of us; resolve()
    // cannot see it. Runs for EVERY open episode, including those already in
    // their confirmation window: a death during confirmation is exactly the
    // audited case (the remediation ping's revival booked as spontaneous).
    {
      const snap = this.snapshot();
      // Only while the pause is what stops auto-ping (v0.72.0 review): with
      // auto-ping off it changes nothing these episodes would have received.
      const paused = this.autonomy.state() != null && this.autoPingState()?.suppressed === 'paused';
      for (const ep of oc.openEpisodes()) {
        // An episode open during a pause got none of the probe reads the rest
        // of the baseline receives (v0.72.0): not a clean control observation.
        // Nor one open while the whole mesh is being re-routed.
        if (paused || meshRebuilding) oc.markConfounded(ep.nodeId, ep.kind);
        const mu = ep.nodeId == null ? undefined : this.maybeUntil.get(ep.nodeId);
        if (mu != null) {
          if (now <= mu) oc.markConfounded(ep.nodeId, ep.kind);
          else if (ep.nodeId != null && now - mu > OPS_KEEP_MS) this.maybeUntil.delete(ep.nodeId);
        }
        if (ep.nodeId == null) continue;
        // NEVER dead-flap (v0.40 review, critical): Dead status is that
        // symptom's own DEFINITION — its node is Dead by construction while
        // the episode is open, so marking it would structurally starve the
        // dead-flap control arm forever (the v0.36 inert-learning-loop
        // disease, reintroduced by the guard built to protect the arms). A
        // confound is a death EXTERNAL to the measured signal.
        if (ep.kind === 'dead-flap') continue;
        const nd = snap.find((x) => x.nodeId === ep.nodeId);
        // Level-sampled Dead, OR an event-driven transition this tick that the
        // level sample cannot see (v0.40.2). A death is a death whether or not
        // it happened to straddle a sample boundary.
        const flapped = (this.flapsThisTick.get(ep.nodeId) ?? 0) > 0;
        if (flapped || (nd && nd.status === NodeStatus.Dead)) {
          oc.markConfounded(ep.nodeId, ep.kind);
          // …and a death soon after an action the node was alive for is
          // charged to that action (v0.72.0) — unless the death was on one of
          // this add-on's own measurement probes, which is ours, not theirs.
          if (!this.lastDeathOwnProbe.get(ep.nodeId)) oc.noteDeadAfterAction(ep.nodeId, ep.kind, now);
        }
        // …or our own measurement read re-routed the node (v0.71.0) — see onNodeStats.
        if (this.measurementReroutes.has(ep.nodeId) && MEASUREMENT_REROUTE_KINDS.has(ep.kind)) oc.markConfounded(ep.nodeId, ep.kind);
      }
    }
    // The refresh trial decides on live evidence only (v0.79.1): a held
    // rtt-degraded breach stands on a reading up to the sweep's cadence old.
    const heldKeys = new Set(symptoms.filter((s) => s.held === true).map((s) => `${s.nodeId ?? 'mesh'}:${s.kind}`));
    this.trialTick(now, heldKeys.size === 0 ? sinceOf : new Map([...sinceOf].filter(([k]) => !heldKeys.has(k))));
    // Keep improving each LIVE episode's before-window as probe evidence lands
    // (v0.36). Refining on the ping's own resolution would be too early — the
    // service call returns when HA accepts it, while the node's statistics push
    // arrives later — so the honest trigger is simply "every tick, while the
    // symptom is still present". Gated on live-ness precisely: an episode in
    // its confirmation window has ALREADY recovered, and folding those readings
    // into `before` would quietly compare the node against itself healthy.
    for (const ep of oc.openEpisodes()) {
      const key = `${ep.nodeId ?? 'mesh'}:${ep.kind}`;
      if (this.pendingResolve.has(key)) continue;
      const since = sinceOf.get(key);
      if (since == null) continue; // not currently live → not a degraded window
      oc.refineBefore(ep.nodeId, ep.kind, this.degradedWindow(ep.nodeId, since, now));
    }
    for (const r of toResolve) {
      // Probeability is ours to know, not the ledger's: a sleeping battery or
      // FLiRS device is excluded from every probe lane, so its windows can
      // never be filled and an `unverifiable` verdict is structural rather than
      // starvation. Counted apart so the fixable signal keeps its meaning.
      const n = r.nodeId == null ? undefined : this.snapshot().find((x) => x.nodeId === r.nodeId);
      const unprobeable = r.nodeId != null && !(n != null && isPingCandidate(n));
      // The verdict reaches the RING, not just stdout (v0.44.0). Every episode
      // the engine ever scored — including `worse` — had exactly one sink:
      // container stdout, which the TUI cannot read and which no operator sees.
      // The onset of a symptom was already a Log event (kind 'symptom'); its
      // closure is the other half of that sentence.
      // `now` is CONFIRM_MS past the symptom's first absence; the ledger needs
      // that first absence to tell a blink from a sampling limit (v0.64.6).
      // Through v0.64.5 it saw only open-to-resolve, at least 10 minutes by
      // construction, so every blink closed "undersampled".
      const ep = oc.resolve(r.nodeId, r.kind, now, r.closeHeld ? this.heldAfterWindow(r.nodeId, r.closeAt) : this.nodeWindow(r.nodeId, now),
        // …and an unjudged span the absence ended is not live time either
        // (v0.82.0 review): a five-minute roster blink read `live=11m`.
        { unprobeable, absentSinceMs: this.unjudgedSince.get(r.key) ?? r.absentSinceMs });
      if (ep) {
        // `worse` lifts to warn. A regression logged at info is a regression
        // nobody sees. Deliberately NOT 'error': the errorsOnly filter is for
        // things that FAILED, and a closure verdict is a measurement.
        // THE QUALIFIER SITS ON THE VERDICT (v0.80.0). An unverifiable verdict
        // carries which kind it is — a structural one (unprobeable), a blink
        // (transient), or the device's own cadence (undersampled) — and a
        // confounded one says so, right after the verdict word. This line
        // carried no subtype before: only the outcomes stdout line did, so on
        // the ring a by-design blink read the same as a fixable evidence gap.
        // The confounded tag sat at the END, and the Log list row, which keeps
        // about 46 columns of text at 80, cut it.
        const sub = ep.verdict === 'unverifiable'
          ? (ep.unprobeable ? ': unprobeable' : ep.transient ? ': transient' : ep.undersampled ? ': undersampled' : '')
          : ep.confounded && ep.verdict !== 'refused-misdiagnosis' ? ' (confounded)' : '';
        this.pushEvent('engine', ep.verdict === 'worse' ? 'warn' : 'info', 'symptom', ep.nodeId,
          `${ep.kind} closed ${ep.verdict}${sub}${ep.action ? ` after ${ep.action.kind} (${ep.action.origin ?? 'you'})` : ' (no action)'}` +
          (ep.killedAfter ? ` (went Dead ≤${KILLED_AFTER_MS / 60_000}m after it)` : ''));
      }
    }
    // A burst HELD for a node auto-ping does not probe goes when the node's
    // last open episode closes (v0.82.0 review): nothing it was booked for can
    // use it, and sent once the node could be probed again it was logged as
    // episode evidence for an episode already scored. One the refresh trial's
    // open decision on the node may still measure stays, bounded by
    // VERIFY_HELD_MS; one not held is left to finish, as before.
    for (const id of new Set(toResolve.map((r) => r.nodeId))) {
      const st = id == null ? undefined : this.verifyOwed.get(id);
      if (id == null || st?.heldAt == null || st.confirm) continue;
      if (oc.openEpisodes().some((ep) => ep.nodeId === id)) continue;
      if (this.trial?.view(now).open?.nodeId === id) continue;
      this.withdrawHeldVerification(id, st, 'its last open episode closed', Math.max(0, now - st.heldAt));
    }
    // The AFTER-window burst, timed to land inside the window it fills (v0.36.3).
    //
    // v0.36.0 probed the moment the symptom went absent. Those readings were
    // then ~8 minutes old when `resolve` cut a trailing 5-minute after-window,
    // so all three had aged out and the episode scored `unverifiable` with
    // three answered probes sitting just outside the frame — observed live on
    // node 55. `confirmBurstDue` waits until the pending age reaches
    // CONFIRM_MS - WINDOW_MS, which is the moment the after-window starts.
    const WINDOW_MS = 5 * 60_000;
    for (const [key, since] of this.pendingResolve) {
      const id = Number(key.split(':')[0]);
      const kind = key.slice(key.indexOf(':') + 1) as SymptomKind;
      // Timed from the hold's release (v0.72.0 review): a burst sent while an
      // action still ran would land outside the settled after-window, so it is
      // forgotten and sent again once the action settles.
      const held = this.holdRelease(Number.isFinite(id) ? id : null, now);
      if (held === Infinity) continue;
      // An action that SETTLED after the burst went out makes that burst stale
      // (third review) — even one quick enough to run between two ticks.
      const sentAt = this.confirmBurstSent.get(key);
      if (sentAt != null && held != null && held > sentAt) this.confirmBurstSent.delete(key);
      if (this.confirmBurstSent.has(key)) continue;
      if (!confirmBurstDue(held == null ? since : Math.max(since, held), now, CONFIRM_MS, WINDOW_MS)) continue;
      // Marked sent only when it was ACCEPTED (v0.72.0): a burst refused by
      // the pause is still owed if the window is open when it lifts.
      if (Number.isFinite(id) && this.requestEpisodeBurst(id, kind)) this.confirmBurstSent.set(key, now);
    }
    // Forget keys that left the confirmation window, so a symptom that returns
    // and clears again gets a fresh burst rather than being remembered forever.
    for (const key of [...this.confirmBurstSent.keys()]) {
      if (!this.pendingResolve.has(key)) this.confirmBurstSent.delete(key);
    }
  }

  /** The per-command reliability window for a node (last 5 min of evidence), for
   *  episode before/after scoring. Mesh-scoped symptoms have no per-node
   *  evidence → null (rendered `unverifiable` rather than fabricated).
   *
   *  Scoring is PER-KIND (outcomes `metricOf` → rssi / rtt / rate / flaps /
   *  timeout), each gating on observations of its own signal. The comment that
   *  stood here claimed timeout-rate-only scoring with per-kind metrics as "a
   *  future refinement" long after they shipped — stale documentation about the
   *  very mechanism an audit was reading it to understand (v0.36). What remains
   *  true: a kind whose recovery shows up in no collected signal still reads
   *  `unverifiable`, which is honest, and is now COUNTED rather than silent. */
  /** The after-window of an episode whose close waited for a probe to settle
   *  (v0.75.3 review): from 5 minutes before its NOMINAL close through to now.
   *  A trailing 5 minutes from the later close dropped the burst's first read
   *  at slow evidence cadences (a 60 s cadence holds the close ~2 min), leaving
   *  4 sends under the 5-send floor. A close that did not wait keeps the
   *  trailing nodeWindow, as before. */
  private heldAfterWindow(nodeId: number | null, closeAt: number): ReturnType<typeof windowMetrics> | null {
    if (nodeId == null || !this.evidenceStore) return null;
    const start = closeAt - 5 * 60_000;
    const all = this.evidenceStore.forNode(nodeId);
    const ring = all.filter((s) => s.t >= start);
    return ring.length ? windowMetrics(ring, undefined, rttSeedBefore(all, ring[0]?.t)) : null;
  }

  private nodeWindow(nodeId: number | null, now: number): ReturnType<typeof windowMetrics> | null {
    if (nodeId == null || !this.evidenceStore) return null;
    const WINDOW_MS = 5 * 60_000;
    const all = this.evidenceStore.forNode(nodeId);
    const ring = all.filter((s) => now - s.t <= WINDOW_MS);
    return ring.length ? windowMetrics(ring, undefined, rttSeedBefore(all, ring[0]?.t)) : null;
  }

  /**
   * The DEGRADED window for an episode: from just before the breach that armed
   * the symptom through to now (v0.36).
   *
   * Deliberately not the plain 5-minute lookback. A symptom surfaces at dwell
   * maturity, and the dwell equals the lookback, so a `nodeWindow(now)` at open
   * time starts exactly where the firing observation ends — the reading that
   * proved the node degraded was excluded from the evidence for its own
   * episode. Every sample in this span belongs to the same live symptom, so
   * widening to cover it adds no other state, only the readings that were
   * always the point.
   */
  private degradedWindow(nodeId: number | null, sinceMs: number, now: number): ReturnType<typeof windowMetrics> | null {
    if (nodeId == null || !this.evidenceStore) return null;
    const WINDOW_MS = 5 * 60_000;
    const all = this.evidenceStore.forNode(nodeId);
    const ring = degradedSpan(all, sinceMs, now, WINDOW_MS);
    return ring.length ? windowMetrics(ring, undefined, rttSeedBefore(all, ring[0]?.t)) : null;
  }

  /** Attribute an operator action's outcome to the ledger (M5). Called by the
   *  ActionRunner AFTER each action. A driver refusal of a diagnosis-verifying
   *  action (removeFailed on a live node) is `refused` → refused-misdiagnosis;
   *  a plain failed action (couldn't run) is NOT attributed as "taken". */
  private probeNotePending: ((nodeId: number, sentAt?: number) => void) | null = null;

  setProbeNotePending(fn: ((nodeId: number, sentAt?: number) => void) | null): void {
    this.probeNotePending = fn;
  }

  recordActionOutcome(actionKind: ActionKind, nodeId: number | null, ok: boolean, refusal?: ActionRefusal, origin?: ActionOrigin, sentAt?: number, aliveAtLaunch?: boolean): void {
    // A MANUAL ping is now JUDGED (v0.47.0). The engine has owned the exact
    // primitive for deciding whether a ping was answered since v0.36 and never
    // applied it to the one probe a human actually asked for — `p` reported
    // "sent" and then said nothing, which is the weakest claim on the screen
    // (HA usually returns before the node answers, and "sent" is not "answered").
    //
    // Registered once the send SUCCEEDS, but DATED from its launch (v0.64.5).
    // HA's ping button starts the driver's ping in the background and returns,
    // so HA usually replies first — but the node's answer and that reply race,
    // and when the answer won, a probe pended at this hook's own "now"
    // post-dated it: the judge (`lastSeen >= at`) booked an answered manual
    // ping "did NOT answer". Only 'you' — an engine ping is already pended by
    // its own lane.
    if (ok && actionKind === 'ping' && nodeId != null && origin === 'you') {
      this.probeNotePending?.(nodeId, sentAt);
    }
    // Mesh-wide actions (rebuildAll/stopRebuild, nodeId == null) are NOT
    // attributed: they can't be credited to any single node's episode without
    // confounding, so they are deliberately dropped from the ledger.
    if (!this.outcomes || nodeId == null) return;
    // Do not credit an action against an episode whose symptom already went
    // absent (it's in the confirmation window recovering on its own).
    // Dated from the LAUNCH (v0.72.0 review): a symptom that cleared while a
    // twenty-minute heal ran may be the heal's doing; only one already absent
    // when the action was sent is recovering on its own.
    const launchedAt = sentAt ?? Date.now();
    // So is one nothing judged when it was sent (v0.82.0 review): the device on
    // the id may be a replacement, whose first judged reading then ends the
    // failed device's symptom. Its mark comes first, being the earlier.
    const skip = (key: string): boolean => {
      const absentSince = this.unjudgedSince.get(key) ?? this.pendingResolve.get(key);
      return absentSince != null && absentSince <= launchedAt;
    };
    // A DRIVER REFUSAL is now distinguishable, and is recorded (v0.43.1).
    //
    // This branch used to be a blanket `if (!ok) return;`, justified by the
    // hook being unable to tell "the driver rejected the premise" from "a WS
    // error stopped us trying". That was true — and it made the ledger's
    // `refused-misdiagnosis` verdict, and the `falsePositives` counter REMEDY
    // gates a warning on, structurally unreachable in production. The
    // classification now happens in zwaveActions.run(), where the driver's own
    // words are still in hand. (ENGINE's LEARNED rows did not list
    // `ghost-suspect`, the one kind a refusal indicts, until v0.79.9.)
    //
    // DESIGN.md gave TWO reasons for deferring this, and the second one is not
    // fixed by classification: a node-scoped stamp would wrongly mark non-ghost
    // symptoms. `refusalScope` is that fix — the refusal reaches only the
    // detectors whose own plan offered the action, so a node that is both
    // `ghost-suspect` and `rtt-degraded` does not have its RTT detector called
    // a false positive because the controller said the node is not failed.
    if (!ok) {
      if (refusal !== 'refused') return; // could not run ⇒ indicts nothing
      const scope = refusalScope(actionKind);
      if (scope.size === 0) return; // no detector asked for it ⇒ indicts nothing
      this.outcomes.recordAction(nodeId, actionKind, /* refused */ true, sentAt ?? Date.now(), skip, scope, { origin });
      return;
    }
    // OVERLAPPING ACTIONS ARE NEITHER ARM (v0.72.0 second review). After Esc
    // nothing stops a second action on the node, and first-action-wins would
    // then credit whichever REPLIED first — a quick ping taking a long heal's
    // credit. If another learned action on the node ran at any point while
    // this one did, the node's open episodes are confounded instead.
    const replyAt = Date.now();
    const others = [...(this.opsOnNode.get(nodeId) ?? new Map<number, number>())]
      .some(([at, until]) => at !== launchedAt && at <= replyAt && until >= launchedAt);
    if (others) {
      for (const ep of this.outcomes.openEpisodes()) if (ep.nodeId === nodeId) this.outcomes.markConfounded(ep.nodeId, ep.kind);
      return;
    }
    // Dated from the LAUNCH (v0.72.0): an episode whose BREACH began after the
    // action was sent is then visibly younger than it, and the ledger keeps it
    // out of the arm. Stamped at resolution, a heal's own side effects were credited to it.
    this.outcomes.recordAction(nodeId, actionKind, false, sentAt ?? Date.now(), skip, undefined,
      { origin, aliveAtAction: aliveAtLaunch });
  }

  noteActionLaunched(kind: ActionKind, nodeId: number | null, origin: ActionOrigin, at: number, aliveAtLaunch: boolean): void {
    if (nodeId == null) return;
    const m = this.opsOnNode.get(nodeId) ?? new Map<number, number>();
    m.set(at, Infinity);
    this.opsOnNode.set(nodeId, m);
    this.outcomes?.noteLaunch(nodeId, kind, at, { origin, alive: aliveAtLaunch });
  }

  noteActionSettled(_kind: ActionKind, nodeId: number | null, _origin: ActionOrigin, at: number, settledAt: number, effect: ActionEffect = 'ok'): void {
    if (nodeId == null) return;
    // It never left the add-on (third review): no hold, no harm window, and
    // nothing for a later reply to have overlapped.
    if (effect === 'none') {
      this.opsOnNode.get(nodeId)?.delete(at);
      this.outcomes?.dropLaunch(nodeId, at);
      return;
    }
    this.opsOnNode.get(nodeId)?.set(at, settledAt);
    this.outcomes?.noteSettled(nodeId, at, settledAt);
    // It reached the driver and did not report success (v0.72.0 second
    // review) — a heal that returned false, one whose outcome is unknown, a
    // call that failed after it was sent. Whatever it did is unmeasured, so
    // no episode on the node may close as a spontaneous recovery — including
    // one that opens later while an unknown heal may still be running
    // (settledAt is then its reply bound; third review).
    if (effect === 'maybe') {
      this.maybeUntil.set(nodeId, Math.max(this.maybeUntil.get(nodeId) ?? 0, settledAt));
      if (this.outcomes) for (const ep of this.outcomes.openEpisodes()) if (ep.nodeId === nodeId) this.outcomes.markConfounded(ep.nodeId, ep.kind);
    }
  }

  /** When actions on this node — or a mesh-wide rebuild — last settled
   *  (Infinity while one runs), or null: the episode hold's release time. */
  private holdRelease(nodeId: number | null, now: number): number | null {
    let r: number | null = null;
    const add = (t: number): void => { r = r == null ? t : Math.max(r, t); };
    if (this.meshRebuildUntil != null) add(this.meshRebuildUntil);
    if (nodeId != null) {
      const m = this.opsOnNode.get(nodeId);
      if (m) {
        for (const [at, until] of m) if (until < now - OPS_KEEP_MS) m.delete(at);
        if (m.size === 0) this.opsOnNode.delete(nodeId);
        for (const until of m.values()) add(until);
      }
    }
    return r;
  }

  listensForCommands(nodeId: number): boolean | null {
    const f = this.driverListening.get(nodeId);
    if (!f) return null;
    if (f.isListening === true || f.isFrequentListening === true) return true;
    if (f.isListening === false && f.isFrequentListening === false) return false;
    return null;
  }

  actorArms(kind: SymptomKind): ActorArmView[] {
    return this.outcomes ? this.outcomes.actorArms(kind) : [];
  }

  pooledArm(kind: SymptomKind, action: ActionKind): { n: number; lastAt: number | null; nodes: number; legacyN: number; legacyNodes: number } | null {
    return this.outcomes ? this.outcomes.pooledArm(kind, action) : null;
  }

  liveSpan(kind: SymptomKind): LiveSpanView | null {
    return this.outcomes ? this.outcomes.liveSpan(kind) : null;
  }

  routeSymptomsAfter(action: ActionKind, origin: 'you' | 'engine'): number {
    return this.outcomes ? this.outcomes.routeSymptomsAfter(action, origin) : 0;
  }

  /** Learned efficacy of an action against a symptom kind (M5) — for the planner. */
  efficacyFor(kind: SymptomKind, action: ActionKind): Efficacy | null {
    return this.outcomes ? this.outcomes.efficacyFor(kind, action) : null;
  }

  /** How many episodes of this kind the ledger closed as `refused-misdiagnosis`
   *  — the engine's own record of when this detector cried wolf (v0.35). */
  falsePositives(kind: SymptomKind): number {
    return this.outcomes ? this.outcomes.falsePositives(kind) : 0;
  }

  /** Nodes with an outstanding verification burst (v0.37.1) — the contention
   *  the one-per-tick queue is dividing, reported in the probe line so the
   *  burst's real spacing can be read off the log rather than inferred. */
  verifyOwedCount(): number {
    return this.verifyOwed.size;
  }

  verifyOwedFor(nodeId: number): number {
    // An rtt-degraded confirmation serves no episode (v0.78.0), so it is not
    // "episode evidence owed" on DETAIL or REMEDY; the fleet count keeps it.
    const st = this.verifyOwed.get(nodeId);
    return st == null || st.confirm ? 0 : st.left;
  }

  verifyHeld(nodeId: number): boolean {
    return this.verifyOwed.get(nodeId)?.heldAt != null;
  }

  /** The sweep's OWN candidate predicate, published (v0.47.0) — imported, never
   *  re-derived, so a screen's notion of "probeable" cannot drift from the
   *  lane that actually does the probing. */
  probeable(nodeId: number): boolean {
    const n = this.snapshot().find((x) => x.nodeId === nodeId);
    return n != null && isPingCandidate(n);
  }

  driverLinkFault(): string | null {
    return this.driverHomeMismatch
      ? 'homeId mismatch — driver telemetry PURGED (check driver_ws_url)'
      : null;
  }

  /** Record one liveness-probe outcome (v0.37) — the per-node reply rate the
   *  driver's reactive Dead flag cannot supply. No-op without an evidence
   *  store, like every other persisted counter here. */
  recordProbeResult(nodeId: number, answered: boolean, cls: ProbeClassLite, frame?: ProbeFrameLite): void {
    this.evidenceStore?.recordProbe(nodeId, answered, cls, undefined, frame);
  }

  /** Episodes of this kind the ledger could not score at all (v0.36). */
  unverifiableCount(kind: SymptomKind): number {
    return this.outcomes ? this.outcomes.unverifiable(kind) : 0;
  }

  /** Of those, the ones on a device we are not permitted to probe (v0.38) —
   *  structural rather than starvation, and counted apart for that reason. */
  unverifiableUnprobeableCount(kind: SymptomKind): number {
    return this.outcomes ? this.outcomes.unverifiableUnprobeable(kind) : 0;
  }

  unverifiableTransientCount(kind: SymptomKind): number {
    return this.outcomes ? this.outcomes.unverifiableTransient(kind) : 0;
  }

  unverifiableUndersampledCount(kind: SymptomKind): number {
    return this.outcomes ? this.outcomes.unverifiableUndersampled(kind) : 0;
  }

  confoundedCount(kind: SymptomKind): number {
    return this.outcomes ? this.outcomes.confounded(kind) : 0;
  }

  /** The ledger's LIVE workload (v0.41). `pendingResolve` lives here, not in
   *  the ledger, so the confirmation-window flag is joined on at this layer —
   *  without it a screen cannot tell "degraded right now" from "recovering,
   *  being scored". */
  openEpisodes(): OpenEpisodeSummary[] | null {
    // NULL, not [] (v0.44.0). ENGINE has always had two distinct branches —
    // "no outcome ledger, the learning loop is off" and "no open episodes,
    // the healthy steady state" — and the first was UNREACHABLE in production:
    // this returned an empty array for both, so an install with no baselines
    // store rendered its dead learning loop as a clean bill of health. The
    // distinction only survived in a mock that omitted the member entirely,
    // which is exactly the kind of optionality that hides a dead feature.
    if (!this.outcomes) return null;
    return this.outcomes.openEpisodeDetails().map((ep) => ({
      ...ep,
      confirming: this.pendingResolve.has(ep.key),
      ...(this.unjudgedSince.has(ep.key) && !this.pendingResolve.has(ep.key) ? { unjudged: this.unjudgedWhy(ep.key, ep.nodeId, ep.kind) } : {}),
    }));
  }

  controlArm(kind: SymptomKind): { n: number; ok: number; bad: number; nodes: number; minN: number } | null {
    return this.outcomes ? this.outcomes.controlArm(kind) : null;
  }

  /** Auto-ping's live state, or null when the feature is off (v0.41). The
   *  runner owns the state; index.ts hands its accessor down after start. */
  autoPingState(): AutoPingSnapshot | null {
    return this.autoPingSnapshotFn ? this.autoPingSnapshotFn() : null;
  }

  setAutoPingSnapshot(fn: (() => AutoPingSnapshot) | null): void {
    this.autoPingSnapshotFn = fn;
  }

  refreshTrial(now?: number): TrialView | null {
    return this.trial ? this.trial.view(now) : null;
  }

  attachRefreshTrial(trial: RefreshTrial | null, opts: { writeActions: boolean; operatorBusy?: () => boolean }): void {
    this.trial = trial;
    this.trialWriteActions = opts.writeActions;
    this.trialOperatorBusy = opts.operatorBusy ?? null;
  }

  /** The refresh trial's decision tick (v0.75.0), between the confound loop
   *  and the before-window refinement: this tick's deaths and confounds are
   *  known, and a decided episode's before-window is frozen before the
   *  refinement below could move it. */
  private trialTick(now: number, sinceOf: ReadonlyMap<string, number>): void {
    const oc = this.outcomes;
    if (!this.trial || !oc) return;
    const snap = this.snapshot();
    const candidates: TrialCandidate[] = [];
    for (const ep of oc.openEpisodeDetails()) {
      if (ep.kind !== 'rtt-degraded' || ep.nodeId == null || ep.trial != null) continue;
      const since = sinceOf.get(ep.key);
      if (since == null) continue; // not live this tick
      const n = snap.find((x) => x.nodeId === ep.nodeId);
      candidates.push({
        nodeId: ep.nodeId, kind: ep.kind, dwellStartMs: since, confounded: ep.confounded,
        pending: this.pendingResolve.has(ep.key), acted: ep.actionKind != null, alive: n?.status === NodeStatus.Alive,
        mains: n != null && isPingCandidate(n), beforeRttN: ep.beforeRttN ?? 0,
        refreshQueries: this.driverRefreshQueries.get(ep.nodeId) ?? null,
        probeReadable: this.readEntityOf(ep.nodeId) != null,
      });
    }
    // Which mains nodes a refresh would send more to than the verification
    // lane does — the revisit condition's second half, shown on ENGINE.
    let mains = 0;
    let differs = 0;
    let unknown = 0;
    for (const n of snap) {
      if (!isPingCandidate(n)) continue;
      mains += 1;
      const d = refreshDiffers(this.driverRefreshQueries.get(n.nodeId) ?? null, this.readEntityOf(n.nodeId) != null);
      if (d == null) unknown += 1;
      else if (d) differs += 1;
    }
    const ap = this.autoPingState();
    this.trial.tick({
      now, homeId: this.lastHomeId, writeActions: this.trialWriteActions,
      // The owner's pause, read directly: auto-ping's snapshot lags by its tick.
      paused: this.autonomy.state() != null,
      operatorBusy: this.trialOperatorBusy?.() ?? false,
      autoPing: ap ? { suppressed: ap.suppressed, lastTickMs: ap.lastTickMs } : null,
      candidates,
      profile: { mains, differs, unknown },
      freeze: (nodeId, arm) => oc.markTrial(nodeId, 'rtt-degraded', arm),
      measure: (nodeId) => this.requestVerification(nodeId),
      window: (nodeId, from, to) => this.spanWindow(nodeId, from, to),
      score: (before, after) => oc.score('rtt-degraded', before, after),
    });
  }

  /** A node's evidence window over [from, to] (v0.75.0): the refresh trial's
   *  fixed-horizon after-window. Raw round trips are seeded from the reading
   *  before the window, as every other window is. */
  private spanWindow(nodeId: number, from: number, to: number): ReturnType<typeof windowMetrics> | null {
    if (!this.evidenceStore) return null;
    const all = this.evidenceStore.forNode(nodeId);
    const ring = all.filter((s) => s.t >= from && s.t <= to);
    return ring.length ? windowMetrics(ring, undefined, rttSeedBefore(all, ring[0]?.t)) : null;
  }


  autonomyPause(): PauseState | null {
    return this.autonomy.state();
  }

  pauseAutonomy(_by: 'tui'): PauseState {
    return this.autonomy.pauseTui();
  }

  resumeAutonomy(): { resumed: boolean; stillPausedBy: 'ha' | null } {
    return this.autonomy.resumeTui();
  }

  autonomyPauseOverdue(now: number): boolean {
    return this.autonomy.overdue(now);
  }

  private autoPingSnapshotFn: (() => AutoPingSnapshot) | null = null;

  /**
   * Ask for a burst of verification probes on a node (v0.36).
   *
   * Idempotent per node: re-requesting while a burst is outstanding tops the
   * count back up rather than queueing a second burst, so a symptom that
   * flaps cannot multiply the traffic it causes.
   */
  private requestVerification(nodeId: number | null, probes: number = VERIFY_BURST): boolean {
    if (nodeId == null || !this.outcomes) return false;
    // Paused (v0.72.0): nothing is owed from a paused period.
    if (this.autonomy.state() != null) return false;
    // No runner (v0.79.9). Only auto-ping's runner drains this map, and index.ts
    // hands its snapshot over only when it starts one: with no runner a booked
    // debt is never paid, and REMEDY and DETAIL would call the score pending.
    if (this.autoPingSnapshotFn == null) return false;
    const cur = this.verifyOwed.get(nodeId);
    // A new entry, so no `heldAt` (v0.82.0 review): a booking asks about a new
    // window, and starts VERIFY_HELD_MS afresh for a node not probed now.
    this.verifyOwed.set(nodeId, {
      left: Math.max(cur?.left ?? 0, probes),
      nextAt: cur?.nextAt ?? 0,
      // Fewer than a burst is an rtt-degraded confirmation (v0.78.0). A burst
      // asked for while one is owed rewrites it without the flag: its first
      // probe answers the same question.
      ...(probes < VERIFY_BURST ? { confirm: true as const } : {}),
    });
    return true;
  }

  /**
   * The burst an EPISODE asks for, at its open and at its confirmation (v0.36),
   * through requestVerification and all of its refusals.
   *
   * None for a kind whose recovery metric is 'none' (v0.82.0): ghost-suspect,
   * chatty-device and edge-cluster (the mesh-scoped kinds have no node to
   * probe anyway). No reading can score such an episode (sideFloorMet('none')
   * is false; it closes unverifiable, or refused-misdiagnosis after a refused
   * removal), so its probes were spent for nothing: on the head repeater an
   * edge cluster's members degrade through, on a node already flooding the
   * mesh, or, for a ghost-suspect's open, handed out for a Dead node and never
   * sent. The episode itself still opens: a refused removal of a
   * ghost-suspect is recorded against it, and its closure feeds REMEDY's
   * unscored tally. Nor does it touch what the node already owes: a scored
   * burst under way is neither topped back up to a fresh start nor withdrawn,
   * and an owed rtt-degraded confirmation stays one probe.
   */
  private requestEpisodeBurst(nodeId: number | null, kind: SymptomKind): boolean {
    if (metricOf(kind) === 'none') return false;
    return this.requestVerification(nodeId);
  }

  /**
   * Owe ONE verification probe to each node whose RTT average breaches on a
   * single slow round trip (v0.78.0), so the next engine tick can see whether
   * the round trip after it is slow too.
   *
   * It rides the verification lane, so it passes every gate a burst probe
   * does (write actions, boot window, rebuild, radio off, storm, operator
   * action, the post-kill hold) and requestVerification's own refusals (no
   * ledger, the owner's pause, no runner). A node already owed any probe is left alone:
   * that probe answers the same question, and a confirmation must never cut a
   * burst short. At most one is handed out per slow round trip
   * (RTT_CONFIRM_COOLDOWN_MS); the owed entry carries the round trip's time,
   * or the unmeasured answer's (v0.80.3).
   * An owed confirmation the detector no longer asks for (the node's own
   * traffic answered, the frame aged out, the breach started or ended) is
   * withdrawn before it is sent. Since v0.79.2 the detector also asks here, in
   * a matured breach, about one normal round trip or one slow one read across a
   * route change: the same one probe, the same rules.
   */
  private requestRttConfirms(suspects: Map<number, { t: number; raw: number | null }>, now: number): void {
    for (const [id, st] of this.verifyOwed) if (st.confirm && !suspects.has(id)) this.verifyOwed.delete(id);
    for (const [id, f] of suspects) {
      if (f.t <= (this.restoredUntil.get(id) ?? -Infinity)) continue;
      if (!this.verifyOwed.has(id)) {
        const at = this.rttConfirmAt.get(id);
        if (at != null && now - at <= RTT_CONFIRM_COOLDOWN_MS) continue;
        this.requestVerification(id, 1);
      }
      // Owed now or still: it asks about the newest frame the detector named
      // (a lone round trip, or an unmeasured answer, v0.80.3).
      const owed = this.verifyOwed.get(id);
      if (owed?.confirm) owed.frameAt = f.t;
    }
  }

  /**
   * Node ids to probe for verification on this tick.
   *
   * Up to VERIFY_MAX_PER_TICK per call: bursts first, in owed order, then
   * rtt-degraded confirmations, oldest round trip first (v0.78.0). A per-node
   * spacing makes a burst land as separate readings across the window rather
   * than three packets in one second (which would be one observation's worth
   * of information and three times the airtime).
   */
  drainVerifyRequests(now = Date.now(), skip?: (nodeId: number) => boolean, notProbed?: (nodeId: number) => string | null): { id: number; first: boolean; confirm?: true }[] {
    const due: number[] = [];
    const confirms: number[] = [];
    for (const [id, st] of this.verifyOwed) {
      if (st.left <= 0) { this.verifyOwed.delete(id); continue; }
      if (now < st.nextAt) continue;
      // A node auto-ping will not probe at all (v0.82.0 review): left OWED, as
      // a held one is below, and withdrawn unsent at the first drain
      // VERIFY_HELD_MS into the hold (sooner when the node's last open episode
      // closes, updateEpisodes). Through v0.81.0 a Dead node's burst was
      // handed out here and dropped by the runner's filter, one probe a tick,
      // none of them sent.
      const why = notProbed?.(id) ?? null;
      if (why != null) {
        st.heldAt ??= now;
        if (now - st.heldAt >= VERIFY_HELD_MS) this.withdrawHeldVerification(id, st, why, now - st.heldAt);
        continue;
      }
      delete st.heldAt;
      // Held by the runner (v0.71.0): left OWED, not handed out — handing it
      // out would spend the burst on a probe the runner will not send.
      if (skip?.(id)) continue;
      (st.confirm ? confirms : due).push(id);
    }
    // Bursts first (v0.78.0): a burst's probes are timed to land inside the
    // window they fill. A confirmation can wait out the rest of its round
    // trip's 10-minute lookback; bursts filling every slot for all of it
    // withdraw it unsent. Among confirmations the oldest round trip goes
    // first, being nearest the end of its lookback (stable: owed order breaks
    // a tie).
    confirms.sort((a, b) => (this.verifyOwed.get(a)!.frameAt ?? now) - (this.verifyOwed.get(b)!.frameAt ?? now));
    due.push(...confirms);
    if (due.length === 0) return [];
    // Several nodes per tick, not one. A burst must land INSIDE the window it
    // fills, and serialising nodes one-per-tick stretches each burst by the
    // number of nodes competing — which is how a 5-probe burst came to span
    // 480 s against a 300 s window on the live mesh.
    const out: { id: number; first: boolean; confirm?: true }[] = [];
    for (const id of due.slice(0, VERIFY_MAX_PER_TICK)) {
      const st = this.verifyOwed.get(id)!;
      // Ground truth for the burst boundary: a full budget means nothing of
      // this burst has been handed out yet. (A mid-burst top-up also reads as
      // first — correct, since a top-up IS a new episode boundary asking.)
      const first = st.left === VERIFY_BURST;
      const left = st.left - 1;
      if (left <= 0) this.verifyOwed.delete(id);
      else this.verifyOwed.set(id, { left, nextAt: now + VERIFY_SPACING_MS });
      if (st.confirm) this.rttConfirmAt.set(id, st.frameAt ?? now);
      out.push(st.confirm ? { id, first, confirm: true } : { id, first });
    }
    return out;
  }

  /**
   * Withdraw held probes for a node auto-ping will not probe (v0.82.0 review),
   * on the record: the ring and the add-on log. The line names what was owed,
   * how long none of it was sent, and why it goes now: the node's state at a
   * drain VERIFY_HELD_MS into the span (nothing about earlier in the span),
   * or its last open episode closing. The verb comes before the counts: the
   * Log list row keeps about 45 columns of text at 80.
   */
  private withdrawHeldVerification(id: number, st: { left: number; confirm?: true }, why: string, heldMs: number): void {
    this.verifyOwed.delete(id);
    const m = Math.round(heldMs / 60_000);
    const text = st.confirm
      ? `auto-ping: node ${id} confirmation withdrawn unsent — rtt-degraded probe not sent in ${m}m; ${why}`
      : `auto-ping: node ${id} burst withdrawn unsent — ${st.left} verification probe${st.left === 1 ? '' : 's'} owed, none sent in ${m}m; ${why}`;
    this.log(text);
    this.logEngineAction('info', id, text);
  }

  /**
   * Fold a freshly-probed node's improved evidence into its OPEN episodes'
   * before-window (v0.36) — the point of the probes at episode open.
   */

  /** The engine's LEARNED RSSI normal for a node (v0.35) — the yardstick every
   *  per-node signal verdict is measured against, and until now unreadable. */
  private lastQuarantineSym = new Set<number>();
  private lastQuarantineArm = new Set<number>();
  private lastQuarantineHeld = new Set<number>();
  private lastQuarantineRtt = new Set<number>();
  /** Nodes whose RTT reading the last engine tick held out of the baseline
   *  because a driver restart can still move it, with their commandsTX (v0.77.1). */
  private lastRttSeedHold = new Map<number, { k: number; seed: RttSeed | null }>();

  /**
   * Is this node's baseline learning paused, and why (v0.48.0)?
   *
   * ANSWERED AS OF THE LAST ENGINE TICK, not as of now — the sets are recomputed
   * once per detector pass, and a screen that implied otherwise would state a
   * currency it cannot have. `symptomatic` outranks `arming`: a node can be both,
   * and the live symptom is the stronger statement.
   *
   * Null when the engine is off, so DETAIL renders nothing at all — matching how
   * it treats an absent `rssiNormal` rather than claiming learning is running.
   */
  baselineHold(nodeId: number): 'symptomatic' | 'held' | 'arming' | 'rtt-over-line' | null {
    if (!this.baselines) return null;
    if (this.lastQuarantineSym.has(nodeId)) return 'symptomatic';
    // A held symptom (matured, kept live but not shown while it cannot be
    // judged or while a larger event owns the cause, as an edge cluster's head
    // under a mesh or controller event) holds the baseline as arming does, but
    // nothing is arming (v0.82.0 review). One shown on a carried tick while
    // still flagged held is symptomatic above.
    if (this.lastQuarantineHeld.has(nodeId)) return 'held';
    if (this.lastQuarantineArm.has(nodeId)) return 'arming';
    // The RTT average is over the line with no breach started (v0.78.0).
    if (this.lastQuarantineRtt.has(nodeId)) return 'rtt-over-line';
    return null;
  }

  /**
   * Is this node's RTT learning paused because the driver restarted recently
   * (v0.77.1)? The transmissions since that restart when the node's newest RTT
   * reading was held out of its baseline for it, or null. Without it the RTT
   * row's "Nd so far" stops advancing with nothing on screen to say why, which
   * is the misreport `baselineHold` ended for quarantine. Until v0.77.3 it was
   * the bound as of the last tick, reading or not, so after every add-on
   * restart it showed on each node within its first ~21 transmissions before
   * any reading had been held.
   *
   * A verdict stands only for the lifetime it was judged in: a new driver, an
   * evicted node and a store reset each drop the seed it was judged against,
   * and with it the verdict, instead of leaving an old "N tx ago" up until the
   * next reading — hours on a sleeping node.
   */
  rttSeedHold(nodeId: number): number | null {
    if (!this.baselines || !this.evidenceStore) return null;
    const h = this.lastRttSeedHold.get(nodeId);
    return h && h.seed === this.evidenceStore.rttSeed(nodeId) ? h.k : null;
  }

  rttNormal(nodeId: number): { median: number; scale: number; ready: boolean; days: number } | null {
    return this.baselines ? this.baselines.rttNormal(nodeId, Date.now()) : null;
  }

  /** The line rtt-degraded judges this node against right now, and its basis
   *  (v0.79.0) — the detector's own rule, so DETAIL cannot disagree with it. */
  rttYardstick(nodeId: number): RttYardstick | null {
    if (!this.baselines) return null;
    const n = this.lastNodes.find((x) => x.nodeId === nodeId);
    if (!n || n.isController) return null;
    return rttYardstick(this.baselines.rttNormal(nodeId, Date.now()), this.rttConfirmable(n));
  }

  /** A confirmation can reach a node only through auto-ping's verification
   *  lane, which exists only when the runner does (index.ts) and probes only
   *  ping candidates (v0.78.0). One definition for the detector, the coverage
   *  count and DETAIL (v0.79.0). */
  private rttConfirmable(n: NodeSnapshot): boolean {
    return this.autoPingSnapshotFn != null && isPingCandidate(n);
  }

  timeoutNormal(nodeId: number): { rate: number; trials: number; ready: boolean; days: number } | null {
    return this.baselines ? this.baselines.timeoutNormal(nodeId, Date.now()) : null;
  }

  rssiNormal(nodeId: number): { median: number; scale: number; ready: boolean; days: number } | null {
    return this.baselines ? this.baselines.rssiNormal(nodeId, Date.now()) : null;
  }

  /**
   * Forget one node's learned baselines (v0.35).
   *
   * Called after a SUCCESSFUL removeFailed: the node is gone from the mesh, and
   * a later re-include on the same node id is a different physical device. The
   * engine would otherwise measure the new device against the dead one's
   * normals and raise symptoms about a discrepancy that is just a device swap.
   */
  forgetNodeBaselines(nodeId: number): void {
    this.baselines?.resetNode(nodeId);
    this.baselines?.save();
  }

  /** Engine-detected symptoms (M3), ranked; [] when the engine is off. */
  symptoms(): Symptom[] {
    return this.lastSymptoms;
  }

  nodeDownHeld(): number[] {
    return this.lastNodeDownHeld;
  }

  /** The symptoms the Log holds open, an onset and no end, that the last engine
   *  tick did not show (v0.82.0 review): held, or on a node it did not judge.
   *  With one of these an empty symptom list is no all-clear. An eviction, a
   *  device swap or a home-id change since the tick takes the Log's keys, and
   *  these with them. `held` is that tick's; the rest is read now. */
  unshownSymptoms(): UnshownSymptom[] {
    return this.lastUnshown.filter((u) => this.loggedSymptomKeys.has(u.key)).map(({ key, nodeId, kind, held }) => {
      const why = this.unjudgedWhy(key, nodeId, kind);
      return { nodeId, kind, why: why === 'back' && held ? 'held' : why };
    });
  }

  /** Why the last tick did not judge a symptom's node, read now: the node may
   *  have left, come back or finished its interview since (v0.82.0 review). */
  private unjudgedWhy(key: string, nodeId: number | null, kind: SymptomKind): Unjudged {
    if (nodeId == null) return 'back';
    const n = this.lastNodes.find((x) => x.nodeId === nodeId);
    if (n == null) return 'off-roster';
    // An edge cluster is judged on its members, whatever its head reads.
    if (kind === 'edge-cluster' || !this.returnedUnready.get(nodeId)?.has(key)) return 'back';
    return n.ready ? 'registry' : 'interview';
  }

  /** When the problem behind a node's RAISED node-down began (v0.82.0
   *  review): the start of the shown quiet-node handed to it, else its own
   *  dwell start, as `problemSinceMs ?? sinceMs` of the symptom reads. Read
   *  from the dwell, which the engine keeps while the node is off the roster
   *  and does not judge it, so Home Assistant's recommendation dates a summons
   *  kept through a roster blink as it did before the blink. Once the node-down
   *  has ended, or its node was evicted, the start it was served with, until
   *  auto-ping's own next tick ends the summons: several engine ticks at the
   *  default cadences, and dated from auto-ping's Dead time meanwhile it lost
   *  a hand-over's earlier start for a publish or two. */
  nodeDownSince(nodeId: number): number | null {
    const e = this.symptomState.get(`${nodeId}:node-down`);
    if (e?.latched === true) return e.handedSince ?? e.since;
    return this.endedDownSince.get(nodeId) ?? null;
  }

  /** A node's name (v0.82.0 review): the roster's; for a node off the roster
   *  that the data layer still holds (not yet evicted), its own registry
   *  device's, so a rename shows; the name the roster last gave it once Home
   *  Assistant lists no such device (it deletes the device of a node excluded,
   *  and any registry load in the eviction dwell then turned the name of a kept
   *  summons into "Node N", or into the name of an orphan an earlier
   *  replacement left on the id, which takes the slot); else null. */
  nodeName(nodeId: number): string | null {
    const on = this.lastNodes.find((n) => n.nodeId === nodeId);
    if (on != null) return on.name;
    const last = this.rosterName.get(nodeId);
    const dev = this.deviceByNodeId.get(nodeId);
    return last == null ? null : dev?.main === true ? dev.name : last;
  }

  /** M6 interference view — memoized on the ~10s sample cadence. The diurnal
   *  aggregation folds every node's coarse buckets (~26k), so it must NOT run
   *  per render frame (the screen redraws at 1 Hz). Keyed on the tick's
   *  symptom list too (v0.82.0 review): a view built before a tick was served
   *  after it for up to 10 s, so a frame drawn just before the tick read
   *  "✓ No correlated mesh degradation." beside what that tick raised. */
  interference(): InterferenceView {
    const now = Date.now();
    if (this.lastInterference && this.lastInterference.symptoms === this.lastSymptoms && now - this.lastInterference.at < 10_000) return this.lastInterference.view;
    const bgChannels =
      this.driverBgRssi && now - this.driverBgRssi.at <= 90_000 && this.driverHomeOk()
        ? this.driverBgRssi.channels
        : null;
    const coarseByNode = new Map<number, import('./evidenceStore').CoarseBucket[]>();
    if (this.evidenceStore) {
      for (const n of this.lastNodes) {
        if (n.isController) continue;
        const cb = this.evidenceStore.coarseForNode(n.nodeId);
        if (cb.length) coarseByNode.set(n.nodeId, cb);
      }
    }
    const controllerSamples = this.evidenceStore ? this.evidenceStore.controllerSamples() : [];
    const controllerCoarse = this.evidenceStore ? this.evidenceStore.controllerCoarse() : [];
    // The tick's held keys, as its symptoms: both are set by the same pass.
    const heldMesh = heldSymptoms(this.symptomState).some((h) => h.nodeId == null && h.kind === 'mesh-interference');
    const view = computeInterference({ now, bgChannels, controllerSamples, controllerCoarse, coarseByNode, symptoms: this.lastSymptoms, heldMesh });
    this.lastInterference = { at: now, symptoms: this.lastSymptoms, view };
    return view;
  }

  /** Honest engine state for the Remedy screen: whether the engine is enabled,
   *  and how many nodes have a graduated timeout baseline vs total — so the
   *  screen can distinguish "off" / "still learning" / "all healthy". */
  /**
   * The identity decision waiting on the operator, or null.
   *
   * Aggregated across the three learned stores, which always agree: they are
   * bound from one call site with one id. Read from `outcomes` first because it
   * holds the longest-lived learning and is the reason to hesitate at all.
   */
  pendingIdentity(): IdentityDecision | null {
    return this.outcomes?.pendingIdentity()
      ?? this.baselines?.pendingIdentity()
      ?? this.historyStore?.pendingIdentity()
      ?? null;
  }

  /**
   * Answer it. `keep` re-adopts the previous network's learning under the live
   * identity; `fresh` archives it and starts over. False = a store refused —
   * today that means an archive that could not be written, and the decision
   * stays pending rather than being reported as done.
   */
  resolveIdentityDecision(choice: IdentityChoice): boolean {
    if (!this.pendingIdentity()) return false;
    // An answer can change the ledger under the refresh trial's open decision
    // (a fresh start discards its open episodes, keep and resume reload its
    // learning), so no decision is scored across one (v0.75.0 review).
    this.trial?.dropOpen(null, 'mesh identity decision', Date.now());
    // …and any answer forgets the episodes' dwell starts (v0.78.0): a fresh
    // start discards the episodes, so a live symptom re-opening is a first
    // open. After keep or resume a re-open on an old dwell is judged as a first
    // open too, erring toward confounding.
    this.episodeDwellStart.clear();
    let ok = true;
    if (this.outcomes) {
      if (!this.outcomes.resolveIdentity(choice)) ok = false;
      // The ledger's fresh start reset() the episodes opened while the
      // question waited (v0.82.0 review), so what they were owed goes too:
      // their confirmation timers (confirmBurstSent follows at the next
      // engine tick) and every burst still owed (theirs, or the refresh
      // trial's, whose decision went above). It follows the ledger's own
      // answer, not `ok`: a store refusing below leaves the episodes gone all
      // the same. An rtt-degraded confirmation serves no episode and asks
      // about this network's round trip, so it stays. Keep and resume leave
      // those episodes open, and what they are owed. Through 0.81.0 a fresh
      // start kept it all: an episode confirming its end was still sent its
      // confirmation burst, and its key stayed confirming.
      else if (choice === 'fresh') {
        this.pendingResolve.clear();
        this.unjudgedSince.clear();
        for (const [id, st] of this.verifyOwed) if (!st.confirm) this.verifyOwed.delete(id);
      }
    }
    if (this.baselines && !this.baselines.resolveIdentity(choice)) ok = false;
    if (this.historyStore && !this.historyStore.resolveIdentity(choice)) ok = false;
    // Keep and resume reload the ledger, and a pre-v0.64.6 one has its
    // transient/undersampled split discarded on that load too. Announce it the
    // way the constructor does, whatever the other stores answered (v0.64.6 review).
    const idNotice = this.outcomes?.takeLoadNotice?.() ?? null;
    if (idNotice) this.pushEvent('engine', 'info', 'system', null, idNotice);
    // historyStore holds no state of its own — on `keep` the rings come back
    // only by re-reading the file here (and its 1h age gate may refuse, which
    // is honest: those are cosmetic sparklines, not learned state).
    if (ok && choice === 'keep' && this.historyStore) {
      for (const [id, h] of this.historyStore.load()) this.histByNode.set(id, h);
    }
    if (ok) {
      this.identityAsked = false;
      this.pushEvent('engine', 'info', 'system', null,
        choice === 'keep'
          ? 'mesh identity: existing learning KEPT under the new controller'
          : "mesh identity: started fresh — the previous network's files were archived");
    }
    return ok;
  }

  engineStatus(): EngineStatus {
    const now = Date.now();
    const band = bandOf(now);
    if (!this.baselines) {
      return { enabled: false, ready: 0, total: 0, timeoutReady: 0, timeoutWindowBlind: 0, rttReady: 0, rttCeiling: 0, rssiReady: 0, band, bands: N_BANDS };
    }
    // Three series, not one (v0.43.1). The single timeout count was rendered as
    // a universal "every node has a graduated baseline"; RSSI in particular can
    // be empty across the whole fleet while this reads 39/39.
    let timeoutReady = 0;
    let rttReady = 0;
    // Judged against the fixed ceiling alone (v0.79.0): no graduated band, but
    // a probe can reach the node. Not blind, and not learned either.
    let rttCeiling = 0;
    let rssiReady = 0;
    // A node too quiet to evaluate reads as CLEAR everywhere else (v0.67.0):
    // `windowTimeoutRate` returns null under MIN_WINDOW_TX and its consumers
    // skipped silently, so "38/38 ready" concealed nodes nothing was measuring.
    // Unmeasured is a third state, and it is now published. (Since v0.69.0
    // `weak-signal` no longer skips: on an unmeasured window it corroborates
    // on a recent failed delivery instead. The two return-path detectors still
    // need a rate and still skip.) Since v0.82.0 a node counts only when no
    // timeout detector rates it: its 10-minute window too thin AND no 24 h
    // missed-replies verdict (too few sends or half-hours with a send, no
    // half-hour that gave a verdict, sleeping, FLiRS or Dead, listening flag
    // unknown, or a clock stepped back). The verdict is the one the detector
    // reached on the tick whose symptoms are shown (missedReplyRated), not one
    // recomputed now against a roster polled since: a node it shows is never
    // also counted (review: a node read Dead between ticks was both).
    // It judges the day up to the newest statistics, so with none for 10 min,
    // or no engine tick (the roster poll failing), it says nothing of now: only
    // the nodes it is shown for are rated then (review: the count read 0 for a
    // day, or without end, where v0.81.0 counted every node).
    const old = (t: number | null): boolean => t != null && now - t > STATS_FEED_DEAD_MS;
    const stale = old(this.lastEngineAt) || old(this.lastStatsAt ?? this.firstEngineAt);
    const rated = stale
      ? new Set(this.lastSymptoms.filter((s) => s.kind === 'missed-replies').map((s) => s.nodeId))
      : this.missedReplyRatedIds;
    let timeoutWindowBlind = 0;
    let total = 0;
    for (const n of this.lastNodes) {
      if (n.isController) continue;
      total += 1;
      if (this.baselines.timeoutNormal(n.nodeId, now)?.ready) timeoutReady += 1;
      const rn = this.baselines.rttNormal(n.nodeId, now);
      if (rn?.ready) rttReady += 1;
      else if (rttYardstick(rn, this.rttConfirmable(n))?.basis === 'ceiling') rttCeiling += 1;
      if (this.baselines.rssiNormal(n.nodeId, now)?.ready) rssiReady += 1;
      if (windowTimeoutRate(this.evidence(n.nodeId), now) == null
        && !rated.has(n.nodeId)) timeoutWindowBlind += 1;
    }
    // An engine with no evidence store never runs: nothing to wait for.
    return { enabled: true, ready: timeoutReady, total, timeoutReady, timeoutWindowBlind, rttReady, rttCeiling, rssiReady, band, bands: N_BANDS, ran: this.carryTaken || this.evidenceStore == null, stale };
  }

  /** Fold each node's since-last-tick interval mean into its coarse ring. */
  private rollCoarse(): void {
    for (const [id, a] of this.coarseAccum) {
      const coarse = this.histLongByNode.get(id) ?? { rssi: [], rtt: [] };
      if (a.rssiN > 0) {
        coarse.rssi.push(Math.round(a.rssiSum / a.rssiN));
        if (coarse.rssi.length > COARSE_MAX) coarse.rssi.shift();
      }
      if (a.rttN > 0) {
        coarse.rtt.push(Math.round(a.rttSum / a.rttN));
        if (coarse.rtt.length > COARSE_MAX) coarse.rtt.shift();
      }
      this.histLongByNode.set(id, coarse);
    }
    this.coarseAccum.clear();
  }

  snapshot(): NodeSnapshot[] {
    return this.lastNodes;
  }

  controller(): ControllerSnapshot | null {
    return this.lastController;
  }

  ready(): boolean {
    return this.isReady;
  }

  lastError(): string | null {
    return this.lastErr;
  }

  getEntryId(): string | null {
    return this.entryId;
  }

  lastUpdated(): number | null {
    return this.lastOkAt;
  }

  /* ── action-runner resolvers (v0.3) ─────────────────────────────────────── */
  deviceIdOf(nodeId: number): string | null {
    return this.deviceByNodeId.get(nodeId)?.id ?? null;
  }
  pingEntityOf(nodeId: number): string | null {
    return this.pingEntityByNode.get(nodeId) ?? null;
  }
  /** node id → the switch/light entity a routed read targets, or null (v0.70.0). */
  readEntityOf(nodeId: number): string | null {
    return this.readEntityByNode.get(nodeId) ?? null;
  }
  /** Route an action's log line by the CALLER's provenance (v0.41.0).
   *
   *  This lived as a ternary in index.ts, where no test could reach it — and a
   *  pre-release review caught exactly that seam wired wrong, with autonomous
   *  probes still logging as the operator. A decision guarded only by review is
   *  a decision that ships broken; this one is now a function with a test. */
  logByOrigin(severity: LogEvent['severity'], nodeId: number | null, text: string, origin?: 'you' | 'engine' | 'trial'): void {
    // The refresh trial's send is the engine's, not the operator's (v0.75.0).
    if (origin === 'engine' || origin === 'trial') this.logEngineAction(severity, nodeId, text);
    else this.logAction(severity, nodeId, text);
  }

  /** Append an ENGINE-initiated write to the event ring (source 'engine',
   *  v0.41). Auto-ping used `logAction`, so every autonomous probe and every
   *  give-up notice rendered on the Log screen as "operator" — the activity
   *  log claimed the human had done what the engine did. */
  logEngineAction(severity: LogEvent['severity'], nodeId: number | null, text: string): void {
    this.pushEvent('engine', severity, 'action', nodeId, text);
  }

  /** Append an operator-action outcome to the event ring (source 'you'). */
  logAction(severity: LogEvent['severity'], nodeId: number | null, text: string): void {
    this.pushEvent('you', severity, 'action', nodeId, text);
  }

  stop(): void {
    // First: the evidence save below reads it (v0.79.5), so the shutdown save writes the dwells still waiting.
    this.stopped = true;
    this.started = false;
    // A route change still held back is logged, not lost with the process (v0.80.3).
    this.flushRouteLog(Date.now(), true);
    this.sayController(this.ctrlStatus.tick(Date.now(), true, true)); // nor the counted jams (v0.82.3)
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.coarseTimer) {
      clearInterval(this.coarseTimer);
      this.coarseTimer = null;
    }
    if (this.entityRefreshTimer) {
      clearInterval(this.entityRefreshTimer);
      this.entityRefreshTimer = null;
    }
    if (this.evidenceSampleTimer) {
      clearInterval(this.evidenceSampleTimer);
      this.evidenceSampleTimer = null;
    }
    if (this.evidenceFlushTimer) {
      clearInterval(this.evidenceFlushTimer);
      this.evidenceFlushTimer = null;
    }
    if (this.subRetryTimer) {
      clearInterval(this.subRetryTimer);
      this.subRetryTimer = null;
    }
    this.driverWs?.stop();
    // Fold any pending interval into the coarse ring, then persist BOTH tiers on
    // the way down (SIGTERM from a deploy/restart) so trends resume seamlessly.
    this.rollCoarse();
    this.historyStore?.save(this.buildHistoryMap());
    // Persist the evidence store as-is. Deliberately NO final sample: the caches
    // may be minutes stale by shutdown, and a stale snapshot under a fresh
    // timestamp would fabricate a healthy-looking window (DR).
    this.evidenceStore?.save();
    if (this.baselineFlushTimer) {
      clearInterval(this.baselineFlushTimer);
      this.baselineFlushTimer = null;
    }
    this.baselines?.save();
    if (this.outcomesFlushTimer) {
      clearInterval(this.outcomesFlushTimer);
      this.outcomesFlushTimer = null;
    }
    this.outcomes?.save();
  }

  /* ─── polling ──────────────────────────────────────────────────────── */

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    this.pollTimer = setTimeout(() => {
      void this.tick();
    }, delayMs);
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    let ok = false;
    try {
      ok = await this.refresh();
    } catch (e) {
      this.lastErr = errMsg(e);
      this.log(`refresh failed: ${this.lastErr}`);
      ok = false;
    }
    if (this.stopped) return;
    if (ok) {
      this.errStreak = 0;
      // The feeds die on a config-entry reload without the socket ever closing,
      // and nothing else re-arms them (v0.65.0). Re-arm once the roster poll is
      // answering again, so we rebuild against the driver that is now loaded.
      // The latch is cleared INSIDE the re-arm, past the throttle (v0.65.0
      // review) — a call that declines to rebuild must not also spend the only
      // record that a rebuild is owed.
      if (this.entryReloadSeen) {
        void this.rearmStatsFeeds('zwave_js config entry reloaded');
      } else if (this.statsFeedDead(Date.now())) {
        // POSITIVE CONTROL. Whatever kills the feed — a cause nobody has seen
        // yet included — ends here: silence is checked, not assumed benign.
        const silentM = Math.round((Date.now() - (this.lastStatsAt ?? 0)) / 60_000);
        void this.rearmStatsFeeds(`no statistics from any node for ${silentM}m`);
      }
      // One node's feeds, when its node object may be new (v0.79.6). It stands
      // aside while the feed set is being rebuilt or owed a rebuild.
      void this.rearmNodeFeeds();
      // An activity feed the feed set was left without (v0.79.7). It stands
      // aside while the feed set is being rebuilt or is down.
      void this.retryActivityFeeds();
      this.scheduleNext(this.refreshMs);
    } else {
      // Back off on repeated failure (e.g. dev without token, HA restarting) so
      // we don't spin the socket; capped so recovery stays timely.
      this.errStreak++;
      // The poll that succeeds after this asks for a registry load (v0.79.5, refresh).
      this.failSeq += 1;
      // Self-heal: after a few consecutive failures on an AUTO-DISCOVERED entry,
      // the id may be stale (the integration was removed + re-added, minting a
      // new entry_id + device_ids). Force a fresh discovery + registry reload.
      // A user-configured (seeded) entry is left alone.
      //
      // TWO GUARDS (v0.26, from the live 2026-07-31 zwave-js-update churn):
      //  · `not_loaded` means the entry EXISTS and is reloading (an add-on
      //    update, an integration reload) — the id is NOT stale and the caches
      //    belong to the SAME network. Re-discovering wiped every node's live
      //    stats each ~3 ticks for the whole update window. Wait it out.
      //  · once fired, do not fire again on EVERY subsequent failed tick — a
      //    multi-hour HA outage otherwise becomes a cache-wipe + forced
      //    reconnect per tick against a recovering Core. Re-arm after 5 min.
      const entryReloading = /not_loaded/.test(this.lastErr ?? '');
      // Latch it: the reload itself is transient, but the orphaned feeds it
      // leaves behind are not (v0.65.0). Cleared by the re-arm on recovery.
      // The STAMP is a second signal off the same observation: a reload is the
      // teardown half of a driver restart, and the restarting driver pings the
      // whole mesh as it comes back — an advance auto-ping must not credit to
      // the node. The driver-WS handshake is the other anchor for that window,
      // but it is unavailable precisely when the driver-WS link does not come
      // back: in the 2026-09-15 audit that cost 25 of the 28 fabricated
      // self-proven credits this release exists to stop (v0.65.0 review).
      if (entryReloading) {
        this.entryReloadSeen = true;
        this.entryReloadAt = Date.now();
      }
      const healArmed =
        this.errStreak === 3 || Date.now() - this.lastSelfHealAt >= 5 * 60_000;
      if (this.errStreak >= 3 && !this.entrySeeded && this.entryId && !entryReloading && healArmed) {
        this.lastSelfHealAt = Date.now();
        this.log('repeated failures — re-discovering zwave_js entry + reloading registries');
        this.entryId = null;
        this.registriesLoaded = false;
        // The swap check's own-device records are kept (v0.79.5): an HA Core
        // restart long enough to fail three refreshes ends here and finds the
        // same entry again, and a replace made meanwhile shows at the load the
        // first poll that succeeds after this reconnect asks for (refresh;
        // spaced, as every roster ask is). A different entry found is not
        // compared with them (ownEntryId).
        // The old entry's statistics subscriptions are stale/orphaned — drop the
        // frozen stats and re-subscribe once the new registry loads (below).
        this.statsSubscribed = false;
        this.statsByNode.clear();
        this.routeFailMark.clear();
        this.batteryByNode.clear();
        this.firmwareByNode.clear();
        // v0.22 live-state + config caches are keyed by the OLD network's
        // entity_ids / node ids — drop them so a re-discovered mesh starts clean.
        this.stateByEntityId.clear();
        this.configByNode.clear();
        this.configFetchAt.clear();
        // Force a clean reconnect so the old (still-open-socket) subscriptions —
        // controller/node stats, state_changed, notifications — are RELEASED
        // (handleClose clears the event handlers) before onReady re-subscribes.
        // Without this, re-subscribing on the same socket double-delivers every
        // activity event. It also short-circuits a wedged session's 30s heartbeat.
        this.client.reconnect();
        // NOTE: histByNode + histLongByNode are intentionally NOT cleared. They are keyed by Z-Wave
        // node id (stable across a config-entry re-discovery) and is display-only,
        // so preserving it keeps the sparkline trend continuous through a wedge —
        // the whole point of the v0.5 persistence. New samples push out old ones.
      }
      const backoff = this.refreshMs * 2 ** Math.min(this.errStreak, 5);
      this.scheduleNext(Math.max(this.refreshMs, Math.min(30_000, backoff)));
    }
  }

  private async refresh(): Promise<boolean> {
    const entryId = await this.ensureEntryId();
    if (!entryId) {
      this.lastErr = 'no zwave_js config entry found';
      return false;
    }
    await this.ensureRegistries();
    // Recover statistics subscriptions after a self-heal re-discovery (onReady
    // won't fire without a Core-WS reconnect). No-op on the normal path where
    // onReady already subscribed.
    if (!this.statsSubscribed) void this.subscribeStatistics();
    // This poll's send, in order with the status feeds' answers (v0.79.6,
    // rosterSentSeq).
    const rosterSent = ++this.feedSeq;
    // ANTI-FOOTGUN: entry_id, NOT config_entry_id.
    const net = await this.client.send<RawNetworkStatus>({
      type: 'zwave_js/network_status',
      entry_id: entryId,
    });
    const ctrl = net?.controller;
    if (!ctrl || !Array.isArray(ctrl.nodes)) {
      this.lastErr = 'network_status returned no controller/nodes';
      return false;
    }
    if (ctrl.nodes.length === 0) {
      // A degenerate empty roster would wipe the last-good view; keep it and
      // surface the condition instead (there is always at least the controller).
      this.lastErr = 'network_status returned an empty node list';
      return false;
    }
    let nodes = ctrl.nodes.map((n) => this.buildNode(n)).sort((a, b) => a.nodeId - b.nodeId);
    // Another network's roster (v0.79.8): its node ids name other devices, so
    // its readings count nothing against this network's (countStatus). The
    // home id change below clears the counts; the next poll is each node's
    // first observation.
    const otherNet = this.lastHomeId != null && ctrl.home_id != null && ctrl.home_id !== this.lastHomeId;
    // Diff status vs the previous poll → log alive/dead/asleep transitions.
    for (const n of nodes) {
      const prev = this.prevStatus.get(n.nodeId);
      // A status event heard since this poll was sent (v0.79.7). Home
      // Assistant sends it before or after the answer; `ws` hands each
      // uncompressed frame of one read to its handler before this function
      // resumes, so one sent right after the answer and read with it is
      // handled before the reading is acted on, and may be newer than it.
      // Neither the judge below nor the baseline takes this reading against
      // it: the event came from the node object Home Assistant held when it
      // was sent, and the feed's status is that event's. Only an event heard
      // after the node's live status feed was sent counts. One heard before
      // that came from an earlier feed of the node (a node's own
      // re-subscribe or a re-arm still releasing it while this poll is out),
      // and this reading reflects it: the live feed answered before this poll
      // was acted on, so this poll's answer came after the feed was sent
      // (statusSentAt). A replacement completed between such an event of the
      // failed node and this reading (inside one round trip) is left to
      // another mark or to the next status change of the new node that a poll
      // reads, and so is its count (countStatus, below).
      const heardAt = this.statusHeardAt.get(n.nodeId) ?? 0;
      const heardSince = heardAt > rosterSent && heardAt > (this.statusSentAt.get(n.nodeId) ?? 0);
      if (prev !== undefined && prev !== n.status) {
        const sev = n.status === NodeStatus.Dead ? 'error' : 'info';
        this.pushEvent('net', sev, 'status', n.nodeId, `${n.name} → ${n.statusLabel}`);
        // A change the node's status feed did not deliver (v0.79.6). The
        // roster's status is zwave-js-server-python's, which only an alive,
        // dead, sleep or wake up event of the node object changes, and Home
        // Assistant forwards each of those on the feed bound to that object,
        // on this socket, before it answers a network_status that shows it
        // (inferred from api.py and the python model: one connection, one
        // ordered send queue). A node object added on the id starts at its own
        // status with no such event (a replacement of a failed node reads
        // Alive at once: zwave-js marks it alive before adding it), so a feed
        // live since before the previous poll that did not deliver the change
        // is bound to a node object Home Assistant no longer holds: a
        // replacement no poll read not ready (the failed node read not ready
        // too). It is re-subscribed (rearmNodeFeeds); the crossing is counted
        // below, as any observation's is (v0.79.8). A
        // feed made after the previous poll was sent may have missed a change
        // made before its listener was attached (a rebuild while the
        // restarted driver marks the nodes alive): its baseline, the previous
        // reading, may predate the listener, so it is not judged by it. Nor
        // is a feed that heard a status event since this poll was sent
        // (heardSince, v0.79.7).
        const liveAt = this.statusLiveAt.get(n.nodeId);
        if (this.statusSubbed.has(n.nodeId) && !heardSince && liveAt != null && liveAt < this.rosterSentSeq && this.subStatus.get(n.nodeId) !== n.status) this.markFeedSuspect(n.nodeId);
      }
      // This reading counts against the status the node's count stands at
      // (countedStatus, v0.79.8), for every node, a status feed live or not,
      // unless a status event heard since this poll was sent may be the newer
      // (heardSince): the next poll reads past it. An event a live feed
      // delivered moved the count already, so the reading, which reflects
      // it, counts nothing more; a change that reached no feed counts here:
      // one made while the connection was down or before a new feed's
      // listener was attached, a replacement of a failed node (Alive at once)
      // and a Dead node a restarted driver reads Alive (an Unknown reading in
      // between moves nothing: countStatus). Through v0.79.7
      // only a node outside statusSubbed was counted here, against the
      // previous reading (or the status its old feed carried past its own
      // re-subscribe): a change that reached no feed was lost once a new
      // status feed answered, and a crossing a live feed counted after the
      // last reading was counted again when a reconnect, a re-arm or a failed
      // status subscribe took the node out of statusSubbed.
      if (!heardSince && !otherNet) this.countStatus(n.nodeId, n.status);
      // This reading is the live status feed's baseline (v0.79.6 review;
      // every poll since v0.79.7), for the missed-status judge above: a new
      // feed holds no status until this, and a change made before its
      // listener was attached reached no feed, so without it a later
      // replacement that reads as the last status heard (a failed node's
      // same-product replacement, Alive) would never be judged.
      // For a feed that heard every change the reading is the status it holds
      // already, as the reading reflects each event Home Assistant sent
      // before its answer (inferred, as for the judge above). Not when the
      // feed heard an event since this poll was sent (heardSince): the event
      // may be the newer. Until v0.79.7 only the first poll sent after the
      // feed answered took it, and a death read together with that poll's
      // answer gave way to the older reading, which left the death queued
      // when the node revived before the next poll. A node outside
      // statusSubbed gets none: it has no feed for the judge to read.
      if (this.statusSubbed.has(n.nodeId) && !heardSince) this.subStatus.set(n.nodeId, n.status);
      this.prevStatus.set(n.nodeId, n.status);
    }
    this.rosterSentSeq = rosterSent;
    // Departed-node eviction (review): a node absent from the roster for 5+
    // minutes has left the network (excluded, or removed as failed). Its
    // evidence must be EVICTED — node-id reuse would otherwise merge two
    // physical devices' histories and pre-satisfy the ghost detector's
    // coverage precondition. 5-min dwell rides out transient roster glitches.
    // replace_failed_node takes the id off the roster too, between the
    // failed node's removal and the new node's addition: zwave-js emits
    // "node removed" (reason Replaced) and deletes the node, then assigns the
    // new one its SUC return routes and runs the security bootstrap before
    // it emits "node added" (Controller.ts replaceFailedNodeTask), and
    // network_status lists zwave-js-server-python's controller.nodes, which
    // drops the id at the one and adds it back at the other. Without security,
    // or with a quick S0 bootstrap, the gap can fall between two polls; an S2
    // bootstrap waits up to 240 s (TAI1) for the grant and up to 240 s (TAI2)
    // for the PIN, so its gap can outlast the dwell, and is then evicted here
    // like a departure. The first poll that misses
    // the id marks its feeds suspect (v0.79.6, below), and the replacement
    // comes back Alive and not ready (returnedUnready). A replacement that HA
    // registers as another device is caught at the registry load sent once it
    // reads ready (forgetSwappedDevice), which the roster asks for below,
    // while the add-on keeps running: an add-on restart before that load
    // leaves nothing to compare against. One HA keeps as the same device
    // keeps the failed device's state unless the gap was evicted.
    {
      const present = new Set(nodes.map((n) => n.nodeId));
      const now = Date.now();
      // REGISTRY LOADS THE ROSTER ASKS FOR (v0.79.5). A swap shows only at a
      // load, and Home Assistant files a node's interviewed hardware ids when
      // the node becomes ready (zwave_js async_on_node_ready registers it).
      // The load runs in this poll, below, before the roster is published.
      const homeNow = ctrl.home_id ?? null;
      let ask = false;
      // An evicted id back on the roster: the eviction is consumed against
      // the device the node came back on, so a later swap on the id is one.
      // The load clears every mark, and an id is only marked while it is off
      // the roster, so this asks once.
      for (const id of this.evictedSinceLoad) if (present.has(id)) { ask = true; break; }
      // A roster id with no own-device record of this network: a node first
      // included since the last load, or one whose eviction a load consumed
      // while it was away. Recorded now, a later replace on it is a swap. One
      // ask per id while it stays on the roster, so a node Home Assistant
      // never registers does not refetch every poll. A roster id with a
      // record but no device as last loaded asks once too (v0.79.6 review): a
      // node excluded and included again on its id inside the eviction dwell,
      // a load run while it was away. Its feeds stay on the excluded node's
      // object until a load gives it its device back (rearmNodeFeeds skips a
      // node with none).
      for (const n of nodes) {
        if ((this.ownRecordOf(n.nodeId, homeNow) != null && this.deviceByNodeId.has(n.nodeId)) || this.askedUnrecorded.has(n.nodeId)) continue;
        this.askedUnrecorded.add(n.nodeId);
        ask = true;
      }
      for (const id of [...this.askedUnrecorded]) if (!present.has(id)) this.askedUnrecorded.delete(id);
      // A node's ready going false→true: a replacement, a re-interview or a
      // node included, now registered with its hardware ids. Home Assistant
      // setting the integration up again re-registers every node and sweeps
      // orphans, and network_status succeeds only once the entry is loaded,
      // which is after that setup (zwave_js async_setup_entry awaits it before
      // Home Assistant marks the entry loaded), so two more cases ask:
      // - a poll that succeeds after failed ones with no load sent since them
      //   (an entry reload, or a Core restart the polls saw fail);
      // - the first poll that succeeds after a reconnect: the reconnect's own
      //   load can run before the integration is set up again (a Core
      //   restart). One more load per reconnect.
      // Every change seen in one poll is one load; spaced by
      // ROSTER_LOAD_SPACING_MS, one asked sooner waits for the first poll
      // past it (and the engine may read the node before that load).
      for (const n of nodes) {
        // A node's cached configuration parameters go with any change of its
        // ready (v0.79.5): a replacement starting its interview (false) must
        // not be offered the failed product's, and one fetched while it was
        // interviewing holds only what was read so far, so the interview done
        // (true) asks again. A fetch still out is discarded (fetchConfigParams).
        const readyWas = this.prevReady.get(n.nodeId);
        if (readyWas != null && readyWas !== n.ready) { this.configByNode.delete(n.nodeId); this.configFetchAt.delete(n.nodeId); }
        // An interview started (v0.79.6): a re-interview of the same node
        // object, or a node added on the id (a replacement), which is another.
        // Both are re-subscribed (rearmNodeFeeds); for the same object that is
        // one more subscribe and release.
        if (readyWas === true && !n.ready) this.markFeedSuspect(n.nodeId);
        // Removed by the operator, and no poll saw the id off the roster
        // (v0.82.0 review). Only a failed node can be removed, so an id that
        // reads anything but Dead is the device included on it since; handing
        // the old one over is right on a reading older than the removal too.
        // The mark, left standing, made a departure of the new device's first
        // roster blink.
        if (n.status !== NodeStatus.Dead && this.removedNodes.delete(n.nodeId)) this.noteOtherDevice(n.nodeId, now);
        if (n.ready && this.prevReady.get(n.nodeId) === false) this.readyLoadHeld = true;
        this.prevReady.set(n.nodeId, n.ready);
      }
      for (const [id, was] of this.prevReady) {
        if (present.has(id)) continue;
        if (was) this.readyAtLoss.add(id);
        this.prevReady.set(id, false);
      }
      if (this.readyLoadHeld || this.failSeq !== this.failSeqAtLoad || this.reconnects !== this.reconnectsAtAsk) {
        const since = now - this.rosterLoadAt;
        if (since >= ROSTER_LOAD_SPACING_MS || since < 0) {
          this.readyLoadHeld = false;
          this.rosterLoadAt = now;
          ask = true;
        }
      }
      // The first home id bound, after a load that admitted another home id's
      // devices (buildRegistryMaps): load again with the home id known.
      if (this.lastHomeId == null && homeNow != null && [...this.loadedHomes].some((h) => h !== String(homeNow))) ask = true;
      if (ask) {
        this.askRegistryLoad();
        // The load asked here is sent after this poll's network_status
        // answered, which is after every reconnect counted so far.
        this.reconnectsAtAsk = this.reconnects;
      }
      for (const id of [...this.prevStatus.keys()]) {
        if (present.has(id)) {
          // Back after an absence, read not ready: another node object,
          // interviewed (v0.82.0). Its ready was set above. The keys logged
          // now are those of the device that left; a later return keeps them.
          if (this.missingSince.has(id) && this.prevReady.get(id) !== true) {
            if (!this.returnedUnready.has(id)) {
              const keys = [...this.loggedSymptomKeys.keys()].filter((k) => k.startsWith(`${id}:`));
              if (keys.length > 0) this.returnedUnready.set(id, new Set(keys));
            }
            // Auto-ping's record is the failed device's too (v0.82.0 review):
            // a ladder ping it was sent was judged against the replacement,
            // which had never been pinged, and its two read revivals withheld
            // the replacement's routed reads and headed its summons. A Dead
            // node that was not ready before the gap either may be the same
            // one, never interviewed, so it keeps its outage and its summons.
            if (this.readyAtLoss.has(id) || this.prevStatus.get(id) !== NodeStatus.Dead) {
              this.noteOtherDevice(id, now);
            }
          }
          this.missingSince.delete(id);
          this.readyAtLoss.delete(id);
          continue;
        }
        // The operator's own removal (v0.82.0), at the first poll that no
        // longer lists the node: auto-ping drops its summons and ladder now.
        // Whatever comes back on the id is another device (v0.82.0 review).
        if (this.removedNodes.delete(id)) this.noteOtherDevice(id, now);
        const since = this.missingSince.get(id);
        if (since == null) {
          this.missingSince.set(id, now);
          // A node back on the id may be another node object (v0.79.6).
          this.markFeedSuspect(id);
        } else if (now - since > this.evictAfterMs) {
          this.log(`node ${id} left the network — evicting its evidence + caches`);
          this.evictedSinceLoad.add(id);
          // …and auto-ping's bookkeeping, at its next tick (v0.82.0).
          this.departedNodes.add(id);
          this.evidenceStore?.evictNode(id);
          // Its dwells too (v0.79.3): a raised node-down is held through an
          // Unknown reading now, so a device that reuses the id would re-raise
          // it while it is interviewed — and it would be carried.
          forgetNode(this.symptomState, id);
          // Its logged symptoms leave the Log screen with no event of their own
          // (v0.82.0 review): none ended, and the departure is logged. The
          // add-on's own log says each was dropped (v0.82.1).
          this.dropLoggedSymptoms('its node left the network', `${id}:`);
          // Baselines too (v0.35 review): the onNodeRemoved hook only covers a
          // removal issued from THIS TUI. A node excluded or removed from HA's
          // own UI arrives here with its learned normals still keyed to the id
          // — and a re-include on that id is different hardware measured
          // against a dead device's yardstick. (replace_failed_node arrives
          // here only when its gap outlasts the dwell; otherwise see
          // forgetSwappedDevice.)
          // Idempotent with the hook; the 5-minute dwell above is what makes
          // this safe against a transient roster glitch wiping weeks of
          // learning.
          this.forgetNodeBaselines(id);
          this.statsByNode.delete(id);
          this.routeFailMark.delete(id);
          this.histByNode.delete(id);
          this.histLongByNode.delete(id);
          this.coarseAccum.delete(id);
          this.batteryByNode.delete(id);
          this.firmwareByNode.delete(id);
          // v0.22 config cache is node-id-keyed too — a reused id would otherwise
          // keep serving the DEPARTED device's parameters (the 'ready' state is
          // terminal, never re-fetched), and buildRegistryMaps' prune can't help
          // because the reused id IS present in the new registry.
          this.configByNode.delete(id);
          this.configFetchAt.delete(id);
          // Live-state is entity-id-keyed (new devices mint new entity_ids, so no
          // cross-device aliasing), but drop the departed device's entries so they
          // don't linger if the registry never reloads. The node's list holds
          // its endpoint children's entities too.
          for (const e of this.entitiesByNodeId.get(id) ?? []) this.stateByEntityId.delete(e.entityId);
          this.flapAccum.delete(id);
          this.routeChangeAccum.delete(id);
          this.s2Accum.delete(id);
          this.measurementRerouteAt.delete(id);
          this.rttConfirmAt.delete(id);
          this.measurementSent.delete(id);
          this.lastProbeAt.delete(id);
          this.plannedProbeAt.delete(id);
          this.ourTxReport.delete(id);
          this.measurementReroutes.delete(id);
          // A held route change is the departed node's, not its successor's.
          this.routeLog.delete(id);
          this.subStatus.delete(id);
          // Its count starts again with the next node on the id (v0.79.8),
          // and its deaths still queued for the auto-ping runner go: no
          // revival of this node will clear them, and one of a node included
          // on the id later would hand them over as this node's. Cleared ones
          // stay for the runner's next drain: this node did revive. Through
          // v0.79.7 they stayed queued, cleared by the next node's revival or
          // pushed out only by DEAD_EVENTS_MAX.
          this.countedStatus.delete(id);
          this.deadEvents = this.deadEvents.filter((e) => e.nodeId !== id || e.cleared);
          this.statusSubbed.delete(id);
          this.statsSubbedNodes.delete(id);
          this.pendingNodeSubs.delete(id);
          // Its feeds are bound to a node object Home Assistant no longer
          // holds (v0.79.6): released. A node included on the id later has no
          // feeds, and rearmNodeFeeds subscribes it.
          for (const sub of this.nodeFeedSubs.get(id)?.subs ?? []) void sub.unsubscribe().catch(() => {});
          this.nodeFeedSubs.delete(id);
          this.prevSampleSig.delete(id);
          this.prevStatus.delete(id);
          this.rosterName.delete(id);
          this.prevReady.delete(id);
          this.missingSince.delete(id);
          this.returnedUnready.delete(id);
          this.otherDeviceAt.delete(id);
          this.driverLastSeen.delete(id);
          this.driverListening.delete(id);
          this.driverDeclared.delete(id);
          this.driverRefreshQueries.delete(id);
          // The refresh trial's open decision on a departed node cannot be
          // scored: lost (v0.75.0).
          this.trial?.dropOpen(id, 'node left the mesh', Date.now());
          this.sleeperLatch.delete(id);
          this.dupDrops.delete(id);
          // M5: abandon any open episodes for the departed node — their after-
          // window would be empty, and a node-id reuse must start clean
          // (mirrors the evidence eviction).
          const lostOpen = this.outcomes
            ? this.outcomes.openEpisodes().filter((ep) => ep.nodeId === id).length
            : 0;
          if (this.outcomes) {
            for (const ep of this.outcomes.openEpisodes()) {
              if (ep.nodeId === id) { this.outcomes.abandon(ep.nodeId, ep.kind); this.pendingResolve.delete(ep.key); }
            }
          }
          // Its owed probes too (v0.82.0 review): they served the abandoned
          // episodes, and a device on the freed id would inherit the debt.
          this.verifyOwed.delete(id);
          // ON THE RECORD, not only in stdout (v0.53.0). This throws away weeks
          // of learned baselines, the persisted evidence ring and any in-flight
          // ledger episode; the sibling home-id purge pushes a Log event and
          // this one did not, so from inside the TUI the loss was invisible.
          //
          // nodeId is NULL deliberately: the Log's node column resolves LIVE
          // against the roster, and this is the one path built FOR node-id
          // reuse — `nodeId: id` would print the REPLACEMENT device's name
          // beside "node 23 left the network". The id belongs in the text,
          // which is frozen at push time. Count first: the row clips at ~46
          // columns of text at 80x24, so a trailing count would never render.
          this.pushEvent('engine', 'info', 'system', null,
            lostOpen > 0
              ? `${lostOpen} in-flight episode${lostOpen === 1 ? '' : 's'} + node ${id}'s baselines discarded — it left the network`
              : `node ${id} left the network — its baselines + evidence discarded`);
        }
      }
    }
    // The load the roster asked for runs in this poll (v0.79.5), before the
    // roster the engine reads is published: a swap is acted on before the
    // replacement's first reading can log the failed device's node-down as
    // cleared. Not while the home id is changing (the branch below starts the
    // records afresh and asks for its own load) or not yet bound (the first
    // poll of a run that succeeds; the run's own load came before it, perhaps
    // before failed polls): then the next poll's load serves it. Limit:
    // zwave-js marks a replacement alive before it adds it (Controller.ts),
    // so one whose interview spans an engine tick is read Alive before Home
    // Assistant lists its hardware ids, and a node-down raised for the failed
    // device ends then. The Log does not judge what it had logged for the id
    // meanwhile when a poll saw the id off the roster (returnedUnready); one
    // whose gap falls between two polls (no security, or a quick S0
    // bootstrap) is judged at once, and its failed device's node-down is
    // logged as cleared.
    if (!this.registriesLoaded && this.lastHomeId != null && ctrl.home_id === this.lastHomeId) {
      await this.ensureRegistries();
      // A fetch that was already out when the ask was made does not serve it.
      if (!this.registriesLoaded) await this.ensureRegistries();
      nodes = ctrl.nodes.map((n) => this.buildNode(n)).sort((a, b) => a.nodeId - b.nodeId);
    }
    this.lastNodes = nodes;
    // From the roster as published (v0.82.0 review): the load above can rename.
    for (const n of nodes) this.rosterName.set(n.nodeId, n.name);
    this.lastController = this.buildController(ctrl);
    // Network-identity guard: the per-node stats + sparkline history are keyed
    // by numeric node id. If the controller's home_id changes, those ids now
    // refer to a DIFFERENT physical network (stick swap / different NVM backup
    // restore), so the caches would alias one node's data onto another. Drop
    // them on an identity change only — NOT on a plain reconnect, where home_id
    // is stable (that's what lets v0.5 persistence survive an HA-Core restart).
    const homeId = this.lastController.homeId;
    if (homeId != null) {
      // BIND BEFORE THE WIPE BRANCH — the order is load-bearing. The branch
      // below calls `outcomes.reset(); outcomes.save();`, which writes the
      // EMPTY ledger through to /data. Binding afterwards would archive a file
      // that had already been emptied, so the feature meant to preserve the
      // previous network's learning would have preserved nothing. Each bind
      // archives the old file and resets its own store; the branch's own
      // resets below are then redundant but harmless.
      //
      // These fire on the FIRST known id too, which is the case the in-memory
      // `lastHomeId` guard structurally cannot catch: a stick swapped while the
      // add-on was STOPPED reaches this line with lastHomeId still null, and
      // only the persisted tag can tell the two networks apart.
      //
      // Count the in-flight episodes BEFORE binding, for the same reason the
      // count exists at all (v0.44.0): bindHomeId resets the ledger, so reading
      // it afterwards reports 0 and the operator watches experiments vanish
      // with nothing saying they existed. The bind moved the wipe earlier; the
      // count has to move with it.
      const lostOpen = this.outcomes?.openEpisodes().length ?? 0;
      // A different mesh: the refresh trial's open decision refers to a node
      // id that now means another device (v0.75.0 review) — lost, before the
      // binds below reset the ledger under it.
      if (this.lastHomeId != null && homeId !== this.lastHomeId) this.trial?.dropOpen(null, 'mesh identity changed', Date.now());
      this.evidenceStore?.bindHomeId(homeId);
      this.baselines?.bindHomeId(homeId);
      this.outcomes?.bindHomeId(homeId);
      if (this.historyStore?.bindHomeId(homeId)) {
        // The rings are this store's state, not the file's — drop them here.
        this.histByNode.clear();
        this.histLongByNode.clear();
        this.histDirty = true;
      }
      // Announce the question ONCE per pending decision. Without the latch this
      // is a controller poll, so it would repeat the same line every few
      // seconds and bury the Log it is trying to reach the operator through.
      const pend = this.pendingIdentity();
      if (pend && !this.identityAsked) {
        this.identityAsked = true;
        this.log(`controller identity ${pend.previous} → ${pend.live}: learned state is HELD pending a decision — nothing has been written or discarded`);
        this.pushEvent('engine', 'warn', 'system', null,
          'mesh identity changed — choose Keep or Start fresh in the Actions menu');
      } else if (!pend) {
        this.identityAsked = false;
      }
      if (this.lastHomeId != null && homeId !== this.lastHomeId) {
        this.log(`controller home_id ${this.lastHomeId} → ${homeId} (network changed) — resetting caches + registries`);
        this.statsByNode.clear();
        this.routeFailMark.clear();
        this.batteryByNode.clear();
        this.histByNode.clear();
        this.histLongByNode.clear();
        this.coarseAccum.clear();
        this.firmwareByNode.clear();
        // v0.22 live-state + config caches belong to the OLD network's entities.
        this.stateByEntityId.clear();
        this.configByNode.clear();
        this.configFetchAt.clear();
        // Evidence accumulators are node-id-keyed too.
        this.flapAccum.clear();
        this.routeChangeAccum.clear();
        this.s2Accum.clear();
        this.measurementRerouteAt.clear();
        this.episodeDwellStart.clear();
        this.rttConfirmAt.clear();
        // Every owed probe is the old network's (v0.82.0 review): a
        // confirmation asks about one of its round trips, and a burst serves
        // one of its episodes or the refresh trial's decision, both discarded
        // here. Through 0.81.0 only the confirmations went, and a burst still
        // owed was sent to any node on the same id on the new network (with
        // none there, it was handed out unsent).
        // (confirmBurstSent follows pendingResolve, cleared below: the next
        // engine tick drops every key not confirming.)
        this.verifyOwed.clear();
        this.measurementSent.clear();
        this.lastProbeAt.clear();
        this.plannedProbeAt.clear();
        this.ourTxReport.clear();
        this.measurementReroutes.clear();
        this.deadEvents = [];
        // Held route changes are the old network's.
        this.routeLog.clear();
        this.subStatus.clear();
        this.countedStatus.clear();
        this.prevSampleSig.clear();
        this.missingSince.clear();
        this.returnedUnready.clear();
        this.readyAtLoss.clear();
        this.otherDeviceAt.clear();
        // The controller cache belongs to the OLD network — post-reset samples
        // must not be recorded from its counters (review).
        this.ctrlStats = null;
        this.prevCtrlStatsRef = null;
        // Driver-WS telemetry is node-id-keyed too; the homeId guard will
        // re-validate feeds against the NEW network.
        this.driverBgRssi = null;
        this.driverLastSeen.clear();
        this.driverListening.clear();
        this.driverDeclared.clear();
        this.driverRefreshQueries.clear();
        this.sleeperLatch.clear();
        this.dupDrops.clear();
        // M3 engine state is node-id-keyed — a different network invalidates it.
        this.baselines?.reset();
        this.symptomState.clear();
        this.symptomState.problems?.clear();
        this.symptomState.shared?.clear();
        this.lastSymptoms = [];
        this.missedReplyRatedIds = new Set();
        // A network change WIPES state; it does not "resolve" symptoms. No
        // clearance events on this path — the old mesh's symptoms did not end,
        // they stopped being ours to know about.
        this.dropLoggedSymptoms('another network');
        // M5 ledger is per-mesh too — wipe episodes + learned efficacy AND
        // persist the empty state, else a restart would reload the OLD network's
        // learning from /data (the reset must write THROUGH to disk).
        // Count what is being thrown away BEFORE reset() clears the map
        // (v0.44.0). In-flight episodes died silently here: an operator could
        // watch three experiments vanish with nothing on any screen or in the
        // log saying they had ever existed, let alone why.
        this.outcomes?.reset();
        this.outcomes?.save();
        this.pendingResolve.clear();
        this.unjudgedSince.clear();
        this.endedDownSince.clear();
        if (lostOpen > 0) {
          this.pushEvent('engine', 'info', 'system', null,
            `${lostOpen} in-flight episode${lostOpen === 1 ? '' : 's'} discarded — the mesh identity changed`);
        }
        // M6 interference view is derived from this network's evidence — drop the
        // memoized snapshot so it recomputes against the new network immediately.
        this.lastInterference = null;
        // The new network gets a fresh homeId cross-check; restart the driver
        // client so it re-handshakes and re-validates (start() after stop() is
        // supported — see driverWsClient.stop()). The previous server's home
        // id goes too (v0.79.6): a read of the cross-check before the new
        // handshake compared it with the new one, and after a stick swap,
        // which moves the driver server to the new network as well, proved a
        // mismatch that was not there, purging the telemetry and stopping the
        // client for the rest of the run.
        this.driverHomeMismatch = false;
        this.driverHomeId = null;
        this.driverWs?.stop();
        this.driverWs?.start();
        // Every node of the old network goes from auto-ping too (v0.82.0): an
        // id absent from the new roster would keep its summons, since
        // auto-ping keeps a node off the roster until it is handed over, and
        // one on both names another device.
        for (const id of this.prevStatus.keys()) this.departedNodes.add(id);
        this.removedNodes.clear();
        this.prevStatus.clear(); // else the first poll logs spurious status transitions
        this.rosterName.clear();
        // The registry-derived maps (entityIndex/deviceByNodeId/…) are now stale:
        // the new network's entity_ids won't be in entityIndex, so the activity
        // log's value capture would go DARK. Force a full re-discovery + a clean
        // re-subscribe against the new device_ids via a reconnect (onReady resets
        // registriesLoaded + statsSubscribed and rebuilds everything — and, as in
        // the self-heal path, this releases the old subscriptions cleanly).
        // The swap check's own-device records go too (v0.79.5): the new
        // network's devices are not replacements of the old network's. Its
        // nodes are read afresh for the roster's registry asks.
        this.prevReady.clear();
        this.askedUnrecorded.clear();
        this.readyLoadHeld = false;
        this.forgetOwnDevices();
        this.registriesLoaded = false;
        this.client.reconnect();
      }
      this.lastHomeId = homeId;
    }
    this.lastErr = null;
    this.isReady = true;
    this.lastOkAt = Date.now();
    return true;
  }

  /**
   * The discovery and the registry join in flight, shared (v0.75.3 log review).
   * The boot tick and the on-ready callback both ask the moment the socket
   * authenticates, and each check sets its flag only after its own reply — so
   * every connect fetched twice. A request parked before authentication goes
   * out on the new connection, as fresh as one made after it; a request on a
   * socket that closes is rejected (haWsClient), so the next call fetches again.
   */
  private entryIdInFlight: Promise<string | null> | null = null;
  private registriesInFlight: Promise<void> | null = null;

  private ensureEntryId(): Promise<string | null> {
    if (this.entryId) return Promise.resolve(this.entryId);
    return (this.entryIdInFlight ??= this.fetchEntryId().finally(() => { this.entryIdInFlight = null; }));
  }

  private async fetchEntryId(): Promise<string | null> {
    const entries = await this.client.send<RawConfigEntry[]>({ type: 'config_entries/get' });
    const zwave = (entries ?? []).filter((e) => e.domain === 'zwave_js');
    const chosen = zwave.find((e) => e.state === 'loaded') ?? zwave[0];
    this.entryId = chosen?.entry_id ?? null;
    if (this.entryId) this.log(`discovered zwave_js entry_id=${this.entryId}`);
    return this.entryId;
  }

  private ensureRegistries(): Promise<void> {
    if (this.registriesLoaded) return Promise.resolve();
    return (this.registriesInFlight ??= this.fetchRegistries().finally(() => { this.registriesInFlight = null; }));
  }

  private async fetchRegistries(): Promise<void> {
    const asks = this.registryAsks;
    this.failSeqAtLoad = this.failSeq;
    // The ids read ready when the list is asked for (v0.82.0): Home Assistant
    // has filed their interviewed hardware ids by then.
    const readyAtSend = [...this.returnedUnready.keys()].filter((id) => this.prevReady.get(id) === true);
    const [devices, entities] = await Promise.all([
      this.client.send<RawDevice[]>({ type: 'config/device_registry/list' }),
      this.client.send<RawEntity[]>({ type: 'config/entity_registry/list' }),
    ]);
    this.buildRegistryMaps(devices ?? [], entities ?? []);
    // Their swap, if any, was acted on above: the Log judges them again.
    for (const id of readyAtSend) this.returnedUnready.delete(id);
    // An ask made while this fetch was out is still owed (v0.79.5).
    this.registriesLoaded = this.registryAsks === asks;
    this.log(`registry join: ${this.deviceByNodeId.size} z-wave nodes, ${this.entityCount} entities`);
  }

  /** Ask for a registry load (v0.79.5): the next ensureRegistries fetches, and
   *  a fetch already out when the ask is made does not count as it. */
  private askRegistryLoad(): void {
    this.registriesLoaded = false;
    this.registryAsks += 1;
  }

  /** A node's own-device record, when it was made from a device of the given
   *  home id (v0.79.5): a record of another home id's device counts as none.
   *  Any record counts while the home id is not known. */
  private ownRecordOf(nodeId: number, homeId: number | null): OwnRecord | null {
    const rec = this.ownByNode.get(nodeId);
    return rec != null && (homeId == null || rec.home === String(homeId)) ? rec : null;
  }

  private buildRegistryMaps(devices: RawDevice[], entities: RawEntity[]): void {
    const deviceByNodeId = new Map<number, DeviceRec>();
    const deviceIdToNodeId = new Map<string, number>();
    /** device id → its parent device id, for child devices filed under a node. */
    const parentOf = new Map<string, string>();
    // Only the bound network's devices once its home id is known (v0.79.5). A
    // zwave_js entry whose controller changed is an unknown controller to
    // Home Assistant: the integration's setup skips its orphan sweep, so the
    // old network's devices stay listed under the entry until the
    // migrate_unique_id repair is fixed, on ids the new network may reuse.
    // Left out, they hold no node's slot and join no entity to a node.
    // Every device is admitted while the home id is not known (a run's first
    // load comes before its first roster), and when none of the bound home
    // id's own devices is listed (nothing registered yet, or an identifier
    // spelled otherwise): as before the filter.
    const boundHome = this.lastHomeId != null ? String(this.lastHomeId) : null;
    const homeListed = boundHome != null
      && devices.some((d) => deviceInEntry(d, this.entryId) && isMainNodeDevice(d) && homeIdOfDevice(d) === boundHome);
    const homes = new Set<string>();
    for (const d of devices) {
      // Only this network's devices (v0.79.5): another zwave_js config entry
      // is another network, whose `<home_id>-<node_id>` ids name its own nodes.
      if (!deviceInEntry(d, this.entryId)) continue;
      const nodeId = nodeIdOfDevice(d);
      if (nodeId == null) continue;
      const home = homeIdOfDevice(d);
      if (homeListed && home !== boundHome) continue;
      if (home != null) homes.add(home);
      // The node's own device holds its slot (v0.79.5): an endpoint child or a
      // stripped orphan filed under the same id joins its entities to the
      // node's entity→node maps (the activity log, the routed-read target,
      // battery, ping, firmware) but does not stand for it while the node's own
      // device is listed, whatever the order; with none listed, the last device
      // filed under the id does. The node's entity list is its slot device's
      // and its endpoint children's (parent_device_id, HA 2026.11+).
      const main = isMainNodeDevice(d);
      if (typeof d.parent_device_id === 'string') parentOf.set(d.id, d.parent_device_id);
      deviceIdToNodeId.set(d.id, nodeId);
      if (deviceByNodeId.get(nodeId)?.main === true && !main) continue;
      deviceByNodeId.set(nodeId, {
        id: d.id,
        main,
        home,
        hw: hardwareIdOfDevice(d),
        name: sanitizeLabel(d.name_by_user || d.name || `Node ${nodeId}`),
        // Sanitize these too — they reach the Detail/Controller frames and are
        // externally sourced (device DB / user config).
        area: d.area_id ? sanitizeLabel(d.area_id) : null,
        manufacturer: d.manufacturer ? sanitizeLabel(d.manufacturer) : null,
        model: d.model ? sanitizeLabel(d.model) : null,
      });
    }

    const entitiesByNodeId = new Map<number, NodeEntity[]>();
    // Rebuilt fresh on every (re)join so a removed node leaves no stale mapping.
    this.updateEntitiesByNode.clear();
    this.updateEntityToNode.clear();
    this.entityIndex.clear();
    // The battery/ping reverse maps are fully regenerated from the entity loop
    // below, so clear them here too (v0.26 assessment fix). Left uncleared, a
    // renamed or removed battery sensor / ping button kept a stale entity_id→
    // node (or node→entity_id) mapping across a registry rebuild — and on a
    // home_id network reset, mappings for a DIFFERENT network entirely.
    this.batteryEntityToNode.clear();
    this.pingEntityByNode.clear();
    this.readEntityByNode.clear();
    const readEndpoint = new Map<number, number>();
    let count = 0;
    for (const e of entities) {
      if (e.platform !== 'zwave_js') continue;
      if (e.disabled_by != null) continue; // skip disabled diagnostics — keep the list meaningful
      if (!e.device_id || !deviceIdToNodeId.has(e.device_id)) continue;
      const domain = e.entity_id.split('.')[0];
      const friendly = sanitizeLabel(e.original_name ?? e.name ?? '') || undefined;
      // The node's entity list (v0.79.5): the slot device's entities and those
      // of its endpoint children. An orphan's, and a child of another device's,
      // belong to other hardware and are left out.
      {
        const nid = deviceIdToNodeId.get(e.device_id)!;
        const slotId = deviceByNodeId.get(nid)!.id;
        if (e.device_id === slotId || parentOf.get(e.device_id) === slotId) {
          const list = entitiesByNodeId.get(nid) ?? [];
          list.push({ entityId: e.entity_id, domain, name: friendly });
          entitiesByNodeId.set(nid, list);
        }
      }
      // Index for the activity log's state_changed → value-event mapping.
      this.entityIndex.set(e.entity_id, {
        nodeId: deviceIdToNodeId.get(e.device_id)!,
        name: friendly ?? e.entity_id,
        domain,
      });
      // The value a ROUTED READ targets (v0.70.0): the node's own Binary (37) or
      // Multilevel (38) Switch `currentValue`, identified by the unique_id HA
      // builds from the value id, so a match proves the entity's primary value
      // IS that value. `refresh_value` on it is one Get and changes nothing.
      // Config-parameter switches (CC 112), node-level entities (status, ping,
      // firmware) and switch_as_x wrappers (a different platform, filtered above)
      // never match. Lowest endpoint wins, for a stable choice.
      {
        const rv = /^\d+\.(\d+)-(37|38)-(\d+)-currentValue$/.exec(e.unique_id ?? '');
        const nodeId = deviceIdToNodeId.get(e.device_id)!;
        if (rv && Number(rv[1]) === nodeId && (domain === 'switch' || domain === 'light')) {
          const ep = Number(rv[3]);
          const prev = readEndpoint.get(nodeId);
          if (prev == null || ep < prev) { readEndpoint.set(nodeId, ep); this.readEntityByNode.set(nodeId, e.entity_id); }
        }
      }
      count++;
      // Remember the battery-level sensor so we can read its % from get_states.
      if (e.entity_id.startsWith('sensor.') && /battery/i.test(e.entity_id)) {
        this.batteryEntityToNode.set(e.entity_id, deviceIdToNodeId.get(e.device_id)!);
      }
      // Remember the ping button for the v0.3 ping action.
      if (e.entity_id.startsWith('button.') && /ping/i.test(e.entity_id)) {
        this.pingEntityByNode.set(deviceIdToNodeId.get(e.device_id)!, e.entity_id);
      }
      // Remember the firmware update entity/-ies (device_class 'firmware', read
      // from get_states). These are `zwave_js`-platform update.* entities on a
      // node device — the add-on/integration `update.*` entities are a different
      // platform and aren't on a node device, so they never land here.
      if (e.entity_id.startsWith('update.')) {
        const nid = deviceIdToNodeId.get(e.device_id)!;
        const arr = this.updateEntitiesByNode.get(nid) ?? [];
        arr.push(e.entity_id);
        this.updateEntitiesByNode.set(nid, arr);
        this.updateEntityToNode.set(e.entity_id, nid);
      }
    }

    const oldDeviceByNodeId = this.deviceByNodeId; // captured BEFORE overwrite (device-change eviction)
    this.deviceByNodeId = deviceByNodeId;
    this.deviceIdToNodeId = deviceIdToNodeId;
    this.entitiesByNodeId = entitiesByNodeId;
    this.entityCount = count;
    this.loadedHomes = homes;
    // v0.22: prune live-state to what the fresh registry still knows, so entities
    // removed from the mesh can't leak memory across registry reloads (surviving
    // entries are kept — no Detail flicker).
    for (const eid of this.stateByEntityId.keys()) {
      if (!this.entityIndex.has(eid)) this.stateByEntityId.delete(eid);
    }
    // v0.22: evict the node-id-keyed config cache whenever a node's backing HA
    // device_id CHANGES — not just when the node departs. This is the robust
    // close for node-id reuse when a replace HA registers as another product
    // keeps the id but swaps the device (A→B; an exclude→include gets back the
    // device id HA restores, so forgetSwappedDevice drops its cache) AND for a
    // node that had no device at first Detail view and later gained one
    // (null→present) — a stale 'ready' or terminal 'unsupported' entry would
    // otherwise serve the wrong device or stay stuck forever (both confirmed by
    // adversarial review). Absent→null is a change too, so this also subsumes
    // the plain removed-node prune.
    for (const nid of this.configByNode.keys()) {
      const oldDevId = oldDeviceByNodeId.get(nid)?.id ?? null;
      const newDevId = deviceByNodeId.get(nid)?.id ?? null;
      if (oldDevId !== newDevId) {
        this.configByNode.delete(nid);
        this.configFetchAt.delete(nid);
      }
    }
    // A DEVICE SWAP (v0.79.5): Home Assistant filed the id under another own
    // device between two loads, or gave its own device other hardware ids.
    // What was learned or is waiting about the old device goes with it. Each
    // id is judged against its record in ownByNode, the node's own device as
    // of the last load that listed one.
    // - An id has no record at the first load, while no own device has been
    //   listed on it (null→B is no swap), and once its eviction is consumed
    //   here (that state went with the departed device, so what is on the id
    //   now is the new device's). A record of a device of another home id
    //   counts as none: a controller changed under the same entry leaves the
    //   old network's devices listed, and the new network's device on a
    //   reused id is no replacement of them. A load that lists no device on
    //   the id (A→null), or only a child or an orphan, judges nothing and
    //   leaves the record.
    // - An own device is a change when its device id differs from the
    //   record's, or its hardware id does and both are known. Home Assistant
    //   gives a node included on a freed id the device it deleted at the
    //   exclusion (device_registry async_get_or_create restores a deleted
    //   device whose identifiers match), with the new hardware id: another
    //   product included inside the eviction dwell keeps the device id. A
    //   device listed without a hardware id (before its interview; inferred)
    //   keeps the one its record holds.
    // - A change is a swap unless the own device carries a hardware id one of
    //   the node's own devices carried since its eviction was last consumed
    //   (returning). Home Assistant files a node whose interview misread its
    //   hardware ids under a new device, and the correct read files it back:
    //   on the orphan, or on the orphan's own id, which a re-registration can
    //   restore once the integration's setup has removed the orphan
    //   (async_remove_device). Limits: the misread itself looks like a
    //   replacement by another product (HA cannot tell them apart either), so
    //   it is taken for a swap once for each misread value while the add-on
    //   runs (none when the correct read comes before the next load);
    //   hwSeenByNode is held in memory, so an add-on restart between the
    //   misread and the correct read costs a second. And a replacement by a
    //   unit of a product the id already had since its eviction was last
    //   consumed keeps the interim device's state, as a replacement by the
    //   same product does.
    // The records belong to one config entry: a load under another (the
    // self-heal found a different entry, or a fetch in flight across it
    // landed while none was known) starts them afresh, and so does a
    // home-id change (refresh).
    // Most of the mesh changing at once is every device id new under the same
    // entry, the registry re-created, not that many replacements. An
    // integration re-added (a new entry) and a home-id change are reset
    // before this guard (ownEntryId, the home-id branch, the home-tagged
    // records). Every change counts toward it, returning or not, and nothing
    // is dropped when it fires.
    if (this.entryId !== this.ownEntryId) {
      this.forgetOwnDevices();
      this.ownEntryId = this.entryId;
    }
    const changed: number[] = [];
    const swapped: number[] = [];
    for (const nid of this.evictedSinceLoad) { this.ownByNode.delete(nid); this.hwSeenByNode.delete(nid); }
    for (const [nid, dev] of deviceByNodeId) {
      if (!dev.main) continue;
      const rec = this.ownByNode.get(nid) ?? null;
      const was = rec != null && rec.home === dev.home ? rec : null;
      const seen = this.hwSeenByNode.get(nid) ?? new Set<string>();
      const returning = dev.hw != null && seen.has(dev.hw);
      const hwChanged = was != null && was.hw != null && dev.hw != null && was.hw !== dev.hw;
      if (was != null && (was.id !== dev.id || hwChanged)) {
        changed.push(nid);
        if (!returning) swapped.push(nid);
      }
      this.ownByNode.set(nid, { id: dev.id, hw: dev.hw ?? (was != null && was.id === dev.id ? was.hw : null), home: dev.home });
      if (dev.hw != null) { seen.add(dev.hw); this.hwSeenByNode.set(nid, seen); }
    }
    this.evictedSinceLoad.clear();
    if (changed.length > Math.max(2, deviceByNodeId.size / 2)) {
      this.log(`device swap: ${changed.length} of ${deviceByNodeId.size} nodes changed device at once — a re-created registry, not replacements; nothing dropped`);
    } else {
      const now = Date.now();
      for (const nid of swapped) this.forgetSwappedDevice(nid, now);
    }
  }

  /** The swap check's own-device records, every node's (v0.79.5): another
   *  config entry or another network is not compared with them. */
  private forgetOwnDevices(): void {
    this.ownByNode.clear();
    this.hwSeenByNode.clear();
  }

  /** A node's own device changed in Home Assistant (v0.79.5): drop what
   *  belongs to the old device — its dwells (a raised node-down included),
   *  evidence, baselines, readings, sparklines, open episodes and owed
   *  verification probes (v0.82.0 review), and the refresh trial's open
   *  decision. Its symptoms did not end, so none is logged as cleared. What
   *  the roster, the driver link and the stamps of the probes already sent or
   *  planned hold for the id is kept: it describes the device on the id now.
   *  The node's statistics and status subscriptions are re-subscribed
   *  (v0.79.6, rearmNodeFeeds): Home Assistant bound them to the node object
   *  it resolved when they were made, and a node replaced or included is
   *  another node object there, so they heard nothing from the new device. A
   *  node whose interview misread its hardware ids is the same node object,
   *  and is re-subscribed all the same. The old device's state is dropped at
   *  the load that shows the change, so what the new device built before
   *  that load goes too: the roster asks for one when the node becomes ready
   *  (refresh). The change is one of:
   *  - a replacement by another product: HA files the node under a new
   *    device and strips the old one to an orphan;
   *  - another product included on a freed id inside the eviction dwell: HA
   *    restores the device it deleted at the exclusion, same device id, with
   *    the new product's hardware id;
   *  - the same hardware whose interview misread its manufacturer, product
   *    type or product id in poor RF, filed under a new device (HA's zwave_js
   *    async_register_node_in_dev_reg cannot tell this from a replacement).
   *    It costs the node its baselines and evidence once for each misread
   *    value while the add-on runs, none when the correct read comes before
   *    the next load. The correct read that files it back is not dropped
   *    again while the add-on runs (hwSeenByNode, held in memory); an add-on
   *    restart between the misread and the correct read costs a second reset. */
  private forgetSwappedDevice(nodeId: number, now: number): void {
    this.markFeedSuspect(nodeId);
    this.evidenceStore?.evictNode(nodeId);
    this.departedNodes.add(nodeId);
    this.otherDeviceAt.delete(nodeId);
    // The operator's removal of the old device is served with it (v0.82.0 review).
    this.removedNodes.delete(nodeId);
    // Nor was the new device ever a member of a cluster it was in (v0.82.1
    // review), or has it had a problem since the old one did (v0.82.2).
    forgetNode(this.symptomState, nodeId);
    this.dropLoggedSymptoms('its device changed', `${nodeId}:`);
    this.forgetNodeBaselines(nodeId);
    this.statsByNode.delete(nodeId);
    this.routeFailMark.delete(nodeId);
    this.prevSampleSig.delete(nodeId);
    this.histByNode.delete(nodeId);
    this.histLongByNode.delete(nodeId);
    this.coarseAccum.delete(nodeId);
    this.batteryByNode.delete(nodeId);
    this.firmwareByNode.delete(nodeId);
    this.sleeperLatch.delete(nodeId);
    this.dupDrops.delete(nodeId);
    // Its cached configuration parameters too: a swap on the device id Home
    // Assistant restores (other hardware ids) keeps the slot's device id, so
    // the device-id prune above does not drop them, and the new product would
    // be offered the old one's parameter numbers.
    this.configByNode.delete(nodeId);
    this.configFetchAt.delete(nodeId);
    this.trial?.dropOpen(nodeId, 'its device changed in Home Assistant', now);
    let lostOpen = 0;
    for (const ep of this.outcomes?.openEpisodes() ?? []) {
      if (ep.nodeId !== nodeId) continue;
      this.outcomes!.abandon(ep.nodeId, ep.kind);
      this.pendingResolve.delete(ep.key);
      lostOpen += 1;
    }
    // The old device's owed probes go with its episodes (v0.82.0 review).
    this.verifyOwed.delete(nodeId);
    this.log(`node ${nodeId}'s device changed in Home Assistant (a replacement, or a misread hardware id) — dropping the old device's dwells, evidence + baselines`);
    this.pushEvent('engine', 'info', 'system', null,
      lostOpen > 0
        ? `${lostOpen} in-flight episode${lostOpen === 1 ? '' : 's'} + node ${nodeId}'s baselines discarded — its device changed in Home Assistant`
        : `node ${nodeId}'s device changed in Home Assistant — its baselines + evidence discarded`);
  }

  /** Cached stats with the DISPLAYED lastSeen upgraded by the driver's own
   *  reading (v0.26). The driver-ws lastSeen is the node's REAL last
   *  communication (monotonic, replay-safe); the HA-side stamp is an arrival
   *  time that only advances when a counter proving the node was heard moved
   *  (commands TX, RX or dropped-RX; v0.64.6). Displaying the max of the
   *  two means: precise when the driver-ws is live, honest (movement-gated)
   *  when it is dormant, and never fabricated by a subscribe replay. */
  private mergedStats(nodeId: number): NodeStats {
    const cached = this.statsByNode.get(nodeId);
    if (!cached) return emptyStats();
    const drv = this.driverLastSeen.get(nodeId) ?? null;
    if (drv == null || (cached.lastSeen != null && cached.lastSeen >= drv)) return cached;
    return { ...cached, lastSeen: drv };
  }

  private buildNode(raw: RawNode): NodeSnapshot {
    const nodeId = raw.node_id;
    const dev = this.deviceByNodeId.get(nodeId);
    const status = (raw.status ?? NodeStatus.Unknown) as NodeStatus;
    const isController = raw.is_controller_node === true || nodeId === 1;
    return {
      nodeId,
      deviceId: dev?.id ?? '',
      name: dev?.name ?? `Node ${nodeId}`,
      area: dev?.area ?? null,
      status,
      statusLabel: NODE_STATUS_LABEL[status] ?? 'unknown',
      ready: raw.ready === true,
      isRouting: raw.is_routing === true,
      // network_status doesn't expose is_listening; v0.2 derives it from the
      // node's CC info (FLiRS/sleeping). null = unknown, not "listening".
      // HA network_status omits is_listening; the driver-WS state dump (v0.13)
      // supplies it — the battery/FLiRS guards and quiet-node detector need it.
      isListening: this.driverListening.get(raw.node_id)?.isListening ?? null,
      isLongRange: nodeId >= 256,
      isController,
      isSecure: raw.is_secure ?? null,
      securityClass: securityClassLabel(raw.highest_security_class),
      manufacturer: dev?.manufacturer ?? null,
      model: dev?.model ?? null,
      battery: this.batteryByNode.has(nodeId)
        ? { level: this.batteryByNode.get(nodeId)!, isLow: this.batteryByNode.get(nodeId)! <= 25 }
        : null,
      firmware: this.firmwareByNode.get(nodeId) ?? null,
      stats: this.mergedStats(nodeId),
      entities: this.entitiesByNodeId.get(nodeId) ?? [],
    };
  }

  private buildController(raw: RawController): ControllerSnapshot {
    const dev = this.deviceByNodeId.get(raw.own_node_id ?? 1) ?? this.deviceByNodeId.get(1);
    // Track the rebuild-routes start on the false→true edge; clear when it ends.
    // HA exposes only the boolean (no per-node progress), so the UI shows honest
    // elapsed time, never a fabricated percentage.
    const rebuilding = raw.is_rebuilding_routes === true;
    if (rebuilding) {
      this.rebuildStartedAt ??= Date.now();
    } else {
      this.rebuildStartedAt = null;
    }
    return {
      homeId: raw.home_id ?? null,
      nodeId: raw.own_node_id ?? 1,
      ...controllerVersions(raw),
      rfRegion: rfRegionLabel(raw.rf_region),
      isPrimary: raw.is_primary === true,
      isSUC: raw.is_suc === true,
      isSISPresent: raw.is_sis_present === true,
      manufacturer: dev?.manufacturer ?? null,
      model: dev?.model ?? null,
      isRebuildingRoutes: rebuilding,
      rebuildStartedAt: this.rebuildStartedAt,
      firmwareUpdatesAvailable: [...this.firmwareByNode.values()].filter((f) => f.updateAvailable).length,
      // HA strips background RSSI at its WS boundary; the driver-WS client
      // (v0.13) restores it. Staleness-gated: a reading older than 90s (the
      // driver polls every ~30s when idle) reverts to [] → "noise —", never a
      // re-used stale floor.
      backgroundRSSI:
        this.driverBgRssi && Date.now() - this.driverBgRssi.at <= 90_000 && this.driverHomeOk()
          ? leadingRun(this.driverBgRssi.channels)
          : [],
      statistics: this.ctrlStats,
    };
  }

  /** Rolling event/command log (newest first) for the Log screen. */
  events(): LogEvent[] {
    return this.logRing;
  }

  /**
   * Release an error event's RED latch (v0.33 — the `acked` field existed since
   * v0.8 and was rendered two-tone, but nothing ever set it: errors latched
   * bold-red forever). Keyed by `seq` because the ring head-inserts — an index
   * would drift under the caller, the same hazard the log cursor's anchor
   * solved. Error-only and idempotent by refusal: acking a non-error or an
   * already-acked event returns false so the caller can no-op honestly.
   */
  ackEvent(seq: number): boolean {
    const ev = this.logRing.find((e) => e.seq === seq);
    if (!ev || ev.severity !== 'error' || ev.acked) return false;
    ev.acked = true;
    return true;
  }

  private pushEvent(
    source: LogEvent['source'],
    severity: LogEvent['severity'],
    kind: LogKind,
    nodeId: number | null,
    text: string,
    extra?: Partial<Pick<LogEvent, 'entityId' | 'entityName' | 'domain' | 'oldState' | 'newState'>>,
  ): void {
    // `seq` is a monotonic id (newest = highest) so the Log screen can anchor its
    // selection to an event identity that survives new events prepending.
    //
    // EVERY event text is sanitized here, at the single boundary they all pass
    // through. Most already were, but action-failure text is built from the
    // error a Home Assistant service call throws — which can carry a device- or
    // integration-supplied string. A newline in it would split one log row into
    // two and break the exact-`view.rows` render contract; an ESC would inject
    // ANSI into the frame. Sanitizing at the sink covers every present and
    // future caller rather than each one remembering.
    this.logRing.unshift({
      seq: this.logSeq++,
      ts: Date.now(),
      source,
      severity,
      kind,
      nodeId,
      text: sanitizeEventText(text),
      ...extra,
    });
    if (this.logRing.length > LOG_MAX) this.logRing.length = LOG_MAX;
  }

  /** Forget the logged symptoms of a node, or all of them (v0.82.1). None ended,
   *  so the ring gets no "cleared"; the add-on log says why each raise has no
   *  end, or it would read as one still up. */
  private dropLoggedSymptoms(why: string, prefix = ''): void {
    for (const [k, was] of [...this.loggedSymptomKeys]) {
      if (!k.startsWith(prefix)) continue;
      this.loggedSymptomKeys.delete(k);
      this.log(symptomLogLine(k, `dropped (${why})`, was));
    }
  }

  /** Has a reconnect superseded the run that captured `epoch`? Logged once per
   *  check-point so a stand-down is legible in the activity log. */
  private superseded(epoch: number): boolean {
    if (epoch === this.connEpoch) return false;
    this.log('subscribe: superseded by a reconnect mid-run — standing down');
    return true;
  }

  /**
   * Establish the live statistics subscriptions on the current connection.
   * Idempotent per connection; re-run on every (re)auth via `onReady`.
   * Subscribing delivers each node's CURRENT statistics immediately, so the
   * roster fully populates within seconds with no pinging.
   */
  private async subscribeStatistics(): Promise<void> {
    if (this.statsSubscribed) return;
    this.statsSubscribed = true;
    const epoch = this.connEpoch;
    const runId = ++this.rebuildRun;
    // Every subscription this run creates, so a stand-down can RELEASE them
    // all. Releasing only the most recent one still left the controller feed
    // and both per-node feeds live on the socket (v0.26 review), and their
    // handles were discarded so nothing could ever close them.
    const owned: HaSubscription[] = [];
    // The nodes' handles, by node (v0.79.6): a node's own re-subscribe
    // releases its handles alone.
    const nodeOwned = new Map<number, NodeFeedRec>();
    const standDown = async (): Promise<void> => {
      for (const sub of owned.splice(0)) await sub.unsubscribe().catch(() => {});
      for (const rec of nodeOwned.values()) for (const sub of rec.subs.splice(0)) await sub.unsubscribe().catch(() => {});
      nodeOwned.clear();
    };
    try {
      // Announce the run, so a re-arm can see that a rebuild is already under
      // way rather than tearing the handles out from under it (v0.65.0 review).
      // INSIDE the try, so the `finally` below is the only way out of it.
      this.rebuildInFlight = true;
      // Everything the replay delivers in the next few seconds describes the
      // PAST, not a living feed (v0.67.0).
      this.statsReplayUntil = Date.now() + STATS_REPLAY_GRACE_MS;
      const entryId = await this.ensureEntryId();
      if (!entryId) { this.statsSubscribed = false; return; }
      await this.ensureRegistries();
      // Epoch checks after EVERY await, not just before the activity feed.
      // A run parked inside any of these calls wakes on the NEW socket, and
      // haWsClient.subscribe() queues while disconnected — so the controller
      // and all 38 per-node feeds doubled while only the activity feed was
      // protected (v0.26 review measured ctrl=2, node_stats=6, node_status=6
      // for 3 nodes). Those handles are not retained, so a duplicate is
      // unreleasable for the life of the socket.
      if (this.superseded(epoch)) return;

      const ctrlSub = await this.client.subscribe(
        { type: 'zwave_js/subscribe_controller_statistics', entry_id: entryId },
        (msg) => { if (epoch === this.connEpoch) this.onControllerStats(msg.event); },
      );
      owned.push(ctrlSub);
      if (this.superseded(epoch)) { await standDown(); return; }

      // Two subscriptions per end node (node 1 = controller, covered above):
      // statistics (counters/routes) + node status (the EVENT-driven flap
      // source — the roster poll only sees transitions that survive 2 s).
      const nodeDevices = [...this.deviceByNodeId.entries()].filter(([nodeId]) => nodeId !== 1);
      // Clearing the per-feed idempotency sets is what lets a superseded run
      // re-subscribe every node, so do it only once we own this epoch.
      this.statusSubbed.clear();
      this.statsSubbedNodes.clear();
      this.subStatus.clear();
      // The count's status stays (countedStatus, v0.79.8): a reconnect's
      // rebuild counts a change made while the connection was down at the
      // first poll that reads it, and a crossing a feed counted after the
      // last reading is not counted again.
      this.pendingNodeSubs.clear();
      // A per-node subscribe still out from before this run is released when
      // it resolves (v0.79.6): this run subscribes every node.
      this.feedGen += 1;
      const run: NodeSubRun = { sink: nodeOwned, gen: this.feedGen, epoch, fleet: true };
      await Promise.all(nodeDevices.map(([nodeId, dev]) => this.subscribeNode(nodeId, dev.id, run)));
      if (this.superseded(epoch)) { await standDown(); return; }
      this.log(`live statistics: subscribed controller + ${nodeDevices.length} nodes (${this.statusSubbed.size} status feeds)`);
      // Failed per-node subscriptions are retried on a slow timer — a silent
      // .catch-and-forget hole in coverage is exactly what the ghost detector
      // must never inherit (DR).
      this.armSubRetry();
      if (this.superseded(epoch)) { await standDown(); return; }
      // `owned` so the activity feeds are RELEASED by a re-arm too (v0.65.0
      // review). They are `subscribe_events` on HA's core bus, not zwave_js
      // Node listeners, so a config-entry reload does NOT orphan them — and
      // the re-arm rebuilds on the SAME socket, so without this every re-arm
      // left a live whole-house `state_changed` fanout behind and every
      // activity row was logged twice more.
      //
      // A feed it cannot make does not fail the rebuild (v0.79.7): the
      // controller and node feeds stand, and retryActivityFeeds makes it.
      // Failed, the rebuild would run again at the next roster poll (2 s by
      // default) and make the controller's feed and every node's two again,
      // each replaying its statistics and holding the replay window open, at
      // every poll for as long as the subscribe failed.
      const unmade = await this.subscribeActivityEvents(ACTIVITY_FEEDS, (sub) => { owned.push(sub); return true; });
      // FINAL check: subscribeActivityEvents releases its OWN feed when it
      // wakes superseded, but this run still holds the controller + per-node
      // handles it created before parking. Without this the stand-down never
      // ran for them — the exact gap the churn test measures.
      if (this.superseded(epoch)) { await standDown(); return; }
      // RETAIN the handles (v0.65.0). A config-entry reload orphans the
      // statistics and status feeds on HA's side — they are bound to the Node
      // objects of the driver that just went away — and releasing them needs
      // this same list; the activity feeds in it survive the reload, so the
      // re-arm has to release them or it doubles them instead.
      //
      // An ASSIGNMENT is safe only because a re-arm stands aside while a
      // rebuild is in flight (`rebuildInFlight`, which only the newest run
      // clears): no second run can be holding handles this one would discard.
      // A node's own re-subscribe and the retry stand aside too, so none runs
      // beside this run, and one still out from before it releases what it
      // makes (v0.79.6); so does the retry of the activity feeds (v0.79.7).
      // Anything still on the books here belongs to a previous SOCKET, where
      // the handles died with it, or was released by a re-arm.
      this.ownedStatsSubs = owned.slice();
      this.nodeFeedSubs = nodeOwned;
      // What this feed set was left without (v0.79.7), and the first attempt.
      this.activityOwed = unmade;
      this.activityTriedAt = this.uptimeMs();
      this.announceActivityFeeds();
      // Not with the connection down (v0.79.8), as after an activity
      // subscribe failed that way: the read would wait 10 s for a socket and
      // fail with a log line, or run on the reconnect's socket beside that
      // rebuild's own read.
      if (this.client.ready()) void this.fetchEntityStates();
    } catch (e) {
      // Only the newest run's failure says no feed set is up (v0.79.6 review):
      // a run a reconnect superseded that failed on the new connection cleared
      // it under the run that superseded it, and a roster poll started a second
      // rebuild on that connection, beside it, where neither stood down.
      if (this.rebuildRun === runId) this.statsSubscribed = false;
      this.log(`subscribeStatistics failed: ${errMsg(e)}`);
    } finally {
      // Only the newest run clears it: one a reconnect superseded can end
      // while the new connection's run is still building (v0.79.6 review).
      if (this.rebuildRun === runId) this.rebuildInFlight = false;
    }
  }

  /**
   * Rebuild the statistics subscriptions on the CURRENT socket (v0.65.0).
   *
   * The v0.26 comment on `onReady` — "they are per-connection and die when the
   * socket closes" — was half the truth: they also die when the zwave_js config
   * entry reloads, which happens on every driver restart, add-on update and
   * manual integration reload, and leaves the socket up. Nothing re-armed them,
   * so `statsSubscribed` stayed true and the engine went blind for the life of
   * the process: in the 2026-09-15 audit, 22 h 48 m of a 23 h run with every
   * detector starved, every episode closing `unverifiable`, and auto-ping still
   * logging healthy verdicts off the driver-WS feed.
   *
   * Deliberately NOT a re-discovery: the entry_id and the cached counters all
   * still belong to this same network. The subscriptions are rebuilt — the
   * exact thing the v0.26 guard was protecting when it suppressed the self-heal
   * for `not_loaded` — and the registry join is reloaded for a re-arm no poll
   * saw a reload behind (v0.79.5, below).
   */
  private async rearmStatsFeeds(why: string): Promise<void> {
    const now = Date.now();
    // One rebuild per dead-feed window: a failing re-subscribe must not become a
    // per-tick reconnect storm against a Core that is still coming back.
    if (now - this.lastFeedRearmAt < STATS_FEED_DEAD_MS) return;
    // A rebuild is ALREADY running — it is producing the fresh feed set this
    // re-arm wants. Clearing `statsSubscribed` out from under it let a second
    // run start at the same epoch, where `superseded()` is false for both and
    // neither stands down: the v0.26 double subscribe, on a socket that never
    // closed. The request is not spent here — neither the throttle nor the
    // latch is touched — so the next successful poll simply asks again.
    if (this.rebuildInFlight) return;
    this.lastFeedRearmAt = now;
    // Consume the reload latch HERE, not at the call site: past the guards, by
    // a re-arm that is going to run. Clearing it before the throttle decided
    // meant a second reload inside the window was dropped silently — the latch
    // gone, nothing rebuilt, and the orphaned feeds left to the watchdog.
    const reloadSeen = this.entryReloadSeen;
    this.entryReloadSeen = false;
    // An entry reload is when the integration's setup re-registers every node
    // and sweeps orphans (v0.79.5). One a poll saw (`not_loaded`) is loaded by
    // the poll that succeeded after it, in that poll, or at the first poll
    // past the spacing when a roster load ran in the minute before (refresh).
    // A dead feed with none seen may follow a reload quicker than a poll: ask
    // for a load, which lands in this re-arm or at the next poll, whichever
    // comes first.
    if (!reloadSeen) this.askRegistryLoad();
    this.log(`live statistics: re-subscribing (${why})`);
    // A per-node subscribe still out is released when it resolves (v0.79.6).
    this.feedGen += 1;
    const stale = this.ownedStatsSubs.splice(0);
    for (const rec of this.nodeFeedSubs.values()) stale.push(...rec.subs);
    // Released below, so no eviction or node re-subscribe releases them again
    // before the rebuild keeps its own.
    this.nodeFeedSubs = new Map();
    this.statusSubbed.clear();
    this.statsSubbedNodes.clear();
    this.subStatus.clear();
    // The count's status stays (countedStatus, v0.79.8): a crossing a status
    // feed counted after the last roster reading is not counted again by a
    // poll that reads it before the rebuild's status feed answers. Through
    // v0.79.7 the re-arm cleared every node's status and carried none.
    this.pendingNodeSubs.clear();
    // The cached counters STAY. They are this network's, and clearing them
    // re-baselines every delta guard for nothing (the v0.26 lesson); the first
    // event of the new subscription supersedes them anyway. They are also the
    // reset detector `onNodeStats` needs: a NEW driver starts every counter at
    // zero, and only a cache to compare against can tell that apart from
    // traffic — see the three-way rule there.
    this.statsSubscribed = false;
    for (const sub of stale) await sub.unsubscribe().catch(() => {});
    // Idempotent by design, and deliberately unconditional: releasing ~77
    // handles is ~77 WS round trips, so the roster poll (or a reconnect) can
    // land inside the loop above and start the rebuild first. Either way
    // exactly one run builds this connection's feeds — the second caller meets
    // `statsSubscribed` already true and returns.
    await this.subscribeStatistics();
  }

  /** Is the statistics feed dead — subscribed, socket up, and nothing arriving
   *  (v0.65.0)? Absence is only evidence once the feed has ever delivered. */
  private statsFeedDead(now: number): boolean {
    return this.statsSubscribed
      && this.lastStatsAt != null
      && now - this.lastStatsAt > STATS_FEED_DEAD_MS
      && this.client.ready();
  }

  /** Subscribe one node's statistics + status feeds; failures queue for retry.
   *  PER-FEED idempotent (review): a retry must only re-attempt the feed that
   *  actually failed — re-subscribing a live feed leaks a duplicate
   *  subscription per retry and double-counts every event thereafter. */
  private async subscribeNode(nodeId: number, deviceId: string, run: NodeSubRun): Promise<void> {
    let ok = true;
    // Kept in the run's sink by node, with the mark of its send (v0.79.6): a
    // node's subscribes are sent one at a time, so its first handle's mark is
    // the earliest. A handle that resolves after a rebuild began or the
    // connection changed belongs to no feed set: released, nothing recorded.
    const keep = (sub: HaSubscription, at: number): boolean => {
      if (run.gen !== this.feedGen || run.epoch !== this.connEpoch) { void sub.unsubscribe().catch(() => {}); return false; }
      const rec = run.sink.get(nodeId);
      if (rec == null) run.sink.set(nodeId, { subs: [sub], at });
      else rec.subs.push(sub);
      return true;
    };
    if (!this.statsSubbedNodes.has(nodeId)) {
      try {
        const at = ++this.feedSeq;
        const sub = await this.client.subscribe(
          { type: 'zwave_js/subscribe_node_statistics', device_id: deviceId },
          (msg) => this.onNodeStats(msg.event, run.fleet),
        );
        if (!keep(sub, at)) return;
        this.statsSubbedNodes.add(nodeId);
      } catch (e) {
        ok = false;
        this.log(`node-stats subscribe failed (node ${nodeId}): ${errMsg(e)}`);
      }
    }
    if (!this.statusSubbed.has(nodeId)) {
      try {
        const at = ++this.feedSeq;
        const sub = await this.client.subscribe(
          { type: 'zwave_js/subscribe_node_status', device_id: deviceId },
          (msg) => this.onNodeStatusEvent(nodeId, msg.event),
        );
        if (!keep(sub, at)) return;
        // No seed (v0.79.8): its first event counts against the status the
        // node's count stands at (countStatus), whichever feed or poll set
        // it. Through v0.79.7 the feed was seeded from the roster's last
        // reading or a status carried past the node's own re-subscribe
        // (releaseHeard), and counted against that: a change made while the
        // connection was down, or before the listener was attached, was lost.
        this.statusSubbed.add(nodeId);
        this.statusLiveAt.set(nodeId, ++this.feedSeq);
        this.statusSentAt.set(nodeId, at);
      } catch (e) {
        ok = false;
        this.statusSubbed.delete(nodeId);
        this.log(`node-status subscribe failed (node ${nodeId}): ${errMsg(e)}`);
      }
    }
    if (!ok) this.pendingNodeSubs.set(nodeId, deviceId);
    else this.pendingNodeSubs.delete(nodeId);
  }

  private async retryNodeSubs(): Promise<void> {
    if (this.pendingNodeSubs.size === 0) {
      if (this.subRetryTimer) {
        clearInterval(this.subRetryTimer);
        this.subRetryTimer = null;
      }
      return;
    }
    // A rebuild running or owed subscribes every node itself, and a node's
    // own re-subscribe may be making the same feed (v0.79.6): the next timer
    // tick retries what is still pending then.
    if (this.rebuildInFlight || !this.statsSubscribed || this.nodeSubsBusy) return;
    this.nodeSubsBusy = true;
    try {
      // Kept by node with the rest, so a re-arm or the node's own re-subscribe
      // releases them, and made by the node's device id as last loaded: the
      // one the failure queued may have gone since (v0.79.6). Before, the
      // retry passed no list for the handles, and `owned?.push(await …)` with
      // none skipped the subscribe with the push: the feed was marked live
      // and never made.
      const run: NodeSubRun = { sink: this.nodeFeedSubs, gen: this.feedGen, epoch: this.connEpoch, fleet: false };
      // A node the roster has shown gone has no node object to subscribe to:
      // it leaves the queue, and rearmNodeFeeds subscribes it once it is back
      // (its absence marked it). Only one shown gone: before the first roster
      // poll none is known, and a node with one feed made and the other queued
      // has a record, so the drain would not pick it up.
      for (const id of [...this.pendingNodeSubs.keys()]) if (this.missingSince.has(id)) this.pendingNodeSubs.delete(id);
      // Nor one with no device as last loaded (v0.79.6 review): an old
      // network's device the boot load admitted names a node id this network
      // may lack, and once the load that bound the home id left it out, its
      // subscribe by the queued device id failed at every tick. Marked, so
      // rearmNodeFeeds makes its feeds once a load gives it a device and the
      // roster shows it: one with a feed made has a record, and the mark is
      // what re-subscribes it; one with none is subscribed as having none.
      for (const id of [...this.pendingNodeSubs.keys()]) if (!this.deviceByNodeId.has(id)) { this.pendingNodeSubs.delete(id); this.markFeedSuspect(id); }
      const pending = [...this.pendingNodeSubs.entries()];
      await Promise.all(pending.map(([nodeId, deviceId]) =>
        this.subscribeNode(nodeId, this.deviceByNodeId.get(nodeId)?.id ?? deviceId, run)));
    } finally {
      this.nodeSubsBusy = false;
    }
  }

  /** Start the slow retry of failed per-node subscribes, if any are queued. */
  private armSubRetry(): void {
    if (this.pendingNodeSubs.size > 0 && !this.subRetryTimer) {
      this.subRetryTimer = setInterval(() => void this.retryNodeSubs(), 60_000);
      this.subRetryTimer.unref?.();
    }
  }

  /** A node's Home Assistant node object may have changed (v0.79.6): see
   *  feedSuspect. The latest mark stands. */
  private markFeedSuspect(nodeId: number): void {
    this.feedSuspect.set(nodeId, ++this.feedSeq);
  }

  /**
   * Re-subscribe single nodes' statistics and status feeds (v0.79.6), after
   * each roster poll that succeeds: a roster node whose feeds were sent
   * before its feedSuspect mark (released first, then made again by its
   * device id as last loaded), and one with no feeds and none queued for the
   * retry (a node included since the feed set was built, an evicted id back,
   * or a node with no device when the feed set was built).
   *
   * Not while a rebuild of the feed set is running or owed (an entry reload
   * latched, the feed set torn down), nor beside another of these runs or the
   * retry: the rebuild subscribes every node to the node object Home
   * Assistant holds then, which settles a mark made before it. A driver
   * restart therefore costs no per-node re-subscribe: its polls fail
   * `not_loaded` while Home Assistant sets zwave_js up again, which latches
   * the re-arm; the poll that succeeds marks the nodes it reads not ready,
   * and the re-arm runs after it (or, held by its window, keeps the latch,
   * and the nodes wait for it). A node is re-subscribed once per mark its
   * feeds predate: a re-interview once, at its start; a replacement once, or
   * twice when the load at its end shows a swap. Each is a release and a
   * subscribe of its two feeds. The statistics events of the feeds it makes
   * never stamp the fleet's liveness clock (NodeSubRun).
   */
  private async rearmNodeFeeds(): Promise<void> {
    if (this.rebuildInFlight || !this.statsSubscribed || this.entryReloadSeen || this.nodeSubsBusy) return;
    const due: { id: number; devId: string; stale: boolean }[] = [];
    for (const n of this.lastNodes) {
      if (n.nodeId === 1) continue;
      const dev = this.deviceByNodeId.get(n.nodeId);
      if (dev == null) continue;
      const rec = this.nodeFeedSubs.get(n.nodeId);
      const mark = this.feedSuspect.get(n.nodeId);
      if (rec != null ? mark != null && rec.at < mark : !this.pendingNodeSubs.has(n.nodeId)) {
        due.push({ id: n.nodeId, devId: dev.id, stale: rec != null });
      }
    }
    if (due.length === 0) return;
    this.nodeSubsBusy = true;
    const gen = this.feedGen;
    const epoch = this.connEpoch;
    try {
      await Promise.all(due.map(async ({ id, devId, stale }) => {
        this.log(`live statistics: node ${id}'s feeds: ${stale ? 're-subscribe (its node object may be new in Home Assistant)' : 'subscribe (it had none)'}`);
        // Released before the new ones are made, so no event is heard twice.
        // One heard twice would count nothing more (countStatus).
        const old = this.nodeFeedSubs.get(id);
        this.nodeFeedSubs.delete(id);
        for (const sub of old?.subs ?? []) await sub.unsubscribe().catch(() => {});
        // A rebuild begun meanwhile owns the bookkeeping and subscribes the node.
        if (gen !== this.feedGen || epoch !== this.connEpoch) return;
        // The count's status stays (countedStatus, v0.79.8): a crossing the
        // old feed counted is not counted again by a poll that reads it
        // before the new status feed answers, and one after it that no feed
        // heard is counted by that poll. Through v0.79.7 the old feed's
        // status was carried past the release only in some cases
        // (releaseHeard), and the rest were counted twice or not at all.
        this.statsSubbedNodes.delete(id);
        this.statusSubbed.delete(id);
        this.subStatus.delete(id);
        this.pendingNodeSubs.delete(id);
        await this.subscribeNode(id, devId, { sink: this.nodeFeedSubs, gen, epoch, fleet: false });
      }));
    } finally {
      this.nodeSubsBusy = false;
    }
    this.armSubRetry();
  }

  /**
   * Event-driven node-status feed (`zwave_js/subscribe_node_status`) — the flap
   * source. Each alive, dead, sleep or wake up event moves the node's count
   * (countStatus), which counts every transition ACROSS the Dead boundary into
   * `flapAccum`, drained per evidence sample. The roster poll moves the same
   * count (refresh), so a change no feed delivered is counted by the first
   * poll that reads it (which misses sub-2 s flaps — better than nothing,
   * worse than events), and one a feed delivered is counted once.
   */
  private onNodeStatusEvent(nodeId: number, ev: unknown): void {
    const e = ev as Record<string, unknown> | null;
    if (!e) return;
    const name = typeof e.event === 'string' ? e.event : null;
    const next: NodeStatus | null =
      name === 'dead' ? NodeStatus.Dead
      : name === 'alive' ? NodeStatus.Alive
      : name === 'sleep' ? NodeStatus.Asleep
      : name === 'wake up' ? NodeStatus.Awake
      : null; // 'ready' and unknown events are not status transitions
    if (next == null) return;
    // In order with the roster polls' sends (v0.79.7, statusHeardAt).
    this.statusHeardAt.set(nodeId, ++this.feedSeq);
    this.subStatus.set(nodeId, next);
    // Any feed's: one a re-arm is still releasing, or one of a node whose own
    // re-subscribe is releasing it, is bound to the node object Home
    // Assistant holds or hears nothing (v0.79.8). Through v0.79.7 the event
    // counted against its own feed's status, and a first event with none
    // before it counted nothing.
    this.countStatus(nodeId, next);
  }

  /**
   * Move a node's count to an observed status (v0.79.8): a crossing of the
   * Dead boundary from the status it stands at (countedStatus) is counted
   * into flapAccum and the auto-ping runner's queue. The first observation
   * of a node (at boot, after its eviction, after a home id change) only
   * sets it, and an Unknown reading never replaces a known status (below). Every observation comes through here, so a status two sources
   * deliver (an event and the roster reading that reflects it, or one event
   * on two feeds while a release is out) counts once.
   */
  private countStatus(nodeId: number, next: NodeStatus): void {
    const prev = this.countedStatus.get(nodeId);
    // Unknown says nothing about the Dead boundary: a restarted driver reads
    // a node it has not yet heard from Unknown, a Dead one included, and then
    // Dead again or Alive. It never replaces a known status, so the node's
    // next known status counts against its last: a Dead node read Unknown and
    // then Dead counts no revival and no second death, and one read Alive
    // clears its death. Before any known status it is the node's start, not
    // Dead, so a node first read Unknown and then Dead counts its death (the
    // refresh trial's kill check sees it), as through v0.79.7.
    if (next === NodeStatus.Unknown) { if (prev == null) this.countedStatus.set(nodeId, next); return; }
    this.countedStatus.set(nodeId, next);
    if (prev == null) return;
    const crossedDead = (prev === NodeStatus.Dead) !== (next === NodeStatus.Dead);
    if (!crossedDead) return;
    this.flapAccum.set(nodeId, (this.flapAccum.get(nodeId) ?? 0) + 1);
    this.noteDeadCrossing(nodeId, next === NodeStatus.Dead);
  }

  /** One crossing of the Dead boundary for the auto-ping runner (v0.71.0): a
   *  death is queued, a revival clears the node's queued deaths. */
  private noteDeadCrossing(nodeId: number, died: boolean): void {
    if (!died) {
      const now = Date.now();
      for (const e of this.deadEvents) if (e.nodeId === nodeId && !e.cleared) { e.cleared = true; e.clearedAt = now; }
      return;
    }
    // `seen` comes from the statistics feed, the same connection as this status
    // feed, so it is the node's lastSeen AT the death; a node whose statistics
    // feed is not live has no such reading, and says so (`feedLive`).
    const diedAt = Date.now();
    this.deadEvents.push({ nodeId, at: diedAt, seen: this.statsByNode.get(nodeId)?.lastSeen ?? null,
      feedLive: this.statsSubbedNodes.has(nodeId), cleared: false, clearedAt: null });
    // The refresh trial's harm and kill windows (v0.75.0) read the exact
    // crossing, in both arms; not a second drain of deadEvents.
    this.trial?.onDead(nodeId, diedAt);
    if (this.deadEvents.length > DEAD_EVENTS_MAX) this.deadEvents.splice(0, this.deadEvents.length - DEAD_EVENTS_MAX);
    const sent = this.measurementSent.get(nodeId);
    this.lastDeathOwnProbe.set(nodeId, sent != null && Date.now() - sent.at <= ANSWER_GRACE_MS);
    // A frame that was not acknowledged was not delivered: whatever reaches this
    // node next is not our measurement probe's TX report.
    this.measurementSent.delete(nodeId);
    this.ourTxReport.delete(nodeId);
  }

  /**
   * The Alive→Dead transitions the feed has since seen CLEAR (v0.71.0); the
   * rest stay queued until they do. The runner level-samples status once a
   * tick, so without this it cannot see a death that clears before the next
   * tick — a node that reports on its own clears a NoOp kill by itself, and a
   * Get can clear its own when its ACK is lost and its Report is not. Handing
   * over only CLEARED deaths is what keeps the runner from booking a death the
   * lagging roster has not shown yet, which the next tick would book again.
   */
  drainDeadEvents(): { nodeId: number; at: number; seen: number | null; feedLive: boolean; clearedAt: number | null }[] {
    const out = this.deadEvents.filter((e) => e.cleared);
    this.deadEvents = this.deadEvents.filter((e) => !e.cleared);
    return out.map(({ nodeId, at, seen, feedLive, clearedAt }) => ({ nodeId, at, seen, feedLive, clearedAt }));
  }

  /** The nodes handed over as gone since the last call (v0.82.0). Auto-ping
   *  keeps a node off the roster until it is handed over here, so a roster
   *  blink costs it nothing, and a hand-over missed would keep its summons
   *  until the id returned. They are the eviction (a device included on the
   *  freed id would inherit the old one's miss count), a swap (the
   *  replacement), another node object on the id after a poll missed it (a
   *  replacement still being interviewed), a home-id change (every node of
   *  the old network) and the operator's own removal (its summons, read in
   *  Home Assistant, would last to the eviction), on the roster or off it. */
  drainDepartedNodes(): number[] {
    const out = [...this.departedNodes];
    this.departedNodes.clear();
    return out;
  }

  /** The id is another device's from here on, though what is held for it is
   *  still the failed one's (v0.82.0 review): auto-ping drops its record, and
   *  an episode that began on one device and ends on another is evidence
   *  neither for an action nor for a self-heal. A ping of the healthy
   *  replacement was credited with ending the failed device's symptom, its last
   *  samples still in the window. One not open yet is marked as it opens
   *  (updateEpisodes). */
  private noteOtherDevice(nodeId: number, now: number): void {
    this.departedNodes.add(nodeId);
    this.otherDeviceAt.set(nodeId, now);
    for (const ep of this.outcomes?.openEpisodes() ?? []) if (ep.nodeId === nodeId) this.outcomes?.markConfounded(nodeId, ep.kind);
  }

  noteNodeRemoved(nodeId: number): void {
    if (this.prevStatus.has(nodeId)) this.removedNodes.add(nodeId);
  }

  /** The runner is about to send a sweep or verification probe (v0.71.0). */
  noteMeasurementProbe(nodeId: number, at: number, lane: 'sweep' | 'verify', frame: ProbeFrameLite): void {
    const s = this.statsByNode.get(nodeId);
    this.measurementSent.set(nodeId, { at, lane, frame, tx0: s == null ? null : s.commandsTX + s.commandsDroppedTX });
    this.lastProbeAt.set(nodeId, at);
  }

  /** A sweep or verification probe is waiting for its slot at `at` (v0.79.2).
   *  Only the settle guard hears of it now: attribution (`measurementSent`, its
   *  TX snapshot) waits for the frame to leave (noteMeasurementProbe), but an
   *  episode must not be scored before this probe has left and settled. Before
   *  v0.79.2 the guard saw a probe only once it had left, and two episodes
   *  closed on four of their five closing readings, the fifth still waiting. */
  noteMeasurementPlanned(nodeId: number, at: number): void {
    const prev = this.plannedProbeAt.get(nodeId);
    if (prev == null || at > prev) this.plannedProbeAt.set(nodeId, at);
  }

  /** When the latest probe to a node can have reached the evidence (v0.75.3):
   *  the driver reports a missing reply within seconds, and the next evidence
   *  sample carries it. An episode on the node is not scored before then. */
  private probeSettleAt(nodeId: number | null): number | null {
    if (nodeId == null) return null;
    const sent = this.lastProbeAt.get(nodeId);
    const planned = this.plannedProbeAt.get(nodeId);
    const at = sent == null ? planned : planned == null ? sent : Math.max(sent, planned);
    return at == null ? null : at + this.probeSettleSpanMs();
  }

  /** How long after a probe is sent its outcome can reach the evidence
   *  (v0.75.3; shared with the rtt-degraded detector in v0.80.3). */
  private probeSettleSpanMs(): number {
    return Math.max(PROBE_SETTLE_MS, 2 * this.evidenceSampleMs);
  }

  /** The probe stamped at `at` never left — HA refused it (v0.71.0). Its stamp
   *  is withdrawn, or the next frame to reach the node would inherit it. */
  clearMeasurementProbe(nodeId: number, at: number): void {
    if (this.measurementSent.get(nodeId)?.at === at) this.measurementSent.delete(nodeId);
    if (this.lastProbeAt.get(nodeId) === at) this.lastProbeAt.delete(nodeId);
    if (this.plannedProbeAt.get(nodeId) === at) this.plannedProbeAt.delete(nodeId);
    // …and if another frame's counters already arrived and were taken for ours,
    // that held report goes too: a read that never left owns no TX report.
    if (this.ourTxReport.get(nodeId)?.at === at) this.ourTxReport.delete(nodeId);
  }

  /**
   * v0.8 activity log: subscribe to device value changes (`state_changed`,
   * filtered to this mesh's entities) + `zwave_js_notification`. Re-established
   * on every (re)auth via the same `subscribeStatistics` path, so a reconnect
   * resumes the live feed. The state feed is the primary source; a mesh may
   * never emit a notification.
   *
   * Each feed of `want` is a try of its own (v0.79.7), and the feeds it could
   * not make are returned, for the caller to owe (activityOwed). Through
   * v0.79.6 one try held both: a failed state_changed subscribe skipped the
   * notification one, and a failed notification subscribe was dropped
   * unlogged, the log line still naming it subscribed. Home Assistant's
   * `subscribe_events` registers a bus listener and answers in the same step
   * (websocket_api commands.py), refusing only a user who is not an
   * administrator an event type off its allowlist; the add-on's roster poll
   * and statistics subscribes (network_status, subscribe_controller_statistics
   * and subscribe_node_statistics) need an administrator already (zwave_js
   * api.py), and the Supervisor's proxy connects as one (hassio __init__.py).
   * What fails it for the add-on is an answer that did not come within the
   * client's timeout, or a connection that was down or closed under it, and a
   * later try can succeed.
   *
   * `keep` takes each handle as it is made, before the next subscribe is
   * sent; one it declines is released and the rest are not tried. Nor are
   * they after a failure with the connection down (v0.79.7 review): they are
   * returned with it.
   */
  private async subscribeActivityEvents(
    want: readonly ActivityFeed[],
    keep: (sub: HaSubscription, feed: ActivityFeed) => boolean,
  ): Promise<Set<ActivityFeed>> {
    // Epoch pinned at entry and RE-CHECKED after every await: the caller's
    // pre-call check cannot help a run that was already parked inside one of
    // these subscribes when the reconnect happened — it would wake on the NEW
    // connection and land a duplicate feed beside the onReady-launched run
    // (v0.26; the churn test constructs exactly this interleaving).
    const epoch = this.connEpoch;
    const unmade = new Set<ActivityFeed>();
    for (const feed of want) {
      try {
        // Both handles are CAPTURED, not discarded (v0.65.0 review): a re-arm
        // recreates them on the same live socket and must release these.
        const sub = await this.client.subscribe(
          { type: 'subscribe_events', event_type: feed },
          feed === 'state_changed'
            ? (msg) => { if (epoch === this.connEpoch) this.onStateChanged(msg.event); }
            : (msg) => { if (epoch === this.connEpoch) this.onZwaveNotification(msg.event); },
        );
        if (epoch !== this.connEpoch) {
          // The subscribe RESOLVED on the new connection — release it, don't
          // just mute it: a zombie server-side feed costs HA a fanout per state
          // change in the whole house for the life of the socket. The caller
          // stands down for the rest; the feeds are the new run's to make.
          void sub.unsubscribe().catch(() => {});
          this.log('activity subscribe: superseded by a reconnect mid-run — standing down');
          break;
        }
        // Registered on the KEEP path only, so a handle this function already
        // released itself can never be in the caller's release list twice.
        if (!keep(sub, feed)) { void sub.unsubscribe().catch(() => {}); break; }
      } catch (e) {
        unmade.add(feed);
        this.log(`activity subscribe failed (${feed}): ${errMsg(e)}`);
        // With the socket gone (v0.79.7 review), the next subscribe would only
        // wait its own 10 s for one: the feeds after this one are owed with it,
        // and the reconnect's rebuild makes them all.
        if (!this.client.ready()) {
          for (const rest of want.slice(want.indexOf(feed) + 1)) unmade.add(rest);
          break;
        }
      }
    }
    return unmade;
  }

  /**
   * Make the activity feeds the feed set was left without (v0.79.7,
   * activityOwed), after a roster poll that succeeds and no sooner than
   * ACTIVITY_RETRY_MS after the last attempt, measured on the host's uptime,
   * which a wall-clock step does not move. Only the owed feeds are subscribed:
   * a live one made again would log every event twice. Each handle joins
   * ownedStatsSubs as it is made, where a re-arm releases it: a re-arm that
   * begins while the second subscribe is still out releases the first feed
   * with the rest, so it is not heard beside the one that re-arm's rebuild
   * makes. A feed that fails again is tried again ACTIVITY_RETRY_MS later.
   *
   * Not while a rebuild of the feed set runs or the feed set is down (a
   * reconnect, the self-heal, a re-arm releasing it, a failed rebuild): the
   * rebuild makes the feeds itself. A re-arm an entry reload latched does not
   * hold it: a reload leaves the activity feeds, on Home Assistant's core
   * event bus, as they are, and the re-arm's window can hold it off for up to
   * ten minutes. A feed made after another rebuild began, or while the feed
   * set was down, is released, not kept, and the feeds after it are not
   * tried. A subscribe the client gave up on delivers nothing here
   * (haWsClient drops its handler, and releases it on the socket it went out
   * on), so the retry's feed is the only one heard, and the only one Home
   * Assistant holds once that release lands.
   */
  private async retryActivityFeeds(): Promise<void> {
    if (this.activityOwed.size === 0 || this.activityRetryBusy) return;
    if (this.rebuildInFlight || !this.statsSubscribed) return;
    if (this.uptimeMs() - this.activityTriedAt < ACTIVITY_RETRY_MS) return;
    this.activityRetryBusy = true;
    const run = this.rebuildRun;
    const want = ACTIVITY_FEEDS.filter((f) => this.activityOwed.has(f));
    // Every rebuild takes a new run number as it starts (a reconnect's at
    // onReady), and a re-arm marks the feed set down before it releases it:
    // either way the feeds are that rebuild's to make, and a handle kept
    // here after it began would be left out of the list it keeps.
    const ours = (): boolean => run === this.rebuildRun && this.statsSubscribed;
    try {
      const unmade = await this.subscribeActivityEvents(want, (sub) => {
        if (!ours()) return false;
        this.ownedStatsSubs.push(sub);
        return true;
      });
      if (!ours()) return;
      this.activityOwed = unmade;
      this.activityTriedAt = this.uptimeMs();
      if (unmade.size === want.length) return;
      this.announceActivityFeeds();
      // What changed while no state feed was live: the live-state cache and
      // the owner's pause toggle.
      // Not with the connection down (v0.79.8): a notification subscribe that
      // failed that way after the state feed was made leaves the read to the
      // reconnect's rebuild.
      if (want.includes('state_changed') && !unmade.has('state_changed') && this.client.ready()) void this.fetchEntityStates();
    } finally {
      this.activityRetryBusy = false;
    }
  }

  /**
   * The activity feeds' state, on the Log screen where their rows land and in
   * the add-on log (v0.79.7): at each rebuild that keeps its feeds, and when
   * the retry makes an owed one. A failed retry adds no row, and neither
   * adds one once the connection is down.
   */
  private announceActivityFeeds(): void {
    // Not once the socket the feeds rode is gone (v0.79.7 review): no retry
    // runs while it is down, and the reconnect's rebuild makes the feeds and
    // announces them. Through v0.79.6 a rebuild whose state_changed
    // subscribe failed that way added no row, and one whose notification
    // subscribe did added `activity feed live`.
    if (!this.client.ready()) return;
    const owed = this.activityOwed;
    const n = this.entityIndex.size;
    if (owed.has('state_changed')) {
      const what = owed.has('zwave_js_notification') ? 'its state_changed and notification subscribes' : 'its state_changed subscribe';
      this.pushEvent('net', 'warn', 'system', null, `activity feed down — ${what} failed; retried after a minute`);
      this.log(`activity log: ${[...owed].join(' + ')} not subscribed — retried after a minute`);
    } else if (owed.size > 0) {
      this.pushEvent('net', 'info', 'system', null, `activity feed live — watching ${n} device entities; notifications down, retried after a minute`);
      this.log(`activity log: subscribed state_changed (${n} entities); zwave_js_notification not subscribed — retried after a minute`);
    } else {
      // A visible marker in the activity log itself so a (re)connect is legible
      // right where the user is watching — useful given the WS can wedge.
      this.pushEvent('net', 'info', 'system', null, `activity feed live — watching ${n} device entities`);
      this.log(`activity log: subscribed state_changed + notifications (${n} entities)`);
    }
  }

  /** Map an HA `state_changed` event → a `value` activity-log entry (tracked
   *  zwave entities only). Ignores no-op churn and throttles numeric telemetry. */
  private onStateChanged(ev: unknown): void {
    // (0) The owner's pause toggle (v0.72.0) — read, never logged as a value.
    const d = (ev as { data?: { entity_id?: unknown; new_state?: { state?: unknown; last_changed?: unknown } | null } } | null)?.data;
    if (d?.entity_id === PAUSE_ENTITY) {
      const st = typeof d.new_state?.state === 'string' ? d.new_state.state : null;
      this.autonomy.noteHa(st, stampOf(d.new_state?.last_changed), { source: 'event' });
      return;
    }
    // (1) Keep the LIVE-state cache fresh for tracked entities — done FIRST and
    // unconditionally, so attribute-only changes (a dimmer level moving while
    // state stays "on") and throttled/no-op sensor updates still refresh Detail.
    this.updateLiveState(ev);
    // (2) The value-log mapping (throttled, skips no-op transitions).
    const m = mapStateChanged(ev, this.entityIndex, Date.now(), this.lastValueAt);
    if (!m) return;
    this.pushEvent('net', 'info', 'value', m.nodeId, m.text, {
      entityId: m.entityId,
      entityName: m.entityName,
      domain: m.domain,
      oldState: m.oldState,
      newState: m.newState,
    });
  }

  /** Refresh {@link stateByEntityId} from a raw `state_changed` event, for tracked
   *  mesh entities only. Drops removals (new_state null) so the last known good
   *  state lingers rather than vanishing mid-frame. */
  private updateLiveState(ev: unknown): void {
    const d = (ev as { data?: { entity_id?: string; new_state?: { state?: string; attributes?: Record<string, unknown> } | null } } | null)?.data;
    const eid = d?.entity_id;
    if (!eid || !this.entityIndex.has(eid)) return;
    const ns = d?.new_state;
    if (!ns || typeof ns.state !== 'string') return; // removal / malformed — keep prior
    // Sanitize the device-controlled state string before it can reach a TUI frame
    // (strips control/ESC bytes + folds wide chars — same boundary as the value
    // log, notifications, and device names; an un-sanitized state could inject a
    // newline/ANSI and corrupt the exact-rows frame).
    this.stateByEntityId.set(eid, { state: sanitizeLabel(ns.state), attrs: pickDisplayAttrs(ns.attributes) });
  }

  /** Map a `zwave_js_notification` event → a `notification` log entry (defensive:
   *  the payload shape varies by notification type/CC). */
  private onZwaveNotification(ev: unknown): void {
    const d = (ev as { data?: Record<string, unknown> } | null)?.data;
    if (!d) return;
    const nodeId = typeof d.node_id === 'number' ? d.node_id : null;
    const label = String(d.label ?? d.event_label ?? d.command_class_name ?? 'notification');
    const val = d.event_label ?? d.event ?? d.value ?? d.parameters;
    const raw = val != null && String(val) !== label ? `${label}: ${String(val).slice(0, 48)}` : label;
    this.pushEvent('net', 'info', 'notification', nodeId, sanitizeLabel(raw));
  }

  /**
   * Read slow-moving entity states in one get_states pass: battery levels AND
   * firmware-update status.
   *
   * CADENCE (v0.26, assessment fix): called after each registry (re)load /
   * reconnect AND every ENTITY_REFRESH_MS by a timer. The old comment claimed
   * it rode "the battery poll" — a poll that did not exist, so on a stable
   * connection battery drain past the low-battery gate and newly-available
   * firmware updates never reached the roster, the ≤25% gate, or the
   * battery-low symptom until the next reconnect. The two slow-moving alerts
   * this feature exists for were exactly the ones a healthy connection froze.
   */
  private async fetchEntityStates(): Promise<void> {
    try {
      const states = await this.client.send<RawEntityState[]>({ type: 'get_states' });
      // The owner's pause toggle (v0.72.0), from the same read — BEFORE the
      // registry check, so it is read even before the registry loads. Absent
      // from a full read is NOT a deletion (HA lists input_boolean late at
      // startup): a toggle last seen pausing stays paused (`source: 'full'`).
      const toggle = states.find((s) => s.entity_id === PAUSE_ENTITY) ?? null;
      this.autonomy.noteHa(toggle?.state ?? null, stampOf(toggle?.last_changed), { source: 'full' });
      // entityIndex ⊇ (battery ∪ update ∪ every other tracked mesh entity); an
      // empty index means the registry hasn't loaded yet — nothing to seed.
      if (this.entityIndex.size === 0) return;
      for (const s of states) {
        const bNode = this.batteryEntityToNode.get(s.entity_id);
        if (bNode != null) {
          const lvl = Number(s.state);
          if (Number.isFinite(lvl)) this.batteryByNode.set(bNode, Math.round(lvl));
        }
        // Seed the LIVE-state cache for every tracked mesh entity (v0.22). The
        // state_changed subscription keeps it fresh after this; this pass fills
        // in everything that isn't currently transitioning.
        if (this.entityIndex.has(s.entity_id)) {
          this.stateByEntityId.set(s.entity_id, { state: sanitizeLabel(s.state), attrs: pickDisplayAttrs(s.attributes) });
        }
      }
      // Rebuilt fresh each pass (a node may have >1 firmware target — aggregated).
      this.firmwareByNode = aggregateFirmware(states, this.updateEntityToNode);
    } catch (e) {
      this.log(`entity states fetch failed: ${errMsg(e)}`);
    }
  }

  /** v0.22: a node's entities joined with their current live state. Order follows
   *  the registry entity order; entities with no state yet read `state: null`. */
  entityStates(nodeId: number): EntityLiveState[] {
    const ents = this.entitiesByNodeId.get(nodeId) ?? [];
    return ents.map((e) => {
      const live = this.stateByEntityId.get(e.entityId);
      return {
        entityId: e.entityId,
        domain: e.domain,
        name: e.name ?? e.entityId,
        state: live ? live.state : null,
        attrs: live ? live.attrs : {},
      };
    });
  }

  /** v0.22: cached config-parameter result for a node (idle until first request). */
  configParams(nodeId: number): ConfigParamsResult {
    return this.configByNode.get(nodeId) ?? { status: 'idle', params: [] };
  }

  /** v0.23: drop a node's cached config parameters so the next requestConfigParams
   *  re-fetches — called after a successful set_config_parameter write. */
  invalidateConfigParams(nodeId: number): void {
    this.configByNode.delete(nodeId);
    this.configFetchAt.delete(nodeId);
  }

  /** v0.22: idempotently kick off a config-parameter fetch. No-op while loading,
   *  already-ready, or unsupported; errors retry after CONFIG_RETRY_MS. */
  requestConfigParams(nodeId: number): void {
    const cur = this.configByNode.get(nodeId);
    if (cur && (cur.status === 'loading' || cur.status === 'ready' || cur.status === 'unsupported')) return;
    if (cur?.status === 'error' && Date.now() - (this.configFetchAt.get(nodeId) ?? 0) < CONFIG_RETRY_MS) return;
    void this.fetchConfigParams(nodeId);
  }

  /** Async body of {@link requestConfigParams}. Fire-and-forget; never throws. */
  private async fetchConfigParams(nodeId: number): Promise<void> {
    const devId = this.deviceIdOf(nodeId);
    this.configFetchAt.set(nodeId, Date.now());
    if (!devId) {
      this.configByNode.set(nodeId, { status: 'unsupported', params: [], error: 'no HA device for this node' });
      return;
    }
    // The answer is stored only while this fetch's own entry is still the
    // cache's (v0.79.5): a device change, a device swap, a departure, a network
    // reset or a write's invalidate drops the entry, so an answer for the old
    // device that lands after it — or for a fetch a later one superseded — is
    // not served as the node's parameters, and the next request asks again.
    const pending: ConfigParamsResult = { status: 'loading', params: [] };
    this.configByNode.set(nodeId, pending);
    try {
      const raw = await this.client.send<Record<string, RawConfigParam>>({ type: 'zwave_js/get_config_parameters', device_id: devId });
      if (this.configByNode.get(nodeId) !== pending) return;
      this.configByNode.set(nodeId, { status: 'ready', params: mapConfigParams(raw) });
    } catch (e) {
      if (this.configByNode.get(nodeId) !== pending) return;
      this.configByNode.set(nodeId, { status: 'error', params: [], error: errMsg(e) });
      this.log(`config params fetch failed for node ${nodeId}: ${errMsg(e)}`);
    }
  }

  /** Epoch ms of the last statistics event of the feed set (node or
   *  controller), or null: not a replayed snapshot, nor an event of a feed a
   *  node's own re-subscribe or the retry made (v0.79.6). */
  lastStatsUpdated(): number | null {
    return this.lastStatsAt;
  }

  /**
   * When the driver last (re)started under us (v0.65.0) — auto-ping uses it to
   * refuse attribution for the driver's own restart ping burst.
   *
   * TWO ANCHORS, because one of them is missing exactly when it is needed
   * (v0.65.0 review). The driver-WS version handshake is the precise signal,
   * but it requires the driver-WS link to come back — and a driver restart is
   * the event most likely to take that link down. In the 2026-09-15 audit the
   * second restart's reconnect ladder stopped after attempt 2 and never
   * handshook again, leaving this reading 22 h stale while 25 of the 28
   * fabricated `self-proven` credits were booked. The zwave_js config-entry
   * reload is the teardown half of the same restart, it is observed on the HA
   * socket (which stayed up), and it lands seconds BEFORE the driver's ping
   * burst — so take whichever is later.
   *
   * Bounded by construction, so neither anchor can become a stuck switch: the
   * consumer compares a node's `lastSeen` against this stamp within
   * `DRIVER_BURST_MS`, so a stale stamp matches nothing.
   */
  driverReconnectedAt(): number | null {
    const ws = this.driverWsConnAt;
    const reload = this.entryReloadAt;
    if (ws == null) return reload;
    if (reload == null) return ws;
    return Math.max(ws, reload);
  }

  /**
   * The driver starts KNOWN to this run (v0.79.3), for node-down's start
   * window: the host's boot, a driver restart seen over the link, and one the
   * previous run saw on this boot. NOT `driverReconnectedAt()`: that one also
   * moves at this add-on's own first handshake, which v0.79.2 read as a driver
   * start, so after a deploy a FLiRS node already Dead lost its raised
   * node-down for 90 minutes. A Z-Wave JS restart this add-on did not see is
   * not known, and a death then keeps the 5-minute dwell. Among them: one that
   * ran entirely while the add-on was down; one whose link end it saw that
   * the next run does not take, because the add-on was down more than
   * DRIVER_DROP_CARRY_MS after its last save, or crashed before a save wrote
   * that end (v0.79.5); and one that never dropped the link, such as an
   * in-place driver re-init that keeps it (inferred: an NVM restore).
   */
  driverStarts(now = Date.now()): DriverStart[] {
    // The host's boot as of `now`, marked `boot`: the detector judges it at a
    // death's first Dead reading only (v0.79.5), where the onset is `now`, so
    // the window is judged on the host's uptime whatever the wall clock reads,
    // and the verdict then stays both ways, so a later clock step changes
    // neither. It is taken from uptime on every tick, not once: a death first
    // seen after a clock step is judged on the uptime at its own first reading.
    const boot = now - this.uptimeMs();
    return [{ from: boot, to: boot, boot: true as const }, this.driverRestart, this.carriedDriverStart].filter((s): s is DriverStart => s != null);
  }

  /** What the next run carries (v0.79.3): a restart this run saw, which is
   *  newer than any it was carried, else the carried one. The boot is not
   *  carried — the next run reads its own. */
  private newestDriverRestart(): DriverStart | null {
    return this.driverRestart ?? this.carriedDriverStart;
  }

  /** When the controller reported its receiver off and has not reported it back
   *  on (v0.65.0), or null. Auto-ping suppresses every lane while it is set. */
  controllerRfOffSince(): number | null {
    return this.driverWs?.controllerRfOffSince() ?? null;
  }

  /** Rolling RSSI/RTT history for a node (for sparklines). Empty when unknown.
   *  READONLY VIEW, not a copy (v0.26): the Overview calls this once per node
   *  row per 1 Hz frame, and cloning two 60-sample arrays per call made the
   *  hottest render path also the biggest allocator. The readonly type is the
   *  guard — render code filters/slices into new arrays when it needs to. */
  history(nodeId: number): { rssi: readonly number[]; rtt: readonly number[] } {
    const h = this.histByNode.get(nodeId);
    return h ? { rssi: h.rssi, rtt: h.rtt } : { rssi: EMPTY_SERIES, rtt: EMPTY_SERIES };
  }

  /** Coarse long-horizon RSSI/RTT trend (1 pt/min ≈ 2h). Empty when unknown.
   *  Readonly view — see history(). */
  historyLong(nodeId: number): { rssi: readonly number[]; rtt: readonly number[] } {
    const h = this.histLongByNode.get(nodeId);
    return h ? { rssi: h.rssi, rtt: h.rtt } : { rssi: EMPTY_SERIES, rtt: EMPTY_SERIES };
  }

  /** Per-node evidence samples (M2). A copy, newest last; [] when none/no store. */
  evidence(nodeId: number): EvidenceSample[] {
    return this.evidenceStore ? [...this.evidenceStore.forNode(nodeId)] : [];
  }

  evidenceCoarse(nodeId: number): CoarseBucket[] {
    return this.evidenceStore ? [...this.evidenceStore.coarseForNode(nodeId)] : [];
  }

  /** The coarse tier the detectors read (v0.82.0): the store's own array, not
   *  a copy — detectSymptoms only reads it. [] with no store. */
  private coarseOf(nodeId: number): readonly CoarseBucket[] {
    return this.evidenceStore?.coarseForNode(nodeId) ?? [];
  }

  /**
   * Measured route stability from the persisted coarse tier (v0.34).
   *
   * Sums the SAME `dRouteChanges` accumulator the route-churn detector reads,
   * over the whole coarse window, so "this detector has never fired" becomes a
   * measurement instead of an assumption. `hours` is derived from the bucket
   * SPAN actually held (not from a nominal retention constant), so the label
   * can never over-claim the history behind it.
   */
  routeStability(nodeId: number): { changes: number; hours: number } | null {
    if (!this.evidenceStore) return null;
    const buckets = this.evidenceStore.coarseForNode(nodeId);
    if (buckets.length === 0) return { changes: 0, hours: 0 };
    let changes = 0;
    for (const b of buckets) changes += b.routeChanges ?? 0;
    // Span = first bucket start → end of the last bucket, so a single bucket
    // reports its own width rather than zero.
    const spanMs = buckets[buckets.length - 1].t0 - buckets[0].t0 + COARSE_BUCKET_MS;
    return { changes, hours: spanMs / 3_600_000 };
  }

  routeFailures(nodeId: number): RouteFailureEvent[] {
    return this.evidenceStore ? [...this.evidenceStore.routeFailures(nodeId)] : [];
  }

  evidenceCoverage(nodeId: number): (NodeCoverage & { statusFeedLive: boolean; statsFeedLive: boolean }) | null {
    const cov = this.evidenceStore?.coverage(nodeId);
    if (!cov) return null;
    // Subscription state is part of coverage (DESIGN §3.1): "no evidence" from
    // a node whose feeds are DOWN is a monitoring hole, not node silence.
    //
    // ANDed with the socket, because the idempotency sets mean "a subscribe
    // call once succeeded" and are cleared only by the NEXT epoch's resubscribe
    // run — through a disconnect they stay populated, so on their own the
    // badges would glow green for the entire duration of the largest
    // monitoring hole there is (v0.35 review). Both feeds ride this one HA
    // socket, so both go dark together when it drops — which is exactly when
    // the MONITORING HOLE line must be able to fire.
    const up = this.client.ready();
    return { ...cov, statusFeedLive: up && this.statusSubbed.has(nodeId), statsFeedLive: up && this.statsSubbedNodes.has(nodeId) };
  }

  /** Map a raw node-statistics event → cached NodeStats. `fleet`: the feed
   *  was made by a rebuild of the feed set, the only feeds whose events stamp
   *  the fleet's liveness clock (v0.79.6, NodeSubRun). */
  private onNodeStats(ev: unknown, fleet: boolean): void {
    const e = ev as Record<string, unknown> | null;
    if (!e || e.source !== 'node') return;
    const nodeId = statsNodeId(e);
    if (nodeId == null) return;
    // COUNTER VALIDATION (DR): a malformed event whose counters are missing
    // must be REJECTED, not coerced to 0 — a coerced-0 snapshot re-baselines
    // the evidence deltas at zero, and the next real event's cumulative value
    // then lands as one giant fabricated "valid" delta. Skip the event whole;
    // the previous cached stats stay authoritative.
    const counters = statsCounters(e);
    if (!counters) {
      this.log(`node ${nodeId}: malformed statistics event (non-numeric counters) — ignored`);
      return;
    }
    // FLEET LIVENESS (v0.67.0). This stamp is what the dead-feed watchdog AND
    // `binary_sensor.zwave_tui_degraded` both measure silence against, and it
    // was written unconditionally — including for the snapshots a re-subscribe
    // REPLAYS. So a re-arm that did NOT revive the feed still zeroed the
    // blindness clock, and sustained blindness became a 10-minute sawtooth the
    // alarm could never latch on: exactly the 2026-09-15 failure this sensor
    // exists to catch, failing open again at a slower cadence. The display
    // stamp below has had the replay discipline since v0.26; the fleet stamp
    // one line above it never got it. A feed one node's own re-subscribe or
    // the retry made never stamps it (v0.79.6): revived alone, it would keep
    // the clock fresh while the rest of the feed set, the controller's
    // included, stayed bound to node objects Home Assistant no longer holds.
    const arrivedAt = Date.now();
    if (fleet && arrivedAt >= this.statsReplayUntil) this.lastStatsAt = arrivedAt;
    this.statsArrivedAt.set(nodeId, arrivedAt);
    const prev = this.statsByNode.get(nodeId);
    // DISPLAYED lastSeen (v0.26, assessment fix). Every (re)subscribe REPLAYS
    // each node's current snapshot, and stamping arrival time unconditionally
    // fabricated "seen 0s ago" for all 39 nodes on every reconnect — exactly
    // when an operator is looking. The evidence path always had the replay
    // rule (isFreshSample requires counter movement); the display path now
    // gets the same discipline, three-way:
    //  · a HEARING counter moved vs our cache → the node was heard → stamp
    //    arrival. Only three qualify (v0.64.6): commands TX, RX and dropped-RX,
    //    the zwave-js increments that sit beside the driver's own lastSeen
    //    update (a send the node acknowledged, or a frame received from it).
    //    The response-timeout counter moves when the node did NOT answer a
    //    command expecting a reply, the report timeout plus the command's
    //    round-trip time after the acknowledgement that already moved commands
    //    TX and in its own statistics event, so it moving alone stamped "heard"
    //    at the moment the node went silent — and auto-ping reads this stamp as
    //    a probe's answer. The dropped-TX counter is excluded defensively: on
    //    zwave-js 15.27.1 a plain NoAck throws before its only increment, which
    //    runs only after a send cut short because the node's S0 nonce report or
    //    S2 SOS nonce report arrived before the ACK, when the node was just
    //    heard;
    //  · replay with no movement    → carry the previous stamp forward;
    //  · a counter that went BACKWARDS → a NEW driver, whose statistics start
    //    at zero (zwave-js holds them in memory only: `_statistics` is built by
    //    `createEmpty()` and never persisted), so the cache belongs to the
    //    process that just died. That is not a transmission — carry the stamp
    //    forward. Without this the re-arm's own replay, which by construction
    //    runs seconds after a driver restart, stamped "seen just now" on every
    //    node at once, including the ones the new driver could NOT reach: the
    //    v0.26 "seen 0s ago for all 39 nodes" fabrication, reopened on a socket
    //    that never closed (v0.65.0 review). Same inference `guardedDeltas`
    //    already makes one layer down — ANY counter backwards ⇒ driver restart;
    //  · FIRST delivery (no cache)  → we cannot distinguish replay from real,
    //    so no arrival stamp at all — the driver's own lastSeen (driver-ws,
    //    merged in buildNode) covers it, and "no data yet" beats a fabricated
    //    "just now" on every boot.
    const counterReset =
      prev != null &&
      (counters.tx < prev.commandsTX ||
        counters.rx < prev.commandsRX ||
        counters.dropRx < prev.commandsDroppedRX ||
        counters.dropTx < prev.commandsDroppedTX ||
        counters.timeout < prev.timeoutResponse);
    const moved =
      prev != null &&
      !counterReset &&
      (prev.commandsTX !== counters.tx ||
        prev.commandsRX !== counters.rx ||
        prev.commandsDroppedRX !== counters.dropRx);
    const stats: NodeStats = {
      rtt: num(e.rtt),
      rssi: num(e.rssi),
      lwr: this.mapRoute(e.lwr),
      nlwr: this.mapRoute(e.nlwr),
      commandsTX: counters.tx,
      commandsRX: counters.rx,
      commandsDroppedTX: counters.dropTx,
      commandsDroppedRX: counters.dropRx,
      timeoutResponse: counters.timeout,
      lastSeen: moved ? Date.now() : prev?.lastSeen ?? null,
    };
    this.statsByNode.set(nodeId, stats);
    // routeFailedBetween is TRANSIENT: the driver rewrites `lwr` from every TX
    // report, so the pair rides only the events between a failed-over TX
    // report and the next one — latch it into the evidence store as it
    // arrives (DR).
    //
    // ONE RECORD PER TX REPORT (v0.80.1). This recorded a pair only when it
    // differed from the previous event's `lwr ?? nlwr` pair, and the driver
    // moves the failing route into `nlwr` when the node goes back to its
    // stored route — so the next failover on the same hop matched the parked
    // pair and was never recorded. On the reference mesh 6 failovers on this
    // add-on's own reads were logged in 66 h and 1 was recorded, while the
    // sensor's `lower_bound` said the count was complete. Now: the pair on
    // THIS event's `lwr`, recorded when the route statistics were rewritten in
    // this event and nothing has been recorded at this TX count yet. The
    // throttle can send the counter first, with the old route, and the route
    // 250 ms later with the counters unchanged (OUR READ, below), so the TX
    // count is compared with the last recorded failure's, not the previous
    // event's; the leading half of the next TX report still carries the old
    // route, unchanged, and records nothing. A repeated event changes neither.
    //
    // …and a failover only `nlwr` carries: two TX reports inside one 250 ms
    // throttle window, the failover and the return to the stored route, reach
    // this add-on as one event whose `lwr` is the stored route and whose `nlwr`
    // is the failover. Its pair is recorded when `nlwr` was rewritten in this
    // event and is not the newest failover this add-on saw in `lwr` or took
    // from `nlwr`; a failover parked after it was seen in `lwr` (the split
    // shape above) is that route, so it records nothing more, and neither does
    // the same parked route again after a blink. Still read as one: a failover
    // whose readings are identical to the previous failover's, with no other
    // failover between them (two in a row, or one the throttle folded into a
    // return to the stored route).
    //
    // `prev` required: the first event after the node's statistics cache is
    // empty (this add-on's first for the node, or the first after the cache
    // was dropped) is a REPLAY of driver state — latching its (possibly old)
    // pair would fabricate a fresh failure timestamp on every restart
    // (review). The replay still marks what it carries, so a later event that
    // carries the same report again records nothing either.
    const rf = stats.lwr?.routeFailedBetween ?? null;
    const parkedRf = stats.nlwr?.routeFailedBetween ?? null;
    if (counterReset) this.routeFailMark.delete(nodeId);
    if (rf || parkedRf) {
      const mark = this.routeFailMark.get(nodeId) ?? { tx: null, route: null };
      const parked = JSON.stringify(stats.nlwr);
      if (parkedRf && !sameRouteStat(prev?.nlwr ?? null, stats.nlwr) && parked !== mark.route) {
        if (prev) this.evidenceStore?.recordRouteFailure(nodeId, parkedRf);
        mark.route = parked;
      }
      const rfTx = counters.tx + counters.dropTx;
      if (rf && !sameRouteStat(prev?.lwr ?? null, stats.lwr) && mark.tx !== rfTx) {
        if (prev) this.evidenceStore?.recordRouteFailure(nodeId, rf);
        mark.tx = rfTx;
      }
      if (rf) mark.route = JSON.stringify(stats.lwr);
      this.routeFailMark.set(nodeId, mark);
    }

    // Append to the rolling history (skip RSSI sentinels 125/126/127), and
    // accumulate the same samples into the coarse interval mean (rollCoarse
    // folds them into the long-horizon ring once a minute).
    const h = this.histByNode.get(nodeId) ?? { rssi: [], rtt: [] };
    const acc = this.coarseAccum.get(nodeId) ?? { rssiSum: 0, rssiN: 0, rttSum: 0, rttN: 0 };
    if (stats.rssi != null && stats.rssi < 0 && stats.rssi > -128) {
      h.rssi.push(stats.rssi);
      if (h.rssi.length > HIST_MAX) h.rssi.shift();
      acc.rssiSum += stats.rssi;
      acc.rssiN += 1;
    }
    if (stats.rtt != null && stats.rtt >= 0) {
      h.rtt.push(stats.rtt);
      if (h.rtt.length > HIST_MAX) h.rtt.shift();
      acc.rttSum += stats.rtt;
      acc.rttN += 1;
    }
    this.histByNode.set(nodeId, h);
    this.coarseAccum.set(nodeId, acc);
    this.histDirty = true;
    // Log a route change (repeater chain differs) so the mesh's re-routing is
    // visible — and count it into the evidence accumulator (route churn).
    //
    // BOTH sides must be KNOWN — see `isRouteChange`. The driver may report
    // statistics with no `lwr` at all, and a route we cannot see has not moved;
    // we have merely stopped watching it. Counting the disappearance and the
    // reappearance would score two changes for zero re-routing, and route-churn
    // fires at four.
    // WHICH EVENTS CARRY OUR PROBE'S TX REPORT (v0.71.0). zwave-js rewrites
    // `lwr` from EVERY frame's TX report, so a time window alone cannot say whose
    // it was — the ladder's retry, an operator's ping or an automation's command
    // inside the same 90 s would all look like our read's. Ours is the first TX
    // report for the node after the stamp: the first event in which the TX
    // counters moved past the stamp's snapshot. zwave-js's statistics throttle
    // (one emit per 250 ms, trailing) usually splits that one report in two on a
    // quiet node — the counter increment emitted at once with the OLD route, and
    // the new route in the trailing emit — so the attribution stays open across
    // events with the SAME counters for `OUR_TX_TRAIL_MS`. It closes when the
    // counters move again (another frame), when the window passes, or once a
    // route change has been judged on it. A driver restart (counters backwards)
    // voids it. (A frame to the node that was already queued or in flight when
    // our read was stamped reports first and would be taken for ours; the read
    // waits at NodeQuery priority, so that is possible, and bounded to one.)
    let ourFrame: { lane: 'sweep' | 'verify'; frame: ProbeFrameLite; sinceMs: number } | null = null;
    {
      const txNow = counters.tx + counters.dropTx;
      const sent = this.measurementSent.get(nodeId);
      if (counterReset) {
        this.measurementSent.delete(nodeId);
        this.ourTxReport.delete(nodeId);
      } else if (sent != null && sent.tx0 == null) {
        this.measurementSent.delete(nodeId);
      } else if (sent != null && sent.tx0 != null && txNow > sent.tx0) {
        this.measurementSent.delete(nodeId);
        const sinceMs = Date.now() - sent.at;
        // Exactly ONE TX report since the stamp, or the route this event
        // carries is a later frame's (the throttle coalesced several).
        if (txNow === sent.tx0 + 1 && sinceMs >= 0 && sinceMs <= ANSWER_GRACE_MS) {
          this.ourTxReport.set(nodeId, { at: sent.at, txAt: txNow, lane: sent.lane, frame: sent.frame, sinceMs, until: Date.now() + OUR_TX_TRAIL_MS });
        } else this.ourTxReport.delete(nodeId);
      } else {
        const held = this.ourTxReport.get(nodeId);
        if (held != null && (txNow !== held.txAt || Date.now() > held.until)) this.ourTxReport.delete(nodeId);
      }
      const held = this.ourTxReport.get(nodeId);
      if (held != null) ourFrame = { lane: held.lane, frame: held.frame, sinceMs: held.sinceMs };
    }
    if (isRouteChange(prev?.lwr, stats.lwr)) {
      // OUR READ MOVED IT (v0.71.0) only when all three hold: this event carries
      // our measurement probe's own TX report (above), that probe was a routed
      // read (a NoOp cannot compute a route), and THIS transmission failed over —
      // `routeFailedBetween` is set by the driver only on a TX report whose route
      // failed on the way. A route change that is merely first SEEN on our probe
      // (an owner's route rebuild, a priority route, the controller's own
      // re-route earlier) is revealed, not caused: statistics move only on a TX
      // report, and on a quiet node our sweep is often the next frame.
      const ours = ourFrame != null && ourFrame.frame === 'read' && stats.lwr?.routeFailedBetween != null;
      const lane = ourFrame?.lane === 'verify' ? 'verification' : 'sweep';
      // One report, one route: judged, it cannot be ours again.
      this.ourTxReport.delete(nodeId);
      this.pushEvent('net', 'info', 'route', nodeId, `route → ${fmtRoute(stats.lwr)}` +
        (ours ? ` (our ${lane} routed read failed over ${Math.round(ourFrame!.sinceMs / 1000)}s after it went out)` : ''));
      this.logRouteChange(nodeId, prev?.lwr ?? null, stats.lwr, Date.now());
      if (ours) {
        // Not route CHURN: route-churn fires at four changes in ten minutes,
        // and a verification burst whose reads keep failing over between two
        // routes would feed it by itself — an episode our probing opens and
        // then asks to verify with more probing.
        this.measurementReroutes.add(nodeId);
        this.measurementRerouteAt.set(nodeId, Date.now());
        if (ourFrame!.lane === 'sweep') this.evidenceStore?.recordProbeReroute(nodeId);
        this.log(`auto-ping: node ${nodeId}'s stored route failed on our ${lane} routed read and the controller ` +
          `delivered it by another (${fmtRoute(stats.lwr)}) — its open rate, RTT, signal, return-path and route-churn episodes are confounded`);
      } else {
        this.routeChangeAccum.set(nodeId, (this.routeChangeAccum.get(nodeId) ?? 0) + 1);
      }
    }
  }

  /**
   * Log a route change (v0.80.3), at most one line per node per
   * ROUTE_LOG_SPACING_MS. The Log screen's `route →` event lives only in the
   * in-memory ring, and the coarse tier keeps no route, so a spell read back
   * from the archive could not be tied to the route it ran on. A change inside
   * the spacing is held back and counted; the newest one is logged when the
   * spacing has passed, or at shutdown (flushRouteLog), so a burst's last line
   * is the route the node settled on.
   */
  private logRouteChange(nodeId: number, from: RouteStat | null, to: RouteStat | null, now: number): void {
    // A held change whose spacing has passed is logged first, in order.
    this.flushRouteLog(now);
    const e = this.routeLog.get(nodeId);
    if (e == null || now - e.at >= ROUTE_LOG_SPACING_MS) {
      this.routeLog.set(nodeId, { at: now, held: null });
      this.log(`route: node ${nodeId} ${routeWords(to)} (was ${routeWords(from)})`);
      return;
    }
    e.held = { n: (e.held?.n ?? 0) + 1, firstAt: e.held?.firstAt ?? now, lastAt: now, lwr: to };
  }

  /** Log the newest held-back route change of each node whose spacing has
   *  passed, or of every node at `force` (shutdown); forget nodes with
   *  nothing held whose spacing has passed (v0.80.3). */
  private flushRouteLog(now: number, force = false): void {
    for (const [id, e] of this.routeLog) {
      if (e.held == null) {
        if (now - e.at >= ROUTE_LOG_SPACING_MS) this.routeLog.delete(id);
        continue;
      }
      if (!force && now - e.at < ROUTE_LOG_SPACING_MS) continue;
      const h = e.held;
      this.log(`route: node ${id} ${routeWords(h.lwr)} since ${utcClock(h.lastAt)} — the newest of ${h.n} change${h.n === 1 ? '' : 's'} ` +
        `from ${utcClock(h.firstAt)} held back by the one-line-per-${ROUTE_LOG_SPACING_MS / 60_000}-min spacing`);
      this.routeLog.set(id, { at: now, held: null });
    }
  }

  /** The controller's own troubles (v0.82.3), in the add-on log and on the Log
   *  screen: a jam is over before anyone could look at one. */
  private sayController(lines: readonly CtrlLine[]): void {
    for (const l of lines) {
      this.log(`controller: ${l.text}`);
      this.pushEvent('net', l.severity, 'system', null, `controller: ${l.text}`);
    }
  }

  /** Map the raw controller-statistics event via the exported pure mapper. */
  private onControllerStats(ev: unknown): void {
    const mapped = mapControllerStats(ev);
    if (mapped == null) {
      // Distinguish "not a controller event" (routine) from "controller event
      // with broken counters" (worth a log line).
      const e = ev as Record<string, unknown> | null;
      if (e && e.source === 'controller') {
        this.log('controller: malformed statistics event (non-numeric counters) — ignored');
      }
      return;
    }
    // Replay-gated for the same reason as the per-node stamp (v0.67.0): the
    // controller's snapshot is replayed by every re-subscribe too.
    const ctrlAt = Date.now();
    if (ctrlAt >= this.statsReplayUntil) this.lastStatsAt = ctrlAt;
    this.ctrlStats = mapped;
  }

  /** Convert a raw route (repeaters as HA device_ids) → RouteStat (node ids). */
  private mapRoute(r: unknown): RouteStat | null {
    return mapRouteRaw(r, (devId) => this.deviceIdToNodeId.get(String(devId)) ?? 0);
  }
}

/**
 * Pure mapper for the raw controller-statistics event → ControllerStatsShape.
 * Returns null for a non-controller event OR a controller event with any
 * non-numeric required counter (the DR rejection rule: coercing a malformed
 * event to zeros would re-baseline the evidence deltas and fabricate a giant
 * delta on the next real event).
 *
 * ★ `timout_response`: HA's own source misspells the key; accept either
 *   spelling so an upstream fix can't zero the field forever. Exported so a
 *   test pins BOTH spellings and the all-counters-numeric rejection — this
 *   mapping had zero tests through five releases (v0.26 assessment).
 */
export function mapControllerStats(ev: unknown): {
  messagesTX: number; messagesRX: number; messagesDroppedTX: number;
  messagesDroppedRX: number; NAK: number; CAN: number; timeoutACK: number;
  timeoutResponse: number; timeoutCallback: number | null;
} | null {
  const e = ev as Record<string, unknown> | null;
  if (!e || e.source !== 'controller') return null;
  const msgTx = num(e.messages_tx);
  const msgRx = num(e.messages_rx);
  const msgDropTx = num(e.messages_dropped_tx);
  const msgDropRx = num(e.messages_dropped_rx);
  const nak = num(e.nak);
  const can = num(e.can);
  const tAck = num(e.timeout_ack);
  const tRes = num(e.timout_response) ?? num(e.timeout_response);
  // Optional — absence must not reject the event (see the type's comment).
  const tCb = num(e.timeout_callback);
  if (msgTx == null || msgRx == null || msgDropTx == null || msgDropRx == null ||
      nak == null || can == null || tAck == null || tRes == null) {
    return null;
  }
  return {
    messagesTX: Math.trunc(msgTx),
    messagesRX: Math.trunc(msgRx),
    messagesDroppedTX: Math.trunc(msgDropTx),
    messagesDroppedRX: Math.trunc(msgDropRx),
    NAK: Math.trunc(nak),
    CAN: Math.trunc(can),
    timeoutACK: Math.trunc(tAck),
    timeoutResponse: Math.trunc(tRes),
    timeoutCallback: tCb == null ? null : Math.trunc(tCb),
  };
}

/**
 * Resolve the node id from a raw statistics event. ★ Through HA 2026.8.3 the
 * INITIAL (on-subscribe) event carried `nodeId` (camelCase) while every
 * SUBSEQUENT live push carried `node_id` (snake_case); from HA 2026.9.0 both use
 * `node_id`. Accept both, or on the older releases the stats freeze at their
 * subscribe-time values. Exported so a test pins this exact behaviour.
 */
export function statsNodeId(ev: Record<string, unknown> | null | undefined): number | null {
  if (!ev) return null;
  if (typeof ev.nodeId === 'number') return ev.nodeId;
  if (typeof ev.node_id === 'number') return ev.node_id;
  return null;
}

/**
 * Pure route mapper: HA repeaters/route_failed_between are device_id strings —
 * `resolve` maps them to node ids. repeaters + repeaterRSSI stay index-aligned
 * (127 = the driver's "no reading" sentinel). Exported for testing.
 */
export function mapRouteRaw(r: unknown, resolve: (dev: unknown) => number): RouteStat | null {
  const raw = r as Record<string, unknown> | null;
  if (!raw) return null;
  const rawReps = Array.isArray(raw.repeaters) ? raw.repeaters : [];
  const rawRssi = Array.isArray(raw.repeater_rssi) ? raw.repeater_rssi : [];
  const repeaters: number[] = [];
  const repeaterRSSI: number[] = [];
  for (let i = 0; i < rawReps.length; i++) {
    repeaters.push(resolve(rawReps[i]));
    repeaterRSSI.push(num(rawRssi[i]) ?? 127);
  }
  const rfb = raw.route_failed_between;
  return {
    repeaters,
    protocolDataRate: num(raw.protocol_data_rate),
    rssi: num(raw.rssi),
    repeaterRSSI,
    routeFailedBetween: Array.isArray(rfb) && rfb.length === 2 ? [resolve(rfb[0]), resolve(rfb[1])] : null,
  };
}

/** Coerce to a finite number or null. */
function num(x: unknown): number | null {
  return typeof x === 'number' && Number.isFinite(x) ? x : null;
}

/** Two mapped routes are the same statistics (v0.80.1): every field, the
 *  failed pair and the signal readings included. `mapRouteRaw` builds each in
 *  one key order, so their JSON compares. */
function sameRouteStat(a: RouteStat | null, b: RouteStat | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The homeId cross-check decision (pure — the side-effecting purge/stop live in
 * `driverHomeOk`). OPTIMISTIC while either id is unknown (the driver's state
 * dump often precedes HA's first poll); once both are known a mismatch is
 * PROVEN and latches permanently (`latched`). Returns `newlyMismatched` on the
 * transition so the caller purges the acceptance-window data exactly once.
 */
/** What the log last said about one live symptom (v0.45.0). */
export interface LoggedSymptom {
  severity: Severity;
  nodeId: number | null;
  kind: SymptomKind;
  /** Its dwell start when it was raised (v0.82.1). */
  since?: number;
  /** Every member an edge-cluster has had while shown, ids ascending (v0.82.1). */
  members?: number[];
}

/**
 * One symptom transition as the add-on's own log carries it (v0.82.1):
 * `symptom 3:edge-cluster cleared since=2026-12-22T03:56:50Z members=68,69`.
 * The key reads as the episode lines' does. Ids only, no device names: an
 * operator may paste this log into an issue.
 */
export function symptomLogLine(key: string, what: string, was: Pick<LoggedSymptom, 'since' | 'members'>): string {
  const at = was.since == null ? NaN : new Date(was.since).getTime(); // NaN too for a date out of range
  return `symptom ${key} ${what}` +
    (Number.isFinite(at) ? ` since=${new Date(at).toISOString().slice(0, 19)}Z` : '') +
    (was.members?.length ? ` members=${was.members.join(',')}` : '');
}

/** The key each mesh-wide event is logged under, by the id its members'
 *  `subsumedBy` carries (v0.82.1). A cluster's id is its key already. */
const EVENT_KEYS: Record<string, string> = { ctrl: 'mesh:controller-degraded', mesh: 'mesh:mesh-interference' };

const SEV_ORDER: Record<Severity, number> = { watch: 0, warn: 1, crit: 2 };

/**
 * Diff the live symptom set against what the log has already said, and return
 * the events that close the gap (v0.45.0).
 *
 * The Log recorded a symptom's ONSET and nothing else. A symptom that appeared,
 * escalated `watch → crit`, and cleared produced exactly ONE line — the least
 * severe thing that ever happened — and an operator reading the log had no way
 * to know it had ended. The onset line was, in effect, permanent.
 *
 * Extracted as a pure function because the tick that owned this loop is
 * unreachable from tests; every other diffing rule in this file (`mapStateChanged`,
 * `driverHomeGuard`, `statsCounters`) is exported for the same reason.
 *
 * Three transitions, and one deliberate silence:
 *   - ONSET      — unchanged; severity maps crit→error, warn→warn, watch→info.
 *   - ESCALATION — only UPWARD. A de-escalation updates the stored severity
 *     silently: "it got less bad" is not news worth a line, and logging it
 *     would double the volume on a flapping node.
 *   - CLEARANCE  — always `info`, never carrying the original severity: a
 *     symptom ENDING is good news, and a red line saying so reads as a fault.
 */
export function diffSymptomLog(
  prev: ReadonlyMap<string, LoggedSymptom>,
  live: readonly Symptom[],
  /** Keys kept as logged, never "cleared": the held symptoms (heldSymptoms:
   *  s2-desync through a dark lane, v0.76.0; missed-replies, a held
   *  edge-cluster head, a held mesh-interference, v0.82.0) and the logged keys
   *  of a node off the roster (v0.82.0 review). */
  held: ReadonlySet<string> = new Set(),
  /** Matured held keys dropped this tick with no verdict, neither seen to end
   *  nor shown again (heldExpired, v0.82.0 review): withdrawn, not "cleared". */
  withdrawn: ReadonlySet<string> = new Set(),
  /** Shown keys another kind on the same node took over this tick, each with
   *  that kind (v0.82.0 review: a quiet-node at node-down's raise): handed
   *  over, not "cleared", since the problem went on under the other kind. */
  handedOver: ReadonlyMap<string, SymptomKind> = new Map(),
): { next: Map<string, LoggedSymptom>; events: { severity: LogEvent['severity']; nodeId: number | null; text: string }[]; lines: string[] } {
  const sevOf = (s: Severity): LogEvent['severity'] => (s === 'crit' ? 'error' : s === 'warn' ? 'warn' : 'info');
  const next = new Map<string, LoggedSymptom>();
  const events: { severity: LogEvent['severity']; nodeId: number | null; text: string }[] = [];
  // One line per event, for the add-on's own log (v0.82.1).
  const lines: string[] = [];

  for (const sym of live) {
    const k = `${sym.nodeId ?? 'mesh'}:${sym.kind}`;
    if (next.has(k)) continue; // one entry per key, matching the detector lifecycle
    const was = prev.get(k);
    const members = [...new Set([...(was?.members ?? []), ...(sym.members ?? [])])].sort((a, b) => a - b);
    const cur: LoggedSymptom = { severity: sym.severity, nodeId: sym.nodeId, kind: sym.kind, since: was?.since ?? sym.sinceMs, ...(members.length > 0 ? { members } : {}) };
    next.set(k, cur);
    if (!was) {
      events.push({ severity: sevOf(sym.severity), nodeId: sym.nodeId,
        text: `${sym.kind}${subsumptionLabel(sym.subsumedBy, ' ')}: ${firstSentence(sym.narrative)}` });
      lines.push(symptomLogLine(k, `raised (${sym.severity}${sym.subsumedBy != null ? `, under ${EVENT_KEYS[sym.subsumedBy] ?? sym.subsumedBy}` : ''})`, cur));
    } else if (SEV_ORDER[sym.severity] > SEV_ORDER[was.severity]) {
      events.push({ severity: sevOf(sym.severity), nodeId: sym.nodeId,
        text: `${sym.kind} escalated ${was.severity} → ${sym.severity}: ${firstSentence(sym.narrative)}` });
      lines.push(symptomLogLine(k, `escalated ${was.severity} → ${sym.severity}`, cur));
    }
  }
  for (const [k, was] of prev) {
    if (next.has(k)) continue;
    if (held.has(k)) { next.set(k, was); continue; }
    const to = handedOver.get(k);
    lines.push(symptomLogLine(k, withdrawn.has(k) ? 'withdrawn unjudged' : to != null ? `handed to ${to}` : 'cleared', was));
    if (withdrawn.has(k)) { events.push({ severity: 'info', nodeId: was.nodeId, text: `${was.kind} withdrawn unjudged — its hold ran out with no verdict` }); continue; }
    if (to != null) { events.push({ severity: 'info', nodeId: was.nodeId, text: `${was.kind} handed to ${to} — the problem did not end` }); continue; }
    events.push({ severity: 'info', nodeId: was.nodeId, text: `${was.kind} cleared` });
  }
  return { next, events, lines };
}

/** The shortest spacing of the carry's prompt saves (v0.79.3). */
export const PROMPT_SAVE_SPACING_MS = 60_000;

/** What a crash restart or a power cut must not lose, as a key (v0.79.3): the
 *  node-downs given (each tick, the raised ones and the start deaths), and the
 *  newest driver restart seen. Every entry given counts (v0.79.5), so a
 *  restored carry's key counts the waiting dwells the shutdown save wrote. */
function promptCarryKey(nodeDown: readonly { nodeId: number; latched: boolean; start: boolean }[], restart: DriverStart | null): string {
  const n = nodeDown.map((d) => `${d.nodeId}${d.latched ? 'r' : ''}${d.start ? 's' : ''}`).sort().join(',');
  return `${n}|${restart ? `${restart.from}-${restart.to}` : ''}`;
}

export function driverHomeGuard(
  driverHomeId: number | null,
  haHomeId: number | null,
  latched: boolean,
): { ok: boolean; newlyMismatched: boolean } {
  if (latched) return { ok: false, newlyMismatched: false };
  if (driverHomeId == null || haHomeId == null) return { ok: true, newlyMismatched: false };
  if (driverHomeId === haHomeId) return { ok: true, newlyMismatched: false };
  return { ok: false, newlyMismatched: true };
}

/**
 * The leading contiguous run of present per-channel values. Background-RSSI
 * channels 0/1 are mandatory and 2/3 optional+trailing (RESEARCH §1.5), so the
 * consumer renders each entry as `ch<index>` — compacting with filter() would
 * misattribute ch1 as ch0 when ch0 is absent. Stopping at the first gap keeps
 * every surviving entry at its true channel index.
 */
export function leadingRun(channels: (number | null)[]): number[] {
  const out: number[] = [];
  for (const c of channels) {
    if (c == null) break;
    out.push(c);
  }
  return out;
}
/** Coerce to a finite integer, defaulting to 0. */
function int(x: unknown): number {
  return typeof x === 'number' && Number.isFinite(x) ? Math.trunc(x) : 0;
}

/**
 * Validate a node-statistics event's cumulative counters. ALL five must be
 * finite numbers or the event is rejected (`null`) — coercing a missing field
 * to 0 re-baselines the evidence deltas at zero, and the next real event's
 * cumulative counter then lands as one giant fabricated "valid" delta (DR).
 * Exported for tests.
 */
/** The freshness signature captured at the previous evidence sample. */
export interface SampleSig {
  seen: number;
  tx: number;
  rx: number;
  to: number;
  dr: number;
  /** When the sample was taken (v0.76.0): the start of the next one's window. */
  t?: number;
}

/** Was the S2 log lane watched, without a break, since before this sample's
 *  window began (v0.76.0)? A window dark for any part of it reads unknown,
 *  never a partial count; a node's first sample has no window start. */
export function s2WindowKnown(watchSince: number | null, prevSampleAt: number | null): boolean {
  return watchSince != null && prevSampleAt != null && watchSince <= prevSampleAt;
}

/** How long after a node's statistics event its sample waits (v0.64.6 review):
 *  past zwave-js's 250 ms statistics throttle, so a trailing route update has
 *  landed. See the SETTLE comment in sampleEvidence. */
const STATS_SETTLE_MS = 300;

/**
 * Is this sample a genuine OBSERVATION? Requires BOTH conjuncts (review):
 *  - the node was HEARD since the previous sample (the arrival stamp advanced;
 *    it moves only on commands TX, RX or dropped-RX — see onNodeStats), AND
 *  - at least one counter moved — a (re)subscribe redelivers the current
 *    snapshot under a fresh lastSeen with unchanged counters; treating that as
 *    an observation is the pseudo-replication leak that collapses MAD to 0.
 *    Since v0.64.6 this conjunct also keeps out an interval whose only movement
 *    was a dropped RX: that advances the stamp, but the signature does not carry
 *    the dropped-RX counter.
 * First-ever sample (no signature) is NOT fresh — there is no baseline to
 * distinguish an observation from a replay.
 */
export function isFreshSample(prev: SampleSig | undefined, stats: NodeStats): boolean {
  if (prev == null) return false;
  const seen = stats.lastSeen ?? 0;
  const seenAdvanced = seen > 0 && seen !== prev.seen;
  const countersMoved =
    stats.commandsTX !== prev.tx || stats.commandsRX !== prev.rx ||
    stats.timeoutResponse !== prev.to || stats.commandsDroppedTX !== prev.dr;
  return seenAdvanced && countersMoved;
}

export function statsCounters(
  e: Record<string, unknown>,
): { tx: number; rx: number; dropTx: number; dropRx: number; timeout: number } | null {
  const tx = num(e.commands_tx);
  const rx = num(e.commands_rx);
  const dropTx = num(e.commands_dropped_tx);
  const dropRx = num(e.commands_dropped_rx);
  const timeout = num(e.timeout_response);
  if (tx == null || rx == null || dropTx == null || dropRx == null || timeout == null) return null;
  return { tx: Math.trunc(tx), rx: Math.trunc(rx), dropTx: Math.trunc(dropTx), dropRx: Math.trunc(dropRx), timeout: Math.trunc(timeout) };
}
/** A non-empty version string (numbers coerced), else null. */
function strOrNull(x: unknown): string | null {
  if (typeof x === 'string') return x.length ? x : null;
  if (typeof x === 'number' && Number.isFinite(x)) return String(x);
  return null;
}

/** strOrNull + sanitizeLabel, for device-reported strings that reach a TUI frame
 *  (firmware versions). Strips control/ESC bytes + folds wide chars; null stays null. */
/**
 * Sanitizing string coercion for driver-sourced scalars (controller
 * `sdk_version` / `firmware_version`). Exported so the test binds to the real
 * function: a v0.24.4 test COMMENT claimed this was covered while the only
 * assertion exercised `sanitizeEventText`, a different function entirely.
 */
/**
 * The controller's driver-sourced version strings, sanitized.
 *
 * Extracted from `buildController` so a test can bind to the CALL SITE. A test
 * that only exercised `sanitizeStrOrNull` left the two call sites free to drop
 * the sanitizer without any test noticing — which the mutation harness proved
 * by surviving exactly that change.
 */
export function controllerVersions(raw: { sdk_version?: unknown; firmware_version?: unknown }): {
  sdkVersion: string | null;
  firmwareVersion: string | null;
} {
  return {
    sdkVersion: sanitizeStrOrNull(raw.sdk_version),
    firmwareVersion: sanitizeStrOrNull(raw.firmware_version),
  };
}

export function sanitizeStrOrNull(x: unknown): string | null {
  const s = strOrNull(x);
  return s == null ? null : sanitizeLabel(s);
}

/** Minimal shape of a get_states entry we read (battery level, firmware update). */
export interface RawEntityState {
  entity_id: string;
  state: string;
  attributes?: Record<string, unknown>;
  last_changed?: string;
}

/** How long a settled action is remembered, to tell a later reply it
 *  overlapped (v0.72.0 review): longer than the longest reply bound. */
const OPS_KEEP_MS = 60 * 60_000;
/** How long after a probe is sent its outcome can be counted (v0.75.3): the
 *  driver's reply timeout (the observed ZW0201 came 1.8 s after the send) plus
 *  the evidence sample that carries it (10 s by default; doubled when the
 *  sample cadence is slower). */
const PROBE_SETTLE_MS = 30_000;

/** An HA `last_changed` as epoch ms, or now when absent or unparseable. */
function stampOf(v: unknown): number {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : Date.now();
}

/**
 * Aggregate firmware update entities → per-node {@link FirmwareInfo}. Pure, so
 * the multi-target logic is unit-testable (a node can expose several `update.*`
 * firmware entities, e.g. `_firmware` + `_firmware_2`):
 *   - `updateAvailable` if ANY target is `on`; `inProgress` if ANY is applying.
 *   - displayed versions come from a target that has an update / is applying,
 *     else the first target (targets carry identical versions when all current).
 * Entities absent from `updateEntityToNode` are ignored.
 */
export function aggregateFirmware(
  states: RawEntityState[],
  updateEntityToNode: Map<string, number>,
): Map<number, FirmwareInfo> {
  const fw = new Map<number, FirmwareInfo>();
  for (const s of states) {
    const nodeId = updateEntityToNode.get(s.entity_id);
    if (nodeId == null) continue;
    const a = s.attributes ?? {};
    const on = s.state === 'on';
    const inProg = a.in_progress === true;
    const pct = typeof a.update_percentage === 'number' ? a.update_percentage : null;
    // installed_version/latest_version are device-reported and reach the Detail
    // IDENTITY frame — sanitize them like every other HA-string display path.
    const cur = sanitizeStrOrNull(a.installed_version);
    const lat = sanitizeStrOrNull(a.latest_version);
    const acc: FirmwareInfo =
      fw.get(nodeId) ?? { current: null, latest: null, updateAvailable: false, inProgress: false, progressPct: null, targets: 0 };
    acc.targets += 1;
    if (on) acc.updateAvailable = true;
    if (inProg) {
      acc.inProgress = true;
      if (pct != null) acc.progressPct = Math.max(acc.progressPct ?? 0, pct);
    }
    if (on || inProg || acc.current == null) {
      acc.current = cur;
      acc.latest = lat;
    }
    fw.set(nodeId, acc);
  }
  return fw;
}
/** Attributes the DETAIL screen may format per-domain (light dimmer level,
 *  climate temps, cover position, sensor unit/class …). Everything else in an
 *  HA state's `attributes` blob (icons, colour arrays, supported_features
 *  bitmasks) is dropped so the live-state cache stays small and predictable. */
const DISPLAY_ATTR_KEYS = [
  'brightness', // light dimmer, 0..255
  'percentage', // fan speed, 0..100
  'color_mode',
  'current_temperature', // climate
  'temperature', // climate setpoint (single)
  'target_temp_high',
  'target_temp_low',
  'hvac_action',
  'current_humidity',
  'fan_mode',
  'preset_mode',
  'current_position', // cover, 0..100
  'is_closed',
  'unit_of_measurement', // sensor
  'device_class', // sensor / binary_sensor / cover semantics
  'friendly_name',
] as const;

/** Keep only the display-relevant attributes from a raw HA `attributes` blob.
 *  Pure + exported so the whitelist is unit-testable. Returns a fresh object
 *  (never aliases the source) with only present keys. */
export function pickDisplayAttrs(attrs: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!attrs) return out;
  for (const k of DISPLAY_ATTR_KEYS) {
    const v = attrs[k];
    if (v === undefined) continue;
    // String attrs (unit, device_class, friendly_name, hvac_action …) are device-
    // controlled and reach a TUI frame — sanitize at this boundary (same rule as
    // every other HA-string path). Numbers/booleans pass through untouched.
    out[k] = typeof v === 'string' ? sanitizeLabel(v) : v;
  }
  return out;
}

/** Raw shape of one entry in a `zwave_js/get_config_parameters` response. */
interface RawConfigParam {
  property?: number;
  property_key?: number | null;
  endpoint?: number;
  value?: unknown;
  metadata?: {
    label?: string;
    type?: string;
    unit?: string | null;
    writeable?: boolean;
    min?: number | null;
    max?: number | null;
    states?: Record<string, string> | null;
  };
}

/** Map a raw `zwave_js/get_config_parameters` object → a sorted, display-ready
 *  {@link ConfigParam}[]. Pure + exported for unit testing. Params are sorted by
 *  the numeric `property` (then key) so the DETAIL list is stable; the current
 *  value's enum label is resolved from `metadata.states` when present. */
export function mapConfigParams(raw: Record<string, RawConfigParam> | null | undefined): ConfigParam[] {
  if (!raw || typeof raw !== 'object') return [];
  const params: ConfigParam[] = [];
  for (const [key, p] of Object.entries(raw)) {
    if (!p || typeof p !== 'object') continue;
    const meta = p.metadata ?? {};
    const value = typeof p.value === 'number' ? p.value : null;
    const states = meta.states && typeof meta.states === 'object' ? meta.states : null;
    const valueLabel = value != null && states ? states[String(value)] ?? null : null;
    // Enum options with sanitized labels (for the v0.23 value picker).
    const statesSan = states
      ? Object.fromEntries(Object.entries(states).map(([k, v]) => [k, sanitizeLabel(String(v))]))
      : null;
    // property + propertyKey address the parameter for set_config_parameter.
    // Prefer the raw fields; else parse BY POSITION from the HA value-id key
    // "<node>-<cc>-<endpoint>-<property>[-<propertyKey>]" — the property is the
    // 4th segment (index 3), NOT the last, which for a partial param is the
    // propertyKey (grabbing .pop() would address the wrong parameter).
    const segs = key.split('-');
    const property =
      typeof p.property === 'number'
        ? p.property
        : segs.length >= 4 && Number.isFinite(Number(segs[3]))
          ? Number(segs[3])
          : Number(segs[segs.length - 1]) || 0;
    const propertyKey =
      typeof p.property_key === 'number'
        ? p.property_key
        : segs.length >= 5 && Number.isFinite(Number(segs[4]))
          ? Number(segs[4])
          : null;
    params.push({
      key,
      label: sanitizeLabel(String(meta.label ?? key)),
      value,
      valueLabel: valueLabel != null ? sanitizeLabel(valueLabel) : null,
      unit: meta.unit ? sanitizeLabel(String(meta.unit)) : null,
      writeable: meta.writeable === true,
      min: typeof meta.min === 'number' ? meta.min : null,
      max: typeof meta.max === 'number' ? meta.max : null,
      property,
      propertyKey,
      endpoint: typeof p.endpoint === 'number' ? p.endpoint : 0,
      states: statesSan,
    });
  }
  params.sort((a, b) => {
    const pa = typeof raw[a.key]?.property === 'number' ? (raw[a.key]!.property as number) : 0;
    const pb = typeof raw[b.key]?.property === 'number' ? (raw[b.key]!.property as number) : 0;
    return pa - pb || a.key.localeCompare(b.key);
  });
  return params;
}

// Route-change detection uses the shared `routeKeyOfLwr` (evidenceStore) — the
// local copy that lived here collapsed "no LWR data" and "direct" to the same
// key, so a blinking `lwr` scored phantom route changes.
/** Human route summary for the log ("direct" or "3→7→…"). */
function fmtRoute(r: RouteStat | null): string {
  if (!r) return 'unknown';
  return r.repeaters.length ? r.repeaters.join('→') : 'direct';
}

/** How often one node's route changes are logged one by one (v0.80.3): a
 *  burst of re-routes writes its first change and then the newest. */
const ROUTE_LOG_SPACING_MS = 10 * 60_000;
const ROUTE_RATE_LABEL: Record<number, string> = { 1: '9.6k', 2: '40k', 3: '100k', 4: 'LR' };

/** A route for the log (v0.80.3): `via 7→13 at 9.6k`, `direct at 100k`. */
function routeWords(r: RouteStat | null): string {
  if (!r) return 'on an unknown route';
  const rate = r.protocolDataRate != null ? ROUTE_RATE_LABEL[r.protocolDataRate] : undefined;
  return (r.repeaters.length ? `via ${r.repeaters.join('→')}` : 'direct') + (rate ? ` at ${rate}` : '');
}

/** HH:MM:SSZ. */
function utcClock(t: number): string {
  return `${new Date(t).toISOString().slice(11, 19)}Z`;
}

/** Construct and start the Z-Wave data layer. The caller owns `stop()`. */
export function createZwaveData(opts: ZwaveDataOptions): ZwaveData {
  const impl = new ZwaveDataImpl(opts);
  impl.start();
  return impl;


}
