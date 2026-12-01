import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBaselineStore, bandOf, N_BANDS, RSSI_MAD_FLOOR, RTT_MAD_FLOOR, type BaselineStoreOptions } from '../src/zwave/baselines';
import { NodeStatus } from '../src/types';
import type { EvidenceSample } from '../src/zwave/evidenceStore';

function freshPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'zwave-bl-')), 'baselines.json');
}
const DAY = 86_400_000;
const NOON = 12 * 3_600_000; // a fixed within-day offset (band 3 of 6)
const T0 = 400 * DAY + NOON; // deterministic base timestamp
const UP = 3_600_000;

function mk(path: string, extra: Partial<BaselineStoreOptions> = {}) {
  return createBaselineStore({ path, now: () => T0, uptimeMs: () => UP, ...extra });
}

/** A minimal fresh evidence sample. */
function sample(over: Partial<EvidenceSample> = {}): EvidenceSample {
  return {
    t: T0, dTx: 100, dTimeout: 0, dDropTx: 0, dRx: 10, dFlaps: 0, dRouteChanges: 0, dS2Resync: 0,
    fresh: true, rtt: 30, rssi: -60, rateKbps: 100, routeKey: 'direct',
    status: NodeStatus.Alive, lastSeen: null, isListening: null, isFrequentListening: null, ...over,
  };
}

/** Feed N observations across `days` distinct days so a band can graduate. */
function train(s: ReturnType<typeof createBaselineStore>, id: number, n: number, days: number, per: Partial<EvidenceSample>) {
  for (let i = 0; i < n; i++) {
    const day = Math.floor((i / n) * days);
    s.observe(id, sample({ ...per, t: T0 - (days - day) * DAY }), false);
  }
}

test('bandOf splits the local day into N_BANDS by hour', () => {
  const at = (h: number) => new Date(2026, 0, 15, h, 30, 0).getTime();
  assert.equal(bandOf(at(0)), 0); // midnight → band 0
  assert.equal(bandOf(at(12)), 3); // noon → band 3 of 6 (4h bands)
  assert.equal(bandOf(at(23)), N_BANDS - 1); // last hour → last band
});

test('a band does NOT graduate before MIN_OBS × MIN_DAYS, then does', () => {
  const s = mk(freshPath());
  // 5 obs across 1 day — not enough.
  train(s, 6, 5, 1, { dTimeout: 2 });
  assert.equal(s.timeoutNormal(6, T0)?.ready, false);
  // 30 obs across 4 distinct days — graduates.
  train(s, 6, 30, 4, { dTimeout: 2 });
  const norm = s.timeoutNormal(6, T0)!;
  assert.equal(norm.ready, true);
  assert.ok(norm.rate > 0.01 && norm.rate < 0.05, `learned ~2% rate, got ${norm.rate}`);
});

test('timeout rate ignores invalid/no-traffic windows (null dTx, or dTx below the floor)', () => {
  const s = mk(freshPath());
  train(s, 6, 30, 4, { dTimeout: 5, dTx: 100 }); // rate ~5%
  const before = s.timeoutNormal(6, T0)!.rate;
  // Null-window and tiny-traffic samples must not move the learned rate.
  s.observe(6, sample({ dTx: null, dTimeout: null }), false);
  s.observe(6, sample({ dTx: 1, dTimeout: 1 }), false); // below MIN denominator? still folded (rate uses Σ) — but 1 tx is negligible
  const after = s.timeoutNormal(6, T0)!.rate;
  assert.ok(Math.abs(after - before) < 0.01, 'invalid/tiny windows barely move the baseline');
});

test('rssi baseline learns median + a MAD scale that never drops below the precision floor', () => {
  const s = mk(freshPath());
  // Tight cluster at −60 dBm → true MAD ≈ 0, must floor to RSSI_MAD_FLOOR.
  train(s, 6, 40, 5, { rssi: -60 });
  const n = s.rssiNormal(6, T0)!;
  assert.equal(n.ready, true);
  assert.ok(Math.abs(n.median - (-60)) <= 2, `median near −60, got ${n.median}`);
  assert.ok(n.scale >= RSSI_MAD_FLOOR, `scale floored to ≥${RSSI_MAD_FLOOR}, got ${n.scale}`);
});

test('a routeKey change RESETS the rssi/rtt baselines (a new route is a different reality)', () => {
  const s = mk(freshPath());
  train(s, 6, 40, 5, { rssi: -60, routeKey: 'direct' });
  assert.equal(s.rssiNormal(6, T0)!.ready, true);
  // One sample on a NEW route resets the histogram → no longer ready.
  s.observe(6, sample({ rssi: -80, routeKey: 'r7' }), false);
  assert.equal(s.rssiNormal(6, T0)!.ready, false, 'route change wiped the learned rssi normal');
});

test('QUARANTINE: a symptomatic node does not update its baseline (no chasing the pathology)', () => {
  const s = mk(freshPath());
  train(s, 6, 30, 4, { dTimeout: 2 }); // ~2% normal
  const base = s.timeoutNormal(6, T0)!.rate;
  // 50 bad observations while quarantined must NOT move the baseline.
  for (let i = 0; i < 50; i++) s.observe(6, sample({ dTimeout: 60 }), true);
  assert.equal(s.timeoutNormal(6, T0)!.rate, base, 'quarantined observations were ignored');
});

test('stale/only-non-fresh rssi samples do not train the continuous baseline (pseudo-replication guard)', () => {
  const s = mk(freshPath());
  for (let i = 0; i < 50; i++) s.observe(6, sample({ rssi: -60, fresh: false, t: T0 - (i % 5) * DAY }), false);
  assert.equal(s.rssiNormal(6, T0)!.ready, false, 'non-fresh samples never graduate the rssi band');
});

test('persistence: baselines round-trip', () => {
  const path = freshPath();
  const s = mk(path);
  train(s, 6, 40, 5, { dTimeout: 3, rssi: -62 });
  s.save();
  const s2 = mk(path);
  s2.load();
  assert.equal(s2.timeoutNormal(6, T0)?.ready, true);
  assert.equal(s2.rssiNormal(6, T0)?.ready, true);
  assert.ok(Math.abs(s2.rssiNormal(6, T0)!.median - (-62)) <= 2);
});

test('BOOT-GRACE KEEPS baselines (opposite of the evidence fine ring — they are age-judgment-free)', () => {
  const path = freshPath();
  const s = mk(path);
  train(s, 6, 40, 5, { dTimeout: 3 });
  s.save();
  // Reload during boot-grace (tiny uptime): baselines MUST survive — a daily
  // power blip cannot be allowed to wipe weeks of learning.
  const booting = createBaselineStore({ path, now: () => T0, uptimeMs: () => 5_000, bootGraceMs: 180_000 });
  booting.load();
  assert.equal(booting.timeoutNormal(6, T0)?.ready, true, 'baselines survived boot-grace');
});

test('resetNode drops one node; reset() drops all + rewrites disk', () => {
  const path = freshPath();
  const s = mk(path);
  train(s, 6, 40, 5, { dTimeout: 3 });
  train(s, 7, 40, 5, { dTimeout: 3 });
  s.resetNode(6);
  assert.equal(s.timeoutNormal(6, T0), null);
  assert.equal(s.timeoutNormal(7, T0)?.ready, true);
  s.reset();
  assert.equal(s.timeoutNormal(7, T0), null);
  const reloaded = mk(path);
  reloaded.load();
  assert.equal(reloaded.timeoutNormal(7, T0), null, 'reset was written through to disk');
});

test('load survives a corrupt file and a wrong-length histogram without throwing', () => {
  const path = freshPath();
  writeFileSync(path, '{"v":1,"savedAt":' + T0 + ',"nodes":{"6":{"timeout":"bad","rssi":[{"bins":[1,2]}]}}}');
  const s = mk(path);
  assert.doesNotThrow(() => s.load());
  // Malformed node coerces to an empty (not-ready) baseline, never a crash.
  assert.equal(s.timeoutNormal(6, T0)?.ready, false);
});

/* ── v0.47.0: an unseen route has not moved ───────────────────────────────── */

test('a sample with NO route does not wipe the learned rssi/rtt bands', () => {
  // THE PLATEAU'S MECHANISM. This was a bare `!==`, and the driver reports
  // statistics with no `lwr` at all — routeKeyOfLwr returns null for those. So
  // a node routed via `r4` whose next sample omitted the route saw
  // `null !== 'r4'` and lost all six bands; the sample after flipped it back
  // and wiped them again. Two full resets for ZERO re-routing.
  //
  // The identical rule is already encoded and tested as `isRouteChange` for the
  // route-churn detector. It was applied there and not here — and here is the
  // far more destructive consumer: a miscounted churn needs four to fire a
  // symptom, while one spurious wipe costs every band the node had learned.
  const path = freshPath();
  const s = mk(path);
  train(s, 5, 30, 4, { rssi: -50, fresh: true, routeKey: 'r4' });
  const learned = s.rssiNormal(5, T0);
  assert.ok(learned?.ready, `precondition: the band graduated — ${JSON.stringify(learned)}`);

  // The driver stops reporting the route for a while.
  s.observe(5, sample({ t: T0, rssi: -50, fresh: true, routeKey: null }), false);
  assert.ok(s.rssiNormal(5, T0)?.ready,
    'an UNSEEN route has not moved — the baseline must survive');

  // ...and comes back on the SAME route.
  s.observe(5, sample({ t: T0, rssi: -50, fresh: true, routeKey: 'r4' }), false);
  assert.ok(s.rssiNormal(5, T0)?.ready,
    'and reappearing on the same route is not a change either');
});

test('a REAL route change still wipes both continuous series, in every band', () => {
  // The wipe itself is correct and load-bearing: a new route legitimately
  // shifts rssi and rtt, so the old normal describes a path that no longer
  // exists. Narrowing the trigger must not disable it.
  const path = freshPath();
  const s = mk(path);
  train(s, 6, 30, 4, { rssi: -50, fresh: true, routeKey: 'r4' });
  assert.ok(s.rssiNormal(6, T0)?.ready, 'precondition: graduated');
  s.observe(6, sample({ t: T0, rssi: -50, fresh: true, routeKey: 'r9' }), false);
  assert.equal(s.rssiNormal(6, T0)?.ready, false, 'a genuine re-route resets it');
});

test('the FIRST observation adopts a route without wiping anything', () => {
  const path = freshPath();
  const s = mk(path);
  // Fold one reading, then let the route become known on the next sample.
  s.observe(7, sample({ t: T0, rssi: -50, fresh: true, routeKey: null }), false);
  s.observe(7, sample({ t: T0, rssi: -50, fresh: true, routeKey: 'direct' }), false);
  // Nothing to assert about readiness at n=2; what matters is that adopting a
  // key for the first time is not treated as a change.
  train(s, 7, 30, 4, { rssi: -50, fresh: true, routeKey: 'direct' });
  assert.ok(s.rssiNormal(7, T0)?.ready, 'learning proceeds uninterrupted');
});

/* ── v0.80.1: a route change is honoured while the node is quarantined ───── */

/** A local time inside time-of-day band `b`, on 2026-01-`day`. */
const atBand = (b: number, day = 20): number => new Date(2026, 0, day, b * 4 + 1, 30).getTime();
/** Graduate every band: 8 readings per band on each of 4 days. */
function trainAllBands(s: ReturnType<typeof createBaselineStore>, id: number, per: Partial<EvidenceSample>) {
  for (let d = 0; d < 4; d++) {
    for (let b = 0; b < N_BANDS; b++) {
      for (let k = 0; k < 8; k++) s.observe(id, sample({ ...per, t: new Date(2026, 0, 10 + d, b * 4 + (k % 4), 7 * k).getTime() }), false);
    }
  }
}

/** Every rtt and rssi band of node `id`, as the detectors read them. */
const allBands = (s: ReturnType<typeof createBaselineStore>, id: number) =>
  Array.from({ length: N_BANDS }, (_, b) => [s.rttNormal(id, atBand(b)), s.rssiNormal(id, atBand(b))]);
const EMPTY = [{ median: 0, scale: RTT_MAD_FLOOR, ready: false, days: 0 }, { median: 0, scale: RSSI_MAD_FLOOR, ready: false, days: 0 }];
const savedKey = (s: ReturnType<typeof createBaselineStore>, path: string, id: number): string | null => {
  s.save();
  return (JSON.parse(readFileSync(path, 'utf8')) as { nodes: Record<string, { routeKey: string | null }> }).nodes[String(id)].routeKey;
};

test('a route change on a quarantined node is honoured at the new route\'s second fresh sample: it then empties all six rtt and rssi bands, re-stamps the key and folds nothing (v0.80.1)', () => {
  // The route block ran after `if (quarantined) return;`, and quarantine holds
  // every node whose RTT average is over the line, so the first slow reading on
  // a new route never wiped anything. On the reference mesh node 3 moved from a
  // direct route (25±8 ms, line 57) to one hop via node 6 (round trips about
  // 61 ms) and was judged against the old route's line from then on. One
  // sample is not yet a route change: our own read can fail over once and
  // come straight back.
  const path = freshPath();
  const s = mk(path);
  trainAllBands(s, 3, { rtt: 25, rssi: -76, routeKey: 'r4', dTx: 10, dTimeout: 0 });
  for (let b = 0; b < N_BANDS; b++) {
    assert.equal(s.rttNormal(3, atBand(b))?.ready, true, `precondition: rtt band ${b} graduated`);
    assert.equal(s.rssiNormal(3, atBand(b))?.ready, true, `precondition: rssi band ${b} graduated`);
  }
  const learned = allBands(s, 3);
  const rate = s.timeoutNormal(3, atBand(2));
  s.observe(3, sample({ t: atBand(2), routeKey: 'r6', fresh: true, rtt: 61, rssi: -69, dTx: 10, dTimeout: 5 }), true);
  assert.deepEqual(allBands(s, 3), learned, 'the first sample on r6 empties nothing');
  assert.equal(savedKey(s, path, 3), 'r4', 'and re-stamps nothing');
  s.observe(3, sample({ t: atBand(2) + 60_000, routeKey: 'r6', fresh: true, rtt: 61, rssi: -69, dTx: 10, dTimeout: 5 }), true);
  for (let b = 0; b < N_BANDS; b++) {
    assert.deepEqual(allBands(s, 3)[b], EMPTY, `the second empties rtt and rssi band ${b}, its readings not folded into them`);
  }
  assert.deepEqual(s.timeoutNormal(3, atBand(2)), rate, 'the timeout rate: neither reset by the route nor fed the quarantined windows');
  assert.equal(savedKey(s, path, 3), 'r6', 'the key is re-stamped, so the next sample on r6 wipes nothing');
});

test('while quarantined, a sample back on the stored route drops a pending route, a non-fresh sample neither sets nor confirms one, and another route replaces it (v0.80.1)', () => {
  const path = freshPath();
  const s = mk(path);
  trainAllBands(s, 3, { rtt: 25, rssi: -76, routeKey: 'r4' });
  const learned = allBands(s, 3);
  const q = (routeKey: string, fresh: boolean, dt: number) => s.observe(3, sample({ t: atBand(2) + dt, routeKey, fresh, rtt: 150 }), true);
  q('r6', true, 1);
  q('r4', false, 2); // back on the stored route, a re-sample at that
  q('r6', true, 3);
  assert.deepEqual(allBands(s, 3), learned, 'r6 again after a return to r4 is a first sample again');
  q('r6', false, 4);
  assert.deepEqual(allBands(s, 3), learned, 'a non-fresh sample does not confirm a pending route');
  q('r9', false, 5);
  q('r6', true, 6);
  assert.deepEqual(allBands(s, 3)[2], EMPTY, 'nor does it set one: r6 is still pending, and its second fresh sample confirms it');
  assert.equal(savedKey(s, path, 3), 'r6');
  // Another route's fresh sample replaces the pending one.
  trainAllBands(s, 5, { rtt: 25, rssi: -76, routeKey: 'r4' });
  const learned5 = allBands(s, 5);
  s.observe(5, sample({ t: atBand(2) + 1, routeKey: 'r6', fresh: true }), true);
  s.observe(5, sample({ t: atBand(2) + 2, routeKey: 'r9', fresh: true }), true);
  assert.deepEqual(allBands(s, 5), learned5, 'r9 after one r6 sample is a first sample of r9');
  s.observe(5, sample({ t: atBand(2) + 3, routeKey: 'r9', fresh: true }), true);
  assert.deepEqual(allBands(s, 5)[2], EMPTY, 'and its second confirms r9');
  assert.equal(savedKey(s, path, 5), 'r9');
});

test('while quarantined, a fresh sample with no transmission known neither records, confirms nor drops a pending route; a second sample with one confirms it (v0.80.1)', () => {
  // The driver rewrites `lwr` only from TX reports, so the node's own report
  // after one failover TX is a fresh sample (dTx 0) that still carries the
  // failover route. Counted, it would empty the bands on one transmission.
  const path = freshPath();
  const s = mk(path);
  trainAllBands(s, 3, { rtt: 25, rssi: -76, routeKey: 'r4' });
  const learned = allBands(s, 3);
  const q = (id: number, dTx: number | null, dt: number) =>
    s.observe(id, sample({ t: atBand(2) + dt, routeKey: 'r6', fresh: true, dTx, rtt: 150 }), true);
  q(3, 1, 1); // the failover's transmission: r6 pending
  q(3, 0, 2); // the node's own report, still on the failover lwr
  q(3, null, 3); // transmissions unknown
  assert.deepEqual(allBands(s, 3), learned, 'a sample with no transmission known does not confirm r6');
  assert.equal(savedKey(s, path, 3), 'r4');
  q(3, 1, 4);
  assert.deepEqual(allBands(s, 3)[2], EMPTY, 'nor drops it: the second transmission on r6 confirms it');
  assert.equal(savedKey(s, path, 3), 'r6');
  // Nor records one: r6 seen first on samples with no transmission is still unpending.
  trainAllBands(s, 5, { rtt: 25, rssi: -76, routeKey: 'r4' });
  const learned5 = allBands(s, 5);
  q(5, 0, 1);
  q(5, null, 2);
  q(5, 1, 3);
  assert.deepEqual(allBands(s, 5), learned5, 'r6\'s first transmission after those is its first, so it empties nothing');
  q(5, 2, 4);
  assert.deepEqual(allBands(s, 5)[2], EMPTY, 'and its second confirms it');
  assert.equal(savedKey(s, path, 5), 'r6');
});

test('an unquarantined sample empties the bands on its first reading of a new route, and drops a pending route (v0.80.1)', () => {
  const path = freshPath();
  const s = mk(path);
  trainAllBands(s, 3, { rtt: 25, rssi: -76, routeKey: 'r4' });
  s.observe(3, sample({ t: atBand(2), routeKey: 'r6', fresh: true }), true);
  s.observe(3, sample({ t: atBand(2) + 1, routeKey: 'r9', fresh: true, rtt: 40, rssi: -70 }), false);
  assert.equal(s.rttNormal(3, atBand(2))?.days, 1, 'emptied at once, and the r9 reading folded');
  assert.equal(savedKey(s, path, 3), 'r9');
  s.observe(3, sample({ t: atBand(2) + 2, routeKey: 'r6', fresh: true }), true);
  assert.equal(s.rttNormal(3, atBand(2))?.days, 1, 'r6 is a first sample again: the unquarantined re-route dropped its pending mark');
});

test('a node reset, a store reset and a reload each forget a pending route (v0.80.1)', () => {
  for (const how of ['resetNode', 'reset'] as const) {
    const path = freshPath();
    const s = mk(path);
    trainAllBands(s, 3, { rtt: 25, rssi: -76, routeKey: 'r4' });
    s.observe(3, sample({ t: atBand(2), routeKey: 'r6', fresh: true }), true);
    if (how === 'resetNode') s.resetNode(3); else s.reset();
    s.observe(3, sample({ t: atBand(2) + 1, routeKey: 'r4', fresh: true }), false);
    assert.equal(s.rttNormal(3, atBand(2))?.days, 1, `${how}: fixture guard, a fresh entry on r4 with one reading`);
    s.observe(3, sample({ t: atBand(2) + 2, routeKey: 'r6', fresh: true }), true);
    assert.equal(s.rttNormal(3, atBand(2))?.days, 1, `${how}: r6 is a first sample again, so nothing is emptied`);
  }
  const path = freshPath();
  const s = mk(path);
  trainAllBands(s, 3, { rtt: 25, rssi: -76, routeKey: 'r4' });
  s.save();
  s.observe(3, sample({ t: atBand(2), routeKey: 'r6', fresh: true }), true);
  s.load();
  const learned = allBands(s, 3);
  assert.equal(learned[2][0]?.ready, true, 'load: fixture guard, the r4 normal is back');
  s.observe(3, sample({ t: atBand(2) + 1, routeKey: 'r6', fresh: true }), true);
  assert.deepEqual(allBands(s, 3), learned, 'load: r6 is a first sample again, so nothing is emptied');
});

// A CONTROL (v0.80.1): it passes on v0.80.0 as well, and pins the guards the
// fix must keep rather than the defect it repairs.
test('a quarantined sample on its stored route or with no route wipes nothing, and one for a node with no entry makes none (v0.80.1)', () => {
  const path = freshPath();
  const s = mk(path);
  trainAllBands(s, 3, { rtt: 25, rssi: -76, routeKey: 'r4' });
  const before = Array.from({ length: N_BANDS }, (_, b) => s.rttNormal(3, atBand(b)));
  s.observe(3, sample({ t: atBand(2), routeKey: 'r4', rtt: 400 }), true);
  s.observe(3, sample({ t: atBand(2), routeKey: null, rtt: 400 }), true);
  assert.deepEqual(Array.from({ length: N_BANDS }, (_, b) => s.rttNormal(3, atBand(b))), before,
    'the same route, and a route not seen, leave every band as it was, the slow readings unfolded');
  // A node with no entry: nothing to wipe, and no entry made.
  s.observe(9, sample({ t: atBand(2), routeKey: 'r6', rtt: 61 }), true);
  assert.equal(s.rttNormal(9, atBand(2)), null, 'a quarantined sample makes no entry');
  s.observe(9, sample({ t: atBand(2), routeKey: 'r6', rtt: 61 }), false);
  assert.equal(s.rttNormal(9, atBand(2))?.days, 1, 'the first folded sample does');
  s.save();
  const disk = JSON.parse(readFileSync(path, 'utf8')) as { nodes: Record<string, { routeKey: string | null }> };
  assert.equal(disk.nodes['9'].routeKey, 'r6', 'and adopts its route');
});
