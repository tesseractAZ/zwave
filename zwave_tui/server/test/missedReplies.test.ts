// missed-replies (v0.82.0): a listening node that acknowledges the controller's
// requests while the replies it owes keep going missing, judged over the last
// 24 h of the coarse tier. Each fixture below sits on one rule's boundary, so
// the mutation harness can tell the rules apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectSymptoms, heldSymptoms, missedReplyWindow, armingNodes, DWELL_MS, PROBE_ANSWER_SPAN_MS, MISSED_REPLY_WINDOW_MS, type DetectInput, type Symptom, type SymptomState } from '../src/zwave/symptoms';
import type { BaselineStore, RateNormal, ContNormal } from '../src/zwave/baselines';
import { NodeStatus, type NodeSnapshot, type ControllerSnapshot } from '../src/types';
import { COARSE_BUCKET_MS, type CoarseBucket } from '../src/zwave/evidenceStore';

const T = 1_000_000_000_000;
const H = COARSE_BUCKET_MS;
/** The bucket `T` falls in: `T` is 1 000 000 ms (16 min 40 s) into it. */
const B0 = Math.floor(T / H) * H;
const MIN = 60_000;
const DAY = 86_400_000;

function node(id: number, over: Partial<NodeSnapshot> = {}): NodeSnapshot {
  return {
    nodeId: id, deviceId: 'd' + id, name: `Node ${id}`, area: null, status: NodeStatus.Alive,
    statusLabel: 'alive', ready: true, isRouting: true, isListening: true, isLongRange: false,
    isController: id === 1, isSecure: true, securityClass: 'S2', manufacturer: null, model: null,
    battery: null, firmware: null, stats: {} as never, entities: [], ...over,
  };
}

/** One full coarse bucket `k` half-hours before the current one. */
function bucket(k: number, c: { tx?: number; to?: number; rx?: number } = {}): CoarseBucket {
  return {
    t0: B0 - k * H, n: 180, freshN: 180, invalidW: 0, dTx: c.tx ?? 0, dTimeout: c.to ?? 0, dDropTx: 0, dRx: c.rx ?? 0,
    flaps: 0, routeChanges: 0, s2: 0, s2N: 0, rssiN: 0, rssiSum: 0, rssiMin: null, rssiMax: null, rttN: 0, rttSum: 0, rateMin: null,
  };
}
const ring = (...bs: CoarseBucket[]): CoarseBucket[] => [...bs].sort((a, b) => a.t0 - b.t0);

/** Node 16's live shape on 12-14: 72 acknowledged sends, 48 replies missing,
 *  every one of the 18 half-hours with a send missed at least once. */
function node16(): CoarseBucket[] {
  const out: CoarseBucket[] = [];
  for (let i = 0; i < 18; i++) out.push(bucket(1 + 2 * i, { tx: 4, to: i < 12 ? 3 : 2, rx: 1 }));
  return ring(...out);
}

function baselines(): BaselineStore {
  const timeout: RateNormal = { rate: 0.02, trials: 500, ready: true, days: 5 };
  const cont: ContNormal = { median: 30, scale: 8, ready: true, days: 5 };
  return {
    path: '/x', observe() {}, resetNode() {}, reset() {}, load() {}, save() {},
    timeoutNormal: () => timeout, rssiNormal: () => cont, rttNormal: () => cont,
  } as unknown as BaselineStore;
}

function input(now: number, coarse: Record<number, CoarseBucket[]>, opts: { nodes?: NodeSnapshot[]; sweepMs?: number } = {}): DetectInput {
  return {
    now,
    nodes: opts.nodes ?? [node(1), node(16)],
    controller: { backgroundRSSI: [] } as unknown as ControllerSnapshot,
    baselines: baselines(),
    latest: () => undefined, recent: () => [],
    controllerSamples: () => [], coverage: () => null, rateRun: () => null, rttSeed: () => null,
    ...(opts.sweepMs != null ? { sweepMs: opts.sweepMs } : {}),
    recordingSince: () => now - 30 * DAY,
    sleeperWatch: () => null, duplicateBursts: () => [],
    coarse: (id) => coarse[id] ?? [],
  };
}

const mr = (out: Symptom[], id = 16): Symptom | undefined => out.find((s) => s.kind === 'missed-replies' && s.nodeId === id);

/** Two ticks a dwell apart, on a fresh state: whether it raised. */
function raises(coarse: CoarseBucket[], opts: { nodes?: NodeSnapshot[]; sweepMs?: number; id?: number } = {}): Symptom | undefined {
  const state: SymptomState = new Map();
  detectSymptoms(input(T, { [opts.id ?? 16]: coarse }, opts), state);
  return mr(detectSymptoms(input(T + DWELL_MS, { [opts.id ?? 16]: coarse }, opts), state), opts.id);
}

const KEY = '16:missed-replies';
/** A raised entry, matured an hour ago and judged 10 s ago. */
const matured = () => ({ since: T - 3_600_000, lastSeen: T - 10_000, hits: 300 });

// ── the window ───────────────────────────────────────────────────────────────

test('missed-replies window: a timeout makes a missed bucket at once, the open one included (v0.82.0)', () => {
  const w = missedReplyWindow(ring(bucket(0, { tx: 1, to: 1 }), bucket(1, { tx: 4, to: 1 }), bucket(2, { tx: 4, to: 1 }), bucket(3, { tx: 4, to: 1 })), T);
  assert.ok(w);
  assert.equal(w.missedInARow, 4, 'the open bucket counts as a miss');
  assert.equal(w.newestMissAt, B0);
  assert.equal(w.missedBuckets, 4);
  assert.deepEqual([w.tx, w.timeouts], [13, 4]);
});

test('missed-replies window: an answered bucket needs a send, a received command and a settled close', () => {
  const missed = [bucket(5, { tx: 4, to: 1 }), bucket(4, { tx: 4, to: 1 }), bucket(3, { tx: 4, to: 1 })];
  const shape = ring(...missed, bucket(2, { tx: 4, rx: 1 }), bucket(1, { tx: 4, rx: 1 }));
  // Bucket 1 closes at B0; its settle span ends PROBE_ANSWER_SPAN_MS later.
  assert.equal(missedReplyWindow(shape, B0 + PROBE_ANSWER_SPAN_MS)?.answeredInARow, 2, 'settled at the exact boundary');
  assert.equal(missedReplyWindow(shape, B0 + PROBE_ANSWER_SPAN_MS - 1)?.answeredInARow, 1, 'one ms short: no verdict yet');
  const noRx = ring(...missed, bucket(2, { tx: 4, rx: 1 }), bucket(1, { tx: 4 }));
  assert.equal(missedReplyWindow(noRx, T)?.answeredInARow, 1, 'a send with nothing received is no verdict');
  assert.equal(missedReplyWindow(noRx, T)?.missedInARow, 0);
});

test('missed-replies window: null under 4 acknowledged sends or under 3 half-hours with a send', () => {
  assert.equal(missedReplyWindow(ring(bucket(1, { tx: 1, to: 1 }), bucket(2, { tx: 1, to: 1 }), bucket(3, { tx: 1, to: 1 })), T), null, '3 sends');
  assert.equal(missedReplyWindow(ring(bucket(1, { tx: 4, to: 1 }), bucket(2, { tx: 4, to: 1 }), bucket(3, { rx: 5 })), T), null,
    'two send buckets and one with only received commands');
  const ok = missedReplyWindow(ring(bucket(1, { tx: 2, to: 1 }), bucket(2, { tx: 1, to: 1 }), bucket(3, { tx: 1, to: 1 })), T);
  assert.ok(ok);
  assert.deepEqual([ok.tx, ok.sendBuckets], [4, 3]);
});

test('missed-replies window: it ends 24 h back, exclusive', () => {
  const old: CoarseBucket = { ...bucket(0, { tx: 10 }), t0: T - MISSED_REPLY_WINDOW_MS };
  const shape = ring(old, bucket(1, { tx: 4 }), bucket(2, { tx: 4 }), bucket(3, { tx: 4 }));
  assert.equal(missedReplyWindow(shape, T)?.tx, 12, 'a bucket exactly 24 h old is out');
  assert.equal(missedReplyWindow(shape, T - 1)?.tx, 22, 'a ms younger it is in');
});

test('missed-replies window: a bucket dated after now gives null (the clock stepped back)', () => {
  assert.equal(missedReplyWindow(ring(...node16(), { ...bucket(0, { tx: 1 }), t0: T + 1 }), T), null);
});

// ── raise ────────────────────────────────────────────────────────────────────

test('missed-replies raises on the node-16 shape: 72 sent, 48 missed, 18 of 18 half-hours (v0.82.0)', () => {
  const s = raises(node16());
  assert.ok(s, 'raised');
  assert.equal(s.severity, 'warn');
  assert.equal(s.basis, 'measured');
  assert.equal(s.sinceMs, T, 'dated from the first breaching tick');
  assert.equal(s.evidence[0].value, '48 of 72 acknowledged sends (67%)');
  assert.equal(s.evidence[1].value, '18; newest 18 in a row');
  assert.equal(s.evidence[2].value, '18');
  assert.match(s.narrative, /acknowledged 72 of the controller's transmissions/);
  assert.match(s.narrative, /48 times the reply the driver waited for did not come in time \(67%\), in 18 separate half-hours\./);
  assert.match(s.narrative, /18 commands from it reached the controller/);
  assert.doesNotMatch(s.narrative, /no frame/i, 'the acknowledgements did arrive');
});

test('missed-replies does not raise before the dwell', () => {
  assert.equal(mr(detectSymptoms(input(T, { 16: node16() }), new Map())), undefined);
});

test('missed-replies: the rate bar is 25 % — 4 of 16 raises, 4 of 17 does not', () => {
  assert.ok(raises(ring(bucket(1, { tx: 4, to: 1 }), bucket(2, { tx: 4, to: 1 }), bucket(3, { tx: 4, to: 1 }), bucket(4, { tx: 4, to: 1 }))), '4/16');
  assert.equal(raises(ring(bucket(1, { tx: 4, to: 1 }), bucket(2, { tx: 4, to: 1 }), bucket(3, { tx: 4, to: 1 }), bucket(4, { tx: 5, to: 1 }))), undefined, '4/17');
});

test('missed-replies: three missed replies do not raise; the fourth does', () => {
  const three = [bucket(1, { tx: 4, to: 1 }), bucket(2, { tx: 4, to: 1 }), bucket(3, { tx: 4, to: 1 })];
  assert.equal(raises(ring(...three)), undefined, '3 of 12');
  assert.ok(raises(ring(...three, bucket(4, { tx: 4, to: 1 }))), '4 of 16');
});

test('missed-replies: the misses must span 3 half-hours', () => {
  assert.equal(raises(ring(bucket(3, { tx: 4, rx: 1 }), bucket(2, { tx: 4, to: 2 }), bucket(1, { tx: 4, to: 2 }))), undefined, 'two half-hours');
  assert.ok(raises(ring(bucket(3, { tx: 4, to: 1 }), bucket(2, { tx: 4, to: 2 }), bucket(1, { tx: 4, to: 1 }))), 'three half-hours');
});

test('missed-replies: the newest two judged half-hours must both be misses; a Set-only or receive-only bucket gives no verdict', () => {
  const older = [bucket(5, { tx: 4, to: 2 }), bucket(4, { tx: 4, to: 2 }), bucket(3, { tx: 4, to: 2 })];
  assert.equal(raises(ring(...older, bucket(2, { tx: 4, rx: 1 }), bucket(1, { tx: 4, to: 1 }))), undefined, 'answered, then one miss');
  assert.ok(raises(ring(...older, bucket(2, { tx: 4, rx: 1 }), bucket(1, { tx: 4, to: 1 }), bucket(0, { tx: 1, to: 1 }))), 'then a second miss');
  // Misses, then a closed Set-only half-hour and an open receive-only one.
  const misses = [bucket(5, { tx: 4, to: 2 }), bucket(4, { tx: 4, to: 2 }), bucket(3, { tx: 4, to: 2 }), bucket(2, { tx: 4, to: 2 })];
  assert.ok(raises(ring(...misses, bucket(1, { tx: 2 }), bucket(0, { rx: 3 }))), 'neither is a verdict');
});

test('missed-replies: to raise, the newest miss must be recent', () => {
  // Bucket 6 started 3 h 16 min 40 s before T: past the 3 h allowance.
  const shape = (k: number) => ring(bucket(k + 3, { tx: 4, to: 2 }), bucket(k + 2, { tx: 4, to: 2 }), bucket(k + 1, { tx: 4, to: 2 }), bucket(k, { tx: 4, to: 2 }));
  assert.ok(raises(shape(5)), 'newest miss 2 h 46 min before T');
  assert.equal(raises(shape(6)), undefined, 'newest miss 3 h 16 min before T');
});

test('missed-replies: recency follows the sweep cadence', () => {
  // Bucket 7 started 3 h 46 min 40 s before T: inside a 3 h sweep plus 1 h.
  const shape = ring(bucket(10, { tx: 4, to: 2 }), bucket(9, { tx: 4, to: 2 }), bucket(8, { tx: 4, to: 2 }), bucket(7, { tx: 4, to: 2 }));
  assert.ok(raises(shape, { sweepMs: 3 * 3_600_000 }), 'a 3 h sweep');
  assert.equal(raises(shape), undefined, 'no sweep: the 3 h floor');
  assert.equal(raises(shape, { sweepMs: 2 * 3_600_000 }), undefined, 'a 2 h sweep: still the 3 h floor');
});

// ── hold and clear ───────────────────────────────────────────────────────────

test('missed-replies: one answered half-hour keeps it; two clear it', () => {
  const misses = [bucket(6, { tx: 4, to: 2 }), bucket(5, { tx: 4, to: 2 }), bucket(4, { tx: 4, to: 2 }), bucket(3, { tx: 4, to: 2 })];
  const state: SymptomState = new Map();
  detectSymptoms(input(T, { 16: ring(...misses) }), state);
  assert.ok(mr(detectSymptoms(input(T + DWELL_MS, { 16: ring(...misses) }), state)), 'raised');
  const one = ring(...misses, bucket(2, { tx: 1, rx: 1 }));
  const kept = mr(detectSymptoms(input(T + 2 * DWELL_MS, { 16: one }), state));
  assert.ok(kept, 'one answered: kept');
  assert.equal(kept.sinceMs, T);
  assert.equal(kept.evidence[1].value, '4; the newest was answered');
  const two = ring(...misses, bucket(2, { tx: 1, rx: 1 }), bucket(1, { tx: 1, rx: 1 }));
  assert.equal(mr(detectSymptoms(input(T + 3 * DWELL_MS, { 16: two }), state)), undefined, 'two answered: cleared');
  assert.equal(state.has(KEY), false);
});

test('missed-replies: the hold bar is 15 % — 4 of 20 keeps, 4 of 29 clears', () => {
  const four = [bucket(4, { tx: 4, to: 1 }), bucket(3, { tx: 4, to: 1 }), bucket(2, { tx: 4, to: 1 }), bucket(1, { tx: 4, to: 1 })];
  const run = (tx: number) => {
    const state: SymptomState = new Map();
    detectSymptoms(input(T, { 16: ring(...four) }), state);
    assert.ok(mr(detectSymptoms(input(T + DWELL_MS, { 16: ring(...four) }), state)), 'raised on 4 of 16');
    return mr(detectSymptoms(input(T + 2 * DWELL_MS, { 16: ring(...four, bucket(0, { tx })) }), state));
  };
  assert.ok(run(4), '4 of 20 (20 %) holds');
  assert.equal(run(13), undefined, '4 of 29 (13.8 %) clears');
});

test('missed-replies: a raised one holds without the recency rule; a fresh state does not raise on the same window', () => {
  const stale = ring(bucket(12, { tx: 4, to: 2 }), bucket(11, { tx: 4, to: 2 }), bucket(10, { tx: 4, to: 2 }), bucket(9, { tx: 4, to: 2 }), bucket(8, { tx: 4, to: 2 }));
  assert.equal(raises(stale), undefined, 'the newest miss is 4 h old');
  const state: SymptomState = new Map([[KEY, matured()]]);
  const s = mr(detectSymptoms(input(T, { 16: stale }), state));
  assert.ok(s, 'held');
  assert.equal(s.sinceMs, T - 3_600_000, 'keeps its first raise');
});

// ── cannot judge ─────────────────────────────────────────────────────────────

test('missed-replies: clock behind — a raised one is held, not shown', () => {
  const state: SymptomState = new Map([[KEY, matured()]]);
  const out = detectSymptoms(input(T, { 16: ring(...node16(), { ...bucket(0, { tx: 1 }), t0: B0 + H }) }), state);
  assert.equal(mr(out), undefined, 'not shown');
  assert.deepEqual(heldSymptoms(state).map((h) => h.key), [KEY], 'still live');
});

test('missed-replies: cannot judge — a raised one is held for 24 h after it was last judged; an arming one goes after the dwell', () => {
  const L = T - 10_000;
  const at = (now: number, seed: { since: number; lastSeen: number; hits: number }) => {
    const state: SymptomState = new Map([[KEY, { ...seed }]]);
    detectSymptoms(input(now, {}), state);
    return state;
  };
  const kept = at(L + MISSED_REPLY_WINDOW_MS, matured());
  assert.equal(kept.has(KEY), true, 'kept through 24 h');
  assert.deepEqual(heldSymptoms(kept).map((h) => h.key), [KEY]);
  assert.equal(at(L + MISSED_REPLY_WINDOW_MS + 1, matured()).has(KEY), false, 'gone after');
  const arming = { since: T - 60_000, lastSeen: L, hits: 2 };
  const a = at(L + DWELL_MS, arming);
  assert.equal(a.has(KEY), true, 'arming kept through the dwell');
  assert.deepEqual(heldSymptoms(a), [], 'an arming entry is never held');
  assert.equal(at(L + DWELL_MS + 1, arming).has(KEY), false, 'arming gone after the dwell');
});

test('missed-replies: returning from a hold keeps the original since and clears the hold', () => {
  const state: SymptomState = new Map([[KEY, { since: T - 7_200_000, lastSeen: T - 3_600_000, hits: 300, held: true as const }]]);
  const s = mr(detectSymptoms(input(T, { 16: node16() }), state));
  assert.ok(s);
  assert.equal(s.sinceMs, T - 7_200_000);
  assert.deepEqual(heldSymptoms(state), []);
});

test('missed-replies: a held entry leaves the quarantine once no tick has judged it for a dwell', () => {
  const state: SymptomState = new Map([[KEY, { since: T - 7_200_000, lastSeen: T - 3_600_000, hits: 300, held: true as const }]]);
  assert.equal(armingNodes(state, T).has(16), false, 'a day-long hold says nothing about the node now');
  state.set(KEY, matured());
  assert.equal(armingNodes(state, T).has(16), true, 'judged 10 s ago');
});

// ── who is judged ────────────────────────────────────────────────────────────

test('missed-replies eligibility: not listening, unknown flags or Dead do not fire; Long-Range does', () => {
  const withNode = (over: Partial<NodeSnapshot>) => raises(node16(), { nodes: [node(1), node(16, over)] });
  assert.equal(withNode({ isListening: false }), undefined, 'a sleeper');
  assert.equal(withNode({ isListening: null as never }), undefined, 'flags unknown');
  assert.equal(withNode({ status: NodeStatus.Dead }), undefined, 'Dead: node-down owns it');
  assert.ok(withNode({ isLongRange: true }), 'Long-Range');
  assert.ok(withNode({ ready: false }), 'no ready gate: a failed interview does not blind it');
});

test('missed-replies does not raise a mesh event on 8 such nodes', () => {
  const ids = [10, 11, 12, 13, 14, 15, 16, 17];
  const nodes = [node(1), ...ids.map((i) => node(i))];
  const coarse = Object.fromEntries(ids.map((i) => [i, node16()]));
  const state: SymptomState = new Map();
  detectSymptoms(input(T, coarse, { nodes }), state);
  const out = detectSymptoms(input(T + DWELL_MS, coarse, { nodes }), state);
  assert.equal(out.filter((s) => s.kind === 'missed-replies').length, 8);
  assert.equal(out.some((s) => s.kind === 'mesh-interference'), false);
  assert.ok(out.every((s) => s.subsumedBy == null), 'none subsumed');
});

test('missed-replies on a quiet node with no received command says so', () => {
  const s = raises(ring(bucket(4, { tx: 4, to: 2 }), bucket(3, { tx: 4, to: 2 }), bucket(2, { tx: 4, to: 2 }), bucket(1, { tx: 4, to: 2 })));
  assert.ok(s);
  assert.match(s.narrative, /No command from it reached the controller in that time, only its acknowledgements\./);
  assert.match(s.narrative, /, in 4 separate half-hours\./);
});
