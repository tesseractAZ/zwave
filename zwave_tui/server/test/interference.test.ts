import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeInterference, type InterferenceInput } from '../src/zwave/interference';
import type { ControllerSample, CoarseBucket, CtrlCoarseBucket } from '../src/zwave/evidenceStore';
import type { Symptom, SymptomKind } from '../src/zwave/symptoms';

const now = 1_700_000_000_000;

function cs(over: Partial<ControllerSample> = {}): ControllerSample {
  return { t: now, dMsgTx: 100, dMsgDroppedTx: 0, dNak: 0, dCan: 0, dTimeoutAck: 0, dTimeoutResponse: 0, fresh: true, bg0: null, bg1: null, bg2: null, bg3: null, ...over };
}
function bucket(hour: number, dTx: number, dTimeout: number): CoarseBucket {
  return { t0: new Date(2026, 0, 15, hour).getTime(), n: 30, freshN: 30, invalidW: 0, dTx, dTimeout, dDropTx: 0, dRx: dTx, flaps: 0, routeChanges: 0, s2: 0, s2N: 30, rssiN: 0, rssiSum: 0, rssiMin: null, rssiMax: null, rttN: 0, rttSum: 0, rateMin: null };
}
function sym(kind: SymptomKind, nodeId: number | null): Symptom {
  return { kind, nodeId, severity: 'warn', sinceMs: now - 600_000, basis: 'measured', evidence: [], narrative: `${kind} narrative.` };
}
function ccb(t0: number, floors: number[]): CtrlCoarseBucket {
  const floorSum = floors.reduce((a, b) => a + b, 0);
  return { t0, floorN: floors.length, floorSum, floorMin: Math.min(...floors), floorMax: Math.max(...floors) };
}
function inp(over: Partial<InterferenceInput> = {}): InterferenceInput {
  return { now, bgChannels: null, controllerSamples: [], controllerCoarse: [], coarseByNode: new Map(), symptoms: [], ...over };
}

test('noise floor = MEDIAN of valid channels (matches the masthead); band classifies', () => {
  const v = computeInterference(inp({ bgChannels: [-101, -104, -103, -95] }));
  assert.equal(v.noise.floor, -102, 'median of [-95,-101,-103,-104] = (-101 + -103)/2 = -102');
  assert.equal(v.noise.real, true);
  assert.equal(v.noise.band, 'clean'); // <= -98
  assert.equal(computeInterference(inp({ bgChannels: [-92, -94, -93, -95] })).noise.band, 'elevated');
  assert.equal(computeInterference(inp({ bgChannels: [-80, -82, -84, -83] })).noise.band, 'noisy');
});

test('floor uses the LEADING channel run (matches the masthead) — a middle null truncates it', () => {
  // leadingRun([-101, null, -103, -105]) = [-101] → floor -101, NOT the
  // all-valid median (-103). This is exactly what the masthead does, so the two
  // screens can never disagree on the noise floor.
  assert.equal(computeInterference(inp({ bgChannels: [-101, null, -103, -105] })).noise.floor, -101);
  // All channels present → median of all four.
  assert.equal(computeInterference(inp({ bgChannels: [-101, -104, -103, -95] })).noise.floor, -102);
  // The live-mesh shape, channel 2 a copy of channel 1: counted once (v0.80.3),
  // the median of three.
  assert.equal(computeInterference(inp({ bgChannels: [-101, -103, -103, -95] })).noise.floor, -101);
});

test('no live bg reading → floor null, real false, band unknown; sentinels ignored', () => {
  const v = computeInterference(inp({ bgChannels: null }));
  assert.equal(v.noise.floor, null);
  assert.equal(v.noise.real, false);
  assert.equal(v.noise.band, 'unknown');
  // Positive sentinels (>=125) and non-negative values are not valid RSSI.
  const s = computeInterference(inp({ bgChannels: [127, 126, null, 0] }));
  assert.equal(s.noise.floor, null, 'no valid negative channel → null');
});

test('noise trend is the per-sample median floor over controller samples that carried bg', () => {
  const samples = [cs({ bg0: -101, bg1: -103 }), cs({ bg0: null }), cs({ bg0: -99, bg1: -101 })];
  const v = computeInterference(inp({ controllerSamples: samples }));
  assert.deepEqual(v.noise.trend, [-102, -100], 'only bg-bearing samples; median each');
});

test('long-horizon coarse trend = MEAN floor per 30-min bucket (oldest first); empty buckets skipped; span in days', () => {
  const DAY = 86_400_000;
  const coarse = [
    ccb(now - 3 * DAY, [-100, -102]), // mean -101
    { t0: now - 2 * DAY, floorN: 0, floorSum: 0, floorMin: null, floorMax: null } as CtrlCoarseBucket, // no reading → skipped
    ccb(now - 1 * DAY, [-98, -100, -102]), // mean -100
    ccb(now, [-103, -101]), // mean -102
  ];
  const v = computeInterference(inp({ controllerCoarse: coarse }));
  assert.deepEqual(v.noise.trendCoarse, [-101, -100, -102], 'per-bucket means, floor-bearing buckets only, oldest first');
  assert.equal(v.noise.trendCoarseDays, 3, 'span from first to last floor-bearing bucket = 3 days');
});

test('coarse trend is empty when no controller-coarse history exists yet', () => {
  const v = computeInterference(inp({ controllerCoarse: [] }));
  assert.deepEqual(v.noise.trendCoarse, []);
  assert.equal(v.noise.trendCoarseDays, 0);
});

test('edge-cluster does NOT inflate the correlated degraded-node count (its shared repeater is healthy)', () => {
  // #6,#7 are degrading members; #10 is the edge-cluster head (a HEALTHY repeater).
  const syms = [sym('return-path-degraded', 6), sym('return-path-degraded', 7), sym('edge-cluster', 10)];
  const v = computeInterference(inp({ symptoms: syms }));
  assert.equal(v.correlated.degradedNodes, 2, 'only the two degrading members, never the healthy repeater #10');
});

test('serial band: NAK/CAN/timeoutACK drive "strained"; reply-timeout does NOT', () => {
  const span = 2 * 3_600_000; // 2h between first and last sample
  const healthy = [cs({ t: now }), cs({ t: now + span, dTimeoutResponse: 40 })]; // lots of reply-timeouts, no serial faults
  const vh = computeInterference(inp({ controllerSamples: healthy }));
  assert.equal(vh.serial.band, 'healthy', 'reply-timeout is a per-node signal, not a serial fault');
  assert.ok(vh.serial.tmoRespPerH != null && vh.serial.tmoRespPerH > 0, 'but it is still reported');
  const strained = [cs({ t: now }), cs({ t: now + span, dNak: 20 })];
  assert.equal(computeInterference(inp({ controllerSamples: strained })).serial.band, 'strained');
});

test('serial rate is fencepost-correct — the first sample’s pre-window delta is excluded', () => {
  const span = 2 * 3_600_000; // 2h span
  // cs[0] carries a big delta from BEFORE the window (100); only cs[1]'s 20
  // occurred during the span → 20 / 2h = 10/h, NOT (100+20)/2h = 60/h.
  const v = computeInterference(inp({ controllerSamples: [cs({ t: now, dNak: 100 }), cs({ t: now + span, dNak: 20 })] }));
  assert.ok(v.serial.nakPerH != null && Math.abs(v.serial.nakPerH - 10) < 1e-9, `10/h, got ${v.serial.nakPerH}`);
});

test('serial band unknown with fewer than two fresh samples', () => {
  assert.equal(computeInterference(inp({ controllerSamples: [cs()] })).serial.band, 'unknown');
  assert.equal(computeInterference(inp({ controllerSamples: [] })).serial.band, 'unknown');
});

test('diurnal heatmap: raw mesh-wide timeout rate per hour-of-day, summed across nodes', () => {
  const coarse = new Map<number, CoarseBucket[]>();
  // Node 7 + node 8 both have buckets at hour 2 (hot) and hour 14 (cool).
  coarse.set(7, [bucket(2, 100, 20), bucket(14, 100, 1)]);
  coarse.set(8, [bucket(2, 100, 10), bucket(14, 100, 1)]);
  const v = computeInterference(inp({ coarseByNode: coarse }));
  assert.equal(v.diurnal.length, 24);
  // hour 2: (20+10)/(100+100) = 0.15
  assert.ok(Math.abs((v.diurnal[2].rate ?? -1) - 0.15) < 1e-9, `hour 2 rate 0.15, got ${v.diurnal[2].rate}`);
  // hour 14: 2/200 = 0.01
  assert.ok(Math.abs((v.diurnal[14].rate ?? -1) - 0.01) < 1e-9);
  // an hour with no buckets → null (no fabricated rate)
  assert.equal(v.diurnal[9].rate, null);
});

test('diurnal: an hour below the minimum-traffic floor reads null, never a fabricated 0/0', () => {
  const coarse = new Map<number, CoarseBucket[]>([[7, [bucket(3, 5, 0)]]]); // tx 5 < MIN_HOUR_TX (20)
  const v = computeInterference(inp({ coarseByNode: coarse }));
  assert.equal(v.diurnal[3].rate, null, 'trivial traffic → no rate');
  assert.equal(v.diurnal[3].tx, 5, 'but the tx count is preserved');
});

test('coverageDays spans the coarse buckets', () => {
  const coarse = new Map<number, CoarseBucket[]>([[7, [
    { ...bucket(2, 100, 1), t0: new Date(2026, 0, 1, 2).getTime() },
    { ...bucket(2, 100, 1), t0: new Date(2026, 0, 15, 2).getTime() },
  ]]]);
  const v = computeInterference(inp({ coarseByNode: coarse }));
  assert.ok(Math.abs(v.coverageDays - 14) < 0.1, `~14 days, got ${v.coverageDays}`);
});

test('correlated: mesh-interference symptom → active; degradedNodes counts distinct per-node symptoms (not controller)', () => {
  const symptoms = [
    sym('mesh-interference', null),
    sym('return-path-degraded', 7),
    sym('rtt-degraded', 7), // same node → counted once
    sym('weak-signal', 8),
    sym('controller-degraded', null), // excluded
  ];
  const v = computeInterference(inp({ symptoms }));
  assert.equal(v.correlated.active, true);
  assert.equal(v.correlated.degradedNodes, 2, 'nodes 7 and 8 (rtt on 7 dedups; controller excluded)');
  assert.ok(/mesh-interference/.test(v.correlated.narrative));
});

test('correlated: no mesh symptom → inactive with an honest narrative', () => {
  const clean = computeInterference(inp({ symptoms: [] }));
  assert.equal(clean.correlated.active, false);
  assert.ok(/No correlated/.test(clean.correlated.narrative));
  const some = computeInterference(inp({ symptoms: [sym('weak-signal', 5)] }));
  assert.equal(some.correlated.active, false);
  assert.ok(/not correlated/.test(some.correlated.narrative), 'degraded-but-uncorrelated is stated honestly');
});

test('correlated: a mesh event HELD under controller-degraded reads held, not inactive — never the all-clear or "not correlated" narrative (v0.82.0 review)', () => {
  // Round 35: a held mesh-interference is not emitted, so read from the
  // symptoms alone it was "No correlated mesh degradation." while the engine
  // kept it live.
  const HELD = 'Many nodes are still degraded together, but controller-degraded is raised and outranks a mesh event, so the mesh event is held — live, but not among the shown symptoms.';
  const bare = computeInterference(inp({ symptoms: [sym('controller-degraded', null)], heldMesh: true }));
  assert.deepEqual(bare.correlated, { active: false, held: true, degradedNodes: 0, narrative: HELD });
  const some = computeInterference(inp({ symptoms: [sym('controller-degraded', null), sym('node-down', 7)], heldMesh: true }));
  assert.deepEqual(some.correlated, { active: false, held: true, degradedNodes: 1, narrative: HELD }, 'a per-node symptom is counted, not read as "not correlated"');
  assert.equal(computeInterference(inp({ symptoms: [sym('controller-degraded', null)] })).correlated.held, false, 'absent reads as not held');
  // A shown event is active, whatever the flag says: the two never coexist.
  const shown = computeInterference(inp({ symptoms: [sym('mesh-interference', null)], heldMesh: true }));
  assert.equal(shown.correlated.active, true);
  assert.equal(shown.correlated.held, false);
  assert.equal(shown.correlated.narrative, 'mesh-interference narrative.');
});

test('empty input yields sensible defaults (no throw, unknown bands)', () => {
  const v = computeInterference(inp());
  assert.equal(v.noise.band, 'unknown');
  assert.equal(v.serial.band, 'unknown');
  assert.equal(v.diurnal.length, 24);
  assert.equal(v.coverageDays, 0);
  assert.equal(v.correlated.active, false);
});

test('the coarse noise trend carries each bucket\'s PEAK alongside its mean (v0.49.0)', () => {
  // `floorMax` is folded and persisted per 30-minute bucket and was averaged
  // away before any screen saw it — so a five-minute interference burst,
  // diluted across 30 minutes of quiet, drew a flat line. The burst is the
  // event worth seeing; the mean is what hides it.
  // `ccb` derives floorMax from the samples, so these are real distributions.
  const v = computeInterference(inp({
    controllerCoarse: [
      ccb(1, [-104, -104, -96, -96]),   // mean -100, peak -96
      ccb(2, [-105, -105, -105, -78]),  // mean ~-98, peak -78 — the burst
    ],
  }));
  assert.equal(v.noise.trendCoarse.length, 2);
  assert.deepEqual(v.noise.trendCoarseMax, [-96, -78],
    'the peaks ride alongside the means, index-aligned');
  assert.ok(v.noise.trendCoarse[1] < -90,
    'and the MEAN of the bursty bucket still looks quiet — which is the point');
});

test('a bucket with no recorded max falls back to its MEAN, never to 0 dBm (v0.49.0)', () => {
  // 0 dBm would paint the top of a -110..-80 scale as a permanent alarm.
  const v = computeInterference(inp({
    controllerCoarse: [
      { t0: 1, floorN: 4, floorSum: -400, floorMin: -102, floorMax: null } as never,
      { t0: 2, floorN: 0, floorSum: 0, floorMin: null, floorMax: null } as never,
    ],
  }));
  assert.deepEqual(v.noise.trendCoarseMax, [-100],
    'the null-max bucket falls back to its mean; a floorN:0 bucket is skipped entirely');
  assert.equal(v.noise.trendCoarse.length, v.noise.trendCoarseMax.length,
    'the two arrays stay index-aligned by construction');
});

test('the QUIETEST bucket reading is folded through, not averaged away (v0.62.0)', () => {
  // The one member of the v0.49.0 "nothing is folded, persisted and then
  // averaged away" sweep that was missed. `floorMax` reached the screen as the
  // peak; `floorMin` had no consumer at all. The peak answers "was there a
  // burst?"; the floor of the floor answers whether the BACKGROUND itself has
  // risen — a persistent degradation rather than an event.
  const DAY = 86_400_000;
  const coarse = [
    ccb(now - 2 * DAY, [-100, -110]), // mean -105, quietest -110, noisiest -100
    ccb(now - 1 * DAY, [-98, -104]),  // mean -101, quietest -104, noisiest -98
  ];
  const v = computeInterference(inp({ controllerCoarse: coarse }));
  assert.deepEqual(v.noise.trendCoarseMin, [-110, -104],
    'the quietest reading per bucket survives the fold');
  assert.deepEqual(v.noise.trendCoarseMax, [-100, -98], 'and the noisiest still does too');
  assert.equal(v.noise.trendCoarseMin.length, v.noise.trendCoarse.length,
    'index-aligned with the means, so a consumer can zip them without a length check');
});
