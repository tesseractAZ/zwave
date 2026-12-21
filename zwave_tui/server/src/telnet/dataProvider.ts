/**
 * Shared, periodically-refreshed data cache for the Z-Wave TUI.
 *
 * Modelled on ecoflow-panel's `telnet/dataProvider.ts`: it decouples the 1 Hz
 * render tick from the expensive Z-Wave recomputes. The render loop reads only
 * the cheap, last-cached accessors on `DataProvider` — it NEVER recomputes a
 * health score or a noise floor inside `draw()`. This module owns the timers
 * that keep those caches warm:
 *
 *   • a fast `refreshMs` tick that re-snapshots the roster, recomputes the
 *     per-node health scores and the representative noise floor; and
 *   • a slower, self-scheduling `routePollMs` loop that triggers the expensive
 *     route/controller-statistics poll on the underlying data layer (when it
 *     exposes one) and then folds the fresh values into the cache.
 *
 * ONE instance is created in `index.ts` and shared by BOTH transports (telnet
 * TCP + the /console WebSocket). Whoever creates it calls `stop()`; the
 * underlying `zwaveData` layer is stopped separately by its owner.
 */

import type { IdentityChoice, IdentityDecision } from '../zwave/homeTag';
import type {
  ActionKind,
  ConfigParamsResult,
  ControllerSnapshot,
  DataProvider,
  Efficacy,
  EntityLiveState,
  HealthResult,
  InterferenceView,
  LogEvent,
  NodeSnapshot,
  Symptom,
  SymptomKind,
  AutoPingSnapshot,
  OpenEpisodeSummary,
  EngineStatus,
} from '../types';
import type { TrialView } from '../zwave/refreshTrial';
import type { UnshownSymptom } from '../zwave/zwaveData';
import type { CoarseBucket } from '../zwave/evidenceStore';
import type { DriverWsState, S2LaneFault, DriverLogWatch } from '../zwave/driverWsClient';
import type { SleeperWatch } from '../zwave/missedReport';
import type { PauseState } from '../zwave/autonomyPause';
import type { ActorArmView, LiveSpanView } from '../zwave/outcomes';
import { scoreNode, DEFAULT_NOISE_FLOOR, medianNoiseFloor } from '../zwave/health';

/**
 * The subset of the `zwave/zwaveData` layer this provider consumes. The data
 * layer owns the live WS subscriptions + registry joins and exposes these
 * last-cached accessors; we adapt them into the `DataProvider` the screens use.
 */
export interface ZwaveDataSource {
  /** Current node roster (controller = node 1 included). */
  snapshot(): NodeSnapshot[];
  /** Controller / network-level snapshot, or null before the first load. */
  controller(): ControllerSnapshot | null;
  /** Driver-event + operator-command log ring. */
  events(): LogEvent[];
  /**
   * Release an error's RED latch by seq (shared across sessions).
   *
   * REQUIRED, not optional. v0.33 declared this optional here so mocks need not
   * supply it — and the production bridge in index.ts then silently omitted it,
   * so `zwaveData.ackEvent?.(seq) ?? false` resolved to `false` on every real
   * keypress and the shipped `M` key did nothing for two releases. Optionality
   * on the SOURCE (which has exactly one production implementation) buys
   * nothing and costs the compiler's ability to enforce the bridge.
   */
  ackEvent(seq: number): boolean;
  /** Measured route stability from the coarse tier (v0.34). REQUIRED — see ackEvent. */
  routeStability(nodeId: number): { changes: number; hours: number } | null;
  /** Persisted route-failure events: which LINK broke, not just that one did (v0.35). */
  routeFailures(nodeId: number): { t: number; between: [number, number] }[];
  /** What the engine can SEE for a node (v0.35). REQUIRED — see ackEvent. */
  evidenceCoverage(nodeId: number): {
    firstSeenAt: number; samples: number; freshSamples: number;
    statusFeedLive: boolean; statsFeedLive: boolean;
    probesAsked: number; probesAnswered: number; probesSelfProven: number;
    probesEchoOnly: number; probesAttribUnknown: number; probesUnheard: number;
    probesReadAsked?: number; probesReadAnswered?: number; probeReroutes?: number;
  } | null;
  /** Long-horizon buckets for a node (v0.35). REQUIRED — see ackEvent. */
  evidenceCoarse(nodeId: number): CoarseBucket[];
  /** Ledger tally of `refused-misdiagnosis` closes for a kind (v0.35). REQUIRED — see ackEvent. */
  falsePositives(kind: SymptomKind): number;
  /** Episodes of this kind closed `unverifiable` (v0.36). REQUIRED — see ackEvent. */
  unverifiableCount(kind: SymptomKind): number;
  /** Of those, on unprobeable nodes (v0.38). REQUIRED — see ackEvent. */
  unverifiableUnprobeableCount(kind: SymptomKind): number;
  /** REQUIRED — see ackEvent. Optionality here is what let a wired feature ship
   *  dead in v0.33; required-ness is the only thing that makes the compiler
   *  check that `buildZwaveDataSource` actually forwards these. */
  probeable(nodeId: number): boolean;
  verifyOwedFor(nodeId: number): number;
  verifyHeld(nodeId: number): boolean;
  verifyOwedCount(): number;
  driverLinkFault(): string | null;
  /** Of those, transient blinks — over before the floor filled (v0.39). REQUIRED — see ackEvent. */
  unverifiableTransientCount(kind: SymptomKind): number;
  /** Of those, undersampled by the node's own cadence (v0.41.2). REQUIRED — see ackEvent. */
  unverifiableUndersampledCount(kind: SymptomKind): number;
  /** No-action closures confounded by a mid-episode death/remediation (v0.40). REQUIRED — see ackEvent. */
  confoundedCount(kind: SymptomKind): number;
  /** The ledger's live workload (v0.41). REQUIRED — see ackEvent. */
  openEpisodes(): OpenEpisodeSummary[] | null;
  /** Control arm with provenance (v0.41). REQUIRED — see ackEvent. */
  controlArm(kind: SymptomKind): { n: number; ok: number; bad: number; nodes: number; minN: number } | null;
  /** Auto-ping runtime state (v0.41), null when off. REQUIRED — see ackEvent. */
  autoPingState(): AutoPingSnapshot | null;
  /** The refresh trial's state (v0.75.0). REQUIRED, like autoPingState. */
  refreshTrial(now?: number): TrialView | null;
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
  /** Driver-WS lifecycle line (v0.43.0). REQUIRED — see ackEvent. */
  driverWsStatus(): string;
  /** Structured link state (v0.43.0). REQUIRED — see ackEvent. */
  driverWsState(): DriverWsState;
  /** WHY the S2 lane is dark (v0.62.0). REQUIRED — see ackEvent. */
  s2LaneFault(): S2LaneFault | null;
  /** When the S2 lane's storm pause ends (v0.76.0). REQUIRED — see ackEvent. */
  s2LaneResumeAt(): number | null;
  /** The driver log lane at a glance (v0.76.1). REQUIRED — see ackEvent. */
  driverLogWatch(): DriverLogWatch | null;
  /** Learned RSSI normal for a node (v0.35). REQUIRED — see ackEvent. */
  rssiNormal(nodeId: number): { median: number; scale: number; ready: boolean; days: number } | null;
  /** REQUIRED — see ackEvent. Two of the three learned yardsticks had no bridge
   *  at all, so the verdicts measured against them were unfalsifiable on screen:
   *  the accusation was visible and the baseline behind it was not. */
  rttNormal(nodeId: number): { median: number; scale: number; ready: boolean; days: number } | null;
  /** REQUIRED (v0.79.0) — the line the RTT verdict is measured against, which
   *  is not always the learned one. */
  rttYardstick(nodeId: number): { line: number; basis: 'learned' | 'capped' | 'ceiling' } | null;
  timeoutNormal(nodeId: number): { rate: number; trials: number; ready: boolean; days: number } | null;
  /** REQUIRED — see ackEvent. Whether learning is PAUSED for this node. */
  baselineHold(nodeId: number): 'symptomatic' | 'held' | 'arming' | 'rtt-over-line' | null;
  /** REQUIRED — see ackEvent. RTT learning paused by a recent driver restart (v0.77.1). */
  rttSeedHold(nodeId: number): number | null;
  /** REQUIRED — see ackEvent. Epoch ms of the last STATISTICS event. A green
   *  feed badge proves a subscription exists, not that data is arriving. */
  lastStatsUpdated(): number | null;
  /** Has the first roster load completed? Falls back to "roster non-empty". */
  ready?(): boolean;
  /** Last fatal error string, if any. */
  lastError?(): string | null;
  /** Epoch ms of the last SUCCESSFUL roster refresh (null before the first). */
  lastUpdated?(): number | null;
  /** Rolling RSSI/RTT history for a node (for sparklines). */
  history?(nodeId: number): { rssi: readonly number[]; rtt: readonly number[] };
  /** Coarse long-horizon RSSI/RTT trend for a node (~2h). */
  historyLong?(nodeId: number): { rssi: readonly number[]; rtt: readonly number[] };
  /**
   * Optional: trigger an expensive route/controller-statistics refresh. When
   * present it is driven on the `routePollMs` cadence; when absent the data
   * layer is assumed to own its own polling.
   */
  pollRoutes?(): void | Promise<void>;
  /** Engine-detected symptoms (M3), ranked. REQUIRED so a source adapter can't
   *  silently omit it (v0.14: it did, and the whole Remedy screen read "engine
   *  disabled" even though the engine was running). */
  symptoms(): Symptom[];
  /** The node ids whose node-down the degraded alarm holds, judged on the
   *  engine tick that produced symptoms() (v0.80.1). REQUIRED, for the same
   *  reason: omitted, the alarm would hold nothing. */
  nodeDownHeld(): number[];
  /** When a node's raised node-down's problem began, off the roster too
   *  (v0.82.0 review). REQUIRED, for the same reason: omitted, Home
   *  Assistant's recommendation would move `since` for a roster blink. */
  nodeDownSince(nodeId: number): number | null;
  /** The symptoms the Log holds open that the last engine tick did not show
   *  (v0.82.0 review). REQUIRED: omitted, REMEDY would draw an
   *  all-clear over a problem that has not ended. */
  unshownSymptoms(): UnshownSymptom[];
  /** A node's name, off the roster too while the data layer holds it (v0.82.0
   *  review). REQUIRED, as nodeDownSince. */
  nodeName(nodeId: number): string | null;
  /** Engine enabled + baseline-readiness (for the Remedy empty state). REQUIRED. */
  engineStatus(): EngineStatus;
  /** M5 learned action efficacy (null when the ledger is off / no estimate). REQUIRED. */
  efficacyFor(kind: SymptomKind, action: ActionKind): Efficacy | null;
  /** M6 interference view (noise floor + serial health + diurnal heatmap). REQUIRED. */
  interference(): InterferenceView;
  /** v0.22: a node's entities joined with current live state (DETAIL). REQUIRED. */
  entityStates(nodeId: number): EntityLiveState[];
  /** v0.22: cached config-parameter result for a node (DETAIL). REQUIRED. */
  configParams(nodeId: number): ConfigParamsResult;
  /** v0.22: idempotently trigger a node's async config-param fetch. REQUIRED. */
  requestConfigParams(nodeId: number): void;
}

export interface CreateTuiDataProviderOptions {
  zwaveData: ZwaveDataSource;
  /** Fast render-cache refresh cadence (ms). */
  refreshMs?: number;
  /** Slow route/controller-statistics poll cadence (ms). */
  routePollMs?: number;
  log: (msg: string) => void;
}


/** A neutral score returned for a node we have not scored yet. */
const UNKNOWN_SCORE: HealthResult = {
  score: 0,
  grade: 'F',
  state: 'unknown',
  flags: [],
};

/** Median of the controller's per-channel background RSSI, sentinel-filtered. */
function computeNoiseFloor(controller: ControllerSnapshot | null): number {
  // The one rule (health.ts noiseReading, v0.75.2): the detectors and the
  // health score use the same floor this screen shows.
  return medianNoiseFloor(controller?.backgroundRSSI ?? []) ?? DEFAULT_NOISE_FLOOR;
}

/**
 * Start the shared refresh timers and return a `{ provider, stop }` pair. The
 * provider's accessors return the latest cached values; `stop()` clears the
 * timers this module owns (not the underlying data layer).
 */
/**
 * Build the ZwaveDataSource bridge the add-on runs on.
 *
 * EXTRACTED SO IT CAN BE TESTED (v0.34). It used to be an object literal inside
 * index.ts's `main()`, which is unreachable from a test because importing
 * index.ts starts the server. That made the one bridge production actually uses
 * the only un-covered link in the chain — and it is exactly where v0.33's ack
 * key and v0.34's route stability were dropped: wired everywhere else, omitted
 * here, silently returning false/null on every real keypress.
 *
 * Every member forwards straight through; the value of this function is that a
 * test can now assert that it does.
 */
export function buildZwaveDataSource(zd: ZwaveDataSource): ZwaveDataSource {
  return {
    snapshot: () => zd.snapshot(),
    controller: () => zd.controller(),
    events: () => zd.events(),
    ready: () => zd.ready?.() ?? true,
    lastError: () => zd.lastError?.() ?? null,
    lastUpdated: () => zd.lastUpdated?.() ?? Date.now(),
    history: (n) => zd.history?.(n) ?? { rssi: [], rtt: [] },
    historyLong: (n) => zd.historyLong?.(n) ?? { rssi: [], rtt: [] },
    symptoms: () => zd.symptoms?.() ?? [],
    nodeDownHeld: () => zd.nodeDownHeld?.() ?? [],
    nodeDownSince: (n) => zd.nodeDownSince?.(n) ?? null,
    unshownSymptoms: () => zd.unshownSymptoms?.() ?? [],
    nodeName: (n) => zd.nodeName?.(n) ?? null,
    engineStatus: () => zd.engineStatus?.() ?? { enabled: false, ready: 0, total: 0, timeoutReady: 0, rttReady: 0, rttCeiling: 0, rssiReady: 0, band: 0, bands: 0 },
    efficacyFor: (k, a) => zd.efficacyFor?.(k, a) ?? null,
    interference: () => zd.interference?.() ?? null,
    entityStates: (n) => zd.entityStates?.(n) ?? [],
    configParams: (n) => zd.configParams?.(n) ?? [],
    requestConfigParams: (n) => zd.requestConfigParams?.(n),
    ackEvent: (seq) => zd.ackEvent(seq),
    routeStability: (n) => zd.routeStability(n),
    routeFailures: (n) => zd.routeFailures(n),
    evidenceCoverage: (n) => zd.evidenceCoverage(n),
    evidenceCoarse: (n) => zd.evidenceCoarse(n),
    falsePositives: (k) => zd.falsePositives(k),
    unverifiableCount: (k) => zd.unverifiableCount(k),
    unverifiableUnprobeableCount: (k) => zd.unverifiableUnprobeableCount(k),
    probeable: (n) => zd.probeable(n),
    verifyOwedFor: (n) => zd.verifyOwedFor(n),
    verifyHeld: (n) => zd.verifyHeld(n),
    verifyOwedCount: () => zd.verifyOwedCount(),
    driverLinkFault: () => zd.driverLinkFault(),
    unverifiableTransientCount: (k) => zd.unverifiableTransientCount(k),
    unverifiableUndersampledCount: (k) => zd.unverifiableUndersampledCount(k),
    confoundedCount: (k) => zd.confoundedCount(k),
    openEpisodes: () => zd.openEpisodes(),
    controlArm: (k) => zd.controlArm(k),
    autoPingState: () => zd.autoPingState(),
    refreshTrial: (now) => zd.refreshTrial(now),
    pendingIdentity: () => zd.pendingIdentity(),
    actorArms: (k) => zd.actorArms(k),
    pooledArm: (k, a) => zd.pooledArm(k, a),
    liveSpan: (k) => zd.liveSpan(k),
    routeSymptomsAfter: (a, o) => zd.routeSymptomsAfter(a, o),
    autonomyPause: () => zd.autonomyPause(),
    sleeperWatches: () => zd.sleeperWatches(),
    pauseAutonomy: (by: 'tui') => zd.pauseAutonomy(by),
    resumeAutonomy: () => zd.resumeAutonomy(),
    autonomyPauseOverdue: (t: number) => zd.autonomyPauseOverdue(t),
    resolveIdentityDecision: (c: 'fresh' | 'keep') => zd.resolveIdentityDecision(c),
    driverWsStatus: () => zd.driverWsStatus(),
    driverWsState: () => zd.driverWsState(),
    s2LaneFault: () => zd.s2LaneFault(),
    s2LaneResumeAt: () => zd.s2LaneResumeAt(),
    driverLogWatch: () => zd.driverLogWatch(),
    rssiNormal: (n) => zd.rssiNormal(n),
    rttNormal: (n) => zd.rttNormal(n),
    rttYardstick: (n) => zd.rttYardstick(n),
    timeoutNormal: (n) => zd.timeoutNormal(n),
    baselineHold: (n) => zd.baselineHold(n),
    rttSeedHold: (n) => zd.rttSeedHold(n),
    // Read LIVE, never through the refresh cache: a cached value measures the
    // poller, not the feed, which is the very confusion this exists to end.
    lastStatsUpdated: () => zd.lastStatsUpdated(),
  };
}

export function createTuiDataProvider(opts: CreateTuiDataProviderOptions): {
  provider: DataProvider;
  stop: () => void;
} {
  const { zwaveData, log } = opts;
  const refreshMs = opts.refreshMs ?? 2000;
  const routePollMs = opts.routePollMs ?? 10_000;

  let cachedNodes: NodeSnapshot[] = [];
  let cachedById = new Map<number, NodeSnapshot>();
  let cachedController: ControllerSnapshot | null = null;
  let cachedEvents: LogEvent[] = [];
  let cachedScores = new Map<number, HealthResult>();
  let cachedNoiseFloor = DEFAULT_NOISE_FLOOR;
  let cachedHasNoise = false;
  let cachedLastUpdated: number | null = null;
  let cachedReady = false;
  let cachedError: string | null = null;

  let stopped = false;
  let routeTimer: NodeJS.Timeout | null = null;

  /** Re-snapshot the roster and recompute the derived caches. Cheap + sync. */
  const recompute = (): void => {
    let nodes: NodeSnapshot[];
    let controller: ControllerSnapshot | null;
    try {
      nodes = zwaveData.snapshot();
      controller = zwaveData.controller();
      cachedEvents = zwaveData.events();
    } catch (e: any) {
      log(`dataProvider: snapshot read failed: ${e?.message ?? e}`);
      return; // keep the last good caches rather than clobbering with garbage
    }

    const noise = computeNoiseFloor(controller);
    const scores = new Map<number, HealthResult>();
    const byId = new Map<number, NodeSnapshot>();
    for (const n of nodes) {
      byId.set(n.nodeId, n);
      try {
        scores.set(n.nodeId, scoreNode(n, noise));
      } catch (e: any) {
        log(`dataProvider: scoreNode(${n.nodeId}) failed: ${e?.message ?? e}`);
        scores.set(n.nodeId, UNKNOWN_SCORE);
      }
    }

    cachedNodes = nodes;
    cachedById = byId;
    cachedController = controller;
    cachedScores = scores;
    cachedNoiseFloor = noise;
    // "measured" means the floor above came from a reading — not merely that
    // a channel carried some number (v0.75.2: -128 is "no signal detected").
    cachedHasNoise = medianNoiseFloor(controller?.backgroundRSSI ?? []) != null;
    cachedLastUpdated = zwaveData.lastUpdated?.() ?? cachedLastUpdated;
    cachedReady = zwaveData.ready?.() ?? nodes.length > 0;
    cachedError = zwaveData.lastError?.() ?? null;
  };

  // Prime the caches immediately so the very first frame has data (or an empty
  // roster) instead of nulls, then keep them warm on the fast tick.
  recompute();
  const refreshTimer = setInterval(recompute, refreshMs);

  // Self-scheduling slow poll: fast-retry until the first good poll lands, then
  // relax to the configured cadence. Only runs when the data layer exposes a
  // route poll — otherwise the layer owns its own polling and we just refresh.
  const scheduleRoutePoll = (delayMs: number): void => {
    routeTimer = setTimeout(async () => {
      if (stopped) return;
      let ok = true;
      try {
        await zwaveData.pollRoutes?.();
      } catch (e: any) {
        ok = false;
        log(`dataProvider: route poll failed: ${e?.message ?? e}`);
      }
      recompute();
      if (!stopped) scheduleRoutePoll(ok ? routePollMs : Math.min(routePollMs, 2000));
    }, delayMs);
  };
  if (typeof zwaveData.pollRoutes === 'function') scheduleRoutePoll(500);

  const provider: DataProvider = {
    nodes: () => cachedNodes,
    nodeById: (nodeId) => cachedById.get(nodeId),
    controller: () => cachedController,
    events: () => cachedEvents,
    ackEvent: (seq) => zwaveData.ackEvent(seq),
    routeStability: (nodeId) => zwaveData.routeStability(nodeId),
    routeFailures: (nodeId) => zwaveData.routeFailures(nodeId),
    evidenceCoverage: (nodeId) => zwaveData.evidenceCoverage(nodeId),
    evidenceCoarse: (nodeId) => zwaveData.evidenceCoarse(nodeId),
    falsePositives: (kind) => zwaveData.falsePositives(kind),
    unverifiableCount: (kind) => zwaveData.unverifiableCount(kind),
    unverifiableUnprobeableCount: (kind) => zwaveData.unverifiableUnprobeableCount(kind),
    probeable: (nodeId) => zwaveData.probeable(nodeId),
    verifyOwedFor: (nodeId) => zwaveData.verifyOwedFor(nodeId),
    verifyHeld: (nodeId) => zwaveData.verifyHeld(nodeId),
    verifyOwedCount: () => zwaveData.verifyOwedCount(),
    driverLinkFault: () => zwaveData.driverLinkFault(),
    unverifiableTransientCount: (kind) => zwaveData.unverifiableTransientCount(kind),
    unverifiableUndersampledCount: (kind) => zwaveData.unverifiableUndersampledCount(kind),
    confoundedCount: (kind) => zwaveData.confoundedCount(kind),
    openEpisodes: () => zwaveData.openEpisodes(),
    controlArm: (kind) => zwaveData.controlArm(kind),
    autoPingState: () => zwaveData.autoPingState(),
    refreshTrial: (now) => zwaveData.refreshTrial(now),
    pendingIdentity: () => zwaveData.pendingIdentity(),
    actorArms: (kind) => zwaveData.actorArms(kind),
    pooledArm: (kind, a) => zwaveData.pooledArm(kind, a),
    liveSpan: (kind) => zwaveData.liveSpan(kind),
    routeSymptomsAfter: (a, o) => zwaveData.routeSymptomsAfter(a, o),
    autonomyPause: () => zwaveData.autonomyPause(),
    sleeperWatches: () => zwaveData.sleeperWatches(),
    pauseAutonomy: (by: 'tui') => zwaveData.pauseAutonomy(by),
    resumeAutonomy: () => zwaveData.resumeAutonomy(),
    autonomyPauseOverdue: (t: number) => zwaveData.autonomyPauseOverdue(t),
    resolveIdentityDecision: (c: 'fresh' | 'keep') => zwaveData.resolveIdentityDecision(c),
    driverWsStatus: () => zwaveData.driverWsStatus(),
    driverWsState: () => zwaveData.driverWsState(),
    s2LaneFault: () => zwaveData.s2LaneFault(),
    s2LaneResumeAt: () => zwaveData.s2LaneResumeAt(),
    driverLogWatch: () => zwaveData.driverLogWatch(),
    rssiNormal: (nodeId) => zwaveData.rssiNormal(nodeId),
    rttNormal: (nodeId) => zwaveData.rttNormal(nodeId),
    rttYardstick: (nodeId) => zwaveData.rttYardstick(nodeId),
    timeoutNormal: (nodeId) => zwaveData.timeoutNormal(nodeId),
    baselineHold: (nodeId) => zwaveData.baselineHold(nodeId),
    rttSeedHold: (nodeId) => zwaveData.rttSeedHold(nodeId),
    lastStatsUpdated: () => zwaveData.lastStatsUpdated(),
    scoreFor: (nodeId) => cachedScores.get(nodeId) ?? UNKNOWN_SCORE,
    noiseFloor: () => cachedNoiseFloor,
    hasRealNoise: () => cachedHasNoise,
    history: (n) => zwaveData.history?.(n) ?? { rssi: [], rtt: [] },
    historyLong: (n) => zwaveData.historyLong?.(n) ?? { rssi: [], rtt: [] },
    lastUpdated: () => cachedLastUpdated,
    ready: () => cachedReady,
    lastError: () => cachedError,
    symptoms: () => zwaveData.symptoms?.() ?? [],
    nodeDownHeld: () => zwaveData.nodeDownHeld?.() ?? [],
    // Read LIVE (v0.82.0 review): what the engine and the registry hold now.
    nodeDownSince: (nodeId) => zwaveData.nodeDownSince?.(nodeId) ?? null,
    unshownSymptoms: () => zwaveData.unshownSymptoms?.() ?? [],
    nodeName: (nodeId) => zwaveData.nodeName?.(nodeId) ?? null,
    engineStatus: () => zwaveData.engineStatus?.() ?? { enabled: false, ready: 0, total: 0, timeoutReady: 0, rttReady: 0, rttCeiling: 0, rssiReady: 0, band: 0, bands: 0 },
    efficacyFor: (kind, action) => zwaveData.efficacyFor?.(kind, action) ?? null,
    interference: () => zwaveData.interference(),
    entityStates: (n) => zwaveData.entityStates(n),
    configParams: (n) => zwaveData.configParams(n),
    requestConfigParams: (n) => zwaveData.requestConfigParams(n),
  };

  return {
    provider,
    stop: () => {
      stopped = true;
      clearInterval(refreshTimer);
      if (routeTimer) clearTimeout(routeTimer);
    },
  };
}
