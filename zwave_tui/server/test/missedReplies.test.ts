// missed-replies (v0.82.0): a listening node that acknowledges the controller's
// requests while the replies it owes keep going missing, judged over the last
// 24 h of the coarse tier. Each fixture below sits on one rule's boundary, so
// the mutation harness can tell the rules apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectSymptoms, heldSymptoms, missedReplyWindow, missedReplyScan, armingNodes, heldOnlyNodes, DWELL_MS, PROBE_ANSWER_SPAN_MS, MISSED_REPLY_WINDOW_MS, type SymptomState } from '../src/zwave/symptoms';
import { NodeStatus, type NodeSnapshot } from '../src/types';
import { createEvidenceStore, SAMPLED_KEEP_MS, type CoarseBucket, type EvidenceSample } from '../src/zwave/evidenceStore';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { T, H, B0, MIN, DAY, node, bucket, ring, node16, input, mr, raises, KEY, matured } from './_missedReplies';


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
  assert.deepEqual([ok.tx, ok.activeBuckets], [4, 3]);
});

test('missed-replies scan: a thin window is still read; null only with no send or the clock behind', () => {
  // A raised one is judged on the scan, so a node read four times a day does
  // not drop out each time its oldest read leaves the day (review).
  const thin = missedReplyScan(ring(bucket(1, { tx: 1, to: 1 }), bucket(2, { tx: 1, to: 1 }), bucket(3, { tx: 1, to: 1 })), T);
  assert.ok(thin, 'three sends: read');
  assert.deepEqual([thin.tx, thin.timeouts, thin.activeBuckets], [3, 3, 3]);
  assert.equal(missedReplyScan(ring(bucket(1, { rx: 3 }), bucket(2, { to: 1 })), T), null, 'no acknowledged send: null');
  assert.equal(missedReplyScan(ring(bucket(1, { tx: 1, to: 1 }), { ...bucket(0, { tx: 1 }), t0: T + 1 }), T), null, 'clock behind: null');
});

test('missed-replies window: it ends 24 h back, exclusive', () => {
  // A day, as every label says ("in the last 24 hours", "(24h)"), not whatever the constant holds (review).
  assert.equal(MISSED_REPLY_WINDOW_MS, DAY);
  const old: CoarseBucket = { ...bucket(0, { tx: 10 }), t0: T - DAY };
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

test('missed-replies: its counts say "the last 24 hours" only when every half-hour of the day was recorded (v0.82.0 review)', () => {
  // A store younger than a day (a fresh install, a reset, add-on downtime) holds
  // fewer half-hours: the card stated a day's total for the hours it held.
  const sparse = new Set(node16().map((b) => b.t0));
  const filler = (skip: number[]) => Array.from({ length: 48 }, (_, k) => k).filter((k) => !skip.includes(k)).map((k) => bucket(k)).filter((b) => !sparse.has(b.t0));
  const whole = raises(ring(...node16(), ...filler([])));
  assert.ok(whole, 'fixture guard: raised');
  assert.deepEqual(whole.evidence.map((e) => e.label), ['missed replies (24h)', 'half-hours with a miss', 'commands received (24h)']);
  assert.match(whole.narrative, /acknowledged 72 of the controller's transmissions in the last 24 hours, but 48 times/);
  // One half-hour unrecorded, and one a day old (outside the window): 47.
  const short = raises(ring(bucket(48), ...node16(), ...filler([46])));
  assert.ok(short, 'fixture guard: raised');
  assert.deepEqual(short.evidence.map((e) => e.label), ['missed replies (47 recorded half-hours)', 'half-hours with a miss', 'commands received (47 recorded half-hours)']);
  assert.match(short.narrative, /acknowledged 72 of the controller's transmissions in the 47 recorded half-hours of the last 24 hours, but 48 times/);
  assert.doesNotMatch(short.narrative, /in the last 24 hours/);
  // At a half-hour boundary the oldest half-hour has left the day and the open
  // one has no bucket until the node's first sample in it, which the settle
  // rule can put off by a tick: the whole day was recorded all the same.
  const opens = { ...input(T, {}), now: B0 };
  const boundary = (...without: number[]) => {
    const all = ring(...node16(), ...filler(without)).filter((b) => b.t0 < B0);
    return mr(detectSymptoms({ ...opens, coarse: (id: number) => (id === 16 ? all : []) }, new Map([[KEY, matured()]])));
  };
  assert.equal(boundary()?.evidence[0].label, 'missed replies (24h)', 'the open half-hour not sampled yet');
  assert.equal(boundary(46)?.evidence[0].label, 'missed replies (46 recorded half-hours)', 'a closed one missing');
  // The live shape as the fixture holds it: only its 18 half-hours.
  assert.equal(raises(node16())?.evidence[0].label, 'missed replies (18 recorded half-hours)');
  // A raised one judged on one recorded half-hour.
  const state: SymptomState = new Map([[KEY, matured()]]);
  const one = mr(detectSymptoms(input(T, { 16: ring(bucket(1, { tx: 2, to: 2 })) }), state));
  assert.ok(one, 'fixture guard: held up on one half-hour');
  assert.equal(one.evidence[0].label, 'missed replies (one recorded half-hour)');
  assert.match(one.narrative, /transmissions in the one recorded half-hour of the last 24 hours, but/);
  // Held up by one read among five recorded half-hours: the count is of the
  // recorded half-hours, not of those with a send (v0.82.0 review).
  const five = mr(detectSymptoms(input(T, { 16: ring(bucket(1, { tx: 2, to: 2 }), bucket(2), bucket(3), bucket(4), bucket(5)) }), new Map([[KEY, matured()]])));
  assert.ok(five, 'fixture guard: held up');
  assert.equal(five.evidence[0].label, 'missed replies (5 recorded half-hours)');
  assert.match(five.narrative, /transmissions in the 5 recorded half-hours of the last 24 hours, but 2 times/);
});

test('missed-replies span through the real store: a quiet node sampled all day reads "(24h)", live and after a restart (v0.82.0 review)', () => {
  // The store makes a bucket for each half-hour it samples a node in, the
  // quiet ones included, but save() kept only the half-hours with traffic: after
  // any restart a day sampled throughout read "16 recorded half-hours". Every
  // fixture bucket elsewhere has freshN 180, so a sampled, empty half-hour was
  // never modelled.
  assert.ok(SAMPLED_KEEP_MS >= MISSED_REPLY_WINDOW_MS, 'the store keeps what the window reads');
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-mrspan-'));
  try {
    const path = join(dir, 'evidence.json');
    let clock = 0;
    const mk = () => createEvidenceStore({ path, cadenceMs: MIN, now: () => clock, uptimeMs: () => 3_600_000 });
    const live = mk();
    const c = { tx: 0, to: 0, rx: 0 };
    const stats = () => ({
      rtt: 30, rssi: -60, lwr: { repeaters: [], protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null },
      nlwr: null, commandsTX: c.tx, commandsRX: c.rx, commandsDroppedTX: 0, commandsDroppedRX: 0, timeoutResponse: c.to, lastSeen: null,
    });
    // Sampled every minute for 24 h 20 min; in every third half-hour one read
    // of 4 sends loses 3 replies, and the rest of the day is silent.
    for (let t = T - DAY - 20 * MIN; t <= T; t += MIN) {
      clock = t;
      const k = (B0 - Math.floor(t / H) * H) / H; // half-hours before T's
      const inBucket = t - Math.floor(t / H) * H;
      const moved = k % 3 === 1 && inBucket >= 10 * MIN && inBucket < 11 * MIN;
      if (moved) { c.tx += 4; c.to += 3; c.rx += 1; }
      live.record(16, stats() as never, NodeStatus.Alive, { fresh: moved }, t);
    }
    const shown = (buckets: CoarseBucket[], now: number) =>
      mr(detectSymptoms(input(now, { 16: buckets }), new Map([[KEY, { ...matured(), lastSeen: now - 10_000 }]])));
    const before = shown(live.coarseForNode(16), T);
    assert.equal(missedReplyScan(live.coarseForNode(16), T)?.recordedBuckets, 48, 'live: every half-hour of the day');
    assert.equal(missedReplyScan(live.coarseForNode(16), T)?.activeBuckets, 16, 'fixture guard: 16 with a send');
    assert.ok(before, 'fixture guard: held up');
    assert.deepEqual(before.evidence.map((e) => e.label), ['missed replies (24h)', 'half-hours with a miss', 'commands received (24h)']);
    assert.match(before.narrative, /acknowledged 64 of the controller's transmissions in the last 24 hours, but 48 times/);
    // A restart: saved, a minute down, loaded into a new store.
    live.save();
    clock = T + MIN;
    const back = mk();
    back.load();
    assert.equal(missedReplyScan(back.coarseForNode(16), T + MIN)?.recordedBuckets, 48, 'after the restart: still the whole day');
    const after = shown(back.coarseForNode(16), T + MIN);
    assert.ok(after, 'fixture guard: held up');
    assert.deepEqual(after.evidence.map((e) => e.label), ['missed replies (24h)', 'half-hours with a miss', 'commands received (24h)']);
    assert.match(after.narrative, /acknowledged 64 of the controller's transmissions in the last 24 hours, but 48 times/);
    // Only the day is kept empty: the empty half-hour a day old is not saved.
    const dayOld = (bs: CoarseBucket[]) => bs.find((b) => b.t0 === B0 - 48 * H);
    assert.equal(dayOld(live.coarseForNode(16))?.n, 30, 'fixture guard: sampled, empty, a day old');
    assert.equal(dayOld(live.coarseForNode(16))?.invalidW, 0, 'fixture guard: nothing else keeps it');
    assert.equal(dayOld(back.coarseForNode(16)), undefined);
    for (let k = 0; k < 48; k++) assert.ok(back.coarseForNode(16).some((b) => b.t0 === B0 - k * H), `half-hour ${k} kept`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  assert.ok(raises(ring(...misses, bucket(1, { rx: 3 }))), 'a closed, settled receive-only half-hour is no verdict either (review: the open one could not tell)');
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

test('missed-replies: one or two answered half-hours do not clear it', () => {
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
  const still = mr(detectSymptoms(input(T + 3 * DWELL_MS, { 16: two }), state));
  assert.ok(still, 'two answered: kept');
  assert.equal(still.sinceMs, T, 'not re-raised');
});

test('missed-replies: it clears once three half-hours in a row are answered, the newest begun 6 h after the newest miss', () => {
  const MISS = B0 - 12 * H; // the newest missed half-hour, bucket 12
  const misses = [bucket(14, { tx: 4, to: 2 }), bucket(13, { tx: 4, to: 2 }), bucket(12, { tx: 4, to: 2 })];
  const ans = (t0: number): CoarseBucket => ({ ...bucket(0, { tx: 1, rx: 1 }), t0 });
  const NOW = B0 + 2 * DAY / 48 + PROBE_ANSWER_SPAN_MS; // every bucket up to B0 + H closed and settled
  const judge = (answered: number[]) => {
    const state: SymptomState = new Map([[KEY, { ...matured(), lastSeen: NOW - 10_000 }]]);
    // An empty open half-hour, as the store writes it: the newest answered
    // half-hour must be an answered one, not the newest bucket (review).
    return mr(detectSymptoms(input(NOW, { 16: ring(...misses, ...answered.map(ans), { ...bucket(0, {}), t0: B0 + 2 * H }) }), state));
  };
  const at6h = MISS + 6 * 3_600_000;
  assert.equal(at6h, B0, 'fixture guard');
  assert.equal(judge([B0 - 2 * H, B0 - H, at6h]), undefined, 'three answered, the newest begun 6 h after the miss: cleared');
  assert.ok(judge([B0 - 2 * H, B0 - H, at6h - 1]), 'the newest begun a millisecond short of 6 h: kept');
  assert.ok(judge([B0 - H, at6h]), 'two answered, however late: kept');
  assert.ok(judge([B0 - 4 * H, B0 - 3 * H, B0 - 2 * H]), 'three answered within 5 h of the miss: kept');
  // Time alone is not evidence: 7 h after the miss, three answered
  // half-hours right after it and nothing since keep it.
  assert.ok(judge([MISS + H, MISS + 2 * H, MISS + 3 * H]), 'three answered right after the miss, then silence: kept');
});

/** Drive the real detector over `days`, one read every `everyMs` landing
 *  20 min into its half-hour, missed or answered by `missed(i)` for the i-th
 *  read. Returns the onsets, and the ticks after the first onset it was shown
 *  and not shown. */
function drive(everyMs: number, days: number, missed: (i: number) => boolean, sweepMs?: number) {
  const state: SymptomState = new Map();
  const buckets: CoarseBucket[] = [];
  let onsets = 0, clears = 0, shown = false, after = 0, shownAfter = 0, reads = 0, lastMissAt = 0, clearedAt: number | null = null;
  for (let now = B0; now <= B0 + days * DAY; now += 5 * MIN) {
    if ((now - B0) % everyMs === 20 * MIN) {
      const t0 = Math.floor(now / H) * H;
      const m = missed(reads++);
      if (m) lastMissAt = now;
      buckets.push({ ...bucket(0, m ? { tx: 1, to: 1 } : { tx: 1, rx: 1 }), t0 });
    }
    const s = mr(detectSymptoms(input(now, { 16: buckets }, sweepMs != null ? { sweepMs } : {}), state));
    if (s && !shown) onsets += 1;
    if (!s && shown) { clears += 1; clearedAt = now - lastMissAt; }
    shown = s != null;
    if (onsets > 0) { after += 1; if (shown) shownAfter += 1; }
  }
  return { onsets, clears, after, shownAfter, clearedAt };
}

test('missed-replies: a node that loses every other pair of replies raises once and stays raised (review: it flapped)', () => {
  // Missed, missed, answered, answered, … A clear on two answered half-hours
  // raised it again after the next two misses, a dozen onsets a day for a
  // device failing all along. Each read lands 20 min into its half-hour, so
  // the second answered half-hour settles before the next miss arrives (a
  // fixture booking each read at the start of its half-hour never let two
  // answered ones count, and passed on the old rule; review).
  for (const [every, label] of [[H, 'every half-hour'], [2 * 3_600_000, 'every 2 h (the default sweep)'], [3 * 3_600_000, 'every 3 h']] as const) {
    const r = drive(every, 3, (i) => i % 4 < 2);
    assert.equal(r.onsets, 1, `${label}: one onset in three days`);
    assert.equal(r.shownAfter, r.after, `${label}: shown on every tick after it`);
  }
});

test('missed-replies: a device whose replies come back clears after three answered reads, 6 h on', () => {
  // Read every 2 h: it fails for a day, then every reply comes back.
  const r = drive(2 * 3_600_000, 3, (i) => i < 12, 2 * 3_600_000);
  assert.equal(r.onsets, 1, 'raised once');
  assert.equal(r.clears, 1, 'cleared once');
  assert.ok(r.clearedAt != null && r.clearedAt >= 6 * 3_600_000 && r.clearedAt < 7 * 3_600_000, `cleared 6–7 h after the last missed reply (${r.clearedAt})`);
});

test('missed-replies: a raised one read every 6 h stays shown while its oldest read leaves the day (review: it hid)', () => {
  // Four reads a day, every one missed. Each time the oldest read leaves the
  // 24 h window before the next one arrives, the window holds 3 sends, too
  // few to RAISE; a raised one is judged on it all the same.
  const r = drive(6 * 3_600_000, 4, () => true, 6 * 3_600_000);
  assert.equal(r.onsets, 1, 'one onset');
  assert.equal(r.shownAfter, r.after, 'shown on every tick after it');
});

test('missed-replies: the evidence row says how the newest half-hours went', () => {
  const misses = [bucket(8, { tx: 4, to: 2 }), bucket(7, { tx: 4, to: 2 }), bucket(6, { tx: 4, to: 2 })];
  const row = (rest: CoarseBucket[]) => {
    const state: SymptomState = new Map([[KEY, matured()]]);
    return mr(detectSymptoms(input(T, { 16: ring(...misses, ...rest) }), state))?.evidence[1].value;
  };
  assert.equal(row([bucket(5, { tx: 1, rx: 1 }), bucket(4, { tx: 1, to: 1 })]), '4; the newest missed', 'a run of one is not "in a row"');
  assert.equal(row([bucket(5, { tx: 1, to: 1 })]), '4; newest 4 in a row');
  assert.equal(row([bucket(5, { tx: 1, rx: 1 }), bucket(4, { tx: 1, to: 1 }), bucket(3, { tx: 1, to: 1 })]), '5; newest 2 in a row',
    'a run of two, the shortest a raise takes, is "in a row" (review)');
  assert.equal(row([bucket(5, { tx: 1, rx: 1 })]), '3; the newest was answered');
  assert.equal(row([bucket(5, { tx: 1, rx: 1 }), bucket(4, { tx: 1, rx: 1 })]), '3; the newest 2 answered');
});

test('missed-replies: an arming entry is judged by the raise rule on every tick of its dwell', () => {
  const four = [bucket(4, { tx: 4, to: 1 }), bucket(3, { tx: 4, to: 1 }), bucket(2, { tx: 4, to: 1 }), bucket(1, { tx: 4, to: 1 })];
  const state: SymptomState = new Map();
  detectSymptoms(input(T, { 16: ring(...four) }), state);
  assert.equal(state.has(KEY), true, 'armed on 4 of 16');
  const out = detectSymptoms(input(T + DWELL_MS, { 16: ring(...four, bucket(0, { tx: 4 })) }), state);
  assert.equal(mr(out), undefined, '4 of 20 passes the hold bar, not the raise bar');
  assert.equal(state.has(KEY), false);
});

test('missed-replies: the hold bar is inclusive, per judged half-hour — 3 missed of 20 (15 %) keeps it, of 21 clears it, the newest answered', () => {
  // Three reads missed (each half-hour fully), two answered after them (not
  // recovered: two in a row), and n older answered half-hours.
  const judge = (n: number) => {
    const older = Array.from({ length: n }, (_, i) => bucket(8 + i, { tx: 1, rx: 1 }));
    const shape = ring(bucket(7, { tx: 1, to: 1 }), bucket(5, { tx: 1, to: 1 }), bucket(3, { tx: 1, to: 1 }), bucket(2, { tx: 1, rx: 1 }), bucket(1, { tx: 1, rx: 1 }), ...older);
    const state: SymptomState = new Map([[KEY, matured()]]);
    return mr(detectSymptoms(input(T, { 16: shape }), state));
  };
  assert.ok(judge(15), '3 of 20 judged half-hours');
  assert.equal(judge(16), undefined, '3 of 21');
});

test('missed-replies: an answered half-hour counts once however many sends it holds; a missed one by the share of its own sends', () => {
  // Raised on four half-hours that each missed one read in four (25 %).
  const four = [bucket(6, { tx: 4, to: 1 }), bucket(5, { tx: 4, to: 1 }), bucket(4, { tx: 4, to: 1 }), bucket(3, { tx: 4, to: 1 })];
  const run = (rest: CoarseBucket[]) => {
    const state: SymptomState = new Map();
    detectSymptoms(input(T, { 16: ring(...four) }), state);
    assert.ok(mr(detectSymptoms(input(T + DWELL_MS, { 16: ring(...four) }), state)), 'raised on 4 of 16');
    return mr(detectSymptoms(input(T + 2 * DWELL_MS, { 16: ring(...four, ...rest) }), state));
  };
  assert.ok(run([bucket(2, { tx: 4, rx: 4 }), bucket(1, { tx: 4, rx: 4 })]), '1 of 6 (16.7 %): held');
  assert.ok(run([bucket(2, { tx: 400, rx: 400 }), bucket(1, { tx: 400, rx: 400 })]), 'the same with 400 sends in each answered half-hour');
  assert.equal(run([bucket(7, { tx: 1, rx: 1 }), bucket(2, { tx: 4, rx: 4 }), bucket(1, { tx: 4, rx: 4 })]), undefined, '1 of 7 (14.3 %): cleared');
});

test('missed-replies: a half-hour of Sets the device reports back counts once, so busy answered half-hours dilute only by the half-hours they fill (review: the status reports made them answered)', () => {
  // A read every 2 h, every one missed; an automation's Sets, each followed
  // by the device's status report, in every other half-hour: 6 missed
  // half-hours of 24 judged (25 %), 6 of 114 sends (5 %). The newest judged
  // half-hour is one of the answered ones.
  const misses = [3, 7, 11, 15, 19, 23].map((k) => bucket(k, { tx: 1, to: 1 }));
  const sets = Array.from({ length: 24 }, (_, i) => i + 1).filter((k) => !(k % 4 === 3)).map((k) => bucket(k, { tx: 6, rx: 6 }));
  const state: SymptomState = new Map([[KEY, matured()]]);
  const s = mr(detectSymptoms(input(T, { 16: ring(...misses, ...sets) }), state));
  assert.ok(s, 'kept');
  assert.equal(s.evidence[0].value, '6 of 114 acknowledged sends (5%)', 'fixture guard: far under the line counted per send');
});

test('missed-replies: while its newest judged half-hour still misses at the line, old misses leaving the day do not clear it (review: edge exit)', () => {
  const answered = Array.from({ length: 12 }, (_, i) => bucket(4 + i, { tx: 1, rx: 1 }));
  const judge = (rest: CoarseBucket[]) => {
    const state: SymptomState = new Map([[KEY, matured()]]);
    return mr(detectSymptoms(input(T, { 16: ring(...answered, ...rest) }), state));
  };
  // 2 missed of 14 judged (14.3 %), the newest (the open half-hour) missed.
  assert.ok(judge([bucket(2, { tx: 1, to: 1 }), bucket(0, { tx: 1, to: 1 })]), 'newest missed: kept');
  assert.ok(judge([bucket(2, { tx: 1, to: 1 }), bucket(0, { tx: 20, to: 3, rx: 17 })]), 'newest missed 3 of 20 (15 %): kept');
  assert.equal(judge([bucket(2, { tx: 1, to: 1 }), bucket(0, { tx: 21, to: 3, rx: 18 })]), undefined, 'newest missed 3 of 21: cleared');
  assert.equal(judge([bucket(3, { tx: 1, to: 1 }), bucket(2, { tx: 1, to: 1 }), bucket(1, { tx: 1, rx: 1 })]), undefined,
    'a half-hour after them answered: 2 of 15, cleared');
});

test('missed-replies: a raise needs the per-half-hour average at the line or a heavy pair, not one half-hour\'s own share (review)', () => {
  // An old burst carries the share (32 of 100 sends); the two newest misses
  // are busy half-hours that lost 1 send in 20, among 20 answered half-hours.
  const answered = Array.from({ length: 20 }, (_, i) => bucket(4 + i, { tx: 1, rx: 1 }));
  const shape = ring(bucket(40, { tx: 40, to: 30, rx: 10 }), ...answered, bucket(3, { tx: 20, to: 1, rx: 19 }), bucket(1, { tx: 20, to: 1, rx: 19 }));
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.timeouts >= 4 && w.timeouts >= 0.25 * w.tx && w.missedBuckets >= 3 && w.missedInARow >= 2, 'fixture guard: every other raise conjunct holds');
  const state: SymptomState = new Map();
  detectSymptoms(input(T, { 16: shape }), state);
  assert.equal(mr(detectSymptoms(input(T + DWELL_MS, { 16: shape }), state)), undefined);
  assert.equal(state.has(KEY), false);
});

test('missed-replies: a dense burst lifting the day\'s share does not let a routine missed pair raise on its own half-hour (review: it flapped all day)', () => {
  // A busy node polled six times a half-hour: one burst of 80 lost replies a
  // day ago-ish, every other half-hour answered, then a routine pair (1 of 6
  // each). 82 of 314 sends (26 %), but under 4 % per judged half-hour.
  const answered = Array.from({ length: 36 }, (_, i) => bucket(4 + i, { tx: 6, rx: 6 }));
  const shape = ring(bucket(40, { tx: 86, to: 80, rx: 6 }), ...answered, bucket(2, { tx: 6, to: 1, rx: 5 }), bucket(1, { tx: 6, to: 1, rx: 5 }));
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.timeouts >= 0.25 * w.tx && w.missedInARow >= 2 && w.newestShare >= 0.15, 'fixture guard: the per-send share and the newest half-hour are over the line');
  assert.equal(raises(shape), undefined);
});

test('missed-replies: the raise\'s per-half-hour average is inclusive — 3 fully missed of 20 judged raises, of 21 does not', () => {
  // An answered half-hour between the two closed misses keeps the heavy pair
  // from raising, so the average decides.
  const at = (n: number) => ring(bucket(5, { tx: 4, to: 4 }), bucket(3, { tx: 1, rx: 1 }), bucket(2, { tx: 4, to: 4 }), bucket(0, { tx: 4, to: 4 }),
    ...Array.from({ length: n }, (_, i) => bucket(6 + i, { tx: 1, rx: 1 })));
  assert.equal(missedReplyWindow(at(17), T)?.heavyInARow, 1, 'fixture guard: no heavy pair');
  assert.ok(raises(at(16)), '3 of 20 (15 %), 12 of 29 sends');
  assert.equal(raises(at(17)), undefined, '3 of 21');
});

test('missed-replies: the average raises a day whose newest half-hour missed only lightly (review)', () => {
  // Three closed half-hours missing 2 of 5 (40 %, under the heavy line), then
  // the open one missing 1 of 7: its own share is under 15 %, so only the
  // per-half-hour average lets the raise through.
  const r = ring(bucket(5, { tx: 5, to: 2 }), bucket(3, { tx: 5, to: 2 }), bucket(1, { tx: 5, to: 2 }), bucket(0, { tx: 7, to: 1, rx: 6 }));
  const w = missedReplyWindow(r, T);
  assert.ok(w && w.newestShare < 0.15 && w.missShareSum >= 0.15 * w.judgedBuckets && w.heavyInARow === 0, 'fixture guard: newest light, average over the line, no heavy pair');
  assert.ok(raises(r), '7 of 22 sends, four half-hours in a row, the newest 1 of 7');
});

// After a day of answered half-hours, a node whose every read misses: three
// 6-Get reads 3 h apart, all lost, the newest in the open half-hour, after 24
// half-hours of one Set each reported back. 3 of 27 judged half-hours missed.
const answeredDay = (from: number) => Array.from({ length: 24 }, (_, i) => bucket(from + i, { tx: 1, rx: 1 }));

test('missed-replies: after an answered day, a node whose every read misses raises on its two newest closed half-hours (review: the average waited for the day to leave)', () => {
  const shape = (older: { tx: number; to: number }) => ring(...answeredDay(13), bucket(12, older), bucket(6, { tx: 6, to: 6 }), bucket(0, { tx: 6, to: 6 }));
  const w = missedReplyWindow(shape({ tx: 6, to: 6 }), T);
  assert.ok(w && w.missShareSum < 0.15 * w.judgedBuckets && w.heavyInARow === 2, 'fixture guard: under the average, a heavy pair');
  assert.ok(raises(shape({ tx: 6, to: 6 })), 'two closed half-hours fully missed');
  assert.ok(raises(shape({ tx: 6, to: 3 })), 'half the sends missed is heavy');
  assert.equal(raises(shape({ tx: 6, to: 2 })), undefined, 'a third missed is not');
  const pair = (older: { tx: number; to: number }) => ring(...answeredDay(13), bucket(12, older), bucket(6, older), bucket(0, { tx: 6, to: 6 }));
  assert.ok(raises(pair({ tx: 20, to: 10 })), '10 of 20 in each closed half-hour: heavy');
  assert.equal(raises(pair({ tx: 20, to: 9 })), undefined, '9 of 20: not heavy, and under the average (review: 40-45 % lines passed)');
});

test('missed-replies: the heavy pair skips the open half-hour, where one lost send reads 100 %', () => {
  const shape = ring(bucket(30, { tx: 3, to: 3 }), ...Array.from({ length: 28 }, (_, i) => bucket(2 + i, { tx: 1, rx: 1 })),
    bucket(1, { tx: 86, to: 80, rx: 6 }), bucket(0, { tx: 1, to: 1 }));
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.newestShare === 1 && w.missedInARow === 2 && w.heavyInARow === 1 && w.timeouts >= 0.25 * w.tx, 'fixture guard');
  assert.equal(raises(shape), undefined);
});

test('missed-replies: the heavy pair counts from the newest closed half-hour and stops at the first that is not heavy', () => {
  const shape = ring(...Array.from({ length: 30 }, (_, i) => bucket(4 + i, { tx: 1, rx: 1 })),
    bucket(3, { tx: 6, to: 6 }), bucket(2, { tx: 6, to: 1, rx: 5 }), bucket(1, { tx: 6, to: 6 }), bucket(0, { tx: 6, to: 6 }));
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.missedInARow === 4 && w.heavyInARow === 1 && w.missShareSum < 0.15 * w.judgedBuckets, 'fixture guard');
  assert.equal(raises(shape), undefined);
});

test('missed-replies: a raise on the heavy pair needs the hold rule on the same window', () => {
  const shape = (open: { tx: number; to: number; rx: number }) => ring(...Array.from({ length: 30 }, (_, i) => bucket(3 + i, { tx: 1, rx: 1 })),
    bucket(2, { tx: 6, to: 6 }), bucket(1, { tx: 6, to: 6 }), bucket(0, open));
  const w = missedReplyWindow(shape({ tx: 7, to: 1, rx: 6 }), T);
  assert.ok(w && w.heavyInARow === 2 && w.newestShare < 0.15 && w.missShareSum < 0.15 * w.judgedBuckets && w.timeouts >= 0.25 * w.tx, 'fixture guard');
  assert.equal(raises(shape({ tx: 7, to: 1, rx: 6 })), undefined, 'the open half-hour missed 1 of 7: the hold fails, so no raise');
  assert.ok(raises(shape({ tx: 6, to: 1, rx: 5 })), '1 of 6 holds');
});

test('missed-replies: the heavy pair needs every miss of the day in the newest run — after a burst, a routine pair on a 15-minute poll does not raise (review: it raised and cleared all day)', () => {
  const answered = Array.from({ length: 36 }, (_, i) => bucket(4 + i, { tx: 2, rx: 2 }));
  const shape = ring(bucket(40, { tx: 32, to: 30, rx: 2 }), ...answered, bucket(2, { tx: 2, to: 1, rx: 1 }), bucket(1, { tx: 2, to: 1, rx: 1 }));
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.timeouts >= 0.25 * w.tx && w.heavyInARow === 2 && w.missedInARow === 2 && w.missedBuckets === 3
    && w.missShareSum < 0.15 * w.judgedBuckets, 'fixture guard: over 25 % per send, a heavy pair, the burst outside its run, under the average');
  assert.equal(raises(shape), undefined);
});

test('missed-replies: one stray miss earlier in the day sends the heavy pair back to the average', () => {
  const failing = [bucket(12, { tx: 6, to: 6 }), bucket(6, { tx: 6, to: 6 }), bucket(0, { tx: 6, to: 6 })];
  assert.ok(raises(ring(...answeredDay(13), ...failing)), 'control: no stray miss');
  const shape = ring(bucket(40, { tx: 1, to: 1 }), ...answeredDay(13), ...failing);
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.heavyInARow === 2 && w.missedInARow === 3 && w.missedBuckets === 4
    && w.missShareSum < 0.15 * w.judgedBuckets, 'fixture guard: a heavy pair, one miss outside its run, under the average');
  assert.equal(raises(shape), undefined);
});

test('missed-replies: the only episode of a clean day raises on the heavy pair, and the next answered half-hour clears it (review: documented)', () => {
  const episode = (k: number) => [bucket(k + 2, { tx: 32, to: 30, rx: 2 }), bucket(k + 1, { tx: 2, to: 1, rx: 1 }), bucket(k, { tx: 2, to: 1, rx: 1 })];
  const answered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => bucket(from + i, { tx: 2, rx: 2 }));
  const shape = ring(...answered(4, 47), ...episode(1), bucket(0, { tx: 1, rx: 1 }));
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.timeouts >= 0.25 * w.tx && w.heavyInARow === 3 && w.missedInARow === 3 && w.missedBuckets === 3
    && w.missShareSum < 0.15 * w.judgedBuckets, 'fixture guard: the episode is the whole run, under the average');
  assert.ok(raises(shape), 'raised on the pair');
  const later = ring(...answered(5, 47), ...episode(2), bucket(1, { tx: 2, rx: 2 }), bucket(0, { tx: 1, rx: 1 }));
  const state: SymptomState = new Map([[KEY, matured()]]);
  assert.equal(mr(detectSymptoms(input(T, { 16: later }), state)), undefined, 'the half-hour after it answered: cleared');
});

// ── boundaries the mutation review found unpinned (round 10) ────────────────

const seededArming = (now: number): SymptomState => new Map([[KEY, { since: now - DWELL_MS, lastSeen: now - 10_000, hits: 30 }]]);
const oneTick = (now: number, coarse: CoarseBucket[], opts: { sweepMs?: number } = {}) =>
  mr(detectSymptoms(input(now, { 16: coarse }, opts), seededArming(now)));

test('missed-replies window: a bucket opened exactly at now is read, not taken for a clock behind', () => {
  const w = missedReplyScan(ring(bucket(3, { tx: 1, to: 1 }), bucket(2, { tx: 1, to: 1 }), bucket(1, { tx: 1, to: 1 }), bucket(0, { tx: 1 })), B0);
  assert.equal(w?.tx, 4, 'its send is counted');
});

test('missed-replies: a half-hour that books its own timeout and one carried from the half-hour before counts both', () => {
  const shape = ring(bucket(4, { tx: 2, to: 1 }), bucket(2, { tx: 1, to: 1 }), bucket(1, { tx: 1, to: 2 }));
  assert.equal(missedReplyWindow(shape, T)?.timeouts, 4);
  assert.ok(raises(shape), 'the fourth timeout raises');
});

test('missed-replies window: a half-hour with one send and no timeout counts toward the gate', () => {
  const w = missedReplyWindow(ring(bucket(3, { tx: 2, to: 1 }), bucket(2, { tx: 1, rx: 1 }), bucket(1, { tx: 1, rx: 1 })), T);
  assert.equal(w?.activeBuckets, 3, 'a node the sweep reads once a half-hour is rated');
});

test('missed-replies: a half-hour that missed a reply is never answered, though replies came in it', () => {
  const state: SymptomState = new Map([[KEY, matured()]]);
  const s = mr(detectSymptoms(input(T, { 16: ring(bucket(14, { tx: 2, to: 1, rx: 1 }), bucket(2, { tx: 1, rx: 1 }), bucket(1, { tx: 1, rx: 1 })) }), state));
  assert.ok(s, 'two answered half-hours after it do not complete three');
  assert.equal(s.evidence[1].value, '1; the newest 2 answered');
});

test('missed-replies: a half-hour that closes exactly at now is closed for the heavy pair', () => {
  const answered = Array.from({ length: 24 }, (_, i) => bucket(4 + i, { tx: 1, rx: 1 }));
  const shape = ring(...answered, bucket(3, { tx: 6, to: 1, rx: 5 }), bucket(2, { tx: 6, to: 6 }), bucket(1, { tx: 6, to: 6 }));
  const w = missedReplyWindow(shape, B0);
  assert.ok(w && w.heavyInARow === 2 && w.missShareSum < 0.15 * w.judgedBuckets, 'fixture guard: the pair, under the average');
  assert.ok(oneTick(B0, shape), 'raised at the instant the newer of the pair closes');
});

test('missed-replies: the recency allowance is exclusive — 3 h with no sweep, the sweep plus 1 h with one', () => {
  // Four missed half-hours whose newest begins `gap` before now (t0 off the half-hour grid, to land on each edge).
  const shape = (newest: number) => ring(...[3, 2, 1, 0].map((k) => ({ ...bucket(0, { tx: 4, to: 2 }), t0: newest - k * H })));
  const at = (gap: number, sweepMs?: number) => oneTick(NOW, shape(NOW - gap), sweepMs != null ? { sweepMs } : {});
  const NOW = B0 + 10 * H + 5 * MIN;
  assert.ok(at(3 * 3_600_000 - 1), 'no sweep: 1 ms inside 3 h');
  assert.equal(at(3 * 3_600_000), undefined, 'no sweep: exactly 3 h');
  assert.ok(at(4 * 3_600_000 - 1, 3 * 3_600_000), '3 h sweep: 1 ms inside 4 h');
  assert.equal(at(4 * 3_600_000, 3 * 3_600_000), undefined, '3 h sweep: exactly 4 h');
});

test('missed-replies: a raised one with one miss left in the day holds, and says so in the singular', () => {
  const state: SymptomState = new Map([[KEY, matured()]]);
  const s = mr(detectSymptoms(input(T, { 16: ring(bucket(3, { tx: 1, rx: 1 }), bucket(2, { tx: 1, to: 1 })) }), state));
  assert.ok(s, 'held on 1 missed of 2 judged');
  assert.equal(s.evidence[0].value, '1 of 2 acknowledged sends (50%)');
  assert.match(s.narrative, /but once the reply the driver waited for did not come in time \(50%\), in one half-hour\./);
  assert.match(s.narrative, /1 command from it reached the controller in that time/);
});

test('missed-replies: a raised one is judged on a single acknowledged send (review)', () => {
  assert.equal(missedReplyScan(ring(bucket(2, { tx: 1, to: 1 })), T)?.tx, 1, 'one send: read');
  const ids: number[] = [];
  const missed: SymptomState = new Map([[KEY, matured()]]);
  const s = mr(detectSymptoms({ ...input(T, { 16: ring(bucket(2, { tx: 1, to: 1 })) }), missedReplyRated: (id) => { ids.push(id); } }, missed));
  assert.equal(s?.evidence[0].value, '1 of 1 acknowledged sends (100%)', 'shown, not held');
  assert.deepEqual(ids, [16], 'and rated');
  const answered: SymptomState = new Map([[KEY, matured()]]);
  assert.equal(mr(detectSymptoms(input(T, { 16: ring(bucket(2, { tx: 1, rx: 1 })) }), answered)), undefined);
  assert.equal(answered.has(KEY), false, 'cleared on its one answered send, not held for a day');
});

test('missed-replies: the engine\'s settle span reaches the window and the detector', () => {
  // Bucket 1 closed at B0; 60 s later it is settled under the 30 s default, not under a 120 s span.
  const misses = [bucket(5, { tx: 4, to: 2 }), bucket(4, { tx: 4, to: 2 }), bucket(3, { tx: 4, to: 2 })];
  const shape = ring(...misses, bucket(2, { tx: 1, rx: 1 }), bucket(1, { tx: 1, rx: 1 }));
  const now = B0 + 60_000;
  assert.ok(60_000 > PROBE_ANSWER_SPAN_MS, 'fixture guard: settled under the default');
  assert.equal(missedReplyWindow(shape, now, 120_000)?.answeredInARow, 1, 'the window: unsettled under 120 s');
  const state: SymptomState = new Map([[KEY, matured()]]);
  const s = mr(detectSymptoms({ ...input(now, { 16: shape }), probeAnswerSpanMs: 120_000 }, state));
  assert.equal(s?.evidence[1].value, '3; the newest was answered', 'the detector: the span it was given');
  // An arming entry reads the window with the same span (review: only the raised branch was pinned).
  // Under 120 s bucket 1 gives no verdict, so the newest two judged are misses and it raises.
  const arming = [...misses, bucket(2, { tx: 4, to: 2 }), bucket(1, { tx: 1, rx: 1 })];
  const tick = (span?: number) => mr(detectSymptoms({ ...input(now, { 16: ring(...arming) }), ...(span != null ? { probeAnswerSpanMs: span } : {}) }, seededArming(now)));
  assert.ok(tick(120_000), 'arming, 120 s span: raised');
  assert.equal(tick(), undefined, 'arming, the 30 s default: the answered half-hour holds it off');
});

test('missed-replies: a held entry stays in the quarantine for the dwell after it was last judged, inclusive', () => {
  const at = (ago: number) => armingNodes(new Map([[KEY, { ...matured(), lastSeen: T - ago, held: true as const }]]), T).has(16);
  assert.equal(at(10_000), true, 'judged 10 s ago, held now');
  assert.equal(at(DWELL_MS), true, 'exactly the dwell');
  assert.equal(at(DWELL_MS + 1), false, '1 ms past');
});

test('missed-replies: a cleared raised one is gone from the state; one later miss does not bring it back', () => {
  const misses = [bucket(30, { tx: 4, to: 2 }), bucket(29, { tx: 4, to: 2 }), bucket(28, { tx: 4, to: 2 })];
  const answered = Array.from({ length: 14 }, (_, i) => bucket(3 + i, { tx: 1, rx: 1 }));
  const state: SymptomState = new Map([[KEY, matured()]]);
  assert.equal(mr(detectSymptoms(input(T, { 16: ring(...misses, ...answered) }), state)), undefined, 'cleared');
  assert.equal(state.has(KEY), false, 'no entry left');
  assert.deepEqual(heldSymptoms(state), [], 'not held');
  assert.equal(mr(detectSymptoms(input(T + 10_000, { 16: ring(...misses, ...answered, bucket(0, { tx: 1, to: 1 })) }), state)), undefined,
    'one new miss does not show it again');
});

test('missed-replies: the narrative counts the missed half-hours and names the node', () => {
  const state: SymptomState = new Map([[KEY, matured()]]);
  const misses = [bucket(6, { tx: 4, to: 2 }), bucket(5, { tx: 4, to: 2 }), bucket(4, { tx: 4, to: 2 }), bucket(3, { tx: 4, to: 2 })];
  const s = mr(detectSymptoms(input(T, { 16: ring(...misses, bucket(2, { tx: 1, rx: 1 })) }), state));
  assert.match(s?.narrative ?? '', /, in 4 separate half-hours\./, 'missed half-hours, not every half-hour with a send');
  const named = raises(ring(bucket(4, { tx: 4, to: 2 }), bucket(3, { tx: 4, to: 2 }), bucket(2, { tx: 4, to: 2 }), bucket(1, { tx: 4, to: 2 })),
    { nodes: [node(1), node(16, { name: 'Hall Dimmer' })] });
  assert.match(named?.narrative ?? '', /^Hall Dimmer acknowledged/);
});

test('missed-replies: the evidence percentage rounds a half up (review: 23 of 40 read 57 %)', () => {
  const s = raises(ring(bucket(1, { tx: 10, to: 6 }), bucket(2, { tx: 10, to: 6 }), bucket(3, { tx: 10, to: 6 }), bucket(4, { tx: 10, to: 5 })));
  assert.ok(s);
  assert.equal(s.evidence[0].value, '23 of 40 acknowledged sends (58%)');
  assert.match(s.narrative ?? '', /\(58%\)/);
});

test('missed-replies: the evidence percentage never rounds into a claim — a share with a miss is never "0%", one with an answered send never "100%" (review)', () => {
  // Plain rounding printed "1 of 286 acknowledged sends (0%)" on a held card
  // and "199 of 200 … (100%)" beside "1 command from it reached the controller".
  const held = mr(detectSymptoms(input(T, { 16: ring(bucket(0, { tx: 4, rx: 4 }), bucket(1, { tx: 6, to: 1, rx: 5 }),
    ...Array.from({ length: 46 }, (_, i) => bucket(i + 2, { tx: 6, rx: 6 }))) }), new Map([[KEY, matured()]])));
  assert.equal(held?.evidence[0].value, '1 of 286 acknowledged sends (<1%)', 'held on its newest half-hour\'s own share');
  assert.match(held?.narrative ?? '', /did not come in time \(<1%\)/);
  const fresh = raises(ring(...Array.from({ length: 33 }, (_, i) => bucket(i + 1, { tx: 6, to: 6 })), bucket(34, { tx: 2, to: 1, rx: 1 })));
  assert.equal(fresh?.evidence[0].value, '199 of 200 acknowledged sends (>99%)');
  assert.match(fresh?.narrative ?? '', /did not come in time \(>99%\)/);
  // Every one missed is still "100%", and a share that rounds inside the ends is a number.
  const all = raises(ring(...Array.from({ length: 4 }, (_, i) => bucket(i + 1, { tx: 50, to: 50 }))));
  assert.equal(all?.evidence[0].value, '200 of 200 acknowledged sends (100%)');
  const near = raises(ring(...Array.from({ length: 4 }, (_, i) => bucket(i + 1, { tx: 50, to: 50 })), bucket(5, { tx: 1, rx: 1 }), bucket(6, { tx: 1, rx: 1 })));
  assert.equal(near?.evidence[0].value, '200 of 202 acknowledged sends (99%)', 'rounds to 99: a number, not ">99"');
});

test('missed-replies window: the gate counts half-hours with a send or a miss, so a timeout booked after its send does not blind it (review)', () => {
  // A burst of four reads, three timed out at once, the fourth's timeout
  // booked in the next half-hour; one earlier read missed.
  const split = ring(bucket(4, { tx: 1, to: 1 }), bucket(1, { tx: 4, to: 3, rx: 1 }), bucket(0, { to: 1 }));
  assert.equal(missedReplyWindow(split, T)?.activeBuckets, 3);
  assert.ok(raises(split), 'raised');
  // Three sends, four timeouts: the floor reads the larger.
  const floor = ring(bucket(4, { tx: 1, to: 1 }), bucket(2, { tx: 1, to: 1 }), bucket(1, { tx: 1, to: 1 }), bucket(0, { to: 1 }));
  assert.ok(missedReplyWindow(floor, T), 'judged');
  const s = raises(floor);
  assert.ok(s, 'raised');
  assert.equal(s.evidence[0].value, '4 of 4 acknowledged sends (100%)');
});

test('missed-replies: a half-hour that books more timeouts than sends counts as one fully missed half-hour', () => {
  const answered = [1, 2, 4, 5, 6, 7].map((k) => bucket(k, { tx: 1, rx: 1 }));
  const state: SymptomState = new Map([[KEY, matured()]]);
  assert.equal(mr(detectSymptoms(input(T, { 16: ring(bucket(3, { tx: 1, to: 3 }), ...answered) }), state)), undefined, '1 of 7 judged: cleared');
});

test('missed-replies: the hold share counts the half-hours that gave a verdict, so Set-only half-hours do not dilute it (review)', () => {
  // Every read missed, and an automation's Sets (acknowledged, no reply
  // expected) in half-hours of their own: 3 of 30 sends, 3 of 3 judged.
  const reads = [bucket(8, { tx: 1, to: 1 }), bucket(6, { tx: 1, to: 1 }), bucket(4, { tx: 1, to: 1 })];
  const sets = [bucket(7, { tx: 9 }), bucket(5, { tx: 9 }), bucket(3, { tx: 9 })];
  const judge = (rest: CoarseBucket[]) => {
    const state: SymptomState = new Map([[KEY, matured()]]);
    return mr(detectSymptoms(input(T, { 16: ring(...reads, ...sets, ...rest) }), state));
  };
  const kept = judge([]);
  assert.ok(kept, '3 of 30 sent, 3 of 3 judged: kept');
  assert.equal(kept.evidence[0].value, '3 of 30 acknowledged sends (10%)', 'fixture guard: under the line over all sends');
  assert.ok(judge([bucket(2, { tx: 1, rx: 1 })]), 'an answered half-hour after it: 3 of 4 judged, still kept');
  // Sets in the same half-hours as the reads do count (documented limit).
  const mixed = [bucket(8, { tx: 10, to: 1 }), bucket(6, { tx: 10, to: 1 }), bucket(4, { tx: 10, to: 1 })];
  const state: SymptomState = new Map([[KEY, matured()]]);
  assert.equal(mr(detectSymptoms(input(T, { 16: ring(...mixed) }), state)), undefined, '3 of 30 in judged half-hours: cleared');
});

test('missed-replies: a busy node that misses one reply in twenty is not held because every half-hour books a miss (review)', () => {
  // Raised on a bad day, then the device mostly answers: 1 timeout among 20
  // sends in every half-hour, so no half-hour is ever "answered".
  const state: SymptomState = new Map([[KEY, matured()]]);
  const busy = Array.from({ length: 46 }, (_, k) => bucket(k + 1, { tx: 20, rx: 19, to: 1 }));
  assert.equal(mr(detectSymptoms(input(T, { 16: busy }), state)), undefined, '5 % of the judged sends: cleared');
  const state2: SymptomState = new Map([[KEY, matured()]]);
  const worse = Array.from({ length: 46 }, (_, k) => bucket(k + 1, { tx: 6, rx: 5, to: 1 }));
  assert.ok(mr(detectSymptoms(input(T, { 16: worse }), state2)), '1 in 6 (17 %): held');
});

test('missed-replies: a raised one with sends but no judged half-hour and no miss in the day clears (no 0 of 0 hold)', () => {
  const state: SymptomState = new Map([[KEY, matured()]]);
  assert.equal(mr(detectSymptoms(input(T, { 16: ring(bucket(5, { tx: 3 }), bucket(3, { tx: 3 })) }), state)), undefined);
});

test('missed-replies: the detector tells the caller which nodes it judged this tick', () => {
  const rated = (coarse: CoarseBucket[], state: SymptomState, over: Partial<NodeSnapshot> = {}) => {
    const ids: number[] = [];
    detectSymptoms({ ...input(T, { 16: coarse }, { nodes: [node(1), node(16, over)] }), missedReplyRated: (id) => { ids.push(id); } }, state);
    return ids;
  };
  const thin = ring(bucket(3, { tx: 1, to: 1 }), bucket(2, { tx: 1, to: 1 }), bucket(1, { tx: 1, to: 1 }));
  assert.deepEqual(rated(node16(), new Map()), [16], 'a window that can hold a raise');
  const healthy = ring(...[8, 7, 6, 5, 4, 3, 2, 1].map((k) => bucket(k, { tx: 2, rx: 1 })));
  assert.deepEqual(rated(healthy, new Map()), [16], 'judged, healthy, nothing raised: still rated (review: not only a breach)');
  assert.deepEqual(rated(thin, new Map()), [], 'thin, not raised: not judged');
  assert.deepEqual(rated(thin, new Map([[KEY, matured()]])), [16], 'thin, raised: judged on the scan');
  assert.deepEqual(rated(node16(), new Map([[KEY, matured()]]), { status: NodeStatus.Dead }), [], 'Dead: not judged');
});

test('missed-replies: a timeout booked after its send has left the day is counted as sent (review: "4 of 3")', () => {
  // The send landed in the last seconds of a half-hour that is now 24 h old;
  // its timeout was booked in the next one, still in the window.
  const coarse = ring(bucket(47, { to: 1 }), bucket(30, { tx: 1, to: 1 }), bucket(15, { tx: 1, to: 1 }), bucket(2, { tx: 1, to: 1 }));
  const state: SymptomState = new Map([[KEY, matured()]]);
  const s = mr(detectSymptoms(input(T, { 16: coarse }), state));
  assert.ok(s);
  assert.equal(s.evidence[0].value, '4 of 4 acknowledged sends (100%)');
  assert.match(s.narrative, /acknowledged 4 of the controller's transmissions/);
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

test('missed-replies: after the clock steps back, a raised one is held, then shown again with its first since (review: it was withdrawn)', () => {
  const since = T - 6 * MIN;
  const state: SymptomState = new Map([[KEY, { since, lastSeen: T - 10_000, hits: 40, raised: true as const }]]);
  const coarse = ring(...node16(), bucket(0, { tx: 1 })); // the open bucket began at B0, 16 min 40 s before T
  const behind = T - 40 * MIN;
  assert.ok(behind < B0, 'fixture guard: the clock is behind the open bucket');
  assert.equal(mr(detectSymptoms(input(behind, { 16: coarse }), state)), undefined, 'cannot judge: held');
  assert.deepEqual(heldSymptoms(state).map((h) => h.key), [KEY]);
  assert.equal(armingNodes(state, behind).has(16), false, 'last judged after "now": out of the quarantine');
  const back = B0 + 30_000;
  assert.ok(back < since + DWELL_MS, 'fixture guard: judged again before since + the dwell');
  for (const at of [back, back + 10_000]) {
    const s = mr(detectSymptoms(input(at, { 16: coarse }), state));
    assert.ok(s, `${at - back} ms after: shown, not withdrawn`);
    assert.equal(s.sinceMs, since);
  }
  assert.deepEqual(heldSymptoms(state), []);
  assert.equal(armingNodes(state, back + 10_000).has(16), true, 'judged now: in the quarantine');
  detectSymptoms(input(back + 20_000, {}), state);
  assert.deepEqual(heldSymptoms(state).map((h) => h.key), [KEY], 'unjudged again: still a raised one, held');
  // A day unjudged: it goes, reported withdrawn, though its clocks read under
  // the dwell — maturity is the raised flag (v0.82.0 review).
  assert.ok(state.get(KEY)!.lastSeen - since < DWELL_MS, 'fixture guard: its clocks read under the dwell');
  const told: string[] = [];
  detectSymptoms({ ...input(back + 10_000 + DAY + 1, {}), heldExpired: (k) => { told.push(k); } }, state);
  assert.equal(state.has(KEY), false, 'fixture guard: gone');
  assert.deepEqual(told, [KEY], 'withdrawn, not cleared');
});

test('missed-replies: cannot judge — a raised one is held for 24 h after it was last judged; an arming one goes after the dwell', () => {
  const L = T - 10_000;
  let told: string[] = [];
  const at = (now: number, seed: { since: number; lastSeen: number; hits: number }) => {
    const state: SymptomState = new Map([[KEY, { ...seed }]]);
    told = [];
    detectSymptoms({ ...input(now, {}), heldExpired: (k) => { told.push(k); } }, state);
    return state;
  };
  const kept = at(L + DAY, matured());
  assert.equal(kept.has(KEY), true, 'kept through 24 h');
  assert.deepEqual(heldSymptoms(kept).map((h) => h.key), [KEY]);
  assert.deepEqual(told, [], 'nothing withdrawn while kept');
  assert.equal(at(L + DAY + 1, matured()).has(KEY), false, 'gone after');
  assert.deepEqual(told, [KEY], 'and reported withdrawn, so the Log does not call it cleared (review)');
  const arming = { since: T - 60_000, lastSeen: L, hits: 2 };
  const a = at(L + DWELL_MS, arming);
  assert.equal(a.has(KEY), true, 'arming kept through the dwell');
  assert.deepEqual(heldSymptoms(a), [], 'an arming entry is never held');
  assert.equal(at(L + DWELL_MS + 1, arming).has(KEY), false, 'arming gone after the dwell');
  assert.deepEqual(told, [], 'an arming one was never logged: nothing to withdraw');
  assert.equal(at(L + DAY + 1, arming).has(KEY), false, 'fixture guard: an arming one first seen a day unjudged');
  assert.deepEqual(told, [], 'is not withdrawn either');
});

test('missed-replies: returning from a hold keeps the original since and clears the hold', () => {
  const state: SymptomState = new Map([[KEY, { since: T - 7_200_000, lastSeen: T - 3_600_000, hits: 300, held: true as const, raised: true as const }]]);
  const s = mr(detectSymptoms(input(T, { 16: node16() }), state));
  assert.ok(s);
  assert.equal(s.sinceMs, T - 7_200_000);
  assert.deepEqual(heldSymptoms(state), []);
});

test('missed-replies: a held entry leaves the quarantine once no tick has judged it for a dwell', () => {
  const state: SymptomState = new Map([[KEY, { since: T - 7_200_000, lastSeen: T - 3_600_000, hits: 300, held: true as const, raised: true as const }]]);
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
  // Each node sent in the last 10 minutes, under the 20 sends the return-path
  // detectors need: all 8 are ACTIVE, so a missed-replies node counted as
  // degrading would reach the mesh threshold (review: with no recent samples
  // no node was active and this could not fail).
  const thin = (now: number) => (): EvidenceSample[] => Array.from({ length: 5 }, (_, i) => ({
    t: now - (i + 1) * MIN, dTx: 1, dTimeout: 0, dDropTx: 0, dRx: 1, dFlaps: 0, dRouteChanges: 0, dS2Resync: null,
    fresh: true, rtt: null, rssi: null, rateKbps: null, routeKey: null, status: NodeStatus.Alive, lastSeen: null,
    isListening: true, isFrequentListening: false,
  }));
  const state: SymptomState = new Map();
  detectSymptoms(input(T, coarse, { nodes, recent: thin(T) }), state);
  const out = detectSymptoms(input(T + DWELL_MS, coarse, { nodes, recent: thin(T + DWELL_MS) }), state);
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


// ── boundaries pinned on one side only (round 16) ────────────────────────────

// The store writes a bucket for every half-hour a node is sampled in, so a
// real ring has empty and receive-only half-hours between the judged ones.
const empty = (k: number) => bucket(k, {});
const dense = (sparse: CoarseBucket[], from: number, to: number, mk: (k: number) => CoarseBucket = empty) => {
  const have = new Set(sparse.map((b) => b.t0));
  const extra: CoarseBucket[] = [];
  for (let k = from; k <= to; k++) { const b = mk(k); if (!have.has(b.t0)) extra.push(b); }
  return ring(...sparse, ...extra);
};

test('missed-replies: a half-hour with no verdict neither ends nor extends a run (review)', () => {
  const s = raises(dense(node16(), 0, 36));
  assert.ok(s, 'node 16 with its empty half-hours, as the store writes them, raises');
  assert.match(s.evidence[1].value, /; newest 18 in a row$/, 'the empty half-hours between its misses are skipped');
  // Neither ends nor extends: the run stays the 18 misses, never 36.
  for (const [mk, what] of [[(k: number) => bucket(k, { tx: 1 }), 'a Set'], [(k: number) => bucket(k, { rx: 2 }), 'only received commands']] as const) {
    const g = raises(dense(node16(), 2, 36, mk));
    assert.ok(g, `and with ${what} (no verdict) in each`);
    assert.match(g.evidence[1].value, /^18; newest 18 in a row$/, `${what} in each half-hour is no verdict`);
  }
  // The answered run: hourly reads answered since the last miss 8 h ago clear a raised one.
  const misses = [bucket(22, { tx: 2, to: 2 }), bucket(20, { tx: 2, to: 2 }), bucket(18, { tx: 2, to: 2 })];
  const answered = [14, 12, 10, 8, 6, 4, 2].map((k) => bucket(k, { tx: 1, rx: 1 }));
  const state: SymptomState = new Map([[KEY, matured()]]);
  assert.equal(mr(detectSymptoms(input(T, { 16: dense(ring(...misses, ...answered), 0, 23) }), state)), undefined);
  assert.equal(state.has(KEY), false, 'cleared on the answered run');
  // The heavy run: after an answered day, every hourly read misses.
  const day = Array.from({ length: 30 }, (_, i) => bucket(6 + i, { tx: 1, rx: 1 }));
  const heavy = ring(...day, bucket(5, { tx: 4, to: 4 }), empty(4), bucket(3, { tx: 4, to: 4 }), empty(2), bucket(1, { tx: 4, to: 4 }), empty(0));
  const w = missedReplyWindow(heavy, T);
  assert.ok(w && w.missShareSum < 0.15 * w.judgedBuckets, 'fixture guard: the average alone does not raise');
  assert.ok(raises(heavy), 'the heavy run spans the empty half-hours');
});

test('missed-replies: the heavy line just under 50 % (review: 46-49 % passed)', () => {
  const day = Array.from({ length: 24 }, (_, i) => bucket(13 + i, { tx: 1, rx: 1 }));
  const pair = (o: { tx: number; to: number }) => ring(...day, bucket(12, o), bucket(6, o), bucket(0, { tx: 6, to: 6 }));
  for (const o of [{ tx: 13, to: 6 }, { tx: 51, to: 25 }]) {
    const w = missedReplyWindow(pair(o), T);
    assert.ok(w && w.timeouts >= 0.25 * w.tx && w.missShareSum < 0.15 * w.judgedBuckets && w.missedInARow === w.missedBuckets, 'fixture guard: only the heavy line decides');
    assert.equal(raises(pair(o)), undefined, `${o.to} of ${o.tx} in each half-hour is not heavy`);
  }
});

test('missed-replies: the raise rate just under 25 % (review: 24 % passed)', () => {
  const shape = (answered: number) => ring(bucket(20, { tx: answered, rx: answered }), bucket(3, { tx: 2, to: 2 }), bucket(2, { tx: 2, to: 2 }), bucket(1, { tx: 3, to: 3 }));
  assert.equal(raises(shape(22)), undefined, '7 of 29 (24.1 %)');
  assert.ok(raises(shape(21)), '7 of 28 (25 %)');
});

test('missed-replies: the open half-hour is not part of a heavy pair until it closes, to the ms (review)', () => {
  const shape = ring(...Array.from({ length: 13 }, (_, i) => bucket(3 + i, { tx: 1, rx: 1 })), bucket(2, { tx: 4, to: 1 }), bucket(1, { tx: 4, to: 4 }), bucket(0, { tx: 1, to: 1 }));
  const armed = (now: number): SymptomState => new Map([[KEY, { since: now - DWELL_MS, lastSeen: now - 10_000, hits: 30 }]]);
  for (const early of [1, 300_000]) {
    const now = B0 + H - early;
    assert.equal(mr(detectSymptoms(input(now, { 16: shape }), armed(now))), undefined, `${early} ms before it closes: one lost send is not a heavy half-hour`);
  }
  assert.ok(mr(detectSymptoms(input(B0 + H, { 16: shape }), armed(B0 + H))), 'at the close it counts');
});

test('missed-replies: an entry last judged 1 ms after now is out of the quarantine (review)', () => {
  const at = (lastSeen: number) => armingNodes(new Map([[KEY, { since: T - 2 * H, lastSeen, hits: 3, raised: true as const }]]), T).has(16);
  assert.equal(at(T + 1), false, '1 ms behind');
  assert.equal(at(T), true, 'judged now');
});

// ── review round 27: one fixture per rule an added condition would bend ─────
// Each sits where a plausible extra condition on a rule (an `&& X` or `|| X`)
// changes the verdict while every older fixture still passes.

const answeredRun = (from: number, to: number, c = { tx: 1, rx: 1 }) => Array.from({ length: to - from + 1 }, (_, i) => bucket(from + i, c));
const shownRaised = (coarse: CoarseBucket[], over: Partial<NodeSnapshot> = {}, now = T) => {
  const state: SymptomState = new Map([[KEY, { ...matured(), lastSeen: now - 10_000 }]]);
  return { s: mr(detectSymptoms(input(now, { 16: coarse }, { nodes: [node(1), node(16, over)] }), state)), state };
};

test('missed-replies: a bucket dated after now stops the read though it holds no send (review)', () => {
  // A quiet node's open bucket usually holds nothing when the clock steps back.
  const future = { ...bucket(0, {}), t0: B0 + H };
  assert.equal(missedReplyScan(ring(...node16(), future), T), null);
  const { s, state } = shownRaised(ring(...node16(), future));
  assert.equal(s, undefined, 'held, not shown');
  assert.deepEqual(heldSymptoms(state).map((h) => h.key), [KEY]);
});

test('missed-replies window: a bucket exactly 24 h old is out, a timeout in it included (review)', () => {
  const base = [bucket(3, { tx: 4 }), bucket(2, { tx: 4 }), bucket(1, { tx: 4 })];
  assert.equal(missedReplyWindow(ring({ ...bucket(0, { to: 1 }), t0: T - DAY }, ...base), T)?.timeouts, 0, 'a timeout-only bucket at the edge');
  assert.equal(missedReplyWindow(ring({ ...bucket(0, { tx: 1, to: 1 }), t0: T - DAY }, ...base), T)?.timeouts, 0, 'a missed bucket at the edge');
});

test('missed-replies window: dropped sends change no half-hour\'s verdict (review)', () => {
  const drop = (b: CoarseBucket, n: number): CoarseBucket => ({ ...b, dDropTx: n });
  const w = missedReplyWindow(ring(drop(bucket(5, { tx: 2, to: 1 }), 1), bucket(4, { tx: 1, to: 1 }), bucket(3, { tx: 1, to: 1 }),
    drop(bucket(2, {}), 3), drop(bucket(1, { tx: 1, rx: 1 }), 1)), T);
  assert.ok(w);
  assert.deepEqual([w.activeBuckets, w.missedBuckets, w.answeredInARow], [4, 3, 1], 'active, missed, answered in a row');
});

test('missed-replies window: the newest miss is the half-hour that booked the timeout, one with no send included (review)', () => {
  const shape = ring(bucket(9, { tx: 1, to: 1 }), bucket(8, { tx: 1, to: 1 }), bucket(7, { tx: 1, to: 1 }), bucket(1, { tx: 1 }), bucket(0, { to: 1 }));
  assert.equal(missedReplyWindow(shape, T)?.newestMissAt, B0);
  assert.ok(raises(shape), 'recent by the half-hour that booked it');
});

test('missed-replies: the evidence clear dates from the newest ANSWERED half-hour (review)', () => {
  const misses = [bucket(14, { tx: 4, to: 2 }), bucket(13, { tx: 4, to: 2 }), bucket(12, { tx: 4, to: 2 })];
  const NOW = B0 + H + PROBE_ANSWER_SPAN_MS;
  const at = (t0: number, c: { tx?: number; rx?: number }): CoarseBucket => ({ ...bucket(0, c), t0 });
  const judge = (rest: CoarseBucket[]) => {
    const state: SymptomState = new Map([[KEY, { ...matured(), lastSeen: NOW - 10_000 }]]);
    return mr(detectSymptoms(input(NOW, { 16: ring(...misses, ...rest) }), state));
  };
  assert.ok(judge([at(B0 - 4 * H, { tx: 1, rx: 1 }), at(B0 - 3 * H, { tx: 1, rx: 1 }), at(B0 - 2 * H, { tx: 1, rx: 1 }), at(B0, { tx: 2 })]),
    'three answered within 5 h, then a Set-only half-hour 6 h on: kept');
  assert.equal(judge([at(B0 - 2 * H, { tx: 1, rx: 1 }), at(B0 - H, { tx: 1, rx: 1 }), at(B0, { tx: 2, rx: 1 })]), undefined,
    'three answered, the newest (2 sends, 1 received) begun 6 h on: cleared');
});

test('missed-replies: a half-hour that books only a carried timeout is a missed verdict (review)', () => {
  const shape = ring(bucket(6, { tx: 1, to: 1 }), bucket(5, { tx: 1, to: 1 }), bucket(2, { tx: 1, rx: 1 }), bucket(1, { tx: 2, to: 1 }), bucket(0, { to: 1 }));
  assert.equal(missedReplyWindow(shape, T)?.missedInARow, 2);
  assert.ok(raises(shape));
});

test('missed-replies: a closed half-hour holding only a carried timeout counts in the heavy pair (review)', () => {
  const shape = ring(...answeredRun(4, 21), bucket(3, { tx: 4, to: 1, rx: 3 }), bucket(2, { tx: 6, to: 6 }), bucket(1, { to: 1 }), bucket(0, { tx: 1, to: 1 }));
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.heavyInARow === 2 && w.missShareSum < 0.15 * w.judgedBuckets && w.timeouts >= 0.25 * w.tx, 'fixture guard');
  assert.ok(raises(shape));
});

test('missed-replies: the evidence row counts every answered half-hour of the newest run, past 3 (review)', () => {
  const { s } = shownRaised(ring(bucket(8, { tx: 4, to: 4 }), bucket(7, { tx: 4, to: 4 }), bucket(6, { tx: 4, to: 4 }), ...answeredRun(2, 5)));
  assert.equal(s?.evidence[1].value, '3; the newest 4 answered');
});

test('missed-replies rated: a node not raised is rated exactly when its window can hold a raise and some half-hour gave a verdict (review)', () => {
  // A raised one is rated on any half-hour that gave a verdict (the scan); see 'thin, raised' above.
  const rated = (coarse: CoarseBucket[], over: Partial<NodeSnapshot> = {}) => {
    const ids: number[] = [];
    detectSymptoms({ ...input(T, { 16: coarse }, { nodes: [node(1), node(16, over)] }), missedReplyRated: (id) => { ids.push(id); } }, new Map());
    return ids;
  };
  // Sends that owe no reply, Sets or the sweep's NoOp pings of a node with no
  // value to read, judge nothing: v0.81.0 counted such a node unmeasured.
  assert.deepEqual(rated(ring(bucket(3, { tx: 2 }), bucket(2, { tx: 2 }), bucket(1, { tx: 2 }))), [], 'Set-only sends, 6 in 3 half-hours: not rated');
  assert.deepEqual(rated(ring(bucket(3, { tx: 2 }), bucket(2, { tx: 2, rx: 2 }), bucket(1, { tx: 2 }))), [16], 'one half-hour answered: rated');
  assert.deepEqual(rated(ring(bucket(3, { tx: 2 }), bucket(2, { tx: 2, to: 1 }), bucket(1, { tx: 2 }))), [16], 'one half-hour missed: rated');
  const thin = ring(bucket(3, { tx: 1, to: 1 }), bucket(2, { tx: 1, to: 1, rx: 2 }), bucket(1, { tx: 1, to: 1 }));
  assert.deepEqual(rated(thin), [], 'thin, with received commands: not rated');
  assert.deepEqual(rated(thin, { isLongRange: true }), [], 'thin, Long-Range: not rated');
  const state: SymptomState = new Map([[KEY, matured()]]);
  // No reply came back in it, so it is no evidence that they do: held, as with
  // no sends at all, and withdrawn a day after it was last judged.
  const expired: string[] = [];
  const at = (now: number, coarse: CoarseBucket[]) => detectSymptoms({ ...input(now, { 16: coarse }), heldExpired: (k) => { expired.push(k); } }, state);
  assert.equal(mr(at(T, ring(bucket(5, { tx: 3 }), bucket(3, { tx: 3 })))), undefined, 'raised, Set-only sends, no miss: not shown');
  const e = state.get(KEY);
  assert.deepEqual([e?.raised, e?.held, expired], [true, true, []], 'held, not cleared');
  at(e!.lastSeen + 24 * 3_600_000 + 1, ring());
  assert.deepEqual([state.has(KEY), expired], [false, [KEY]], 'withdrawn, not cleared');
});

test('missed-replies eligibility: Unknown status and a failed interview blind neither the raise nor a raised one (review)', () => {
  assert.ok(raises(node16(), { nodes: [node(1), node(16, { status: NodeStatus.Unknown })] }), 'Unknown: raised');
  const thin = ring(bucket(3, { tx: 1, to: 1 }), bucket(2, { tx: 1, to: 1 }), bucket(1, { tx: 1, to: 1 }));
  assert.ok(shownRaised(thin, { status: NodeStatus.Unknown }).s, 'raised, Unknown, thin: shown');
  assert.ok(shownRaised(thin, { ready: false }).s, 'raised, interview failed, thin: shown');
});

test('missed-replies eligibility: listening decides, not routing; a sleeper never does, Long-Range or Awake (review)', () => {
  const withNode = (over: Partial<NodeSnapshot>) => raises(node16(), { nodes: [node(1), node(16, over)] });
  assert.ok(withNode({ isLongRange: true, isRouting: false }), 'Long-Range, not routing: raised');
  assert.equal(withNode({ isLongRange: true, isListening: false }), undefined, 'Long-Range sleeper');
  assert.equal(withNode({ isListening: false, status: NodeStatus.Awake }), undefined, 'sleeper read Awake');
});

test('missed-replies: the recency allowance at a 1 h and a 6 h sweep (review)', () => {
  const NOW = B0 + 20 * H + 5 * MIN;
  const shape = (newest: number) => ring(...[3, 2, 1, 0].map((k) => ({ ...bucket(0, { tx: 4, to: 2 }), t0: newest - k * H })));
  const at = (gap: number, sweepMs: number) => mr(detectSymptoms(input(NOW, { 16: shape(NOW - gap) }, { sweepMs }), seededArming(NOW)));
  assert.ok(at(3 * 3_600_000 - 1, 3_600_000), '1 h sweep: the 3 h floor, not the sweep plus an hour');
  assert.ok(at(7 * 3_600_000 - 1, 6 * 3_600_000), '6 h sweep: 7 h, past the 6 h of the evidence clear');
});

test('missed-replies: a heavy pair still needs the fourth timeout (review)', () => {
  const shape = ring(...answeredRun(4, 9), bucket(2, { tx: 1, to: 1 }), bucket(1, { tx: 1, to: 1 }), bucket(0, { tx: 1, to: 1 }));
  assert.equal(missedReplyWindow(shape, T)?.heavyInARow, 2, 'fixture guard');
  assert.equal(raises(shape), undefined);
});

test('missed-replies: the misses must span 3 half-hours however many there are (review)', () => {
  assert.equal(raises(ring(bucket(3, { tx: 4, rx: 1 }), bucket(2, { tx: 4, to: 4 }), bucket(1, { tx: 4, to: 4 }))), undefined, '8 timeouts in 2 half-hours');
});

test('missed-replies: the newest two judged half-hours must miss, however heavily the day missed (review)', () => {
  assert.equal(raises(ring(bucket(5, { tx: 4, to: 4 }), bucket(4, { tx: 4, to: 4 }), bucket(3, { tx: 4, to: 4 }), bucket(2, { tx: 1, rx: 1 }))), undefined, 'the newest answered');
  assert.equal(raises(ring(bucket(5, { tx: 4, to: 2 }), bucket(4, { tx: 4, to: 2 }), bucket(3, { tx: 4, to: 2 }), bucket(2, { tx: 4, rx: 1 }), bucket(1, { tx: 1, to: 1 }))), undefined,
    'a lone newest miss, fully missed');
});

test('missed-replies: three heavy half-hours after a stray miss wait for the average (review)', () => {
  const shape = ring(bucket(40, { tx: 1, to: 1 }), ...answeredRun(13, 36), bucket(12, { tx: 6, to: 6 }), bucket(6, { tx: 6, to: 6 }), bucket(1, { tx: 6, to: 6 }));
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.heavyInARow === 3 && w.missedInARow === 3 && w.missedBuckets === 4 && w.missShareSum < 0.15 * w.judgedBuckets, 'fixture guard');
  assert.equal(raises(shape), undefined);
});

test('missed-replies: a heavy pair raises with two light misses older in the same run (review)', () => {
  const shape = ring(...answeredRun(14, 33), bucket(12, { tx: 6, to: 2, rx: 4 }), bucket(9, { tx: 6, to: 2, rx: 4 }), bucket(6, { tx: 6, to: 6 }), bucket(3, { tx: 6, to: 6 }));
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.heavyInARow === 2 && w.missedInARow === 4 && w.missedBuckets === 4 && w.missShareSum < 0.15 * w.judgedBuckets, 'fixture guard');
  assert.ok(raises(shape));
});

test('missed-replies: a heavy pair needs no answered half-hour and no received command (review)', () => {
  const light = Array.from({ length: 18 }, (_, i) => bucket(3 + i, { tx: 20, to: 1 }));
  const shape = ring(...light, bucket(2, { tx: 50, to: 50 }), bucket(1, { tx: 50, to: 50 }));
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.rx === 0 && w.newestAnsweredAt == null && w.heavyInARow === 2 && w.missShareSum < 0.15 * w.judgedBuckets && w.timeouts >= 0.25 * w.tx, 'fixture guard');
  assert.ok(raises(shape));
});

test('missed-replies: the evidence clear: six answered within 6 h keep it; an answered half-hour before the misses does not (review)', () => {
  const misses = [bucket(14, { tx: 4, to: 4 }), bucket(13, { tx: 4, to: 4 }), bucket(12, { tx: 4, to: 4 })];
  assert.ok(shownRaised(ring(...misses, ...answeredRun(6, 11))).s, 'six answered, the newest 3 h after the miss: kept');
  const late = ring(bucket(40, { tx: 1, rx: 1 }), bucket(30, { tx: 4, to: 4 }), bucket(29, { tx: 4, to: 4 }), bucket(28, { tx: 4, to: 4 }), ...answeredRun(14, 16));
  assert.equal(shownRaised(late).s, undefined, 'three answered, 7 h on, an answered half-hour before the misses: cleared');
});

test('missed-replies: the newest judged half-hour\'s own share holds it, an answered half-hour just before (review)', () => {
  const { s } = shownRaised(ring(...answeredRun(4, 15), bucket(2, { tx: 1, to: 1 }), bucket(1, { tx: 1, rx: 1 }), bucket(0, { tx: 1, to: 1 })));
  assert.ok(s, '2 of 15 judged, the newest missed: kept');
});

test('missed-replies: a held raised one stays held on every unjudged tick for 24 h after it was last judged, then goes (review)', () => {
  const state: SymptomState = new Map([[KEY, matured()]]);
  const L = T - 10_000;
  for (const at of [T, T + 60_000, L + DAY]) {
    detectSymptoms(input(at, {}), state);
    assert.deepEqual(heldSymptoms(state).map((h) => h.key), [KEY], `held at +${at - L} ms`);
  }
  detectSymptoms(input(L + DAY + 1, {}), state);
  assert.equal(state.has(KEY), false, 'gone 1 ms after');
});

test('missed-replies: a raised one back from a hold, or behind its dwell after the clock stepped back, is judged by the hold rule (review)', () => {
  const stale = ring(bucket(12, { tx: 4, to: 2 }), bucket(11, { tx: 4, to: 2 }), bucket(10, { tx: 4, to: 2 }), bucket(9, { tx: 4, to: 2 }), bucket(8, { tx: 4, to: 2 }));
  const held: SymptomState = new Map([[KEY, { since: T - 7_200_000, lastSeen: T - 3_600_000, hits: 300, held: true as const, raised: true as const }]]);
  assert.equal(mr(detectSymptoms(input(T, { 16: stale }), held))?.sinceMs, T - 7_200_000, 'back from a hold on a stale window: shown');
  const since = T - 6 * MIN;
  const back = B0 + 30_000;
  const stepped: SymptomState = new Map([[KEY, { since, lastSeen: T - 10_000, hits: 40, raised: true as const }]]);
  assert.equal(mr(detectSymptoms(input(back, { 16: stale }), stepped))?.sinceMs, since, 'clock behind since + the dwell, stale window: shown');
});

test('missed-replies narrative: it counts timeouts and missed half-hours, not sends or the run (review)', () => {
  const a = shownRaised(ring(bucket(8, { tx: 4, to: 2 }), bucket(7, { tx: 4, to: 2 }), bucket(6, { tx: 4, to: 2 }), bucket(5, { tx: 1, rx: 1 }), bucket(4, { tx: 1, to: 1 }))).s;
  assert.match(a?.narrative ?? '', /, in 4 separate half-hours\./);
  const b = shownRaised(ring(bucket(47, { to: 1 }), bucket(2, { tx: 1, to: 1 }))).s;
  assert.match(b?.narrative ?? '', /but 2 times the reply/);
});

test('missed-replies: every judged entry is in the quarantine, arming, first-tick or day-old (review)', () => {
  const arm = (e: { since: number; lastSeen: number; hits: number; raised?: true }) => armingNodes(new Map([[KEY, e]]), T).has(16);
  assert.equal(arm({ since: T, lastSeen: T, hits: 1 }), true, 'first tick');
  assert.equal(arm({ since: T - 60_000, lastSeen: T - 10_000, hits: 2 }), true, 'arming');
  assert.equal(arm({ since: T - 2 * DAY, lastSeen: T - 10_000, hits: 9999, raised: true }), true, 'raised two days ago');
  assert.equal(arm({ since: T - 60_000, lastSeen: T + 1, hits: 2 }), false, 'arming, last judged after now');
});

test('missed-replies: fewer sends than timeouts raise once the timeouts are 4 (review)', () => {
  const shape = ring(bucket(47, { to: 2 }), bucket(3, { tx: 2, to: 1 }), bucket(2, { to: 1 }));
  const w = missedReplyWindow(shape, T);
  assert.ok(w && w.tx === 2 && w.timeouts === 4, 'fixture guard');
  assert.ok(raises(shape));
});

// ── review round 28: the operand each rule reads ─────────────────────────────
// Each fixture tells a rule's operand from a sibling that agrees with it on
// every older fixture (judged vs active half-hours, timeouts vs missed
// half-hours, the missed run vs the heavy run, received commands vs timeouts).

test('missed-replies: the raise average is over judged half-hours, so Set-only half-hours do not dilute it (review)', () => {
  const shape = ring(bucket(3, { tx: 3, to: 2 }), bucket(2, { tx: 3, to: 1 }), bucket(1, { tx: 3, to: 1 }),
    ...[4, 5, 6, 7, 8, 9].map((k) => bucket(k, { tx: 1 })));
  const w = missedReplyWindow(shape, T);
  assert.deepEqual(w && { tx: w.tx, to: w.timeouts, judged: w.judgedBuckets, active: w.activeBuckets, heavy: w.heavyInARow },
    { tx: 15, to: 4, judged: 3, active: 9, heavy: 0 }, 'fixture guard');
  assert.ok(raises(shape), '1.33 missed per 3 judged half-hours (44 %): over the line; per active half-hour it would be 14.8 %');
});

test('missed-replies: the hold average is over judged half-hours, so 17 Set-only half-hours do not dilute it (review)', () => {
  const coarse = ring(...[7, 5, 3].map((k) => bucket(k, { tx: 1, to: 1 })), ...Array.from({ length: 17 }, (_, i) => bucket(8 + i, { tx: 1 })), bucket(1, { tx: 1, rx: 1 }));
  const w = missedReplyScan(coarse, T);
  assert.deepEqual(w && { judged: w.judgedBuckets, active: w.activeBuckets, newest: w.newestShare }, { judged: 4, active: 21, newest: 0 }, 'fixture guard');
  assert.ok(shownRaised(coarse).s, '3 missed of 4 judged: kept; per active half-hour it would be 3 of 21');
});

test('missed-replies evidence: more timeouts than sends read as many sends, whatever the missed half-hours (review: "4 of 3")', () => {
  // One orphan timeout at the edge and one half-hour that lost two sends:
  // 3 sends, 4 timeouts, 3 missed half-hours.
  const { s } = shownRaised(ring(bucket(47, { to: 1 }), bucket(30, { tx: 2, to: 2 }), bucket(2, { tx: 1, to: 1 })));
  assert.equal(s?.evidence[0].value, '4 of 4 acknowledged sends (100%)');
  assert.match(s?.narrative ?? '', /acknowledged 4 of the controller's transmissions/);
});

test('missed-replies narrative: two misses in one half-hour read "2 times … in one half-hour" (review)', () => {
  const { s } = shownRaised(ring(bucket(3, { tx: 1, rx: 1 }), bucket(2, { tx: 2, to: 2 })));
  assert.match(s?.narrative ?? '', /but 2 times the reply the driver waited for did not come in time \(67%\), in one half-hour\./);
});

test('missed-replies evidence: light misses in a row read "newest 4 in a row", with no heavy run (review)', () => {
  const shape = ring(...[4, 3, 2, 1].map((k) => bucket(k, { tx: 4, to: 1 })));
  assert.equal(missedReplyWindow(shape, T)?.heavyInARow, 0, 'fixture guard: no half-hour missed half its sends');
  assert.equal(raises(shape)?.evidence[1].value, '4; newest 4 in a row');
});

test('missed-replies narrative: one received command reads "1 command", however many timeouts (review)', () => {
  const s = raises(ring(bucket(4, { tx: 4, to: 1 }), bucket(3, { tx: 4, to: 1 }), bucket(2, { tx: 4, to: 1 }), bucket(1, { tx: 4, to: 1, rx: 1 })));
  assert.match(s?.narrative ?? '', /1 command from it reached the controller/);
});

// ── review round 29 ──────────────────────────────────────────────────────────

test('missed-replies narrative: the request reached the device, the REPLY goes missing (v0.82.0 review)', () => {
  // DETAIL calls a reached probe read "answered", so the card's own words say
  // the reply goes missing rather than that the device does not answer.
  const s = raises(node16());
  assert.ok(s, 'fixture guard: node 16 raises');
  assert.match(s.narrative, /Each of those requests was acknowledged, so it reached the device; what goes missing is the reply\. /);
  assert.doesNotMatch(s.narrative, /does not answer|is the answer\b/);
});

test('heldOnlyNodes: a node quarantined only for a held symptom is named apart from one arming (v0.82.0 review)', () => {
  const e = (over: Record<string, unknown> = {}) => ({ since: T - 3_600_000, lastSeen: T - 60_000, hits: 9, ...over });
  const at = (entries: Array<[string, ReturnType<typeof e>]>) => {
    const st: SymptomState = new Map(entries);
    return { arming: [...armingNodes(st, T)].sort(), held: [...heldOnlyNodes(st, T)].sort() };
  };
  // Held only: in the quarantine, and named held.
  assert.deepEqual(at([['16:missed-replies', e({ raised: true, held: true })]]), { arming: [16], held: [16] });
  assert.deepEqual(at([['9:s2-desync', e({ held: true })]]), { arming: [9], held: [9] }, 's2-desync through a dark lane too');
  // Any other counted entry on the node makes it arming.
  assert.deepEqual(at([['16:missed-replies', e({ raised: true, held: true })], ['16:return-path-degraded', e()]]), { arming: [16], held: [] });
  assert.deepEqual(at([['16:return-path-degraded', e()]]), { arming: [16], held: [] });
  // A raised one being shown (not held) is arming here; detectSymptoms' list makes it symptomatic.
  assert.deepEqual(at([['16:missed-replies', e({ raised: true })]]), { arming: [16], held: [] });
  // Unjudged past the dwell, it leaves both: the skip rules are armingNodes' own.
  assert.deepEqual(at([['16:missed-replies', e({ raised: true, held: true, lastSeen: T - DWELL_MS - 1 })]]), { arming: [], held: [] });
  assert.deepEqual(at([['16:missed-replies', e({ raised: true, held: true, lastSeen: T - DWELL_MS })]]), { arming: [16], held: [16] }, 'at exactly the dwell, still counted');
  // A held entry beside a SKIPPED unheld one on the same node is still held only.
  assert.deepEqual(at([['16:missed-replies', e({ raised: true, held: true })], ['16:chronic-return-path', e({ lastSeen: T - DWELL_MS - 1 })]]), { arming: [16], held: [16] });
  // The unheld one at exactly the dwell still counts: the node is arming (review).
  assert.deepEqual(at([['16:missed-replies', e({ raised: true, held: true })], ['16:chronic-return-path', e({ lastSeen: T - DWELL_MS })]]), { arming: [16], held: [] });
});

test('missed-replies: a sum of shares exactly on the 15 % line holds and raises, as the inclusive rule says; just under it does not (v0.82.0 review)', () => {
  // Shares such as 3/10 are inexact in binary: ten of them and ten answered
  // half-hours sum to 2.9999999999999996, under the 3 of 0.15 × 20.
  const missed = (from: number, to: number, c: { tx: number; to: number; rx: number }) => Array.from({ length: to - from + 1 }, (_, i) => bucket(from + i, c));
  // A raised one at exactly 15 %, its newest three answered but only 5 h after the miss: held.
  const a = ring(...missed(11, 20, { tx: 10, to: 3, rx: 7 }), ...answeredRun(1, 10, { tx: 10, rx: 10 }));
  assert.equal(missedReplyScan(a, T)?.missShareSum !== 3, true, 'fixture guard: the float sum is off the line');
  assert.ok(shownRaised(a).s, 'ten shares of 3/10 and ten answered: held');
  assert.ok(shownRaised(ring(...missed(3, 20, { tx: 6, to: 1, rx: 5 }), ...answeredRun(1, 2, { tx: 6, rx: 6 }))).s, 'eighteen shares of 1/6 and two answered: held');
  // Just under: one of the misses a thousandth short.
  const under = ring(...missed(12, 20, { tx: 1000, to: 300, rx: 700 }), bucket(11, { tx: 1000, to: 299, rx: 701 }), ...answeredRun(1, 10, { tx: 10, rx: 10 }));
  assert.equal(shownRaised(under).s, undefined, 'a thousandth of a share under the line clears');
  // A fresh one at exactly 15 %: 21 of 62 sends, seven misses in a row, no heavy pair.
  const fresh = ring(...answeredRun(8, 20, { tx: 1, rx: 1 }), ...missed(1, 7, { tx: 7, to: 3, rx: 4 }));
  assert.ok(raises(fresh, { sweepMs: 2 * 3_600_000 }), 'raised on the line');
});
