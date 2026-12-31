import { sleeperWatch, latchWatch, type Declared, type SleeperWatch, type WatchLatch } from '../src/zwave/missedReport';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectSymptoms, heldSymptoms, windowTimeoutRate, rttRestartResidue, rttFoldResidue, rttYardstick, unmeasuredProbeAnswer, RTT_SEED_MAX_MS, RTT_CEILING_MS, RTT_HOLD_MARGIN_MS, PROBE_ANSWER_SPAN_MS, WINDOW_MS, DWELL_MS, NODE_DOWN_START_DWELL_MS, NODE_DOWN_START_WINDOW_MS, SHARED_FAULT_MS, forgetNode, sharedFaultCarry, seedSharedFaults, type DetectInput, type Symptom, type SymptomState } from '../src/zwave/symptoms';
import { planEpisodeLifecycle } from '../src/zwave/outcomes';
import { diffSymptomLog } from '../src/zwave/zwaveData';
import { wrapWords } from '../src/telnet/chrome';
import type { RateNormal, ContNormal, BaselineStore } from '../src/zwave/baselines';
import { NodeStatus, type NodeSnapshot, type ControllerSnapshot } from '../src/types';
import type { EvidenceSample, ControllerSample, NodeCoverage, CoarseBucket } from '../src/zwave/evidenceStore';
import { foldRateRun, type RateRun, type RttSeed } from '../src/zwave/evidenceStore';

const T = 1_000_000_000_000;
const MIN = 60_000;

function node(id: number, over: Partial<NodeSnapshot> = {}): NodeSnapshot {
  return {
    nodeId: id, deviceId: 'd' + id, name: `Node ${id}`, area: null, status: NodeStatus.Alive,
    statusLabel: 'alive', ready: true, isRouting: true, isListening: true, isLongRange: false,
    isController: id === 1, isSecure: true, securityClass: 'S2', manufacturer: null, model: null,
    battery: null, firmware: null, stats: {} as never, entities: [], ...over,
  };
}

function ev(over: Partial<EvidenceSample> = {}): EvidenceSample {
  return {
    t: T, dTx: 100, dTimeout: 0, dDropTx: 0, dRx: 5, dFlaps: 0, dRouteChanges: 0, dS2Resync: 0, fresh: true,
    rtt: 30, rssi: -60, rateKbps: 100, routeKey: 'direct', status: NodeStatus.Alive,
    lastSeen: null, isListening: null, isFrequentListening: null, ...over,
  };
}

/** A window of samples spanning the last `spanMin` minutes (so windowed rates
 *  see traffic ≥ MIN_WINDOW_TX). */
function window(now: number, spanMin: number, per: Partial<EvidenceSample>): EvidenceSample[] {
  const out: EvidenceSample[] = [];
  for (let m = spanMin; m >= 0; m--) out.push(ev({ ...per, t: now - m * MIN }));
  return out;
}

/** A window whose RTT average MOVES on every sample (v0.78.0), ending at `rtt`
 *  0.1 ms a minute: every sample is a raw reading of about its average, which a
 *  held value never is (evidenceStore.rawRttFrames). */
function risingRtt(now: number, spanMin: number, rtt: number): EvidenceSample[] {
  return window(now, spanMin, { fresh: true }).map((s, i, a) => ({ ...s, rtt: Math.round((rtt - 0.1 * (a.length - 1 - i)) * 10) / 10 }));
}

/** A baseline stub whose normals are fully controllable per test. */
function baselineStub(over: Partial<Record<string, unknown>> = {}): BaselineStore {
  const timeout: RateNormal = { rate: 0.02, trials: 500, ready: true, days: 5 };
  const cont: ContNormal = { median: 30, scale: 8, ready: true, days: 5 };
  return {
    path: '/x', observe() {}, resetNode() {}, reset() {}, load() {}, save() {},
    timeoutNormal: () => (over.timeout as RateNormal) ?? timeout,
    rssiNormal: () => (over.rssi as ContNormal) ?? cont,
    rttNormal: () => (over.rtt as ContNormal) ?? cont,
    ...(over.store as object),
  } as unknown as BaselineStore;
}

interface Fixture {
  nodes: NodeSnapshot[];
  recent: Map<number, EvidenceSample[]>;
  ctrl?: ControllerSample[];
  cov?: Map<number, NodeCoverage>;
  baselines?: BaselineStore;
  controller?: ControllerSnapshot | null;
  now?: number;
  sleeperWatch?: (n: NodeSnapshot) => SleeperWatch | null;
  duplicateBursts?: (id: number) => { at: number; n: number }[];
  rttSeed?: Map<number, RttSeed>;
  /** Whether a confirmation probe can reach the node (v0.78.0); absent = no. */
  confirmable?: boolean;
  /** Collects what the detector asks a confirmation for (v0.78.0). */
  suspects?: { id: number; raw: number | null }[];
  /** Collects the nodes whose RTT average is over the line (v0.78.0). */
  overLine?: number[];
  /** The configured sweep cadence (v0.63.0); absent = the sweep is off. */
  sweepMs?: number;
  /** v0.79.2: our own routed read's failover times, and the driver's start. */
  ownRerouteAt?: Map<number, number>;
  driverStarts?: { from: number; to: number }[];
  /** v0.80.3: when our last sweep or verification probe left for each node. */
  probeAt?: Map<number, number>;
  /** v0.82.0: each node's coarse tier, sorted ascending by t0. */
  coarse?: Record<number, CoarseBucket[]>;
  /** v0.82.0 review: collects the keys the detector hands to another kind. */
  handed?: [string, string][];
}
function input(f: Fixture): DetectInput {
  return {
    now: f.now ?? T,
    nodes: f.nodes,
    controller: f.controller ?? ({ backgroundRSSI: [] } as unknown as ControllerSnapshot),
    baselines: f.baselines ?? baselineStub(),
    latest: (id) => { const r = f.recent.get(id); return r ? r[r.length - 1] : undefined; },
    recent: (id) => f.recent.get(id) ?? [],
    controllerSamples: () => f.ctrl ?? [],
    coverage: (id) => f.cov?.get(id) ?? null,
    rateRun: (id) => (f.recent.get(id) ?? []).reduce<RateRun | null>(foldRateRun, null),
    rttSeed: (id) => f.rttSeed?.get(id) ?? null,
    ...(f.confirmable != null ? { rttConfirmable: () => f.confirmable === true } : {}),
    ...(f.suspects ? { rttSuspect: (id: number, fr: { raw: number | null }) => { f.suspects!.push({ id, raw: fr.raw }); } } : {}),
    ...(f.overLine ? { rttOverLine: (id: number) => { f.overLine!.push(id); } } : {}),
    ...(f.sweepMs != null ? { sweepMs: f.sweepMs } : {}),
    ...(f.ownRerouteAt ? { ownRerouteAt: (id: number) => f.ownRerouteAt!.get(id) ?? null } : {}),
    ...(f.probeAt ? { measuredProbeAt: (id: number) => f.probeAt!.get(id) ?? null } : {}),
    ...(f.driverStarts !== undefined ? { driverStarts: f.driverStarts } : {}),
    ...(f.handed ? { handedOver: (k: string, to: string) => { f.handed!.push([k, to]); } } : {}),
    recordingSince: () => T - 30 * 86_400_000,
    sleeperWatch: (n) => f.sleeperWatch?.(n) ?? null,
    duplicateBursts: (id) => f.duplicateBursts?.(id) ?? [],
    coarse: (id) => f.coarse?.[id] ?? [],
  };
}

/** Run detect enough times for dwell (>5min) to elapse — the caller advances
 *  `now` so a persistent breach graduates from arming to firing. */
function settle(inp: (now: number) => DetectInput, state: SymptomState, now0: number, minutes: number) {
  let last = detectSymptoms(inp(now0), state);
  for (let m = 1; m <= minutes; m++) last = detectSymptoms(inp(now0 + m * MIN), state);
  return last;
}

test('windowTimeoutRate: Σtimeout/Σtx over valid windows, null below the traffic floor', () => {
  assert.equal(windowTimeoutRate([ev({ dTx: 5, dTimeout: 1 })], T), null); // 5 tx < floor
  const r = windowTimeoutRate(window(T, 10, { dTx: 100, dTimeout: 10 }), T);
  assert.ok(r && Math.abs(r.rate - 0.1) < 0.001);
});

test('return-path-degraded fires only after dwell, when the window rate ≫ baseline', () => {
  const nodes = [node(1), node(6)];
  const recent = new Map([[6, window(T + 6 * MIN, 12, { dTx: 100, dTimeout: 30 })]]); // 30% ≫ 2% base
  const inp = (now: number) => input({ nodes, recent: new Map([[6, window(now, 12, { dTx: 100, dTimeout: 30 })]]), now });
  const state: SymptomState = new Map();
  // First tick: arming, not yet fired.
  assert.equal(detectSymptoms(inp(T), state).filter((s) => s.kind === 'return-path-degraded').length, 0);
  const fired = settle(inp, state, T, 6);
  const rp = fired.find((s) => s.kind === 'return-path-degraded');
  assert.ok(rp, 'fired after >5min dwell');
  assert.equal(rp!.nodeId, 6);
  assert.equal(rp!.basis, 'measured');
  void recent;
});

test('return-path-degraded does NOT fire when the baseline is not yet ready (learning)', () => {
  const nodes = [node(1), node(6)];
  const bl = baselineStub({ timeout: { rate: 0, trials: 0, ready: false, days: 1 } });
  const inp = (now: number) => input({ nodes, recent: new Map([[6, window(now, 12, { dTx: 100, dTimeout: 40 })]]), baselines: bl, now });
  const fired = settle(inp, new Map(), T, 8);
  assert.equal(fired.filter((s) => s.kind === 'return-path-degraded').length, 0, 'no relative anomaly without a learned normal');
});

test('dead-flap fires on ≥3 Alive↔Dead transitions in the window', () => {
  const nodes = [node(1), node(6)];
  const inp = (now: number) => input({ nodes, recent: new Map([[6, window(now, 8, { dFlaps: 1 })]]), now }); // 1 flap/min ⇒ ≫3 in 10m
  const fired = settle(inp, new Map(), T, 6);
  const df = fired.find((s) => s.kind === 'dead-flap');
  assert.ok(df && df.severity === 'crit');
});

test('rate-fallback fires on a same-route REGRESSION (100k→9.6k), not on a capability cap', () => {
  const classic = [node(1), node(6), node(7)];
  const lr = [node(1), node(300, { isLongRange: true, nodeId: 300 })];
  // Node 6: the SAME route 'r7' was seen at 100k earlier in the window, now 9.6k → regression.
  const regressed = (now: number) => {
    const early = window(now, 10, { rateKbps: 100, routeKey: 'r7' }).slice(0, 4);
    const late = window(now, 5, { rateKbps: 9.6, routeKey: 'r7' });
    return [...early, ...late];
  };
  const inpReg = (now: number) => input({ nodes: classic, recent: new Map([[6, regressed(now)]]), now });
  // Node 7: ALWAYS 40k on its route (a 40k-capable device) → capability, NOT a regression.
  const inpCap = (now: number) => input({ nodes: classic, recent: new Map([[7, window(now, 10, { rateKbps: 40, routeKey: 'r9' })]]), now });
  const inpL = (now: number) => input({ nodes: lr, recent: new Map([[300, window(now, 8, { rateKbps: 100, routeKey: 'direct' })]]), now });
  assert.ok(settle(inpReg, new Map(), T, 6).some((s) => s.kind === 'rate-fallback' && s.nodeId === 6), 'regression fires');
  assert.equal(settle(inpCap, new Map(), T, 6).filter((s) => s.kind === 'rate-fallback').length, 0, 'capability cap does NOT fire');
  assert.equal(settle(inpL, new Map(), T, 6).filter((s) => s.kind === 'rate-fallback').length, 0, 'LR never fires');
});

test('weak-signal fires for a DIRECT node with thin margin, NOT for a routed one', () => {
  const nodes = [node(1), node(6), node(7)];
  const inp = (now: number) => input({
    nodes,
    recent: new Map([
      [6, window(now, 8, { rssi: -92, routeKey: 'direct', dTx: 100, dTimeout: 10 })], // thin margin + timeouts → weak
      [7, window(now, 8, { rssi: -92, routeKey: 'r9', dTx: 100, dTimeout: 10 })], // routed: rssi = last hop, must NOT flag
    ]),
    now,
  });
  const fired = settle(inp, new Map(), T, 6);
  assert.ok(fired.some((s) => s.kind === 'weak-signal' && s.nodeId === 6));
  assert.equal(fired.filter((s) => s.kind === 'weak-signal' && s.nodeId === 7).length, 0);
});

test('ghost-suspect requires PROVEN coverage (dead + zero comms + ≥3 days observed)', () => {
  const nodes = [node(1), node(6, { status: NodeStatus.Dead })];
  const young = new Map([[6, { firstSeenAt: T - 60_000, samples: 5, freshSamples: 0, probesAsked: 0, probesAnswered: 0, probesSelfProven: 0, probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0, probesReadAsked: 0, probesReadAnswered: 0, probeReroutes: 0 }]]);
  const proven = new Map([[6, { firstSeenAt: T - 5 * 86_400_000, samples: 900, freshSamples: 0, probesAsked: 0, probesAnswered: 0, probesSelfProven: 0, probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0, probesReadAsked: 0, probesReadAnswered: 0, probeReroutes: 0 }]]);
  const inpYoung = (now: number) => input({ nodes, recent: new Map([[6, []]]), cov: young, now });
  const inpProven = (now: number) => input({ nodes, recent: new Map([[6, []]]), cov: proven, now });
  assert.equal(settle(inpYoung, new Map(), T, 8).filter((s) => s.kind === 'ghost-suspect').length, 0, 'young store ⇒ no ghost verdict');
  assert.ok(settle(inpProven, new Map(), T, 8).some((s) => s.kind === 'ghost-suspect'), 'proven coverage ⇒ ghost-suspect');
});

test('controller-degraded fires on rising serial NAK/CAN/timeoutACK', () => {
  const nodes = [node(1)];
  const cs = (now: number): ControllerSample[] => [
    { t: now - 2 * MIN, dMsgTx: 100, dMsgDroppedTx: 0, dNak: 4, dCan: 3, dTimeoutAck: 1, dTimeoutResponse: 0, fresh: true, bg0: null, bg1: null, bg2: null, bg3: null },
  ];
  const inp = (now: number) => input({ nodes, recent: new Map(), ctrl: cs(now), now });
  const fired = settle(inp, new Map(), T, 6);
  assert.ok(fired.some((s) => s.kind === 'controller-degraded' && s.nodeId === null));
});

test('CORRELATION GATE: many active nodes degrading together ⇒ mesh event that SUBSUMES per-node symptoms', () => {
  // 6 active nodes, all with high timeout rates ≫ baseline → each breaches;
  // ≥35% (here 100%) ⇒ mesh-interference, and per-node rows get subsumedBy.
  const ids = [6, 7, 8, 9, 10, 11, 12, 13, 14]; // ≥ MESH_MIN_ACTIVE (8) active nodes
  const nodes = [node(1), ...ids.map((i) => node(i))];
  const inp = (now: number) => input({
    nodes,
    recent: new Map(ids.map((i) => [i, window(now, 12, { dTx: 100, dTimeout: 40 })])),
    now,
  });
  const fired = settle(inp, new Map(), T, 8);
  const mesh = fired.find((s) => s.kind === 'mesh-interference');
  assert.ok(mesh, 'mesh-interference fired');
  const perNode = fired.filter((s) => s.kind === 'return-path-degraded');
  assert.ok(perNode.length > 0);
  assert.ok(perNode.every((s) => s.subsumedBy === 'mesh'), 'per-node symptoms demoted under the mesh event');
});

test('a single node degrading does NOT trigger a mesh event', () => {
  const nodes = [node(1), node(6), node(7), node(8), node(9), node(10)];
  const inp = (now: number) => input({
    nodes,
    recent: new Map([
      [6, window(now, 12, { dTx: 100, dTimeout: 40 })], // only #6 bad
      [7, window(now, 12, { dTx: 100, dTimeout: 0 })],
      [8, window(now, 12, { dTx: 100, dTimeout: 0 })],
      [9, window(now, 12, { dTx: 100, dTimeout: 0 })],
      [10, window(now, 12, { dTx: 100, dTimeout: 0 })],
    ]),
    now,
  });
  const fired = settle(inp, new Map(), T, 8);
  assert.equal(fired.filter((s) => s.kind === 'mesh-interference').length, 0);
  const rp = fired.find((s) => s.kind === 'return-path-degraded');
  assert.ok(rp && rp.subsumedBy == null, 'the lone symptom is not subsumed');
});

import { armingKeys, armingNodes } from '../src/zwave/symptoms';

test('armingNodes returns nodes with ANY active dwell (arming OR fired) — the quarantine set', () => {
  const nodes = [node(1), node(6)];
  const state: SymptomState = new Map();
  const inp = (now: number) => input({ nodes, recent: new Map([[6, window(now, 12, { dTx: 100, dTimeout: 40 })]]), now });
  // After ONE tick, #6 is ARMING (breach recorded, not yet emitted).
  detectSymptoms(inp(T), state);
  assert.ok(armingNodes(state, T).has(6), 'an arming (pre-dwell) node is in the quarantine set');
  assert.equal(detectSymptoms(inp(T), state).filter((s) => s.kind === 'return-path-degraded').length, 0, 'not yet surfaced');
});

test('a non-fresh latest sample does NOT reset the rtt-degraded dwell (fresh-window stability)', () => {
  const nodes = [node(1), node(6)];
  const bl = baselineStub({ rtt: { median: 30, scale: 8, ready: true, days: 5 } });
  // High RTT on FRESH samples, but the NEWEST sample each tick is non-fresh
  // (no new stats event). latestFresh must still find the fresh high-RTT sample.
  const win = (now: number): EvidenceSample[] => {
    const w = risingRtt(now, 10, 400);
    w.push(ev({ t: now, rtt: 400, fresh: false })); // newest = non-fresh
    return w;
  };
  const inp = (now: number) => input({ nodes, recent: new Map([[6, win(now)]]), baselines: bl, now });
  assert.ok(settle(inp, new Map(), T, 6).some((s) => s.kind === 'rtt-degraded'), 'matured despite non-fresh latest ticks');
});

test('mesh gate needs ≥ MESH_MIN_DEGRADED (3) — a coincidental PAIR among many active nodes does not fire', () => {
  const ids = [6, 7, 8, 9, 10, 11, 12, 13, 14];
  const nodes = [node(1), ...ids.map((i) => node(i))];
  const inp = (now: number) => input({
    nodes,
    recent: new Map(ids.map((i) => [i, window(now, 12, { dTx: 100, dTimeout: i <= 7 ? 40 : 0 })])), // only #6,#7 bad
    now,
  });
  assert.equal(settle(inp, new Map(), T, 8).filter((s) => s.kind === 'mesh-interference').length, 0, 'a pair is not a mesh event');
});

// ── edge-cluster: 2–4 nodes sharing ONE healthy upstream repeater ────────────
import type { NodeStats } from '../src/types';

/** Real link stats naming the node's upstream repeater list (the edge-cluster
 *  detector reads `lwr.repeaters`; the base `node()` helper leaves stats empty,
 *  which is exactly why the existing detectors that read `recent()` are
 *  unaffected and never spuriously cluster). */
function st(repeaters: number[]): NodeStats {
  return { rtt: 30, rssi: -60, lwr: { repeaters, protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null }, nlwr: null, commandsTX: 200, commandsRX: 198, commandsDroppedTX: 0, commandsDroppedRX: 1, timeoutResponse: 0, lastSeen: null };
}
const BAD = { dTx: 100, dTimeout: 40 }; // 40% timeout ≫ 2% baseline → degrading
const OK = { dTx: 100, dTimeout: 0 }; // healthy, active

test('EDGE-CLUSTER: ≥2 degrading nodes sharing a HEALTHY repeater ⇒ one cluster on the shared node; members subsumed', () => {
  // #6,#7,#8 all route through repeater #10 and are degrading; #10 is itself
  // healthy. Only 4 active nodes (< MESH_MIN_ACTIVE=8), so the mesh gate can't fire.
  const nodes = [
    node(1),
    node(10, { stats: st([]) }), // the shared repeater (direct to controller), healthy
    node(6, { stats: st([10]) }),
    node(7, { stats: st([10]) }),
    node(8, { stats: st([10]) }),
  ];
  const inp = (now: number) => input({
    nodes,
    recent: new Map([
      [10, window(now, 12, OK)], // repeater healthy → eligible as a cluster head
      [6, window(now, 12, BAD)],
      [7, window(now, 12, BAD)],
      [8, window(now, 12, BAD)],
    ]),
    now,
  });
  const fired = settle(inp, new Map(), T, 8);
  const cluster = fired.find((s) => s.kind === 'edge-cluster');
  assert.ok(cluster, 'edge-cluster fired');
  assert.equal(cluster!.nodeId, 10, 'the cluster is keyed to the shared repeater (the actionable node)');
  assert.deepEqual(cluster!.members, [6, 7, 8], 'the degrading downstream members');
  assert.match(cluster!.narrative, /degrading together, and that repeater itself is not flagged — /, 'a head with no card of its own');
  assert.equal(fired.filter((s) => s.kind === 'mesh-interference').length, 0, 'not mesh-wide');
  // Members collapse under the cluster (not N independent faults on the screen).
  const members = fired.filter((s) => s.kind === 'return-path-degraded' && [6, 7, 8].includes(s.nodeId as number));
  assert.ok(members.length >= 1 && members.every((s) => s.subsumedBy === '10:edge-cluster'), 'members subsumed under the cluster');

  // The ids live on `members` ONLY (v0.45.0). They were also interpolated into
  // an evidence string, which rode a truncate()d row — so `#6, #7, #8` clipped
  // to `#6, #7, #` or worse, `#6, #7, #1`, naming a node that is not in the
  // cluster. The identities get their own shed row on REMEDY, and the count
  // leads the narrative (v0.82.1), which was all the evidence repeated of them.
  assert.match(cluster!.narrative, /^3 nodes that all route through repeater #10 /);
  assert.ok(cluster!.evidence.length > 0, 'the evidence row exists');
  for (const e of cluster!.evidence) assert.doesNotMatch(`${e.label} ${e.value}`, /#[678]\b/, 'an id in a truncated string is an id that can clip');
});

test('EDGE-CLUSTER: members are grouped by the route in use, never by a previous one (v0.82.1)', () => {
  // `lwr` is the route in use; `nlwr` the one before it. A node that left #10
  // still named it there, and made its quorum: the card said it routes through #10.
  const via = (now: number[] | null, before: number[] | null): NodeStats => {
    const rt = (r: number[] | null) => (r == null ? null : st(r).lwr);
    return { ...st([]), lwr: rt(now), nlwr: rt(before) };
  };
  const run = (six: NodeStats, seven: NodeStats, state: SymptomState = new Map(), t0 = T, mins = 8) => {
    const nodes = [node(1), node(10, { stats: st([]) }), node(11, { stats: st([]) }), node(6, { stats: six }), node(7, { stats: seven })];
    const fired = settle((now) => input({ nodes, now, recent: new Map([
      [10, window(now, 12, OK)], [11, window(now, 12, OK)], [6, window(now, 12, BAD)], [7, window(now, 12, BAD)],
    ]) }), state, t0, mins);
    return { cluster: fired.find((s) => s.kind === 'edge-cluster'), own: fired.filter((s) => s.kind === 'return-path-degraded' && s.subsumedBy == null).map((s) => s.nodeId).sort(), state };
  };
  const both = run(via([10], null), via([10], null));
  assert.deepEqual([both.cluster?.nodeId, both.cluster?.members], [10, [6, 7]], 'fixture guard: two nodes on #10 now');
  for (const [what, now] of [['direct', []], ['through another repeater', [11]], ['unknown', null]] as const) {
    const r = run(via([10], null), via(now as number[] | null, [10]));
    assert.equal(r.cluster, undefined, `#7 is ${what} now, and only came through #10 before: one node is no cluster`);
    assert.deepEqual(r.own, [6, 7], `${what}: each node shows its own card`);
    assert.equal([...r.state.keys()].some((k) => k.endsWith(':edge-cluster')), false, `${what}: and nothing is arming`);
  }
  // The other way round: the previous route says nothing against the one in use.
  const moved = run(via([10], [11]), via([10], []));
  assert.deepEqual([moved.cluster?.nodeId, moved.cluster?.members], [10, [6, 7]]);
  // Both routes through the head count once, and a hop that failed on the route
  // in use neither drops it nor brings the previous one in.
  const failed = (s: NodeStats): NodeStats => ({ ...s, lwr: { ...s.lwr!, routeFailedBetween: [10, 6] } });
  assert.deepEqual(run(via([10], [10, 11]), via([10], null)).cluster?.members, [6, 7], 'the head is on both of #6\'s routes');
  assert.deepEqual(run(failed(via([10], null)), via([10], null)).cluster?.members, [6, 7], 'a failed hop on the route in use');
  assert.equal(run(failed(via([11], [10])), via([10], null)).cluster, undefined, 'a failed route in use does not count the previous one');
  // A shown cluster ends once a member has been off the head for a dwell.
  const left = run(via([10], null), via([], [10]), both.state, T + 9 * MIN, 4);
  assert.equal(left.cluster, undefined, 'last on #10 five minutes ago: the quorum is gone');
  assert.deepEqual(left.own, [6, 7]);
});

test('EDGE-CLUSTER: a member\'s brief failover does not end a shown cluster, nor its own card show meanwhile; five minutes off the head do, and one still arming has no such grace (v0.82.1 review)', () => {
  const S = 10_000;
  const bad = (now: number) => window(now, 12, BAD);
  const at = (now: number, sixOn: boolean, sevenOn: boolean, sevenBad = true, extra: number[] = []) => input({ now,
    nodes: [node(1), node(10, { name: 'Hall', stats: st([]) }), node(11, { stats: st([]) }), node(6, { stats: st(sixOn ? [10] : [11]) }), node(7, { stats: st(sevenOn ? [10] : [11]) }),
      ...extra.map((n) => node(n, { stats: st([11]) }))],
    recent: new Map([[10, window(now, 12, OK)], [11, window(now, 12, OK)], [6, bad(now)], [7, sevenBad ? bad(now) : window(now, 12, OK)], ...extra.map((n) => [n, bad(now)] as [number, EvidenceSample[]])]) });
  const cardOf = (out: Symptom[]) => out.find((s) => s.kind === 'edge-cluster');
  const own = (out: Symptom[]) => out.filter((s) => s.kind === 'return-path-degraded' && s.subsumedBy == null).map((s) => s.nodeId).sort();
  const shown = (): SymptomState => {
    const state: SymptomState = new Map();
    let out: Symptom[] = [];
    for (let t = 0; t <= DWELL_MS; t += S) out = detectSymptoms(at(T + t, true, true), state);
    assert.deepEqual(cardOf(out)?.members, [6, 7], 'fixture guard: shown');
    return state;
  };
  const T1 = T + DWELL_MS; // the last tick both were on #10

  // Ninety minutes, #7 on another route for one tick in every twenty minutes.
  {
    const state: SymptomState = new Map();
    let ticks = 0;
    for (let t = 0; t <= 90 * MIN; t += S) {
      const off = t > 0 && t % (20 * MIN) === 10 * MIN;
      const out = detectSymptoms(at(T + t, true, !off), state);
      if (t < DWELL_MS) continue;
      ticks++;
      const c = cardOf(out);
      assert.deepEqual([c?.members, c?.sinceMs, own(out)], [[6, 7], T, []], `+${t / 1000} s`);
      assert.equal(c!.narrative.includes('that all route through repeater #10 (Hall) are degrading'), !off, `+${t / 1000} s: ${c!.narrative}`);
      if (off) assert.match(c!.narrative, /^2 nodes \(1 not seen on it now\) that route through repeater #10 \(Hall\) are degrading together/);
      if (off) assert.match(wrapWords(c!.narrative, 60 - 4)[0], /1 not seen on it now/, 'on the one line REMEDY shows, at 60 columns');
    }
    assert.equal(ticks, 511);
  }
  // Off for good: it counts until a dwell after it was last on the head.
  {
    const state = shown();
    for (let t = S; t < DWELL_MS; t += S) assert.ok(cardOf(detectSymptoms(at(T1 + t, true, false), state)), `+${t / 1000} s off`);
    const out = detectSymptoms(at(T1 + DWELL_MS, true, false), state);
    assert.deepEqual([cardOf(out), own(out), state.has('10:edge-cluster')], [undefined, [6, 7], false]);
  }
  // Back on it in between, the time off starts again.
  {
    const state = shown();
    for (let t = S; t < 4 * MIN; t += S) detectSymptoms(at(T1 + t, true, false), state);
    detectSymptoms(at(T1 + 4 * MIN, true, true), state);
    assert.ok(cardOf(detectSymptoms(at(T1 + 8 * MIN, true, false), state)), 'four minutes off, twice');
    assert.equal(cardOf(detectSymptoms(at(T1 + 9 * MIN, true, false), state)), undefined);
  }
  // A member that recovers is gone at once, off the head or on it: only the route has the grace.
  {
    const state = shown();
    detectSymptoms(at(T1 + S, true, false), state);
    detectSymptoms(at(T1 + 2 * S, true, false, false), state);
    assert.equal(state.has('10:edge-cluster'), false);
  }
  // A cluster still arming needs its quorum on the head on every tick.
  {
    const state: SymptomState = new Map();
    for (let t = 0; t < DWELL_MS; t += S) detectSymptoms(at(T + t, true, true), state);
    detectSymptoms(at(T1, true, false), state);
    assert.equal(state.has('10:edge-cluster'), false, 'a tick off ends its dwell');
    detectSymptoms(at(T1 + S, true, true), state);
    assert.equal(state.get('10:edge-cluster')?.since, T1 + S, 'and the next one starts afresh');
  }
  // A node that was never a member is not one for having routed through the head while it was well.
  {
    const state: SymptomState = new Map();
    const with8 = (now: number, eightOn: boolean, eightBad: boolean) => {
      const b = at(now, true, true);
      const w = eightBad ? bad(now) : window(now, 12, OK);
      return { ...b, nodes: [...b.nodes, node(8, { stats: st(eightOn ? [10] : [11]) })], recent: (id: number) => (id === 8 ? w : b.recent(id)), latest: (id: number) => (id === 8 ? w.at(-1) : b.latest(id)) };
    };
    for (let t = 0; t <= DWELL_MS; t += S) detectSymptoms(with8(T + t, true, false), state);
    assert.deepEqual(cardOf(detectSymptoms(with8(T1 + S, false, true), state))?.members, [6, 7]);
  }
  // A clock stepped back past the last time on the head ends the count, not stretches it.
  {
    const state = shown();
    assert.equal(cardOf(detectSymptoms(at(T1 - 60 * MIN, true, false), state)), undefined);
    assert.equal(state.has('10:edge-cluster'), false);
  }
});

test('EDGE-CLUSTER: a shown cluster held under a mesh event, or with its head off the roster, also ends when a member has been off the head for five minutes, not at a brief failover (v0.82.1)', () => {
  const on: NodeStats = st([10]);
  const gone: NodeStats = { ...st([]), nlwr: st([10]).lwr };
  const fill = [20, 21, 22, 23, 24, 25, 26, 27];
  const at = (now: number, seven: NodeStats, head: boolean, meshBad: boolean) => input({ now,
    nodes: [node(1), ...(head ? [node(10, { stats: st([]) })] : []), node(6, { stats: on }), node(7, { stats: seven }), ...fill.map((n) => node(n, { stats: st([]) }))],
    recent: new Map([...(head ? [[10, window(now, 12, OK)] as const] : []), [6, window(now, 12, BAD)], [7, window(now, 12, BAD)],
      ...fill.map((n) => [n, window(now, 12, meshBad ? BAD : OK)] as const)]) });
  for (const mesh of [true, false]) {
    const tag = mesh ? 'under a mesh event' : 'head off the roster';
    const state: SymptomState = new Map();
    assert.ok(settle((now) => at(now, on, true, false), state, T, 8).some((s) => s.kind === 'edge-cluster'), `${tag}: fixture guard, shown`);
    settle((now) => at(now, on, mesh, mesh), state, T + 9 * MIN, 8);
    assert.equal(state.get('10:edge-cluster')?.held, true, `${tag}: fixture guard, held`);
    for (const m of [18, 19, 20, 21]) {
      detectSymptoms(at(T + m * MIN, gone, mesh, mesh), state);
      assert.equal(state.get('10:edge-cluster')?.held, true, `${tag}: ${m - 17} min off the head, still held`);
    }
    detectSymptoms(at(T + 22 * MIN, gone, mesh, mesh), state);
    assert.equal(state.has('10:edge-cluster'), false, `${tag}: below its quorum, it ends`);
  }
});

test('EDGE-CLUSTER: a member off the head for a tick counts for its own cluster alone, whatever repeater that send went through (v0.82.1 review)', () => {
  // Heads 5, 9, 10 and 11 look healthy; `via` gives each degrading node its route (null: unknown).
  const S = 10_000;
  type Routes = Record<number, number[] | null>;
  const HEADS = [5, 9, 10, 11, ...Array.from({ length: 24 }, (_, i) => 40 + i)]; // healthy company, so four bad nodes are no mesh event
  const at = (now: number, via: Routes, well: number[] = []) => {
    const ids = Object.keys(via).map(Number);
    return input({ now,
      nodes: [node(1), ...HEADS.map((h) => node(h, { name: `H${h}`, stats: st([]) })), ...ids.map((i) => node(i, { stats: via[i] == null ? { ...st([]), lwr: null } : st(via[i]!) }))],
      recent: new Map([...HEADS.map((h) => [h, window(now, 12, OK)] as [number, EvidenceSample[]]), ...ids.map((i) => [i, window(now, 12, well.includes(i) ? OK : BAD)] as [number, EvidenceSample[]])]) });
  };
  const cards = (out: Symptom[]) => Object.fromEntries(out.filter((s) => s.kind === 'edge-cluster').map((s) => [s.nodeId, s.members]));
  const own = (out: Symptom[]) => out.filter((s) => s.kind === 'return-path-degraded' && s.subsumedBy == null).map((s) => s.nodeId).sort();
  const raise = (via: Routes, t0 = T): SymptomState => {
    const state: SymptomState = new Map();
    for (let t = 0; t <= DWELL_MS; t += S) detectSymptoms(at(t0 + t, via), state);
    return state;
  };
  const T1 = T + DWELL_MS;
  const tick = (state: SymptomState, n: number, via: Routes, well: number[] = []) => detectSymptoms(at(T1 + n * S, via, well), state);

  // One tick off, through a repeater with a lower and a higher id, alone there or not.
  const base: Routes = { 16: [10], 17: [10] };
  for (const alt of [9, 11]) for (const [what, others, off] of [
    ['both members', {}, { 16: [alt], 17: [alt] }],
    ['both, a third node there', { 20: [alt] }, { 16: [alt], 17: [alt] }],
    ['one, a third node there', { 20: [alt] }, { 16: [alt] }],
    ['one, two others there', { 20: [alt], 21: [alt] }, { 16: [alt] }],
  ] as [string, Routes, Routes][]) {
    const tag = `${what}, via #${alt}`;
    const state = raise({ ...base, ...others });
    const there = Object.keys(others).length >= 2 ? { [alt]: [20, 21] } : {};
    const out = tick(state, 1, { ...base, ...others, ...off });
    assert.deepEqual(cards(out), { 10: [16, 17], ...there }, tag);
    assert.equal(own(out).some((n) => n === 16 || n === 17), false, `${tag}: their own cards stay folded`);
    const n = Object.keys(off).length;
    assert.match(out.find((s) => s.nodeId === 10 && s.kind === 'edge-cluster')!.narrative, new RegExp(`^2 nodes \\(${n} not seen on it now\\) that route through repeater #10 \\(H10\\) are`), tag);
    // Back on it, nothing has moved: the repeater it visited did not keep it.
    const back = tick(state, 2, { ...base, ...others });
    assert.deepEqual(cards(back), { 10: [16, 17], ...there }, `${tag}: and back`);
    assert.equal(back.find((s) => s.nodeId === 10 && s.kind === 'edge-cluster')!.sinceMs, T, tag);
  }
  // Three members: one off, then two; none shows its own card.
  {
    const three: Routes = { 16: [10], 17: [10], 18: [10] };
    const state = raise(three);
    for (const [n, off] of [[1, { 16: [11] }], [2, { 16: [11], 17: [] }], [3, { 16: [11], 17: [], 18: null }]] as [number, Routes][]) {
      const out = tick(state, n, { ...three, ...off });
      assert.deepEqual([cards(out), own(out)], [{ 10: [16, 17, 18] }, []], `${n} off`);
      assert.match(out.find((s) => s.kind === 'edge-cluster')!.narrative, new RegExp(`^3 nodes \\(${n} not seen on it now\\) that route`));
    }
  }
  // A node that leaves for good while the cluster is still arming never joins it, and the one forming where it went keeps its dwell.
  {
    const state: SymptomState = new Map();
    let out: Symptom[] = [];
    for (let t = 0; t <= DWELL_MS + 2 * MIN; t += S) {
      const moved = t >= 2 * MIN;
      out = detectSymptoms(at(T + t, { 16: [10], 17: [10], 18: [moved ? 11 : 10], 20: [11] }), state);
      if (moved) assert.equal(state.get('11:edge-cluster')?.since, T + 2 * MIN, `+${t / 1000} s`);
      if (t >= DWELL_MS) assert.deepEqual(cards(out)[10], [16, 17], `+${t / 1000} s`);
    }
    assert.deepEqual(cards(out), { 10: [16, 17], 11: [18, 20] });
  }
  // Gone for good, it counts where it went once five minutes are up.
  {
    const state = raise({ 16: [10], 17: [10], 18: [10], 20: [11] });
    const moved: Routes = { 16: [10], 17: [10], 18: [11], 20: [11] };
    for (let n = 1; n < 30; n++) assert.deepEqual([cards(tick(state, n, moved))[10], state.has('11:edge-cluster')], [[16, 17, 18], false], `${n * S / 1000} s off`);
    assert.deepEqual([cards(tick(state, 30, moved)), state.get('11:edge-cluster')?.since], [{ 10: [16, 17] }, T1 + 30 * S]);
  }
  // In two shown clusters' reach, a route through either head is the route in use.
  {
    const both: Routes = { 16: [10], 17: [10], 18: [10], 20: [5], 21: [5] };
    const state = raise(both);
    for (let n = 1; n < 32; n++) tick(state, n, { ...both, 18: [5] });
    assert.deepEqual(cards(tick(state, 32, { ...both, 18: [5] })), { 5: [18, 20, 21], 10: [16, 17] }, 'fixture guard: moved to #5');
    tick(state, 33, both);
    assert.deepEqual(cards(tick(state, 33, both)), { 5: [18, 20, 21], 10: [16, 17] }, 'one send back through #10: still #5\'s');
  }
});

/* ── v0.82.2: what makes a cluster's problems shared ──────────────────────── */

/** A slow run as the store keeps it: a route that carried 100k and has read 40k since `first`, last at `last`. */
const slowRun = (routeKey: string, first: number | null, last: number, over: Partial<RateRun> = {}): RateRun =>
  ({ routeKey, sawHundred: true, belowTx: 2, firstBelowTxAt: first, lastBelowTxAt: last, rateKbps: 40, ...over });
interface SlowNode { via: number[] | null; was?: number[]; run?: RateRun | null; seen?: number | null; status?: NodeStatus }
/** One tick over nodes given by their route in use and their rate run; `heads` look healthy. Nothing else is wrong with any of them. */
const slowTick = (now: number, slow: Record<number, SlowNode>, state: SymptomState, over: Partial<Fixture> = {}, heads = [10, 11]): Symptom[] => {
  const ids = Object.keys(slow).map(Number);
  const keyOf = (via: number[] | null) => (via == null ? null : via.length === 0 ? 'direct' : `r${via.join('-')}`);
  const base = input({ now, recent: new Map(), nodes: [node(1), ...heads.map((h) => node(h, { name: `H${h}`, stats: { ...st([]), lastSeen: now } })),
    ...ids.map((i) => node(i, { status: slow[i].status ?? NodeStatus.Alive, stats: { ...st(slow[i].via ?? []), ...(slow[i].via == null ? { lwr: null } : {}), nlwr: slow[i].was ? st(slow[i].was!).lwr : null, lastSeen: slow[i].seen === undefined ? now : slow[i].seen } }))], ...over });
  return detectSymptoms({ ...base, rateRun: (id) => slow[id]?.run ?? null,
    latest: (id) => (slow[id] ? ev({ t: now, fresh: false, dTx: 0, routeKey: keyOf(slow[id].via) }) : undefined) }, state);
};
const clustersOf = (out: Symptom[]) => Object.fromEntries(out.filter((s) => s.kind === 'edge-cluster').map((s) => [s.nodeId, s.members]));
const ownSlow = (out: Symptom[]) => out.filter((s) => s.kind === 'rate-fallback' && s.subsumedBy == null).map((s) => s.nodeId);
const evidenceOf = (out: Symptom[], label: string) => out.find((s) => s.kind === 'edge-cluster')?.evidence.find((e) => e.label === label)?.value;
/** Ticks a minute apart from `from`, `mins` long; the last tick's symptoms. */
const slowSettle = (from: number, mins: number, slow: (now: number) => Record<number, SlowNode>, state: SymptomState, over: Partial<Fixture> = {}, heads?: number[]): Symptom[] => {
  let out: Symptom[] = [];
  for (let m = 0; m <= mins; m++) out = slowTick(from + m * MIN, slow(from + m * MIN), state, over, heads);
  return out;
};
const SPAN = 150 * MIN; // the default sweep (120 min) and the 30 min a late read is allowed
const H = 60 * MIN;
/** The run a device's readings on r10 make, as the store folds them: [minutes after T, rate], those until `now`. */
const runOf = (marks: readonly (readonly [number, number])[], now: number): RateRun | null => marks.filter(([m]) => T + m * MIN <= now)
  .reduce<RateRun | null>((r, [m, rateKbps]) => foldRateRun(r, ev({ t: T + m * MIN, dTx: 1, rateKbps, routeKey: 'r10' })), null);
/** #7 and #8 slow through #10 since T; #8 has not been heard since T+5 min. */
const quiet = (now: number): Record<number, SlowNode> => ({ 7: { via: [10], run: slowRun('r10', T, now) }, 8: { via: [10], run: slowRun('r10', T + MIN, T + 5 * MIN), seen: T + 5 * MIN } });
/** The state with their cluster shown, at T+10 min. */
const shownQuiet = (): SymptomState => {
  const state: SymptomState = new Map();
  assert.deepEqual(clustersOf(slowSettle(T + 5 * MIN, 5, quiet, state)), { 10: [7, 8] }, 'fixture guard: shown');
  return state;
};
/** Ticks an hour apart from `from`, the last at `to`: its symptoms. */
const hourly = (from: number, to: number, slow: (now: number) => Record<number, SlowNode>, state: SymptomState): Symptom[] => {
  for (let t = from; t < to; t += H) slowTick(t, slow(t), state);
  return slowTick(to, slow(to), state);
};
/** The clusters of every tick a minute apart from minute `from` to `to` after T: [minute, clusters, the card's since] where they change. */
const changes = (from: number, to: number, slow: (now: number) => Record<number, SlowNode>, state: SymptomState, over: Partial<Fixture> = {}): [number, Record<string, number[]>, number?][] => {
  const seen: [number, Record<string, number[]>, number?][] = [];
  for (let m = from; m <= to; m++) {
    const out = slowTick(T + m * MIN, slow(T + m * MIN), state, over);
    const c = clustersOf(out) as Record<string, number[]>;
    const since = out.find((x) => x.kind === 'edge-cluster')?.sinceMs;
    if (JSON.stringify(seen.at(-1)?.[1]) !== JSON.stringify(c)) seen.push(since == null ? [m, c] : [m, c, (since - T) / MIN]);
  }
  return seen;
};

test('EDGE-CLUSTER: two devices that went slow at unrelated hours are no cluster, the older one silent since: the reference mesh of 12-28, replayed (v0.82.2)', () => {
  // Minutes from #73's last slow frame (14:44Z). It wakes every twelve hours
  // and was slow at the wake before as well; dated from this one it is closer
  // to the others than it was. #69 went slow 4 h 39 min after it and left #6
  // after 6 h 56 min; #65 went slow after 10 h 47 min. #10 and #12 worked at
  // 100k through #6. v0.82.1 raised "2 nodes that all route through repeater #6
  // are degrading together" twice, over 69,73 and then over 65,73.
  const on6 = (marks: RateMark[]) => rateTimeline(T - 60 * MIN, T + 700 * MIN, [{ at: T - 60 * MIN, rate: 100, routeKey: 'r6' }, ...marks]);
  const slowAt = (m: number): RateMark[] => [{ at: T + m * MIN - 40_000, rate: 40 }, { at: T + m * MIN, rate: 40 }];
  const series = new Map<number, EvidenceSample[]>([
    [73, on6(slowAt(0))],
    [69, on6([...slowAt(279), { at: T + 415 * MIN, rate: 40, routeKey: 'r3' }, { at: T + 416 * MIN, rate: 40 }])],
    [65, on6(slowAt(647))],
    [10, on6([{ at: T + 270 * MIN, rate: 100 }, { at: T + 640 * MIN, rate: 100 }])],
    [12, on6([{ at: T + 280 * MIN, rate: 100 }, { at: T + 645 * MIN, rate: 100 }])],
  ]);
  const state: SymptomState = new Map();
  const seen: Record<string, number> = {};
  for (const [from, to] of [[0, 8], [276, 300], [412, 424], [644, 700]]) {
    for (let m = from; m <= to; m++) {
      const now = T + m * MIN;
      const out = detectSymptoms(input({ now, sweepMs: 120 * MIN,
        nodes: [node(1), node(6, { stats: st([]) }), node(3, { stats: st([]) }), ...[...series.keys()].map((i) => node(i, { stats: { ...st(i === 69 && m >= 415 ? [3] : [6]), lastSeen: now } }))],
        recent: new Map([...series].map(([i, s]) => [i, s.filter((x) => x.t <= now)])) }), state);
      assert.deepEqual(clustersOf(out), {}, `+${m} min`);
      for (const s of out) if (s.kind === 'rate-fallback') { assert.equal(s.subsumedBy, undefined); seen[s.nodeId!] ??= m; }
    }
  }
  assert.deepEqual(seen, { 65: 652, 69: 284, 73: 5 }, 'fixture guard: each device shows its own card, five minutes after it went slow');
});

test('EDGE-CLUSTER: two devices only the sweep reads, slow since one event, are a cluster: seen a sweep apart, and kept from read to read (v0.82.2)', () => {
  // Hit together at T: the sweep reads #7 at once and #8 almost two hours later.
  const S2H = 120 * MIN;
  const reads = (first: number, now: number): RateRun | null => {
    const n = now < first ? 0 : Math.floor((now - first) / S2H) + 1;
    return n === 0 ? slowRun('r10', null, 0, { belowTx: 0, lastBelowTxAt: null, rateKbps: 100 }) : slowRun('r10', first, first + (n - 1) * S2H, { belowTx: n });
  };
  const at = (now: number) => ({ 7: { via: [10], run: reads(T, now) }, 8: { via: [10], run: reads(T + 118 * MIN, now) } });
  const state: SymptomState = new Map();
  let shownFrom: number | null = null;
  for (let m = 0; m <= 12 * 60; m++) {
    const out = slowTick(T + m * MIN, at(T + m * MIN), state, { sweepMs: S2H });
    if (clustersOf(out)[10]) shownFrom ??= m;
    if (shownFrom != null) assert.deepEqual(clustersOf(out), { 10: [7, 8] }, `+${m} min: shown from one read to the next`);
    if (m === 12 * 60) assert.equal(evidenceOf(out, 'first seen'), '≤118 min apart');
  }
  assert.equal(shownFrom, 243, 'a dwell after the second slow read of the later one (238 min)');
});

test('EDGE-CLUSTER: a device joins by a problem first seen within the span of another\'s, whenever either was last heard; the edge counts (v0.82.2)', () => {
  // First seen: exactly the span apart, then a millisecond more.
  for (const [apart, want] of [[SPAN, { 10: [7, 8] }], [SPAN + 1, {}]] as const) {
    const out = slowSettle(T, 5, (now) => ({ 7: { via: [10], run: slowRun('r10', T - SPAN, now) }, 8: { via: [10], run: slowRun('r10', T - SPAN + apart, now) } }), new Map());
    assert.deepEqual(clustersOf(out), want, `first seen ${apart} ms apart`);
    assert.deepEqual(ownSlow(out), Object.keys(want).length ? [] : [7, 8]);
  }
  // #8, a door sensor, is slow at T and not used again that day. #7, which only
  // the sweep reads, is marked at its second slow reading, two hours after its
  // first: by then #8's newest one can be more than four hours old (review).
  const swept = (first: number): [number, number][] => [[first - 120, 100], ...Array.from({ length: 12 }, (_, i) => [first + i * 120, 40] as [number, number])];
  for (const [first, want] of [[20, true], [40, true], [150, true], [151, false]] as const) {
    const at = (now: number): Record<number, SlowNode> => ({ 7: { via: [10], run: runOf(swept(first), now) }, 8: { via: [10], run: runOf([[-60, 100], [0, 40], [1, 40]], now), seen: Math.min(now, T + MIN) } });
    assert.deepEqual(changes(0, 20 * 60, at, new Map()), want ? [[0, {}], [first + 125, { 10: [7, 8] }, first + 120]] : [[0, {}]], `first slow ${first} min after it`);
  }
});

test('EDGE-CLUSTER: a slow device stays in a shown cluster however long it is silent, until it reads 100k (v0.82.2)', () => {
  // A sleeping sensor speaks when it is used. Dropped once its last word was a
  // span old, the cluster would be logged cleared, its members' own cards
  // shown, and the whole raised again at the next word: one problem, announced
  // every time a door is used.
  const full: RateRun = slowRun('r10', null, 0, { belowTx: 0, lastBelowTxAt: null, rateKbps: 100 });
  const card = (out: Symptom[]) => { const s = out.find((x) => x.kind === 'edge-cluster'); return [s?.members, s?.sinceMs]; };
  // Silent for two days, it is still in it. Its next word, at full speed, ends it.
  {
    const state = shownQuiet();
    for (const [from, to] of [[1, 3], [4, 12], [13, 48]]) {
      const out = hourly(T + from * H, T + to * H, quiet, state);
      assert.deepEqual([card(out), ownSlow(out)], [[[7, 8], T + 5 * MIN], []], `+${to} h`);
    }
    assert.deepEqual(clustersOf(slowTick(T + 49 * H, { ...quiet(T + 49 * H), 8: { via: [10], run: full } }, state)), {});
  }
  // So does one that joined later, by a problem of an hour later.
  {
    const state = shownQuiet();
    const three = (now: number): Record<number, SlowNode> => ({ ...quiet(now), 9: { via: [10], run: slowRun('r10', T + H, T + H) } });
    assert.deepEqual(clustersOf(slowTick(T + H, three(T + H), state)), { 10: [7, 8, 9] });
    assert.deepEqual(clustersOf(hourly(T + 2 * H, T + 12 * H, three, state)), { 10: [7, 8, 9] });
  }
  // Silent for half a day, then heard on another route once: the five minutes off the head are its too, all of them.
  {
    const state = shownQuiet();
    const t = T + 12 * H;
    hourly(T + H, t, quiet, state);
    const away: SlowNode = { via: [11], run: { ...full, routeKey: 'r11', left: { run: quiet(t)[8].run!, at: t + 10_000 } } };
    for (let d = 10_000; d < DWELL_MS; d += 10_000) assert.deepEqual(clustersOf(slowTick(t + d, { ...quiet(t + d), 8: away }, state)), { 10: [7, 8] }, `+${d / 1000} s`);
    assert.deepEqual(clustersOf(slowTick(t + DWELL_MS, { ...quiet(t + DWELL_MS), 8: away }, state)), {});
  }
  // Off the roster for one tick, it is in it again.
  {
    const state = shownQuiet();
    const three = (now: number): Record<number, SlowNode> => ({ ...quiet(now), 6: { via: [10], run: slowRun('r10', T, now) } });
    const t = T + 12 * H;
    assert.deepEqual(clustersOf(hourly(T + 11 * MIN, t, three, state)), { 10: [6, 7, 8] });
    const { 8: _gone, ...without } = three(t);
    assert.deepEqual([clustersOf(slowTick(t + 10_000, without, state)), clustersOf(slowTick(t + 20_000, three(t + 20_000), state))], [{ 10: [6, 7] }, { 10: [6, 7, 8] }]);
  }
  // The cluster gone for a day meanwhile, its head slow itself: back in it a dwell after the head is well.
  {
    const state = shownQuiet();
    const t = T + 12 * H;
    hourly(T + H, t, quiet, state);
    const sick = (now: number): Record<number, SlowNode> => ({ ...quiet(now), 10: { via: [], run: slowRun('direct', T, now) } });
    for (const d of [MIN, H, 12 * H, 24 * H]) assert.deepEqual(clustersOf(slowTick(t + d, sick(t + d), state, {}, [11])), {}, 'fixture guard: a slow head heads no cluster');
    const out = slowSettle(t + 24 * H + MIN, 5, quiet, state);
    assert.deepEqual([clustersOf(out), ownSlow(out)], [{ 10: [7, 8] }, []]);
  }
});

test('EDGE-CLUSTER: a member whose first problem ends stays by any other it has there, and the card goes on saying when its part began (v0.82.2 review)', () => {
  // #8 joins by its missing replies, from T on, and they come again four hours
  // later. Counted by the one problem it joined by, it left then; "first seen"
  // jumped by hours each time one of two problems ended.
  const recovered = T + 241 * MIN;
  const at = (run8: (now: number) => RateRun | null) => (now: number): DetectInput => ({
    ...input({ now, nodes: [node(1), node(10, { stats: st([]) }), ...[7, 8].map((i) => node(i, { stats: st([10]) }))],
      recent: new Map([[10, window(now, 12, OK)], ...[7, 8].map((i) => [i, window(now, 12, { ...(i === 8 && now < recovered ? BAD : OK), routeKey: 'r10' })] as [number, EvidenceSample[]])]) }),
    rateRun: (id) => (id === 7 ? slowRun('r10', T, now) : id === 8 ? run8(now) : null) });
  for (const [tag, run8, stays] of [
    ['slow from ten minutes in', (now: number) => (now < T + 10 * MIN ? null : slowRun('r10', T + 10 * MIN, now)), true],
    ['last read slow twenty minutes in', (now: number) => (now < T + 10 * MIN ? null : slowRun('r10', T + 10 * MIN, Math.min(now, T + 20 * MIN))), true],
    ['slow for twenty hours before', (now: number) => slowRun('r10', T - 20 * H, now), true],
    ['no other problem', () => null, false],
  ] as const) {
    const state: SymptomState = new Map();
    const inp = at(run8);
    const before = settle(inp, state, T, 240);
    assert.deepEqual([clustersOf(before), evidenceOf(before, 'first seen')], [{ 10: [7, 8] }, '≤1 min apart'], `${tag}: fixture guard`);
    const out = settle(inp, state, recovered, 60);
    assert.deepEqual([clustersOf(out), evidenceOf(out, 'first seen')], stays ? [{ 10: [7, 8] }, '≤1 min apart'] : [{}, undefined], tag);
  }
});

test('EDGE-CLUSTER: a member that read 100k for a while and is slow again counts at once, whenever that began, for a day after it last counted; not after (v0.82.2 review)', () => {
  // Hit together at T and read every two hours, #7 at T, #8 an hour later. A
  // failing repeater still lets frames through at 100k. One of #8 thirteen
  // hours in, or two ten minutes apart, which end its slow stretch, and the
  // card was gone for as long as both stayed slow: #8 had gone slow hours
  // after #7.
  const every2h = (first: number, rates: Record<number, number> = {}): [number, number][] => [[-60, 100], ...Array.from({ length: 20 }, (_, i) => [first + i * 120, rates[i] ?? 40] as [number, number])];
  const watch = (eight: [number, number][], hours = 24, seven = every2h(0)) => {
    const state: SymptomState = new Map();
    const at = (now: number): Record<number, SlowNode> => ({ 7: { via: [10], run: runOf(seven, now) }, 8: { via: [10], run: runOf(eight, now) } });
    const seen = changes(0, hours * 60, at, state);
    return [seen, evidenceOf(slowTick(T + hours * H, at(T + hours * H), state), 'first seen')];
  };
  const until = [[0, {}], [185, { 10: [7, 8] }, 180], [780, {}]];
  const again = [1025, { 10: [7, 8] }, 1020];
  assert.deepEqual(watch(every2h(60, { 6: 100 })), [[...until, again], '≤60 min apart'], 'shown again a dwell after its second slow reading since');
  const twice = [...every2h(60, { 6: 100 }), [790, 100] as [number, number]].sort((a, b) => a[0] - b[0]);
  assert.deepEqual(watch(twice), [[...until, again], '≤60 min apart'], 'its slow stretch begun anew at 15 h');
  // The same with #7 a door sensor, used at T and not since: its silence takes nothing from that.
  const door: [number, number][] = [[-60, 100], [0, 40], [1, 40]];
  for (const eight of [every2h(60, { 6: 100 }), twice]) assert.deepEqual(watch(eight, 24, door), [[...until, again], '≤60 min apart'], '#7 silent since');
  assert.equal(SHARED_FAULT_MS, 24 * H, 'a day');
  // It last counted at 779 min. Slow twice more at the last minute that leaves the card its five to arm, and a minute later.
  const day = 779 + SHARED_FAULT_MS / MIN;
  const late = (m: number): [number, number][] => [...every2h(60).filter(([x]) => x < 780), [780, 100], [790, 100], [m - 1, 40], [m, 40]];
  assert.deepEqual(watch(late(day - 5), 38), [[...until, [day, { 10: [7, 8] }, day - 5]], '≤60 min apart']);
  assert.deepEqual(watch(late(day - 4), 38), [until, undefined]);
});

test('EDGE-CLUSTER: a part in one repeater\'s fault is none in another\'s (v0.82.2 review)', () => {
  // #7 and #8 were in #10's cluster. Both are on #11 later and slow there, #7 from T+6 h on and #8 from T+9 h on: nothing links those two.
  const moved = (hour: number) => (now: number): SlowNode => (now < T + hour * H ? { via: [10], run: slowRun('r10', T, now) } : { via: [11], run: slowRun('r11', T + hour * H, now) });
  const state: SymptomState = new Map();
  assert.deepEqual(changes(0, 12 * 60, (now) => ({ 7: moved(6)(now), 8: moved(9)(now) }), state), [[0, {}], [5, { 10: [7, 8] }, 0], [360, {}]]);
  assert.deepEqual([...state.shared!.keys()], ['7:10', '8:10']);
});

test('EDGE-CLUSTER: "first seen" is the closer of two: how far apart the problems of now began, and the ones the devices were first linked by (v0.82.2 review)', () => {
  // #7 and #8 slow through #10 from T to T+4 h. The repeater fails again at
  // 20 h, and it is #8 and #9 this time. Dated by the first fault, #8 read as
  // slow twenty hours before #9. It has lost replies since 10 h as well, a
  // problem of its own: not the one that links it.
  const during = (spans: [number, number][]) => (now: number): RateRun | null => { const x = spans.find(([a, b]) => now >= T + a * MIN && now < T + b * MIN); return x ? slowRun('r10', T + x[0] * MIN, now) : null; };
  const play = (runs: Record<number, (now: number) => RateRun | null>, to: number, losing = Infinity): unknown[] => {
    const state: SymptomState = new Map();
    const seen: unknown[] = [];
    for (let m = 0; m <= to; m++) {
      const now = T + m * MIN;
      const out = slowTick(now, Object.fromEntries(Object.entries(runs).map(([i, run]) => [i, { via: [10], run: run(now) }])), state, { recent: m < losing ? new Map() : new Map([[8, window(now, 12, { ...BAD, routeKey: 'r10' })]]) });
      const told = [clustersOf(out), evidenceOf(out, 'first seen')];
      if (JSON.stringify((seen.at(-1) as unknown[] | undefined)?.slice(1)) !== JSON.stringify(told)) seen.push([m, ...told]);
    }
    return seen;
  };
  const first = [[0, {}, undefined], [7, { 10: [7, 8] }, '≤2 min apart'], [240, {}, undefined]];
  assert.deepEqual(play({ 7: during([[0, 240]]), 8: during([[2, 240], [1200, 1e6]]), 9: during([[1204, 1e6]]) }, 1220, 600), [...first, [1209, { 10: [8, 9] }, '≤4 min apart']]);
  // #7 and #8 each slow again, twelve hours apart: only the first fault links them, and the figure is of that one.
  assert.deepEqual(play({ 7: during([[0, 240], [480, 1e6]]), 8: during([[2, 240], [1200, 1e6]]) }, 1220), [...first, [1205, { 10: [7, 8] }, '≤2 min apart']]);
  // Linked through #9, theirs were 280 min apart. #8 is slow 200 min after #7 the next time, no link, and loses replies too 30 min later: it is dated by the first of the two.
  assert.deepEqual(play({ 7: during([[0, 400], [1000, 1e6]]), 8: during([[280, 400], [1200, 1e6]]), 9: during([[140, 400]]) }, 1260, 1230),
    [[0, {}, undefined], [145, { 10: [7, 9] }, '≤140 min apart'], [280, { 10: [7, 8, 9] }, '≤280 min apart'], [400, {}, undefined], [1205, { 10: [7, 8] }, '≤200 min apart']]);
});

test('EDGE-CLUSTER: a problem back within the span has not ended: a device whose losses hover about the limit is dated from their beginning (v0.82.2 review)', () => {
  // #7 is slow from T on. #8 loses replies for three minutes from T on, too
  // short for a card, and again after a lull; a loss rate about its limit
  // crosses it many times an hour. Dated by the tick it crossed it last, it
  // began with nothing.
  const at = (now: number, bad: boolean) => ({ ...input({ now, nodes: [node(1), node(10, { stats: st([]) }), node(7, { stats: st([10]) }), node(8, { stats: st([10]) })],
    recent: new Map([[10, window(now, 12, OK)], [7, window(now, 12, { ...OK, routeKey: 'r10' })], [8, window(now, 12, bad ? BAD : OK)]]) }), rateRun: (id: number) => (id === 7 ? slowRun('r10', T, now) : null) });
  for (const [lull, want] of [[SPAN, { 10: [7, 8] }], [SPAN + 1, {}]] as const) {
    const state: SymptomState = new Map();
    assert.deepEqual(clustersOf(settle((now) => at(now, true), state, T, 3)), {}, 'fixture guard: not shown before');
    const back = T + 3 * MIN + lull;
    for (const t of [T + 4 * MIN, back - 1]) assert.deepEqual([clustersOf(detectSymptoms(at(t, false), state)), state.has('10:edge-cluster')], [{}, false], 'fixture guard: ended in the lull');
    assert.deepEqual(clustersOf(settle((now) => at(now, true), state, back, 5)), want, `a lull of ${lull} ms`);
  }
  // chronic-return-path keeps its dwell through windows with too little traffic
  // to judge, as it counts days: the device is not dated by that.
  const none = baselineStub({ timeout: { rate: 0, trials: 0, ready: false, days: 0 } });
  const burst = (now: number, slow7: number, per: Partial<EvidenceSample>) => ({ ...input({ now, baselines: none, nodes: [node(1), node(10, { stats: st([]) }), node(7, { stats: st([10]) }), node(8, { stats: st([10]) })],
    recent: new Map([[10, window(now, 12, OK)], [7, window(now, 12, { ...OK, routeKey: 'r10' })], [8, window(now, 12, per)]]) }), rateRun: (id: number) => (id === 7 && now >= slow7 ? slowRun('r10', slow7, now) : null) });
  const state: SymptomState = new Map();
  settle((now) => burst(now, T + 6 * H, BAD), state, T, 10);
  settle((now) => burst(now, T + 6 * H, { dTx: 0, dTimeout: 0 }), state, T + 11 * MIN, 348);
  assert.equal(state.get('8:chronic-return-path')?.since, T, 'fixture guard: its dwell goes on');
  assert.deepEqual(clustersOf(settle((now) => burst(now, T + 6 * H, BAD), state, T + 6 * H, 6)), { 10: [7, 8] });
});

test('EDGE-CLUSTER: the span is the configured sweep and the margin, and the default sweep with the sweep off (v0.82.2)', () => {
  const pair = (apart: number) => (now: number) => ({ 7: { via: [10], run: slowRun('r10', T, now) }, 8: { via: [10], run: slowRun('r10', T + apart, now) } });
  for (const [sweepMs, span] of [[undefined, SPAN], [0, SPAN], [30 * MIN, 60 * MIN], [360 * MIN, 390 * MIN]] as const) {
    const over = sweepMs == null ? {} : { sweepMs };
    assert.deepEqual(clustersOf(slowSettle(T + 400 * MIN, 5, pair(span), new Map(), over)), { 10: [7, 8] }, `sweep ${sweepMs}: ${span / MIN} min apart`);
    assert.deepEqual(clustersOf(slowSettle(T + 400 * MIN, 5, pair(span + 1), new Map(), over)), {}, `sweep ${sweepMs}: a millisecond more`);
  }
});

test('EDGE-CLUSTER: a slow run whose start is not known (loaded from an older file) counts toward no cluster (v0.82.2)', () => {
  const out = slowSettle(T, 6, (now) => ({ 7: { via: [10], run: slowRun('r10', null, now) }, 8: { via: [10], run: slowRun('r10', now - MIN, now) } }), new Map());
  assert.deepEqual([clustersOf(out), ownSlow(out)], [{}, [7, 8]]);
  const both = slowSettle(T, 6, (now) => ({ 7: { via: [10], run: slowRun('r10', null, now) }, 8: { via: [10], run: slowRun('r10', null, now) } }), new Map());
  assert.deepEqual([clustersOf(both), ownSlow(both)], [{}, [7, 8]], 'two of them are no pair');
});

test('EDGE-CLUSTER: a device is in it when its problem began within the span of any other\'s on the repeater, and none takes another\'s place; one alone keeps its own card (v0.82.2)', () => {
  const run = (hours: Record<number, number>) => {
    const out = slowSettle(T + 30 * H, 6, (now) => Object.fromEntries(Object.entries(hours).map(([i, h]) => [i, { via: [10], run: slowRun('r10', T + h * H, now) }])), new Map());
    return [clustersOf(out)[10], ownSlow(out), evidenceOf(out, 'first seen')];
  };
  assert.deepEqual(run({ 21: 0, 22: 2, 23: 4 }), [[21, 22, 23], [], '≤240 min apart'], 'each within 2.5 h of another');
  assert.deepEqual(run({ 21: 0, 22: 3, 23: 6 }), [undefined, [21, 22, 23], undefined], 'none is');
  assert.deepEqual(run({ 21: 4, 22: 0, 23: 2, 24: 9 }), [[21, 22, 23], [24], '≤240 min apart'], 'whatever the ids');
  assert.deepEqual(run({ 21: 0, 22: 2, 23: 5, 24: 7 }), [[21, 22, 23, 24], [], '≤420 min apart'], 'two pairs three hours apart: the one card of the repeater');
  // The figure: from the first start to the last, rounded up, a minute at the least, in hours from ten on.
  const figure = (min: number) => run(Object.fromEntries([...Array.from({ length: 1 + Math.floor(min / 150) }, (_, i) => [21 + i, i * 2.5]), [40, min / 60]]))[2];
  assert.deepEqual([0, 12, 12 + 1 / 60_000, 599, 600, 600 + 1 / 60_000].map(figure), ['≤1 min apart', '≤12 min apart', '≤13 min apart', '≤599 min apart', '≤10 h apart', '≤11 h apart']);
});

test('EDGE-CLUSTER: a member is listed by id and counted by its first problem that began with another device\'s, before a later one and one of long before (v0.82.2)', () => {
  // The roster lists #9 before #7.
  const at = (runs: Record<number, (now: number) => RateRun | null>, bad: (now: number) => number[]) => (now: number): DetectInput => ({
    ...input({ now, nodes: [node(1), node(10, { stats: st([]) }), node(9, { stats: st([10]) }), node(7, { stats: st([10]) })],
      recent: new Map([[10, window(now, 12, OK)], ...[9, 7].map((i) => [i, window(now, 12, { ...(bad(now).includes(i) ? BAD : OK), routeKey: 'r10' })] as [number, EvidenceSample[]])]) }),
    rateRun: (id) => runs[id]?.(now) ?? null });
  const from = (t0: number) => (now: number) => (now < t0 ? null : slowRun('r10', t0, now));
  const told = (out: Symptom[]) => [clustersOf(out), evidenceOf(out, 'first seen')];
  // #7 slow from T and losing replies as well from T+5 min, #9 slow from T+10 min.
  assert.deepEqual(told(settle(at({ 7: from(T), 9: from(T + 10 * MIN) }, (now) => (now < T + 5 * MIN ? [] : [7])), new Map(), T, 20)), [{ 10: [7, 9] }, '≤10 min apart']);
  // #7 has lost replies for a day when it goes slow, an hour before #9.
  assert.deepEqual(told(settle(at({ 7: from(T + 24 * H), 9: from(T + 25 * H) }, () => [7]), new Map(), T, 25 * 60 + 10)), [{ 10: [7, 9] }, '≤60 min apart']);
});

test('EDGE-CLUSTER: a device that has long lost replies about as often as is normal for it is counted by when it got much worse (v0.82.2)', () => {
  // 16 % of #7's replies are lost from T on, over the limit for any device and
  // under three times its own 10 %. At 6 h it is 40 %, and #8 goes slow at 7 h.
  const own = baselineStub({ timeout: { rate: 0.1, trials: 5000, ready: true, days: 14 } });
  const at = (worse: number) => (now: number): DetectInput => ({
    ...input({ now, baselines: own, nodes: [node(1), node(10, { stats: st([]) }), node(7, { stats: st([10]) }), node(8, { stats: st([10]) })],
      recent: new Map([[10, window(now, 12, OK)], [7, window(now, 12, { ...OK, dTx: 100, dTimeout: now < worse ? 16 : 40 })], [8, window(now, 12, { ...OK, routeKey: 'r10' })]]) }),
    rateRun: (id) => (id === 8 && now >= T + 7 * H ? slowRun('r10', T + 7 * H, now) : null) });
  const out = settle(at(T + 6 * H), new Map(), T, 7 * 60 + 10);
  assert.deepEqual([clustersOf(out), evidenceOf(out, 'first seen')], [{ 10: [7, 8] }, '≤60 min apart']);
  assert.deepEqual(clustersOf(settle(at(Infinity), new Map(), T, 7 * 60 + 10)), {}, 'no worse: it began seven hours before');
});

test('EDGE-CLUSTER: a later and larger failure on the repeater joins the card and leaves it; the pair it was raised for stays, its silent member too (v0.82.2 review)', () => {
  const late = (now: number): Record<number, SlowNode> => Object.fromEntries([21, 22, 23].map((i) => [i, { via: [10], run: now >= T + 6 * H && now < T + 8 * H ? slowRun('r10', T + 6 * H, now) : null }]));
  assert.deepEqual(changes(11, 9 * 60, (now) => ({ ...quiet(now), ...late(now) }), shownQuiet()), [[11, { 10: [7, 8] }, 5], [360, { 10: [7, 8, 21, 22, 23] }, 5], [480, { 10: [7, 8] }, 5]]);
});

test('EDGE-CLUSTER: the device that links two others recovers: they stay, each still with the problem it was in the cluster by (v0.82.2)', () => {
  // Slow from 0, 2 and 4 h: #22 is within the span of both, they are not of each other.
  const at = (now: number): Record<number, SlowNode> => Object.fromEntries([[21, 0, 99], [22, 2, 6], [23, 4, 99]].map(([i, from, to]) => [i, { via: [10], run: now >= T + from * H && now < T + to * H ? slowRun('r10', T + from * H, now) : null }]));
  const state: SymptomState = new Map();
  assert.deepEqual(changes(0, 8 * 60, at, state), [[0, {}], [125, { 10: [21, 22] }, 120], [240, { 10: [21, 22, 23] }, 120], [360, { 10: [21, 23] }, 120]]);
  assert.equal(evidenceOf(slowTick(T + 8 * H, at(T + 8 * H), state), 'first seen'), '≤240 min apart');
});

test('EDGE-CLUSTER: a cluster claims its members and nobody else; the rest are judged on their own starts, and one of them is no cluster (v0.82.2)', () => {
  const run = (nodes: Record<number, [via: number[], hour: number]>) => {
    const out = slowSettle(T + 6 * H, 6, (now) => Object.fromEntries(Object.entries(nodes).map(([i, [via, h]]) => [i, { via, run: slowRun(`r${via.join('-')}`, T + h * H, now) }])), new Map());
    return [clustersOf(out), ownSlow(out)];
  };
  // #22 links #21 to #23 through #10. Four more went slow with it through #11, which claims it.
  const five = { 22: [[10, 11], 2], 30: [[11], 2], 31: [[11], 2], 32: [[11], 2], 33: [[11], 2] } as Record<number, [number[], number]>;
  assert.deepEqual(run({ 21: [[10], 0], 23: [[10], 4], 24: [[10], 5], ...five }), [{ 10: [23, 24], 11: [22, 30, 31, 32, 33] }, [21]]);
  assert.deepEqual(run({ 21: [[10], 0], 23: [[10], 4], ...five }), [{ 11: [22, 30, 31, 32, 33] }, [21, 23]]);
  // #23 routes through #10 as well, whose pair went slow five hours before it: it is #11's.
  assert.deepEqual(run({ 21: [[10], 0], 22: [[10], 0], 23: [[10, 11], 5], 24: [[11], 5] }), [{ 10: [21, 22], 11: [23, 24] }, []]);
  assert.deepEqual(run({ 6: [[10], 0], 7: [[10, 11], 0], 8: [[10, 11], 0], 9: [[11], 0] }), [{ 10: [6, 7, 8] }, [9]], 'one left after the claim');
});

test('EDGE-CLUSTER: of two the same size a shown one keeps its members, then the lower repeater has them; a member a larger one had claimed is back when that is over (v0.82.2 review)', () => {
  // #7 routes through #10 and #11. #11's card is up for it and #8, silent since, when #6 goes slow through #10.
  const tie = (now: number): Record<number, SlowNode> => ({ 6: { via: [10], run: now < T + H ? null : slowRun('r10', T + H, now) }, 7: { via: [10, 11], run: slowRun('r10-11', T, now) }, 8: { via: [11], run: slowRun('r11', T, T + 5 * MIN) } });
  assert.deepEqual(changes(0, 5 * 60, tie, new Map()), [[0, {}], [5, { 11: [7, 8] }, 0]]);
  assert.deepEqual(clustersOf(slowSettle(T + 2 * H, 6, tie, new Map())), { 10: [6, 7] }, 'neither shown');
  // #8, silent, routes through both; from 2 h to 4 h three more are slow through #11.
  const big = (now: number): Record<number, SlowNode> => ({ 7: { via: [10], run: slowRun('r10', T, now) }, 9: { via: [10], run: slowRun('r10', T, now) }, 8: { via: [10, 11], run: slowRun('r10-11', T + MIN, T + 5 * MIN) },
    ...Object.fromEntries([30, 31, 32].map((i) => [i, { via: [11], run: now >= T + 2 * H && now < T + 4 * H ? slowRun('r11', T + 2 * H, now) : null }])) });
  assert.deepEqual(changes(5, 6 * 60, big, new Map()), [[5, {}], [10, { 10: [7, 8, 9] }, 5], [120, { 10: [7, 9] }, 5], [125, { 10: [7, 9], 11: [8, 30, 31, 32] }, 5], [240, { 10: [7, 8, 9] }, 5]]);
});

test('EDGE-CLUSTER: every kind that marks a device degrading is dated by its own start: an hour apart is together, three hours is not (v0.82.2)', () => {
  // A device can carry two problems: the one that began with the others' counts.
  // Over 15 % with no baseline to compare it with, a timeout rate marks the
  // device degrading and shows no card of its own for two days.
  const kinds: Record<string, Partial<EvidenceSample>> = {
    'dead-flap': { dFlaps: 1 }, 'route-churn': { dRouteChanges: 1 }, 's2-desync': { dS2Resync: 2 }, 'return-path-degraded': { dTimeout: 12 },
    'chronic-return-path': { dTimeout: 20 },
  };
  for (const [kind, per] of Object.entries(kinds)) for (const [apart, together] of [[60, true], [180, false]] as const) {
    const state: SymptomState = new Map();
    const bad = (now: number, from: number) => window(now, 35, OK).map((s) => (s.t >= from ? { ...s, ...per } : s));
    let out: Symptom[] = [];
    for (let m = 0; m <= apart + 40; m++) {
      const now = T + m * MIN;
      out = detectSymptoms(input({ now, nodes: [node(1), node(10, { stats: st([]) }), node(6, { stats: st([10]) }), node(7, { stats: st([10]) })],
        ...(kind === 'chronic-return-path' ? { baselines: baselineStub({ timeout: { rate: 0, trials: 0, ready: false, days: 0 } }) } : {}),
        recent: new Map([[10, window(now, 12, OK)], [6, bad(now, T)], [7, bad(now, T + apart * MIN)]]) }), state);
    }
    if (kind === 'chronic-return-path') assert.deepEqual(out.filter((s) => s.nodeId === 6 || s.nodeId === 7), [], `${kind}: fixture guard, no card of their own`);
    else assert.deepEqual(out.filter((s) => s.kind === kind).map((s) => s.nodeId).sort(), [6, 7], `${kind}: fixture guard, both show it`);
    assert.deepEqual(clustersOf(out), together ? { 10: [6, 7] } : {}, `${kind}: ${apart} min apart`);
  }
  // weak-signal is judged on a direct route alone: it never marks a device
  // behind a repeater, only the repeater, which then heads no cluster.
  const weak = settle((now) => input({ now, nodes: [node(1), node(10, { stats: st([]) }), node(6, { stats: st([10]) }), node(7, { stats: st([10]) })],
    recent: new Map([[10, window(now, 35, { ...OK, rssi: -94, dTx: 1, dTimeout: 1 })], [6, window(now, 35, BAD)], [7, window(now, 35, BAD)]]) }), new Map(), T, 8);
  assert.deepEqual([clustersOf(weak), weak.filter((s) => s.nodeId === 10).map((s) => s.kind)], [{}, ['weak-signal']]);
});

test('EDGE-CLUSTER: the card says how far apart the problems were first seen and how the other devices on the repeater do, and claims nothing about the rest of the mesh (v0.82.2)', () => {
  const run = (rest: Record<number, SlowNode>) => slowSettle(T, 6, (now) => ({ 7: { via: [10], run: slowRun('r10', T - 12 * MIN, now) }, 8: { via: [10], run: slowRun('r10', T - 50_000, now) }, ...rest }), new Map());
  const alone = run({ 20: { via: [11] }, 21: { via: [] }, 22: { via: null } });
  const card = alone.find((s) => s.kind === 'edge-cluster')!;
  assert.deepEqual(card.evidence, [
    { label: 'first seen', value: '≤12 min apart' },
  ], 'nobody else on it: nothing about others');
  assert.equal(card.narrative, '2 nodes that all route through repeater #10 (H10) are degrading together, and that repeater itself is not flagged — the shared dependency (its link, power, or placement) is the likely common cause, not each node individually. Check that repeater before touching the downstream devices.');
  // #20 and #21 do well on it, #22 went slow a day ago, #23 is Dead; #24 has not been heard within the span, #25 is on another route.
  const old = slowRun('r10', T - 24 * 60 * MIN, T);
  const end = T + 6 * MIN;
  const others = run({ 20: { via: [10] }, 21: { via: [10, 11], seen: end - SPAN }, 22: { via: [10], run: old }, 23: { via: [10], status: NodeStatus.Dead }, 24: { via: [10], seen: end - SPAN - 1 }, 25: { via: [11] } });
  assert.deepEqual(clustersOf(others), { 10: [7, 8] });
  assert.equal(evidenceOf(others, 'others on it'), '2 of 4 not degrading');
  // One by one: a sleeping device, the second hop, one heard within the configured span; not one never heard, nor one that was on it before.
  const one = (n: SlowNode, over: Partial<Fixture> = {}) => evidenceOf(slowSettle(T, 6, (now) => ({ 7: { via: [10], run: slowRun('r10', T, now) }, 8: { via: [10], run: slowRun('r10', T, now) }, 20: n }), new Map(), over), 'others on it');
  const does = '1 of 1 not degrading';
  assert.deepEqual([one({ via: [10], status: NodeStatus.Asleep }), one({ via: [12, 10] }), one({ via: [10], seen: T - 200 * MIN }, { sweepMs: 360 * MIN }), one({ via: [10], seen: null }), one({ via: [11], was: [10] })], [does, does, does, undefined, undefined]);
});

test('EDGE-CLUSTER: a neighbour with a card of its own is not counted as doing well, though its kind marks no device degrading; a flooding one and the head of another cluster are (v0.82.2 review)', () => {
  // The row read "2 of 2 not degrading" above the missed-replies card of one of the two.
  const HB = 1_800_000;
  const b0 = Math.floor(T / HB) * HB;
  const missing: CoarseBucket[] = Array.from({ length: 18 }, (_, k) => 17 - k).map((i) => ({ t0: b0 - (1 + 2 * i) * HB, n: 180, freshN: 180, invalidW: 0, dTx: 4, dTimeout: i < 12 ? 3 : 2, dDropTx: 0, dRx: 1,
    flaps: 0, routeChanges: 0, s2: 0, s2N: 0, rssiN: 0, rssiSum: 0, rssiMin: null, rssiMax: null, rttN: 0, rttSum: 0, rateMin: null }));
  const pair = (now: number): Record<number, SlowNode> => ({ 7: { via: [10], run: slowRun('r10', T, now) }, 8: { via: [10], run: slowRun('r10', T, now) } });
  const run = (rest: (now: number) => Record<number, SlowNode>, over: (now: number) => Partial<Fixture>, own: [number, string][]) => {
    const state: SymptomState = new Map();
    let out: Symptom[] = [];
    for (let m = 0; m <= 12; m++) out = slowTick(T + m * MIN, { ...pair(T + m * MIN), ...rest(T + m * MIN) }, state, over(T + m * MIN));
    assert.deepEqual(out.find((s) => s.nodeId === 10 && s.kind === 'edge-cluster')?.members, [7, 8], 'fixture guard');
    assert.deepEqual(out.filter((s) => s.nodeId != null && ![7, 8, 10].includes(s.nodeId) && s.subsumedBy == null).map((s) => [s.nodeId, s.kind]), own, 'fixture guard: the cards beside it');
    return out.find((s) => s.nodeId === 10 && s.kind === 'edge-cluster')!.evidence.find((e) => e.label === 'others on it')?.value;
  };
  const fine: SlowNode = { via: [10] };
  assert.equal(run(() => ({ 20: fine, 21: fine }), (now) => ({ recent: new Map([[20, window(now, 12, OK)]]), coarse: { 20: missing } }), [[20, 'missed-replies']]), '1 of 2 not degrading');
  // Raised Dead, and since then nothing known of it: its card is kept.
  assert.equal(run((now) => ({ 20: { via: [10], status: now < T + 6 * MIN ? NodeStatus.Dead : NodeStatus.Unknown }, 21: fine }), () => ({}), [[20, 'node-down']]), '1 of 2 not degrading');
  assert.equal(run(() => ({ 20: fine, 21: fine }), (now) => ({ recent: new Map([[20, window(now, 12, { ...OK, dRx: 600 })], ...[7, 8, 21].map((i) => [i, window(now, 12, OK)] as [number, EvidenceSample[]])]) }), [[20, 'chatty-device']]), '2 of 2 not degrading');
  // The larger cluster's card is written first: #20's after this one, then before it.
  for (const behind of [[30, 31], [30, 31, 32]]) {
    assert.equal(run((now) => ({ 20: fine, 21: fine, ...Object.fromEntries(behind.map((i) => [i, { via: [20], run: slowRun('r20', T, now) }])) }), () => ({}), [[20, 'edge-cluster']]), '2 of 2 not degrading');
  }
  // Dead for a minute, or slow since the day before and read so for a minute: no card yet, and not doing well either.
  assert.equal(run((now) => ({ 20: { via: [10], status: now < T + 11 * MIN ? NodeStatus.Alive : NodeStatus.Dead }, 21: fine }), () => ({}), []), '1 of 2 not degrading');
  assert.equal(run((now) => ({ 20: { via: [10], run: now < T + 11 * MIN ? null : slowRun('r10', T - 24 * H, now) }, 21: fine }), () => ({}), []), '1 of 2 not degrading');
});

test('EDGE-CLUSTER: a device that was on the card within the span is not among the others that do well (v0.82.2 review)', () => {
  // With some frames getting through, a device comes and goes, and read as one that does well each time it was off. #9 recovers an hour in; #20 has been well throughout.
  // #21 was on #11's card, and is on #10 and well from 70 min on. #10's card ends at 80 min, its head slow for five, and is raised again.
  const at = (now: number): Record<number, SlowNode> => ({
    7: { via: [10], run: slowRun('r10', T, now) }, 8: { via: [10], run: slowRun('r10', T, now) }, 9: { via: [10], run: now < T + H ? slowRun('r10', T, now) : null }, 20: { via: [10] },
    10: { via: [], run: now >= T + 80 * MIN && now < T + 85 * MIN ? slowRun('direct', T + 80 * MIN, now) : null },
    21: now < T + 70 * MIN ? { via: [11], run: slowRun('r11', T, now) } : { via: [10] }, 22: { via: [11], run: slowRun('r11', T, now) },
  });
  const state: SymptomState = new Map();
  const seen: unknown[] = [];
  for (let m = 0; m <= 240; m++) {
    const out = slowTick(T + m * MIN, at(T + m * MIN), state, {}, [11]);
    if (m === 60) assert.deepEqual(clustersOf(out)[11], [21, 22], 'fixture guard: #21 was on a card');
    const told = [clustersOf(out)[10], out.find((s) => s.kind === 'edge-cluster' && s.nodeId === 10)?.evidence.find((e) => e.label === 'others on it')?.value];
    if (JSON.stringify((seen.at(-1) as unknown[] | undefined)?.slice(1)) !== JSON.stringify(told)) seen.push([m, ...told]);
  }
  // It last counted at 59 min: left out up to the span after that.
  assert.deepEqual(seen, [[0, undefined, undefined], [5, [7, 8, 9], '1 of 1 not degrading'], [60, [7, 8], '1 of 1 not degrading'], [70, [7, 8], '2 of 2 not degrading'],
    [80, undefined, undefined], [90, [7, 8], '2 of 2 not degrading'], [59 + SPAN / MIN + 1, [7, 8], '3 of 3 not degrading']]);
});

test('EDGE-CLUSTER: both facts of the evidence row fit an 80-column card, at a six-hour sweep and two-digit counts (v0.82.2)', () => {
  // Behind `shared repeater …` and `degraded downstream …`, which repeat the
  // header and the narrative, an 80-column card shed them both.
  const at = (now: number): Record<number, SlowNode> => ({
    7: { via: [66], run: slowRun('r66', T, now) }, 8: { via: [66], run: slowRun('r66', T + 390 * MIN, now) }, 9: { via: [66], run: slowRun('r66', T - 24 * 60 * MIN, now) },
    ...Object.fromEntries(Array.from({ length: 14 }, (_, i) => [20 + i, { via: [66] }])),
  });
  const card = slowSettle(T + 400 * MIN, 6, at, new Map(), { sweepMs: 360 * MIN }, [66]).find((s) => s.kind === 'edge-cluster')!;
  const row = `    measured  ${card.evidence.map((e) => `${e.label} ${e.value}`).join('  ·  ')}`;
  assert.equal(row, '    measured  first seen ≤390 min apart  ·  others on it 14 of 15 not degrading');
  assert.ok(row.length <= 80, `${row.length} columns`);
});

test('EDGE-CLUSTER: which devices counted in a shown cluster is carried over a restart of the add-on, so one that went slow long after the others counts at once; not one that left the network, nor through a repeater that did (v0.82.2 review)', () => {
  // #7 slow since T, #8 slow and silent since, #9 slow since six hours later: with no memory it is none of theirs.
  const three = (now: number): Record<number, SlowNode> => ({ ...quiet(now), 9: { via: [10], run: slowRun('r10', T + 6 * H, now) } });
  const restart = (carried: ReturnType<typeof sharedFaultCarry>, keep: (id: number) => boolean = () => true): [unknown, unknown] => {
    const state: SymptomState = new Map();
    seedSharedFaults(state, carried, keep);
    const out = slowSettle(T + 12 * H + MIN, 6, three, state);
    return [clustersOf(out), evidenceOf(out, 'first seen')];
  };
  const pair = [{ 10: [7, 8] }, '≤1 min apart'];
  assert.deepEqual(restart([]), pair, 'fixture guard: nothing carried');
  const state = shownQuiet();
  // #9 joins by its losses, an hour in, and has only its slow run later.
  const losing = (now: number) => slowTick(now, { ...quiet(now), 9: { via: [10] } }, state, { recent: new Map([[9, window(now, 12, { ...BAD, routeKey: 'r10' })]]) });
  assert.deepEqual(clustersOf(losing(T + H)), { 10: [7, 8, 9] }, 'fixture guard: joined');
  hourly(T + 2 * H, T + 12 * H, three, state);
  const saved = JSON.parse(JSON.stringify(sharedFaultCarry(state))) as ReturnType<typeof sharedFaultCarry>;
  assert.deepEqual(saved, [{ nodeId: 7, rep: 10, began: T, at: T + 12 * H }, { nodeId: 8, rep: 10, began: T + MIN, at: T + 12 * H }, { nodeId: 9, rep: 10, began: T + H, at: T + 12 * H }]);
  assert.deepEqual(restart(saved), [{ 10: [7, 8, 9] }, '≤60 min apart']);
  assert.deepEqual(restart(saved, (id) => id !== 9), pair, '#9 is not on the network now');
  assert.deepEqual(restart(saved, (id) => id !== 10), pair, 'nor is what was #10 then');
});

test('EDGE-CLUSTER: a device\'s part in a repeater\'s fault is over a day after it last counted, on a clock set back too, and when the device or the repeater is forgotten (v0.82.2 review)', () => {
  const pairs = (state: SymptomState) => [...state.shared!.keys()];
  const at = (t: number): SymptomState => {
    const state: SymptomState = new Map();
    seedSharedFaults(state, [{ nodeId: 7, rep: 10, began: T, at: t }], () => true);
    slowTick(T, {}, state);
    return state;
  };
  assert.deepEqual([-SHARED_FAULT_MS - 1, -SHARED_FAULT_MS, SHARED_FAULT_MS, SHARED_FAULT_MS + 1].map((d) => pairs(at(T + d))), [[], ['7:10'], ['7:10'], []]);
  const state: SymptomState = new Map();
  seedSharedFaults(state, [[7, 10], [10, 11], [70, 10], [7, 110], [70, 110], [8, 7]].map(([nodeId, rep]) => ({ nodeId, rep, began: T, at: T })), () => true);
  forgetNode(state, 10);
  assert.deepEqual(pairs(state), ['7:110', '70:110', '8:7']);
  forgetNode(state, 7);
  assert.deepEqual(pairs(state), ['70:110']);
  forgetNode(new Map(), 7); // before the first tick there is none
});

test('EDGE-CLUSTER: a silent member is kept while the cluster is held, under a controller event and with its head off the roster, and so is one that joined and fell silent meanwhile (v0.82.2 review)', () => {
  const since = (state: SymptomState) => state.get('10:edge-cluster')?.since;
  const card = (out: Symptom[]) => { const s = out.find((x) => x.kind === 'edge-cluster'); return [s?.members, s?.sinceMs]; };
  const nak = (now: number) => nakCtrl(now, 20);
  {
    const state = shownQuiet();
    const t = T + 12 * H;
    let out = hourly(T + H, t, quiet, state);
    for (let m = 1; m <= 20; m++) out = slowTick(t + m * MIN, quiet(t + m * MIN), state, nak(t + m * MIN));
    assert.deepEqual([out.filter((s) => s.nodeId == null).map((s) => s.kind), clustersOf(out), since(state), state.get('10:edge-cluster')?.held], [['controller-degraded'], {}, T + 5 * MIN, true], 'fixture guard: held');
    assert.deepEqual(card(slowTick(t + 21 * MIN, quiet(t + 21 * MIN), state)), [[7, 8], T + 5 * MIN]);
    for (let m = 22; m <= 25; m++) out = slowTick(t + m * MIN, quiet(t + m * MIN), state, {}, [11]);
    assert.deepEqual([clustersOf(out), since(state), state.get('10:edge-cluster')?.held], [{}, T + 5 * MIN, true], 'fixture guard: held without its head');
    assert.deepEqual(card(slowTick(t + 26 * MIN, quiet(t + 26 * MIN), state)), [[7, 8], T + 5 * MIN]);
  }
  // #9 goes slow an hour in, under the event, and is not heard again for the five hours it lasts.
  const state = shownQuiet();
  const three = (now: number): Record<number, SlowNode> => ({ ...quiet(now), 9: { via: [10], run: now < T + H ? null : slowRun('r10', T + H, T + H) } });
  for (let m = 11; m <= 360; m++) slowTick(T + m * MIN, three(T + m * MIN), state, nak(T + m * MIN));
  assert.equal(state.get('10:edge-cluster')?.held, true, 'fixture guard: held');
  assert.deepEqual(card(slowTick(T + 361 * MIN, three(T + 361 * MIN), state)), [[7, 8, 9], T + 5 * MIN]);
});

test('EDGE-CLUSTER: a slow member\'s failed-over send does not end a shown cluster: its run stays with the route it left, for five minutes off it and on its return (v0.82.2)', () => {
  // Through v0.82.1 the route change erased the run, so the device was no
  // longer degrading and the grace never applied to it: the only kind of
  // member the reference mesh has had.
  const S = 10_000;
  const mk = (seven: (now: number) => SlowNode) => (now: number): Record<number, SlowNode> => ({ 7: seven(now), 8: { via: [10], run: slowRun('r10', T, now) } });
  const on = (now: number): SlowNode => ({ via: [10], run: slowRun('r10', T, now) });
  const off = (via: number[] | null, at: number, over: Partial<RateRun> = {}): SlowNode =>
    ({ via, run: { routeKey: via == null || via.length === 0 ? 'direct' : `r${via.join('-')}`, sawHundred: true, belowTx: 0, firstBelowTxAt: null, lastBelowTxAt: null, rateKbps: 100, left: { run: slowRun('r10', T, at, over), at } } });
  const shown = (): SymptomState => {
    const state: SymptomState = new Map();
    assert.deepEqual(clustersOf(slowSettle(T, 5, mk(on), state)), { 10: [7, 8] }, 'fixture guard: shown');
    return state;
  };
  const T1 = T + 5 * MIN;
  const slowThere = { sawHundred: false, belowTx: 1, firstBelowTxAt: T1, lastBelowTxAt: T1, rateKbps: 40 };
  // The route it took may run through the head too (review), and the roster may
  // be a poll behind the reading that says so.
  const visits: [tag: string, away: SlowNode, onHead: boolean][] = [
    ['over #11', off([11], T1), false], ['direct', off([], T1), false],
    // The run moves at the first reading off the route: with no route to read, it has not.
    ['no route', { via: null, run: slowRun('r10', T, T1) }, false],
    ['over #10 and #11', off([10, 11], T1), true], ['over #11 and #10, slow', { via: [11, 10], run: { ...off([11, 10], T1).run!, ...slowThere } }, true],
    ['over #11, the roster behind', { ...off([11], T1), via: [10] }, true],
  ];
  for (const [tag, away, onHead] of visits) {
    const state = shown();
    for (let t = S; t < DWELL_MS; t += S) {
      const out = slowTick(T1 + t, mk(() => away)(T1 + t), state);
      assert.deepEqual([clustersOf(out), ownSlow(out)], [{ 10: [7, 8] }, []], `${tag} +${t / 1000} s`);
      assert.match(out.find((s) => s.kind === 'edge-cluster')!.narrative, onHead ? /^2 nodes that all route through repeater #10 \(H10\) are degrading together,/
        : /^2 nodes \(1 not seen on it now\) that route through repeater #10 \(H10\) are degrading together,/);
    }
    const gone = slowTick(T1 + DWELL_MS, mk(() => away)(T1 + DWELL_MS), state);
    assert.deepEqual([clustersOf(gone), ownSlow(gone)], [{}, [8]], `${tag}: five minutes off, it is gone`);
  }
  // A send its nonce report cut short is no reading: the route is another one through the head, the run is still that of the route before, and so is the device's.
  {
    const state = shown();
    const cut = mk(() => ({ via: [10, 11], run: slowRun('r10', T, T1) }));
    for (let t = S; t < 12 * H; t += 4 * MIN) assert.deepEqual(clustersOf(slowTick(T1 + t, cut(T1 + t), state)), { 10: [7, 8] }, `+${t / MIN} min`);
  }
  // Nobody joins by the route it left: that is for a member of a shown cluster.
  assert.deepEqual(clustersOf(slowSettle(T1, 8, (now) => mk(() => off([10, 11], now - S))(now), new Map())), {});
  // Back within the five minutes, and slow there still: nothing has moved.
  {
    const state = shown();
    slowTick(T1 + S, mk(() => off([11], T1))(T1 + S), state);
    const back = slowTick(T1 + 2 * S, mk(on)(T1 + 2 * S), state).find((s) => s.kind === 'edge-cluster');
    assert.deepEqual([back?.members, back?.sinceMs], [[7, 8], T]);
    assert.match(back!.narrative, /^2 nodes that all route through/);
  }
  // A full-speed reading on the head's own route is a recovery, at once: on it, or just before it left.
  {
    const state = shown();
    assert.deepEqual(clustersOf(slowTick(T1 + S, mk(() => ({ via: [10], run: slowRun('r10', null, 0, { belowTx: 0, lastBelowTxAt: null, rateKbps: 100 }) }))(T1 + S), state)), {});
    const left = shown();
    assert.deepEqual(clustersOf(slowTick(T1 + S, mk(() => off([11], T1, { belowTx: 0, firstBelowTxAt: null, lastBelowTxAt: null, rateKbps: 100 }))(T1 + S), left)), {});
  }
  // It had recovered and read slow once more before it left: one slow reading is no slow run.
  {
    const state = shown();
    assert.deepEqual(clustersOf(slowTick(T1 + S, mk(() => off([11], T1, { belowTx: 1, firstBelowTxAt: T1 - S, lastBelowTxAt: T1 - S }))(T1 + S), state)), {});
  }
  // The run it left was on another route than the head's: nothing says it is slow through the head.
  {
    const state = shown();
    const twice = { ...off([11], T1), run: { ...off([11], T1).run!, left: { run: slowRun('r110', T, T1), at: T1 } } };
    assert.deepEqual(clustersOf(slowTick(T1 + S, mk(() => twice)(T1 + S), state)), {});
  }
  // Slow on the route it visits, at full speed on the one it left: not the head's trouble.
  {
    const state = shown();
    const good = { ...slowRun('r10', null, 0), belowTx: 0, lastBelowTxAt: null, rateKbps: 100 };
    const out = slowTick(T1 + S, mk((now) => ({ via: [11], run: slowRun('r11', T, now, { left: { run: good, at: T1 } }) }))(T1 + S), state);
    assert.deepEqual([clustersOf(out), out.some((s) => s.kind === 'rate-fallback' && s.nodeId === 7)], [{}, true]);
  }
  // On the head, the slow run of a route it left earlier does not date it: #7 went slow through #10 three hours after #8.
  {
    const late = (now: number): SlowNode => ({ via: [10], run: slowRun('r10', T + 180 * MIN, now, { left: { run: slowRun('r11', T, T + 179 * MIN), at: T + 180 * MIN } }) });
    assert.deepEqual(clustersOf(slowSettle(T + 190 * MIN, 6, mk(late), new Map())), {});
  }
  // It went slow hours after the other member: in the cluster already, it is held to no start, off the head either.
  {
    const state: SymptomState = new Map();
    const pair = (now: number, away: boolean): Record<number, SlowNode> => ({ 7: away ? off([11], T1, { firstBelowTxAt: T + 1 }) : on(now), 8: { via: [10], run: slowRun('r10', T - SPAN, now) } });
    assert.deepEqual(clustersOf(slowSettle(T, 5, (now) => pair(now, false), state)), { 10: [7, 8] }, 'fixture guard: exactly the span apart');
    assert.deepEqual(clustersOf(slowTick(T1 + S, pair(T1 + S, true), state)), { 10: [7, 8] });
  }
});

test('rate-fallback: a route left for a minute keeps what it was known to carry, so a device slow when back on it is flagged; one off it for longer than RATE_RETURN_MS is not (v0.82.2)', () => {
  // The reference mesh, 12-25: direct at 100k, one send through #8, direct
  // again at 40k for ten hours, and no card.
  const detour = (backAt: number) => rateTimeline(T - 20 * MIN, T + backAt * MIN + 20 * MIN, [
    { at: T - 20 * MIN, rate: 100, routeKey: 'direct' }, { at: T, rate: 40, routeKey: 'r8' },
    { at: T + backAt * MIN, rate: 40, routeKey: 'direct' }, { at: T + backAt * MIN + 2 * MIN, rate: 40 },
  ]);
  assert.deepEqual(rateFallbackMinutes(detour(1), 0, 20).map((h) => h.minute), [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20], 'a dwell after the second slow reading back on it');
  assert.deepEqual(rateFallbackMinutes(detour(150), 150, 170).map((h) => h.minute).slice(0, 1), [157], 'two and a half hours is one read late');
  assert.deepEqual(rateFallbackMinutes(detour(151), 151, 171), [], 'longer than that: the route starts over');
});

test('armingKeys: a breach not yet seen to last DWELL_MS, judged on this tick or within a dwell of it; not a matured or held one (v0.82.1)', () => {
  const state: SymptomState = new Map([
    ['5:rtt-degraded', { since: T - 60_000, lastSeen: T, hits: 2 }],
    ['6:rtt-degraded', { since: T, lastSeen: T, hits: 1 }],                        // began on this tick
    ['7:rtt-degraded', { since: T - DWELL_MS + 1, lastSeen: T, hits: 9 }],
    ['8:rtt-degraded', { since: T - DWELL_MS, lastSeen: T, hits: 9 }],             // matured: shown
    ['9:rtt-degraded', { since: T - 60_000, lastSeen: T - 10_000, hits: 2 }],      // this tick could not judge it
    ['14:return-path-degraded', { since: T - DWELL_MS - 60_000, lastSeen: T - 61_000, hits: 5 }], // older than a dwell, never judged so
    ['15:return-path-degraded', { since: T - DWELL_MS - 60_000, lastSeen: T - DWELL_MS + 1, hits: 2 }],
    ['16:return-path-degraded', { since: T - DWELL_MS - 60_000, lastSeen: T - DWELL_MS, hits: 2 }], // the last tick the detector keeps it
    ['17:return-path-degraded', { since: T - DWELL_MS - 60_000, lastSeen: T - DWELL_MS - 1, hits: 2 }], // unjudged for longer than a dwell
    ['11:s2-desync', { since: T - 60_000, lastSeen: T, hits: 2, held: true }],     // held
    ['12:chronic-return-path', { since: T - 60_000, lastSeen: T, hits: 2 }],
    ['13:chronic-return-path', { since: T - 60 * 60_000, lastSeen: T, hits: 60 }], // two days to go: not waited for
    ['mesh:mesh-interference', { since: T - 60_000, lastSeen: T, hits: 2 }],
  ]);
  assert.deepEqual([...armingKeys(state, T)].sort(), ['12:chronic-return-path', '14:return-path-degraded', '15:return-path-degraded', '16:return-path-degraded',
    '5:rtt-degraded', '6:rtt-degraded', '7:rtt-degraded', '9:rtt-degraded', 'mesh:mesh-interference']);
});

test('EDGE-CLUSTER: a head showing a card of its own that does not mark it degrading is named, not "not flagged" (v0.82.0 review)', () => {
  // A wedged mains repeater still acknowledges and relays, so its replies go
  // missing (missed-replies, which never marks degrading) while its dependents
  // degrade. The cluster still forms; its narrative names the head's card
  // instead of saying the repeater is not flagged right beside it.
  const HB = 1_800_000;
  const b0 = Math.floor(T / HB) * HB;
  const headRing: CoarseBucket[] = [];
  for (let i = 17; i >= 0; i--) {
    headRing.push({ t0: b0 - (1 + 2 * i) * HB, n: 180, freshN: 180, invalidW: 0, dTx: 4, dTimeout: i < 12 ? 3 : 2, dDropTx: 0, dRx: 1,
      flaps: 0, routeChanges: 0, s2: 0, s2N: 0, rssiN: 0, rssiSum: 0, rssiMin: null, rssiMax: null, rttN: 0, rttSum: 0, rateMin: null });
  }
  const nodes = [node(1), node(10, { stats: st([]) }), node(6, { stats: st([10]) }), node(7, { stats: st([10]) }), node(8, { stats: st([10]) })];
  const run = (head: (now: number) => EvidenceSample[], baselines?: BaselineStore, bursts?: { at: number; n: number }[]) => settle((now: number) => input({
    nodes,
    recent: new Map([[10, head(now)], [6, window(now, 12, BAD)], [7, window(now, 12, BAD)], [8, window(now, 12, BAD)]]),
    coarse: { 10: headRing },
    ...(baselines ? { baselines } : {}),
    ...(bursts ? { duplicateBursts: (id: number) => (id === 10 ? bursts : []) } : {}),
    now,
  }), new Map(), T, 8);
  const one = run((now) => window(now, 12, OK));
  assert.ok(one.some((s) => s.kind === 'missed-replies' && s.nodeId === 10), 'fixture guard: the head shows its own card');
  const c1 = one.find((s) => s.kind === 'edge-cluster');
  assert.ok(c1, 'the head still passes the gate');
  assert.match(c1.narrative, /degrading together, and that repeater is not marked degrading \(its own card: missed-replies\) — the shared dependency/);
  assert.doesNotMatch(c1.narrative, /not flagged/);
  // Two such cards, named in a stable order.
  const two = run((now) => risingRtt(now, 10, 400), baselineStub({ rtt: { median: 30, scale: 8, ready: true, days: 5 } }));
  assert.deepEqual(two.filter((s) => s.nodeId === 10 && s.kind !== 'edge-cluster').map((s) => s.kind).sort(), ['missed-replies', 'rtt-degraded'], 'fixture guard: two cards');
  const c2 = two.find((s) => s.kind === 'edge-cluster');
  assert.ok(c2, 'the head still passes the gate');
  assert.match(c2.narrative, /not marked degrading \(its own cards: missed-replies, rtt-degraded\) — /);
  // A pair the detectors emit out of that order (repeated-frames is detected before missed-replies;
  // the returned list is sorted, so only the narrative shows the order): still named sorted (review).
  const rf = run((now) => window(now, 12, OK), undefined, [{ at: T - 3_600_000, n: 20 }]);
  assert.match(rf.find((s) => s.kind === 'edge-cluster')?.narrative ?? '', /\(its own cards: missed-replies, repeated-frames\) — /);
});

test('EDGE-CLUSTER: a Dead, a silent and a flooding head are each named by their own card, not "not flagged" (review)', () => {
  // None of node-down, quiet-node or chatty-device marks degrading, so each
  // head passes the gate; the clause names the card beside it. A Dead
  // repeater under degrading dependents is the classic shared dependency.
  const run = (head: NodeSnapshot, headRecent: (now: number) => EvidenceSample[]) => settle((now: number) => input({
    nodes: [node(1), head, node(6, { stats: st([10]) }), node(7, { stats: st([10]) }), node(8, { stats: st([10]) })],
    recent: new Map([[10, headRecent(now)], [6, window(now, 12, BAD)], [7, window(now, 12, BAD)], [8, window(now, 12, BAD)]]),
    now,
  }), new Map(), T, 8);
  for (const [name, head, recent, kind] of [
    ['a Dead repeater', node(10, { stats: st([]), status: NodeStatus.Dead }), () => [] as EvidenceSample[], 'node-down'],
    ['a silent mains repeater', node(10, { stats: { ...st([]), lastSeen: T - 8 * 3600_000 } }), () => [] as EvidenceSample[], 'quiet-node'],
    ['a flooding repeater', node(10, { stats: st([]) }), (now: number) => window(now, 12, { ...OK, dRx: 600 }), 'chatty-device'],
  ] as const) {
    const out = run(head, recent);
    assert.deepEqual(out.filter((s) => s.nodeId === 10 && s.kind !== 'edge-cluster').map((s) => s.kind), [kind], `${name}: fixture guard, the head shows exactly its own card`);
    const cl = out.find((s) => s.kind === 'edge-cluster');
    assert.ok(cl, `${name}: the cluster forms`);
    assert.match(cl.narrative, new RegExp(`and that repeater is not marked degrading \\(its own card: ${kind}\\) — `), name);
    assert.doesNotMatch(cl.narrative, /not flagged/, name);
  }
});

test('EDGE-CLUSTER: a lone degrading dependent under a shared repeater is NOT a cluster (needs ≥2)', () => {
  const nodes = [node(1), node(10, { stats: st([]) }), node(6, { stats: st([10]) }), node(7, { stats: st([10]) })];
  const inp = (now: number) => input({
    nodes,
    recent: new Map([
      [10, window(now, 12, OK)],
      [6, window(now, 12, BAD)], // only #6 degrading
      [7, window(now, 12, OK)],
    ]),
    now,
  });
  const fired = settle(inp, new Map(), T, 8);
  assert.equal(fired.filter((s) => s.kind === 'edge-cluster').length, 0, 'a single dependent is not a cluster');
  const rp = fired.find((s) => s.kind === 'return-path-degraded' && s.nodeId === 6);
  assert.ok(rp && rp.subsumedBy == null, 'the lone per-node symptom stands on its own');
});

test('EDGE-CLUSTER: if the shared repeater is ITSELF degrading, no cluster fires (the head must look healthy)', () => {
  // A repeater that is also failing already explains the downstream via its own
  // per-node card — the "silent shared dependency" signal does not apply.
  const nodes = [node(1), node(10, { stats: st([]) }), node(6, { stats: st([10]) }), node(7, { stats: st([10]) }), node(8, { stats: st([10]) })];
  const inp = (now: number) => input({
    nodes,
    recent: new Map([
      [10, window(now, 12, BAD)], // repeater ITSELF degrading
      [6, window(now, 12, BAD)],
      [7, window(now, 12, BAD)],
      [8, window(now, 12, BAD)],
    ]),
    now,
  });
  const fired = settle(inp, new Map(), T, 8);
  assert.equal(fired.filter((s) => s.kind === 'edge-cluster').length, 0, 'a degrading head is not a cluster head');
  assert.ok(fired.some((s) => s.kind === 'return-path-degraded' && s.nodeId === 10), 'the repeater surfaces its own per-node fault instead');
});

test('EDGE-CLUSTER: the controller is never a cluster head — degrading nodes whose routes name its id form no cluster over it, and their cards stand on their own (v0.82.0 review)', () => {
  // The head gate had no test: without it, three degrading nodes whose route
  // names the controller's id raised a cluster telling the operator to check
  // the controller as a repeater.
  const nodes = [node(1), node(6, { stats: st([1]) }), node(7, { stats: st([1]) }), node(8, { stats: st([1]) })];
  const inp = (now: number) => input({ nodes, recent: new Map([6, 7, 8].map((i) => [i, window(now, 12, BAD)] as [number, EvidenceSample[]])), now });
  const state: SymptomState = new Map();
  const fired = settle(inp, state, T, 8);
  assert.equal(fired.filter((s) => s.kind === 'edge-cluster').length, 0, 'no cluster over the controller');
  assert.equal(state.has('1:edge-cluster'), false, 'nor one arming');
  const cards = fired.filter((s) => s.kind === 'return-path-degraded');
  assert.equal(cards.length, 3, 'fixture guard: each node shows its own card');
  assert.ok(cards.every((s) => s.subsumedBy == null), 'none subsumed');
});

test('EDGE-CLUSTER: a head off the roster is not judged — its dwell is kept, under a mesh event too, and the cluster goes on from its first since when the head is back; a head back without its cluster clears it (v0.82.0 review)', () => {
  // The stale prune dropped the dwell of a head missing from the roster, so a
  // roster blink of the head, or the gap of its replace_failed_node, logged
  // "edge-cluster cleared" on its return and a fresh onset five minutes later.
  const head = node(10, { stats: st([]) });
  const members = [6, 7, 8].map((i) => node(i, { stats: st([10]) }));
  const recent = (now: number, per: Partial<EvidenceSample> = BAD) => new Map<number, EvidenceSample[]>([
    [10, window(now, 12, OK)],
    ...[6, 7, 8].map((i) => [i, window(now, 12, per)] as [number, EvidenceSample[]]),
  ]);
  const inp = (now: number, withHead = true, per: Partial<EvidenceSample> = BAD) =>
    input({ nodes: [node(1), ...(withHead ? [head] : []), ...members], recent: recent(now, per), now });
  const state: SymptomState = new Map();
  const first = settle((n) => inp(n), state, T, 8).find((s) => s.kind === 'edge-cluster');
  assert.ok(first, 'fixture guard: matured');
  const since = first.sinceMs;
  for (const m of [9, 10]) {
    const out = detectSymptoms(inp(T + m * MIN, false), state);
    assert.equal(out.filter((s) => s.kind === 'edge-cluster').length, 0, `T+${m}: no head on the roster, no cluster shown`);
    assert.equal(state.get('10:edge-cluster')?.since, since, `T+${m}: the dwell is kept`);
  }
  const back = detectSymptoms(inp(T + 11 * MIN), state).find((s) => s.kind === 'edge-cluster');
  assert.equal(back?.sinceMs, since, 'shown on the return tick, from its first since, not re-armed');
  // Back on the roster with its members recovered: judged, and the key goes.
  assert.equal(detectSymptoms(inp(T + 12 * MIN, true, OK), state).filter((s) => s.kind === 'edge-cluster').length, 0);
  assert.equal(state.has('10:edge-cluster'), false, 'a head on the roster heading no cluster loses its dwell');
  // A mesh event shows no cluster, but a head off the roster is still not
  // judged: its key is kept, as without the event (v0.82.0 review).
  const others = [11, 12, 13, 14, 15].map((i) => node(i, { stats: st([]) }));
  const now = T + 20 * MIN;
  const meshState: SymptomState = new Map([
    ['10:edge-cluster', { since: T, lastSeen: now - MIN, hits: 20 }],
    ['mesh:mesh-interference', { since: T, lastSeen: now - MIN, hits: 20 }],
  ]);
  const meshOut = detectSymptoms(input({
    nodes: [node(1), ...members, ...others],
    recent: new Map<number, EvidenceSample[]>([
      ...[6, 7, 8].map((i) => [i, window(now, 12, BAD)] as [number, EvidenceSample[]]),
      ...[11, 12, 13, 14, 15].map((i) => [i, window(now, 12, OK)] as [number, EvidenceSample[]]),
    ]),
    now,
  }), meshState);
  assert.ok(meshOut.some((s) => s.kind === 'mesh-interference'), 'fixture guard: a mesh event');
  assert.equal(meshOut.filter((s) => s.kind === 'edge-cluster').length, 0, 'no cluster shown under the mesh event');
  assert.equal(meshState.get('10:edge-cluster')?.since, T, 'kept under the mesh event while its head is off the roster');
});

test('EDGE-CLUSTER: an off-roster head keeps its dwell only while its members still make a quorum through it — members that recover while it is away end the cluster, so one re-formed before it is back re-arms from a fresh since (v0.82.0 review)', () => {
  // The off-roster exemption kept the key whatever the members did, so a
  // cluster that ended and re-formed while its head was away matured on the
  // head's return tick from the first episode's since, with no Log line.
  const head = node(10, { stats: st([]) });
  const run = (ids: number[]) => {
    const members = ids.map((i) => node(i, { stats: st([10]) }));
    const inp = (now: number, withHead: boolean, per: (id: number) => Partial<EvidenceSample>) => input({
      nodes: [node(1), ...(withHead ? [head] : []), ...members],
      recent: new Map<number, EvidenceSample[]>([[10, window(now, 12, OK)], ...ids.map((i) => [i, window(now, 12, per(i))] as [number, EvidenceSample[]])]),
      now,
    });
    const state: SymptomState = new Map();
    const first = settle((n) => inp(n, true, () => BAD), state, T, 8).find((s) => s.kind === 'edge-cluster');
    assert.ok(first, `${ids}: fixture guard, matured`);
    return { inp, state, since: first.sinceMs };
  };
  // Three members recover while the head is away: the key goes on that tick.
  {
    const { inp, state, since } = run([6, 7, 8]);
    detectSymptoms(inp(T + 9 * MIN, false, () => BAD), state);
    assert.equal(state.get('10:edge-cluster')?.since, since, 'fixture guard: kept while all three still degrade through it');
    detectSymptoms(inp(T + 10 * MIN, false, () => OK), state);
    assert.equal(state.has('10:edge-cluster'), false, 'members recovered with the head away: the cluster ended');
    detectSymptoms(inp(T + 11 * MIN, false, () => BAD), state);
    assert.equal(state.has('10:edge-cluster'), false, 'nothing re-arms a cluster whose head is off the roster');
    const back = detectSymptoms(inp(T + 12 * MIN, true, () => BAD), state);
    assert.equal(back.filter((s) => s.kind === 'edge-cluster').length, 0, 'the head back: a fresh dwell, not shown at once');
    assert.equal(state.get('10:edge-cluster')?.since, T + 12 * MIN, 're-armed from the return tick');
    const shown = settle((n) => inp(n, true, () => BAD), state, T + 13 * MIN, 5).find((s) => s.kind === 'edge-cluster');
    assert.equal(shown?.sinceMs, T + 12 * MIN, 'shown after its own dwell, from its fresh since');
  }
  // Two members, one recovering for a single tick, is below the quorum of two.
  {
    const { inp, state, since } = run([6, 7]);
    detectSymptoms(inp(T + 9 * MIN, false, () => BAD), state);
    assert.equal(state.get('10:edge-cluster')?.since, since, 'fixture guard: two still degrading make the quorum');
    detectSymptoms(inp(T + 10 * MIN, false, (id) => (id === 7 ? OK : BAD)), state);
    assert.equal(state.has('10:edge-cluster'), false, 'one of two recovered: below the quorum, the key goes');
  }
  // Two of three still degrading keep it: the quorum, not every member.
  {
    const { inp, state, since } = run([6, 7, 8]);
    detectSymptoms(inp(T + 9 * MIN, false, (id) => (id === 8 ? OK : BAD)), state);
    assert.equal(state.get('10:edge-cluster')?.since, since, 'two of three through the head still make a quorum');
    const back = detectSymptoms(inp(T + 10 * MIN, true, (id) => (id === 8 ? OK : BAD)), state).find((s) => s.kind === 'edge-cluster');
    assert.equal(back?.sinceMs, since, 'the head back: the cluster goes on from its first since');
  }
  // Only nodes routed through THIS head count: a degrading node behind another
  // repeater does not make up the quorum of one that lost a member.
  {
    const { inp, state, since } = run([6, 7]);
    const other = node(9, { stats: st([11]) });
    const withOther = (now: number, per: (id: number) => Partial<EvidenceSample>) => {
      const base = inp(now, false, per);
      return { ...base, nodes: [...base.nodes, other], recent: (id: number) => (id === 9 ? window(now, 12, BAD) : base.recent(id)),
        latest: (id: number) => (id === 9 ? window(now, 12, BAD).at(-1) : base.latest(id)) };
    };
    detectSymptoms(withOther(T + 9 * MIN, () => BAD), state);
    assert.equal(state.get('10:edge-cluster')?.since, since, 'fixture guard: kept with both members degrading');
    detectSymptoms(withOther(T + 10 * MIN, (id) => (id === 7 ? OK : BAD)), state);
    assert.equal(state.has('10:edge-cluster'), false, 'node 9 routes through #11, not #10: below the quorum, the key goes');
  }
  // The quorum keeps only an OFF-roster head's key: a head on the roster that
  // starts degrading itself fails the gate and loses it, members or not.
  {
    const { inp, state } = run([6, 7, 8]);
    const sick = (now: number) => { const b = inp(now, true, () => BAD); return { ...b, recent: (id: number) => (id === 10 ? window(now, 12, BAD) : b.recent(id)), latest: (id: number) => (id === 10 ? window(now, 12, BAD).at(-1) : b.latest(id)) }; };
    assert.equal(detectSymptoms(sick(T + 9 * MIN), state).filter((s) => s.kind === 'edge-cluster').length, 0, 'fixture guard: a degrading head heads no cluster');
    assert.equal(state.has('10:edge-cluster'), false, 'on the roster: the key goes though three members still degrade through it');
  }
});

test('EDGE-CLUSTER: a shown cluster whose head is off the roster is HELD, as under a mesh event — live for the Log and its episode, its since kept — and its members\' own cards are shown, not subsumed, each marked heldUnder the cluster; at the head\'s return it is shown again and no longer held (v0.82.0 review)', () => {
  // Round 34 kept the key but did not flag it held: the Log kept the cluster
  // live while the ledger closed its episode ten minutes into the head's
  // absence ("closed unverifiable: unprobeable"), opened one episode per
  // member meanwhile, and a second for the cluster at the head's return.
  // Member 8 also floods the mesh: its chatty-device card is its own story.
  const head = node(10, { stats: st([]) });
  const members = [6, 7, 8].map((i) => node(i, { stats: st([10]) }));
  const inp = (now: number, withHead = true) => input({
    nodes: [node(1), ...(withHead ? [head] : []), ...members],
    recent: new Map<number, EvidenceSample[]>([[10, window(now, 12, OK)], ...[6, 7, 8].map((i) => [i, window(now, 12, i === 8 ? { ...BAD, dRx: 600 } : BAD)] as [number, EvidenceSample[]])]),
    now,
  });
  const memberCards = (out: Symptom[]) => out.filter((s) => s.kind === 'return-path-degraded' && [6, 7, 8].includes(s.nodeId as number));
  const chatty = (out: Symptom[]) => out.find((s) => s.kind === 'chatty-device' && s.nodeId === 8);
  const state: SymptomState = new Map();
  const shown = settle((n) => inp(n), state, T, 8);
  assert.equal(shown.find((s) => s.kind === 'edge-cluster')?.sinceMs, T, 'fixture guard: shown');
  assert.deepEqual(shown.find((s) => s.kind === 'edge-cluster')?.members, [6, 7, 8], 'fixture guard: three members');
  assert.equal(chatty(shown)?.subsumedBy, undefined, 'fixture guard: a flooding member\'s card is not subsumed');
  assert.equal(state.get('10:edge-cluster')?.held, undefined, 'fixture guard: shown, not held');
  for (const m of [9, 20]) {
    const away = detectSymptoms(inp(T + m * MIN, false), state);
    assert.equal(away.filter((s) => s.kind === 'edge-cluster').length, 0, `T+${m}: no card for a head off the roster`);
    assert.equal(state.get('10:edge-cluster')?.since, T, `T+${m}: its since kept`);
    assert.equal(state.get('10:edge-cluster')?.held, true, `T+${m}: held`);
    assert.deepEqual(heldSymptoms(state).map((h) => h.key), ['10:edge-cluster'], `T+${m}: live for the Log and the episode`);
    const cards = memberCards(away);
    assert.equal(cards.length, 3, `T+${m}: fixture guard, each member shows its own card`);
    assert.ok(cards.every((s) => s.subsumedBy == null), `T+${m}: shown, not subsumed under a card nobody sees`);
    assert.deepEqual(cards.map((s) => s.heldUnder), ['10:edge-cluster', '10:edge-cluster', '10:edge-cluster'], `T+${m}: each held under the cluster, so none opens an episode`);
    assert.ok(chatty(away), `T+${m}: fixture guard, the flooding member's card`);
    assert.equal(chatty(away)?.heldUnder, undefined, `T+${m}: not held under it, as it is not subsumed under it`);
  }
  const back = detectSymptoms(inp(T + 21 * MIN), state);
  assert.equal(back.find((s) => s.kind === 'edge-cluster')?.sinceMs, T, 'shown on the return tick, from its first since');
  assert.equal(state.get('10:edge-cluster')?.held, undefined, 'shown, so no longer held');
  assert.ok(memberCards(back).every((s) => s.subsumedBy === '10:edge-cluster' && s.heldUnder == null), 'its members subsumed under it again');
});

test('EDGE-CLUSTER: a kept off-roster head is ranked among the candidates — it claims its members in the same size and id order, so a repeater that loses to it with it present forms no cluster while it is away; a larger one still wins, and the head\'s key goes, as with the head present (v0.82.0 review)', () => {
  // offRosterQuorum counted every degrading node through the absent head and
  // left them free for another candidate: with members routed [12, 10],
  // repeater 12 matured its own cluster over the same three nodes while 10
  // was away, two live clusters crediting them, and was logged cleared at 10's return.
  const A = node(10, { stats: st([]) });
  const B = node(12, { stats: st([10]) });
  const twoHop = (over: Record<number, number[]> = {}) => [6, 7, 8].map((i) => node(i, { stats: st(over[i] ?? [12, 10]) }));
  const inp = (now: number, withA: boolean, bad: number[], members = twoHop()) => input({
    nodes: [node(1), ...(withA ? [A] : []), B, ...members],
    recent: new Map<number, EvidenceSample[]>([[10, window(now, 12, OK)], [12, window(now, 12, OK)],
      ...members.map((n) => [n.nodeId, window(now, 12, bad.includes(n.nodeId) ? BAD : OK)] as [number, EvidenceSample[]])]),
    now,
  });
  const clusters = (out: Symptom[]) => out.filter((s) => s.kind === 'edge-cluster').map((s) => `#${s.nodeId} since T+${(s.sinceMs - T) / MIN}m members ${s.members}`);
  const edgeKeys = (state: SymptomState) => [...state.keys()].filter((k) => k.endsWith(':edge-cluster')).sort();
  {
    const state: SymptomState = new Map();
    assert.deepEqual(clusters(settle((n) => inp(n, true, [6, 7, 8]), state, T, 8)), ['#10 since T+0m members 6,7,8'], 'fixture guard: with A present, A wins the tie');
    assert.deepEqual(edgeKeys(state), ['10:edge-cluster'], 'fixture guard: B arms nothing');
    for (let m = 9; m <= 20; m++) {
      assert.deepEqual(clusters(detectSymptoms(inp(T + m * MIN, false, [6, 7, 8]), state)), [], `T+${m}: nothing shown`);
      assert.deepEqual(edgeKeys(state), ['10:edge-cluster'], `T+${m}: A keeps its members, and B arms nothing, as with A present`);
    }
    assert.deepEqual(clusters(detectSymptoms(inp(T + 21 * MIN, true, [6, 7, 8]), state)), ['#10 since T+0m members 6,7,8'], 'A back: the cluster goes on');
  }
  // A larger B: node 8 routed through B alone. Once 8 degrades too, B claims
  // 6, 7 and 8 and A's two go — with A present or away alike.
  for (const withA of [true, false]) {
    const members = twoHop({ 8: [12] });
    const state: SymptomState = new Map();
    assert.deepEqual(clusters(settle((n) => inp(n, true, [6, 7], members), state, T, 8)), ['#10 since T+0m members 6,7'], 'fixture guard: A shown over 6 and 7, 8 healthy');
    detectSymptoms(inp(T + 9 * MIN, withA, [6, 7], members), state);
    assert.deepEqual(edgeKeys(state), ['10:edge-cluster'], `A ${withA ? 'present' : 'away'}: fixture guard, A kept`);
    detectSymptoms(inp(T + 10 * MIN, withA, [6, 7, 8], members), state);
    assert.deepEqual(edgeKeys(state), ['12:edge-cluster'], `A ${withA ? 'present' : 'away'}: B takes 6, 7 and 8, and A's key goes`);
  }
});

test('EDGE-CLUSTER: a cluster still arming when its head leaves the roster is dropped at once, mesh event or not — its head cannot be judged, so none arms or matures over ticks it was not; back, it arms afresh from the return (v0.82.0 review)', () => {
  // Round 34 kept an arming key outside a mesh event, so a head away for
  // longer than the rest of the dwell came back to a cluster raised at once,
  // dated from before its absence, its health judged for three minutes of it.
  const head = node(10, { stats: st([]) });
  const members = [6, 7, 8].map((i) => node(i, { stats: st([10]) }));
  const inp = (now: number, withHead: boolean) => input({
    nodes: [node(1), ...(withHead ? [head] : []), ...members],
    recent: new Map<number, EvidenceSample[]>([[10, window(now, 12, OK)], ...[6, 7, 8].map((i) => [i, window(now, 12, BAD)] as [number, EvidenceSample[]])]),
    now,
  });
  const state: SymptomState = new Map();
  for (let m = 0; m <= 2; m++) detectSymptoms(inp(T + m * MIN, true), state);
  assert.equal(state.get('10:edge-cluster')?.since, T, 'fixture guard: arming');
  for (let m = 3; m <= 9; m++) {
    detectSymptoms(inp(T + m * MIN, false), state);
    assert.equal(state.has('10:edge-cluster'), false, `T+${m}: dropped while its head is away`);
  }
  const ret = detectSymptoms(inp(T + 10 * MIN, true), state);
  assert.equal(ret.filter((s) => s.kind === 'edge-cluster').length, 0, 'not raised at once at the return');
  assert.equal(state.get('10:edge-cluster')?.since, T + 10 * MIN, 'armed afresh from the return');
  assert.equal(settle((n) => inp(n, true), state, T + 11 * MIN, 4).find((s) => s.kind === 'edge-cluster')?.sinceMs, T + 10 * MIN, 'shown after its own dwell');
});

test('EDGE-CLUSTER: a mesh-wide event SUPPRESSES the cluster (mesh owns the story)', () => {
  // 8 degrading dependents through #10 → broad enough to trip the mesh gate; the
  // cluster yields and the members subsume under the mesh event, not the cluster.
  const memIds = [2, 3, 4, 5, 6, 7, 8, 9];
  const nodes = [node(1), node(10, { stats: st([]) }), ...memIds.map((i) => node(i, { stats: st([10]) }))];
  const inp = (now: number) => input({
    nodes,
    recent: new Map<number, EvidenceSample[]>([
      [10, window(now, 12, OK)],
      ...memIds.map((i) => [i, window(now, 12, BAD)] as [number, EvidenceSample[]]),
    ]),
    now,
  });
  const fired = settle(inp, new Map(), T, 8);
  assert.ok(fired.some((s) => s.kind === 'mesh-interference'), 'mesh-interference fired (broad degradation)');
  assert.equal(fired.filter((s) => s.kind === 'edge-cluster').length, 0, 'edge-cluster suppressed under a mesh event');
  const mem = fired.find((s) => s.kind === 'return-path-degraded' && s.nodeId === 2);
  assert.ok(mem && mem.subsumedBy === 'mesh', 'members subsume under the MESH event, not the cluster');
});

/* ── v0.82.0 review: a larger event HOLDS a shown smaller one ─────────────── */

/** Thirteen listening nodes, 2–14, and the controller: 2–4 route through
 *  repeater 10, the rest direct. `bad` nodes run at 40 % timeouts, the rest at
 *  0 %; `nak` serial NAKs a minute (none at 0). */
const SUP_IDS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
const supNodes = (): NodeSnapshot[] => [node(1), ...SUP_IDS.map((i) => node(i, { stats: st([2, 3, 4].includes(i) ? [10] : []) }))];
const nakCtrl = (now: number, nak: number) =>
  (nak > 0 ? { ctrl: Array.from({ length: 10 }, (_, m) => ({ t: now - m * MIN, dMsgTx: 100, dMsgDroppedTx: 0, dNak: nak, dCan: 0, dTimeoutAck: 0, dTimeoutResponse: 0, fresh: true, bg0: null, bg1: null, bg2: null, bg3: null })) } : {});
const supInput = (now: number, bad: number[], nak = 0): DetectInput => input({
  nodes: supNodes(),
  recent: new Map(SUP_IDS.map((i) => [i, window(now, 12, bad.includes(i) ? BAD : OK)] as [number, EvidenceSample[]])),
  ...nakCtrl(now, nak),
  now,
});
const kindsOf = (out: Symptom[]) => out.map((s) => s.kind).filter((k) => k === 'edge-cluster' || k === 'mesh-interference' || k === 'controller-degraded');

test('EDGE-CLUSTER: a shown cluster is HELD under a mesh event while it keeps its quorum — not shown, live, its since kept — and shown again at once from that since when the event ends (v0.82.0 review)', () => {
  // Deleted at the event, it was logged "edge-cluster cleared" though its three
  // members still ran at 40 %, and raised afresh five minutes after the event.
  const state: SymptomState = new Map();
  let out: Symptom[] = [];
  for (let m = 0; m <= 6; m++) out = detectSymptoms(supInput(T + m * MIN, [2, 3, 4]), state);
  assert.deepEqual(kindsOf(out), ['edge-cluster'], 'fixture guard: the cluster is shown');
  for (let m = 7; m <= 12; m++) out = detectSymptoms(supInput(T + m * MIN, [2, 3, 4, 5, 6]), state);
  assert.deepEqual(kindsOf(out), ['mesh-interference'], 'the mesh event is shown, the cluster is not');
  assert.deepEqual({ ...state.get('10:edge-cluster'), lastSeen: 0, hits: 0, onHead: 0 }, { onHead: 0, since: T, lastSeen: 0, hits: 0, held: true }, 'held, from its first since');
  assert.ok(heldSymptoms(state).some((h) => h.key === '10:edge-cluster' && h.nodeId === 10), 'live for the Log and the episode');
  for (let m = 13; m <= 16; m++) out = detectSymptoms(supInput(T + m * MIN, [2, 3, 4, 5, 6]), state);
  assert.equal(state.get('10:edge-cluster')?.held, true, 'held for as long as the event lasts');
  // The event ends with two members still breaching: shown at once, from T.
  out = detectSymptoms(supInput(T + 17 * MIN, [2, 3]), state);
  assert.deepEqual(kindsOf(out), ['edge-cluster'], 'the event is over');
  const c = out.find((s) => s.kind === 'edge-cluster');
  assert.equal(c?.sinceMs, T, 'shown on the tick the event ends, from its first since');
  assert.deepEqual(c?.members, [2, 3]);
  assert.equal(state.get('10:edge-cluster')?.held, undefined, 'shown, so no longer held');
});

test('EDGE-CLUSTER: under a mesh event a held cluster whose members recover is judged and dropped; one still arming is dropped and none starts until the event ends (v0.82.0 review)', () => {
  const state: SymptomState = new Map();
  for (let m = 0; m <= 6; m++) detectSymptoms(supInput(T + m * MIN, [2, 3, 4]), state);
  for (let m = 7; m <= 12; m++) detectSymptoms(supInput(T + m * MIN, [2, 3, 4, 5, 6]), state);
  assert.equal(state.get('10:edge-cluster')?.held, true, 'fixture guard: held under the event');
  // Its members recover while the event goes on elsewhere: a real end.
  const out = detectSymptoms(supInput(T + 13 * MIN, [5, 6, 7]), state);
  assert.deepEqual(kindsOf(out), ['mesh-interference'], 'fixture guard: the event goes on');
  assert.equal(state.has('10:edge-cluster'), false, 'below quorum: dropped');
  // Arming when the event matures: dropped, and no cluster starts under it.
  const s2: SymptomState = new Map();
  for (let m = 0; m <= 9; m++) {
    const o = detectSymptoms(supInput(T + m * MIN, [2, 3, 4, 5, 6]), s2);
    if (m >= 5) {
      assert.deepEqual(kindsOf(o), ['mesh-interference'], `T+${m}: fixture guard, the event`);
      assert.equal(s2.has('10:edge-cluster'), false, `T+${m}: no cluster dwell under the event`);
    }
  }
  // The event ends with 2 and 3 breaching: the cluster arms now, and waits its dwell.
  for (let m = 10; m <= 14; m++) assert.deepEqual(kindsOf(detectSymptoms(supInput(T + m * MIN, [2, 3]), s2)), [], `T+${m}: arming`);
  assert.deepEqual(kindsOf(detectSymptoms(supInput(T + 15 * MIN, [2, 3]), s2)), ['edge-cluster'], 'shown after its own dwell');
});

test('MESH: a shown mesh-interference is HELD under controller-degraded while its breach goes on, shown again at once from its first since when the controller event ends, and dropped if its breadth falls under the release line meanwhile (v0.82.0 review)', () => {
  // Reset, it was logged "mesh-interference cleared" at the controller
  // event's onset while the same five nodes ran at 40 %.
  const bad = [2, 3, 4, 5, 6];
  const state: SymptomState = new Map();
  let out: Symptom[] = [];
  for (let m = 0; m <= 5; m++) out = detectSymptoms(supInput(T + m * MIN, bad), state);
  assert.deepEqual(kindsOf(out), ['mesh-interference'], 'fixture guard: shown');
  for (let m = 6; m <= 11; m++) out = detectSymptoms(supInput(T + m * MIN, bad, 2), state);
  assert.deepEqual(kindsOf(out), ['controller-degraded'], 'one mesh-scoped event shown at a time');
  assert.deepEqual({ ...state.get('mesh:mesh-interference'), lastSeen: 0, hits: 0 }, { since: T, lastSeen: 0, hits: 0, held: true }, 'held, from its first since');
  assert.ok(heldSymptoms(state).some((h) => h.key === 'mesh:mesh-interference' && h.nodeId === null), 'live for the Log and the episode');
  out = detectSymptoms(supInput(T + 12 * MIN, bad), state);
  assert.deepEqual(kindsOf(out), ['mesh-interference'], 'shown on the tick the controller event ends');
  assert.equal(out.find((s) => s.kind === 'mesh-interference')?.sinceMs, T, 'from its first since');
  assert.equal(state.get('mesh:mesh-interference')?.held, undefined);
  // Held again, then its breadth falls to 2 of 13 under the controller event: ended.
  for (let m = 13; m <= 18; m++) detectSymptoms(supInput(T + m * MIN, bad, 2), state);
  assert.equal(state.get('mesh:mesh-interference')?.held, true, 'fixture guard: held again');
  detectSymptoms(supInput(T + 19 * MIN, [2, 3], 2), state);
  assert.equal(state.has('mesh:mesh-interference'), false, 'its breach ended while held: dropped');
});

test('MESH: a mesh-interference still ARMING when controller-degraded matures is reset, and none starts under it (v0.82.0 review)', () => {
  const bad = [2, 3, 4, 5, 6];
  const state: SymptomState = new Map();
  for (let m = 0; m <= 5; m++) {
    const out = detectSymptoms(supInput(T + m * MIN, bad, 2), state);
    if (m === 5) assert.deepEqual(kindsOf(out), ['controller-degraded'], 'fixture guard: the controller event matured first');
  }
  assert.equal(state.has('mesh:mesh-interference'), false, 'the arming dwell is reset');
  for (let m = 6; m <= 9; m++) detectSymptoms(supInput(T + m * MIN, bad, 2), state);
  assert.equal(state.has('mesh:mesh-interference'), false, 'and none starts under the controller event');
  for (let m = 10; m <= 14; m++) assert.deepEqual(kindsOf(detectSymptoms(supInput(T + m * MIN, bad), state)), [], `T+${m}: arming after it`);
  assert.deepEqual(kindsOf(detectSymptoms(supInput(T + 15 * MIN, bad), state)), ['mesh-interference'], 'shown after its own dwell');
});

test('quiet-node: one SHOWN is held, still shown and saying the node reads Dead, while node-down arms on its node, then handed to node-down on the tick that is raised — never both shown (v0.82.0 review)', () => {
  // Dropped at the first Dead reading, it was logged "quiet-node cleared" and
  // the symptom count read 0 for node-down's five-minute dwell.
  const seen = T - 7 * 3_600_000;
  const at = (now: number, status: NodeStatus, handed: [string, string][]) => input({
    nodes: [node(1), node(7, { status, stats: { lastSeen: seen } as never })], recent: new Map(), now, handed,
  });
  const state: SymptomState = new Map();
  const handed: [string, string][] = [];
  const of = (out: Symptom[]) => out.filter((s) => s.nodeId === 7).map((s) => s.kind);
  let out: Symptom[] = [];
  for (let m = 0; m <= 6; m++) out = detectSymptoms(at(T + m * MIN, NodeStatus.Alive, handed), state);
  assert.deepEqual(of(out), ['quiet-node'], 'fixture guard: shown');
  assert.deepEqual(out[0].evidence, [{ label: 'last heard', value: '7.1h ago' }], 'no driver status while the node is not Dead');
  assert.equal(out[0].nodeDead, undefined, 'not judged Dead: the card is the quiet card');
  const since = out[0].sinceMs;
  for (let m = 7; m <= 11; m++) {
    out = detectSymptoms(at(T + m * MIN, NodeStatus.Dead, handed), state);
    assert.deepEqual(of(out), ['quiet-node'], `T+${m}: still shown while node-down arms`);
    assert.equal(out[0].sinceMs, since, `T+${m}: from its first since`);
  }
  const q = out[0];
  assert.match(q.narrative, /^Node 7 is now marked Dead by the driver — a transmission to it failed\. It is a mains node that has not been heard from in 7\.2h\.$/);
  assert.doesNotMatch(q.narrative, /has not marked it Dead/);
  assert.deepEqual(q.evidence, [{ label: 'last heard', value: '7.2h ago' }, { label: 'driver status', value: 'Dead' }]);
  assert.equal(q.nodeDead, true, 'judged Dead on this tick: the card and the recommendation read it from here, not the live roster');
  assert.deepEqual(handed, [], 'nothing handed over while node-down arms');
  out = detectSymptoms(at(T + 12 * MIN, NodeStatus.Dead, handed), state);
  assert.deepEqual(of(out), ['node-down'], 'node-down raised: the quiet-node is not shown beside it');
  const down = out.find((s) => s.kind === 'node-down')!;
  assert.equal(down.sinceMs, T + 7 * MIN, 'node-down keeps its own dwell start');
  assert.equal(down.problemSinceMs, since, 'and carries when the quiet-node began');
  assert.equal(state.has('7:quiet-node'), false, 'dropped');
  assert.deepEqual(handed, [['7:quiet-node', 'node-down']], 'and handed over, once');
  for (let m = 13; m <= 14; m++) {
    const o = detectSymptoms(at(T + m * MIN, NodeStatus.Dead, handed), state);
    assert.deepEqual(of(o), ['node-down']);
    assert.equal(o.find((s) => s.kind === 'node-down')?.problemSinceMs, since, `T+${m}: carried while it lasts`);
  }
  assert.equal(handed.length, 1, 'handed over once');
});

test('quiet-node: the node-down it is handed to is dated from the EARLIER of its own start and the quiet-node\'s — a node-down armed before an Unknown spell the quiet-node matured in began first (v0.82.0 review)', () => {
  // Round 35: Dead at T+2 arms node-down; Unknown T+3–44 neither ends nor
  // advances it, and quiet-node, eligible, matures from T+30; Dead at T+45
  // raises node-down at once from T+2. The hand-over copied T+30 onto it.
  const at = (now: number, status: NodeStatus, handed: [string, string][]) => input({
    nodes: [node(1), node(7, { status, stats: { lastSeen: T - 5.5 * 3_600_000 } as never })], recent: new Map(), now, handed,
  });
  const state: SymptomState = new Map();
  const handed: [string, string][] = [];
  let out: Symptom[] = [];
  for (let m = 0; m <= 45; m++) {
    const status = m === 2 || m === 45 ? NodeStatus.Dead : m >= 3 ? NodeStatus.Unknown : NodeStatus.Alive;
    out = detectSymptoms(at(T + m * MIN, status, handed), state);
    if (m === 44) assert.equal(out.find((s) => s.kind === 'quiet-node')?.sinceMs, T + 30 * MIN, 'fixture guard: the quiet-node is shown, from T+30');
  }
  assert.deepEqual(handed, [['7:quiet-node', 'node-down']], 'fixture guard: handed over at T+45');
  const down = out.find((s) => s.kind === 'node-down')!;
  assert.equal(down.sinceMs, T + 2 * MIN, 'fixture guard: node-down keeps its own dwell start');
  assert.equal(down.problemSinceMs, T + 2 * MIN, 'the problem began at node-down\'s start, before the quiet-node\'s');
  assert.equal(detectSymptoms(at(T + 46 * MIN, NodeStatus.Dead, handed), state).find((s) => s.kind === 'node-down')?.problemSinceMs, T + 2 * MIN, 'carried while it lasts');
});

test('quiet-node: one still arming is dropped at a Dead reading, and a held one whose node is heard again before node-down is raised ends as cleared, not handed over (v0.82.0 review)', () => {
  const state: SymptomState = new Map();
  const handed: [string, string][] = [];
  const at = (now: number, status: NodeStatus, seen: number) => input({
    nodes: [node(1), node(7, { status, stats: { lastSeen: seen } as never })], recent: new Map(), now, handed,
  });
  const old = T - 7 * 3_600_000;
  for (let m = 0; m <= 2; m++) detectSymptoms(at(T + m * MIN, NodeStatus.Alive, old), state);
  assert.ok(state.has('7:quiet-node'), 'fixture guard: arming');
  detectSymptoms(at(T + 3 * MIN, NodeStatus.Dead, old), state);
  assert.equal(state.has('7:quiet-node'), false, 'never shown: dropped at the Dead reading, as before');
  const s2: SymptomState = new Map();
  for (let m = 0; m <= 6; m++) detectSymptoms(at(T + m * MIN, NodeStatus.Alive, old), s2);
  for (let m = 7; m <= 8; m++) detectSymptoms(at(T + m * MIN, NodeStatus.Dead, old), s2);
  assert.ok(s2.has('7:quiet-node'), 'fixture guard: held');
  const back = detectSymptoms(at(T + 9 * MIN, NodeStatus.Alive, T + 9 * MIN - 1_000), s2);
  assert.equal(back.filter((s) => s.nodeId === 7).length, 0, 'heard again: nothing shown');
  assert.equal(s2.has('7:quiet-node'), false);
  assert.deepEqual(handed, [], 'an end, not a hand-over');
});

test('one shown at exactly its dwell, on the tick before a larger event matures or its node reads Dead, is held all the same: an edge cluster, a mesh-interference, a quiet-node (v0.82.0 review)', () => {
  // dwell() shows an entry at now − since >= DWELL_MS, so one shown at exactly
  // the dwell was announced; its key must count as shown on the next tick.
  const edge: SymptomState = new Map();
  for (let m = 0; m <= 6; m++) {
    const out = detectSymptoms(supInput(T + m * MIN, m === 0 ? [2, 3, 4] : [2, 3, 4, 5, 6]), edge);
    if (m === 5) assert.deepEqual(kindsOf(out), ['edge-cluster'], 'fixture guard: shown at exactly the dwell');
    if (m === 6) assert.deepEqual(kindsOf(out), ['mesh-interference'], 'fixture guard: the mesh event matures on the next tick');
  }
  assert.equal(edge.get('10:edge-cluster')?.held, true, 'the cluster is held');
  const bad = [2, 3, 4, 5, 6];
  const mesh: SymptomState = new Map();
  for (let m = 0; m <= 6; m++) {
    const out = detectSymptoms(supInput(T + m * MIN, bad, m === 0 ? 0 : 2), mesh);
    if (m === 5) assert.deepEqual(kindsOf(out), ['mesh-interference'], 'fixture guard: shown at exactly the dwell');
    if (m === 6) assert.deepEqual(kindsOf(out), ['controller-degraded'], 'fixture guard: the controller event matures on the next tick');
  }
  assert.equal(mesh.get('mesh:mesh-interference')?.held, true, 'the mesh event is held');
  const quiet: SymptomState = new Map();
  const at = (now: number, status: NodeStatus) => input({ nodes: [node(1), node(7, { status, stats: { lastSeen: T - 7 * 3_600_000 } as never })], recent: new Map(), now });
  for (let m = 0; m <= 5; m++) detectSymptoms(at(T + m * MIN, NodeStatus.Alive), quiet);
  const e = quiet.get('7:quiet-node')!;
  assert.equal(e.lastSeen - e.since, DWELL_MS, 'fixture guard: shown at exactly the dwell');
  assert.deepEqual(detectSymptoms(at(T + 6 * MIN, NodeStatus.Dead), quiet).filter((s) => s.nodeId === 7).map((s) => s.kind), ['quiet-node'], 'the quiet-node is still shown');
});

test('EDGE-CLUSTER: a held cluster whose head degrades too under the event stays held, judged on its members alone; on the tick the event ends it is shown from its first since if the head looks healthy, and ends if the head still degrades (v0.82.0 review)', () => {
  // The head-healthy gate dropped the held candidate on the head's first
  // degrading tick, and the stale sweep deleted the key: "edge-cluster
  // cleared" while its three members still ran at 40 %. In a mesh-wide RF
  // event the head degrading too is the likely case.
  const state: SymptomState = new Map();
  for (let m = 0; m <= 6; m++) detectSymptoms(supInput(T + m * MIN, [2, 3, 4]), state);
  for (let m = 7; m <= 12; m++) detectSymptoms(supInput(T + m * MIN, [2, 3, 4, 5, 6]), state);
  assert.equal(state.get('10:edge-cluster')?.held, true, 'fixture guard: held under the mesh event');
  for (let m = 13; m <= 16; m++) {
    const out = detectSymptoms(supInput(T + m * MIN, [2, 3, 4, 5, 6, 10]), state);
    assert.deepEqual(kindsOf(out), ['mesh-interference'], `T+${m}: fixture guard, the event goes on`);
    assert.ok(state.has('10:return-path-degraded'), `T+${m}: fixture guard, the head degrades`);
    assert.deepEqual({ ...state.get('10:edge-cluster'), lastSeen: 0, hits: 0, onHead: 0 }, { onHead: 0, since: T, lastSeen: 0, hits: 0, held: true }, `T+${m}: still held, from its first since`);
  }
  // The event ends with the head healthy again: shown at once, from T.
  const back = detectSymptoms(supInput(T + 17 * MIN, [2, 3]), state);
  assert.deepEqual(kindsOf(back), ['edge-cluster']);
  assert.equal(back.find((s) => s.kind === 'edge-cluster')?.sinceMs, T, 'from its first since');
  // Under a controller event the same, and the event ends with the head still
  // degrading: the gate applies again, and the cluster ends as it would with
  // no event.
  const s2: SymptomState = new Map();
  for (let m = 0; m <= 6; m++) detectSymptoms(supInput(T + m * MIN, [2, 3, 4]), s2);
  for (let m = 7; m <= 12; m++) detectSymptoms(supInput(T + m * MIN, [2, 3, 4], 2), s2);
  assert.equal(s2.get('10:edge-cluster')?.held, true, 'fixture guard: held under the controller event');
  for (let m = 13; m <= 14; m++) detectSymptoms(supInput(T + m * MIN, [2, 3, 4, 10], 2), s2);
  assert.equal(s2.get('10:edge-cluster')?.held, true, 'held while its head degrades under the controller event');
  const end = detectSymptoms(supInput(T + 15 * MIN, [2, 3, 4, 10]), s2);
  assert.deepEqual(kindsOf(end), [], 'the controller event is over, and the head is not healthy: no cluster');
  assert.equal(s2.has('10:edge-cluster'), false, 'ended');
});

test('EDGE-CLUSTER: an arming cluster whose head is off the roster is dropped, so none matures across a mesh event at the head\'s return; a shown one is kept, held, under the event (v0.82.0 review)', () => {
  // The off-roster exemption kept any key under the event, so an arming one
  // matured on the head's return tick, dated from before the event. Since
  // round 35 an arming one is dropped as soon as its head leaves.
  const head = supNodes().find((n) => n.nodeId === 10)!;
  const away = (now: number, bad: number[]) => ({ ...supInput(now, bad), nodes: supNodes().filter((n) => n.nodeId !== 10) });
  const state: SymptomState = new Map();
  for (let m = 0; m <= 2; m++) detectSymptoms(supInput(T + m * MIN, [2, 3, 4]), state);
  assert.equal(state.get('10:edge-cluster')?.since, T, 'fixture guard: arming');
  for (let m = 3; m <= 7; m++) {
    const out = detectSymptoms(away(T + m * MIN, [2, 3, 4, 5, 6]), state);
    assert.deepEqual(kindsOf(out), [], `T+${m}: fixture guard, the mesh event arming`);
    assert.equal(state.has('10:edge-cluster'), false, `T+${m}: dropped while the head is away`);
  }
  const ev8 = detectSymptoms(away(T + 8 * MIN, [2, 3, 4, 5, 6]), state);
  assert.deepEqual(kindsOf(ev8), ['mesh-interference'], 'fixture guard: the event matures');
  assert.equal(state.has('10:edge-cluster'), false, 'nothing re-arms under the event, the head away or not');
  for (let m = 9; m <= 10; m++) detectSymptoms(away(T + m * MIN, [2, 3]), state);
  const ret = detectSymptoms({ ...supInput(T + 11 * MIN, [2, 3]), nodes: [...supNodes().filter((n) => n.nodeId !== 10), head] }, state);
  assert.deepEqual(kindsOf(ret), [], 'the head is back after the event: not shown at once');
  assert.equal(state.get('10:edge-cluster')?.since, T + 11 * MIN, 'armed afresh');
  // Shown before the head left: kept under the event, as the ledger and the Log need.
  const s2: SymptomState = new Map();
  for (let m = 0; m <= 6; m++) detectSymptoms(supInput(T + m * MIN, [2, 3, 4]), s2);
  for (let m = 7; m <= 13; m++) detectSymptoms(away(T + m * MIN, [2, 3, 4, 5, 6]), s2);
  assert.ok(s2.has('mesh:mesh-interference'), 'fixture guard: the event');
  assert.equal(s2.get('10:edge-cluster')?.since, T, 'a shown cluster whose head is away is kept under the event');
  assert.equal(s2.get('10:edge-cluster')?.held, true, 'held');
});

test('MESH: on the tick controller-degraded ends a held mesh-interference is judged afresh at the raise line — shown from its first since at it, withdrawn unjudged between the lines, ended under the release line (v0.82.0 review)', () => {
  // Judged at the release line, it was shown again from its first since at a
  // breadth that would not raise one: what it held through was outranked by
  // the serial evidence, so the hold proves nothing about it.
  const held = (): SymptomState => {
    const state: SymptomState = new Map();
    for (let m = 0; m <= 5; m++) detectSymptoms(supInput(T + m * MIN, [5, 6, 7, 8, 9]), state);
    for (let m = 6; m <= 11; m++) detectSymptoms(supInput(T + m * MIN, [5, 6, 7, 8, 9], 2), state);
    assert.equal(state.get('mesh:mesh-interference')?.held, true, 'fixture guard: held');
    return state;
  };
  const at = (state: SymptomState, bad: number[], told: string[]) =>
    detectSymptoms({ ...supInput(T + 12 * MIN, bad), heldExpired: (k) => { told.push(k); } }, state);
  // 3 of 13 (23 %): over the release line, under the raise line.
  {
    const state = held();
    const told: string[] = [];
    const out = at(state, [5, 6, 7], told);
    assert.deepEqual(kindsOf(out), [], 'not shown');
    assert.equal(state.has('mesh:mesh-interference'), false, 'dropped');
    assert.deepEqual(told, ['mesh:mesh-interference'], 'reported withdrawn, not ended');
    for (let m = 13; m <= 19; m++) assert.deepEqual(kindsOf(detectSymptoms(supInput(T + m * MIN, [5, 6, 7]), state)), [], `T+${m}: nothing arms under the raise line`);
    assert.equal(state.has('mesh:mesh-interference'), false);
  }
  // 5 of 13 (38 %): at the raise line, shown at once from T.
  {
    const state = held();
    const told: string[] = [];
    const out = at(state, [5, 6, 7, 8, 9], told);
    assert.equal(out.find((s) => s.kind === 'mesh-interference')?.sinceMs, T);
    assert.deepEqual(told, []);
  }
  // 7 of 20: exactly the raise line (35 %) is at it.
  {
    const ids = Array.from({ length: 20 }, (_, i) => i + 2);
    const of20 = (m: number, nak = 0): DetectInput => input({ nodes: [node(1), ...ids.map((i) => node(i, { stats: st([]) }))],
      recent: new Map(ids.map((i) => [i, window(T + m * MIN, 12, i <= 8 ? BAD : OK)] as [number, EvidenceSample[]])), ...nakCtrl(T + m * MIN, nak), now: T + m * MIN });
    const state: SymptomState = new Map();
    for (let m = 0; m <= 5; m++) detectSymptoms(of20(m), state);
    for (let m = 6; m <= 11; m++) detectSymptoms(of20(m, 2), state);
    assert.equal(state.get('mesh:mesh-interference')?.held, true, 'fixture guard: held at 7 of 20');
    const told: string[] = [];
    const out = detectSymptoms({ ...of20(12), heldExpired: (k) => { told.push(k); } }, state);
    assert.equal(out.find((s) => s.kind === 'mesh-interference')?.sinceMs, T);
    assert.deepEqual(told, []);
  }
  // 1 of 13: under the release line, an end, not a withdrawal.
  {
    const state = held();
    const told: string[] = [];
    assert.deepEqual(kindsOf(at(state, [5], told)), []);
    assert.equal(state.has('mesh:mesh-interference'), false);
    assert.deepEqual(told, [], 'an end is not withdrawn');
  }
});

test('quiet-node: after the hand-over, node-down raised through an Unknown reading keeps quiet-node off the node, and a later Dead reading hands nothing over again (v0.82.0 review)', () => {
  // Unknown is no reading, so node-down stays raised through it; quiet-node's
  // `status !== Dead` admitted Unknown, re-raised it beside node-down after
  // its dwell (two cards for one fault), and the next Dead reading logged a
  // second hand-over on a tick node-down did not newly raise.
  const seen = T - 7 * 3_600_000;
  const handed: [string, string][] = [];
  const at = (now: number, status: NodeStatus, lastSeen = seen) => input({
    nodes: [node(1), node(7, { status, stats: { lastSeen } as never })], recent: new Map(), now, handed,
  });
  const of = (out: Symptom[]) => out.filter((s) => s.nodeId === 7).map((s) => s.kind);
  const state: SymptomState = new Map();
  for (let m = 0; m <= 6; m++) detectSymptoms(at(T + m * MIN, NodeStatus.Alive), state);
  for (let m = 7; m <= 12; m++) detectSymptoms(at(T + m * MIN, NodeStatus.Dead), state);
  assert.deepEqual(handed, [['7:quiet-node', 'node-down']], 'fixture guard: handed over at the raise');
  for (let m = 13; m <= 20; m++) {
    assert.deepEqual(of(detectSymptoms(at(T + m * MIN, NodeStatus.Unknown), state)), ['node-down'], `T+${m}: node-down only`);
    assert.equal(state.has('7:quiet-node'), false, `T+${m}: no quiet-node arming beside it`);
  }
  for (let m = 21; m <= 22; m++) assert.deepEqual(of(detectSymptoms(at(T + m * MIN, NodeStatus.Dead), state)), ['node-down'], `T+${m}`);
  assert.equal(handed.length, 1, 'handed over once');
  // The node reads Alive, still silent: node-down ends, and quiet-node arms
  // its own dwell, as before.
  assert.deepEqual(of(detectSymptoms(at(T + 23 * MIN, NodeStatus.Alive), state)), []);
  for (let m = 24; m <= 28; m++) assert.deepEqual(of(detectSymptoms(at(T + m * MIN, NodeStatus.Alive), state)), [], `T+${m}: arming`);
  assert.deepEqual(of(detectSymptoms(at(T + 29 * MIN, NodeStatus.Alive), state)), ['quiet-node'], 'shown after its own dwell');
});

test('quiet-node: one whose node first reads Dead on the tick it would have matured was never shown — dropped, and nothing handed over (v0.82.0 review)', () => {
  // "Shown" is the state before this tick: an entry at lastSeen − since <
  // DWELL_MS had not been announced, whatever `now` reads.
  const handed: [string, string][] = [];
  const at = (now: number, status: NodeStatus) => input({
    nodes: [node(1), node(7, { status, stats: { lastSeen: T - 7 * 3_600_000 } as never })], recent: new Map(), now, handed,
  });
  const state: SymptomState = new Map();
  for (let m = 0; m <= 4; m++) detectSymptoms(at(T + m * MIN, NodeStatus.Alive), state);
  assert.equal(state.get('7:quiet-node')?.since, T, 'fixture guard: arming, one tick from its dwell');
  const out = detectSymptoms(at(T + 5 * MIN, NodeStatus.Dead), state);
  assert.equal(out.filter((s) => s.nodeId === 7).length, 0, 'not raised on a node already Dead');
  assert.equal(state.has('7:quiet-node'), false);
  for (let m = 6; m <= 10; m++) detectSymptoms(at(T + m * MIN, NodeStatus.Dead), state);
  const own = detectSymptoms(at(T + 11 * MIN, NodeStatus.Dead), state).filter((s) => s.nodeId === 7);
  assert.deepEqual(own.map((s) => s.kind), ['node-down'], 'fixture guard: node-down');
  assert.equal(own[0].problemSinceMs, undefined, 'raised on its own: no earlier problem to date it from');
  assert.deepEqual(handed, [], 'nothing to hand over');
});

test('at the production cadence (10-s ticks) a key arming for minutes is not shown: a quiet-node at a Dead reading, an edge cluster at a mesh event and a mesh-interference at a controller event are each dropped, not held (v0.82.0 review)', () => {
  // "Shown" is time since the dwell began, never a count of ticks: routePollMs
  // defaults to 10 s, so an arming key reaches six hits inside a minute.
  const S = 10_000;
  // quiet-node: arming 70 s, then Dead.
  {
    const state: SymptomState = new Map();
    const at = (now: number, status: NodeStatus) => input({ nodes: [node(1), node(7, { status, stats: { lastSeen: T - 7 * 3_600_000 } as never })], recent: new Map(), now });
    for (let t = 0; t <= 70 * 1000; t += S) detectSymptoms(at(T + t, NodeStatus.Alive), state);
    assert.ok((state.get('7:quiet-node')?.hits ?? 0) > 6, 'fixture guard: arming, many ticks');
    for (let t = 80 * 1000; t <= 400 * 1000; t += S) {
      const out = detectSymptoms(at(T + t, NodeStatus.Dead), state);
      assert.ok(!out.some((s) => s.kind === 'quiet-node'), `T+${t / 1000}s: no quiet-node on a Dead node`);
    }
  }
  // edge-cluster: arming 180 s when the mesh event matures.
  {
    const state: SymptomState = new Map();
    for (let t = 0; t < 120 * 1000; t += S) detectSymptoms(supInput(T + t, [5, 6, 7, 8, 9]), state);
    let out: Symptom[] = [];
    for (let t = 120 * 1000; t <= 300 * 1000; t += S) out = detectSymptoms(supInput(T + t, [2, 3, 4, 5, 6, 7, 8, 9]), state);
    assert.deepEqual(kindsOf(out), ['mesh-interference'], 'fixture guard: the event matured');
    assert.equal(state.has('10:edge-cluster'), false, 'the arming cluster is dropped, not held');
    out = detectSymptoms(supInput(T + 310 * 1000, [2, 3]), state);
    assert.deepEqual(kindsOf(out), [], 'the event over: the cluster arms afresh, not shown at once');
  }
  // mesh-interference: arming 180 s when controller-degraded matures.
  {
    const state: SymptomState = new Map();
    for (let t = 0; t < 120 * 1000; t += S) detectSymptoms(supInput(T + t, [], 2), state);
    let out: Symptom[] = [];
    for (let t = 120 * 1000; t <= 300 * 1000; t += S) out = detectSymptoms(supInput(T + t, [2, 3, 4, 5, 6], 2), state);
    assert.deepEqual(kindsOf(out), ['controller-degraded'], 'fixture guard: the controller event matured');
    assert.equal(state.has('mesh:mesh-interference'), false, 'the arming mesh event is reset, not held');
    out = detectSymptoms(supInput(T + 310 * 1000, [2, 3, 4, 5, 6]), state);
    assert.deepEqual(kindsOf(out), [], 'the controller event over: it arms afresh, not shown at once');
  }
});

test('diffSymptomLog: a key handed to another kind is logged handed over at info, not cleared, and only that key (v0.82.0 review)', () => {
  const logged = new Map([
    ['7:quiet-node', { severity: 'warn' as const, nodeId: 7, kind: 'quiet-node' as const }],
    ['9:quiet-node', { severity: 'warn' as const, nodeId: 9, kind: 'quiet-node' as const }],
  ]);
  const down: Symptom = { kind: 'node-down', nodeId: 7, severity: 'crit', sinceMs: T, basis: 'measured', evidence: [], narrative: 'Node 7 is marked Dead by the driver. More.' };
  const r = diffSymptomLog(logged, [down], new Set(), new Set(), new Map([['7:quiet-node', 'node-down' as const]]));
  assert.deepEqual(r.events, [
    { severity: 'error', nodeId: 7, text: 'node-down: Node 7 is marked Dead by the driver.' },
    { severity: 'info', nodeId: 7, text: 'quiet-node handed to node-down — the problem did not end' },
    { severity: 'info', nodeId: 9, text: 'quiet-node cleared' },
  ]);
  assert.deepEqual([...r.next.keys()], ['7:node-down']);
});

/* ── v0.26: s2-desync + the recency conjuncts (illusory-dwell fix) ───────── */

test('s2-desync: a SUSTAINED resync storm matures after dwell; 3× escalates to warn', () => {
  const nodes = [node(1), node(17)];
  // ~1.3 resyncs/min sliding with `now` — an ongoing storm (≥12 per 30m).
  // ~0.5/min sliding with `now` → ~15 per 30 m: over the 12 threshold, under
  // the 36 warn line. (Fractional per-sample counts are fine for the sum.)
  const inp = (now: number) => input({ nodes, recent: new Map([[17, window(now, 31, { dS2Resync: 0.5 })]]), now });
  const state: SymptomState = new Map();
  assert.equal(detectSymptoms(inp(T), state).filter((s) => s.kind === 's2-desync').length, 0, 'arming, not fired');
  const fired = settle(inp, state, T, 6);
  const s2 = fired.find((s) => s.kind === 's2-desync');
  assert.ok(s2, 'sustained storm fires after >5min dwell');
  assert.equal(s2!.nodeId, 17);
  assert.equal(s2!.severity, 'watch');
  // 3× the threshold escalates.
  const hot = (now: number) => input({ nodes, recent: new Map([[17, window(now, 31, { dS2Resync: 2 })]]), now });
  const hotFired = settle(hot, new Map(), T, 6);
  assert.equal(hotFired.find((s) => s.kind === 's2-desync')!.severity, 'warn');
});

/** A ring the way sampleEvidence fills it (v0.76.0 review): one sample a
 *  minute appended at the head, so known samples age out while unknown ones
 *  arrive — the lane is dark for t in [darkFrom, darkTo), and the first sample
 *  after a resume is still unknown, its window spanning the gap. */
function ring(now: number, rate: (t: number) => number, darkFrom = Infinity, darkTo = Infinity): EvidenceSample[] {
  const out: EvidenceSample[] = [];
  for (let m = 31; m >= 0; m--) {
    const t = now - m * MIN;
    out.push(ev({ t, dS2Resync: t >= darkFrom && t < darkTo ? null : rate(t) }));
  }
  return out;
}
const s2Of = (out: ReturnType<typeof detectSymptoms>) => out.find((x) => x.kind === 's2-desync');

test('s2-desync: a lane that goes dark one sample at a time HOLDS a matured symptom through a 5-min pause — same onset after resume, no episode churn (v0.76.0 review)', () => {
  const nodes = [node(1), node(17)];
  // ~15 per 30 min both ways: a fractional rate, and one resync every other minute.
  for (const [what, rate] of [['fractional', () => 0.5], ['alternating 0/1', (t: number) => (Math.round((t - T) / MIN) % 2 === 0 ? 1 : 0)]] as const) {
    const inp = (now: number) => input({ nodes, recent: new Map([[17, ring(now, rate, T + 7 * MIN, T + 13 * MIN)]]), now });
    const state: SymptomState = new Map();
    const first = s2Of(settle(inp, state, T, 6));
    assert.ok(first, `${what}: the storm matured`);
    for (let m = 7; m <= 45; m++) {
      const out = s2Of(detectSymptoms(inp(T + m * MIN), state));
      assert.ok(state.has('17:s2-desync'), `${what} m${m}: never cleared`);
      assert.equal(state.get('17:s2-desync')!.since, first!.sinceMs, `${what} m${m}: never re-armed`);
      if (m >= 14) assert.equal(out?.sinceMs, first!.sinceMs, `${what} m${m}: emitted with its original onset`);
    }
  }
});

test('s2-desync: an ARMED key is dropped by a hold — maturing on resume from its pre-dark start would be a dwell nobody watched (v0.76.0 review)', () => {
  const nodes = [node(1), node(17)];
  const told: string[] = [];
  const at = (now: number, r: EvidenceSample[]) => detectSymptoms({ ...input({ nodes, recent: new Map([[17, r]]), now }), heldExpired: (k) => { told.push(k); } }, state);
  const state: SymptomState = new Map();
  at(T, ring(T, () => 0.5));
  assert.equal(state.get('17:s2-desync')?.since, T, 'armed');
  at(T + MIN, ring(T + MIN, () => 0.5, T - 4 * MIN, T + 2 * MIN)); // the recent slice unseen
  assert.ok(!state.has('17:s2-desync'), 'an armed key is not held');
  assert.deepEqual(told, [], 'an armed key was never logged: nothing to withdraw (v0.82.0 review)');
  at(T + 2 * MIN, ring(T + 2 * MIN, () => 0.5));
  assert.equal(state.get('17:s2-desync')?.since, T + 2 * MIN, 'it arms afresh');
});

test('s2-desync: a long pause lets a held symptom go a whole window after it last breached (v0.76.0 review)', () => {
  const nodes = [node(1), node(17)];
  const inp = (now: number) => input({ nodes, recent: new Map([[17, ring(now, () => 0.5, T + 7 * MIN)]]), now });
  const state: SymptomState = new Map();
  settle(inp, state, T, 6);
  let lastSeen = 0;
  const told: string[] = [];
  for (let m = 7; m <= 50; m++) {
    detectSymptoms({ ...inp(T + m * MIN), heldExpired: (k) => { told.push(k); } }, state);
    const e = state.get('17:s2-desync');
    if (!e) {
      assert.ok(T + m * MIN - lastSeen > 30 * MIN, `m${m}: let go only past its deadline`);
      assert.deepEqual(told, ['17:s2-desync'], 'reported withdrawn on the tick it goes, not cleared (v0.82.0 review)');
      return;
    }
    assert.deepEqual(told, [], `m${m}: nothing withdrawn while kept`);
    if (!e.held) lastSeen = e.lastSeen;
    else assert.ok(T + m * MIN - e.lastSeen <= 30 * MIN, `m${m}: held within the deadline`);
  }
  assert.fail('a hold has a deadline');
});

test('s2-desync: after a hold, a storm still under way that reads below the threshold on a partly unseen window is kept; a fully seen quiet slice clears it (v0.76.0 review)', () => {
  const nodes = [node(1), node(17)];
  // 0.5/min until T+31, then nothing; dark from T+7 to T+20 (13 min): on
  // resume the known sum is ~9.5, under the 12 threshold.
  const inp = (now: number) => input({ nodes, recent: new Map([[17, ring(now, (t) => (t < T + 31 * MIN ? 0.5 : 0), T + 7 * MIN, T + 20 * MIN)]]), now });
  const state: SymptomState = new Map();
  const first = s2Of(settle(inp, state, T, 6))!;
  for (let m = 7; m <= 30; m++) {
    const out = s2Of(detectSymptoms(inp(T + m * MIN), state));
    if (m >= 21) {
      assert.equal(out?.sinceMs, first.sinceMs, `m${m}: kept with its onset`);
      assert.match(out!.evidence[0].value, /\(part of it unseen\)$/, `m${m}: and says the count is partial`);
    }
  }
  let cleared = -1;
  for (let m = 31; m <= 40 && cleared < 0; m++) {
    if (!s2Of(detectSymptoms(inp(T + m * MIN), state)) && !state.has('17:s2-desync')) cleared = m;
  }
  assert.equal(cleared, 36, 'cleared once a fully seen 5-min slice shows no resync');
});

test('s2-desync: the post-hold carry lasts only while the window still holds an unseen sample — then the threshold judges again (v0.76.0 review)', () => {
  const nodes = [node(1), node(17)];
  // Resumes at 0.3/min: recent resyncs every minute, but ~9.3 per 30 min, under 12.
  const inp = (now: number) => input({ nodes, recent: new Map([[17, ring(now, (t) => (t < T + 20 * MIN ? 0.5 : 0.3), T + 7 * MIN, T + 20 * MIN)]]), now });
  const state: SymptomState = new Map();
  settle(inp, state, T, 6);
  for (let m = 7; m <= 49; m++) detectSymptoms(inp(T + m * MIN), state);
  assert.ok(state.has('17:s2-desync'), 'm49: the unseen sample at T+19 is still in the window — carried');
  detectSymptoms(inp(T + 50 * MIN), state);
  assert.ok(!state.has('17:s2-desync'), 'm50: fully seen, and under the threshold');
});

test('heldSymptoms names what a dark lane holds; the episode lifecycle keeps it open without opening one, and the activity log does not call it cleared (v0.76.0 review)', () => {
  const state: SymptomState = new Map([
    ['17:s2-desync', { since: T, lastSeen: T, hits: 6, held: true }],
    ['18:s2-desync', { since: T, lastSeen: T, hits: 6 }],
    ['mesh:mesh-interference', { since: T, lastSeen: T, hits: 6, held: true }],
  ]);
  // A held mesh-scoped key is named too, with no node (v0.82.0 review: a
  // mesh-interference held under controller-degraded).
  assert.deepEqual(heldSymptoms(state), [{ key: '17:s2-desync', nodeId: 17, kind: 's2-desync' }, { key: 'mesh:mesh-interference', nodeId: null, kind: 'mesh-interference' }], 'held keys only');
  const pending = new Map<string, number>();
  const open = [{ key: '17:s2-desync', nodeId: 17, kind: 's2-desync' as const }];
  for (let m = 0; m <= 30; m++) {
    const plan = planEpisodeLifecycle([{ nodeId: 17, kind: 's2-desync', held: true }, { nodeId: 19, kind: 's2-desync', held: true }], open, pending, T + m * MIN, 10 * MIN);
    assert.deepEqual(plan.toResolve, [], `m${m}: a held episode does not close`);
    assert.deepEqual(plan.toOpen, [], `m${m}: and a held symptom opens none`);
  }
  const logged = new Map([['17:s2-desync', { severity: 'watch' as const, nodeId: 17, kind: 's2-desync' as const }]]);
  const held = diffSymptomLog(logged, [], new Set(['17:s2-desync']));
  assert.deepEqual(held.events, [], 'not "cleared" while held');
  assert.ok(held.next.has('17:s2-desync'), 'and not logged as new on resume');
  assert.deepEqual(diffSymptomLog(logged, []).events.map((e) => e.text), ['s2-desync cleared']);
  // Its hold ran out unjudged: withdrawn, at info, and gone from the map (v0.82.0 review).
  const gone = diffSymptomLog(logged, [], new Set(), new Set(['17:s2-desync']));
  assert.deepEqual(gone.events, [{ severity: 'info', nodeId: 17, text: 's2-desync withdrawn unjudged — its hold ran out with no verdict' }]);
  assert.equal(gone.next.has('17:s2-desync'), false);
  // At info whatever the symptom's own severity, as a clearance is.
  const warned = new Map([['16:missed-replies', { severity: 'warn' as const, nodeId: 16, kind: 'missed-replies' as const }]]);
  assert.deepEqual(diffSymptomLog(warned, [], new Set(), new Set(['16:missed-replies'])).events,
    [{ severity: 'info', nodeId: 16, text: 'missed-replies withdrawn unjudged — its hold ran out with no verdict' }]);
  // Only a key the Log has said something about is withdrawn.
  assert.deepEqual(diffSymptomLog(new Map(), [], new Set(), new Set(['17:s2-desync'])).events, []);
  // Per key: another node's of the same kind, and another kind, judged clear on
  // the same call are cleared (v0.82.0 review).
  const three = new Map([
    ['17:s2-desync', { severity: 'watch' as const, nodeId: 17, kind: 's2-desync' as const }],
    ['19:s2-desync', { severity: 'watch' as const, nodeId: 19, kind: 's2-desync' as const }],
    ['5:route-churn', { severity: 'watch' as const, nodeId: 5, kind: 'route-churn' as const }],
  ]);
  assert.deepEqual(diffSymptomLog(three, [], new Set(), new Set(['17:s2-desync'])).events.map((e) => `${e.nodeId}: ${e.text}`).sort(),
    ['17: s2-desync withdrawn unjudged — its hold ran out with no verdict', '19: s2-desync cleared', '5: route-churn cleared']);
});

test('s2-desync: a single burst that STOPPED never matures (recency conjunct)', () => {
  const nodes = [node(1), node(17)];
  // 15 resyncs in one old sample; quiet padding keeps the ring populated. The
  // burst is inside the 30-min lookback the whole test, but outside the 5-min
  // recency slice — pre-fix semantics (lookback alone) would fire at T+5m.
  const burst = [
    ...window(T, 31, { dS2Resync: 0 }).slice(0, -1),
    ev({ dS2Resync: 15, t: T - 6 * MIN }),
  ];
  const inp = (now: number) => input({ nodes, recent: new Map([[17, burst]]), now });
  const fired = settle(inp, new Map(), T, 8);
  assert.equal(fired.filter((s) => s.kind === 's2-desync').length, 0, 'a dead burst must not mature into "persistent"');
});

test('dead-flap: a burst outside the dwell horizon de-asserts (recency conjunct)', () => {
  const nodes = [node(1), node(6)];
  // 3 flaps, all 8-9 minutes ago: inside the 10-min lookback, outside the
  // 5-min recency slice. Pre-fix this armed at T and fired at T+5m.
  const stale = [
    ...window(T, 12, { dFlaps: 0 }).slice(0, -3),
    ev({ dFlaps: 2, t: T - 9 * MIN }),
    ev({ dFlaps: 1, t: T - 8 * MIN }),
  ];
  const inp = (now: number) => input({ nodes, recent: new Map([[6, stale]]), now });
  const fired = settle(inp, new Map(), T, 6);
  assert.equal(fired.filter((s) => s.kind === 'dead-flap').length, 0, 'stale flap burst must not fire');
  // Control: the same 3 flaps with one INSIDE the recency slice still fires.
  const live = [
    ...window(T, 12, { dFlaps: 0 }).slice(0, -3),
    ev({ dFlaps: 2, t: T - 9 * MIN }),
    ev({ dFlaps: 1, t: T - 1 * MIN }),
  ];
  void live;
  // An ONGOING storm: all three flaps slide with `now`, so the window keeps
  // seeing 3 and the newest is always inside the dwell horizon.
  const liveInp = (now: number) => input({
    nodes,
    recent: new Map([[6, [
      ...window(now, 12, { dFlaps: 0 }).slice(0, -3),
      ev({ dFlaps: 2, t: now - 4 * MIN }),
      ev({ dFlaps: 1, t: now - 1 * MIN }),
    ]]]),
    now,
  });
  const state: SymptomState = new Map();
  const liveFired = settle(liveInp, state, T, 6);
  assert.ok(liveFired.find((s) => s.kind === 'dead-flap'), 'an ONGOING flap storm still fires');
});

test('return-path-degraded: a rate whose bad half went quiet de-asserts (recency conjunct)', () => {
  const nodes = [node(1), node(6)];
  // Heavy timeouts 8-12 minutes ago, clean traffic since: the 10-min windowed
  // rate stays anomalous for a while, but zero timeouts in the last 5 min
  // means the problem is history — pre-fix the dwell matured on it anyway.
  const cold = (now: number) => {
    const samples = window(now, 12, { dTx: 100, dTimeout: 0 }).map((s) =>
      now - s.t >= 8 * MIN ? { ...s, dTimeout: 60 } : s,
    );
    return input({ nodes, recent: new Map([[6, samples]]), now });
  };
  const fired = settle(cold, new Map(), T, 6);
  assert.equal(fired.filter((s) => s.kind === 'return-path-degraded').length, 0, 'cold timeout burst must not mature');
});

test('return-path-degraded armed before an undecidable gap does not mature on the first breach after it', () => {
  // Armed, then fewer than 20 sends in 10 minutes for an hour: dwell() is
  // never called, so the entry keeps its pre-gap `since`. The first evaluable
  // breach after the gap then matured at once, dated an hour back: a dwell
  // nobody watched (the shape s2-desync drops on a dark lane's resume).
  const nodes = [node(1), node(6)];
  const timeline: EvidenceSample[] = [];
  // 15 good sends, then 9 minutes on 6 sends with 4 timeouts: 21 sends, 19 %.
  const burst = (at: number) => {
    timeline.push(ev({ t: at, dTx: 15, dTimeout: 0 }));
    timeline.push(ev({ t: at + 9 * MIN, dTx: 6, dTimeout: 4 }));
  };
  const inp = (now: number) => input({ nodes, recent: new Map([[6, timeline.filter((s) => s.t <= now)]]), now });
  const state: SymptomState = new Map();
  const rpd = (out: Symptom[]) => out.filter((s) => s.kind === 'return-path-degraded' && s.nodeId === 6);

  burst(T);
  assert.equal(rpd(detectSymptoms(inp(T + 9 * MIN), state)).length, 0);
  assert.ok(state.has('6:return-path-degraded'), 'precondition: armed');
  // The 15-send sample leaves the window at T + 11: undecidable for an hour,
  // the sweep's one answered ping every 10 minutes.
  for (let m = 10; m <= 70; m++) {
    if (m % 10 === 0) timeline.push(ev({ t: T + m * MIN, dTx: 1, dTimeout: 0 }));
    assert.equal(rpd(detectSymptoms(inp(T + m * MIN), state)).length, 0);
  }
  // The same burst again: one evaluable breaching window.
  const resume = T + 71 * MIN;
  burst(resume - 9 * MIN);
  const first = rpd(detectSymptoms(inp(resume), state));
  assert.deepEqual(first.map((s) => s.sinceMs), [],
    `matured on the first evaluable tick after an hour unseen, dated ${first.length ? (resume - first[0].sinceMs) / MIN : 0} min back`);
});

test('return-path-degraded keeps its dwell through a window under the floor for less than the dwell', () => {
  // A node whose traffic hovers about the 20-send floor: thin for three
  // minutes mid-dwell, then breaching again. The dwell it armed holds.
  const nodes = [node(1), node(6)];
  const timeline: EvidenceSample[] = [
    ev({ t: T, dTx: 15, dTimeout: 0 }),
    ev({ t: T + 9 * MIN, dTx: 6, dTimeout: 4 }),
  ];
  const inp = (now: number) => input({ nodes, recent: new Map([[6, timeline.filter((s) => s.t <= now)]]), now });
  const state: SymptomState = new Map();
  const rpd = (out: Symptom[]) => out.filter((s) => s.kind === 'return-path-degraded' && s.nodeId === 6);
  // Evaluable at T+9 and T+10 (21 sends); 6 sends from T+11.
  for (let m = 9; m <= 13; m++) assert.equal(rpd(detectSymptoms(inp(T + m * MIN), state)).length, 0);
  assert.equal(state.get('6:return-path-degraded')?.since, T + 9 * MIN, 'precondition: armed at T+9, kept through T+11..T+13');
  timeline.push(ev({ t: T + 14 * MIN, dTx: 16, dTimeout: 4 }));
  const fired = rpd(detectSymptoms(inp(T + 14 * MIN), state));
  assert.deepEqual(fired.map((s) => s.sinceMs), [T + 9 * MIN], 'matures on its own dwell, dated from when it armed');
});

test('chronic-return-path keeps its verdict across an undecidable gap without holding the node out of learning through it', () => {
  // The chronic dwell is built from evaluable bursts days apart (v0.14
  // review), so a gap between them is part of it. The node is quarantined
  // only while a tick has judged the entry breaching within the dwell.
  const nodes = [node(1), node(6)];
  const timeline: EvidenceSample[] = [];
  const burst = (at: number) => {
    timeline.push(ev({ t: at, dTx: 15, dTimeout: 0 }));
    timeline.push(ev({ t: at + 9 * MIN, dTx: 6, dTimeout: 4 }));
  };
  const inp = (now: number) => input({ nodes, recent: new Map([[6, timeline.filter((s) => s.t <= now)]]), now });
  const state: SymptomState = new Map();
  const chronic = () => ({ ...state.get('6:chronic-return-path') });
  burst(T);
  burst(T + 62 * MIN);
  detectSymptoms(inp(T + 9 * MIN), state);
  detectSymptoms(inp(T + 10 * MIN), state);
  const armed = { since: T + 9 * MIN, lastSeen: T + 10 * MIN, hits: 2 };
  assert.deepEqual(chronic(), armed, 'precondition: 19 % over 21 sends, judged twice');
  for (let m = 11; m <= 15; m++) {
    detectSymptoms(inp(T + m * MIN), state);
    assert.ok(armingNodes(state, T + m * MIN).has(6), `T+${m}: judged breaching within the dwell, still arming`);
  }
  for (let m = 16; m <= 70; m++) {
    detectSymptoms(inp(T + m * MIN), state);
    assert.deepEqual([...state.keys()].filter((k) => k.startsWith('6:')), ['6:chronic-return-path'], `T+${m}`);
    assert.equal(armingNodes(state, T + m * MIN).has(6), false, `T+${m}: unjudged for longer than the dwell, not arming`);
  }
  assert.deepEqual(chronic(), armed, 'the chronic entry is kept as it stood');
  detectSymptoms(inp(T + 71 * MIN), state);
  assert.deepEqual(chronic(), { since: T + 9 * MIN, lastSeen: T + 71 * MIN, hits: 3 }, 'the next evaluable burst extends the same chronic dwell');
  assert.ok(armingNodes(state, T + 71 * MIN).has(6), 'and arms the node again');
});

test('armingNodes leaves out only a chronic-return-path entry unjudged for longer than the dwell', () => {
  const stale = { since: T - 60 * MIN, lastSeen: T - DWELL_MS - 1, hits: 5 };
  const state: SymptomState = new Map([
    ['6:chronic-return-path', { ...stale }],
    ['7:chronic-return-path', { ...stale, lastSeen: T - DWELL_MS }],
    ['8:rtt-degraded', { ...stale, held: true as const }],
    ['9:s2-desync', { ...stale, held: true as const }],
    ['10:node-down', { ...stale }],
    ['11:return-path-degraded', { ...stale }],
  ]);
  assert.deepEqual([...armingNodes(state, T)].sort((a, b) => a - b), [7, 8, 9, 10, 11]);
});

test('rtt-degraded: one old in-window outlier does not arm; a RECENT outlier does where no confirmation can reach the node', () => {
  const nodes = [node(1), node(6)];
  // Newest FRESH rtt reading is a 300ms outlier — but it is 7 minutes old.
  // (v0.78.0: over a held 30 ms average, so it is a raw round trip, and the
  // node is not confirmable, so one slow round trip may start the breach.)
  const stale = [
    ...window(T, 12, { rtt: 30, fresh: false }).slice(0, -1),
    ev({ rtt: 300, fresh: true, t: T - 7 * MIN }),
  ];
  const staleInp = (now: number) => input({ nodes, recent: new Map([[6, stale]]), now });
  assert.equal(settle(staleInp, new Map(), T, 6).filter((s) => s.kind === 'rtt-degraded').length, 0, 'a 7-min-old outlier must not arm the dwell');
  // The same outlier kept fresh within the dwell horizon fires.
  const liveInp = (now: number) => input({
    nodes,
    recent: new Map([[6, [...window(now, 12, { rtt: 30, fresh: false }).slice(0, -1), ev({ rtt: 300, fresh: true, t: now - MIN })]]]),
    now,
  });
  const state: SymptomState = new Map();
  assert.ok(settle(liveInp, state, T, 6).find((s) => s.kind === 'rtt-degraded'), 'a recent outlier still fires');
});

test('dead-flap: a finished burst de-asserts — the dwell cannot mature on stale evidence (v0.26)', () => {
  const state: SymptomState = new Map();
  const T9 = T + 9 * 60_000;
  // Three flaps in ONE old sample — inside the 10-min lookback but outside the
  // 5-min dwell horizon by evaluation time. Pre-v0.26 the windowed count kept
  // "breaching" for the whole lookback, so the dwell matured off a burst that
  // had already stopped.
  const burst = [
    ev({ t: T9 - 8 * 60_000, dFlaps: 3, fresh: true }),
    ...window(T9, 4, { dFlaps: 0 }),
  ];
  const inp = (now: number): DetectInput =>
    input({ nodes: [node(5)], recent: new Map([[5, burst]]), now });
  // Arm with the burst 2 min old (recent → legitimately breaching), a full
  // 6 min before the final evaluation — enough for the dwell to elapse, so a
  // reverted conjunct (still "breaching" at T9) WOULD fire and be caught.
  detectSymptoms(inp(T9 - 6 * 60_000), state);
  // …then evaluate with the burst 8 min stale: the recency conjunct must have
  // DE-ASSERTED the breach, so no dead-flap fires despite the elapsed dwell.
  const out = detectSymptoms(inp(T9), state);
  assert.ok(!out.some((sy) => sy.kind === 'dead-flap'),
    'a stale flap burst matured a "persistent" dead-flap through the dwell');

  // Control: same totals but flapping STILL ACTIVE inside the dwell horizon.
  const active = [
    ev({ t: T9 - 8 * 60_000, dFlaps: 2, fresh: true }),
    ev({ t: T9 - 2 * 60_000, dFlaps: 1, fresh: true }),
  ];
  const st2: SymptomState = new Map();
  const inp2 = (now: number): DetectInput =>
    input({ nodes: [node(5)], recent: new Map([[5, active]]), now });
  detectSymptoms(inp2(T9 - 6 * 60_000), st2);
  const out2 = detectSymptoms(inp2(T9), st2);
  assert.ok(out2.some((sy) => sy.kind === 'dead-flap'), 'control: an ACTIVE flap pattern must still fire');
});

test('rtt-degraded still fires for a node that talks less often than the dwell (v0.26 regression guard)', () => {
  // A v0.26 draft gated this detector on `now - obs.t <= DWELL_MS`. Since
  // dwell() stamps `since` at the tick the reading lands, maturing needs
  // `now - since >= DWELL_MS` while that conjunct needs the reading to be
  // NEWER than DWELL_MS — satisfiable only if a second fresh breaching reading
  // arrives inside the same 5 minutes. Any battery or low-traffic node
  // reporting every 6-10 min could then never fire again. RTT is a LEVEL, not
  // an event count: latestFresh already bounds staleness at WINDOW_MS.
  const T2 = T + 30 * 60_000;
  const norm = baselineStub({ rttNormal: () => ({ ready: true, median: 30, scale: 8 }) });
  // ONE fresh breaching observation, 8 minutes old — inside WINDOW_MS(10m),
  // older than DWELL_MS(5m). This is the ONLY reading a 10-min-cadence node has.
  // (v0.78.0: one 300 ms round trip over a settled 30 ms average, on a node no
  // confirmation can reach, so the newest round trip alone starts the breach.)
  const sparse = [ev({ t: T2 - 40 * 60_000, rtt: 30, fresh: true }), ev({ t: T2 - 8 * 60_000, rtt: 97.5, dTx: 1, fresh: true })];
  const inp = (now: number): DetectInput =>
    input({ nodes: [node(9)], recent: new Map([[9, sparse]]), baselines: norm, now });
  detectSymptoms(inp(T2 - 7 * 60_000), new Map()); // arm
  const state: SymptomState = new Map();
  detectSymptoms(inp(T2 - 7 * 60_000), state);
  const out = detectSymptoms(inp(T2 - 60_000), state); // dwell elapsed
  assert.ok(out.some((s) => s.kind === 'rtt-degraded'),
    'a sparsely-reporting node with a sustained bad RTT never surfaced');
});

/* ── rtt-degraded vs a driver restart's seed (v0.77.1) ─────────────────────
 *
 * zwave-js re-seeds each node's RTT average on every restart with one
 * measurement from the restart burst; on the reference mesh that seed sat at
 * 0.7–1.3 s against a 20–60 ms normal and re-tripped rtt-degraded for hours.
 * `commandsTX` counts the measurements in the average, so the seed's leftover
 * is bounded by 0.75^(commandsTX−1) × (RTT_SEED_MAX_MS − median).
 */

/** A node whose driver has sent `tx` acknowledged transmissions since it started. */
const txNode = (id: number, tx: number): NodeSnapshot => node(id, { stats: { commandsTX: tx } as never });
/** Six minutes of a node at `rtt` against `median`±8, after `tx` transmissions;
 *  `seed` is the first fresh reading the store saw in this driver lifetime. */
const rttRun = (tx: number, rtt: number, seed?: RttSeed, median = 30) => {
  const bl = baselineStub({ rtt: { median, scale: 8, ready: true, days: 5 } });
  const state: SymptomState = new Map();
  const inp = (now: number) => input({
    nodes: [node(1), txNode(6, tx)], recent: new Map([[6, risingRtt(now, 10, rtt)]]), baselines: bl, now,
    rttSeed: seed ? new Map([[6, seed]]) : undefined,
  });
  const fired = settle(inp, state, T, 6).find((s) => s.kind === 'rtt-degraded');
  return { fired, state };
};
const rttFires = (tx: number, rtt: number, seed?: RttSeed, median?: number): Symptom | undefined => rttRun(tx, rtt, seed, median).fired;

test('rttRestartResidue: the seed weighs 0.75^(commandsTX−1); no transmission yet, no allowance', () => {
  assert.equal(rttRestartResidue(1, 30), RTT_SEED_MAX_MS - 30, 'one measurement IS the seed');
  assert.equal(rttRestartResidue(2, 30), 0.75 * (RTT_SEED_MAX_MS - 30));
  assert.equal(rttRestartResidue(12, 30), 0.75 ** 11 * (RTT_SEED_MAX_MS - 30));
  assert.equal(rttRestartResidue(12.9, 30), rttRestartResidue(12, 30), 'a counter is whole');
  assert.equal(rttRestartResidue(1, RTT_SEED_MAX_MS + 5), 0, 'a median above the ceiling leaves nothing to allow');
  // emptyStats() reads commandsTX 0, and so does a driver that has not sent yet:
  // no measurement in this lifetime, so a held reading is from before it.
  assert.equal(rttRestartResidue(0, 30), 0, 'no transmission in this lifetime, nothing for a seed to be in');
  assert.equal(rttRestartResidue(Number.NaN, 30), 0);
  assert.equal(rttRestartResidue(undefined as never, 30), 0);
  assert.ok(rttRestartResidue(30, 30) < 1, 'it has decayed to nothing by the 30th transmission');
});

test('rttRestartResidue: the first reading seen this lifetime bounds what came before it exactly', () => {
  // a0 at k0 is 0.75^(k−k0) of the average at k, so that much of the excess is the past.
  assert.equal(rttRestartResidue(9, 54, { k0: 1, a0: 1390 }), 0.75 ** 8 * (1390 - 54), 'tighter than the ceiling');
  assert.equal(rttRestartResidue(7, 27, { k0: 2, a0: 27 }), 0, 'a normal first reading leaves no allowance');
  assert.equal(rttRestartResidue(7, 27, { k0: 2, a0: 20 }), 0, 'nor does one below the median');
  assert.equal(rttRestartResidue(4, 30, { k0: 1, a0: 2600 }), rttRestartResidue(4, 30), 'the ceiling still caps a seed above 2 s');
  assert.equal(rttRestartResidue(40, 30, { k0: 38, a0: 900 }), rttRestartResidue(40, 30),
    'a reading first seen mid-lifetime never widens the ceiling');
  assert.equal(rttRestartResidue(5, 30, { k0: 9, a0: 30 }), rttRestartResidue(5, 30), 'a seed from a later count is not this lifetime\'s');
});

test('rttFoldResidue: a band with a median is the yardstick the fold uses, as the detector does once the band graduates (v0.77.3)', () => {
  const seed = { k0: 3, a0: 900 };
  assert.equal(rttFoldResidue(4, 900, { median: 25 }, seed), rttRestartResidue(4, 25, seed));
  assert.equal(rttFoldResidue(4, 900, { median: 5 }, seed), rttRestartResidue(4, 5, seed), 'the first bin\'s centre is a median');
});

test('rttFoldResidue: an empty band measures the seed against what the driver averaged after it (v0.77.3)', () => {
  // With r = 0.75^(k − k0) the average is r·a0 + (1 − r)·mean-since-seed, so
  // the seed's share of the reading is reading − mean-since-seed.
  for (const norm of [{ median: 0 }, null]) {
    assert.equal(rttFoldResidue(4, 900, norm, { k0: 3, a0: 900 }), 0, 'steady since a normal seed: nothing');
    assert.equal(rttFoldResidue(8, 40, norm, { k0: 3, a0: 40 }), 0, 'not 0.75^5 × 40 = 9.5 ms against a median of 0');
    // Node 63's 1390 ms seed over ~25 ms, one transmission on: the mean since
    // it is (1048.8 − 0.75 × 1390) / 0.25 = 25.2, and the seed's share 1023.6.
    assert.ok(Math.abs(rttFoldResidue(2, 1048.8, norm, { k0: 1, a0: 1390 }) - 1023.6) < 1e-9);
    assert.ok(Math.abs(rttFoldResidue(10, 127.5, norm, { k0: 1, a0: 1390 }) - (127.5 - (127.5 - 0.75 ** 9 * 1390) / (1 - 0.75 ** 9))) < 1e-9);
  }
});

test('rttFoldResidue: the seed reading, and a node with no seed, are measured against 0 (v0.77.3)', () => {
  // Nothing has been measured since the seed, so it cannot be told from the
  // restart; held while the ceiling says the restart can still be in it.
  assert.equal(rttFoldResidue(3, 40, { median: 0 }, { k0: 3, a0: 40 }), 40);
  assert.equal(rttFoldResidue(25, 40, { median: 0 }, { k0: 25, a0: 40 }), rttRestartResidue(25, 0), 'capped by the ceiling');
  assert.equal(rttFoldResidue(3, 40, null, null), rttRestartResidue(3, 0));
  assert.equal(rttFoldResidue(2, 40, null, { k0: 3, a0: 40 }), rttRestartResidue(2, 0), 'a seed from a later count is no seed');
  assert.equal(rttFoldResidue(0, 40, null, { k0: 1, a0: 40 }), 0, 'no transmission, no allowance');
});

test('rtt-degraded: a seed-sized reading right after a driver restart neither fires nor arms; the same reading on a settled average fires', () => {
  // 600 ms against 30±8. After 3 transmissions the seed can still add
  // 0.5625 × 1970 ≈ 1108 ms; after 500 it can add nothing.
  const early = rttRun(3, 600);
  assert.equal(early.fired, undefined, 'the restart seed alone explains it');
  assert.equal(early.state.has('6:rtt-degraded'), false, 'no dwell is kept');
  assert.equal(armingNodes(early.state, T + 6 * MIN).has(6), false, 'so the node is not arming, and its baselines are not frozen');
  assert.ok(rttFires(500, 600), 'a settled average that high is the link');
});

test('rtt-degraded: a node whose first reading after the restart was normal gets its full sensitivity back', () => {
  // 27±8, first reading 27 ms at tx 2, then the link degrades: 237 ms at tx 7.
  // The ceiling alone would allow 0.75^6 × 1973 ≈ 351 ms and hide it.
  assert.ok(rttFires(7, 237, { k0: 2, a0: 27 }, 27), 'nothing the restart measured explains 237 ms');
  assert.equal(rttFires(7, 237, undefined, 27), undefined, 'the ceiling alone would have hidden it');
});

test('rtt-degraded: under a large seed, the excess measured after it still fires', () => {
  // 54±8 (threshold 86), seed 1390 at tx 1. At tx 9 a normal link reads
  // 54 + 0.75^8 × 1336 ≈ 187.8 and the allowance is exactly that 133.8.
  const seed = { k0: 1, a0: 1390 };
  assert.equal(rttFires(9, 187, seed, 54), undefined, 'the seed decaying on a normal link is quiet');
  assert.ok(rttFires(9, 248, seed, 54), '60 ms of new excess over the decay fires (248 − 133.8 > 86)');
  assert.equal(rttFires(9, 248, undefined, 54), undefined, 'the 2 s ceiling (195 ms here) would have hidden it');
});

test('rtt-degraded: a large real slowdown still fires inside the restart window, and says how much it allowed for', () => {
  // 12 transmissions in: allowance 0.75^11 × 1970 ≈ 83 ms; 400 − 83 is far over 30 + 4×8.
  const s = rttFires(12, 400);
  assert.ok(s, 'an excess beyond anything the seed could add is not hidden');
  assert.deepEqual(s.evidence.find((e) => e.label === 'restart allowance'),
    { label: 'restart allowance', value: '83ms (12 tx since driver start)' });
  assert.equal(rttFires(500, 400)?.evidence.some((e) => e.label === 'restart allowance'), false,
    'a settled average carries no allowance row');
});

test('rtt-degraded: the allowance is subtracted before the usual test, to the millisecond', () => {
  // threshold 30 + 4×8 = 62; allowance at 12 tx = 0.75^11 × 1970 = 83.20 ms.
  assert.equal(rttFires(12, 145), undefined, '145 − 83.20 = 61.80 is under 62');
  assert.ok(rttFires(12, 146), '146 − 83.20 = 62.80 is over 62');
});

/* ── rtt-degraded needs two slow round trips (v0.78.0) ─────────────────────
 *
 * The driver's average keeps 0.75 of itself per transmission, so ONE frame
 * above median + 16 scales lifts it over median + 4 scales alone. 14 of 30
 * episodes in the 13-day reference archive were that, each spending a burst.
 */

/** A sparse ring that follows the driver's rule: a settled `base` average 30
 *  minutes before the first round trip, then each round trip as its own
 *  sample (one transmission each), its average rounded as the driver does. */
function trips(base: number, list: { t: number; raw: number }[]): EvidenceSample[] {
  let avg = base;
  const out = [ev({ t: list[0].t - 30 * MIN, rtt: base, dTx: 1 })];
  for (const f of list) {
    avg = Math.round((0.75 * avg + 0.25 * f.raw) * 10) / 10;
    out.push(ev({ t: f.t, rtt: avg, dTx: 1 }));
  }
  return out;
}
/** Run the detector each minute over [from, to] against 30±8 (line 62) and
 *  report what rtt-degraded did. `ring(now)` gives the samples seen at `now`. */
function rttTicks(ring: (now: number) => EvidenceSample[], from: number, to: number, confirmable?: boolean, baselines?: BaselineStore) {
  const state: SymptomState = new Map();
  const suspects: { id: number; raw: number }[] = [];
  const asked: number[] = [];
  const overLine: number[] = [];
  const over: number[] = [];
  let fired: Symptom | undefined;
  let firstAt: number | null = null;
  let armedAt: number | null = null;
  for (let now = from; now <= to; now += MIN) {
    const before = suspects.length;
    const ob = overLine.length;
    const out = detectSymptoms(input({ nodes: [node(1), node(6)], recent: new Map([[6, ring(now).filter((x) => x.t <= now)]]), now, confirmable, suspects, overLine, baselines }), state);
    if (suspects.length > before) asked.push(now);
    if (overLine.length > ob) over.push(now);
    if (armedAt == null && state.has('6:rtt-degraded')) armedAt = now;
    const f = out.find((x) => x.kind === 'rtt-degraded');
    if (f && firstAt == null) { firstAt = now; fired = f; }
  }
  return { fired, firstAt, armedAt, suspects, asked, over, state };
}

test('rtt-degraded: one slow round trip asks for a confirmation and starts nothing (v0.78.0)', () => {
  // 300 ms over 30: the average reads 97.5 against a line of 62 for ten minutes.
  const r = rttTicks(() => trips(30, [{ t: T, raw: 300 }]), T, T + 9 * MIN, true);
  assert.equal(r.firstAt, null, 'one slow round trip is not a slowdown');
  assert.equal(r.armedAt, null, 'nor does it arm the dwell');
  assert.ok(r.suspects.length > 0, 'the caller is asked for a second look');
  assert.ok(r.suspects.every((x) => x.id === 6 && x.raw === 300), 'about that round trip');
});

test('rtt-degraded: a slow second round trip starts the dwell where it lands, and fires five minutes later (v0.78.0)', () => {
  const ring = () => trips(30, [{ t: T, raw: 300 }, { t: T + MIN, raw: 280 }]);
  const r = rttTicks(ring, T, T + 8 * MIN, true);
  assert.equal(r.armedAt, T + MIN, 'the dwell starts on the second round trip, not before');
  assert.equal(r.firstAt, T + 6 * MIN, 'and matures DWELL_MS after it');
  assert.equal(r.fired!.sinceMs, T + MIN);
  assert.deepEqual(r.asked, [T], 'a confirmation is asked only while one round trip stands alone');
  assert.deepEqual(r.fired!.evidence.find((e) => e.label === 'newest round trips'), { label: 'newest round trips', value: '280, 300ms' });
  assert.deepEqual(r.fired!.evidence.map((e) => e.label), ['RTT', 'baseline', 'newest round trips'],
    'the yardstick before the round trips: REMEDY cuts the row at its width');
});

test('rtt-degraded: a normal round trip after the slow one ends the question while the average is still high (v0.78.0)', () => {
  // 696 then 27: the average still reads 154.1 > 62, the tail of one frame.
  const r = rttTicks(() => trips(30, [{ t: T, raw: 696 }, { t: T + MIN, raw: 27 }]), T, T + 9 * MIN, true);
  assert.equal(r.firstAt, null);
  assert.equal(r.armedAt, null);
  assert.deepEqual(r.asked, [T], 'nothing more is asked once the newest round trip is normal');
});

test('rtt-degraded: the two NEWEST round trips decide, and both must be over the line (v0.78.0)', () => {
  // All three already in the ring at the first look: two slow ones, then a normal one.
  const late = rttTicks(() => trips(30, [{ t: T - 3 * MIN, raw: 300 }, { t: T - 2 * MIN, raw: 300 }, { t: T - MIN, raw: 27 }]), T, T + 7 * MIN, true);
  assert.equal(late.armedAt, null, 'two slow round trips behind a normal one start nothing');
  const older = rttTicks(() => trips(30, [{ t: T - 2 * MIN, raw: 300 }, { t: T - MIN, raw: 60 }]), T, T + 7 * MIN, true);
  assert.equal(older.armedAt, null, '300 then 60 (under 62): the newest is not slow');
  assert.deepEqual(older.asked, [], 'and nothing is asked');
  const newer = rttTicks(() => trips(30, [{ t: T - 2 * MIN, raw: 60 }, { t: T - MIN, raw: 300 }]), T, T + 7 * MIN, true);
  assert.equal(newer.armedAt, null, '60 then 300: the one before it is not slow');
  assert.ok(newer.asked.length > 0, 'so the slow one asks for a confirmation');
});

test('rtt-degraded: once started, the average alone holds the breach through a normal round trip, and asks nothing more (v0.78.0)', () => {
  // 300, 280 start it at T+1; 27 at T+2 leaves the average at 114.1 > 62, and
  // a lone slow 300 after it at T+3 is part of a breach already running.
  const ring = (now: number) => trips(30, [{ t: T, raw: 300 }, { t: T + MIN, raw: 280 }, { t: T + 2 * MIN, raw: 27 }, { t: T + 3 * MIN, raw: 300 }]).filter((x) => x.t <= now);
  const r = rttTicks(ring, T, T + 7 * MIN, true);
  assert.equal(r.firstAt, T + 6 * MIN, 'a level is not re-proven on every frame');
  assert.deepEqual(r.fired!.evidence.find((e) => e.label === 'newest round trips')!.value, '300, 27ms');
  assert.deepEqual(r.asked, [T], 'a running breach asks for no confirmation');
});

test('rtt-degraded: where no confirmation can reach the node, the newest round trip alone starts it, never a normal one (v0.78.0)', () => {
  const one = rttTicks(() => trips(30, [{ t: T, raw: 300 }]), T, T + 6 * MIN, false);
  assert.equal(one.firstAt, T + 5 * MIN, 'one slow round trip fires, as it did before v0.78.0');
  assert.deepEqual(one.asked, [], 'and nothing is asked for a node no probe can reach');
  const refuted = rttTicks(() => trips(30, [{ t: T, raw: 696 }, { t: T + MIN, raw: 27 }]), T + MIN, T + 9 * MIN, false);
  assert.equal(refuted.armedAt, null, 'but never on the tail of one after a normal round trip');
});

test('rtt-degraded: an average whose round trips have left the window starts nothing (v0.78.0)', () => {
  // A 300 ms round trip 12 minutes ago, then receive-only statistics events
  // (fresh, no transmission) keep the 97.5 average "fresh" inside the window.
  const ring = (now: number) => [
    ...trips(30, [{ t: T - 12 * MIN, raw: 300 }]),
    ...[3, 2, 1, 0].map((m) => ev({ t: now - m * MIN, rtt: 97.5, dTx: 0 })),
  ];
  for (const confirmable of [false, true]) {
    const r = rttTicks(ring, T, T + 7 * MIN, confirmable);
    assert.equal(r.armedAt, null, `confirmable=${confirmable}: an old round trip held up by receive-only events is not a reading`);
    assert.deepEqual(r.asked, []);
  }
});

test('rtt-degraded: a restart seed is not a round trip, with or without the allowance (v0.78.0)', () => {
  // A driver restart (counters reset: dTx null, no average yet), then a 900 ms
  // seed. Node 6 carries no commandsTX, so the restart allowance is 0 here.
  const ring = (now: number) => [
    ev({ t: T - 40 * MIN, rtt: 25, dTx: 1 }),
    ev({ t: T - 2 * MIN, rtt: null, dTx: null }),
    ev({ t: T - MIN, rtt: 900, dTx: 1 }),
    ...(now >= T + MIN ? [ev({ t: T + MIN, rtt: 681.3, dTx: 1 })] : []),
  ];
  for (const confirmable of [false, true]) {
    const r = rttTicks(ring, T, T + 7 * MIN, confirmable);
    assert.equal(r.armedAt, null, `confirmable=${confirmable}: neither the seed nor the 25 ms after it starts anything`);
    assert.deepEqual(r.asked, []);
  }
});

test('rtt-degraded: every tick the average is over the line is reported for the baseline hold, started or not (v0.78.0)', () => {
  // 696 then 27, both in the ring at the first look: nothing starts, the
  // newest round trip is normal, and the average (154.1) stays over 62 while
  // the sample is in the window.
  for (const confirmable of [true, false]) {
    const tail = rttTicks(() => trips(30, [{ t: T, raw: 696 }, { t: T + MIN, raw: 27 }]), T + MIN, T + 9 * MIN, confirmable);
    assert.equal(tail.armedAt, null, `confirmable=${confirmable}: fixture guard, nothing started`);
    assert.equal(tail.over.length, 9, `confirmable=${confirmable}: reported on every tick of it`);
  }
  const running = rttTicks(() => trips(30, [{ t: T, raw: 300 }, { t: T + MIN, raw: 280 }]), T, T + 8 * MIN, true);
  assert.equal(running.armedAt, T + MIN, 'fixture guard: this one starts');
  assert.equal(running.over.length, 9, 'a started breach is reported too');
  const normal = rttTicks(() => trips(30, [{ t: T, raw: 40 }, { t: T + MIN, raw: 35 }]), T, T + 5 * MIN, true);
  assert.deepEqual(normal.over, [], 'an average under the line is not');
});

test('rtt-degraded: a real slowdown right after a driver restart starts on its second slow round trip, judged against the line without the allowance (v0.78.0)', () => {
  // The driver restarts, seeds the average at 900 ms, and the node then answers
  // every minute at `raw` ms against 30±8 (line 62). The allowance belongs to the
  // AVERAGE (it still carries the seed); a raw round trip is read against the
  // seed already, so a line raised by the allowance would hide every one of
  // them until the seed had decayed.
  const run = (raw: number) => {
    const list = [0, 1, 2, 3, 4, 5, 6].map((m) => ({ t: T + m * MIN, raw }));
    const ring = (now: number) => {
      let avg = 900;
      const out = [
        ev({ t: T - 40 * MIN, rtt: 25, dTx: 1 }),
        ev({ t: T - 2 * MIN, rtt: null, dTx: null }),
        ev({ t: T - MIN, rtt: 900, dTx: 1 }),
      ];
      for (const f of list) {
        if (f.t > now) break;
        avg = Math.round((0.75 * avg + 0.25 * f.raw) * 10) / 10;
        out.push(ev({ t: f.t, rtt: avg, dTx: 1 }));
      }
      return out;
    };
    const state: SymptomState = new Map();
    const suspects: { id: number; raw: number }[] = [];
    const overLine: number[] = [];
    let armedAt: number | null = null;
    let fired: Symptom | undefined;
    for (let now = T; now <= T + 6 * MIN; now += MIN) {
      const tx = 2 + (now - T) / MIN; // the seed, then one per round trip
      const out = detectSymptoms(input({
        nodes: [node(1), txNode(6, tx)], recent: new Map([[6, ring(now)]]), now, confirmable: true, suspects, overLine,
        rttSeed: new Map([[6, { k0: 1, a0: 900 }]]),
      }), state);
      if (armedAt == null && state.has('6:rtt-degraded')) armedAt = now;
      fired ??= out.find((x) => x.kind === 'rtt-degraded');
    }
    return { suspects, overLine, armedAt, fired };
  };
  const slow = run(200);
  assert.deepEqual(slow.suspects.map((x) => Math.round(x.raw)), [200], 'the first 200 ms round trip asks for a confirmation');
  assert.equal(slow.armedAt, T + MIN, 'and the second starts the dwell');
  assert.deepEqual(slow.fired?.evidence.map((e) => e.label), ['RTT', 'baseline', 'restart allowance', 'newest round trips'],
    'the yardstick and the allowance before the round trips: REMEDY cuts the row at its width');
  // The same seed decaying over a normal 30 ms link reads 682.5 and down, far
  // over 62, but every ms of it is the seed: no hold, nothing asked.
  const quiet = run(30);
  assert.deepEqual(quiet.overLine, [], 'the seed is not reported over the line for the baseline hold');
  assert.deepEqual(quiet.suspects, []);
  assert.equal(quiet.armedAt, null);
});

test('rtt-degraded: strictly alternating slow and normal round trips never start it, a known cost of the rule (v0.78.0)', () => {
  // 200 / 25 every 30 s holds the average near 110, well over 62, but the two
  // newest round trips are never both slow. v0.77.3 fired here at 5 minutes.
  // Random intermittent slowness pairs within a few frames and is held by the
  // average from there; only a strict alternation is never corroborated.
  const list = Array.from({ length: 24 }, (_v, i) => ({ t: T + i * 30_000, raw: i % 2 ? 25 : 200 }));
  const r = rttTicks((now) => trips(30, list).filter((x) => x.t <= now), T, T + 12 * MIN, true);
  assert.equal(r.armedAt, null);
  assert.ok(r.asked.length > 0, 'each slow one still asks; the confirmation is what can pair it');
});

/* ── v0.79.0: the fixed RTT ceiling ─────────────────────────────────────────
 *
 * A route change empties a node's RTT bands, and a band needs ~23 fresh
 * readings (~12 days at sweep cadence) to graduate, so a node that re-routes
 * weekly never has a learned line. On the reference mesh 23 of 38 nodes had
 * none, and a 378–525 ms slowdown went unflagged for days. Where a probe can
 * reach the node, a fixed ceiling now stands in for the missing line, and caps
 * a learned line that grew past it.
 */

const UNLEARNED: ContNormal = { median: 0, scale: 8, ready: false, days: 0 };
const unlearned = () => baselineStub({ rtt: UNLEARNED });

test('rttYardstick: a learned line where one graduated, the ceiling where none did, nothing where no probe can pair a breach (v0.79.0)', () => {
  const learned: ContNormal = { median: 30, scale: 8, ready: true, days: 5 };
  assert.equal(RTT_CEILING_MS, 300);
  assert.deepEqual(rttYardstick(learned, true), { line: 62, basis: 'learned' });
  assert.deepEqual(rttYardstick(learned, false), { line: 62, basis: 'learned' }, 'a learned line needs no probe');
  assert.deepEqual(rttYardstick(UNLEARNED, true), { line: 300, basis: 'ceiling' });
  assert.deepEqual(rttYardstick(null, true), { line: 300, basis: 'ceiling' }, 'a node the store never saw has no normal either');
  assert.equal(rttYardstick(UNLEARNED, false), null, 'no normal and no probe: not judged');
  assert.equal(rttYardstick(null, false), null);
  // A partly-learned band is not a yardstick, whatever its median says.
  assert.deepEqual(rttYardstick({ median: 25, scale: 8, ready: false, days: 2 }, true), { line: 300, basis: 'ceiling' });
});

test('rttYardstick: a learned line over the ceiling is capped at it, only where a probe can reach the node; one AT it is not (v0.79.0)', () => {
  const wide: ContNormal = { median: 280, scale: 20, ready: true, days: 5 }; // 360
  assert.deepEqual(rttYardstick(wide, true), { line: 300, basis: 'capped' });
  assert.deepEqual(rttYardstick(wide, false), { line: 360, basis: 'learned' }, 'a FLiRS or sleeping node keeps its own line');
  const at: ContNormal = { median: 268, scale: 8, ready: true, days: 5 }; // exactly 300
  assert.deepEqual(rttYardstick(at, true), { line: 300, basis: 'learned' }, 'equal is not over');
});

test('rtt-degraded: with no graduated band, five 400 ms round trips lift a 30 ms average over the 300 ms ceiling and start it (v0.79.0)', () => {
  // Averages 122.5, 191.9, 243.9, 282.9, 312.2: over the ceiling on the fifth,
  // whose round trip and the one before it are both over it too.
  const list = [0, 1, 2, 3, 4].map((m) => ({ t: T + m * MIN, raw: 400 }));
  const r = rttTicks((now) => trips(30, list).filter((x) => x.t <= now), T, T + 10 * MIN, true, unlearned());
  assert.equal(r.armedAt, T + 4 * MIN, 'the average crosses on the fifth');
  assert.equal(r.firstAt, T + 9 * MIN, 'and the breach matures DWELL_MS later');
  assert.deepEqual(r.asked, [], 'the pair was already there: nothing to confirm');
  assert.deepEqual(r.fired!.evidence.map((e) => e.label), ['RTT', 'ceiling', 'newest round trips'],
    'the yardstick names itself, before the round trips');
  assert.equal(r.fired!.evidence.find((e) => e.label === 'ceiling')!.value, '300ms · no normal for this band yet');
  assert.match(r.fired!.narrative, /over 300 ms, slow on any route\. Its current route has no learned normal for this time of day yet/);
  // The same round trips judged against a learned 30±8 start on the second.
  const learnedRun = rttTicks((now) => trips(30, list).filter((x) => x.t <= now), T, T + 10 * MIN, true);
  assert.equal(learnedRun.armedAt, T + MIN, 'fixture guard: the learned line is far lower');
  assert.deepEqual(learnedRun.fired!.evidence.map((e) => e.label), ['RTT', 'baseline', 'newest round trips']);
  // The learned arm keeps its own wording: no cap suffix, no ceiling sentence.
  assert.equal(learnedRun.fired!.evidence.find((e) => e.label === 'baseline')!.value, '30±8ms');
  assert.match(learnedRun.fired!.narrative, /far above its normal for this route and time of day\.$/);
  // A node the store has never folded has no normal at all (null, not an empty
  // band). It is held to the ceiling the same way.
  const neverSeen = rttTicks((now) => trips(30, list).filter((x) => x.t <= now), T, T + 10 * MIN, true,
    baselineStub({ store: { rttNormal: () => null } }));
  assert.equal(neverSeen.armedAt, T + 4 * MIN, 'a never-seen node crosses the ceiling on the same reading');
  assert.equal(neverSeen.fired!.evidence.find((e) => e.label === 'ceiling')!.value, '300ms · no normal for this band yet');
});

test('rtt-degraded: with no graduated band, round trips under the ceiling start nothing, ask nothing and hold nothing (v0.79.0)', () => {
  const list = Array.from({ length: 10 }, (_v, m) => ({ t: T + m * MIN, raw: 290 }));
  const r = rttTicks((now) => trips(30, list).filter((x) => x.t <= now), T, T + 12 * MIN, true, unlearned());
  assert.equal(r.armedAt, null);
  assert.deepEqual(r.asked, []);
  assert.deepEqual(r.over, [], 'an average under the ceiling is not over the line');
});

test('rtt-degraded: with no graduated band and no probe to reach the node, nothing is judged (v0.79.0)', () => {
  const list = [0, 1, 2, 3, 4, 5].map((m) => ({ t: T + m * MIN, raw: 900 }));
  const r = rttTicks((now) => trips(30, list).filter((x) => x.t <= now), T, T + 12 * MIN, false, unlearned());
  assert.equal(r.armedAt, null, 'a FLiRS or sleeping node keeps its learned-only rule');
  assert.deepEqual(r.over, []);
});

test('rtt-degraded: over the ceiling, a lone slow round trip asks for a confirmation and starts nothing (v0.79.0)', () => {
  // 600, 600, 250, 600: averages 172.5, 279.4, 272.0, 354.0. Over the ceiling
  // on the fourth, whose predecessor (250) is not.
  const list = [600, 600, 250, 600].map((raw, m) => ({ t: T + m * MIN, raw }));
  const r = rttTicks((now) => trips(30, list).filter((x) => x.t <= now), T, T + 9 * MIN, true, unlearned());
  assert.equal(r.armedAt, null);
  // Asked on every tick it stands alone; the caller's cooldown keeps that to
  // one probe (zwaveData.rttConfirmAt).
  assert.equal(r.asked[0], T + 3 * MIN, 'first asked once the average is over the ceiling');
  assert.ok(r.suspects.length > 0 && r.suspects.every((x) => Math.round(x.raw) === 600), 'and only ever about the lone slow one');
});

test('rtt-degraded: a learned line over the ceiling is capped at it, and says so (v0.79.0)', () => {
  // A band that graduated while the node was already slow: 280±20, line 360.
  // 330 then 340 lift the average to 292.5 and 304.4: over 300, under 360.
  const wide = baselineStub({ rtt: { median: 280, scale: 20, ready: true, days: 5 } });
  const ring = (now: number) => trips(280, [{ t: T, raw: 330 }, { t: T + MIN, raw: 340 }]).filter((x) => x.t <= now);
  const r = rttTicks(ring, T, T + 7 * MIN, true, wide);
  assert.equal(r.armedAt, T + MIN);
  assert.equal(r.fired!.evidence.find((e) => e.label === 'baseline')!.value, '280±20ms · capped at 300ms');
  assert.match(r.fired!.narrative, /over 300 ms, slow on any route, although the normal learned for this route and time of day is wide enough to allow them/);
  const flirs = rttTicks(ring, T, T + 7 * MIN, false, wide);
  assert.equal(flirs.armedAt, null, 'no probe, no cap: its own line of 360 holds');
});

test('rtt-degraded: right after a driver restart, a slow node with no normal is judged net of its seed, not of all of it (v0.79.0)', () => {
  // The driver restarts and seeds the average at 900 ms; the node then answers
  // every minute at `raw` ms. With no band to measure the seed against, the
  // allowance is measured against what the driver averaged after it, as the
  // baseline fold does: about 0 for a node that is really that slow, the
  // decaying seed for one that is not. Against 0 the whole seed would be
  // allowed for, and a 450 ms node would sit under the ceiling for four
  // readings.
  const run = (raw: number, baselines = unlearned()) => {
    const ring = (now: number) => {
      let avg = 900;
      const out = [ev({ t: T - 40 * MIN, rtt: 25, dTx: 1 }), ev({ t: T - 2 * MIN, rtt: null, dTx: null }), ev({ t: T - MIN, rtt: 900, dTx: 1 })];
      for (let m = 0; m <= 6 && T + m * MIN <= now; m++) {
        avg = Math.round((0.75 * avg + 0.25 * raw) * 10) / 10;
        out.push(ev({ t: T + m * MIN, rtt: avg, dTx: 1 }));
      }
      return out;
    };
    const state: SymptomState = new Map();
    const suspects: { id: number; raw: number }[] = [];
    const overLine: number[] = [];
    let armedAt: number | null = null;
    for (let now = T; now <= T + 6 * MIN; now += MIN) {
      detectSymptoms(input({
        nodes: [node(1), txNode(6, 2 + (now - T) / MIN)], recent: new Map([[6, ring(now)]]), now, confirmable: true,
        suspects, overLine, baselines, rttSeed: new Map([[6, { k0: 1, a0: 900 }]]),
      }), state);
      if (armedAt == null && state.has('6:rtt-degraded')) armedAt = now;
    }
    return { suspects, overLine, armedAt };
  };
  const slow = run(450);
  assert.deepEqual(slow.suspects.map((x) => Math.round(x.raw)), [450], 'the first 450 ms round trip after the seed asks');
  assert.equal(slow.armedAt, T + MIN, 'and the second starts it');
  const quiet = run(30);
  assert.deepEqual(quiet.overLine, [], 'a 900 ms seed decaying over a 30 ms link is not over the ceiling');
  assert.deepEqual(quiet.suspects, []);
  assert.equal(quiet.armedAt, null);
  // A band that learned a few readings since the last route change has a
  // median but no yardstick. Measuring the seed against that median allowed
  // for nearly all of it, and the same 450 ms node sat under the ceiling until
  // the fifth reading. It is measured like an empty band.
  const partial = () => baselineStub({ rtt: { median: 25, scale: 8, ready: false, days: 2 } });
  const slowPartial = run(450, partial());
  assert.deepEqual(slowPartial.suspects.map((x) => Math.round(x.raw)), [450], 'a few-reading band asks at the same reading');
  assert.equal(slowPartial.armedAt, T + MIN, 'and starts at the same reading');
  assert.deepEqual(run(30, partial()).overLine, [], 'and a seed decaying over a healthy link is still not over the ceiling');
});

/* ── route-churn: a SymptomKind that existed but was never emitted ────────
 *
 * v0.30.0. `route-churn` had a full planner card (planner.ts) and outcomes
 * handling since the planner was written, but NO detector ever produced it —
 * `grep "kind: 'route-churn'"` over src/ returned 0 — so REMEDY could never
 * surface it and the card was unreachable. The evidence had been collected the
 * whole time: `dRouteChanges` is an event-accumulator drain on every sample,
 * exactly like `dFlaps`.
 */

test('route-churn fires on ≥4 LWR route changes in the window', () => {
  const nodes = [node(1), node(7)];
  const inp = (now: number) =>
    input({ nodes, recent: new Map([[7, window(now, 8, { dRouteChanges: 1 })]]), now });
  const fired = settle(inp, new Map(), T, 6);
  const rc = fired.find((s) => s.kind === 'route-churn');
  assert.ok(rc, 'route-churn never fired despite sustained re-routing');
  assert.equal(rc!.severity, 'warn');
  assert.equal(rc!.basis, 'measured', 'route changes are counted events, not inferred');
  assert.match(rc!.evidence[0].value, /in 10m/);
});

test('route-churn does NOT fire on normal healing (below the threshold)', () => {
  // One to three re-routes IS the mesh working. Firing there would make every
  // ordinary heal look like a fault.
  //
  // The fixture SLIDES with `now`: three changes always sitting in the last
  // three minutes. That matters — a fixture pinned at T ages out of the recency
  // window as settle() advances, so the RECENCY conjunct blocks it and the
  // threshold is never the thing under test. (The mutation harness caught
  // exactly that: `ROUTE_CHURN_WINDOW = 1` survived the pinned version.)
  const nodes = [node(1), node(7)];
  const inp = (now: number) =>
    input({
      nodes,
      recent: new Map([[7, [
        ev({ dRouteChanges: 1, t: now - 3 * MIN }),
        ev({ dRouteChanges: 1, t: now - 2 * MIN }),
        ev({ dRouteChanges: 1, t: now - 1 * MIN }),
      ]]]),
      now,
    });
  const fired = settle(inp, new Map(), T, 6);
  assert.equal(fired.filter((s) => s.kind === 'route-churn').length, 0,
    'sustained 3-in-window is below the threshold and must stay quiet');
});

test('route-churn never fires for a Long-Range node', () => {
  // LR holds ONE direct link to the controller and has no mesh routes to churn.
  // The planner card already says a report there is a data quirk — firing would
  // make the screen argue with itself.
  const nodes = [node(1), node(9, { isLongRange: true })];
  const inp = (now: number) =>
    input({ nodes, recent: new Map([[9, window(now, 8, { dRouteChanges: 1 })]]), now });
  const fired = settle(inp, new Map(), T, 6);
  assert.equal(fired.filter((s) => s.kind === 'route-churn').length, 0,
    'a Long-Range node has no routes to churn');
});

test('route-churn de-asserts when the churn stops (recency conjunct)', () => {
  // Changes inside the 10-min lookback but outside the 5-min recency slice must
  // not keep an old burst asserted — the same rule dead-flap follows.
  const nodes = [node(1), node(7)];
  const stale = [
    ...window(T, 12, { dRouteChanges: 0 }).slice(0, -3),
    ev({ dRouteChanges: 3, t: T - 9 * MIN }),
    ev({ dRouteChanges: 2, t: T - 8 * MIN }),
  ];
  const inp = (now: number) => input({ nodes, recent: new Map([[7, stale]]), now });
  const fired = settle(inp, new Map(), T, 6);
  assert.equal(fired.filter((s) => s.kind === 'route-churn').length, 0,
    'a stale churn burst must not stay asserted');
});

/* ── v0.37: node-down — the ordinary outage the engine could not see ───────── */

test('node-down fires for a node the driver marked Dead, past the dwell', () => {
  // The gap this closes: `dead-flap` needs THREE Alive↔Dead transitions, so the
  // ordinary outage — node dies, stays dead, gets probed, comes back — produced
  // one or two and was invisible to the symptom engine entirely. It never
  // appeared on REMEDY and never opened an M5 episode, which is why auto-ping's
  // own efficacy against deadness could not accrue a single data point.
  const nodes = [node(1), node(6, { status: NodeStatus.Dead })];
  const inp = (now: number) => input({ nodes, recent: new Map([[6, []]]), now });
  const fired = settle(inp, new Map(), T, 8);
  const s = fired.find((x) => x.kind === 'node-down' && x.nodeId === 6);
  assert.ok(s, 'a Dead node must surface as a symptom');
  assert.equal(s!.severity, 'crit');
  assert.equal(s!.basis, 'measured', 'Dead is a driver VERDICT, not an inference from silence');
});

test('node-down does NOT fire for an Alive node, however quiet', () => {
  // Silence is `quiet-node`'s territory and is explicitly not proof of failure.
  // Deadness is a driver verdict; conflating them would turn every sleeping
  // device into a critical alert.
  const nodes = [node(1), node(6)];
  const fired = settle((now: number) => input({ nodes, recent: new Map([[6, []]]), now }), new Map(), T, 8);
  assert.equal(fired.filter((x) => x.kind === 'node-down').length, 0);
});

test('node-down needs the dwell — a momentary Dead reading does not surface', () => {
  const nodes = [node(1), node(6, { status: NodeStatus.Dead })];
  const one = detectSymptoms(input({ nodes, recent: new Map([[6, []]]), now: T }), new Map());
  assert.equal(one.filter((x) => x.kind === 'node-down').length, 0,
    'first observation arms the dwell; it must not emit yet');
});

test('a dead node does NOT feed the mesh-correlation gate', () => {
  // A dead node contributes no RF readings, so counting it as "degrading" would
  // let one dead device look like an environmental event across the mesh.
  const nodes = [node(1), ...Array.from({ length: 12 }, (_v, i) => node(10 + i, { status: NodeStatus.Dead }))];
  const recent = new Map<number, EvidenceSample[]>(nodes.filter((n) => !n.isController).map((n) => [n.nodeId, [] as EvidenceSample[]]));
  const fired = settle((now: number) => input({ nodes, recent: new Map(recent), now }), new Map(), T, 8);
  assert.ok(fired.some((x) => x.kind === 'node-down'), 'the individual outages surface');
  assert.equal(fired.filter((x) => x.kind === 'mesh-interference').length, 0,
    'but twelve dead nodes are not an RF-environment event');
});

/* ── v0.38: quiet-node — silence past the sweep's own cadence ──────────────── */

test('quiet-node fires for a MAINS node unheard far past the sweep cadence', () => {
  // The last declared-but-unemitted kind. It fires EARLIER than node-down and
  // from the opposite direction: the sweep asks every listening node and an
  // answered probe refreshes lastSeen, so silence this long means the probes
  // are not landing — while the driver still says Alive, because it marks Dead
  // only when a transmission it attempted fails.
  const nodes = [node(1), node(6, { stats: { lastSeen: T - 8 * 3600_000 } as never })];
  const fired = settle((now: number) => input({ nodes, recent: new Map([[6, []]]), now }), new Map(), T, 8);
  const s = fired.find((x) => x.kind === 'quiet-node' && x.nodeId === 6);
  assert.ok(s, 'a mains node silent for 8h must surface');
  assert.equal(s!.severity, 'warn');
  assert.match(s!.evidence[0].value, /h ago/);
});

test('a SLEEPING device is never quiet-node, however long it is silent', () => {
  // Battery and FLiRS devices are silent between wakeups by design, and calling
  // that a symptom would make every sleeping sensor a standing alert.
  const nodes = [node(1), node(6, { isListening: false, stats: { lastSeen: T - 48 * 3600_000 } as never })];
  const fired = settle((now: number) => input({ nodes, recent: new Map([[6, []]]), now }), new Map(), T, 8);
  assert.equal(fired.filter((x) => x.kind === 'quiet-node').length, 0);
});

test('a node with NO lastSeen at all is not accused of silence', () => {
  // Absence of a reading is not evidence of silence — it may simply never have
  // been heard from since a restart cleared the roster. Fail closed.
  const nodes = [node(1), node(6, { stats: { lastSeen: null } as never })];
  const fired = settle((now: number) => input({ nodes, recent: new Map([[6, []]]), now }), new Map(), T, 8);
  assert.equal(fired.filter((x) => x.kind === 'quiet-node').length, 0);
});

test('a node already DEAD gets node-down, not both cards', () => {
  const nodes = [node(1), node(6, { status: NodeStatus.Dead, stats: { lastSeen: T - 8 * 3600_000 } as never })];
  const fired = settle((now: number) => input({ nodes, recent: new Map([[6, []]]), now }), new Map(), T, 8);
  assert.ok(fired.some((x) => x.kind === 'node-down'), 'the driver verdict wins');
  assert.equal(fired.filter((x) => x.kind === 'quiet-node').length, 0,
    'two cards for one fault is worse than one');
});

test('recent contact keeps a mains node quiet-node-free', () => {
  const nodes = [node(1), node(6, { stats: { lastSeen: T - 30 * 60_000 } as never })];
  const fired = settle((now: number) => input({ nodes, recent: new Map([[6, []]]), now }), new Map(), T, 8);
  assert.equal(fired.filter((x) => x.kind === 'quiet-node').length, 0);
});

test('weak-signal treats an UNKNOWN route as NOT direct — fail closed (v0.54.0)', () => {
  // A null routeKey means the statistics event carried no `lwr`, not that the
  // node is direct. This detector coerced it to 'direct', then asserted
  // "(direct route)" with basis 'measured' about a route it never observed —
  // and the margin it reported may be a REPEATER's last hop, not the device's.
  // rate-fallback already fails closed on this identical value.
  const nodes = [node(1), node(6), node(7)];
  const inp = (now: number) => input({
    nodes,
    recent: new Map([
      // Known-direct: still fires, so the guard did not just disable the lane.
      [6, window(now, 8, { rssi: -92, routeKey: 'direct', dTx: 100, dTimeout: 10 })],
      // Route UNKNOWN: identical signal, but nothing established it is direct.
      [7, window(now, 8, { rssi: -92, routeKey: null, dTx: 100, dTimeout: 10 })],
    ]),
    now,
  });
  const fired = settle(inp, new Map(), T, 6);
  assert.ok(fired.some((s) => s.kind === 'weak-signal' && s.nodeId === 6),
    'a KNOWN-direct thin margin must still fire');
  assert.equal(fired.filter((s) => s.kind === 'weak-signal' && s.nodeId === 7).length, 0,
    'an unknown route must not be asserted as direct');
});

test('one `lwr` blink does not stop weak-signal ever maturing (v0.54.0)', () => {
  // The route must come from the newest FRESH sample that HAS one, not the raw
  // newest. dwell() clears on any non-breaching tick, and the evidence cadence
  // is ~10 s, so gating on the raw last sample means a single statistics event
  // arriving without `lwr` — the v0.47.0 nullable-routeKey shape, which is
  // common — resets the dwell every time and the detector never matures.
  const nodes = [node(1), node(6)];
  const inp = (now: number) => {
    const w = window(now, 8, { rssi: -92, routeKey: 'direct', dTx: 100, dTimeout: 10 });
    // The NEWEST sample carries no route — the blink.
    w[w.length - 1] = { ...w[w.length - 1], routeKey: null };
    return input({ nodes, recent: new Map([[6, w]]), now });
  };
  const fired = settle(inp, new Map(), T, 6);
  assert.ok(fired.some((s) => s.kind === 'weak-signal' && s.nodeId === 6),
    'a route the node has held all window is still its route when one event omits it');
});

test('quiet-node\'s dwell follows the CONFIGURED sweep, not the default (v0.63.0)', () => {
  // QUIET_MS was "several times the sweep's DEFAULT cadence (120 min)" — but
  // the cadence is configurable, and on an install that lengthened it this
  // detector fired before even one sweep had asked, which is exactly the false
  // alarm the constant exists to prevent.
  const nodes = [node(1), node(6, { stats: { lastSeen: T - 8 * 3600_000 } as never })];
  const run = (sweepMs?: number) => settle(
    (now: number) => ({ ...input({ nodes, recent: new Map([[6, []]]), now }), sweepMs } as never),
    new Map(), T, 8);

  // POSITIVE CONTROL. Asserting an absence proves nothing unless the same
  // fixture can produce the presence — the first draft of this test asserted
  // only the absence and passed for a fixture that could never fire at all.
  assert.ok(run(undefined).some((x) => x.kind === 'quiet-node' && x.nodeId === 6),
    'control: at the default cadence, 8 h of silence DOES fire quiet-node');

  // A 4-hour sweep means only two sweeps have asked in 8 h; the dwell is three.
  assert.equal(run(4 * 3600_000).filter((x) => x.kind === 'quiet-node').length, 0,
    'a lengthened sweep must lengthen the dwell — otherwise this fires before one sweep asked');
});

test('quiet-node names the sweep only when one runs, and says the node is not marked Dead rather than Alive (v0.79.9)', () => {
  // With no sweep the bar is the QUIET_MS floor and nothing asked the node, so
  // "far past the liveness sweep's cadence" described a lane that was off. And
  // eligibility is `status !== Dead`: an Unknown node fires too, so "reports
  // it Alive" named a status the detector never read.
  const run = (over: Partial<NodeSnapshot>, sweepMs?: number): Symptom | undefined => settle(
    (now: number) => ({
      ...input({ nodes: [node(1), node(6, { stats: { lastSeen: T - 8 * 3600_000 } as never, ...over })], recent: new Map([[6, []]]), now }),
      ...(sweepMs != null ? { sweepMs } : {}),
    } as never),
    new Map(), T, 8).find((x) => x.kind === 'quiet-node' && x.nodeId === 6);
  const off = run({ status: NodeStatus.Unknown });
  assert.ok(off, 'control: an Unknown mains node silent for 8 h with no sweep fires');
  assert.doesNotMatch(off!.narrative, /sweep/, 'no sweep runs, so no sweep cadence is cited');
  assert.doesNotMatch(off!.narrative, /reports it Alive/);
  assert.match(off!.narrative, /The driver has not marked it Dead, because it does so only when a transmission it attempted fails\./);
  const on = run({}, 120 * 60_000);
  assert.ok(on, 'control: the same silence under a 2 h sweep fires');
  assert.match(on!.narrative, /has not been heard from in [\d.]+h, far past the liveness sweep's cadence\./, 'with a sweep the clause stays');
});

/* ── v0.64.6: rate-fallback needs a PERSISTENT regression, not one retried frame ── */

type RateMark = { at: number; rate?: number; routeKey?: string | null; fresh?: boolean; dTx?: number; dDropTx?: number };
/** Node 6's samples as the store records them: a mark is a tick where something
 *  landed (by default an acknowledged transmission — fresh, dTx 1); every other
 *  minute copies the cached rate and route with fresh false and dTx 0. */
function rateTimeline(from: number, to: number, marks: RateMark[]): EvidenceSample[] {
  const byT = new Map(marks.map((x) => [x.at, x]));
  const times = new Set<number>(marks.map((x) => x.at));
  for (let t = from; t <= to; t += MIN) times.add(t);
  let rate: number | null = 100;
  let routeKey: string | null = 'direct';
  const out: EvidenceSample[] = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    const x = byT.get(t);
    if (x?.rate !== undefined) rate = x.rate;
    if (x?.routeKey !== undefined) routeKey = x.routeKey;
    out.push(ev({ t, rateKbps: routeKey == null ? null : rate, routeKey,
      fresh: x ? (x.fresh ?? true) : false, dTx: x ? (x.dTx ?? 1) : 0, dDropTx: x?.dDropTx ?? 0, dRx: 0 }));
  }
  return out;
}
/** Drive the detector once a minute (minutes relative to T) with one carried
 *  dwell state; return node 6's live rate-fallback at each minute it was live. */
function rateFallbackMinutes(samples: EvidenceSample[], fromMin: number, toMin: number) {
  const state: SymptomState = new Map();
  const hits: { minute: number; sym: ReturnType<typeof detectSymptoms>[number] }[] = [];
  for (let m = fromMin; m <= toMin; m++) {
    const now = T + m * MIN;
    const out = detectSymptoms(input({ nodes: [node(1), node(6)], recent: new Map([[6, samples.filter((s) => s.t <= now)]]), now }), state);
    const sym = out.find((x) => x.kind === 'rate-fallback' && x.nodeId === 6);
    if (sym) hits.push({ minute: m, sym });
  }
  return hits;
}

test('ONE retried frame is a single-exchange retry, not a regression — rate-fallback never arms (v0.64.6)', () => {
  // The live shape (nodes 4, 13, 3): one sweep ping at 40 kbit/s with 3 routing
  // attempts, then silence. Through v0.64.5 the store's copies of that one rate
  // matured the symptom by themselves and held it ~30 min.
  const samples = rateTimeline(T - 20 * MIN, T + 35 * MIN, [{ at: T - 20 * MIN, rate: 100 }, { at: T, rate: 40 }]);
  assert.deepEqual(rateFallbackMinutes(samples, 0, 35).map((h) => h.minute), []);
});

test('a fresh tick that only RECEIVED re-reads the cached rate — it is not a second transmission (v0.64.6)', () => {
  const samples = rateTimeline(T - 20 * MIN, T + 35 * MIN, [
    { at: T - 20 * MIN, rate: 100 }, { at: T, rate: 40 },
    ...[3, 6, 9, 12].map((m) => ({ at: T + m * MIN, fresh: true, dTx: 0 })),
  ]);
  assert.deepEqual(rateFallbackMinutes(samples, 0, 35).map((h) => h.minute), []);
});

test('a second SEPARATE acknowledged transmission below 100k confirms it — the dwell runs from there (v0.64.6)', () => {
  const samples = rateTimeline(T - 20 * MIN, T + 12 * MIN, [{ at: T - 20 * MIN, rate: 100 }, { at: T, rate: 40 }, { at: T + 2 * MIN, rate: 40 }]);
  const hits = rateFallbackMinutes(samples, 0, 12);
  assert.equal(hits.some((h) => h.minute <= 6), false, `not before the dwell has run from the second reading: ${JSON.stringify(hits.map((h) => h.minute))}`);
  const at8 = hits.find((h) => h.minute === 8);
  assert.ok(at8, `live by T+8: ${JSON.stringify(hits.map((h) => h.minute))}`);
  assert.equal(at8!.sym.severity, 'watch');
  assert.equal(at8!.sym.evidence[0].value, '40k');
});

test('two transmit reports seconds apart are ONE exchange — they do not confirm each other (v0.64.6)', () => {
  const samples = rateTimeline(T - 20 * MIN, T + 35 * MIN, [{ at: T - 20 * MIN, rate: 100 }, { at: T, rate: 40 }, { at: T + 10_000, rate: 40 }]);
  assert.deepEqual(rateFallbackMinutes(samples, 0, 35).map((h) => h.minute), []);
});

test('the newest acknowledged reading decides — one 100k transmission clears it on that tick (v0.64.6)', () => {
  const samples = rateTimeline(T - 20 * MIN, T + 12 * MIN, [
    { at: T - 20 * MIN, rate: 100 }, { at: T, rate: 40 }, { at: T + 2 * MIN, rate: 40 }, { at: T + 9 * MIN, rate: 100 },
  ]);
  const minutes = rateFallbackMinutes(samples, 0, 12).map((h) => h.minute);
  assert.ok(minutes.includes(8), `live before the 100k reading: ${JSON.stringify(minutes)}`);
  assert.equal(minutes.some((m) => m >= 9), false, 'gone on the tick the link is back at 100k, not 30 min later');
});

test('a send cut short by a NONCE REPORT rewrites the cached rate but is not a reading — neither a reset nor the reported rate (v0.64.6)', () => {
  // A send cut short because the node's S0 nonce report or S2 SOS nonce report
  // arrived before the ACK reports NoAck, still rewrites the route rate, and
  // moves commandsDroppedTX but not commandsTX (zwave-js 15.27.1). Any other
  // premature response aborts the transaction before either.
  const samples = rateTimeline(T - 20 * MIN, T + 10 * MIN, [
    { at: T - 20 * MIN, rate: 100 }, { at: T, rate: 40 },
    { at: T + 1 * MIN, rate: 100, dTx: 0, dDropTx: 1 },
    { at: T + 2 * MIN, rate: 40 },
    { at: T + 6 * MIN, rate: 100, dTx: 0, dDropTx: 1 },
  ]);
  const at8 = rateFallbackMinutes(samples, 0, 10).find((h) => h.minute === 8);
  assert.ok(at8, 'the nonce-cut sends neither reset nor cleared it');
  assert.equal(at8!.sym.evidence[0].value, '40k', "it reports the run's newest reading, not the nonce-cut send's 100k");
  assert.equal(at8!.sym.severity, 'watch');
});

test('a NEW route carries no 100k capability — a reroute onto a 40k path is not a same-route regression (v0.64.6)', () => {
  const samples = rateTimeline(T - 20 * MIN, T + 20 * MIN, [
    { at: T - 20 * MIN, rate: 100, routeKey: 'r7' }, { at: T, rate: 40, routeKey: 'r9' }, { at: T + 2 * MIN, rate: 40, routeKey: 'r9' },
  ]);
  assert.deepEqual(rateFallbackMinutes(samples, 0, 20).map((h) => h.minute), []);
});

test('a route the driver no longer reports is not asserted as regressed (v0.64.6)', () => {
  const samples = rateTimeline(T - 20 * MIN, T + 12 * MIN, [
    { at: T - 20 * MIN, rate: 100 }, { at: T, rate: 40 }, { at: T + 2 * MIN, rate: 40 },
    { at: T + 9 * MIN, routeKey: null, fresh: false, dTx: 0 },
  ]);
  const minutes = rateFallbackMinutes(samples, 0, 12).map((h) => h.minute);
  assert.ok(minutes.includes(8), `live while the route was visible: ${JSON.stringify(minutes)}`);
  assert.equal(minutes.some((m) => m >= 9), false, 'fail-closed once it is not');
});

test('a 9.6k same-route regression is a WARNING — even after a send cut short by a nonce report rewrites the cached rate to 100k (v0.64.6 review)', () => {
  const samples = rateTimeline(T - 20 * MIN, T + 10 * MIN, [
    { at: T - 20 * MIN, rate: 100 }, { at: T, rate: 9.6 }, { at: T + 2 * MIN, rate: 9.6 },
    { at: T + 6 * MIN, rate: 100, dTx: 0, dDropTx: 1 },
  ]);
  const at8 = rateFallbackMinutes(samples, 0, 10).find((h) => h.minute === 8);
  assert.ok(at8, 'live at T+8');
  assert.equal(at8!.sym.severity, 'warn', 'severity follows the run\'s reading, not the newest sample');
  assert.equal(at8!.sym.evidence[0].value, '9.6k');
});

/* ── missed-report (v0.73.0) ────────────────────────────────────────────── */

test('missed-report: a sleeper past its declared interval fires after the dwell, with its evidence (v0.73.0)', () => {
  const P = 70 * MIN;
  const sleeper = node(61, { isListening: false, name: 'Hallway Closet Motion' });
  let sev: 'watch' | 'warn' | null = 'watch';
  const watch = (n: NodeSnapshot) => (n.nodeId !== 61 ? null : {
    nodeId: 61, watched: true, reason: null, periodMs: P, source: 'heartbeat' as const,
    silentMs: 1.6 * P, radioAllowance: false, severity: sev,
  });
  const state: SymptomState = new Map();
  const inp = (now: number) => input({ now, nodes: [sleeper], recent: new Map(), sleeperWatch: watch });
  assert.equal(detectSymptoms(inp(T), state).filter((s) => s.kind === 'missed-report').length, 0, 'arming, not fired');
  const fired = settle(inp, state, T, 6).filter((s) => s.kind === 'missed-report');
  assert.equal(fired.length, 1);
  assert.equal(fired[0].severity, 'watch');
  assert.equal(fired[0].nodeId, 61);
  assert.deepEqual(fired[0].evidence, [{ label: 'last heard', value: '112 min ago' }, { label: 'declared', value: 'heartbeat interval 70 min' }]);
  sev = 'warn';
  assert.equal(detectSymptoms(inp(T + 7 * MIN), state).find((s) => s.kind === 'missed-report')?.severity, 'warn');
  sev = null;
  assert.equal(detectSymptoms(inp(T + 8 * MIN), state).filter((s) => s.kind === 'missed-report').length, 0, 'a report clears it at once');
});

/** A sleeping node (61) last heard 100 minutes before T, with an hourly
 *  heartbeat, judged through the real watch and its latch (v0.82.3). */
function silentSleeper(driverStarts?: { from: number; to: number }[]) {
  const state: SymptomState = new Map();
  const handed: [string, string][] = [];
  let latch: WatchLatch | undefined;
  const at = (m: number, o: { status?: NodeStatus; linkLive?: boolean; declared?: Declared; seen?: number } = {}): Symptom[] => {
    const now = T + m * MIN;
    const n = node(61, { isListening: false, status: o.status ?? NodeStatus.Asleep, stats: { lastSeen: o.seen ?? T - 100 * MIN } as never });
    return detectSymptoms(input({
      now, nodes: [node(1), n], recent: new Map(), handed, ...(driverStarts ? { driverStarts } : {}),
      sleeperWatch: (x) => {
        const w = sleeperWatch({ node: x, declared: o.declared ?? { ms: 60 * MIN, source: 'heartbeat' }, linkLive: o.linkLive ?? true, lastRfOnAt: null, rfWatchSince: T - 48 * 60 * MIN, now });
        if (w == null) return null;
        const l = latchWatch(w, x.stats?.lastSeen ?? null, latch);
        latch = l.next;
        return l.w;
      },
    }), state).filter((s) => s.nodeId === 61);
  };
  return { state, handed, at };
}

test('missed-report: one SHOWN goes on while the driver link is down or a restarted driver has not read the node, and ends on a report (v0.82.3)', () => {
  // A Z-Wave JS update ended the link: the Log said "missed-report cleared"
  // though nothing had been heard from the device.
  const r = silentSleeper();
  let out: Symptom[] = [];
  for (let m = 0; m <= 6; m++) out = r.at(m);
  assert.deepEqual(out.map((s) => [s.kind, s.severity, s.sinceMs]), [['missed-report', 'watch', T]], 'fixture guard: shown');
  assert.equal(out[0].evidence.length, 2, 'watched: no word about a check');
  assert.doesNotMatch(out[0].narrative, /cannot be checked/);
  for (const [m, o, why] of [
    [7, { linkLive: false }, 'the driver link is down'],
    [8, { declared: { reason: 'no-declared-interval' } }, 'the driver has not read the device\'s values yet'],
  ] as [number, Parameters<typeof r.at>[1], string][]) {
    out = r.at(m, o);
    assert.deepEqual(out.map((s) => [s.kind, s.severity, s.sinceMs]), [['missed-report', 'watch', T]], why);
    assert.deepEqual(out[0].evidence, [{ label: 'last heard', value: `${100 + m} min ago` }, { label: 'declared', value: 'heartbeat interval 60 min' }, { label: 'checked now', value: `no, ${why}` }]);
    assert.match(out[0].narrative, new RegExp(`has not been heard from in ${100 + m} min\\. It cannot be checked now \\(${why}\\), and nothing has shown that it is back\\.`));
  }
  assert.equal(r.at(9)[0]?.sinceMs, T, 'watched again: the same one');
  assert.deepEqual(r.at(10, { linkLive: false, seen: T + 9 * MIN }), [], 'heard through Home Assistant while the link is down: over');
  assert.deepEqual(r.handed, []);

  const arming = silentSleeper();
  for (let m = 0; m <= 4; m++) assert.deepEqual(arming.at(m), []);
  assert.deepEqual(arming.at(5, { linkLive: false }), [], 'not shown yet: a blind reading does not mature it');
  assert.equal(arming.state.has('61:missed-report'), false);
  const edge = silentSleeper();
  for (let m = 0; m <= 5; m++) edge.at(m);
  assert.equal(edge.at(6, { linkLive: false }).length, 1, 'shown at exactly its dwell: held at the next tick');
  const off = silentSleeper();
  for (let m = 0; m <= 6; m++) off.at(m);
  assert.deepEqual(off.at(7, { declared: { reason: 'interval-disabled' } }), [], 'an interval switched off expects no report');
});

test('missed-report: one SHOWN is held while its node reads Dead and handed to node-down on the tick that is raised, 90 minutes on after a driver start — never both, never neither (v0.82.3)', () => {
  // The sleeper a restarted driver found Dead had no card for node-down's 90
  // minutes, though it had been shown until the restart.
  for (const [starts, raisedAt] of [[undefined, 12], [[{ from: T + 6.5 * MIN, to: T + 6.9 * MIN }], 97]] as [{ from: number; to: number }[] | undefined, number][]) {
    const r = silentSleeper(starts);
    for (let m = 0; m <= 6; m++) r.at(m);
    let out: Symptom[] = [];
    for (let m = 7; m < raisedAt; m++) {
      out = r.at(m, { status: NodeStatus.Dead });
      assert.deepEqual(out.map((s) => [s.kind, s.sinceMs]), [['missed-report', T]], `T+${m}: still shown while node-down arms`);
    }
    const silentMin = 99 + raisedAt;
    assert.equal(out[0].narrative, `Node 61 is now marked Dead by the driver — a transmission to it failed. It is a sleeping device that declares a heartbeat interval of 60 min and has not been heard from in ${silentMin} min.`);
    assert.deepEqual(out[0].evidence, [{ label: 'last heard', value: `${silentMin} min ago` }, { label: 'declared', value: 'heartbeat interval 60 min' }, { label: 'driver status', value: 'Dead' }]);
    assert.deepEqual(r.handed, [], 'nothing handed over yet');
    out = r.at(raisedAt, { status: NodeStatus.Dead });
    assert.deepEqual(out.map((s) => [s.kind, s.sinceMs, s.problemSinceMs]), [['node-down', T + 7 * MIN, T]], 'dated from the missed report');
    assert.deepEqual(r.handed, [['61:missed-report', 'node-down']]);
    assert.equal(r.state.has('61:missed-report'), false);
    assert.deepEqual(r.at(raisedAt + 1, { status: NodeStatus.Dead }).map((s) => s.kind), ['node-down']);
    for (let m = 2; m <= 9; m++) {
      assert.deepEqual(r.at(raisedAt + m, { status: NodeStatus.Unknown }).map((s) => s.kind), ['node-down'], 'nor beside a raised node-down that an Unknown reading keeps');
    }
    assert.equal(r.handed.length, 1, 'handed over once');
  }
});

test('node-down says how the device comes back: a ping for a mains node, its own report for one that saves a battery (v0.82.3)', () => {
  for (const [over, battery] of [
    [{ isListening: true }, false],
    [{ isListening: null }, false],
    [{ isListening: false }, true],
    [{ isListening: true, battery: { level: 40, isLow: false } }, true],
  ] as [Partial<NodeSnapshot>, boolean][]) {
    const state: SymptomState = new Map();
    const out = settle((now) => input({ now, nodes: [node(1), node(9, { status: NodeStatus.Dead, ...over })], recent: new Map() }), state, T, 6);
    const text = out.find((s) => s.kind === 'node-down')!.narrative;
    assert.equal(/A ping often revives a node/.test(text), !battery, JSON.stringify(over));
    assert.equal(/does not ping it: a report from the device itself returns it to Alive\.$/.test(text), battery, JSON.stringify(over));
  }
});

test('repeated-frames: a node repeating its frames fires after the dwell, never on a Dead node (v0.74.0)', () => {
  const T0 = T;
  const big = [{ at: T0 - 3_600_000, n: 20 }];
  const inp = (now: number, status = NodeStatus.Alive) => input({ now, nodes: [node(16, { status, name: 'Laundry Room Lights' })], recent: new Map(), duplicateBursts: (id) => (id === 16 ? big : []) });
  const state: SymptomState = new Map();
  assert.equal(detectSymptoms(inp(T0), state).filter((s) => s.kind === 'repeated-frames').length, 0, 'arming');
  const fired = settle(inp, state, T0, 6).filter((s) => s.kind === 'repeated-frames');
  assert.equal(fired.length, 1);
  assert.deepEqual(fired[0].evidence, [{ label: 'bursts (24 h)', value: '1' }, { label: 'largest burst', value: '20 repeats in 1 min' }]);
  const dead: SymptomState = new Map();
  assert.equal(settle((n) => inp(n, NodeStatus.Dead), dead, T0, 6).filter((s) => s.kind === 'repeated-frames').length, 0, 'node-down owns a Dead node');
});

/* ── v0.79.1: a matured rtt-degraded breach is held through silence ───────── */

const SWEEP = 120 * MIN;
/** Tick the detector each minute over [from, to]; record what rtt-degraded showed. */
function holdRun(ring: (now: number) => EvidenceSample[], from: number, to: number,
  o: { confirmable?: boolean; sweepMs?: number; baselines?: (now: number) => BaselineStore; state?: SymptomState } = {}) {
  const state: SymptomState = o.state ?? new Map();
  const seen = new Map<number, Symptom | undefined>();
  for (let now = from; now <= to; now += MIN) {
    const out = detectSymptoms(input({
      nodes: [node(1), node(6)], recent: new Map([[6, ring(now).filter((x) => x.t <= now)]]), now,
      confirmable: o.confirmable, sweepMs: o.sweepMs, baselines: o.baselines?.(now) ?? unlearned(),
    }), state);
    seen.set(now, out.find((x) => x.kind === 'rtt-degraded'));
  }
  return { at: (t: number) => seen.get(t), state };
}
/** A node already slow (average 350): 420 then 410 ms pair over the ceiling at
 *  T and T+1, so the breach starts at T+1 and matures at T+6. */
const slowPair = (more: { t: number; raw: number }[] = []) => (now: number) =>
  trips(350, [{ t: T, raw: 420 }, { t: T + MIN, raw: 410 }, ...more]).filter((x) => x.t <= now);

test('rtt-degraded: a matured breach is HELD through the silence between sweeps — same onset, still shown, marked held (v0.79.1)', () => {
  const r = holdRun(slowPair(), T, T + 160 * MIN, { confirmable: true, sweepMs: SWEEP });
  assert.equal(r.at(T + 5 * MIN), undefined, 'arming');
  const live = r.at(T + 11 * MIN)!;
  assert.ok(live && live.held === undefined, 'shown live while its reading is in the window');
  assert.equal(live.sinceMs, T + MIN);
  // T+12: the reading of T+1 has left the 10-minute window. Until v0.79.1 this
  // cleared the breach as if the node had recovered.
  for (const m of [12, 30, 90, 151]) {
    const h = r.at(T + m * MIN);
    assert.ok(h, `m${m}: still shown`);
    assert.equal(h!.held, true, `m${m}: marked held`);
    assert.equal(h!.sinceMs, T + MIN, `m${m}: the same breach, not a new one`);
  }
  assert.equal(r.at(T + 152 * MIN), undefined, 'lets go once the sweep\'s next read is overdue: cadence + margin past the reading');
});

test('rtt-degraded: a held breach shows the reading it stands on, how old it is, and why it is held (v0.79.1)', () => {
  const h = holdRun(slowPair(), T, T + 41 * MIN, { confirmable: true, sweepMs: SWEEP }).at(T + 41 * MIN)!;
  assert.deepEqual(h.evidence.map((e) => e.label), ['RTT', 'ceiling', 'newest round trips'], 'same rows, yardstick before the round trips');
  assert.equal(h.evidence[0].value, '378ms · 40m ago');
  // The round trips the breach last stood on while live: by T+11 the 420 of T
  // had left the window, so live and held both show the newest alone.
  assert.equal(h.evidence[2].value, '410ms');
  assert.match(h.narrative, /over 300 ms/);
  assert.match(h.narrative, /No round trip has been measured for 40 min; the breach is held on the last slow one\.$/);
});

test('rtt-degraded: the next reading decides a held breach — still slow continues the SAME breach live, normal clears it (v0.79.1)', () => {
  const slow = holdRun(slowPair([{ t: T + 120 * MIN, raw: 400 }]), T, T + 125 * MIN, { confirmable: true, sweepMs: SWEEP });
  assert.equal(slow.at(T + 119 * MIN)!.held, true);
  const s = slow.at(T + 120 * MIN)!;
  assert.ok(s && s.held === undefined, 'a newer slow reading: live again');
  assert.equal(s.sinceMs, T + MIN, 'the same breach: its episode never closed');
  assert.equal(s.evidence[0].value, '384ms');
  const fast = holdRun(slowPair([{ t: T + 120 * MIN, raw: 25 }]), T, T + 125 * MIN, { confirmable: true, sweepMs: SWEEP });
  assert.equal(fast.at(T + 119 * MIN)!.held, true);
  assert.equal(fast.at(T + 120 * MIN), undefined, 'a newer normal reading: the average is back under the line, cleared');
  assert.ok(!fast.state.has('6:rtt-degraded'));
});

test('rtt-degraded: nothing is held with the sweep off, or on a node no probe can reach — no newer reading is guaranteed (v0.79.1)', () => {
  const noSweep = holdRun(slowPair(), T, T + 12 * MIN, { confirmable: true });
  assert.ok(noSweep.at(T + 11 * MIN), 'fires as before');
  assert.equal(noSweep.at(T + 12 * MIN), undefined, 'and clears with its reading, as before');
  // Unreachable: no ceiling, so judged against a learned line (30±8 → 62).
  const ring = (now: number) => trips(100, [{ t: T, raw: 120 }, { t: T + MIN, raw: 110 }]).filter((x) => x.t <= now);
  const unreachable = holdRun(ring, T, T + 12 * MIN, { confirmable: false, sweepMs: SWEEP, baselines: () => baselineStub() });
  assert.ok(unreachable.at(T + 10 * MIN), 'fires on the newest round trip alone, as before');
  assert.equal(unreachable.at(T + 12 * MIN), undefined, 'not held');
});

test('rtt-degraded: a held reading that is no longer over the yardstick of now lets go (v0.79.1)', () => {
  // Learned 30±8 (line 62) until T+30, then the band of now reads 200±10 (line 240).
  const ring = (now: number) => trips(100, [{ t: T, raw: 120 }, { t: T + MIN, raw: 110 }]).filter((x) => x.t <= now);
  const wide = baselineStub({ rtt: { median: 200, scale: 10, ready: true, days: 5 } as ContNormal });
  const r = holdRun(ring, T, T + 31 * MIN, { confirmable: true, sweepMs: SWEEP, baselines: (now) => (now < T + 30 * MIN ? baselineStub() : wide) });
  assert.equal(r.at(T + 29 * MIN)!.held, true, 'held against 62');
  assert.match(r.at(T + 29 * MIN)!.evidence[1].value, /^30±8ms$/, 'judged against the learned line, uncapped');
  assert.equal(r.at(T + 30 * MIN), undefined, '106 is not over 240');
});

test('rtt-degraded: only a MATURED breach keeps a reading — an armed one still clears on silence (v0.79.1)', () => {
  const state: SymptomState = new Map([['6:rtt-degraded', { since: T, lastSeen: T, hits: 1 }]]);
  const r = holdRun(() => [], T + 11 * MIN, T + 11 * MIN, { confirmable: true, sweepMs: SWEEP, state });
  assert.equal(r.at(T + 11 * MIN), undefined);
  assert.ok(!state.has('6:rtt-degraded'), 'the dwell is dropped, not held');
});

test('rtt-degraded: a held breach keeps its episode open and opens none (v0.79.1)', () => {
  const r = holdRun(slowPair(), T, T + 40 * MIN, { confirmable: true, sweepMs: SWEEP });
  const h = r.at(T + 40 * MIN)!;
  const pending = new Map<string, number>();
  const open = [{ key: '6:rtt-degraded', nodeId: 6, kind: 'rtt-degraded' as const }];
  for (let m = 0; m <= 30; m++) {
    const plan = planEpisodeLifecycle([h], open, pending, T + (40 + m) * MIN, 10 * MIN);
    assert.deepEqual(plan.toResolve, [], `m${m}: its episode does not close`);
  }
  assert.deepEqual(planEpisodeLifecycle([h], [], new Map(), T + 40 * MIN, 10 * MIN).toOpen, [], 'and with none open, a held reading opens none');
  assert.deepEqual(planEpisodeLifecycle([{ ...h, held: undefined }], [], new Map(), T + 40 * MIN, 10 * MIN).toOpen,
    [{ nodeId: 6, kind: 'rtt-degraded' }], 'a live one would');
});

test('RTT_HOLD_MARGIN_MS: the hold lasts the sweep cadence plus half an hour after the last slow round trip (v0.79.1)', () => {
  assert.equal(RTT_HOLD_MARGIN_MS, 30 * MIN);
  const r = holdRun(slowPair(), T, T + 92 * MIN, { confirmable: true, sweepMs: 60 * MIN });
  assert.equal(r.at(T + 91 * MIN)!.held, true, 'a 60-minute sweep: held through 1 + 60 + 30');
  assert.equal(r.at(T + 92 * MIN), undefined);
});

test('rtt-degraded: a node that has RECOVERED is not held on its lagging average — a normal round trip drops the kept reading, and silence clears it (v0.79.1 review)', () => {
  // Learned 30±8 (line 62). Held on 120/110, then the sweep reads 25 ms at
  // T+120: the average (~85) is still over the line, so the breach runs on
  // live, but its newest round trip is normal.
  const ring = (now: number) => trips(100, [{ t: T, raw: 120 }, { t: T + MIN, raw: 110 }, { t: T + 120 * MIN, raw: 25 }]).filter((x) => x.t <= now);
  const r = holdRun(ring, T, T + 135 * MIN, { confirmable: true, sweepMs: SWEEP, baselines: () => baselineStub() });
  assert.equal(r.at(T + 119 * MIN)!.held, true, 'fixture guard: held before the sweep');
  const live = r.at(T + 125 * MIN)!;
  assert.ok(live && live.held === undefined, 'the average alone keeps it live while that round trip is in the window');
  assert.equal(r.at(T + 131 * MIN), undefined, 'then it clears, as before v0.79.1: no slow round trip carries it');
  assert.ok(!r.state.has('6:rtt-degraded'));
});

test('rtt-degraded: on the ceiling a recovered node lets go one window after its first normal round trip, whatever its average (v0.79.1 review)', () => {
  // Average ~640 over 300; one 25 ms sweep read leaves it at ~487, still over.
  const ring = (now: number) => trips(600, [{ t: T, raw: 700 }, { t: T + MIN, raw: 690 }, { t: T + 120 * MIN, raw: 25 }]).filter((x) => x.t <= now);
  const r = holdRun(ring, T, T + 135 * MIN, { confirmable: true, sweepMs: SWEEP });
  assert.equal(r.at(T + 119 * MIN)!.held, true);
  assert.ok(r.at(T + 130 * MIN), 'live on the average while the 25 is in the window');
  assert.equal(r.at(T + 131 * MIN), undefined, 'not held again on the average');
});

test('rtt-degraded: a Dead node is not held — node-down owns it, and the sweep does not read a Dead node (v0.79.1 review)', () => {
  const dead = node(6, { status: NodeStatus.Dead });
  const state: SymptomState = new Map();
  let seen: Symptom | undefined;
  for (let now = T; now <= T + 30 * MIN; now += MIN) {
    const n = now >= T + 15 * MIN ? dead : node(6);
    const out = detectSymptoms(input({ nodes: [node(1), n], recent: new Map([[6, slowPair()(now)]]), now, confirmable: true, sweepMs: SWEEP, baselines: unlearned() }), state);
    seen = out.find((x) => x.kind === 'rtt-degraded');
    if (now === T + 11 * MIN) assert.ok(seen, 'fixture guard: live before it went Dead');
  }
  assert.equal(seen, undefined, 'not held once Dead');
});

test('rtt-degraded: a held breach is timed from its last slow ROUND TRIP — a receive-only report does not refresh it (v0.79.1 review)', () => {
  // Receive-only reports (fresh, no transmission) carry the cached average at
  // T+5 (inside the round trip's window), T+45 and T+90. They keep the breach
  // live while in the window, but a held breach's age, and its deadline, run
  // from the round trip of T+1.
  const reports = [5, 45, 90].map((m) => ev({ t: T + m * MIN, rtt: 378.1, dTx: 0, dRx: 1 }));
  const ring = (now: number) => [...trips(350, [{ t: T, raw: 420 }, { t: T + MIN, raw: 410 }]), ...reports].filter((x) => x.t <= now).sort((a, b) => a.t - b.t);
  const r = holdRun(ring, T, T + 152 * MIN, { confirmable: true, sweepMs: SWEEP });
  assert.ok(r.at(T + 95 * MIN) && r.at(T + 95 * MIN)!.held === undefined, 'fixture guard: live on the report while it is in the window');
  const h = r.at(T + 101 * MIN)!;
  assert.equal(h.held, true);
  assert.equal(h.evidence[0].value, '378ms · 100m ago', 'aged from the round trip, not the report');
  assert.equal(r.at(T + 152 * MIN), undefined, 'and let go at cadence + margin after that round trip');
});

test('rtt-degraded: a held breach keeps the restart allowance it was judged with (v0.79.1 review)', () => {
  // A seed of 450 ms taken at 2 transmissions, read at 10: a small allowance
  // (0.75^8 of the seed's excess) that leaves the breach over the ceiling.
  const seed: RttSeed = { k0: 2, a0: 450 };
  const ring = (now: number) => trips(350, [{ t: T, raw: 420 }, { t: T + MIN, raw: 410 }]).filter((x) => x.t <= now);
  const state: SymptomState = new Map();
  let live: Symptom | undefined; let held: Symptom | undefined;
  for (let now = T; now <= T + 20 * MIN; now += MIN) {
    const out = detectSymptoms(input({ nodes: [node(1), node(6, { stats: { commandsTX: 10 } as never })], recent: new Map([[6, ring(now)]]), now, confirmable: true, sweepMs: SWEEP, baselines: unlearned(), rttSeed: new Map([[6, seed]]) }), state);
    const f = out.find((x) => x.kind === 'rtt-degraded');
    if (now === T + 11 * MIN) live = f;
    if (now === T + 20 * MIN) held = f;
  }
  const allowance = (x: Symptom | undefined) => x?.evidence.find((e) => e.label === 'restart allowance')?.value;
  assert.ok(live && allowance(live), `fixture guard: an allowance while live: ${JSON.stringify(live?.evidence)}`);
  assert.equal(held?.held, true);
  assert.equal(allowance(held), allowance(live), 'the same allowance while held');
});

/* ── v0.79.2: the hold ends on two normal round trips; route-change reads; node-down on unreachable nodes ── */

/** holdRun, also collecting what the detector asks a confirmation for. */
function holdRunAsked(ring: (now: number) => EvidenceSample[], from: number, to: number, o: { sweepMs?: number | null; ownRerouteAt?: Map<number, number> } = {}) {
  const state: SymptomState = new Map();
  const seen = new Map<number, Symptom | undefined>();
  const asked: { at: number; raw: number }[] = [];
  for (let now = from; now <= to; now += MIN) {
    const suspects: { id: number; raw: number }[] = [];
    const out = detectSymptoms(input({ nodes: [node(1), node(6)], recent: new Map([[6, ring(now).filter((x) => x.t <= now)]]), now, confirmable: true,
      sweepMs: o.sweepMs === null ? undefined : (o.sweepMs ?? SWEEP), ownRerouteAt: o.ownRerouteAt, baselines: unlearned(), suspects }), state);
    for (const x of suspects) asked.push({ at: now, raw: x.raw });
    seen.set(now, out.find((x) => x.kind === 'rtt-degraded'));
  }
  return { at: (t: number) => seen.get(t), asked, state };
}
/** A slow node (average ~640) held on 700/690, read again by the sweep at T+120. */
const veryslow = (more: { t: number; raw: number }[]) => (now: number) =>
  trips(600, [{ t: T, raw: 700 }, { t: T + MIN, raw: 690 }, ...more]).filter((x) => x.t <= now);

test('rtt-degraded: ONE normal round trip in a held breach owes a confirmation instead of ending the hold; a slow answer keeps it held (v0.79.2)', () => {
  const r = holdRunAsked(veryslow([{ t: T + 120 * MIN, raw: 25 }, { t: T + 121 * MIN, raw: 650 }]), T, T + 135 * MIN);
  assert.equal(r.at(T + 119 * MIN)!.held, true, 'fixture guard: held before the sweep');
  assert.ok(r.asked.some((x) => x.at === T + 120 * MIN && Math.round(x.raw) === 25), `a confirmation is asked about the lone normal round trip: ${JSON.stringify(r.asked)}`);
  assert.ok(r.at(T + 120 * MIN) && r.at(T + 120 * MIN)!.held === undefined, 'live meanwhile, on the average');
  assert.equal(r.at(T + 132 * MIN)!.held, true, 'the confirmation read slow: held again, the same breach');
  assert.equal(r.at(T + 132 * MIN)!.sinceMs, T + MIN);
});

test('rtt-degraded: a lone normal round trip whose confirmation never comes lets the breach go at the window\'s end, not held (v0.79.2)', () => {
  const r = holdRunAsked(veryslow([{ t: T + 120 * MIN, raw: 25 }]), T, T + 132 * MIN);
  assert.ok(r.at(T + 130 * MIN), 'live while that round trip is in the window');
  assert.equal(r.at(T + 131 * MIN), undefined, 'then let go: an unconfirmed doubt is not held');
});

test('rtt-degraded: TWO normal round trips end the hold, as two slow ones start a breach (v0.79.2)', () => {
  const r = holdRunAsked(veryslow([{ t: T + 120 * MIN, raw: 25 }, { t: T + 121 * MIN, raw: 30 }]), T, T + 132 * MIN);
  assert.ok(r.at(T + 121 * MIN), 'fixture guard: still live on the average');
  assert.equal(r.at(T + 132 * MIN), undefined, 'released, and let go at the window\'s end');
  assert.ok(!r.asked.some((x) => x.at === T + 121 * MIN), 'nothing more asked once two normal ones stand');
});

test('rtt-degraded: a slow round trip read across a route change does not refresh the hold — it owes a confirmation, and the older reading holds to its own deadline (v0.79.2)', () => {
  // The sweep at T+120 reads 1194 ms as the node re-routes; nothing answers after it.
  const ring = (now: number) => veryslow([{ t: T + 120 * MIN, raw: 1194 }])(now).map((x) => (x.t === T + 120 * MIN ? { ...x, dRouteChanges: 1 } : x));
  const r = holdRunAsked(ring, T, T + 152 * MIN);
  assert.ok(r.asked.some((x) => x.at === T + 120 * MIN && Math.abs(x.raw - 1194) < 1), 'a confirmation is asked about the re-route read');
  const h = r.at(T + 131 * MIN)!;
  assert.equal(h.held, true, 'still held, on the reading of T+1, not refreshed by the re-route read');
  assert.equal(h.evidence[0].value.endsWith('· 130m ago'), true, `aged from T+1: ${h.evidence[0].value}`);
  assert.equal(r.at(T + 152 * MIN), undefined, 'and let go at that reading\'s deadline, not the re-route read\'s');
  // Without the route change the same read refreshes the hold.
  const plain = holdRunAsked(veryslow([{ t: T + 120 * MIN, raw: 1194 }]), T, T + 132 * MIN);
  assert.equal(plain.at(T + 131 * MIN)!.evidence[0].value.endsWith('· 11m ago'), true, 'positive control: an ordinary slow read carries the hold');
});


test('rtt-degraded: two normal round trips seen in ONE tick release the hold at once, with no confirmation owed (v0.79.2)', () => {
  // Both land between the ticks of T+120 and T+121 (the node's own traffic, or a burst).
  const r = holdRunAsked(veryslow([{ t: T + 120 * MIN + 20_000, raw: 25 }, { t: T + 120 * MIN + 40_000, raw: 30 }]), T, T + 132 * MIN);
  assert.ok(r.at(T + 121 * MIN) && r.at(T + 121 * MIN)!.held === undefined, 'fixture guard: live on the average');
  assert.ok(!r.asked.some((x) => x.at >= T + 120 * MIN), 'nothing is asked: two normal ones already stand');
  assert.equal(r.at(T + 131 * MIN), undefined, 'released: let go at the window\'s end, not held');
});

test('rtt-degraded: our OWN routed read failing over is a route change too, though the sample reports none (v0.79.2 review)', () => {
  const r = holdRunAsked(veryslow([{ t: T + 120 * MIN, raw: 1194 }]), T, T + 131 * MIN, { ownRerouteAt: new Map([[6, T + 120 * MIN + 1_350]]) });
  assert.ok(r.asked.some((x) => x.at === T + 120 * MIN && Math.abs(x.raw - 1194) < 1), 'asked about it');
  assert.equal(r.at(T + 131 * MIN)!.evidence[0].value.endsWith('· 130m ago'), true, 'the hold is not refreshed by it');
  const far = holdRunAsked(veryslow([{ t: T + 120 * MIN, raw: 1194 }]), T, T + 131 * MIN, { ownRerouteAt: new Map([[6, T + 117 * MIN]]) });
  assert.equal(far.at(T + 131 * MIN)!.evidence[0].value.endsWith('· 11m ago'), true, 'a failover minutes away is not this read\'s');
});

test('rtt-degraded: a route change on the NEXT sample counts; one minutes later does not (ROUTE_READ_SPAN_MS, v0.79.2 review)', () => {
  const rc = (dt: number) => (now: number) => [...veryslow([{ t: T + 120 * MIN, raw: 1194 }])(now),
    ...(T + 120 * MIN + dt <= now ? [ev({ t: T + 120 * MIN + dt, rtt: 645, dTx: 0, dRx: 0, fresh: false, dRouteChanges: 1 })] : [])].sort((a, b) => a.t - b.t);
  assert.equal(holdRunAsked(rc(10_000), T, T + 131 * MIN).at(T + 131 * MIN)!.evidence[0].value.endsWith('· 130m ago'), true, '+10 s: the same read');
  const later = holdRunAsked(rc(3 * MIN), T, T + 131 * MIN);
  assert.equal(later.at(T + 131 * MIN)!.evidence[0].value.endsWith('· 11m ago'), true, '+3 min: another event');
  assert.ok(!later.asked.some((x) => x.at > T + 120 * MIN), 'and it is not taken for the read\'s, so nothing is asked about it');
});

test('rtt-degraded: a normal answer to a re-route doubt ends the hold as the second normal round trip (v0.79.2 review)', () => {
  const ring = (now: number) => veryslow([{ t: T + 120 * MIN, raw: 1194 }, { t: T + 121 * MIN, raw: 30 }])(now).map((x) => (x.t === T + 120 * MIN ? { ...x, dRouteChanges: 1 } : x));
  const r = holdRunAsked(ring, T, T + 132 * MIN);
  assert.ok(!r.asked.some((x) => x.at === T + 121 * MIN), 'no second confirmation is asked');
  assert.equal(r.at(T + 132 * MIN), undefined, 'released, and let go at the window\'s end');
});

test('rtt-degraded: with the sweep off nothing can be held, so a lone normal round trip asks nothing and ends the hold\'s reading, as in v0.79.1 (v0.79.2 review)', () => {
  const r = holdRunAsked(veryslow([{ t: T + 10 * MIN, raw: 25 }]), T, T + 21 * MIN, { sweepMs: null });
  assert.ok(!r.asked.some((x) => x.at >= T + 10 * MIN), 'no confirmation where no hold can matter');
  assert.equal(r.at(T + 21 * MIN), undefined);
});

test('node-down: a death at the driver\'s start on a node auto-ping does not probe dwells NODE_DOWN_START_DWELL_MS; any other death DWELL_MS; once raised it stays raised (v0.79.2)', () => {
  assert.equal(NODE_DOWN_START_DWELL_MS, 90 * MIN);
  assert.equal(NODE_DOWN_START_WINDOW_MS, 10 * MIN);
  const run = (n: () => NodeSnapshot, startedAt: number | null, minutes: number) => {
    const state: SymptomState = new Map();
    let first: number | null = null; let last = false;
    for (let m = 0; m <= minutes; m++) {
      const nn = n();
      const out = detectSymptoms(input({ nodes: [node(1), nn], recent: new Map([[nn.nodeId, []]]), now: T + m * MIN, driverStarts: startedAt == null ? [] : [{ from: startedAt, to: startedAt }] }), state);
      last = out.some((x) => x.kind === 'node-down');
      if (first == null && last) first = m;
    }
    return { first, last };
  };
  const flirs = () => node(60, { status: NodeStatus.Dead, isListening: false, isFrequentListening: true } as never);
  assert.equal(run(flirs, T - 2 * MIN, 95).first, 90, 'a FLiRS node Dead 2 min after the driver started: at 90 min');
  assert.equal(run(flirs, T - 20 * MIN, 10).first, 5, 'the same node Dead 20 min after the start: at 5 min');
  assert.equal(run(flirs, null, 10).first, 5, 'no known start: at 5 min');
  assert.equal(run(() => node(7, { status: NodeStatus.Dead, isListening: true }), T - MIN, 10).first, 5, 'a listening node at the start: at 5 min');
  assert.equal(run(() => node(8, { status: NodeStatus.Dead, isListening: null } as never), T - MIN, 95).first, 90, 'a node whose capability is not yet known at the start: at 90 min');
  // Latched: raised at 5 min outside the window, it is not withdrawn if the flags change.
  let m = 0;
  const flip = () => node(9, { status: NodeStatus.Dead, isListening: m++ < 8 ? true : false } as never);
  const r = run(flip, T - MIN, 12);
  assert.equal(r.first, 5, 'raised while it read as listening');
  assert.equal(r.last, true, 'and still raised after its flags changed');
});

/* ── v0.80.3: our probe answered with no transmission counted ─────────────
 *
 * 2.9 % of answered sweeps in the 12-01→12-04 archive counted no transmission
 * (dTx 0, dRx ≥ 1, the average unchanged), 11.5 % at 40k and 8.1 % at 9.6k.
 * The hold ran from the last counted round trip only, so it lapsed while the
 * node was still answering; where the episode's closing burst then found the
 * node still slow, the pair rule re-armed the slowdown as a new episode.
 */

test('unmeasuredProbeAnswer: only our own probe\'s answer, after the kept round trip, inside the span, answered with no transmission counted (v0.80.3)', () => {
  assert.equal(PROBE_ANSWER_SPAN_MS, 30_000);
  const kept = T;
  const probe = T + 120 * MIN;
  const ans = (over: Partial<EvidenceSample> = {}) => ev({ t: probe + 10_000, dTx: 0, dRx: 1, fresh: true, ...over });
  assert.equal(unmeasuredProbeAnswer(ans(), probe, kept), true);
  assert.equal(unmeasuredProbeAnswer(ans({ t: probe }), probe, kept), true, 'on the sample stamped at the send');
  assert.equal(unmeasuredProbeAnswer(ans({ t: probe + PROBE_ANSWER_SPAN_MS }), probe, kept), true, 'at the span\'s end');
  assert.equal(unmeasuredProbeAnswer(ans({ t: probe + PROBE_ANSWER_SPAN_MS + 1 }), probe, kept), false, 'later: the node\'s own report');
  assert.equal(unmeasuredProbeAnswer(ans({ t: probe + 90_000 }), probe, kept, 120_000), true, 'the caller\'s span: a slower sample cadence');
  assert.equal(unmeasuredProbeAnswer(ans({ t: probe - 1 }), probe, kept), false, 'before the probe left');
  assert.equal(unmeasuredProbeAnswer(ans(), null, kept), false, 'no probe of ours');
  assert.equal(unmeasuredProbeAnswer(ans({ t: kept + 10_000 }), kept, kept), false, 'the probe that measured the kept round trip');
  assert.equal(unmeasuredProbeAnswer(ans(), probe, probe + 1), false, 'a probe older than the kept round trip');
  assert.equal(unmeasuredProbeAnswer(ans({ dTx: 1 }), probe, kept), false, 'a transmission counted: a round trip, not this');
  assert.equal(unmeasuredProbeAnswer(ans({ dTx: null }), probe, kept), false, 'an unknown count is not a zero');
  assert.equal(unmeasuredProbeAnswer(ans({ dRx: 0 }), probe, kept), false, 'nothing came back');
  assert.equal(unmeasuredProbeAnswer(ans({ dRx: null }), probe, kept), false, 'unknown: nothing known to have come back');
  assert.equal(unmeasuredProbeAnswer(ans({ fresh: false }), probe, kept), false, 'a re-read of cached statistics');
});

/** slowPair's node (kept reading 410 ms at T+1), then samples answered with no
 *  transmission counted (the average unchanged at 378.1), and any measured
 *  round trips; ticks each minute and records what rtt-degraded showed and
 *  every confirmation asked. */
function answerRun(answers: number[], o: { probes?: number[]; more?: { t: number; raw: number }[]; to: number; dTx?: number | null; dFlaps?: number; crossings?: number[] }) {
  const state: SymptomState = new Map();
  const seen = new Map<number, Symptom | undefined>();
  const asked: { at: number; raw: number | null }[] = [];
  const base = trips(350, [{ t: T, raw: 420 }, { t: T + MIN, raw: 410 }, ...(o.more ?? [])]);
  const ring = [...base, ...answers.map((t) => ev({ t, rtt: 378.1, dTx: o.dTx === undefined ? 0 : o.dTx, dRx: 1, dFlaps: o.dFlaps ?? 0 })),
    ...(o.crossings ?? []).map((t) => ev({ t, rtt: 378.1, fresh: false, dTx: 0, dRx: 0, dFlaps: 1 }))].sort((a, b) => a.t - b.t);
  // A measured round trip after an answer is read against the answer's average.
  let avg: number | null = null;
  for (const x of ring) { if (x.dTx === 0 && avg != null) x.rtt = avg; else avg = x.rtt; }
  for (let now = T; now <= o.to; now += MIN) {
    const suspects: { id: number; raw: number | null }[] = [];
    const out = detectSymptoms(input({
      nodes: [node(1), node(6)], recent: new Map([[6, ring.filter((x) => x.t <= now)]]), now,
      confirmable: true, sweepMs: SWEEP, baselines: unlearned(), suspects,
      // The engine knows the newest probe sent by `now`.
      ...(o.probes ? { probeAt: new Map(o.probes.filter((p) => p <= now).slice(-1).map((p) => [6, p] as [number, number])) } : {}),
    }), state);
    seen.set(now, out.find((x) => x.kind === 'rtt-degraded'));
    // The breach's first slow round trip asks one too (v0.78.0); not this.
    for (const q of suspects) if (now > T + 10 * MIN) asked.push({ at: now, raw: q.raw });
  }
  return { at: (t: number) => seen.get(t), asked, state };
}
/** Our sweep probe at `t` − 5 s, answered on the sample at `t`. */
const sweptAt = (...ts: number[]) => ts.map((t) => t - 5_000);

test('rtt-degraded: a held breach whose sweep is answered with no transmission counted is held from that answer, once, and one confirmation is asked (v0.80.3)', () => {
  const at = T + 120 * MIN;
  const before = answerRun([at], { to: T + 280 * MIN });
  assert.equal(before.at(T + 151 * MIN)?.held, true, 'fixture guard: without the probe stamp, held to 1 + 150');
  assert.equal(before.at(T + 152 * MIN), undefined, 'and lapsed, as in v0.80.2');
  assert.deepEqual(before.asked, [], 'and nothing is asked');
  const r = answerRun([at], { probes: sweptAt(at), to: T + 280 * MIN });
  assert.ok(r.at(at) && r.at(at)!.held === undefined, 'live while the answer is in the window (the average is over the ceiling)');
  for (const m of [131, 152, 200, 270]) {
    const h = r.at(T + m * MIN);
    assert.equal(h?.held, true, `m${m}: held`);
    assert.equal(h!.sinceMs, T + MIN, `m${m}: the same breach`);
  }
  assert.equal(r.at(T + 271 * MIN), undefined, 'the answer plus the sweep cadence plus the margin');
  // Asked on every tick the answer is in the window, never about a round trip.
  const ticks = r.asked.map((q) => q.at);
  assert.deepEqual(ticks, Array.from({ length: WINDOW_MS / MIN + 1 }, (_, i) => at + i * MIN));
  assert.ok(r.asked.every((q) => q.raw === null), 'no round trip was measured, so the frame carries none');
  assert.equal(r.state.get('6:rtt-degraded')?.rtt, undefined, 'fixture guard: the kept reading went with the breach');
});

test('rtt-degraded: the answered-not-measured extension is capped at one per kept reading (v0.80.3)', () => {
  const a1 = T + 120 * MIN;
  const a2 = T + 240 * MIN;
  const r = answerRun([a1, a2], { probes: sweptAt(a1, a2), to: T + 400 * MIN });
  assert.equal(r.at(T + 270 * MIN)?.held, true);
  assert.equal(r.at(T + 271 * MIN), undefined, 'a second unmeasured answer does not stretch the hold again');
  assert.ok(r.asked.every((q) => q.at <= a1 + WINDOW_MS), 'nor asks again');
});

test('rtt-degraded: a measured round trip after an extension keeps the reading as before, and its own deadline may be extended once more (v0.80.3)', () => {
  const a1 = T + 120 * MIN;
  const a2 = T + 320 * MIN;
  const r = answerRun([a1, a2], { probes: sweptAt(a1, a2), more: [{ t: T + 200 * MIN, raw: 400 }], to: T + 480 * MIN });
  assert.equal(r.at(T + 350 * MIN)?.held, true, 'held from 200 + 150 = 350 at least');
  assert.equal(r.at(T + 351 * MIN)?.held, true, 'and past it: the kept reading of 200 was answered at 320');
  assert.equal(r.at(T + 470 * MIN)?.held, true);
  assert.equal(r.at(T + 471 * MIN), undefined);
});

test('rtt-degraded: the node\'s own receive-only report outside the span moves nothing, nor does an answer whose count is unknown (v0.80.3)', () => {
  const at = T + 120 * MIN;
  // A report 2 min after our probe: outside the span.
  const own = answerRun([at], { probes: [at - 2 * MIN], to: T + 160 * MIN });
  assert.equal(own.at(T + 152 * MIN), undefined, 'lapses as before');
  assert.deepEqual(own.asked, []);
  // No probe at all near it.
  const none = answerRun([at], { probes: [T - 10_000], to: T + 160 * MIN });
  assert.equal(none.at(T + 152 * MIN), undefined);
  // The answer's transmission count is unknown (a counter reset).
  const unknown = answerRun([at], { probes: sweptAt(at), dTx: null, to: T + 160 * MIN });
  assert.equal(unknown.at(T + 152 * MIN), undefined);
  assert.deepEqual(unknown.asked, []);
});

test('rtt-degraded: an answer after a Dead crossing since our probe moves nothing (v0.80.3 review)', () => {
  // The node went Dead on our probe (a NoAck moves no counter) and its own
  // report revived it inside the span: that report cannot be told from an answer.
  const at = T + 120 * MIN;
  const r = answerRun([at], { probes: sweptAt(at), dFlaps: 1, to: T + 160 * MIN });
  assert.equal(r.at(T + 151 * MIN)?.held, true);
  assert.equal(r.at(T + 152 * MIN), undefined, 'lapses as in v0.80.2');
  assert.deepEqual(r.asked, [], 'and no confirmation is asked: the post-kill hold would keep it from being sent');
});

test('rtt-degraded: the Dead crossing counts from the probe to the answer, on whichever sample it drained (v0.80.3 review)', () => {
  const at = T + 120 * MIN; // the probe left 5 s before
  const between = answerRun([at], { probes: sweptAt(at), crossings: [at - 3_000], to: T + 160 * MIN });
  assert.equal(between.at(T + 152 * MIN), undefined, 'a crossing on an earlier sample than the answer');
  assert.deepEqual(between.asked, []);
  const before = answerRun([at], { probes: sweptAt(at), crossings: [at - 20_000], to: T + 160 * MIN });
  assert.equal(before.at(T + 152 * MIN)?.held, true, 'a crossing before the probe left does not reject its answer');
});

test('rtt-degraded: an answer late in the first deadline holds to two cadences plus two margins past the round trip, at most (v0.80.3 review)', () => {
  // A sweep 29 min late (a long queue, a pause, a probe hold) is still inside
  // the first deadline (1 + 150); the hold then runs 150 min from its answer.
  const a1 = T + 150 * MIN;
  const a2 = T + 270 * MIN;
  const r = answerRun([a1, a2], { probes: sweptAt(a1, a2), to: T + 320 * MIN });
  assert.equal(r.at(T + 300 * MIN)?.held, true, '299 min past the round trip at T+1');
  assert.equal(r.at(T + 301 * MIN), undefined, 'and no further: the second answer changes nothing');
});

test('rtt-degraded: the answer span is the caller\'s — a slower evidence cadence widens it (v0.80.3 review)', () => {
  const at = T + 120 * MIN;
  const run = (span?: number): boolean => {
    const state: SymptomState = new Map();
    const ring = [...trips(350, [{ t: T, raw: 420 }, { t: T + MIN, raw: 410 }]), ev({ t: at, rtt: 378.1, dTx: 0, dRx: 1 })];
    let held = false;
    for (let now = T; now <= T + 200 * MIN; now += MIN) {
      const out = detectSymptoms({ ...input({ nodes: [node(1), node(6)], recent: new Map([[6, ring.filter((x) => x.t <= now)]]), now, confirmable: true, sweepMs: SWEEP, baselines: unlearned(), probeAt: new Map([[6, at - 90_000]]) }), ...(span != null ? { probeAnswerSpanMs: span } : {}) }, state);
      if (now === T + 200 * MIN) held = out.find((x) => x.kind === 'rtt-degraded')?.held === true;
    }
    return held;
  };
  assert.equal(run(), false, 'fixture guard: 90 s is outside the default 30 s span');
  assert.equal(run(120_000), true, 'inside a 120 s span (a 60 s evidence cadence)');
});

test('rtt-degraded: inside a deadline an unmeasured answer moved, a lone normal round trip owes one confirmation (v0.80.3 review)', () => {
  const a1 = T + 120 * MIN;
  const r = answerRun([a1], { probes: sweptAt(a1), more: [{ t: T + 200 * MIN, raw: 100 }], to: T + 205 * MIN });
  assert.ok(r.asked.some((q) => q.at === T + 200 * MIN && q.raw != null && q.raw < 300), 'the normal round trip past the first deadline is asked about');
  assert.equal(r.state.get('6:rtt-degraded')?.rttDoubt?.kind, 'normal');
});

test('rtt-degraded: nothing is extended with the sweep off — no hold to extend (v0.80.3)', () => {
  const at = T + 120 * MIN;
  const state: SymptomState = new Map();
  const ring = [...trips(350, [{ t: T, raw: 420 }, { t: T + MIN, raw: 410 }]), ev({ t: at, rtt: 378.1, dTx: 0, dRx: 1 })];
  let held = false;
  for (let now = T; now <= T + 140 * MIN; now += MIN) {
    const out = detectSymptoms(input({ nodes: [node(1), node(6)], recent: new Map([[6, ring.filter((x) => x.t <= now)]]), now, confirmable: true, baselines: unlearned(), probeAt: new Map([[6, at - 5_000]]) }), state);
    if (now > at + WINDOW_MS && out.some((x) => x.kind === 'rtt-degraded')) held = true;
  }
  assert.equal(held, false);
});

test('missed-replies and return-path-degraded can both show for one node; neither suppresses the other (v0.82.0)', () => {
  const H = 1_800_000;
  const b0 = Math.floor(T / H) * H;
  const coarse: CoarseBucket[] = [];
  for (let k = 8; k >= 1; k--) {
    coarse.push({ t0: b0 - k * H, n: 180, freshN: 180, invalidW: 0, dTx: 4, dTimeout: 2, dDropTx: 0, dRx: 1, flaps: 0, routeChanges: 0,
      s2: 0, s2N: 0, rssiN: 0, rssiSum: 0, rssiMin: null, rssiMax: null, rttN: 0, rttSum: 0, rateMin: null });
  }
  const nodes = [node(1), node(6)];
  const inp = (now: number) => input({ nodes, recent: new Map([[6, window(now, 12, { dTx: 100, dTimeout: 30 })]]), now, coarse: { 6: coarse } });
  const out = settle(inp, new Map(), T, 6);
  assert.ok(out.some((s) => s.kind === 'return-path-degraded' && s.nodeId === 6), 'the 10-minute detector');
  assert.ok(out.some((s) => s.kind === 'missed-replies' && s.nodeId === 6), 'and the 24 h one');
});
