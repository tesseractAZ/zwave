import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEvidenceStore, foldRateRun, COARSE_BUCKET_MS, RATE_RETURN_MS, RATE_STEADY_MS, routeKeyOfLwr, routeKeyVia, isRouteChange, type EvidenceSample, type EvidenceStoreOptions, type RateRun } from '../src/zwave/evidenceStore';
import { NodeStatus, type NodeStats, type RouteStat } from '../src/types';

function freshPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zwave-ev-'));
  return join(dir, 'evidence.json');
}

const FIXED = 1_000_000_000_000; // deterministic wall clock
const UP = 3_600_000; // host up 1h — past the boot-grace
const TICK = 10_000; // the sampling cadence the store is configured for

function mkStore(path: string, extra: Partial<EvidenceStoreOptions> = {}) {
  return createEvidenceStore({ path, cadenceMs: TICK, now: () => FIXED, uptimeMs: () => UP, ...extra });
}

/** A NodeStats with sensible defaults; override the counters/route per test. */
function stats(over: Partial<NodeStats> = {}): NodeStats {
  return {
    rtt: 30, rssi: -60,
    lwr: { repeaters: [], protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null },
    nlwr: null, commandsTX: 0, commandsRX: 0, commandsDroppedTX: 0, commandsDroppedRX: 0,
    timeoutResponse: 0, lastSeen: null, ...over,
  };
}

const FRESH = { fresh: true };

/* ── Delta guards — the reason M2 exists ─────────────────────────────────── */

test('first sample for a node has NULL deltas (no baseline yet)', () => {
  const s = mkStore(freshPath());
  const sample = s.record(6, stats({ commandsTX: 100, timeoutResponse: 5 }), NodeStatus.Alive, FRESH, FIXED);
  assert.equal(sample.dTx, null);
  assert.equal(sample.dTimeout, null);
  assert.equal(sample.dDropTx, null);
  assert.equal(sample.dRx, null);
});

test('a second sample yields the correct forward deltas', () => {
  const s = mkStore(freshPath());
  s.record(6, stats({ commandsTX: 100, timeoutResponse: 5, commandsDroppedTX: 1, commandsRX: 90 }), NodeStatus.Alive, FRESH, FIXED);
  const b = s.record(6, stats({ commandsTX: 130, timeoutResponse: 12, commandsDroppedTX: 3, commandsRX: 120 }), NodeStatus.Alive, FRESH, FIXED + TICK);
  assert.equal(b.dTx, 30);
  assert.equal(b.dTimeout, 7);
  assert.equal(b.dDropTx, 2);
  assert.equal(b.dRx, 30);
});

test('RESET GUARD: a backwards counter (driver restart) yields NULL deltas, then re-baselines', () => {
  const s = mkStore(freshPath());
  s.record(6, stats({ commandsTX: 500, timeoutResponse: 40 }), NodeStatus.Alive, FRESH, FIXED);
  const after = s.record(6, stats({ commandsTX: 12, timeoutResponse: 1 }), NodeStatus.Alive, FRESH, FIXED + TICK);
  assert.equal(after.dTx, null, 'no fake negative/huge delta across a reset');
  assert.equal(after.dTimeout, null);
  const next = s.record(6, stats({ commandsTX: 20, timeoutResponse: 3 }), NodeStatus.Alive, FRESH, FIXED + 2 * TICK);
  assert.equal(next.dTx, 8);
  assert.equal(next.dTimeout, 2);
});

test('rttSeed keeps the first fresh RTT reading of each driver lifetime (v0.77.1)', () => {
  const s = mkStore(freshPath());
  let t = FIXED;
  const rec = (over: Partial<NodeStats>, extras = FRESH) => s.record(6, stats(over), NodeStatus.Alive, extras, (t += TICK));
  rec({ commandsTX: 0, rtt: null });
  assert.equal(s.rttSeed(6), null, 'no transmission yet: the driver has no average');
  rec({ commandsTX: 1, rtt: 1390 }, { fresh: false });
  assert.equal(s.rttSeed(6), null, 'a copied, non-fresh value is not a reading');
  rec({ commandsTX: 1, rtt: 1390 });
  assert.deepEqual(s.rttSeed(6), { k0: 1, a0: 1390 });
  rec({ commandsTX: 2, rtt: 1046 });
  assert.deepEqual(s.rttSeed(6), { k0: 1, a0: 1390 }, 'later readings do not replace it');
  rec({ commandsTX: 0, rtt: null });
  assert.equal(s.rttSeed(6), null, 'a counter going backwards is a new driver, and a new average');
  rec({ commandsTX: 0, rtt: 55 });
  assert.equal(s.rttSeed(6), null, 'an RTT with no transmission behind it is the old driver\'s, not a reading');
  rec({ commandsTX: 3, rtt: 27 });
  assert.deepEqual(s.rttSeed(6), { k0: 3, a0: 27 }, 'whose first fresh reading is kept in turn');
  rec({ commandsTX: 4, rtt: 26, timeoutResponse: 0, commandsRX: 0 });
  s.record(6, stats({ commandsTX: 5, rtt: 25, commandsRX: 3 }), NodeStatus.Alive, FRESH, (t += TICK));
  s.record(6, stats({ commandsTX: 6, rtt: 24, commandsRX: 1 }), NodeStatus.Alive, FRESH, (t += TICK));
  assert.deepEqual(s.rttSeed(6), { k0: 6, a0: 24 }, 'any counter backwards, not only commandsTX');
  s.evictNode(6);
  assert.equal(s.rttSeed(6), null, 'and an evicted node keeps none');
});

test('a reset discards the seeds, and a load keeps only what the file carries (v0.77.1)', () => {
  for (const op of ['reset', 'load'] as const) {
    const s = mkStore(freshPath());
    s.record(6, stats({ commandsTX: 1, rtt: 1390 }), NodeStatus.Alive, FRESH, FIXED);
    assert.ok(s.rttSeed(6), `${op}: precondition`);
    s[op]();
    assert.equal(s.rttSeed(6), null, `${op}: nothing saved, so the next fresh reading starts over`);
  }
});

/** A store saved at FIXED, `up` into the host's boot, with node 6 seeded at
 *  (1, 1390) and counters tx 9 / timeout 2 / dropped 1 / rx 40, plus `more`
 *  nodes the same way. */
function savedLifetime(more: number[] = [], up = UP): string {
  const path = freshPath();
  const a = mkStore(path, { uptimeMs: () => up });
  for (const id of [6, ...more]) {
    a.record(id, stats({ commandsTX: 1, rtt: 1390, timeoutResponse: 2, commandsDroppedTX: 1, commandsRX: 30 }), NodeStatus.Alive, FRESH, FIXED - 2 * TICK);
    a.record(id, stats({ commandsTX: 9, rtt: 640, timeoutResponse: 2, commandsDroppedTX: 1, commandsRX: 40 }), NodeStatus.Alive, FRESH, FIXED - TICK);
  }
  a.save();
  return path;
}
const SAME_DRIVER = { commandsTX: 12, rtt: 520, timeoutResponse: 2, commandsDroppedTX: 1, commandsRX: 44 };
/** The same host boot, `ms` after the save: clock and uptime move together. */
const later = (ms: number): Partial<EvidenceStoreOptions> => ({ now: () => FIXED + ms, uptimeMs: () => UP + ms });

test('the RTT seed carries over an add-on restart while the driver keeps running (v0.77.3)', () => {
  // v0.77.1 kept seeds in memory, so the first reading after a deploy became
  // its own seed and its whole excess over the median counted as restart.
  const b = mkStore(savedLifetime(), later(90_000));
  b.load();
  assert.equal(b.rttSeed(6), null, 'not before the node\'s counters have been checked');
  // The first sample after a restart is a replay, never fresh.
  b.record(6, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, FIXED + 90_000);
  assert.deepEqual(b.rttSeed(6), { k0: 1, a0: 1390 }, 'the driver\'s own seed, not the first reading this run saw');
  b.record(6, stats({ ...SAME_DRIVER, commandsTX: 13, rtt: 400 }), NodeStatus.Alive, FRESH, FIXED + 90_000 + TICK);
  assert.deepEqual(b.rttSeed(6), { k0: 1, a0: 1390 }, 'and a fresh reading does not replace it');
});

test('one node\'s counters below their saved ones mean a new driver: no saved seed is kept (v0.77.3)', () => {
  // One driver keeps every node's counters. A node whose new lifetime has
  // already outrun its saved counters cannot show the restart; another can.
  const b = mkStore(savedLifetime([7, 8, 9]), later(90_000));
  b.load();
  let t = FIXED + 90_000;
  b.record(6, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, t);
  assert.ok(b.rttSeed(6), 'precondition: node 6 took up its seed');
  b.record(7, stats({ ...SAME_DRIVER, commandsRX: 39 }), NodeStatus.Alive, { fresh: false }, t);
  assert.equal(b.rttSeed(7), null, 'any counter below the saved one, not only commandsTX');
  assert.equal(b.rttSeed(6), null, 'and a seed already taken up is dropped with the rest');
  b.record(8, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, t);
  assert.equal(b.rttSeed(8), null, 'and one not yet taken up is never taken up');
  b.record(8, stats({ ...SAME_DRIVER, commandsTX: 13, rtt: 31 }), NodeStatus.Alive, FRESH, (t += TICK));
  assert.deepEqual(b.rttSeed(8), { k0: 13, a0: 31 }, 'the next fresh reading is this driver\'s seed');

  // A restart seen live ends the carry too.
  const c = mkStore(savedLifetime([7]), later(90_000));
  c.load();
  t = FIXED + 90_000;
  c.record(6, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, t);
  c.record(6, stats({ ...SAME_DRIVER, commandsTX: 2 }), NodeStatus.Alive, { fresh: false }, (t += TICK));
  c.record(7, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, t);
  assert.equal(c.rttSeed(7), null, 'a node first sampled after a live restart takes up nothing');
});

test('no RTT seed is carried over a host restart, an hour-old save or a boot (v0.77.3)', () => {
  const cases: [string, Partial<EvidenceStoreOptions>, number][] = [
    // The host restarted since the save (up 5 min, save 10 min old), and a
    // driver on it with it — whatever its counters read.
    ['host restarted', { now: () => FIXED + 600_000, uptimeMs: () => 300_000 }, UP],
    // The same, on a host whose clock came back behind the save: the file
    // reads 100 s old against 200 s of uptime, but the boot began 200 s ago.
    ['clock restored behind the save', { now: () => FIXED + 100_000, uptimeMs: () => 200_000 }, UP],
    // Too long down for the counters alone to vouch for the driver.
    ['save over an hour old', later(2 * 3_600_000), UP],
    // Inside the boot grace the clock is not trusted, even on the same boot.
    ['boot grace', { now: () => FIXED + 60_000, uptimeMs: () => 120_000, bootGraceMs: 180_000 }, 60_000],
  ];
  for (const [what, opts, savedUp] of cases) {
    const b = mkStore(savedLifetime([], savedUp), opts);
    b.load();
    b.record(6, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, FIXED + 600_000);
    assert.equal(b.rttSeed(6), null, what);
  }
});

test('a node that has not sampled since the load keeps its carried seed through the next save (v0.77.3)', () => {
  const b = mkStore(savedLifetime([7]), later(90_000));
  b.load();
  b.record(7, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, FIXED + 90_000);
  b.save(); // node 6 has not sampled yet
  const c = mkStore(b.path, later(180_000));
  c.load();
  c.record(6, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, FIXED + 180_000);
  assert.deepEqual(c.rttSeed(6), { k0: 1, a0: 1390 });
  c.record(7, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, FIXED + 180_000);
  assert.deepEqual(c.rttSeed(7), { k0: 1, a0: 1390 }, 'and one that has, its own');
});

test('a carried lifetime with no transmission behind its seed carries the counters only (v0.77.3)', () => {
  const path = freshPath();
  writeFileSync(path, JSON.stringify({
    v: 2, savedAt: FIXED, bootAt: FIXED - UP, homeId: null, recordingSince: FIXED, nodes: {}, coarse: {}, controller: null, routeFails: {}, meta: {},
    lives: { 6: { tx: 9, to: 2, dr: 1, rx: 40, k0: 0, a0: 1390 }, 7: { tx: 9, to: 2, dr: 1, rx: 40 }, 8: { tx: 9, to: 2, dr: 1, rx: 40, k0: 1, a0: 1390 } },
  }));
  const b = mkStore(path, later(90_000));
  b.load();
  for (const id of [6, 7]) b.record(id, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, FIXED + 90_000);
  assert.equal(b.rttSeed(6), null, 'a seed at k0 0 is not a reading');
  assert.equal(b.rttSeed(7), null, 'no seed saved, none carried');
  b.record(8, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, FIXED + 90_000);
  assert.deepEqual(b.rttSeed(8), { k0: 1, a0: 1390 }, 'while a whole entry in the same file is carried');
});

test('a reset or a second load forgets what the first load carried (v0.77.3)', () => {
  // A reset is a different network (home id change): its node ids are not
  // these nodes, whatever their counters read.
  const b = mkStore(savedLifetime(), later(90_000));
  b.load();
  b.reset();
  b.record(6, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, FIXED + 90_000);
  assert.equal(b.rttSeed(6), null, 'reset');

  const path = savedLifetime();
  const c = mkStore(path, later(90_000));
  c.load();
  const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  delete file.lives;
  writeFileSync(path, JSON.stringify(file));
  c.load();
  c.record(6, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, FIXED + 90_000);
  assert.equal(c.rttSeed(6), null, 'second load');
});

test('an evicted node\'s carried lifetime goes with it, and its successor proves nothing (v0.77.3)', () => {
  // A device re-included on the same id starts its counters at zero; against
  // the departed node's saved counters that would read as a new driver.
  const b = mkStore(savedLifetime([7]), later(90_000));
  b.load();
  b.evictNode(6);
  b.record(6, stats({ commandsTX: 1, rtt: 30 }), NodeStatus.Alive, { fresh: false }, FIXED + 90_000);
  b.record(7, stats(SAME_DRIVER), NodeStatus.Alive, { fresh: false }, FIXED + 90_000);
  assert.deepEqual(b.rttSeed(7), { k0: 1, a0: 1390 });
});

test('lastTx is the commandsTX recorded with the node\'s newest sample (v0.77.3)', () => {
  const s = mkStore(freshPath());
  assert.equal(s.lastTx(6), null);
  s.record(6, stats({ commandsTX: 5 }), NodeStatus.Alive, FRESH, FIXED);
  s.record(6, stats({ commandsTX: 7 }), NodeStatus.Alive, FRESH, FIXED + TICK);
  assert.equal(s.lastTx(6), 7);
  s.evictNode(6);
  assert.equal(s.lastTx(6), null);
});

test('WHOLE-WINDOW invalidation: ONE backwards counter nulls ALL deltas (one driver, one restart)', () => {
  // Design review: per-field nulling let cross-lifetime deltas through — a
  // window that spans a restart is invalid for EVERY counter, including the
  // ones that happen to still read higher than before.
  const s = mkStore(freshPath());
  s.record(6, stats({ commandsTX: 100, timeoutResponse: 40, commandsRX: 500 }), NodeStatus.Alive, FRESH, FIXED);
  const b = s.record(6, stats({ commandsTX: 150, timeoutResponse: 5, commandsRX: 600 }), NodeStatus.Alive, FRESH, FIXED + TICK);
  assert.equal(b.dTimeout, null, 'the backwards counter is null');
  assert.equal(b.dTx, null, 'the still-climbing counter is ALSO null — same invalid window');
  assert.equal(b.dRx, null);
});

test('MAX-WINDOW bound: a gap over ~3 cadences nulls all deltas (not time-attributable)', () => {
  const s = mkStore(freshPath());
  s.record(6, stats({ commandsTX: 100 }), NodeStatus.Alive, FRESH, FIXED);
  const late = s.record(6, stats({ commandsTX: 130 }), NodeStatus.Alive, FRESH, FIXED + 10 * TICK);
  assert.equal(late.dTx, null, 'a 100s gap at 10s cadence is not a valid window');
  // and the next regular-cadence sample is valid again.
  const next = s.record(6, stats({ commandsTX: 140 }), NodeStatus.Alive, FRESH, FIXED + 11 * TICK);
  assert.equal(next.dTx, 10);
});

test('PLAUSIBILITY bound: a delta the RF could not physically carry is nulled', () => {
  // The fabrication path: a malformed event coerced to 0 re-baselines, then the
  // next real cumulative value (e.g. 84 000 lifetime commands) lands as one
  // "valid" 10s delta. 84 000 msgs / 10 s >> Z-Wave's ~10-20 msg/s — reject.
  const s = mkStore(freshPath());
  s.record(6, stats({ commandsTX: 0 }), NodeStatus.Alive, FRESH, FIXED);
  const fab = s.record(6, stats({ commandsTX: 84_000 }), NodeStatus.Alive, FRESH, FIXED + TICK);
  assert.equal(fab.dTx, null, 'implausible lifetime-sized delta rejected');
});

/* ── Event-derived + instantaneous fields ────────────────────────────────── */

test('flap/route-change accumulators land as concrete per-sample counts', () => {
  const s = mkStore(freshPath());
  const a = s.record(6, stats(), NodeStatus.Alive, { flaps: 3, routeChanges: 2, fresh: true }, FIXED);
  assert.equal(a.dFlaps, 3);
  assert.equal(a.dRouteChanges, 2);
  const b = s.record(6, stats(), NodeStatus.Alive, FRESH, FIXED + TICK);
  assert.equal(b.dFlaps, 0, 'defaults to 0 when nothing accumulated');
});

test('fresh flag is recorded; stale samples carry it false', () => {
  const s = mkStore(freshPath());
  assert.equal(s.record(6, stats(), NodeStatus.Alive, { fresh: true }, FIXED).fresh, true);
  assert.equal(s.record(6, stats(), NodeStatus.Alive, { fresh: false }, FIXED + TICK).fresh, false);
  assert.equal(s.record(6, stats(), NodeStatus.Alive, undefined, FIXED + 2 * TICK).fresh, false);
});

test('RSSI error sentinels (≥125) are stored as null, not a fake dBm', () => {
  const s = mkStore(freshPath());
  assert.equal(s.record(6, stats({ rssi: 127 }), NodeStatus.Alive, FRESH, FIXED).rssi, null);
  assert.equal(s.record(6, stats({ rssi: 125 }), NodeStatus.Alive, FRESH, FIXED + TICK).rssi, null);
  assert.equal(s.record(6, stats({ rssi: -70 }), NodeStatus.Alive, FRESH, FIXED + 2 * TICK).rssi, -70);
});

test('route key: direct / repeater chain / null; rate maps to kbps', () => {
  const s = mkStore(freshPath());
  const direct = s.record(6, stats(), NodeStatus.Alive, FRESH, FIXED);
  assert.equal(direct.routeKey, 'direct');
  assert.equal(direct.rateKbps, 100);
  const hopped = s.record(6, stats({ lwr: { repeaters: [7, 9], protocolDataRate: 1, rssi: -70, repeaterRSSI: [], routeFailedBetween: null } }), NodeStatus.Alive, FRESH, FIXED + TICK);
  assert.equal(hopped.routeKey, 'r7-9');
  assert.equal(hopped.rateKbps, 9.6);
  const noRoute = s.record(6, stats({ lwr: null }), NodeStatus.Alive, FRESH, FIXED + 2 * TICK);
  assert.equal(noRoute.routeKey, null);
  assert.equal(noRoute.rateKbps, null);
});

test('the per-node fine ring is bounded to maxSamples (oldest dropped)', () => {
  const s = mkStore(freshPath(), { maxSamples: 3 });
  for (let i = 0; i < 10; i++) s.record(6, stats({ commandsTX: i * 10 }), NodeStatus.Alive, FRESH, FIXED + i * TICK);
  const ring = s.forNode(6);
  assert.equal(ring.length, 3);
  assert.deepEqual(ring.map((x) => x.t), [FIXED + 7 * TICK, FIXED + 8 * TICK, FIXED + 9 * TICK]);
});

/* ── Coarse tier (multi-day history for the screens) ─────────────────────── */

test('samples fold into 30-min coarse buckets: sums of valid deltas + fresh-only rssi aggregates', () => {
  const s = mkStore(freshPath());
  const t0 = Math.floor(FIXED / COARSE_BUCKET_MS) * COARSE_BUCKET_MS;
  s.record(6, stats({ commandsTX: 100, timeoutResponse: 2, rssi: -60 }), NodeStatus.Alive, FRESH, FIXED);
  s.record(6, stats({ commandsTX: 120, timeoutResponse: 5, rssi: -64 }), NodeStatus.Alive, FRESH, FIXED + TICK);
  // A STALE sample: identical EMA re-recorded — must not pollute rssi aggregates.
  s.record(6, stats({ commandsTX: 120, timeoutResponse: 5, rssi: -64 }), NodeStatus.Alive, { fresh: false }, FIXED + 2 * TICK);
  const buckets = s.coarseForNode(6);
  assert.equal(buckets.length, 1);
  const b = buckets[0];
  assert.equal(b.t0, t0);
  assert.equal(b.n, 3);
  assert.equal(b.freshN, 2);
  assert.equal(b.invalidW, 1, 'the first (baseline-less) sample is an invalid window');
  assert.equal(b.dTx, 20, 'valid deltas summed (20 + 0)');
  assert.equal(b.dTimeout, 3);
  assert.equal(b.rssiN, 2, 'only FRESH rssi observations aggregate');
  assert.equal(b.rssiMin, -64);
  assert.equal(b.rssiMax, -60);
});

test('coarse buckets roll over at the bucket boundary and prune past the horizon', () => {
  const s = mkStore(freshPath(), { coarseHorizonMs: 2 * COARSE_BUCKET_MS });
  s.record(6, stats({ commandsTX: 10 }), NodeStatus.Alive, FRESH, FIXED);
  s.record(6, stats({ commandsTX: 20 }), NodeStatus.Alive, FRESH, FIXED + COARSE_BUCKET_MS);
  s.record(6, stats({ commandsTX: 30 }), NodeStatus.Alive, FRESH, FIXED + 3 * COARSE_BUCKET_MS);
  const buckets = s.coarseForNode(6);
  assert.ok(buckets.length >= 1 && buckets.length <= 2, `pruned to horizon (got ${buckets.length})`);
  assert.equal(buckets[buckets.length - 1].t0, Math.floor((FIXED + 3 * COARSE_BUCKET_MS) / COARSE_BUCKET_MS) * COARSE_BUCKET_MS);
});

/* ── Controller ring ─────────────────────────────────────────────────────── */

test('controller samples run through the same delta + reset guards', () => {
  const s = mkStore(freshPath());
  const ctrl = (over = {}) => ({ messagesTX: 1000, messagesRX: 900, messagesDroppedTX: 1, messagesDroppedRX: 0, NAK: 5, CAN: 2, timeoutACK: 1, timeoutCallback: 0, timeoutResponse: 3, ...over });
  const a = s.recordController(ctrl(), true, FIXED);
  assert.equal(a.dNak, null, 'first sample: no baseline');
  const b = s.recordController(ctrl({ messagesTX: 1100, NAK: 9 }), true, FIXED + TICK);
  assert.equal(b.dMsgTx, 100);
  assert.equal(b.dNak, 4);
  const reset = s.recordController(ctrl({ messagesTX: 50, NAK: 0 }), true, FIXED + 2 * TICK);
  assert.equal(reset.dMsgTx, null, 'backwards ⇒ whole window null');
  assert.equal(reset.dNak, null);
  assert.equal(b.bg0, null, 'bgRssi reserved (null) until the driver-WS client (v0.13)');
});

/* ── Route failures + coverage ───────────────────────────────────────────── */

test('route failures latch event-driven with a bounded ring', () => {
  const s = mkStore(freshPath());
  for (let i = 0; i < 25; i++) s.recordRouteFailure(6, [7, 9], FIXED + i);
  const ring = s.routeFailures(6);
  assert.equal(ring.length, 20, 'ring bounded');
  assert.deepEqual(ring[ring.length - 1].between, [7, 9]);
});

test('coverage metadata: registerNode + cumulative counts survive ring eviction', () => {
  const s = mkStore(freshPath(), { maxSamples: 2 });
  s.registerNode(6, FIXED);
  for (let i = 0; i < 5; i++) s.record(6, stats({ commandsTX: i }), NodeStatus.Alive, FRESH, FIXED + i * TICK);
  const cov = s.coverage(6)!;
  assert.equal(cov.firstSeenAt, FIXED);
  assert.equal(cov.samples, 5, 'cumulative count, not ring-bounded');
  assert.equal(s.forNode(6).length, 2, 'ring itself is bounded');
  assert.equal(s.recordingSince(), FIXED);
});

test('a coarse bucket counts its KNOWN S2 samples, so 0 resyncs over 0 known reads blind — and an older file revives the count as unknown (v0.76.1)', () => {
  const path = freshPath();
  const s = mkStore(path);
  s.registerNode(6, FIXED);
  s.record(6, stats({ commandsTX: 100 }), NodeStatus.Alive, FRESH, FIXED); // no s2Resyncs: the lane was dark
  s.record(6, stats({ commandsTX: 110 }), NodeStatus.Alive, { ...FRESH, s2Resyncs: 0 }, FIXED + TICK);
  s.record(6, stats({ commandsTX: 120 }), NodeStatus.Alive, { ...FRESH, s2Resyncs: 2 }, FIXED + 2 * TICK);
  assert.deepEqual([s.coarseForNode(6)[0].s2, s.coarseForNode(6)[0].s2N], [2, 2], 'the dark sample is not counted');
  s.save();
  const back = mkStore(path);
  back.load();
  assert.equal(back.coarseForNode(6)[0].s2N, 2, 'round-trips');
  // A file written before v0.76.1 has no s2N column: unknown, not 0 — and it
  // stays unknown when the restored bucket goes on filling.
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const strip = (o: unknown): void => { if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { if (k === 's2N') delete (o as Record<string, unknown>)[k]; else strip(v); } };
  strip(raw);
  writeFileSync(path, JSON.stringify(raw));
  const old = mkStore(path);
  old.load();
  assert.equal(old.coarseForNode(6)[0].s2N, null);
  old.record(6, stats({ commandsTX: 130 }), NodeStatus.Alive, { ...FRESH, s2Resyncs: 1 }, FIXED + 3 * TICK);
  assert.deepEqual([old.coarseForNode(6)[0].s2, old.coarseForNode(6)[0].s2N], [3, null]);
  // Duplicate-t0 buckets (a backward clock step) merge on load: known counts
  // add, and one unknown makes the sum unknown.
  for (const [second, want] of [[3, 5], [null, null]] as const) {
    const dup = JSON.parse(readFileSync(path, 'utf8'));
    const find = (o: Record<string, unknown>): Record<string, unknown[]> | null => {
      if (Array.isArray(o.t0) && Array.isArray(o.s2)) return o as Record<string, unknown[]>;
      for (const v of Object.values(o)) if (v && typeof v === 'object') { const f = find(v as Record<string, unknown>); if (f) return f; }
      return null;
    };
    const c = find(dup)!;
    for (const k of Object.keys(c)) if (Array.isArray(c[k])) c[k] = [...c[k], c[k][0]];
    c.s2N = [2, second];
    writeFileSync(path, JSON.stringify(dup));
    const m = mkStore(path);
    m.load();
    assert.equal(m.coarseForNode(6).length, 1);
    assert.equal(m.coarseForNode(6)[0].s2N, want, `merge of 2 and ${second}`);
  }
});

/* ── Persistence ─────────────────────────────────────────────────────────── */

test('save → load round-trips EVERY column with null fidelity (fine, coarse, controller, route-fails, coverage)', () => {
  const path = freshPath();
  const s = mkStore(path);
  s.registerNode(6, FIXED);
  // Sample 1: first sample → ALL deltas null; sentinel rssi → null; no route.
  s.record(6, stats({ commandsTX: 100, timeoutResponse: 5, rssi: 127, rtt: null, lwr: null }), NodeStatus.Asleep, { fresh: false }, FIXED);
  // Sample 2: valid deltas, real values, hopped route, events.
  s.record(6, stats({ commandsTX: 140, timeoutResponse: 9, commandsDroppedTX: 2, commandsRX: 130, rssi: -64, rtt: 45.67, lwr: { repeaters: [7, 9], protocolDataRate: 1, rssi: -70, repeaterRSSI: [], routeFailedBetween: null } }), NodeStatus.Alive, { flaps: 1, routeChanges: 2, s2Resyncs: 5, fresh: true }, FIXED + TICK);
  s.recordController({ messagesTX: 10, messagesRX: 9, messagesDroppedTX: 0, messagesDroppedRX: 0, NAK: 0, CAN: 0, timeoutACK: 0, timeoutCallback: 0, timeoutResponse: 0 }, true, FIXED);
  s.recordController({ messagesTX: 25, messagesRX: 20, messagesDroppedTX: 1, messagesDroppedRX: 0, NAK: 2, CAN: 1, timeoutACK: 0, timeoutCallback: 0, timeoutResponse: 3 }, true, FIXED + TICK);
  s.recordRouteFailure(6, [7, 9], FIXED);
  s.save();
  const s2 = mkStore(path);
  s2.load();
  const ring = s2.forNode(6);
  assert.equal(ring.length, 2);
  // Full null-fidelity on the first sample. dS2Resync is null (not 0): the
  // sample carried no s2Resyncs extra, meaning the S2 log lane was not
  // listening — an honest unknown, never "no resyncs happened".
  assert.deepEqual(
    ring[0],
    { t: FIXED, dTx: null, dTimeout: null, dDropTx: null, dRx: null, dFlaps: 0, dRouteChanges: 0, dS2Resync: null, fresh: false, rtt: null, rssi: null, rateKbps: null, routeKey: null, status: NodeStatus.Asleep, lastSeen: null, isListening: null, isFrequentListening: null },
  );
  // Full value-fidelity on the second (rtt rounded to 0.1 at record time).
  assert.deepEqual(
    ring[1],
    { t: FIXED + TICK, dTx: 40, dTimeout: 4, dDropTx: 2, dRx: 130, dFlaps: 1, dRouteChanges: 2, dS2Resync: 5, fresh: true, rtt: 45.7, rssi: -64, rateKbps: 9.6, routeKey: 'r7-9', status: NodeStatus.Alive, lastSeen: null, isListening: null, isFrequentListening: null },
  );
  // Coarse bucket: every aggregate field round-trips.
  const b = s2.coarseForNode(6)[0];
  assert.equal(b.n, 2);
  assert.equal(b.freshN, 1);
  assert.equal(b.invalidW, 1);
  assert.equal(b.dTx, 40);
  assert.equal(b.dTimeout, 4);
  assert.equal(b.flaps, 1);
  assert.equal(b.routeChanges, 2);
  assert.equal(b.rssiN, 1);
  assert.equal(b.rssiMin, -64);
  assert.equal(b.rateMin, 9.6);
  // Controller ring is RESTORED (review: it was write-only before).
  const ctrl = s2.controllerSamples();
  assert.equal(ctrl.length, 2);
  assert.equal(ctrl[1].dMsgTx, 15);
  assert.equal(ctrl[1].dNak, 2);
  assert.equal(ctrl[0].dMsgTx, null, 'controller null-delta fidelity');
  assert.equal(s2.routeFailures(6).length, 1);
  assert.equal(s2.coverage(6)?.samples, 2);
  assert.equal(s2.recordingSince(), FIXED);
});

test('load rejects a wrong-schema file', () => {
  const path = freshPath();
  writeFileSync(path, JSON.stringify({ v: 1, savedAt: FIXED, nodes: { 6: [] } }));
  const s = mkStore(path);
  s.load();
  assert.equal(s.all().size, 0);
});

test('controller noise-floor coarse tier round-trips (mean/min/max), fresh-only leading-run floor, no-bg samples skipped', () => {
  const path = freshPath();
  const s = mkStore(path);
  const cstat = (over = {}) => ({ messagesTX: 1000, messagesRX: 900, messagesDroppedTX: 0, messagesDroppedRX: 0, NAK: 0, CAN: 0, timeoutACK: 0, timeoutCallback: 0, timeoutResponse: 0, ...over });
  // Two bg readings in the same 30-min bucket. A trailing null ends the driver's
  // leading channel run → each per-sample floor = median of the run.
  s.recordController(cstat(), true, FIXED, [-100, -102, null, null]); // floor = median(-100,-102) = -101
  s.recordController(cstat({ messagesTX: 1010 }), true, FIXED + TICK, [-98, -104, null, null]); // floor = -101
  s.recordController(cstat({ messagesTX: 1020 }), true, FIXED + 2 * TICK, null); // no bg → no floor folded
  s.save();
  const s2 = mkStore(path);
  s2.load();
  const cc = s2.controllerCoarse();
  assert.equal(cc.length, 1, 'all samples share one 30-min bucket');
  assert.equal(cc[0].floorN, 2, 'only the two bg-bearing samples are counted');
  assert.equal(cc[0].floorSum, -202, 'Σ per-sample median floor');
  assert.equal(cc[0].floorMin, -101);
  assert.equal(cc[0].floorMax, -101);
});

test('the persisted noise trend folds the same floor the screens show: driver stand-ins are not readings (v0.75.2)', () => {
  const s = mkStore(freshPath());
  const cstat = (tx: number) => ({ messagesTX: tx, messagesRX: 900, messagesDroppedTX: 0, messagesDroppedRX: 0, NAK: 0, CAN: 0, timeoutACK: 0, timeoutCallback: 0, timeoutResponse: 0 });
  s.recordController(cstat(1000), true, FIXED, [-125, -104, -101, -93]);             // floor -101, not -102.5
  s.recordController(cstat(1010), true, FIXED + TICK, [-128, -128, -128, -128]);     // "no signal detected": no floor
  s.recordController(cstat(1020), true, FIXED + 2 * TICK, [0, 0, null, null]);       // "no value yet": no floor
  const cc = s.controllerCoarse();
  assert.equal(cc[0].floorN, 1, 'only the sample that carried a reading is folded');
  assert.equal(cc[0].floorSum, -101);
});

test('a coarse bucket folded under the old rule with a driver stand-in in it is dropped on load; clean ones load (v0.75.2 review)', () => {
  const path = freshPath();
  writeFileSync(path, JSON.stringify({ v: 2, savedAt: FIXED, homeId: null, recordingSince: FIXED, nodes: {}, coarse: {}, controller: null, routeFails: {}, meta: {},
    controllerCoarse: {
      t0: [FIXED - 3_600_000, FIXED - 1_800_000, FIXED],
      fN: [2, 1, 2], fS: [-203, -128, -204], fMin: [-102, -128, -103], fMax: [-101, -128, -101],
    } }));
  const s = mkStore(path);
  s.load();
  const cc = s.controllerCoarse();
  assert.deepEqual(cc.map((b) => b.floorMin), [-102, -103], 'the -128 bucket is gone; the clean ones stay');
});

test('a pre-tier v2 file (no controllerCoarse key) loads with an empty controller-coarse tier (back-compat)', () => {
  const path = freshPath();
  writeFileSync(path, JSON.stringify({ v: 2, savedAt: FIXED, homeId: null, recordingSince: FIXED, nodes: {}, coarse: {}, controller: null, routeFails: {}, meta: {} }));
  const s = mkStore(path);
  s.load();
  assert.equal(s.controllerCoarse().length, 0, 'absent key → empty tier, no crash');
});

test('the controller noise-floor tier survives BOOT-GRACE (multi-day history is not wiped by a power blip)', () => {
  const path = freshPath();
  const writer = mkStore(path);
  writer.recordController({ messagesTX: 1000, messagesRX: 900, messagesDroppedTX: 0, messagesDroppedRX: 0, NAK: 0, CAN: 0, timeoutACK: 0, timeoutCallback: 0, timeoutResponse: 0 }, true, FIXED, [-100, -102, null, null]);
  writer.save();
  const booting = createEvidenceStore({ path, cadenceMs: TICK, now: () => FIXED + 60_000, uptimeMs: () => 5_000, bootGraceMs: 180_000 });
  booting.load();
  assert.equal(booting.controllerCoarse().length, 1, 'the persisted noise-floor tier is age-judgment-free history');
  assert.equal(booting.controllerCoarse()[0].floorN, 1);
});

test('a stale snapshot loses the FINE ring but KEEPS the coarse tier (per-tier staleness)', () => {
  const path = freshPath();
  const old = createEvidenceStore({ path, cadenceMs: TICK, now: () => FIXED - 2 * 60 * 60 * 1000, uptimeMs: () => UP });
  old.record(6, stats({ commandsTX: 10, rssi: -60 }), NodeStatus.Alive, FRESH, FIXED - 2 * 60 * 60 * 1000);
  old.save();
  const s = mkStore(path); // now() is 2h later; fine maxAge is 1h
  s.load();
  assert.equal(s.forNode(6).length, 0, 'fine ring discarded (2h > 1h maxAge)');
  assert.equal(s.coarseForNode(6).length, 1, 'coarse bucket is valid history, not stale state');
});

test('a future-dated snapshot is discarded entirely (bogus clock at save)', () => {
  const path = freshPath();
  writeFileSync(path, JSON.stringify({ v: 2, savedAt: FIXED + 60_000, homeId: null, recordingSince: FIXED, nodes: {}, coarse: { 6: { t0: [FIXED], n: [1], fN: [1], iW: [0], dTx: [1], dTo: [0], dDr: [0], dRx: [0], fl: [0], rc: [0], rN: [1], rS: [-60], rMin: [-60], rMax: [-60], ttN: [0], ttS: [0], rate: [100] } }, controller: null, routeFails: {}, meta: {} }));
  const s = mkStore(path);
  s.load();
  assert.equal(s.coarseForNode(6).length, 0);
});

test('BOOT-GRACE with the clock AT/PAST the save keeps the fine ring — an RTC that carried time is not distrusted (v0.40)', () => {
  // The old premise ("no battery RTC, clock may be pre-NTP") is falsified on
  // this hardware: the Pi 5's RTC held time to 0.2 s across a 59-minute power
  // cut while the uptime-only guard threw the fine ring away ~20 s AFTER NTP
  // had confirmed the clock. A clock reading at or past the last save yields
  // sane non-negative ages — the normal age checks are the honest judge.
  const path = freshPath();
  const writer = mkStore(path);
  writer.registerNode(6, FIXED - 1000);
  writer.record(6, stats({ commandsTX: 10, rssi: -60 }), NodeStatus.Alive, FRESH, FIXED);
  writer.save();
  const booting = createEvidenceStore({ path, cadenceMs: TICK, now: () => FIXED + 300_000, uptimeMs: () => 5_000, bootGraceMs: 180_000 });
  booting.load();
  assert.equal(booting.forNode(6).length, 1, 'a carried clock keeps the fine ring through a reboot');
  assert.equal(booting.coarseForNode(6).length, 1, 'coarse tier survives the power blip');
  assert.equal(booting.coverage(6)?.firstSeenAt, FIXED - 1000, 'coverage survives too');
});

test('BOOT-GRACE with age ≈ uptime (the file-restored signature) still drops the fine ring (v0.40)', () => {
  const path0 = freshPath();
  const writer0 = mkStore(path0);
  writer0.registerNode(6, FIXED - 1000);
  writer0.record(6, stats({ commandsTX: 10, rssi: -60 }), NodeStatus.Alive, FRESH, FIXED);
  writer0.save(); // savedAt = FIXED
  const booting0 = createEvidenceStore({ path: path0, cadenceMs: TICK, now: () => FIXED + 30_000, uptimeMs: () => 25_000, bootGraceMs: 180_000 });
  booting0.load();
  assert.equal(booting0.forNode(6).length, 0, 'age ≈ uptime is no proof the clock carried — coarse tier only');
  assert.equal(booting0.coarseForNode(6).length, 1, 'coarse tier still survives');
});

test('BOOT-GRACE with the clock BEHIND the save still drops the fine ring (the actual no-RTC signature)', () => {
  const path = freshPath();
  const writer = mkStore(path);
  writer.registerNode(6, FIXED - 1000);
  writer.record(6, stats({ commandsTX: 10, rssi: -60 }), NodeStatus.Alive, FRESH, FIXED);
  writer.save(); // savedAt = FIXED
  const booting = createEvidenceStore({ path, cadenceMs: TICK, now: () => FIXED - 4 * 60_000, uptimeMs: () => 5_000, bootGraceMs: 180_000 });
  booting.load();
  assert.equal(booting.forNode(6).length, 0, 'fine ring distrusted when the clock reads behind the save');
});

test('BOOT-GRACE with the clock BEHIND savedAt (the no-RTC reboot norm) still keeps the coarse tier', () => {
  // Review (high): the future-dated check ran BEFORE boot-grace, so a restored
  // pre-NTP clock a few minutes behind the last flush wiped 14 days of coarse
  // baselines + coverage on every power blip — the exact loss the grace path
  // exists to prevent.
  const path = freshPath();
  const writer = mkStore(path);
  writer.registerNode(6, FIXED - 1000);
  writer.record(6, stats({ commandsTX: 10, rssi: -60 }), NodeStatus.Alive, FRESH, FIXED);
  writer.save(); // savedAt = FIXED
  const booting = createEvidenceStore({ path, cadenceMs: TICK, now: () => FIXED - 4 * 60_000, uptimeMs: () => 5_000, bootGraceMs: 180_000 });
  booting.load();
  assert.equal(booting.coarseForNode(6).length, 1, 'coarse tier survives a behind-savedAt boot clock');
  assert.equal(booting.coverage(6)?.firstSeenAt, FIXED - 1000, 'coverage survives');
  assert.equal(booting.forNode(6).length, 0, 'fine ring still distrusted');
  // Outside grace, a future-dated file IS discarded (clock trusted then).
  const trusted = createEvidenceStore({ path, cadenceMs: TICK, now: () => FIXED - 4 * 60_000, uptimeMs: () => UP, bootGraceMs: 180_000 });
  trusted.load();
  assert.equal(trusted.coarseForNode(6).length, 0, 'future-dated + trusted clock ⇒ discard');
});

test('BACKWARD CLOCK STEP across a bucket boundary never creates duplicate/out-of-order coarse buckets', () => {
  // Review (medium): the fold fast path appended an earlier-t0 bucket after a
  // later one, then a duplicate t0 — corrupting every node ring at once.
  const s = mkStore(freshPath());
  const boundary = (Math.floor(FIXED / COARSE_BUCKET_MS) + 1) * COARSE_BUCKET_MS;
  s.record(6, stats({ commandsTX: 10 }), NodeStatus.Alive, FRESH, boundary - 5_000); // bucket A
  s.record(6, stats({ commandsTX: 20 }), NodeStatus.Alive, FRESH, boundary + 2_000); // bucket B
  s.record(6, stats({ commandsTX: 30 }), NodeStatus.Alive, FRESH, boundary - 3_000); // NTP step-back → bucket A again
  s.record(6, stats({ commandsTX: 40 }), NodeStatus.Alive, FRESH, boundary + 7_000); // forward → bucket B again
  const t0s = s.coarseForNode(6).map((b) => b.t0);
  const sorted = [...t0s].sort((a, b) => a - b);
  assert.deepEqual(t0s, sorted, 'ring stays monotonic');
  assert.equal(new Set(t0s).size, t0s.length, 'no duplicate t0 buckets');
});

test('equal/backwards record() timestamps yield null deltas (windowMs <= 0)', () => {
  const s = mkStore(freshPath());
  s.record(6, stats({ commandsTX: 100 }), NodeStatus.Alive, FRESH, FIXED);
  const same = s.record(6, stats({ commandsTX: 110 }), NodeStatus.Alive, FRESH, FIXED);
  assert.equal(same.dTx, null, 'zero-width window is not attributable');
  const back = s.record(6, stats({ commandsTX: 120 }), NodeStatus.Alive, FRESH, FIXED - 1_000);
  assert.equal(back.dTx, null, 'negative window is not attributable');
});

test('a timeout-only coarse bucket IS persisted (worth predicate includes dTimeout/dDropTx)', () => {
  const path = freshPath();
  const s = mkStore(path);
  // Craft a bucket whose only signal is a timeout delta on stale samples:
  // fresh=false, no flaps, no tx growth… only timeoutResponse moved.
  s.record(6, stats({ commandsTX: 100, timeoutResponse: 0 }), NodeStatus.Alive, { fresh: false }, FIXED);
  s.record(6, stats({ commandsTX: 100, timeoutResponse: 4 }), NodeStatus.Alive, { fresh: false }, FIXED + TICK);
  s.save();
  const s2 = mkStore(path);
  s2.load();
  assert.equal(s2.coarseForNode(6).length, 1, 'timeout-only bucket must not be dropped on save');
  assert.equal(s2.coarseForNode(6)[0].dTimeout, 4);
});

test('load survives a corrupt / truncated JSON file (starts fresh, never throws)', () => {
  const path = freshPath();
  writeFileSync(path, '{"v":2,"savedAt":1700000000000,"nodes":{"6":{"t":[17'); // truncated mid-stream
  const s = mkStore(path);
  assert.doesNotThrow(() => s.load());
  assert.equal(s.all().size, 0);
  writeFileSync(path, 'not json at all');
  assert.doesNotThrow(() => s.load());
  assert.equal(s.all().size, 0);
});

test('evictNode removes ALL evidence for a departed node (id reuse starts clean)', () => {
  const s = mkStore(freshPath());
  s.registerNode(6, FIXED);
  s.record(6, stats({ commandsTX: 100 }), NodeStatus.Alive, FRESH, FIXED);
  s.record(6, stats({ commandsTX: 120 }), NodeStatus.Alive, FRESH, FIXED + TICK);
  s.recordRouteFailure(6, [7, 9], FIXED);
  s.evictNode(6);
  assert.equal(s.forNode(6).length, 0);
  assert.equal(s.coarseForNode(6).length, 0);
  assert.equal(s.routeFailures(6).length, 0);
  assert.equal(s.coverage(6), null, 'coverage gone — a reused id must re-earn it');
  // Counter baseline cleared too: the reused id re-baselines (null deltas).
  const post = s.record(6, stats({ commandsTX: 5 }), NodeStatus.Alive, FRESH, FIXED + 2 * TICK);
  assert.equal(post.dTx, null);
});

test('homeId binding: a stick swap while stopped discards the restored evidence', () => {
  const path = freshPath();
  const a = mkStore(path);
  a.bindHomeId(1111);
  a.record(6, stats({ commandsTX: 10 }), NodeStatus.Alive, FRESH, FIXED);
  a.save();
  const b = mkStore(path);
  b.load();
  assert.equal(b.forNode(6).length, 1, 'restored while identity unknown');
  b.bindHomeId(2222); // live poll reveals a DIFFERENT network
  assert.equal(b.forNode(6).length, 0, 'previous network evidence discarded');
  assert.equal(b.coarseForNode(6).length, 0);
  // and the discard is durable — a crash cannot resurrect it.
  const c = mkStore(path);
  c.load();
  assert.equal(c.forNode(6).length, 0, 'reset was written through to disk');
});

test('bindHomeId with the SAME id keeps everything (plain reconnects are not identity changes)', () => {
  const path = freshPath();
  const a = mkStore(path);
  a.bindHomeId(1111);
  a.record(6, stats({ commandsTX: 10 }), NodeStatus.Alive, FRESH, FIXED);
  a.save();
  const b = mkStore(path);
  b.load();
  b.bindHomeId(1111);
  assert.equal(b.forNode(6).length, 1);
});

test('save is dirty-flagged: an unchanged store does not rewrite the file', () => {
  const path = freshPath();
  const s = mkStore(path);
  s.record(6, stats({ commandsTX: 10 }), NodeStatus.Alive, FRESH, FIXED);
  s.save();
  const stamp1 = readFileSync(path, 'utf8');
  writeFileSync(path, stamp1 + ' '); // perturb on disk
  s.save(); // nothing recorded since — must be a no-op
  assert.equal(readFileSync(path, 'utf8'), stamp1 + ' ', 'no rewrite when clean');
});

test('SIZE BUDGET (enforced, not asserted): a GENUINELY worst-case node stays bounded', () => {
  // Review: the earlier version of this test under-populated columns and the
  // budget number was fiction. This one fills EVERY column with maximal-width
  // values: 6-digit lifetime counters, fractional rtt, hopped route keys,
  // multiple samples per coarse bucket so all aggregates are non-trivial.
  const path = freshPath();
  const s = mkStore(path, { coarseHorizonMs: 14 * 24 * 60 * 60 * 1000 });
  const start = FIXED - 14 * 24 * 60 * 60 * 1000;
  let tx = 900_000, rx = 800_000, to = 90_000, dr = 10_000;
  for (let b = 0; b < 672; b++) {
    for (let k = 0; k < 3; k++) { // 3 samples per bucket → real sums/mins/maxes
      const t = start + b * COARSE_BUCKET_MS + k * TICK;
      tx += 180; rx += 150; to += 12; dr += 3;
      s.record(1, stats({
        commandsTX: tx, commandsRX: rx, timeoutResponse: to, commandsDroppedTX: dr,
        rssi: -60 - (b % 35), rtt: 123.4 + (b % 50),
        lwr: { repeaters: [17, 23, 31], protocolDataRate: 1, rssi: -70, repeaterRSSI: [], routeFailedBetween: null },
      }), NodeStatus.Alive, { flaps: 2, routeChanges: 2, fresh: true }, t);
    }
  }
  for (let i = 0; i < 240; i++) {
    tx += 180; rx += 150; to += 12; dr += 3;
    s.record(1, stats({
      commandsTX: tx, commandsRX: rx, timeoutResponse: to, commandsDroppedTX: dr,
      rssi: -87, rtt: 456.7,
      lwr: { repeaters: [17, 23, 31], protocolDataRate: 1, rssi: -70, repeaterRSSI: [], routeFailedBetween: null },
    }), NodeStatus.Alive, { flaps: 1, routeChanges: 1, fresh: true }, FIXED - (240 - i) * TICK);
  }
  for (let i = 0; i < 20; i++) s.recordRouteFailure(1, [17, 23], FIXED - i * TICK);
  s.save();
  const bytes = readFileSync(path, 'utf8').length;
  assert.ok(bytes < 80_000, `one worst-case node serialized to ${bytes}B — budget is 80KB/node (≈3MB @ 39 nodes, documented linear scaling)`);
});

test('load drops malformed columnar entries but keeps well-formed ones', () => {
  const path = freshPath();
  writeFileSync(path, JSON.stringify({
    v: 2, savedAt: FIXED, homeId: null, recordingSince: FIXED,
    nodes: {
      6: { t: [FIXED], dTx: [5], dTo: [1], dDr: [0], dRx: [3], dF: [0], dRC: [0], fr: [1], rtt: [30], rssi: [-60], rate: [100], rk: ['direct'], st: [4], ls: [null] },
      7: { t: ['bogus'], dTx: [1] }, // malformed t → sample dropped, node empty
      0: { t: [FIXED] }, // invalid node id → dropped
    },
    coarse: {}, controller: null, routeFails: {}, meta: {},
  }));
  const s = mkStore(path);
  s.load();
  assert.equal(s.forNode(6).length, 1);
  assert.equal(s.forNode(6)[0].dTx, 5);
  assert.equal(s.forNode(7).length, 0);
  assert.equal(s.all().size, 1);
});

test('reset() drops rings AND counter baselines (post-reset first sample re-baselines)', () => {
  const s = mkStore(freshPath());
  s.record(6, stats({ commandsTX: 100, timeoutResponse: 5 }), NodeStatus.Alive, FRESH, FIXED);
  s.record(6, stats({ commandsTX: 130, timeoutResponse: 9 }), NodeStatus.Alive, FRESH, FIXED + TICK);
  assert.equal(s.forNode(6).length, 2);
  s.reset();
  assert.equal(s.forNode(6).length, 0);
  assert.equal(s.all().size, 0);
  const post = s.record(6, stats({ commandsTX: 200, timeoutResponse: 12 }), NodeStatus.Alive, FRESH, FIXED + 2 * TICK);
  assert.equal(post.dTx, null, 'baselines cleared — no bogus delta leaks across the reset');
});

/* ── route identity: unknown is not a route ───────────────────────────────
 *
 * These pin the fix for a FALSE-POSITIVE engine, not a dead detector. A second
 * copy of the route-key function in zwaveData collapsed "no LWR data" and
 * "direct" to the same key, so a routed node whose `lwr` blinked scored two
 * route changes — one for the disappearance, one for the return — without the
 * mesh re-routing anything. route-churn fires at four, so two driver hiccups
 * could have lit up every routed node at once with a fabricated symptom.
 */

const lwr = (...repeaters: number[]): RouteStat => ({
  repeaters, protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null,
});

test('routeKeyOfLwr: direct and unknown are DIFFERENT things', () => {
  // The whole defect in one assertion: these two must never be equal.
  assert.notEqual(routeKeyOfLwr(lwr()), routeKeyOfLwr(null));
  assert.equal(routeKeyOfLwr(lwr()), 'direct', 'a direct link is a known fact about the mesh');
  assert.equal(routeKeyOfLwr(null), null, 'no lwr is a fact about our knowledge, not the mesh');
  assert.equal(routeKeyOfLwr(undefined), null);
});

test('routeKeyOfLwr: the repeater chain is what identifies a route', () => {
  assert.equal(routeKeyOfLwr(lwr(3, 7)), routeKeyOfLwr(lwr(3, 7)), 'same chain, same key');
  assert.notEqual(routeKeyOfLwr(lwr(3, 7)), routeKeyOfLwr(lwr(7, 3)), 'order is part of the path');
  assert.notEqual(routeKeyOfLwr(lwr(3, 7)), routeKeyOfLwr(lwr(3)), 'a dropped hop is a new route');
});

test('isRouteChange: counts a real re-route', () => {
  assert.equal(isRouteChange(lwr(), lwr(3)), true, 'direct -> via a repeater');
  assert.equal(isRouteChange(lwr(3), lwr()), true, 'via a repeater -> direct');
  assert.equal(isRouteChange(lwr(3, 7), lwr(4, 7)), true, 'a different chain');
});

test('isRouteChange: an unchanged route is not a change', () => {
  assert.equal(isRouteChange(lwr(3, 7), lwr(3, 7)), false);
  assert.equal(isRouteChange(lwr(), lwr()), false, 'direct stayed direct');
});

test('isRouteChange: LOSING SIGHT of a route is not a re-route', () => {
  // The bug. Both of these scored 1 before the fix, so a single blink of the
  // driver`s lwr field scored 2 — half of route-churn`s threshold, per node,
  // for a mesh that never moved a single packet onto a different path.
  assert.equal(isRouteChange(lwr(3, 7), null), false, 'the route data vanished');
  assert.equal(isRouteChange(null, lwr(3, 7)), false, 'the route data came back');
  assert.equal(isRouteChange(lwr(), null), false, 'direct -> unknown');
  assert.equal(isRouteChange(null, lwr()), false, 'unknown -> direct');
});

test('isRouteChange: two unknowns are not a change either', () => {
  assert.equal(isRouteChange(null, null), false);
});

test('isRouteChange: the first statistics event has nothing to compare against', () => {
  // `prev` is undefined until a node has reported twice; that must not read as
  // a route change, or every node would score one at startup.
  assert.equal(isRouteChange(undefined, lwr(3)), false);
  assert.equal(isRouteChange(undefined, lwr()), false);
});

/* ── v0.37: persisted liveness-probe reply rate ────────────────────────────── */

/** Local clock for the probe tests (the file's other suites use their own). */
const T = 1_800_000_000_000;

test('probe outcomes accumulate per node and survive a save/load', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zwev-probe-'));
  const path = join(dir, 'ev.json');
  try {
    const s = createEvidenceStore({ path, now: () => T });
    s.registerNode(7, T);
    s.recordProbe(7, true, 'unheard', T);
    s.recordProbe(7, true, 'self-proven', T);   // answered, and it had proved itself already
    s.recordProbe(7, false, 'unheard', T); // missed
    const c = s.coverage(7)!;
    assert.equal(c.probesAsked, 3);
    assert.equal(c.probesAnswered, 2);
    assert.equal(c.probesSelfProven, 1, 'self-proven is tracked apart from answered');

    s.save();
    const s2 = createEvidenceStore({ path, now: () => T });
    s2.load();
    const c2 = s2.coverage(7)!;
    assert.equal(c2.probesAsked, 3, 'a reply rate is only useful if it outlives a restart');
    assert.equal(c2.probesAnswered, 2);
    assert.equal(c2.probesSelfProven, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a PRE-v0.37 evidence file loads with probe counts at zero, not NaN', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zwev-old-'));
  const path = join(dir, 'ev.json');
  try {
    // A file whose meta entries predate the probe counters entirely.
    writeFileSync(path, JSON.stringify({
      v: 4, savedAt: T, homeId: null, recordingSince: T - 1000, nodes: {}, coarse: {},
      controller: null, controllerCoarse: null, routeFails: {},
      meta: { '7': { firstSeenAt: T - 5000, samples: 10, fresh: 8 } },
    }), 'utf8');
    const s = createEvidenceStore({ path, now: () => T });
    s.load();
    const c = s.coverage(7);
    if (c) {
      assert.equal(c.probesAsked, 0);
      assert.equal(c.probesAnswered, 0);
      assert.equal(c.probesSelfProven, 0);
      assert.equal(c.samples, 10, 'and the fields that DID exist are preserved');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recordProbe on an unregistered node does not lose the count', () => {
  // The sweep can reach a node before registerNode has run for it; dropping the
  // outcome would silently under-report exactly the nodes we know least about.
  // No path: the store runs in-memory, which is the configuration a fresh
  // install has before EVIDENCE_PATH is set.
  const dir = mkdtempSync(join(tmpdir(), 'zwev-unreg-'));
  const s = createEvidenceStore({ path: join(dir, 'ev.json'), now: () => T });
  s.recordProbe(99, false, 'unheard', T);
  assert.equal(s.coverage(99)?.probesAsked, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('the four probe classes are counted APART, and a pre-v0.49.0 file loads at zero', () => {
  // Exactly one arm per probe: the four are mutually exclusive upstream, and
  // counting two would make the shares sum past the asked total.
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-cls-'));
  const path = join(dir, 'evidence.json');
  try {
    const s = createEvidenceStore({ path, now: () => T });
    s.recordProbe(7, true, 'self-proven', T);
    s.recordProbe(7, true, 'echo-only', T);
    s.recordProbe(7, true, 'echo-only', T);
    s.recordProbe(7, false, 'unheard', T);
    s.recordProbe(7, true, 'attribution-unknown', T);
    const c = s.coverage(7)!;
    assert.equal(c.probesAsked, 5);
    assert.equal(c.probesSelfProven, 1);
    assert.equal(c.probesEchoOnly, 2);
    assert.equal(c.probesUnheard, 1);
    assert.equal(c.probesAttribUnknown, 1);
    assert.equal(c.probesSelfProven + c.probesEchoOnly + c.probesUnheard + c.probesAttribUnknown,
      c.probesAsked, 'the four arms partition the asked total exactly');

    // Round-trip.
    s.save();
    const back = createEvidenceStore({ path, now: () => T });
    back.load();
    assert.equal(back.coverage(7)?.probesEchoOnly, 2, 'the new counters persist');

    // A pre-v0.49.0 file has none of the new keys. Built by STRIPPING them from
    // a real save rather than hand-crafting a schema — a hand-written fixture
    // that the loader rejects for an unrelated reason would pass this test for
    // the wrong reason.
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { meta: Record<string, Record<string, unknown>> };
    for (const m of Object.values(raw.meta)) { delete m.pe; delete m.pu; delete m.pn; }
    assert.ok(!('pe' in raw.meta['7']), 'precondition: the new keys are gone');
    writeFileSync(path, JSON.stringify(raw), 'utf8');

    const old = createEvidenceStore({ path, now: () => T });
    old.load();
    const oc = old.coverage(7);
    assert.ok(oc, 'an older store keeps its history rather than being rejected');
    assert.equal(oc.probesAsked, 5, 'and its existing counters survive');
    assert.equal(oc.probesSelfProven, 1);
    assert.equal(oc.probesEchoOnly, 0, 'the unknown ones start at zero, not NaN');
    assert.equal(oc.probesUnheard, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a positive RSSI is not a measurement — the STORE applies the same rule the screen does (v0.54.0)', () => {
  // cleanRssi enumerated the driver's sentinel markers (>= 125) and let
  // everything below through, so `0 dBm` — and any positive reading short of
  // the sentinel band — was folded into the baselines and the persisted
  // envelopes as a real sample. Received-signal strength is negative by
  // physics; health.rssiReading has said so since v0.10 and is what every
  // screen uses. A store that admits values its own renderer would reject
  // writes a lie that outlives the sample.
  const dir = mkdtempSync(join(tmpdir(), 'ev-rssi-'));
  const s = mkStore(join(dir, 'e.json'));
  const got: Array<number | null> = [];
  for (const [i, rssi] of [-70, 0, 5, 124, -68].entries()) {
    const sample = s.record(9, stats({ rssi, commandsTX: 100 + i * 10 }), NodeStatus.Alive, FRESH, FIXED + i * TICK);
    got.push(sample?.rssi ?? null);
  }
  const kept = got.filter((v): v is number => v != null);
  assert.ok(kept.every((v) => v < 0), `only negative dBm may be folded: ${JSON.stringify(got)}`);
  assert.deepEqual(got, [-70, null, null, null, -68],
    `0, 5 and 124 dBm are all markers, not readings: ${JSON.stringify(got)}`);
  rmSync(dir, { recursive: true, force: true });
});

test('the fine ring always spans the longest window a detector asks of it (v0.63.0)', () => {
  // The ring is capped in SAMPLES; its consumers think in TIME. 240 samples is
  // ~40 min at the 10 s default, comfortably more than the 30-minute S2
  // lookback that reads it — but the cadence follows route_poll_interval, and
  // below ~7.5 s the ring spans LESS than that window, so windowS2 counts over
  // a shorter period than it believes.
  const dir = mkdtempSync(join(tmpdir(), 'ev-ring-'));
  const fast = createEvidenceStore({ path: join(dir, 'f.json'), cadenceMs: 4_000, now: () => FIXED, uptimeMs: () => UP });
  let t = FIXED;
  for (let i = 0; i < 600; i++) {
    fast.record(5, stats({ commandsTX: 100 + i }), NodeStatus.Alive, FRESH, t);
    t += 4_000;
  }
  const ring = fast.forNode(5);
  const span = ring.length ? ring[ring.length - 1].t - ring[0].t : 0;
  assert.ok(span >= 30 * 60_000,
    `at a 4 s cadence the ring must still span the 30-min S2 window: got ${Math.round(span / 60_000)} min`);
  rmSync(dir, { recursive: true, force: true });
});

test('the lane epoch is stamped on SAVE, so nodes present at upgrade keep the caveat (v0.63.1)', () => {
  // Stamping at LOAD would retire the caveat for every node already on the
  // roster — precisely the nodes whose counters really do blend lanes.
  const dir = mkdtempSync(join(tmpdir(), 'ev-epoch-'));
  const path = join(dir, 'e.json');
  // A store written BEFORE the stamp existed: no laneEpoch on disk.
  const legacy = mkStore(path);
  legacy.registerNode(6, FIXED - 1_000);
  legacy.record(6, stats({ commandsTX: 100 }), NodeStatus.Alive, FRESH, FIXED);
  legacy.save();
  const onDisk = JSON.parse(readFileSync(path, 'utf8')) as { laneEpoch?: number };
  assert.equal(typeof onDisk.laneEpoch, 'number', 'the first save stamps it');
  // The node registered BEFORE that save must still be pre-epoch.
  const cov = legacy.coverage(6);
  assert.ok(cov, 'coverage must exist');
  assert.ok(cov!.firstSeenAt < (cov!.laneEpoch ?? 0),
    `a node present at upgrade time is pre-epoch: seen ${cov!.firstSeenAt} vs epoch ${cov!.laneEpoch}`);
  rmSync(dir, { recursive: true, force: true });
});

test('the credit epoch is stamped on SAVE and READ back on reload, never re-taken (v0.64.4)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ev-credit-'));
  const path = join(dir, 'e.json');
  const legacy = mkStore(path);                          // a v0.64.3 store: no creditEpoch on disk
  legacy.registerNode(6, FIXED - 1_000);
  legacy.record(6, stats({ commandsTX: 100 }), NodeStatus.Alive, FRESH, FIXED);
  legacy.save();
  const onDisk = JSON.parse(readFileSync(path, 'utf8')) as { creditEpoch?: number };
  assert.equal(typeof onDisk.creditEpoch, 'number', 'the first save stamps it');
  const cov = legacy.coverage(6);
  assert.ok(cov && cov.firstSeenAt < (cov.creditEpoch ?? 0),
    `a node present at upgrade keeps the credit caveat: seen ${cov?.firstSeenAt} vs epoch ${cov?.creditEpoch}`);
  // An hour later the stamp must be read, not re-taken: a later stamp would
  // hand the caveat back to nodes registered between the upgrade and the boot.
  const later = mkStore(path, { now: () => FIXED + 3_600_000 });
  later.load();
  later.save();
  assert.equal(later.coverage(6)?.creditEpoch, onDisk.creditEpoch, 'the reload keeps the original stamp');
  rmSync(dir, { recursive: true, force: true });
});

/* ── v0.64.6: the per-route rate run behind rate-fallback ─────────────────── */

const lwrAt = (protocolDataRate: number): RouteStat => ({ repeaters: [], protocolDataRate, rssi: -60, repeaterRSSI: [], routeFailedBetween: null });

test('the rate run counts only ACKNOWLEDGED, separate transmissions — and outlives the fine window (v0.64.6)', () => {
  const s = mkStore(freshPath(), { maxSamples: 3 });
  let k = 0;
  const at = () => FIXED + (k++) * TICK;
  s.record(6, stats({ commandsTX: 0, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());   // counter baseline
  s.record(6, stats({ commandsTX: 1, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());   // 100k, acknowledged
  s.record(6, stats({ commandsTX: 2, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());   // 40k, acknowledged
  s.record(6, stats({ commandsTX: 3, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());   // 10 s later: the same exchange
  for (let i = 0; i < 10; i++) s.record(6, stats({ commandsTX: 3, lwr: lwrAt(2) }), NodeStatus.Alive, { fresh: false }, at());   // copies
  s.record(6, stats({ commandsTX: 3, commandsDroppedTX: 1, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());   // a send cut short by a nonce report rewrote the rate to 100k
  s.record(6, stats({ commandsTX: 4, commandsDroppedTX: 1, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());   // a separate 40k exchange
  assert.equal(s.forNode(6).length, 3, 'the fine ring has long since dropped the 100k reading');
  assert.deepEqual(s.rateRun(6), { routeKey: 'direct', sawHundred: true, belowTx: 2, firstBelowTxAt: FIXED + 2 * TICK, lastBelowTxAt: FIXED + 15 * TICK, rateKbps: 40 });
});

test('a tick with no route visibility leaves the rate run as it was (v0.64.6)', () => {
  const s = mkStore(freshPath());
  let k = 0;
  const at = () => FIXED + (k++) * TICK;
  s.record(6, stats({ commandsTX: 0, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());
  s.record(6, stats({ commandsTX: 1, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());
  s.record(6, stats({ commandsTX: 2, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());
  for (let i = 0; i < 4; i++) s.record(6, stats({ commandsTX: 2, lwr: null }), NodeStatus.Alive, { fresh: false }, at());   // lwr blinked out
  s.record(6, stats({ commandsTX: 3, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());
  assert.equal(s.rateRun(6)?.belowTx, 2, 'the blink erased nothing');
  assert.equal(s.rateRun(6)?.sawHundred, true);
});

test('evictNode and reset() drop the rate run; load() replaces it with one re-folded from the restored ring (v0.64.6)', () => {
  const build = (st: ReturnType<typeof mkStore>, node = 6) => {
    let k = 0;
    const at = () => FIXED - 20 * TICK + (k++) * TICK;
    st.record(node, stats({ commandsTX: 0, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());
    st.record(node, stats({ commandsTX: 1, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());
    st.record(node, stats({ commandsTX: 2, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());
  };
  const a = mkStore(freshPath());
  build(a);
  assert.ok(a.rateRun(6), 'precondition: a run exists');
  a.evictNode(6);
  assert.equal(a.rateRun(6), null, 'a reused node id inherits no capability');

  const b = mkStore(freshPath());
  build(b);
  b.reset();
  assert.equal(b.rateRun(6), null, 'a reset discards it');

  const path = freshPath();
  const c = mkStore(path);
  build(c);
  const before = c.rateRun(6);
  c.save();
  const d = mkStore(path);
  d.load();
  assert.deepEqual(d.rateRun(6), before, 're-folded from the restored fine ring');

  const other = freshPath();
  const e = mkStore(other);
  build(e, 9);
  e.save();
  const f = mkStore(other);
  build(f, 6);
  f.load();
  assert.equal(f.rateRun(6), null, 'a load replaces the memory — node 6 is not in that file');
});

test('a sample whose delta window is invalid is not a reading (v0.64.6 review)', () => {
  const s = mkStore(freshPath());
  let k = 0;
  const at = () => FIXED + (k++) * TICK;
  s.record(6, stats({ commandsTX: 0, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());
  s.record(6, stats({ commandsTX: 1, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());
  s.record(6, stats({ commandsTX: 2, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());
  k += 10;   // a tick-skip gap past the delta guard's window
  const gap = s.record(6, stats({ commandsTX: 3, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());
  assert.equal(gap.dTx, null, 'precondition: the delta guard nulled this window');
  assert.equal(s.rateRun(6)?.belowTx, 1, 'a fresh sample with no attributable transmission is not a reading');
});

test('the 30 s gap is measured from the previous COUNTED reading, and exactly 30 s counts (v0.64.6 review)', () => {
  const s = mkStore(freshPath());
  let k = 0;
  const at = () => FIXED + (k++) * TICK;
  s.record(6, stats({ commandsTX: 0, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());          // k0 baseline
  s.record(6, stats({ commandsTX: 1, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());          // k1 100k
  s.record(6, stats({ commandsTX: 2, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());          // k2 40k, counted
  s.record(6, stats({ commandsTX: 2, lwr: lwrAt(2) }), NodeStatus.Alive, { fresh: false }, at()); // k3 copy
  s.record(6, stats({ commandsTX: 3, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());          // k4 +20 s: the same exchange
  s.record(6, stats({ commandsTX: 4, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());          // k5 +30 s from k2: counted
  assert.deepEqual(s.rateRun(6), { routeKey: 'direct', sawHundred: true, belowTx: 2, firstBelowTxAt: FIXED + 2 * TICK, lastBelowTxAt: FIXED + 5 * TICK, rateKbps: 40 });
});

test('a persisted rate run survives a restart the fine ring does not (v0.64.6 review)', () => {
  const path = freshPath();
  const a = mkStore(path);
  let k = 0;
  const at = () => FIXED - 30 * TICK + (k++) * TICK;
  a.record(6, stats({ commandsTX: 0, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());
  a.record(6, stats({ commandsTX: 1, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());
  a.record(6, stats({ commandsTX: 2, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());
  for (let i = 0; i < 3; i++) a.record(6, stats({ commandsTX: 2, lwr: lwrAt(2) }), NodeStatus.Alive, { fresh: false }, at());
  a.record(6, stats({ commandsTX: 3, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());
  const before = a.rateRun(6);
  assert.equal(before?.belowTx, 2, 'precondition: a confirmed same-route regression');
  a.save();
  // Two hours later the fine ring is past its age limit and discarded.
  const b = mkStore(path, { now: () => FIXED + 2 * 3_600_000 });
  b.load();
  assert.equal(b.forNode(6).length, 0, 'precondition: the fine ring did not survive');
  assert.deepEqual(b.rateRun(6), before, 'the rate run did');
});

test('a snapshot written before rate runs were persisted re-folds them from the restored ring (v0.64.6 review)', () => {
  const path = freshPath();
  const c = mkStore(path);
  let k = 0;
  const at = () => FIXED - 20 * TICK + (k++) * TICK;
  c.record(6, stats({ commandsTX: 0, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());
  c.record(6, stats({ commandsTX: 1, lwr: lwrAt(3) }), NodeStatus.Alive, FRESH, at());
  c.record(6, stats({ commandsTX: 2, lwr: lwrAt(2) }), NodeStatus.Alive, FRESH, at());
  const before = c.rateRun(6);
  c.save();
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  assert.ok(raw.rateRuns, 'precondition: this build writes them');
  delete raw.rateRuns;
  writeFileSync(path, JSON.stringify(raw));
  const d = mkStore(path);
  d.load();
  assert.deepEqual(d.rateRun(6), before, 're-folded from the ring');
});

/* ── v0.82.2: a slow run's start, and the run of the route left last ──────── */

/** One reading on route `rk` at `t`: an acknowledged send at `rate`. */
const reading = (t: number, rk: string | null, rate: number, over: Partial<EvidenceSample> = {}): EvidenceSample =>
  ({ t, dTx: 1, dTimeout: 0, dDropTx: 0, dRx: 1, dFlaps: 0, dRouteChanges: 0, dS2Resync: 0, fresh: true, rtt: null, rssi: null, rateKbps: rate,
    routeKey: rk, status: NodeStatus.Alive, lastSeen: null, isListening: null, isFrequentListening: null, ...over });
const foldAll = (...s: EvidenceSample[]) => s.reduce<RateRun | null>(foldRateRun, null);

test('the rate run dates a slow stretch from its first slow reading; a reading at 100k ends the count, and the stretch only when it comes five minutes or more after the first of an unbroken row of them (v0.82.2)', () => {
  const m = 60_000;
  assert.equal(foldAll(reading(0, 'r6', 100))?.firstBelowTxAt, null, 'none yet');
  assert.equal(foldAll(reading(0, 'r6', 40))?.firstBelowTxAt, 0, 'a route never seen at 100k has a start too');
  const run = foldAll(reading(0, 'r6', 100), reading(5 * m, 'r6', 40), reading(5 * m + 10_000, 'r6', 40), reading(9 * m, 'r6', 40))!;
  assert.deepEqual([run.belowTx, run.firstBelowTxAt, run.lastBelowTxAt], [2, 5 * m, 9 * m], 'not moved by the same exchange, nor by the next one');
  const then = (...r: EvidenceSample[]) => { const x = r.reduce<RateRun | null>(foldRateRun, run)!; return [x.belowTx, x.firstBelowTxAt]; };
  const slowAgain = reading(900 * m, 'r6', 40);
  // One, however long after the last slow reading and before the next: the link carried a frame at 100k.
  assert.deepEqual(then(reading(400 * m, 'r6', 100)), [0, 5 * m]);
  assert.deepEqual(then(reading(400 * m, 'r6', 100), slowAgain), [1, 5 * m]);
  // Two, a millisecond short of the five minutes apart; then exactly that. Set back, the clock says no less.
  for (const [apart, want] of [[RATE_STEADY_MS - 1, 5 * m], [RATE_STEADY_MS, 900 * m], [-RATE_STEADY_MS, 900 * m]] as const) {
    assert.deepEqual(then(reading(400 * m, 'r6', 100), reading(400 * m + apart, 'r6', 100), slowAgain), [1, want], `${apart} ms`);
  }
  assert.deepEqual(then(reading(20 * m, 'r6', 100), reading(23 * m, 'r6', 100), reading(25 * m, 'r6', 100)), [0, null], 'timed from the first of them');
  assert.deepEqual(then(reading(20 * m, 'r6', 100), reading(24 * m, 'r6', 40), reading(25 * m, 'r6', 100), reading(29 * m, 'r6', 100), slowAgain), [1, 5 * m], 'and anew after a slow one');
});

test('a lull of one reading at 100k is saved with the start of the stretch it interrupts; how long the route has been steady is not (v0.82.2)', () => {
  const path = freshPath();
  const a = mkStore(path);
  let k = 0;
  const at = () => FIXED - 30 * TICK + (k++) * TICK;
  const send = (tx: number, rate: number) => a.record(6, stats({ commandsTX: tx, lwr: lwrAt(rate) }), NodeStatus.Alive, FRESH, at());
  send(0, 3); send(1, 3); send(2, 2); send(3, 3);
  const start = FIXED - 28 * TICK;
  assert.deepEqual([a.rateRun(6)?.belowTx, a.rateRun(6)?.firstBelowTxAt, a.rateRun(6)?.steadySince], [0, start, FIXED - 27 * TICK], 'precondition: in the lull');
  a.save();
  const b = mkStore(path);
  b.load();
  const run = b.rateRun(6)!;
  assert.deepEqual([run.belowTx, run.firstBelowTxAt, run.steadySince], [0, start, undefined]);
  assert.equal(foldRateRun(run, reading(FIXED, 'direct', 40))?.firstBelowTxAt, start, 'slow at the next reading: it goes on');
  assert.equal(foldRateRun(run, reading(FIXED, 'direct', 100))?.firstBelowTxAt, null, 'at 100k again: it is over');
});

test('a slow run saved by an older version has no known start, and gets none until it begins again (v0.82.2)', () => {
  const path = freshPath();
  const a = mkStore(path);
  let k = 0;
  const at = () => FIXED - 30 * TICK + (k++) * TICK;
  const send = (tx: number, rate: number) => a.record(6, stats({ commandsTX: tx, lwr: lwrAt(rate) }), NodeStatus.Alive, FRESH, at());
  send(0, 3); send(1, 3); send(2, 2); k += 3; a.record(6, stats({ commandsTX: 2, lwr: lwrAt(2) }), NodeStatus.Alive, { fresh: false }, at());
  assert.equal(a.rateRun(6)?.firstBelowTxAt, FIXED - 28 * TICK, 'precondition: this build knows it');
  a.save();
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { rateRuns: Record<string, { fb?: number | null }> };
  assert.equal(raw.rateRuns['6'].fb, FIXED - 28 * TICK, 'and saves it');
  delete raw.rateRuns['6'].fb;
  writeFileSync(path, JSON.stringify(raw));
  const b = mkStore(path);
  b.load();
  assert.equal(b.rateRun(6)?.firstBelowTxAt, null);
  assert.equal(b.rateRun(6)?.belowTx, 1, 'the run itself is kept');
  const run = b.rateRun(6)!;
  const on = foldRateRun(run, reading(FIXED + 60_000, 'direct', 40))!;
  assert.deepEqual([on.belowTx, on.firstBelowTxAt], [2, null], 'it goes on: its first reading was before this one');
  const anew = [reading(FIXED + 90_000, 'direct', 100), reading(FIXED + 120_000, 'direct', 40)].reduce<RateRun | null>(foldRateRun, on)!;
  assert.equal(anew.firstBelowTxAt, FIXED + 120_000);
  // Saved again, it is no better known; nor is a start that is not a number.
  b.record(6, stats({ commandsTX: 2, lwr: lwrAt(2) }), NodeStatus.Alive, { fresh: false }, FIXED); // the store writes only what changed
  b.save();
  const twice = JSON.parse(readFileSync(path, 'utf8')) as { rateRuns: Record<string, { fb?: unknown }> };
  assert.equal(twice.rateRuns['6'].fb, null, 'written again, as not known');
  twice.rateRuns['6'].fb = 'yesterday';
  writeFileSync(path, JSON.stringify(twice));
  const c = mkStore(path);
  c.load();
  assert.deepEqual([c.rateRun(6)?.belowTx, c.rateRun(6)?.firstBelowTxAt], [1, null]);
});

test('a route that never carried 100k is saved and restored without the capability, and a restart in the middle of a detour forgets the route left (v0.82.2)', () => {
  let k = 0;
  const at = () => FIXED - 30 * TICK + (k++) * TICK;
  const via = (repeaters: number[], protocolDataRate: number) => ({ ...lwrAt(protocolDataRate), repeaters });
  const path = freshPath();
  const a = mkStore(path);
  for (const [tx, lwr] of [[0, via([6], 3)], [1, via([6], 3)], [2, via([6], 2)], [3, via([3], 2)]] as const) a.record(6, stats({ commandsTX: tx, lwr }), NodeStatus.Alive, FRESH, at());
  assert.deepEqual([a.rateRun(6)?.routeKey, a.rateRun(6)?.sawHundred, a.rateRun(6)?.left?.run.routeKey], ['r3', false, 'r6'], 'precondition: slow on a detour');
  a.save();
  const b = mkStore(path);
  b.load();
  assert.deepEqual([b.rateRun(6)?.routeKey, b.rateRun(6)?.sawHundred, b.rateRun(6)?.left], ['r3', false, undefined]);
});

test('the rate run of a route left goes on when the node is back on it within RATE_RETURN_MS, that long included, and starts over after it (v0.82.2)', () => {
  const m = 60_000;
  const on6 = [reading(0, 'r6', 100), reading(10 * m, 'r6', 40), reading(12 * m, 'r6', 40)];
  const off = reading(20 * m, 'r3', 100);
  const away = foldAll(...on6, off)!;
  assert.deepEqual(away, { routeKey: 'r3', sawHundred: true, belowTx: 0, firstBelowTxAt: null, lastBelowTxAt: null, rateKbps: 100, steadySince: 20 * m,
    left: { run: { routeKey: 'r6', sawHundred: true, belowTx: 2, firstBelowTxAt: 10 * m, lastBelowTxAt: 12 * m, rateKbps: 40 }, at: 20 * m } });
  // Slow still on its return: the third slow reading of one run.
  const back = foldRateRun(away, reading(20 * m + RATE_RETURN_MS, 'r6', 40))!;
  assert.deepEqual([back.sawHundred, back.belowTx, back.firstBelowTxAt, back.lastBelowTxAt], [true, 3, 10 * m, 20 * m + RATE_RETURN_MS]);
  assert.deepEqual(back.left, { run: { routeKey: 'r3', sawHundred: true, belowTx: 0, firstBelowTxAt: null, lastBelowTxAt: null, rateKbps: 100, steadySince: 20 * m }, at: 20 * m + RATE_RETURN_MS }, 'one route is kept, and nothing is nested in it');
  const late = foldRateRun(away, reading(20 * m + RATE_RETURN_MS + 1, 'r6', 40))!;
  assert.deepEqual([late.sawHundred, late.belowTx, late.firstBelowTxAt], [false, 1, 20 * m + RATE_RETURN_MS + 1], 'a millisecond more: the route starts over');
  // The time runs from the first reading off the route, however long it was silent before that.
  for (const rate of [100, 40]) {
    const slowRead: RateRun = foldRateRun(foldRateRun(away, reading(100 * m, 'r3', rate)), reading(20 * m + RATE_RETURN_MS + 1, 'r6', 40))!;
    assert.equal(slowRead.sawHundred, false, `a later reading on the other route, at ${rate}k, does not renew it`);
    const later: RateRun = foldRateRun(foldRateRun(away, reading(30 * m, 'r3', rate)), reading(40 * m, 'r6', 40))!;
    assert.deepEqual([later.belowTx, later.firstBelowTxAt], [3, 10 * m], `nor does one at ${rate}k drop it`);
  }
  // At full speed on its return, it is a recovery, and the route visited is the one left last.
  const good = foldRateRun(away, reading(30 * m, 'r6', 100))!;
  assert.deepEqual([good.belowTx, good.firstBelowTxAt, good.left?.run.routeKey, good.left?.at], [0, 10 * m, 'r3', 30 * m]);
  // A clock set back does not make an old run new.
  assert.equal(foldRateRun(away, reading(20 * m - RATE_RETURN_MS, 'r6', 40))!.sawHundred, true);
  assert.equal(foldRateRun(away, reading(20 * m - RATE_RETURN_MS - 1, 'r6', 40))!.sawHundred, false);
});

test('a return gives a route no more than it had: no capability it never showed, and one slow reading for one exchange that failed over and back (v0.82.2)', () => {
  const m = 60_000;
  const never = foldAll(reading(0, 'r6', 40), reading(5 * m, 'r3', 100), reading(6 * m, 'r6', 40), reading(7 * m, 'r6', 40))!;
  assert.deepEqual([never.sawHundred, never.belowTx, never.firstBelowTxAt], [false, 3, 0]);
  const once = foldAll(reading(0, 'direct', 100), reading(10 * m, 'direct', 40), reading(10 * m + 10_000, 'r8', 40), reading(10 * m + 20_000, 'direct', 40))!;
  assert.deepEqual([once.belowTx, once.firstBelowTxAt, once.lastBelowTxAt], [1, 10 * m, 10 * m]);
  const twice = foldAll(reading(0, 'r6', 100), reading(10 * m, 'r6', 40), reading(20 * m, 'r3', 40), reading(20 * m + 10_000, 'r6', 40))!;
  assert.deepEqual([twice.belowTx, twice.lastBelowTxAt], [2, 20 * m + 10_000], 'the 30 s are those since this route\'s own reading');
});

test('only the route left last is kept, and another one inherits nothing from it (v0.82.2)', () => {
  const m = 60_000;
  const on6 = [reading(0, 'r6', 100), reading(10 * m, 'r6', 40), reading(12 * m, 'r6', 40)];
  const third = foldAll(...on6, reading(20 * m, 'r3', 100), reading(21 * m, 'r8', 40))!;
  assert.deepEqual([third.routeKey, third.sawHundred, third.belowTx, third.left?.run.routeKey], ['r8', false, 1, 'r3']);
  const back = foldRateRun(third, reading(22 * m, 'r6', 40))!;
  assert.deepEqual([back.sawHundred, back.belowTx], [false, 1], 'two routes on, the first is forgotten');
  const slow = foldAll(...on6, reading(20 * m, 'r3', 40), reading(21 * m, 'r8', 40), reading(22 * m, 'r6', 40))!;
  assert.equal(slow.sawHundred, false, 'by one that never carried 100k as well');
  // Copies and ticks with no route in between move nothing.
  const quiet = [reading(20 * m, 'r3', 100), reading(21 * m, 'r3', 100, { fresh: false, dTx: 0 }), reading(22 * m, null, 40)].reduce<RateRun | null>(foldRateRun, foldAll(...on6))!;
  assert.deepEqual([quiet.routeKey, quiet.left?.run.routeKey, quiet.left?.at], ['r3', 'r6', 20 * m]);
});

test('routeKeyVia names the repeaters of a route key, whole ids only (v0.82.2)', () => {
  assert.deepEqual(['r6', 'r3-6', 'r6-12', 'r16', 'r60', 'r1-66', 'direct'].map((k) => routeKeyVia(k, 6)), [true, true, true, false, false, false, false]);
  for (const reps of [[6], [3, 6], []]) assert.equal(routeKeyVia(routeKeyOfLwr({ ...lwrAt(2), repeaters: reps })!, 6), reps.includes(6), 'as routeKeyOfLwr writes them');
});

/* ── v0.71.0: the routed-read subset and the stored-route failovers ────── */

test('a routed-read sweep counts in the lifetime AND the read counters; a NoOp sweep only in the lifetime ones (v0.71.0)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zwev-read-'));
  try {
    const s = createEvidenceStore({ path: join(dir, 'ev.json'), now: () => T });
    s.recordProbe(7, true, 'echo-only', T, 'read');
    s.recordProbe(7, false, 'echo-only', T, 'read');
    s.recordProbe(7, true, 'echo-only', T, 'ping');
    s.recordProbe(7, false, 'unheard', T);                       // no frame given: a NoOp, as before v0.71.0
    const c = s.coverage(7)!;
    assert.deepEqual([c.probesAsked, c.probesAnswered], [4, 2], 'the lifetime tally counts every frame');
    assert.deepEqual([c.probesReadAsked, c.probesReadAnswered], [2, 1], 'the read subset counts reads only, and only answered reads as answered');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the read and reroute counters survive save/load, and a v0.70.0 file loads them at zero with its history intact (v0.71.0)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zwev-read-io-'));
  const path = join(dir, 'ev.json');
  try {
    const s = createEvidenceStore({ path, now: () => T });
    s.recordProbe(7, true, 'echo-only', T, 'read');
    s.recordProbe(7, true, 'echo-only', T, 'read');
    s.recordProbe(7, false, 'echo-only', T, 'read');
    s.recordProbeReroute(7, T);
    s.recordProbeReroute(7, T);
    s.recordProbeReroute(9, T);                                   // a node the store has not seen yet
    assert.equal(s.coverage(9)?.probeReroutes, 1, 'an unregistered node does not lose the count');
    s.save();
    const back = createEvidenceStore({ path, now: () => T });
    back.load();
    const c = back.coverage(7)!;
    assert.deepEqual([c.probesReadAsked, c.probesReadAnswered, c.probeReroutes], [3, 2, 2], 'they persist');
    // A v0.70.0 file: strip the new keys from a real save.
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { meta: Record<string, Record<string, unknown>> };
    for (const m of Object.values(raw.meta)) { delete m.ra; delete m.rk; delete m.rr; }
    assert.ok(!('ra' in raw.meta['7']), 'precondition: the new keys are gone');
    writeFileSync(path, JSON.stringify(raw), 'utf8');
    const old = createEvidenceStore({ path, now: () => T });
    old.load();
    const oc = old.coverage(7)!;
    assert.equal(oc.probesAsked, 3, 'its lifetime history survives');
    assert.deepEqual([oc.probesReadAsked, oc.probesReadAnswered, oc.probeReroutes], [0, 0, 0], 'the split starts at zero, not NaN');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── raw RTT readings for rtt-degraded (v0.78.0) ──────────────────────────── */

test('rawRttFrames: one reading per fresh sample whose transmissions moved the average, its k counted once (v0.78.0)', async () => {
  const { rawRttFrames } = await import('../src/zwave/evidenceStore');
  const s = (t: number, rtt: number | null, dTx: number | null, fresh = true) => ({
    t, dTx, dTimeout: 0, dDropTx: 0, dRx: 0, dFlaps: 0, dRouteChanges: 0, dS2Resync: 0, fresh,
    rtt, rssi: null, rateKbps: null, routeKey: null, status: NodeStatus.Alive, lastSeen: null, isListening: null, isFrequentListening: null,
  });
  const frames = rawRttFrames([
    s(1, 30, 1), // the ring's oldest: nothing to read it against
    s(2, 97.5, 1), // one 300 ms transmission
    s(3, 97.5, 0), // a receive-only statistics event re-delivering it
    s(4, 97.5, 0, false), // a non-fresh re-read of the cache
    s(5, 87.4, 3), // three transmissions averaging 80 ms: ONE reading, their mean
  ]);
  assert.deepEqual(frames, [{ t: 2, raw: 300 }, { t: 5, raw: 80 }]);
});

test('rawRttFrames: a driver restart, a first sample after a load, an unmoved average and a re-read are not readings (v0.78.0)', async () => {
  const { rawRttFrames } = await import('../src/zwave/evidenceStore');
  const s = (t: number, rtt: number | null, dTx: number | null, fresh = true) => ({
    t, dTx, dTimeout: 0, dDropTx: 0, dRx: 0, dFlaps: 0, dRouteChanges: 0, dS2Resync: 0, fresh,
    rtt, rssi: null, rateKbps: null, routeKey: null, status: NodeStatus.Alive, lastSeen: null, isListening: null, isFrequentListening: null,
  });
  // A restart: counters reset (dTx null) with no average yet, a 900 ms seed,
  // then 300 ms. Read against the old lifetime's 25 ms the seed would be a
  // 3525 ms "round trip"; the chain restarts instead, and 300 is read against 900.
  assert.deepEqual(rawRttFrames([s(1, 25, 1), s(2, 25, 1), s(3, null, null), s(4, 900, 1), s(5, 750, 1)]), [{ t: 5, raw: 300 }]);
  // The first sample after a load has no counters to diff (dTx null): its
  // average is where the next reading is read from.
  assert.deepEqual(rawRttFrames([s(1, 25, 1), s(2, 97.5, null), s(3, 148.1, 1)]), [{ t: 3, raw: 299.9 }]);
  // commandsTX moved but the average did not: the transmission's own update
  // has not landed, and reading it would return the elevated average.
  assert.deepEqual(rawRttFrames([s(1, 30, 1), s(2, 97.5, 1), s(3, 97.5, 1)]), [{ t: 2, raw: 300 }]);
  // A non-fresh sample is never a reading, whatever its counters say.
  assert.deepEqual(rawRttFrames([s(1, 30, 1), s(2, 97.5, 1, false)]), []);
  // Counters that disagree with the average (a negative estimate) give none.
  assert.deepEqual(rawRttFrames([s(1, 500, 1), s(2, 10, 1)]), []);
});

test('a half-hour with traffic is saved to the 14-day horizon, not only while it is under a day old (v0.82.0 review)', () => {
  const path = freshPath();
  let t = FIXED;
  const s = mkStore(path, { now: () => t });
  s.record(6, stats({ commandsTX: 100 }), NodeStatus.Alive, FRESH, t);
  s.record(6, stats({ commandsTX: 110 }), NodeStatus.Alive, FRESH, (t += TICK));
  const first = s.coarseForNode(6)[0].t0;
  t += 3 * 86_400_000;
  s.record(6, stats({ commandsTX: 120 }), NodeStatus.Alive, FRESH, t);
  s.save();
  const back = mkStore(path, { now: () => t });
  back.load();
  const kept = back.coarseForNode(6);
  assert.deepEqual([kept.length, kept[0].t0, kept[0].dTx], [2, first, 10]);
});
