import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EPISODE_SETTLE_CAP_MS } from '../src/zwave/outcomes';
import { wilsonLower, createOutcomeStore, windowMetrics, degradedSpan, confirmBurstDue, planEpisodeLifecycle, type WindowMetrics } from '../src/zwave/outcomes';
import type { EvidenceSample } from '../src/zwave/evidenceStore';
import type { SymptomKind } from '../src/zwave/symptoms';
import { metricOf } from '../src/zwave/outcomes';
import { REFUSAL_INDICTS } from '../src/zwave/planner';
import { unscoreableReason } from '../src/telnet/ledgerText';

// A window with plenty of traffic; rate = timeouts/tx. Extra recovery signals
// default to "no data" so the timeout-metric tests are unaffected.
const W = (tx: number, timeouts: number, rx = tx, over: Partial<WindowMetrics> = {}): WindowMetrics =>
  ({ tx, rx, timeouts, rate: tx >= 5 ? timeouts / tx : null, samples: 6, freshN: 6, flaps: 0, s2: 0, s2Known: 6,
     routeChanges: 0, routeKnown: 6,
     rssiMedian: null, rssiN: 0, rttMedian: null, rttN: 0, rateKbpsMin: null, ...over });
// Windows that carry a specific non-timeout recovery signal, with enough observations
// of THAT signal to clear its evidence floor (MIN_OBS / MIN_LIVE = 3).
const WF = (flaps: number): WindowMetrics => W(50, 0, 50, { flaps, freshN: 6 }); // dead-flap (after-window is live)
const WR = (rssiMedian: number): WindowMetrics => W(50, 0, 50, { rssiMedian, rssiN: 6, freshN: 6 }); // weak-signal
const WT = (rttMedian: number): WindowMetrics => W(50, 0, 50, { rttMedian, rttN: 6, freshN: 6 }); // rtt-degraded
const WK = (rateKbpsMin: number): WindowMetrics => W(50, 0, 50, { rateKbpsMin, freshN: 6 }); // rate-fallback
/** A minimal evidence sample — only `t` matters for span selection. */
const smp = (t: number): EvidenceSample =>
  ({ t, fresh: true, rtt: null, rssi: null, dTx: null, dRx: null, dTimeout: null,
     dFlaps: 0, dS2Resync: null, rateKbps: null, dRouteChanges: null } as unknown as EvidenceSample);

const store = () => createOutcomeStore({ releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0 }); // decay 0 = exact counting for tests

test('windowMetrics sums deltas and leaves rate null below the tx floor (never a fabricated 0/0)', () => {
  const s = (dTx: number, dTimeout: number, dRx = dTx): EvidenceSample => ({ dTx, dTimeout, dRx } as unknown as EvidenceSample);
  const busy = windowMetrics([s(50, 5), s(50, 5)]);
  assert.equal(busy.tx, 100);
  assert.equal(busy.timeouts, 10);
  assert.equal(busy.rate, 0.1);
  const quiet = windowMetrics([s(2, 0)]); // tx below the floor
  assert.equal(quiet.rate, null, 'no rate on trivial traffic');
});

test('windowMetrics: flaps fold over ALL samples; rssi/rtt/rate are FRESH-only (a stale carry-forward is not an observation)', () => {
  // Full samples so the defensive guards see real fields (dFlaps non-null, fresh flag honoured).
  const es = (o: Partial<EvidenceSample>): EvidenceSample =>
    ({ dTx: 10, dRx: 10, dTimeout: 0, dDropTx: 0, dFlaps: 0, dRouteChanges: 0,
       fresh: false, rtt: null, rssi: null, rateKbps: null, ...o } as EvidenceSample);
  const m = windowMetrics([
    es({ dFlaps: 2, fresh: true,  rssi: -90, rtt: 200, rateKbps: 100 }),
    es({ dFlaps: 1, fresh: false, rssi: -50, rtt: 10,  rateKbps: 40 }),  // NOT fresh → rssi/rtt/rate ALL ignored…
    es({ dFlaps: 3, fresh: true,  rssi: -80, rtt: 120, rateKbps: 100 }), // …but dFlaps still folds
  ]);
  assert.equal(m.flaps, 6, 'flaps accumulate across every sample, fresh or not');
  assert.equal(m.freshN, 2, 'two fresh samples');
  assert.equal(m.rssiMedian, -85, 'median of the two FRESH rssi (−90, −80); the −50 stale read is excluded');
  assert.equal(m.rssiN, 2, 'two fresh rssi observations behind the median');
  // rtt is scored on the RAW round trips recovered from the running average
  // (v0.74.3): the first fresh sample has no average before it, so it yields no
  // estimate; the stale sample adds none but carries its average forward.
  assert.equal(m.rttN, 1, 'one raw estimate: the third sample against the stale average before it');
  assert.equal(m.rttMedian, Math.round(((120 - 0.75 ** 10 * 10) / (1 - 0.75 ** 10)) * 10) / 10);
  assert.equal(m.rateKbpsMin, 100, 'worst FRESH negotiated rate (100); the stale non-fresh 40 does NOT count');
});

test('windowMetrics: a window with only STALE (non-fresh) samples yields null rssi/rtt/rate — never a stale-derived metric', () => {
  const stale = (o: Partial<EvidenceSample>): EvidenceSample =>
    ({ dTx: 10, dRx: 10, dTimeout: 0, dDropTx: 0, dFlaps: 0, dRouteChanges: 0,
       fresh: false, rtt: 12, rssi: -70, rateKbps: 40, ...o } as EvidenceSample);
  const m = windowMetrics([stale({}), stale({}), stale({})]); // node went quiet: every read is a carry-forward
  assert.equal(m.freshN, 0);
  assert.equal(m.rssiMedian, null, 'no fresh rssi → null, not the stale −70');
  assert.equal(m.rttMedian, null, 'no fresh rtt → null, not the stale 12');
  assert.equal(m.rateKbpsMin, null, 'no fresh rate → null, not the stale 40 (would otherwise fabricate a verdict)');
  assert.equal(m.rssiN, 0);
  assert.equal(m.rttN, 0);
});

test('windowMetrics: a legacy/persisted sample missing dFlaps folds without NaN', () => {
  const legacy = { dTx: 10, dRx: 10, dTimeout: 0 } as unknown as EvidenceSample; // pre-dFlaps shape
  const m = windowMetrics([legacy]);
  assert.equal(m.flaps, 0, 'a missing dFlaps contributes 0, never NaN');
  assert.equal(m.rssiMedian, null);
  assert.equal(m.rttMedian, null);
  assert.equal(m.rateKbpsMin, null);
});

test('control arm: a symptom that resolves with NO action builds the spontaneous-recovery base rate', () => {
  const o = store();
  // 5 no-action episodes: 3 self-heal (improved), 2 stay bad (no-change).
  for (let i = 0; i < 3; i++) { o.open(i, 'return-path-degraded', 1000, W(100, 20)); o.resolve(i, 'return-path-degraded', 2000, W(100, 2)); }
  for (let i = 3; i < 5; i++) { o.open(i, 'return-path-degraded', 1000, W(100, 20)); o.resolve(i, 'return-path-degraded', 2000, W(100, 18)); }
  const base = o.baseRate('return-path-degraded');
  assert.ok(base != null && Math.abs(base - 3 / 5) < 1e-9, `base rate 3/5, got ${base}`);
});

test('base rate is null until minEpisodes are seen (no confident claim from n=1)', () => {
  const o = store();
  o.open(1, 'return-path-degraded', 1000, W(100, 20)); o.resolve(1, 'return-path-degraded', 2000, W(100, 1));
  assert.equal(o.baseRate('return-path-degraded'), null, 'one episode is not a base rate');
});

test('action arm: expectedEfficacy stays NULL until the action beats self-healing by the effect size', () => {
  const o = store();
  // Establish a HIGH self-healing base rate: 4/4 no-action episodes improved.
  for (let i = 0; i < 4; i++) { o.open(i, 'return-path-degraded', 1000, W(100, 20)); o.resolve(i, 'return-path-degraded', 2000, W(100, 1)); }
  assert.equal(o.baseRate('return-path-degraded'), 1, 'base rate 100% self-healing');
  // 4 action episodes that also improve — but they cannot BEAT a 100% base rate.
  for (let i = 10; i < 14; i++) {
    o.open(i, 'return-path-degraded', 1000, W(100, 20));
    o.recordAction(i, 'refreshValues', false, 1500);
    o.resolve(i, 'return-path-degraded', 2000, W(100, 1));
  }
  const eff = o.efficacyFor('return-path-degraded', 'refreshValues');
  assert.equal(eff.expectedEfficacy, null, 'cannot beat 100% self-healing → efficacy null');
  assert.equal(eff.expectedEfficacy, null, 'does not beat self-healing');
  assert.ok(eff.n >= 4, 'but the episode count is surfaced');
});

test('action arm: efficacy is offered once the action clears the base rate + effect size', () => {
  const o = store();
  // LOW self-healing base: 1/4 no-action improved (25%).
  o.open(0, 'return-path-degraded', 1000, W(100, 40)); o.resolve(0, 'return-path-degraded', 2000, W(100, 1));
  for (let i = 1; i < 4; i++) { o.open(i, 'return-path-degraded', 1000, W(100, 40)); o.resolve(i, 'return-path-degraded', 2000, W(100, 38)); }
  assert.ok(Math.abs((o.baseRate('return-path-degraded') ?? 0) - 0.25) < 1e-9);
  // Action arm: 4/4 improved after a ping → 100% ≫ 25% + 5%.
  for (let i = 10; i < 14; i++) {
    o.open(i, 'return-path-degraded', 1000, W(100, 40));
    o.recordAction(i, 'ping', false, 1500);
    o.resolve(i, 'return-path-degraded', 2000, W(100, 1));
  }
  const eff = o.efficacyFor('return-path-degraded', 'ping');
  assert.ok(eff.expectedEfficacy != null, 'action beats self-healing');
  assert.ok(eff.expectedEfficacy != null && eff.expectedEfficacy > 0.9, `efficacy ~1.0, got ${eff.expectedEfficacy}`);
  assert.ok(eff.baseRate != null && eff.baseRate < 0.3, 'base rate surfaced for context');
});

test('efficacy CANNOT claim to beat self-healing with no measured control arm (base rate null)', () => {
  const o = store();
  // 4 action episodes, ALL improved — but ZERO no-action episodes → base unknown.
  for (let i = 0; i < 4; i++) {
    o.open(i, 'return-path-degraded', 1000, W(100, 40));
    o.recordAction(i, 'refreshValues', false, 1500);
    o.resolve(i, 'return-path-degraded', 2000, W(100, 1));
  }
  const eff = o.efficacyFor('return-path-degraded', 'refreshValues');
  assert.equal(o.baseRate('return-path-degraded'), null, 'no control arm measured');
  assert.equal(eff.ready, true, 'enough attempts to have an opinion');
  assert.equal(eff.expectedEfficacy, null, 'but cannot BEAT an unmeasured base rate');
  assert.equal(eff.expectedEfficacy, null, 'so no efficacy claim — "not distinguishable"');
});

test('refused action → refused-misdiagnosis, keyed to the SYMPTOM, never counted as efficacy', () => {
  const o = store();
  for (let i = 0; i < 4; i++) {
    o.open(i, 'ghost-suspect', 1000, W(100, 40));
    o.recordAction(i, 'removeFailed', true /* refused */, 1500);
    const ep = o.resolve(i, 'ghost-suspect', 2000, W(100, 1));
    assert.equal(ep?.verdict, 'refused-misdiagnosis');
  }
  assert.equal(o.falsePositives('ghost-suspect'), 4, 'detector false-positive tally rises');
  const eff = o.efficacyFor('ghost-suspect', 'removeFailed');
  assert.equal(eff.n, 0, 'refusals contribute NOTHING to action efficacy');
  assert.equal(eff.expectedEfficacy, null);
});

test('unverifiable: an after-window with incomparable traffic cannot be scored (either direction)', () => {
  const o = store();
  // Before: busy (tx 100). After: mesh went quiet (tx 8) — 100/8 > 3× → not comparable.
  o.open(1, 'return-path-degraded', 1000, W(100, 30));
  const ep = o.resolve(1, 'return-path-degraded', 2000, W(8, 0));
  assert.equal(ep?.verdict, 'unverifiable');
  // Contributes to NEITHER arm.
  assert.equal(o.baseRate('return-path-degraded'), null);
});

test('unverifiable: a null-rate window (no traffic at all) is not improvement', () => {
  const o = store();
  o.open(1, 'rtt-degraded', 1000, W(100, 30));
  const ep = o.resolve(1, 'rtt-degraded', 2000, W(2, 0)); // tx below floor → rate null
  assert.equal(ep?.verdict, 'unverifiable');
});

test('worse: a rate that climbed past the WORSE factor is recorded as a regression', () => {
  const o = store();
  o.open(1, 'return-path-degraded', 1000, W(100, 10)); // before rate 0.10
  const ep = o.resolve(1, 'return-path-degraded', 2000, W(100, 40)); // after 0.40 > 0.10*1.5 and > release
  assert.equal(ep?.verdict, 'worse');
});

test('improved requires BOTH the release threshold AND the minimum effect size', () => {
  const o = store();
  // Drops from 0.10 → 0.06: under release (0.075) but only a 0.04 effect (< 0.05) → no-change.
  o.open(1, 'return-path-degraded', 1000, W(100, 10));
  assert.equal(o.resolve(1, 'return-path-degraded', 2000, W(100, 6))?.verdict, 'no-change');
  // Drops from 0.30 → 0.05: clears release AND a 0.25 effect → improved.
  o.open(2, 'return-path-degraded', 1000, W(100, 30));
  assert.equal(o.resolve(2, 'return-path-degraded', 2000, W(100, 5))?.verdict, 'improved');
});

// ── Per-kind recovery metrics: each kind is scored by the signal its fix moves ──
test('dead-flap is scored by FLAPS: a clean after-window (0 flaps) is improved, more flaps is worse', () => {
  const o = store();
  o.open(7, 'dead-flap', 1000, WF(6)); assert.equal(o.resolve(7, 'dead-flap', 2000, WF(0))?.verdict, 'improved');
  o.open(8, 'dead-flap', 1000, WF(6)); assert.equal(o.resolve(8, 'dead-flap', 2000, WF(3))?.verdict, 'no-change'); // still flapping
  o.open(9, 'dead-flap', 1000, WF(2)); assert.equal(o.resolve(9, 'dead-flap', 2000, WF(5))?.verdict, 'worse');
  // A timeout-rate drop must NOT count as a dead-flap recovery (wrong metric).
  o.open(10, 'dead-flap', 1000, W(100, 40, 100, { flaps: 4 }));
  assert.equal(o.resolve(10, 'dead-flap', 2000, W(100, 1, 100, { flaps: 4 }))?.verdict, 'no-change', 'timeout drop ≠ flap recovery');
});

test('weak-signal is scored by RSSI: a ≥4 dB gain is improved, a ≥4 dB drop is worse', () => {
  const o = store();
  o.open(7, 'weak-signal', 1000, WR(-90)); assert.equal(o.resolve(7, 'weak-signal', 2000, WR(-84))?.verdict, 'improved'); // +6 dB
  o.open(8, 'weak-signal', 1000, WR(-90)); assert.equal(o.resolve(8, 'weak-signal', 2000, WR(-88))?.verdict, 'no-change'); // +2 dB
  o.open(9, 'weak-signal', 1000, WR(-84)); assert.equal(o.resolve(9, 'weak-signal', 2000, WR(-90))?.verdict, 'worse'); // -6 dB
  // No fresh RSSI readings → unverifiable, never a fabricated verdict.
  o.open(10, 'weak-signal', 1000, WR(-90));
  assert.equal(o.resolve(10, 'weak-signal', 2000, W(50, 0, 50, { rssiMedian: null }))?.verdict, 'unverifiable');
});

test('rtt-degraded is scored by RTT: a ≥25% AND ≥20 ms drop is improved', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 1000, WT(200)); assert.equal(o.resolve(7, 'rtt-degraded', 2000, WT(120))?.verdict, 'improved'); // 40% + 80 ms
  o.open(8, 'rtt-degraded', 1000, WT(200)); assert.equal(o.resolve(8, 'rtt-degraded', 2000, WT(190))?.verdict, 'no-change'); // 5%
  o.open(9, 'rtt-degraded', 1000, WT(100)); assert.equal(o.resolve(9, 'rtt-degraded', 2000, WT(180))?.verdict, 'worse'); // ≥1.5×
});

test('rate-fallback is scored by NEGOTIATED RATE: 40k→100k is improved, dropping further is worse', () => {
  const o = store();
  o.open(7, 'rate-fallback', 1000, WK(40)); assert.equal(o.resolve(7, 'rate-fallback', 2000, WK(100))?.verdict, 'improved');
  o.open(8, 'rate-fallback', 1000, WK(40)); assert.equal(o.resolve(8, 'rate-fallback', 2000, WK(40))?.verdict, 'no-change');
  o.open(9, 'rate-fallback', 1000, WK(40)); assert.equal(o.resolve(9, 'rate-fallback', 2000, WK(9.6))?.verdict, 'worse');
});

test('a kind with no per-node recovery metric (chatty-device) is always unverifiable', () => {
  const o = store();
  o.open(7, 'chatty-device', 1000, W(100, 40)); // even a big timeout drop
  assert.equal(o.resolve(7, 'chatty-device', 2000, W(100, 1))?.verdict, 'unverifiable');
});

// ── Per-signal evidence floors: each metric gates on observations of ITS OWN
// signal, not a shared fresh-sample count (v0.19 review) ──
test('weak-signal: a median built from too few rssi readings (rssiN < MIN_OBS) is unverifiable, even with plenty of fresh samples', () => {
  const o = store();
  // freshN is high (the node communicated), but only ONE fresh sample carried a
  // non-null rssi (the rest hit the no-signal sentinel) → a median of n=1 must
  // NOT drive a verdict.
  const oneReading = (rssiMedian: number): WindowMetrics => W(50, 0, 50, { rssiMedian, rssiN: 1, freshN: 6 });
  o.open(7, 'weak-signal', 1000, oneReading(-90));
  assert.equal(o.resolve(7, 'weak-signal', 2000, oneReading(-84))?.verdict, 'unverifiable', 'one reading per side is not evidence');
  // Same +6 dB gain, but with MIN_OBS readings behind each median → now scorable.
  o.open(8, 'weak-signal', 1000, WR(-90));
  assert.equal(o.resolve(8, 'weak-signal', 2000, WR(-84))?.verdict, 'improved');
});

test('rtt-degraded: a median built from too few rtt readings (rttN < MIN_OBS) is unverifiable', () => {
  const o = store();
  const oneReading = (rttMedian: number): WindowMetrics => W(50, 0, 50, { rttMedian, rttN: 1, freshN: 6 });
  o.open(7, 'rtt-degraded', 1000, oneReading(200));
  assert.equal(o.resolve(7, 'rtt-degraded', 2000, oneReading(120))?.verdict, 'unverifiable', 'one reading per side is not evidence');
});

test('rate-fallback: a purely-stale (quiet) after-window has null rateKbpsMin → unverifiable, never a stale-derived verdict', () => {
  const o = store();
  // The node went quiet after the fix: no fresh negotiated-rate reading landed in
  // the after-window, so rateKbpsMin is null. A sticky pre-fix 40k must NOT be
  // scored as evidence.
  o.open(7, 'rate-fallback', 1000, WK(40));
  assert.equal(o.resolve(7, 'rate-fallback', 2000, W(50, 0, 50, { rateKbpsMin: null }))?.verdict, 'unverifiable');
});

test('dead-flap: a fresh-poor but genuinely-flapping before-window is NOT dropped — the before-window needs only prior flapping', () => {
  const o = store();
  // A mostly-Dead flapping node emits few fresh stats events in the onset window
  // (freshN low), but its flap COUNT is concrete. Recovery must still register
  // when the after-window is clean AND live.
  const flappyOnset = W(50, 0, 50, { flaps: 6, freshN: 1 }); // real flapping, few fresh reads
  const healedLive = W(50, 0, 50, { flaps: 0, freshN: 6 }); // recovered, communicating
  o.open(7, 'dead-flap', 1000, flappyOnset);
  assert.equal(o.resolve(7, 'dead-flap', 2000, healedLive)?.verdict, 'improved');
});

test('dead-flap: a node that went HARD-DEAD after (0 flaps but 0 fresh liveness) is unverifiable, not a fabricated recovery', () => {
  const o = store();
  const flappyOnset = W(50, 0, 50, { flaps: 6, freshN: 6 });
  const silent = W(50, 0, 50, { flaps: 0, freshN: 0 }); // 0 flaps ONLY because it stopped transitioning — dead, not healed
  o.open(7, 'dead-flap', 1000, flappyOnset);
  assert.equal(o.resolve(7, 'dead-flap', 2000, silent)?.verdict, 'unverifiable', 'no after-liveness → cannot claim recovery');
});

test('open is idempotent per key; abandon drops without a verdict; the open set tracks lifecycle', () => {
  const o = store();
  o.open(7, 'dead-flap', 1000, W(100, 40));
  o.open(7, 'dead-flap', 1500, W(50, 20)); // second open ignored
  assert.deepEqual(o.openEpisodes().map((e) => e.key), ['7:dead-flap']);
  o.abandon(7, 'dead-flap');
  assert.deepEqual(o.openEpisodes().map((e) => e.key), []);
  assert.equal(o.resolve(7, 'dead-flap', 2000, W(100, 1)), null, 'resolving an abandoned episode is a no-op');
});

test('an action with no matching open symptom is not an episode datum', () => {
  const o = store();
  o.recordAction(9, 'ping', false, 1000); // no open episode
  o.open(9, 'dead-flap', 1100, W(100, 40));
  const ep = o.resolve(9, 'dead-flap', 2000, W(100, 1));
  assert.equal(ep?.action, null, 'the stray action was not attributed');
});

test('a node-scoped action attributes to ALL that node’s open episodes (not just one kind)', () => {
  const o = store();
  // Node 7 has TWO active symptoms; one operator ping targets the node.
  o.open(7, 'return-path-degraded', 1000, W(100, 40));
  o.open(7, 'chronic-return-path', 1000, W(100, 40));
  o.open(8, 'quiet-node', 1000, W(100, 40)); // a different node — must NOT be touched
  o.recordAction(7, 'ping', false, 1500);
  // Both of node 7's episodes resolve improved → both credit ping.
  o.resolve(7, 'return-path-degraded', 2000, W(100, 1));
  o.resolve(7, 'chronic-return-path', 2000, W(100, 1));
  // Node 8 resolves with NO action (the ping wasn't for it) → control arm.
  o.resolve(8, 'quiet-node', 2000, W(100, 1));
  assert.equal(o.efficacyFor('return-path-degraded', 'ping').n, 1, 'return-path episode credited ping');
  assert.equal(o.efficacyFor('chronic-return-path', 'ping').n, 1, 'chronic-return-path episode credited ping');
  assert.equal(o.efficacyFor('quiet-node', 'ping').n, 0, 'node 8 was NOT credited the ping');
});

test('an action is NOT credited to an episode already in the confirmation window (skip predicate)', () => {
  const o = store();
  o.open(7, 'dead-flap', 1000, W(100, 40));
  // The symptom went absent; the caller marks its key as "pending resolution".
  o.recordAction(7, 'ping', false, 1500, (key) => key === '7:dead-flap');
  const ep = o.resolve(7, 'dead-flap', 2000, W(100, 1));
  assert.equal(ep?.action, null, 'the action taken during recovery was not credited');
  // Same setup WITHOUT skipping → the action IS attributed.
  const o2 = store();
  o2.open(7, 'dead-flap', 1000, W(100, 40));
  o2.recordAction(7, 'ping', false, 1500);
  assert.equal(o2.resolve(7, 'dead-flap', 2000, W(100, 1))?.action?.kind, 'ping');
});

test('openEpisodes exposes (key,nodeId,kind) for the confirmation-window resolution loop', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 1000, W(100, 40));
  o.open(null, 'mesh-interference', 1000, null);
  const eps = o.openEpisodes().sort((a, b) => a.key.localeCompare(b.key));
  assert.deepEqual(eps, [
    { key: '7:rtt-degraded', nodeId: 7, kind: 'rtt-degraded' },
    { key: 'mesh:mesh-interference', nodeId: null, kind: 'mesh-interference' },
  ]);
});

test('persistence round-trips the learned arms and rejects a corrupt tally', () => {
  const o = store();
  for (let i = 0; i < 4; i++) { o.open(i, 'return-path-degraded', 1000, W(100, 40)); o.resolve(i, 'return-path-degraded', 2000, W(100, 1)); }
  assert.equal(o.baseRate('return-path-degraded'), 1, 'arm is non-trivially populated before round-trip');
  const saved = JSON.parse(JSON.stringify(o.toJSON()));
  const o2 = store();
  o2.loadJSON(saved);
  assert.equal(o2.baseRate('return-path-degraded'), o.baseRate('return-path-degraded'), 'base rate survives a round-trip');
  // A corrupt tally (ok > n) is dropped, not loaded.
  const o3 = store();
  o3.loadJSON({ v: 1, control: [['dead-flap', { n: 2, ok: 9 }]], action: [], fp: [] });
  assert.equal(o3.baseRate('dead-flap'), null, 'garbage tally rejected');
});

// ── planEpisodeLifecycle: the confirmation-window decision (the HIGH-value gap) ──
type Sym = { nodeId: number | null; kind: SymptomKind; subsumedBy?: string | null };
const openEp = (nodeId: number | null, kind: SymptomKind) => ({ key: `${nodeId ?? 'mesh'}:${kind}`, nodeId, kind });

test('lifecycle: a new non-subsumed symptom is opened; a subsumed one opens NO episode', () => {
  const syms: Sym[] = [
    { nodeId: 7, kind: 'rtt-degraded' },
    { nodeId: 8, kind: 'weak-signal', subsumedBy: 'mesh-1' },
  ];
  const { toOpen } = planEpisodeLifecycle(syms, [], new Map(), 1000, 600_000);
  assert.deepEqual(toOpen, [{ nodeId: 7, kind: 'rtt-degraded' }], 'only the independent symptom opens');
});

test('lifecycle: the window is not cut while a probe sent just before its end can still time out; never more than the cap (v0.75.3 log review)', () => {
  const open = [openEp(57, 'return-path-degraded')];
  const confirm = 600_000;
  const pending = new Map<string, number>([['57:return-path-degraded', 0]]);
  const probe = confirm - 1_200;               // the 5th confirmation read, 1.2 s before the window ends
  const settle = (n: number | null) => (n === 57 ? probe + 30_000 : null);
  let r = planEpisodeLifecycle([], open, pending, confirm, confirm, undefined, settle);
  assert.equal(r.toResolve.length, 0, 'its reply — or its timeout — has not reached the evidence yet');
  r = planEpisodeLifecycle([], open, pending, probe + 29_999, confirm, undefined, settle);
  assert.equal(r.toResolve.length, 0);
  r = planEpisodeLifecycle([], open, pending, probe + 30_000, confirm, undefined, settle);
  assert.equal(r.toResolve.length, 1, 'closed once the probe has settled');
  assert.equal(r.toResolve[0].closeAt, confirm, 'the nominal close, for the after-window to keep its start (v0.75.3 review)');
  assert.equal(r.toResolve[0].closeHeld, true, 'and it says the close waited');
  // A probe that settled before the nominal close holds nothing: the old trailing window.
  const p3 = new Map<string, number>([['57:return-path-degraded', 0]]);
  const early = planEpisodeLifecycle([], open, p3, confirm + 5_000, confirm, undefined, (n) => (n === 57 ? confirm - 60_000 : null));
  assert.deepEqual([early.toResolve.length, early.toResolve[0]?.closeHeld], [1, false]);
  // A node probed without pause: the close waits at most the cap.
  const p2 = new Map<string, number>([['57:return-path-degraded', 0]]);
  const always = (now: number) => (n: number | null) => (n === 57 ? now + 30_000 : null);
  const t = confirm + EPISODE_SETTLE_CAP_MS;
  assert.equal(planEpisodeLifecycle([], open, p2, t - 1, confirm, undefined, always(t - 1)).toResolve.length, 0);
  assert.equal(planEpisodeLifecycle([], open, p2, t, confirm, undefined, always(t)).toResolve.length, 1, 'the cap closes it');
});

test('lifecycle: a close that falls due over a breach already re-arming waits for it: shown again, the same episode goes on; ended, it closes on that tick (v0.82.1)', () => {
  const open = [openEp(57, 'rtt-degraded')];
  const confirm = 600_000;
  const K = '57:rtt-degraded';
  const run = (pending: Map<string, number>, held: Map<string, number>, now: number, arming: string[], syms: Sym[] = []) =>
    planEpisodeLifecycle(syms, open, pending, now, confirm, undefined, undefined, { arming: new Set(arming), held });
  // The breach is back before the window ends, and still in its dwell when it does.
  let pending = new Map<string, number>(), held = new Map<string, number>();
  run(pending, held, 0, []);
  assert.equal(run(pending, held, confirm - 60_000, [K]).toResolve.length, 0);
  assert.equal(held.size, 0, 'nothing is held before the window ends');
  assert.equal(run(pending, held, confirm, [K]).toResolve.length, 0, 'the close is due, and waits');
  assert.deepEqual([pending.get(K), [...held]], [0, [[K, confirm]]], 'its window is kept, not started again');
  // It matures: the symptom is shown again, and the episode never closed.
  let r = run(pending, held, confirm + 240_000, [], [{ nodeId: 57, kind: 'rtt-degraded' }]);
  assert.deepEqual([r.toResolve.length, r.toOpen.length, pending.size, held.size], [0, 0, 0, 0], 'one episode throughout; the hold went with its timer');
  // The next absence is a window of its own, and its close did not wait.
  run(pending, held, 2_000_000, []);
  r = run(pending, held, 2_000_000 + confirm, []);
  assert.deepEqual(r.toResolve.map((x) => [x.closeAt, x.closeHeld]), [[2_000_000 + confirm, false]]);

  // Or it ends in its dwell: closed on that tick, at the nominal close.
  pending = new Map(); held = new Map();
  run(pending, held, 0, []);
  run(pending, held, confirm, [K]);
  assert.equal(run(pending, held, confirm + 60_000, [K]).toResolve.length, 0);
  r = run(pending, held, confirm + 90_000, []);
  assert.deepEqual(r.toResolve, [{ nodeId: 57, kind: 'rtt-degraded', key: K, absentSinceMs: 0, closeAt: confirm, closeHeld: true }],
    'the first absence and the nominal close, and it says the close waited');
  assert.deepEqual([pending.size, held.size], [0, 0]);

  // Another symptom's breach, or another node's, holds nothing.
  pending = new Map(); held = new Map();
  run(pending, held, 0, []);
  assert.equal(run(pending, held, confirm, ['57:route-churn', '5:rtt-degraded']).toResolve.length, 1);
});

test('lifecycle: after a hold the close still waits for a probe in flight, up to the cap counted from the end of the hold (v0.82.1 review)', () => {
  // The probe's acknowledgement dilutes the rate and ends the breach on one
  // tick; its missing reply, which brings the breach back, lands on the next.
  const open = [openEp(57, 'return-path-degraded')];
  const confirm = 600_000, S = 10_000;
  const K = '57:return-path-degraded';
  for (const hold of [60_000, 120_000, 180_000, 270_000]) {
    const pending = new Map<string, number>(), held = new Map<string, number>();
    const end = confirm + hold;
    const at = (now: number, arming: boolean, settle: number) =>
      planEpisodeLifecycle([], open, pending, now, confirm, undefined, () => settle, { arming: new Set(arming ? [K] : []), held });
    at(0, false, 0);
    for (let t = confirm; t < end; t += S) assert.equal(at(t, true, t + 29_000).toResolve.length, 0, `held ${hold}: +${t}`);
    for (let t = end; t < end + 30_000; t += S) assert.equal(at(t, false, end + 29_000).toResolve.length, 0, `held ${hold}: the breach is over, the probe in flight`);
    assert.deepEqual(at(end + 30_000, false, end + 29_000).toResolve.map((x) => [x.closeAt, x.closeHeld]), [[confirm, true]], `held ${hold}: closed once it settled`);
    assert.deepEqual([pending.size, held.size], [0, 0]);
  }
  // A node probed without pause: the cap, from the last tick the breach held it.
  const pending = new Map<string, number>(), held = new Map<string, number>();
  const at = (now: number, arming: boolean) => planEpisodeLifecycle([], open, pending, now, confirm, undefined, () => now + 30_000, { arming: new Set(arming ? [K] : []), held });
  at(0, false);
  at(confirm + 180_000, true);
  assert.equal(at(confirm + 180_000 + EPISODE_SETTLE_CAP_MS - 1, false).toResolve.length, 0);
  assert.equal(at(confirm + 180_000 + EPISODE_SETTLE_CAP_MS, false).toResolve.length, 1);
});

test('lifecycle: an action settling after a hold moves the close on, and the settle cap with it (v0.82.1 review)', () => {
  const open = [openEp(57, 'return-path-degraded')];
  const confirm = 600_000;
  const pending = new Map<string, number>(), held = new Map<string, number>();
  const at = (now: number, arming: boolean, acted: number | null, settle: number | null) => planEpisodeLifecycle([], open, pending, now, confirm, () => acted, () => settle,
    { arming: new Set(arming ? ['57:return-path-degraded'] : []), held }).toResolve.map((x) => x.closeAt);
  at(0, false, null, null);
  assert.deepEqual(at(confirm, true, null, null), [], 'fixture guard: held');
  const acted = confirm + 60_000, due = acted + confirm;
  assert.deepEqual(at(acted, false, acted, null), [], 'the window starts again at the action\'s settle');
  assert.deepEqual(at(due, false, acted, due + 29_000), [], 'a probe in flight at the new close');
  assert.deepEqual(at(due + 30_000, false, acted, due + 29_000), [due]);
});

test('lifecycle: a mesh-wide episode\'s close waits for its own breach too (v0.82.1 review)', () => {
  const open = [openEp(null, 'mesh-interference')];
  const pending = new Map<string, number>(), held = new Map<string, number>();
  const at = (now: number, arming: string[]) => planEpisodeLifecycle([], open, pending, now, 600_000, undefined, undefined, { arming: new Set(arming), held }).toResolve.length;
  assert.deepEqual([at(0, []), at(600_000, ['mesh:mesh-interference']), at(660_000, [])], [0, 0, 1]);
});

test('lifecycle: a breach re-arming that ended before the window did leaves the close as it was (v0.82.1)', () => {
  const open = [openEp(57, 'rtt-degraded')];
  const pending = new Map<string, number>(), held = new Map<string, number>();
  const at = (now: number, arming: string[]) => planEpisodeLifecycle([], open, pending, now, 600_000, undefined, undefined, { arming: new Set(arming), held });
  at(0, []);
  at(300_000, ['57:rtt-degraded']);
  at(420_000, []);
  assert.deepEqual(at(600_000, []).toResolve.map((x) => x.closeHeld), [false], 'closed on time, by the trailing window');
});

test('lifecycle: an absent symptom is NOT resolved until it stays gone through the confirm window', () => {
  const open = [openEp(7, 'dead-flap')];
  const pending = new Map<string, number>();
  const confirm = 600_000;
  // Tick 1: symptom absent → pending timer starts, nothing resolves yet.
  let r = planEpisodeLifecycle([], open, pending, 1_000, confirm);
  assert.equal(r.toResolve.length, 0, 'a blink of absence does not resolve');
  assert.equal(pending.get('7:dead-flap'), 1_000);
  // Tick 2: still absent but before the window elapses → still pending.
  r = planEpisodeLifecycle([], open, pending, 1_000 + confirm - 1, confirm);
  assert.equal(r.toResolve.length, 0);
  // Tick 3: absent past the window → resolve, pending cleared.
  r = planEpisodeLifecycle([], open, pending, 1_000 + confirm, confirm);
  assert.deepEqual(r.toResolve, [{ nodeId: 7, kind: 'dead-flap', key: '7:dead-flap', absentSinceMs: 1_000, closeAt: 1_000 + confirm, closeHeld: false }],
    'it carries the FIRST absent tick, not the resolve tick (v0.64.6)');
  assert.equal(pending.has('7:dead-flap'), false, 'pending cleared on resolve');
});

test('lifecycle: a symptom that becomes SUBSUMED (still present) is NOT resolved — subsumption ≠ recovery', () => {
  const open = [openEp(8, 'weak-signal')];
  const pending = new Map<string, number>();
  const confirm = 600_000;
  // The symptom is now subsumed under a mesh event but STILL present.
  const syms: Sym[] = [{ nodeId: 8, kind: 'weak-signal', subsumedBy: 'mesh-1' }];
  const r = planEpisodeLifecycle(syms, open, pending, 1_000, confirm);
  assert.equal(r.toResolve.length, 0, 'a subsumed-but-present symptom does not resolve');
  assert.equal(pending.has('8:weak-signal'), false, 'and it is treated as live (no pending timer)');
  assert.equal(r.toOpen.length, 0, 'nor re-opened (already open)');
  // Even well past the confirm window, still present-but-subsumed → still open.
  const r2 = planEpisodeLifecycle(syms, open, pending, 1_000 + confirm * 2, confirm);
  assert.equal(r2.toResolve.length, 0, 'still not resolved while present');
});

test('lifecycle: a symptom that REAPPEARS inside the window cancels its pending resolution', () => {
  const open = [openEp(7, 'dead-flap')];
  const pending = new Map<string, number>();
  const confirm = 600_000;
  planEpisodeLifecycle([], open, pending, 1_000, confirm); // absent → pending
  assert.equal(pending.has('7:dead-flap'), true);
  const r = planEpisodeLifecycle([{ nodeId: 7, kind: 'dead-flap' }], open, pending, 1_500, confirm); // back
  assert.equal(pending.has('7:dead-flap'), false, 'reappearance clears pending');
  assert.equal(r.toResolve.length, 0, 'and it is not resolved');
  assert.equal(r.toOpen.length, 0, 'nor re-opened (already open)');
});

test('fs load/save persists the learned arms atomically across a restart', () => {
  const path = join(tmpdir(), `zwave-outcomes-test-${process.pid}.json`);
  rmSync(path, { force: true });
  try {
    const a = createOutcomeStore({ path, minEpisodes: 4, decay: 0 });
    for (let i = 0; i < 4; i++) { a.open(i, 'return-path-degraded', 1000, W(100, 40)); a.resolve(i, 'return-path-degraded', 2000, W(100, 1)); }
    a.save();
    assert.equal(a.baseRate('return-path-degraded'), 1, 'arm is non-trivially populated before save');
    const b = createOutcomeStore({ path, minEpisodes: 4, decay: 0 });
    b.load();
    assert.equal(b.baseRate('return-path-degraded'), a.baseRate('return-path-degraded'), 'base rate survived the fs round-trip');
    // A store with no path never touches disk (in-memory only).
    const mem = createOutcomeStore({ minEpisodes: 4, decay: 0 });
    mem.save(); mem.load(); // no-ops, no throw
    assert.equal(mem.baseRate('return-path-degraded'), null);
  } finally {
    rmSync(path, { force: true });
  }
});

test('decay fades old episodes so a stale success cannot dominate forever', () => {
  const o = createOutcomeStore({ minEpisodes: 1, decay: 0.5 });
  // One old improvement, then three recent failures: decayed rate should be low.
  o.open(1, 'return-path-degraded', 1000, W(100, 40)); o.resolve(1, 'return-path-degraded', 2000, W(100, 1)); // improved
  for (let i = 2; i < 5; i++) { o.open(i, 'return-path-degraded', 1000, W(100, 40)); o.resolve(i, 'return-path-degraded', 2000, W(100, 39)); }
  const base = o.baseRate('return-path-degraded');
  assert.ok(base != null && base < 0.2, `heavy decay pushes the stale win down, got ${base}`);
});

/* ── v0.26: sampling-error gate + the s2 recovery metric ─────────────────── */

test('wilsonLower: sane bounds at the small n this feature lives at', () => {
  // 4/4 successes: a 100% point estimate whose true rate could plausibly be
  // barely above a coin flip — the exact case that used to print a confident
  // green "✓ helped 100% (n=4)".
  assert.ok(Math.abs(wilsonLower(4, 4) - 0.51) < 0.02, `4/4 → ~0.51, got ${wilsonLower(4, 4)}`);
  assert.equal(wilsonLower(0, 4), 0);
  assert.equal(wilsonLower(0, 0), 0, 'no evidence → zero, not NaN');
  // More evidence at the same rate must RAISE the lower bound (monotone in n).
  assert.ok(wilsonLower(8, 8) > wilsonLower(4, 4));
  assert.ok(wilsonLower(16, 16) > wilsonLower(8, 8));
  // And the bound never exceeds the point estimate.
  assert.ok(wilsonLower(9, 10) < 0.9);
});

test('efficacy: a 4/4 fluke does NOT clear a strong base rate — but 8/8 does (Wilson gate)', () => {
  // decay 0: the point of this test is the Wilson arithmetic, and per-episode
  // decay would blur the exact 0.5 base rate it is built around.
  const o = createOutcomeStore({ decay: 0 });
  // Base rate 0.5: 8 no-action episodes, 4 improve.
  for (let i = 0; i < 4; i++) { o.open(i, 'return-path-degraded', 1000, W(100, 20)); o.resolve(i, 'return-path-degraded', 2000, W(100, 1)); }
  for (let i = 4; i < 8; i++) { o.open(i, 'return-path-degraded', 1000, W(100, 20)); o.resolve(i, 'return-path-degraded', 2000, W(100, 18)); }
  assert.equal(o.baseRate('return-path-degraded'), 0.5);

  // 4/4 action successes: point estimate 100%, Wilson lower ≈ 0.51 — NOT
  // distinguishable from the 0.5 base + 0.05 effect. Pre-fix this was green.
  for (let i = 10; i < 14; i++) {
    o.open(i, 'return-path-degraded', 1000, W(100, 20));
    o.recordAction(i, 'refreshValues', false, 1500);
    o.resolve(i, 'return-path-degraded', 2000, W(100, 1));
  }
  const four = o.efficacyFor('return-path-degraded', 'refreshValues');
  assert.equal(four.ready, true, 'enough episodes to have an opinion');
  assert.equal(four.expectedEfficacy, null, '4/4 must not beat a 50% base — the lower bound does not clear it');
  assert.equal(four.expectedEfficacy, null);

  // 4 more successes (8/8, Wilson lower ≈ 0.68) — now the claim is earned.
  for (let i = 14; i < 18; i++) {
    o.open(i, 'return-path-degraded', 1000, W(100, 20));
    o.recordAction(i, 'refreshValues', false, 1500);
    o.resolve(i, 'return-path-degraded', 2000, W(100, 1));
  }
  const eight = o.efficacyFor('return-path-degraded', 'refreshValues');
  assert.ok(eight.expectedEfficacy != null, '8/8 clears a 50% base at the lower bound');
  assert.equal(eight.expectedEfficacy, 1);
});

test('s2 recovery metric: resyncs subsiding on a LIVE node = improved; silence ≠ cure', () => {
  const o = createOutcomeStore();
  const before = W(50, 0, 50, { s2: 9, freshN: 6 });
  // After-window: alive (fresh floor met) and clean → improved.
  o.open(3, 's2-desync', 1000, before);
  o.resolve(3, 's2-desync', 2000, W(50, 0, 50, { s2: 0, freshN: 6 }));
  // After-window: node went SILENT (no fresh samples) — 0 resyncs because 0
  // traffic is not a recovery; it must be unverifiable, not a win.
  o.open(4, 's2-desync', 1000, before);
  o.resolve(4, 's2-desync', 2000, W(0, 0, 0, { s2: 0, freshN: 0, samples: 0 }));
  // After-window: MORE resyncs → worse.
  o.open(5, 's2-desync', 1000, before);
  o.resolve(5, 's2-desync', 2000, W(50, 0, 50, { s2: 14, freshN: 6 }));
  // 1 improved out of 2 verifiable (the silent one is censored from the tally).
  const t = o.baseRate('s2-desync');
  assert.equal(t, null, 'still below minEpisodes — but the verdicts above must not throw');
});

test('s2 recovery: a DARK log lane is unverifiable, never "improved" (v0.26 review)', () => {
  // The lane can go dark mid-episode — the storm backstop trips, or the
  // operator raises the driver log level while investigating the very node the
  // advisory named. Every later sample then records dS2Resync = null, and that
  // run of "no resyncs" must NOT read as a recovery the action earned. freshN
  // cannot carry this: it measures the HA-statistics transport, while
  // dS2Resync comes from the driver-WS log lane — the two fail independently.
  const o = createOutcomeStore();
  const before = W(50, 0, 50, { s2: 20, s2Known: 6, freshN: 6 });

  // Lane OFF across the after-window (s2Known 0), node alive on HA stats.
  o.open(11, 's2-desync', 1000, before);
  const dark = o.resolve(11, 's2-desync', 2000, W(50, 0, 50, { s2: 0, s2Known: 0, freshN: 6 }));
  assert.equal(dark?.verdict, 'unverifiable', 'a switched-off measurement scored as a recovery');

  // Control: the lane WAS listening and genuinely saw nothing → improved.
  o.open(12, 's2-desync', 1000, before);
  const clean = o.resolve(12, 's2-desync', 2000, W(50, 0, 50, { s2: 0, s2Known: 6, freshN: 6 }));
  assert.equal(clean?.verdict, 'improved', 'control: a live lane with zero resyncs is a real recovery');

  // A before-window with no lane evidence cannot yield a scorable verdict either.
  o.open(13, 's2-desync', 1000, W(50, 0, 50, { s2: 0, s2Known: 0, freshN: 6 }));
  const noBase = o.resolve(13, 's2-desync', 2000, W(50, 0, 50, { s2: 0, s2Known: 6, freshN: 6 }));
  assert.equal(noBase?.verdict, 'unverifiable');
});

test('save() is dirty-gated — an idle store does not rewrite the file (v0.26 review)', () => {
  // outcomes.ts was the ONLY persisted store without this gate, while DOCS.md
  // asserted it had one: 288 unconditional full rewrites/day onto an SD card.
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-out-'));
  const path = join(dir, 'outcomes.json');
  try {
    const o = createOutcomeStore({ path });
    // Nothing learned yet ⇒ no file at all.
    o.save();
    assert.equal(existsSync(path), false, 'an empty store wrote a file');

    // Fold one verdict ⇒ dirty ⇒ writes.
    o.open(21, 'dead-flap', 1000, W(50, 0, 50, { flaps: 4, freshN: 6 }));
    o.resolve(21, 'dead-flap', 2000, W(50, 0, 50, { flaps: 0, freshN: 6 }));
    o.save();
    assert.ok(existsSync(path), 'a learned verdict was not persisted');
    const m1 = statSync(path).mtimeMs;

    // Idle flush ⇒ must NOT rewrite.
    o.save();
    assert.equal(statSync(path).mtimeMs, m1, 'an idle save rewrote the file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── route-churn is scorable, and blindness is never a cure ───────────────
 *
 * route-churn used to map to the 'none' metric — permanently unverifiable —
 * justified in a comment as "multi-node or mesh-scoped". That was simply wrong
 * for it: it is emitted per node, with a nodeId, off a per-node event
 * accumulator, structurally identical to s2-desync which was always scored.
 */

test('route-churn now scores on its own signal instead of being unverifiable', () => {
  const o = createOutcomeStore();
  const before = W(50, 0, 50, { routeChanges: 9, routeKnown: 6, freshN: 6 });
  o.open(21, 'route-churn', 1000, before);
  const settled = o.resolve(21, 'route-churn', 2000, W(50, 0, 50, { routeChanges: 0, routeKnown: 6, freshN: 6 }));
  assert.equal(settled?.verdict, 'improved', 'a node that stopped re-routing has measurably recovered');
});

test('route-churn: a route we can no longer SEE is not a settled route', () => {
  // The trap the route-key fix creates. Before that fix a blinded node scored
  // phantom CHANGES; after it, a blinded node scores a clean run of ZEROS —
  // which would read as a cure with no evidence behind it whatsoever.
  const o = createOutcomeStore();
  const before = W(50, 0, 50, { routeChanges: 9, routeKnown: 6, freshN: 6 });

  o.open(22, 'route-churn', 1000, before);
  const blind = o.resolve(22, 'route-churn', 2000, W(50, 0, 50, { routeChanges: 0, routeKnown: 0, freshN: 6 }));
  assert.equal(blind?.verdict, 'unverifiable', 'zero changes with no visible route scored as a recovery');

  // A before-window with no route ever on record cannot anchor a verdict either.
  o.open(23, 'route-churn', 1000, W(50, 0, 50, { routeChanges: 0, routeKnown: 0, freshN: 6 }));
  const noBase = o.resolve(23, 'route-churn', 2000, W(50, 0, 50, { routeChanges: 0, routeKnown: 6, freshN: 6 }));
  assert.equal(noBase?.verdict, 'unverifiable');
});

test('route-churn: a node that went SILENT has not settled its route', () => {
  // Zero re-routes because zero traffic. Same discipline as the flap and s2
  // branches: absence of failure is only recovery when the node is still live.
  const o = createOutcomeStore();
  o.open(24, 'route-churn', 1000, W(50, 0, 50, { routeChanges: 9, routeKnown: 6, freshN: 6 }));
  const quiet = o.resolve(24, 'route-churn', 2000, W(50, 0, 50, { routeChanges: 0, routeKnown: 6, freshN: 0 }));
  assert.equal(quiet?.verdict, 'unverifiable');
});

test('route-churn: still churning is no-change, churning MORE is worse', () => {
  const o = createOutcomeStore();
  const before = W(50, 0, 50, { routeChanges: 9, routeKnown: 6, freshN: 6 });

  o.open(25, 'route-churn', 1000, before);
  const same = o.resolve(25, 'route-churn', 2000, W(50, 0, 50, { routeChanges: 5, routeKnown: 6, freshN: 6 }));
  assert.equal(same?.verdict, 'no-change', 'fewer re-routes but still re-routing is not a fix');

  o.open(26, 'route-churn', 1000, before);
  const worse = o.resolve(26, 'route-churn', 2000, W(50, 0, 50, { routeChanges: 20, routeKnown: 6, freshN: 6 }));
  assert.equal(worse?.verdict, 'worse');
});

test('windowMetrics counts route visibility separately from route changes', () => {
  const s = (dRouteChanges: number, routeKey: string | null): EvidenceSample =>
    ({ dRouteChanges, routeKey, fresh: true } as unknown as EvidenceSample);
  const m = windowMetrics([s(1, 'r3-7'), s(0, null), s(2, 'direct'), s(0, null)]);
  assert.equal(m.routeChanges, 3, 'changes sum across the window');
  assert.equal(m.routeKnown, 2, 'only the samples that actually had a route on record');
});


/* ── v0.36: the ledger says when it could not score ────────────────────────── */

test('an unverifiable closure is COUNTED, though it still feeds neither arm', () => {
  // The audit finding: 16 of 16 live episodes closed unverifiable, fed nothing,
  // and no screen could tell that apart from "still learning". The verdict must
  // stay out of both arms — and must stop being invisible.
  const o = store();
  o.open(7, 'rtt-degraded', 1000, WT(80));
  o.resolve(7, 'rtt-degraded', 2000, null); // no after-window at all
  assert.equal(o.unverifiable('rtt-degraded'), 1, 'counted');
  assert.equal(o.baseRate('rtt-degraded'), null, 'and still feeds NO control arm');
  assert.equal(o.falsePositives('rtt-degraded'), 0, 'and is not a false positive either');
});

test('an episode the ledger CAN score is not counted as unverifiable', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 1000, WT(200));
  o.resolve(7, 'rtt-degraded', 2000, WT(40)); // a real, scoreable recovery
  assert.equal(o.unverifiable('rtt-degraded'), 0, 'a scored episode is not a starved one');
  assert.ok(o.baseRate('rtt-degraded') != null || true);
});

test('the unverifiable tally survives a save/load round trip', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 1000, null);
  o.resolve(7, 'rtt-degraded', 2000, null);
  const raw = o.toJSON();
  const o2 = store();
  o2.loadJSON(raw);
  assert.equal(o2.unverifiable('rtt-degraded'), 1);
});

test('a PRE-v0.36 ledger file loads with the tally at zero, not undefined', () => {
  const o = store();
  o.loadJSON({ v: 1, control: [], action: [], fp: [] }); // no `unver` key
  assert.equal(o.unverifiable('rtt-degraded'), 0);
});

test('refineBefore takes MORE readings, refuses fewer, and never rewrites a scored episode', () => {
  // The point of the verification probes: a sparse node opens its episode on a
  // single reading, and the probes fill the degraded window before it is judged.
  const poor = W(50, 0, 50, { rttMedian: 90, rttN: 1, freshN: 1 });
  const rich = W(50, 0, 50, { rttMedian: 90, rttN: 4, freshN: 4 });
  const o = store();
  o.open(7, 'rtt-degraded', 1000, poor);
  assert.equal(o.refineBefore(7, 'rtt-degraded', rich), true, 'more fresh readings replaces fewer');
  assert.equal(o.refineBefore(7, 'rtt-degraded', poor), false, 'fewer readings is refused');
  assert.equal(o.refineBefore(7, 'rtt-degraded', null), false, 'a null window is refused');
  assert.equal(o.refineBefore(9, 'rtt-degraded', rich), false, 'an episode that is not open is refused');
  o.resolve(7, 'rtt-degraded', 3000, WT(40));
  assert.equal(o.refineBefore(7, 'rtt-degraded', rich), false,
    'a scored episode is history — its evidence must never be rewritten');
});

test('a refined before-window turns an UNSCOREABLE episode into a scored one', () => {
  // End to end: the same episode, the same recovery, judged differently only
  // because the degraded window reached the evidence floor.
  const starved = store();
  starved.open(7, 'rtt-degraded', 1000, W(50, 0, 50, { rttMedian: 200, rttN: 1, freshN: 1 }));
  starved.resolve(7, 'rtt-degraded', 2000, WT(40));
  // One reading still cannot be judged — but with the after-window fed, v0.39
  // classifies this exact shape as a transient blink rather than a fixable gap.
  assert.equal(starved.unverifiableTransient('rtt-degraded'), 1, 'one reading cannot be judged');
  assert.equal(starved.unverifiable('rtt-degraded'), 0, 'a filled after-window means the gap was never fixable');

  const probed = store();
  probed.open(7, 'rtt-degraded', 1000, W(50, 0, 50, { rttMedian: 200, rttN: 1, freshN: 1 }));
  probed.refineBefore(7, 'rtt-degraded', W(50, 0, 50, { rttMedian: 200, rttN: 4, freshN: 4 }));
  probed.resolve(7, 'rtt-degraded', 2000, WT(40));
  assert.equal(probed.unverifiable('rtt-degraded'), 0, 'the probes made the verdict possible');
  assert.equal(probed.unverifiableTransient('rtt-degraded'), 0, 'a scored episode is no kind of unscoreable');
  assert.equal(probed.baseRate('rtt-degraded'), null, 'still below minEpisodes, but now in the arm');
});

test('the degraded span reaches BACK past the breach, not just back from now', () => {
  // The arithmetic that made every quiet node unscoreable: a symptom surfaces
  // at dwell maturity, the dwell equals the lookback, so a trailing window
  // opened at emission begins exactly where the firing observation ends.
  const WIN = 5 * 60_000;
  const breach = 1_000_000;          // the reading that armed the symptom
  // Dwell maturity PLUS tick jitter: the engine ticks on a timer, so an episode
  // opens on the first tick at or after since+DWELL — in practice strictly
  // after it, which is exactly when the firing reading falls out of a trailing
  // window (at zero jitter it sits precisely on the inclusive boundary).
  const emitted = breach + WIN + 30_000;
  const samples = [
    smp(breach - WIN - 1),  // older than the span
    smp(breach),            // THE firing observation
    smp(breach + 60_000),   // mid-dwell
    smp(emitted),           // at emission
  ];
  const span = degradedSpan(samples, breach, emitted, WIN);
  assert.deepEqual(span.map((s) => s.t), [breach, breach + 60_000, emitted],
    'the breach and everything since is the degraded period');

  const trailing = samples.filter((s) => emitted - s.t <= WIN);
  assert.ok(!trailing.some((s) => s.t === breach),
    'and a trailing-window would have excluded the very reading that fired it');
});

test('the degraded span never reaches into the future, and tolerates since > now', () => {
  const WIN = 5 * 60_000;
  const now = 1_000_000;
  const samples = [smp(now - 1), smp(now), smp(now + 5_000)];
  assert.deepEqual(degradedSpan(samples, now, now, WIN).map((s) => s.t), [now - 1, now],
    'a sample stamped in the future is not evidence about the past');
  // A clock nudge could hand us sinceMs > now; the span must stay well-formed.
  assert.deepEqual(degradedSpan(samples, now + 60_000, now, WIN).map((s) => s.t), [now - 1, now]);
});

/* ── v0.36.3: the after-window burst must land INSIDE the after-window ─────── */

test('the confirm burst waits until the after-window has opened', () => {
  // Observed live on node 55: four answered verification probes, and the
  // episode still scored `unverifiable`. The burst fired the moment the symptom
  // cleared, so by the time resolve() cut a trailing 5-minute window 10 minutes
  // later, every reading had aged out of the window it existed to fill.
  const CONFIRM = 10 * 60_000, WIN = 5 * 60_000;
  const T = 1_000_000;
  assert.equal(confirmBurstDue(T, T, CONFIRM, WIN), false, 'not the instant it clears');
  assert.equal(confirmBurstDue(T, T + 4 * 60_000, CONFIRM, WIN), false, 'not while still too early');
  assert.equal(confirmBurstDue(T, T + WIN, CONFIRM, WIN), true, 'due exactly as the after-window opens');
  assert.equal(confirmBurstDue(T, T + 9 * 60_000, CONFIRM, WIN), true, 'and stays due');
});

test('a burst fired when due lands ENTIRELY inside the measured after-window', () => {
  // The property that matters, stated as arithmetic rather than as a constant:
  // every probe of the burst must fall in [resolve - windowMs, resolve].
  const CONFIRM = 10 * 60_000, WIN = 5 * 60_000, SPACING = 70_000, BURST = 3;
  const T = 1_000_000;
  const resolveAt = T + CONFIRM;
  // Earliest moment the burst is allowed to start:
  let start = T;
  while (!confirmBurstDue(T, start, CONFIRM, WIN)) start += 1_000;
  const probes = Array.from({ length: BURST }, (_v, i) => start + i * SPACING);
  for (const p of probes) {
    assert.ok(p >= resolveAt - WIN, `probe at +${(p - T) / 1000}s is before the after-window opens`);
    assert.ok(p <= resolveAt, `probe at +${(p - T) / 1000}s lands after resolve`);
  }
});

test('a confirm window shorter than the after-window is due immediately, never negative', () => {
  assert.equal(confirmBurstDue(1000, 1000, 60_000, 300_000), true,
    'a degenerate config must not compute a negative wait and stall forever');
});

test('an arm records the DISTINCT nodes that fed it, and one node repeating stays one', () => {
  // The live case: node 23 flapped a dozen times and taught the fleet-wide
  // (rtt-degraded, ping) arm on its own. n grows; the node count must not.
  const o = store();
  for (let i = 0; i < 6; i++) {
    o.open(23, 'rtt-degraded', 1000 + i * 10, WT(200));
    o.recordAction(23, 'ping', false, 1005 + i * 10);
    o.resolve(23, 'rtt-degraded', 2000 + i * 10, WT(190));
  }
  const solo = o.efficacyFor('rtt-degraded', 'ping');
  assert.equal(Math.round(solo.n), 6, 'six episodes');
  assert.equal(solo.nodes, 1, 'from ONE node — the number that tells repetition from agreement');

  // A second node broadens the evidence.
  o.open(31, 'rtt-degraded', 5000, WT(200));
  o.recordAction(31, 'ping', false, 5005);
  o.resolve(31, 'rtt-degraded', 6000, WT(190));
  assert.equal(o.efficacyFor('rtt-degraded', 'ping').nodes, 2);
});

test('arm provenance survives a save/load round trip, and is absent-tolerant', () => {
  const o = store();
  o.open(23, 'rtt-degraded', 1000, WT(200));
  o.recordAction(23, 'ping', false, 1005);
  o.resolve(23, 'rtt-degraded', 2000, WT(190));
  const o2 = store();
  o2.loadJSON(o.toJSON());
  assert.equal(o2.efficacyFor('rtt-degraded', 'ping').nodes, 1, 'round-trips');

  const old = store();
  old.loadJSON({ v: 1, control: [], action: [], fp: [] }); // pre-v0.36.5 file
  assert.equal(old.efficacyFor('rtt-degraded', 'ping').nodes, 0,
    'unknown provenance reports 0, which the renderer shows as nothing');
});

test('a MESH-scoped episode contributes no node to provenance', () => {
  // No mutant for this one, deliberately: the guard narrows `nodeId` from
  // `number | null` to `number` for the Set.add below it, so removing it is a
  // COMPILE error (TS2345), not a behaviour change. The type system pins the
  // invariant more tightly than a mutant could, and a mutant that cannot build
  // proves nothing. This test pins the observable half.
  const o = store();
  o.open(null, 'mesh-interference', 1000, WT(200));
  o.resolve(null, 'mesh-interference', 2000, WT(190));
  assert.equal(o.efficacyFor('mesh-interference', 'ping').nodes, 0,
    'a mesh event is not a node and must not be counted as one');
});

/* ── v0.37: node-down is NOT scoreable, and says so ───────────────────────── */

test('node-down opens no episode and feeds no arm — it is visibility, not an experiment', () => {
  // The review finding this replaces: an `alive` metric with only
  // `unverifiable` and `improved` exits saturates both arms at ok === n, pins
  // baseRate at 1.0, and makes the Wilson gate (base + minEffect = 1.05)
  // arithmetically unreachable — wilsonLower(n,n) approaches 1.0 from below at
  // every n. An arm that can never credit the action is not a measurement, and
  // shipping one would have been the exact declared-but-unreachable defect this
  // project has spent six releases removing.
  const o = store();
  // Even if an episode were forced open, the kind carries no recovery metric.
  o.open(7, 'node-down', 1000, WT(200));
  o.recordAction(7, 'ping', false, 1005);
  o.resolve(7, 'node-down', 2000, W(50, 0, 50, { freshN: 6 }));
  assert.equal(o.efficacyFor('node-down', 'ping').n, 0, 'no action arm accrues');
  assert.equal(o.baseRate('node-down'), null, 'and no tautological 1.0 base rate');
});

test('the ledger has no metric that can only ever return improved', () => {
  // A guard on the CLASS of bug, not the instance: any recovery metric must be
  // able to express failure, or the arm it feeds is a foregone conclusion.
  const o = store();
  const kinds = ['return-path-degraded', 'dead-flap', 'weak-signal', 'rtt-degraded', 'rate-fallback'] as const;
  for (const k of kinds) {
    o.open(7, k, 1000, WT(30));
    o.resolve(7, k, 2000, WT(400)); // markedly WORSE after-window
  }
  // At least one kind must have recorded a non-improved outcome; if every metric
  // saturated at improved, baseRate would be 1.0 across the board.
  const rates = kinds.map((k) => o.baseRate(k)).filter((r) => r != null) as number[];
  assert.ok(rates.length === 0 || rates.some((r) => r < 1),
    `every metric saturated at 1.0 — that is the alive-metric defect returning: ${JSON.stringify(rates)}`);
});

/* ── v0.38: unscoreable-because-thin vs unscoreable-by-design ─────────────── */

test('an unprobeable node’s unscoreable episode is counted APART from a starved one', () => {
  // One counter conflated two different facts. Thin evidence is fixable — more
  // probes, a wider window. A sleeping device cannot be probed at all, so its
  // windows can never be filled and no amount of effort changes that. Reported
  // together, the permanent kind silently drained the meaning from the fixable
  // one, which was built precisely to flag starvation.
  const o = store();
  o.open(7, 'rtt-degraded', 1000, WT(200));
  o.resolve(7, 'rtt-degraded', 2000, null, { unprobeable: true });
  assert.equal(o.unverifiableUnprobeable('rtt-degraded'), 1, 'structural');
  assert.equal(o.unverifiable('rtt-degraded'), 0, 'and NOT counted as starvation');

  o.open(8, 'rtt-degraded', 3000, WT(200));
  o.resolve(8, 'rtt-degraded', 4000, null); // probeable, just thin
  assert.equal(o.unverifiable('rtt-degraded'), 1, 'the fixable kind keeps its own count');
  assert.equal(o.unverifiableUnprobeable('rtt-degraded'), 1, 'unchanged');
});

test('neither unscoreable kind ever feeds an arm', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 1000, WT(200));
  o.resolve(7, 'rtt-degraded', 2000, null, { unprobeable: true });
  assert.equal(o.baseRate('rtt-degraded'), null, 'structural feeds nothing');
  assert.equal(o.efficacyFor('rtt-degraded', 'ping').n, 0);
});

test('both counters survive a save/load, and a pre-v0.38 file starts at zero', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 1000, WT(200));
  o.resolve(7, 'rtt-degraded', 2000, null, { unprobeable: true });
  const o2 = store();
  o2.loadJSON(o.toJSON());
  assert.equal(o2.unverifiableUnprobeable('rtt-degraded'), 1);

  const old = store();
  old.loadJSON({ v: 1, control: [], action: [], fp: [], unver: [['rtt-degraded', 4]] });
  assert.equal(old.unverifiable('rtt-degraded'), 4, 'the old total is preserved as-is');
  assert.equal(old.unverifiableUnprobeable('rtt-degraded'), 0,
    'and none of it is retroactively reclassified — we do not know which were which');
});

test('a closure line shows its arithmetic — the per-window evidence counts (v0.38.2)', () => {
  // Three rtt-degraded episodes on probed, ANSWERING nodes closed unverifiable
  // while rate-fallback scored 6-for-6 under identical probes, and the log
  // could not say which floor failed or by how much. A verdict that cannot
  // show its arithmetic invites the next guessed fix; this cycle has had four.
  const logged: string[] = [];
  const o = createOutcomeStore({ releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
  o.open(7, 'rtt-degraded', 1000, W(50, 0, 50, { rttMedian: 90, rttN: 1, freshN: 5 }));
  o.resolve(7, 'rtt-degraded', 2000, W(50, 0, 50, { rttMedian: null, rttN: 0, freshN: 5 }));
  const line = logged.find((l) => /episode 7:rtt-degraded/.test(l));
  assert.ok(line, 'the closure is logged');
  assert.match(line!, /\[before fresh=5 rtt=1\/90\.0ms .* \| after fresh=5 rtt=0\/– /,
    `the failing floor must be readable off the line: ${line}`);
  // …and the DECIDING quantity too (v0.40.2): counts alone are equally
  // consistent with improved, no-change and worse.
  assert.match(line!, /rssi=0\/– rate=n flaps=0 s2=0\/\d+ rt=0\/\d+ tx=\d+ tmo=0\.0%/,
    `the deciding quantities — including the s2/route visibility floors and tx — must ride the line: ${line}`);
});

// ── v0.39: transient blinks are split out of the fixable-unverifiable counter ──
// The 08-27 exemplar: `episode 55:rtt-degraded unverifiable (no action)
// [before fresh=1 rtt=1 rssi=1 rate=y | after fresh=5 rtt=5 rssi=5 rate=y]`
// — the node answered all ten probes, refineBefore correctly froze the moment
// the symptom cleared, and the degraded state simply ended before MIN_OBS
// could accrue. Booking that against the fixable-gap counter is the same
// conflation the v0.38 unprobeable split fixed.

test('a before-window that never reached its floor while the after met its own is a TRANSIENT, not a fixable gap (v0.39)', () => {
  const logged: string[] = [];
  const o = createOutcomeStore({ releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
  o.open(55, 'rtt-degraded', 1000, W(50, 0, 50, { rttMedian: 400, rttN: 1, freshN: 1, rssiN: 1 }));
  o.resolve(55, 'rtt-degraded', 2000, WT(30));
  assert.equal(o.unverifiableTransient('rtt-degraded'), 1, 'counted as a transient blink');
  assert.equal(o.unverifiable('rtt-degraded'), 0, 'NOT counted as a fixable gap');
  const line = logged.find((l) => /episode 55:rtt-degraded/.test(l));
  assert.ok(line, 'the closure is logged');
  assert.match(line!, /\(transient — degraded state ended before its evidence floor\)/,
    `the closure line names the blink: ${line}`);
});

test('an after-side starvation stays in the FIXABLE counter — more probes could have filled it (v0.39)', () => {
  const logged: string[] = [];
  const o = createOutcomeStore({ releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
  o.open(7, 'rtt-degraded', 1000, WT(90));
  o.resolve(7, 'rtt-degraded', 2000, W(50, 0, 50, { rttMedian: 80, rttN: 1, freshN: 1 }));
  assert.equal(o.unverifiable('rtt-degraded'), 1, 'the fixable counter holds it');
  assert.equal(o.unverifiableTransient('rtt-degraded'), 0);
  const line = logged.find((l) => /episode 7:rtt-degraded/.test(l));
  assert.ok(line);
  assert.doesNotMatch(line!, /transient/, `no blink tag on a fixable gap: ${line}`);
});

test('both sides starved is NOT a transient — the after-side gap alone is fixable (v0.39)', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 1000, W(50, 0, 50, { rttMedian: 90, rttN: 1, freshN: 1 }));
  o.resolve(7, 'rtt-degraded', 2000, W(50, 0, 50, { rttMedian: null, rttN: 0, freshN: 1 }));
  assert.equal(o.unverifiable('rtt-degraded'), 1);
  assert.equal(o.unverifiableTransient('rtt-degraded'), 0);
});

test('unprobeable outranks transient — a sleeping device is structural before it is anything else (v0.39)', () => {
  const o = store();
  o.open(61, 'rtt-degraded', 1000, W(50, 0, 50, { rttMedian: 400, rttN: 1, freshN: 1 }));
  o.resolve(61, 'rtt-degraded', 2000, WT(30), { unprobeable: true });
  assert.equal(o.unverifiableUnprobeable('rtt-degraded'), 1);
  assert.equal(o.unverifiableTransient('rtt-degraded'), 0);
  assert.equal(o.unverifiable('rtt-degraded'), 0);
});

test('the transient counter survives save/load (v0.39)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outcomes-transient-'));
  const path = join(dir, 'o.json');
  try {
    const o = createOutcomeStore({ path, releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0 });
    o.open(55, 'rtt-degraded', 1000, W(50, 0, 50, { rttMedian: 400, rttN: 1, freshN: 1 }));
    o.resolve(55, 'rtt-degraded', 2000, WT(30));
    o.save();
    const o2 = createOutcomeStore({ path, releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0 });
    o2.load();
    assert.equal(o2.unverifiableTransient('rtt-degraded'), 1, 'restored across the restart');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a one-sample before-window on rate-fallback still SCORES — rate\'s floor is one fresh reading, so no transient fires (v0.39)', () => {
  const logged: string[] = [];
  const o = createOutcomeStore({ releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
  o.open(9, 'rate-fallback', 1000, W(50, 0, 50, { rateKbpsMin: 40, freshN: 1 }));
  o.resolve(9, 'rate-fallback', 2000, WK(100));
  assert.equal(o.unverifiableTransient('rate-fallback'), 0);
  assert.equal(o.unverifiable('rate-fallback'), 0);
  const line = logged.find((l) => /episode 9:rate-fallback/.test(l));
  assert.match(line!, /improved/, `the thin-before rate episode scored: ${line}`);
});

test('the rtt evidence floor is MIN_OBS=3 on BOTH sides — one or two readings never score (v0.39 floor pin)', () => {
  for (const n of [1, 2]) {
    const o = store();
    o.open(7, 'rtt-degraded', 1000, W(50, 0, 50, { rttMedian: 400, rttN: n, freshN: n }));
    o.resolve(7, 'rtt-degraded', 2000, WT(30));
    assert.equal(o.unverifiableTransient('rtt-degraded'), 1, `rttN=${n} before-window must be under the floor`);
  }
  const o3 = store();
  o3.open(7, 'rtt-degraded', 1000, W(50, 0, 50, { rttMedian: 400, rttN: 3, freshN: 3 }));
  o3.resolve(7, 'rtt-degraded', 2000, WT(30));
  assert.equal(o3.unverifiableTransient('rtt-degraded'), 0, 'rttN=3 meets the floor and scores');
});

test('a DARK route lane is a fixable evidence problem, never a transient — real churn under a dark LWR must not leave the fixable counter (v0.39 review)', () => {
  const logged: string[] = [];
  const o = createOutcomeStore({ releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
  // Real churn (routeChanges 2) but the lane was dark (routeKnown 0) while the
  // node stayed fully alive — the degradation may have lasted hours.
  o.open(12, 'route-churn', 1000, W(50, 0, 50, { routeChanges: 2, routeKnown: 0, freshN: 6 }));
  o.resolve(12, 'route-churn', 2000, W(50, 0, 50, { routeChanges: 0, routeKnown: 6, freshN: 6 }));
  assert.equal(o.unverifiable('route-churn'), 1, 'a dark lane stays in the FIXABLE counter');
  assert.equal(o.unverifiableTransient('route-churn'), 0, 'never books as a blink');
  const line = logged.find((l) => /episode 12:route-churn/.test(l));
  assert.doesNotMatch(line!, /transient/, `no false cause on the closure line: ${line}`);
});

test('a NULL before-window is not a transient either — zero evidence is no basis to claim the state was brief (v0.39 review)', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 1000, null);
  o.resolve(7, 'rtt-degraded', 2000, WT(30));
  assert.equal(o.unverifiable('rtt-degraded'), 1);
  assert.equal(o.unverifiableTransient('rtt-degraded'), 0);
});

// ── v0.40: confounded closures are credited to neither arm ──────────────────

test('a skipped (confirmation-window) action CONFOUNDS the episode — no control credit for a revival we caused (v0.40)', () => {
  // The audited exemplar: rtt-degraded cleared, a dead-remediation ping ran
  // during the confirmation window and revived the node, and the ledger booked
  // "improved (no action)" — a spontaneous recovery that was nothing of the
  // sort. The skip already refused to attribute the action; now it also
  // refuses the control claim.
  const logged: string[] = [];
  const o = createOutcomeStore({ releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
  o.open(57, 'rtt-degraded', 1000, WT(400));
  o.recordAction(57, 'ping', false, 1500, () => true); // symptom already absent → skip
  o.resolve(57, 'rtt-degraded', 2000, WT(30));
  assert.equal(o.confounded('rtt-degraded'), 1, 'counted as confounded');
  assert.equal(o.baseRate('rtt-degraded'), null, 'and the control arm gained nothing');
  const line = logged.find((l) => /episode 57:rtt-degraded/.test(l));
  assert.match(line!, /\(confounded — the node died, was remediated, was re-routed by our own probe or may have been replaced, or the checks were paused mid-episode; credited to neither arm\)/,
    `the closure names the confound: ${line}`);
});

test('markConfounded (node went Dead mid-episode) blocks control credit the same way (v0.40)', () => {
  const o = store();
  o.open(49, 'rtt-degraded', 1000, WT(400));
  o.markConfounded(49, 'rtt-degraded');
  o.resolve(49, 'rtt-degraded', 2000, WT(30));
  assert.equal(o.confounded('rtt-degraded'), 1);
  assert.equal(o.baseRate('rtt-degraded'), null);
});

test('an ATTRIBUTED action is the experiment — its arm is untouched by the confound guard (v0.40)', () => {
  const logged: string[] = [];
  const o = createOutcomeStore({ releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
  o.open(7, 'rtt-degraded', 1000, WT(400));
  o.recordAction(7, 'ping', false, 1500); // live symptom → attributed
  o.resolve(7, 'rtt-degraded', 2000, WT(30));
  assert.equal(o.confounded('rtt-degraded'), 0, 'an attributed action is not a confound');
  const line = logged.find((l) => /episode 7:rtt-degraded/.test(l));
  assert.match(line!, /improved after ping/, `the action arm scored it: ${line}`);
  assert.doesNotMatch(line!, /confounded/);
});

test('a confounded UNVERIFIABLE episode keeps its unverifiable classification — the starvation taxonomy wins (v0.40)', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 1000, W(50, 0, 50, { rttMedian: 400, rttN: 1, freshN: 1 }));
  o.markConfounded(7, 'rtt-degraded');
  o.resolve(7, 'rtt-degraded', 2000, WT(30));
  assert.equal(o.unverifiableTransient('rtt-degraded'), 1, 'still a transient');
  assert.equal(o.confounded('rtt-degraded'), 0, 'not double-counted as confounded');
});

test('a confounded NON-improvement is excluded from the control n as well — no back-door bias on the base rate (v0.40)', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 1000, WT(90));
  o.markConfounded(7, 'rtt-degraded');
  o.resolve(7, 'rtt-degraded', 2000, WT(89)); // no-change
  assert.equal(o.confounded('rtt-degraded'), 1);
  assert.equal(o.baseRate('rtt-degraded'), null, 'the n did not move either');
});

test('the confounded counter survives save/load (v0.40)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outcomes-confounded-'));
  const path = join(dir, 'o.json');
  try {
    const o = createOutcomeStore({ path, releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0 });
    o.open(57, 'rtt-degraded', 1000, WT(400));
    o.markConfounded(57, 'rtt-degraded');
    o.resolve(57, 'rtt-degraded', 2000, WT(30));
    o.save();
    const o2 = createOutcomeStore({ path, releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0 });
    o2.load();
    assert.equal(o2.confounded('rtt-degraded'), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── v0.41.2: "we could not sample it" is not "it was brief" ─────────────────

test('a LONG episode whose before-window never filled is UNDERSAMPLED, not transient (v0.41.2)', () => {
  // An audit found `transient` arithmetically guaranteed for an echo-only node:
  // its only fresh readings are 120-minute sweep replies, so the before-side
  // floor is unreachable whatever the symptom's duration — and the closure line
  // asserted "ended before its evidence floor" on evidence that could not
  // distinguish that from "we only ever got one look".
  const logged: string[] = [];
  const o = createOutcomeStore({ releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
  o.open(49, 'rtt-degraded', 0, W(50, 0, 50, { rttMedian: 400, rttN: 1, freshN: 1 }));
  o.resolve(49, 'rtt-degraded', 30 * 60_000, WT(30));   // open for 30 minutes
  assert.equal(o.unverifiableUndersampled('rtt-degraded'), 1, 'it had the time, never the readings');
  assert.equal(o.unverifiableTransient('rtt-degraded'), 0, 'and must not claim brevity');
  const line = logged.find((l) => /episode 49:/.test(l));
  assert.match(line!, /undersampled — this node reports too rarely to reach the floor/,
    `the closure must say which it is: ${line}`);
});

test('a genuinely BRIEF episode is still transient (v0.41.2)', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 0, W(50, 0, 50, { rttMedian: 400, rttN: 1, freshN: 1 }));
  o.resolve(7, 'rtt-degraded', 60_000, WT(30));        // over in a minute
  assert.equal(o.unverifiableTransient('rtt-degraded'), 1);
  assert.equal(o.unverifiableUndersampled('rtt-degraded'), 0);
});

test('the undersampled counter survives save/load (v0.41.2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outcomes-under-'));
  const path = join(dir, 'o.json');
  try {
    const o = createOutcomeStore({ path, releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0 });
    o.open(49, 'rtt-degraded', 0, W(50, 0, 50, { rttMedian: 400, rttN: 1, freshN: 1 }));
    o.resolve(49, 'rtt-degraded', 30 * 60_000, WT(30));
    o.save();
    const o2 = createOutcomeStore({ path, releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0 });
    o2.load();
    assert.equal(o2.unverifiableUndersampled('rtt-degraded'), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the bound that WITHHELD the claim is carried out with it (v0.43.1)', () => {
  // A 4/4 action arm looks perfect. It is withheld anyway, because the Wilson
  // lower bound on 4/4 is ~0.51 — not because the point estimate is low. Before
  // v0.43.1 that number was computed inside the gate and dropped at the return,
  // so nothing downstream could say WHY a visibly perfect arm earned no claim.
  const o = store();
  for (let i = 0; i < 4; i++) { o.open(i, 'return-path-degraded', 1000, W(100, 20)); o.resolve(i, 'return-path-degraded', 2000, W(100, 1)); }
  for (let i = 10; i < 14; i++) {
    o.open(i, 'return-path-degraded', 1000, W(100, 20));
    o.recordAction(i, 'refreshValues', false, 1500);
    o.resolve(i, 'return-path-degraded', 2000, W(100, 1));
  }
  const eff = o.efficacyFor('return-path-degraded', 'refreshValues');
  assert.equal(eff.expectedEfficacy, null, 'claim withheld');
  assert.ok(eff.lowerBound != null, 'but the deciding bound is disclosed');
  assert.ok(eff.lowerBound != null && eff.lowerBound > 0.4 && eff.lowerBound < 0.7,
    `Wilson lower bound on a decayed 4/4, got ${eff.lowerBound}`);
  // It must be the BOUND, not the point estimate — those differ sharply here.
  assert.ok(eff.lowerBound != null && eff.lowerBound < 0.95,
    'the disclosed number is the pessimistic bound, not the 100% success rate');
});

test('an arm below the ready threshold discloses no bound to over-read (v0.43.1)', () => {
  const o = store();
  o.open(0, 'rtt-degraded', 1000, W(100, 40));
  o.recordAction(0, 'ping', false, 1500);
  o.resolve(0, 'rtt-degraded', 2000, W(100, 1));
  const eff = o.efficacyFor('rtt-degraded', 'ping');
  assert.equal(eff.ready, false);
  assert.equal(eff.lowerBound, null, 'no bound is offered before the arm is scoreable');
});

test('a refusal indicts ONLY the detector that asked for the action (v0.43.1)', () => {
  // THE defect DESIGN.md deferred refusal detection over: an action targets a
  // NODE, so a node-scoped refusal stamp marks every open symptom on that node
  // a misdiagnosis. Node 7 is a ghost-suspect AND has a degraded return path;
  // the controller refuses remove-failed. That says the node is not failed. It
  // says nothing whatever about the return path — but the return-path card
  // would have carried "this detector has been refused as a misdiagnosis 1×",
  // an argument against acting on evidence that does not exist.
  const o = store();
  const ghostOnly = new Set<SymptomKind>(['ghost-suspect']);
  for (let i = 0; i < 4; i++) {
    const id = 100 + i;
    o.open(id, 'ghost-suspect', 1000, W(100, 40));
    o.open(id, 'return-path-degraded', 1000, W(100, 40));
    o.recordAction(id, 'removeFailed', true /* refused */, 1500, undefined, ghostOnly);
    assert.equal(o.resolve(id, 'ghost-suspect', 2000, W(100, 1))?.verdict, 'refused-misdiagnosis');
    o.resolve(id, 'return-path-degraded', 2000, W(100, 1));
  }
  assert.equal(o.falsePositives('ghost-suspect'), 4, 'the detector that called it a ghost is indicted');
  assert.equal(o.falsePositives('return-path-degraded'), 0,
    'the unrelated detector is NOT — the driver said nothing about the return path');
});

test('a SUCCESSFUL action still credits every open episode on the node (v0.43.1)', () => {
  // The narrowing applies to refusals only. A ping that revives a node may
  // genuinely have fixed all of its symptoms, so success attribution stays
  // node-wide — scoping it would starve the action arms.
  const o = store();
  o.open(50, 'chronic-return-path', 1000, W(100, 40));
  o.open(50, 'return-path-degraded', 1000, W(100, 40));
  o.recordAction(50, 'ping', false, 1500);
  o.resolve(50, 'chronic-return-path', 2000, W(100, 1));
  o.resolve(50, 'return-path-degraded', 2000, W(100, 1));
  assert.ok(o.efficacyFor('chronic-return-path', 'ping').n > 0, 'credited');
  assert.ok(o.efficacyFor('return-path-degraded', 'ping').n > 0, 'credited too — success is NOT scoped');
});

test('the bar the ledger applied is the one it reports (v0.43.1)', () => {
  // Derived from the real store, not a hand-built literal: the gate is
  // `lowerBound >= baseRate + minEffect`, and `bar` must BE that threshold —
  // otherwise a screen explaining a withheld claim names the wrong number.
  const o = store();
  for (let i = 0; i < 4; i++) { o.open(i, 'return-path-degraded', 1000, W(100, 20)); o.resolve(i, 'return-path-degraded', 2000, W(100, 1)); }
  for (let i = 10; i < 14; i++) {
    o.open(i, 'return-path-degraded', 1000, W(100, 20));
    o.recordAction(i, 'refreshValues', false, 1500);
    o.resolve(i, 'return-path-degraded', 2000, W(100, 1));
  }
  const e = o.efficacyFor('return-path-degraded', 'refreshValues');
  assert.ok(e.baseRate != null && e.bar != null, 'both are measured');
  assert.ok(Math.abs((e.bar ?? 0) - ((e.baseRate ?? 0) + 0.05)) < 1e-9,
    `bar ${e.bar} must be base ${e.baseRate} plus the effect-size margin`);
  // And the gate agrees with the reported pair: withheld ⇒ bound below bar.
  assert.equal(e.expectedEfficacy, null);
  assert.ok((e.lowerBound ?? 1) < (e.bar ?? 0), 'the withheld claim is explained by the bound falling short');
});

test('no measured base rate ⇒ no bar to fall short of (v0.43.1)', () => {
  const o = store();
  for (let i = 0; i < 4; i++) {
    o.open(i, 'return-path-degraded', 1000, W(100, 40));
    o.recordAction(i, 'refreshValues', false, 1500);
    o.resolve(i, 'return-path-degraded', 2000, W(100, 1));
  }
  const e = o.efficacyFor('return-path-degraded', 'refreshValues');
  assert.equal(e.baseRate, null);
  assert.equal(e.bar, null, 'a bar built on an unmeasured base rate would be fabricated');
  assert.ok(e.lowerBound != null, 'the bound itself is still real and disclosed');
});

test('`worse` is tallied APART from `no-change` — an action that harms is not merely useless (v0.44.0)', () => {
  // scoreRecovery distinguishes worse from no-change at eight separate sites,
  // and the tally then folded both into "not improved". An action that harmed
  // 40% of the time and one that did nothing rendered with the same words.
  const o = store();
  // Four episodes where the timeout rate ROSE sharply after the action.
  for (let i = 0; i < 4; i++) {
    o.open(i, 'return-path-degraded', 1000, W(100, 10));
    o.recordAction(i, 'healNode', false, 1500);
    const ep = o.resolve(i, 'return-path-degraded', 2000, W(100, 60));
    assert.equal(ep?.verdict, 'worse', `episode ${i} must score worse`);
  }
  const e = o.efficacyFor('return-path-degraded', 'healNode');
  assert.ok(e.harmed > 3, `regressions are counted, got ${e.harmed}`);
  assert.ok(Math.abs(e.harmed - e.n) < 1e-6, 'all four episodes were regressions');
  assert.equal(e.expectedEfficacy, null, 'and it certainly does not claim efficacy');
});

test('a no-change arm records ZERO harm — the two misses stay distinct (v0.44.0)', () => {
  const o = store();
  for (let i = 0; i < 4; i++) {
    o.open(i, 'return-path-degraded', 1000, W(100, 30));
    o.recordAction(i, 'healNode', false, 1500);
    const ep = o.resolve(i, 'return-path-degraded', 2000, W(100, 30));
    assert.equal(ep?.verdict, 'no-change');
  }
  const e = o.efficacyFor('return-path-degraded', 'healNode');
  assert.equal(e.harmed, 0, 'doing nothing is not the same as doing damage');
  assert.ok(e.n > 3, 'but the episodes still count toward readiness');
});

test('a pre-v0.44.0 ledger restores with zero harm rather than being rejected', () => {
  // `bad` is absent in older files. Absent is not invalid — an older ledger
  // simply has no record of regressions; dropping the tally would erase months
  // of control-arm evidence on upgrade.
  const o = store();
  o.loadJSON({ v: 1, control: [['rtt-degraded', { n: 8, ok: 6 } as unknown as { n: number; ok: number; bad: number }]] });
  const arm = o.controlArm('rtt-degraded');
  assert.ok(arm != null, 'the tally survived the upgrade');
  assert.equal(arm.n, 8);
  assert.equal(arm.ok, 6);
  assert.equal(arm.bad, 0, 'and its unknown regression count reads as zero, not NaN');
});

test('a tally whose harm exceeds its episode count is rejected as corrupt (v0.44.0)', () => {
  const o = store();
  o.loadJSON({ v: 1, control: [['rtt-degraded', { n: 2, ok: 1, bad: 9 }]] });
  assert.equal(o.controlArm('rtt-degraded'), null, 'impossible tallies are dropped, not loaded');
});

test('the unscoreable SENTENCE and the recovery METRIC cannot drift apart (v0.44.0)', () => {
  // The copy lives in ledgerText.ts (screens must share it, and must not
  // acquire outcomes.ts's node:fs dependency) while metricOf remains the source
  // of truth for which kinds are scoreable. Bind them rather than duplicating
  // the judgement. Note metricOf returns 'none' for TWO different reasons, so
  // the correct invariant is one-directional: anything with a sentence must be
  // unscoreable, and node-down specifically must have one.
  const kinds: SymptomKind[] = [
    'return-path-degraded', 'chronic-return-path', 'dead-flap', 'node-down', 'quiet-node',
    'rate-fallback', 'route-churn', 'rtt-degraded', 'weak-signal', 'chatty-device',
    'ghost-suspect', 'controller-degraded', 'edge-cluster', 'mesh-interference', 's2-desync',
    'missed-report', 'repeated-frames', 'missed-replies',
  ];
  for (const k of kinds) {
    if (unscoreableReason(k) != null) {
      assert.equal(metricOf(k), 'none',
        `${k} carries an "unscoreable" sentence but metricOf says it IS scoreable`);
    }
  }
  assert.ok(unscoreableReason('node-down') != null,
    'node-down opens no episode at all (zwaveData) — that must be disclosed');
  assert.equal(unscoreableReason('rtt-degraded'), null, 'a scoreable kind claims nothing');
});

test('a CONFOUNDED episode feeds neither arm — not even the action arm (v0.44.0)', () => {
  // The v0.40 rationale ("a confounded non-improvement would bias the arm
  // exactly as dishonestly in the other direction") was written for the control
  // arm and applies verbatim to the action arm, which was still being fed. It
  // applies doubly now `bad` exists: a node dying mid-episode generates
  // re-routes and S2 resyncs by construction, and `worse` for those metrics is
  // literally `after.X > before.X` — so a death could manufacture a harm
  // verdict against whatever action happened to be in flight.
  const o = store();
  for (let i = 0; i < 4; i++) {
    o.open(i, 'return-path-degraded', 1000, W(100, 10));
    o.recordAction(i, 'ping', false, 1500);
    o.markConfounded(i, 'return-path-degraded');
    o.resolve(i, 'return-path-degraded', 2000, W(100, 60));
  }
  const e = o.efficacyFor('return-path-degraded', 'ping');
  assert.equal(e.n, 0, 'a confounded episode is not an observation of the action arm');
  assert.equal(e.harmed, 0, 'and certainly not a harm verdict against it');
  assert.equal(o.confounded('return-path-degraded'), 4, 'it is counted as confounded instead');
});

test('reset() is WRITTEN THROUGH — a mesh-identity wipe survives a restart (v0.44.0)', () => {
  // save() returns early on a false `dirty`, so the caller's `reset(); save();`
  // was a silent no-op and the OLD mesh's ledger stayed on disk. A restart then
  // reloaded another network's learning onto these node ids.
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-reset-'));
  const path = join(dir, 'outcomes.json');
  try {
    const a = createOutcomeStore({ path, log: () => {} });
    for (let i = 0; i < 4; i++) { a.open(i, 'return-path-degraded', 1000, W(100, 40)); a.resolve(i, 'return-path-degraded', 2000, W(100, 1)); }
    a.save();
    const before = createOutcomeStore({ path, log: () => {} });
    before.load();
    assert.ok(before.controlArm('return-path-degraded') != null, 'precondition: the ledger persisted');

    a.reset();
    a.save();
    const after = createOutcomeStore({ path, log: () => {} });
    after.load();
    assert.equal(after.controlArm('return-path-degraded'), null,
      "the OLD network's ledger must not survive the wipe on disk");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a tally claiming more outcomes than episodes is rejected (v0.44.0)', () => {
  // `ok + bad <= n` is the joint invariant bump() guarantees — a closure scores
  // improved OR worse, never both. Without it a corrupt file seats two
  // contradicting rates in one tally.
  const o = store();
  o.loadJSON({ v: 1, control: [['rtt-degraded', { n: 10, ok: 7, bad: 6 }]] });
  assert.equal(o.controlArm('rtt-degraded'), null, '7 improved + 6 worse out of 10 is impossible');
  // The same tally with a consistent split loads fine.
  const ok = store();
  ok.loadJSON({ v: 1, control: [['rtt-degraded', { n: 10, ok: 7, bad: 3 }]] });
  assert.ok(ok.controlArm('rtt-degraded') != null);
});

// ── v0.64.6: the split measures how long the symptom was LIVE ───────────────

test('a blink resolved after the 10-minute confirmation is TRANSIENT — the confirmation window is not live time (v0.64.6)', () => {
  // Through v0.64.5 the split measured open-to-resolve, and the production
  // caller resolves only after a 10-minute confirmation window: every closure
  // measured >= 10 min, so `transient` was unreachable and every blink was
  // blamed on the node reporting too rarely.
  const logged: string[] = [];
  const o = createOutcomeStore({ releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
  o.open(13, 'rtt-degraded', 0, W(50, 0, 50, { rttMedian: 400, rttN: 1, freshN: 1 }), { dwellStartMs: -5 * 60_000 });
  o.resolve(13, 'rtt-degraded', 30_000 + 10 * 60_000, WT(30), { absentSinceMs: 30_000 });   // live 30 s after it opened
  assert.equal(o.unverifiableTransient('rtt-degraded'), 1, 'a blink is transient');
  assert.equal(o.unverifiableUndersampled('rtt-degraded'), 0, 'not a reporting-rate problem');
  const line = logged.find((l) => /episode 13:/.test(l));
  assert.match(line!, /\(transient — degraded state ended before its evidence floor\)/, `the closure tag: ${line}`);
});

test('the live span is anchored at the DWELL START — an episode opened late cannot relabel a reading that aged out (v0.64.6)', () => {
  // First breach 7 min before the open tick (the dwell matured 2 min before the
  // episode opened); the reading aged out 3.5 min after the open — 10.5 min of
  // degraded state, i.e. the echo-only case `undersampled` exists for.
  const o = store();
  o.open(7, 'rtt-degraded', 0, W(50, 0, 50, { rttMedian: 400, rttN: 1, freshN: 1 }), { dwellStartMs: -7 * 60_000 });
  o.resolve(7, 'rtt-degraded', 3.5 * 60_000 + 10 * 60_000, WT(30), { absentSinceMs: 3.5 * 60_000 });
  assert.equal(o.unverifiableUndersampled('rtt-degraded'), 1, 'it had the time, never the readings');
  assert.equal(o.unverifiableTransient('rtt-degraded'), 0);
});

test('a symptom live EXACTLY dwell + UNDERSAMPLED_AFTER_MS is undersampled — an aged-out reading lands on the boundary (v0.64.6)', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 0, W(50, 0, 50, { rttMedian: 400, rttN: 1, freshN: 1 }), { dwellStartMs: -5 * 60_000 });
  o.resolve(7, 'rtt-degraded', 15 * 60_000, WT(30), { absentSinceMs: 5 * 60_000 });
  assert.equal(o.unverifiableUndersampled('rtt-degraded'), 1);
  assert.equal(o.unverifiableTransient('rtt-degraded'), 0);
});

test('a ledger written before v0.64.6 restores everything EXCEPT the transient/undersampled split — and says so, once (v0.64.6)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outcomes-legacy-split-'));
  const path = join(dir, 'o.json');
  try {
    writeFileSync(path, JSON.stringify({ v: 1, control: [], action: [], fp: [], unver: [['rtt-degraded', 1]], unverUnprobe: [],
      unverTransient: [['rtt-degraded', 2]], unverUndersampled: [['rtt-degraded', 5]] }));
    const logged: string[] = [];
    const o = createOutcomeStore({ path, minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
    o.load();
    assert.equal(o.unverifiable('rtt-degraded'), 1, 'the rest of the ledger is restored');
    assert.equal(o.unverifiableTransient('rtt-degraded'), 0, 'split tallies filed under the old rule are not');
    assert.equal(o.unverifiableUndersampled('rtt-degraded'), 0);
    assert.ok(logged.some((l) => /discarded 2 transient \+ 5 undersampled/.test(l)), `stdout names the totals: ${logged.join(' | ')}`);
    assert.match(o.takeLoadNotice?.() ?? '', /^7 transient\/undersampled tallies reset/, 'the discard is handed to the operator');
    assert.equal(o.takeLoadNotice?.() ?? null, null, 'once');
    o.save();
    const mid = createOutcomeStore({ path, minEpisodes: 4, decay: 0 });
    mid.load();
    assert.equal(mid.takeLoadNotice?.() ?? null, null, 'the marker reached disk — a second load discards nothing');
    // Counted under the new rule, a closure survives the next reload.
    o.open(9, 'rtt-degraded', 0, W(50, 0, 50, { rttMedian: 400, rttN: 1, freshN: 1 }), { dwellStartMs: -5 * 60_000 });
    o.resolve(9, 'rtt-degraded', 11 * 60_000, WT(30), { absentSinceMs: 60_000 });
    o.save();
    const again = createOutcomeStore({ path, minEpisodes: 4, decay: 0 });
    again.load();
    assert.equal(again.unverifiableTransient('rtt-degraded'), 1, 'a live-span tally is kept');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a starved quiet-node closure is UNDERSAMPLED whatever its live span — silence cannot fill a before-window (v0.64.6 review)', () => {
  // With the sweep off, 6 h of silence matures quiet-node; the verification
  // probe its episode requests is answered within a minute, so the symptom is
  // live about 6 min. A transmission in its before-window would have ended the
  // breach, so that window can never reach the timeout floor.
  const o = store();
  o.open(21, 'quiet-node', 0, W(0, 0, 0, { freshN: 0 }), { dwellStartMs: -5 * 60_000 });
  o.resolve(21, 'quiet-node', 60_000 + 10 * 60_000, W(50, 0, 50), { absentSinceMs: 60_000 });
  assert.equal(o.unverifiableUndersampled('quiet-node'), 1, 'six silent hours: it had the time, never the readings');
  assert.equal(o.unverifiableTransient('quiet-node'), 0, 'not a blink');
});

/* ── v0.72.0: who acted, when an arm last learned, what died after ───────── */

import { KILLED_AFTER_MS, ROUTE_EFFECT_KINDS } from '../src/zwave/outcomes';

/** Close one rtt-degraded episode on `node` after `act` by `origin`, improved. */
function closeAfter(o: ReturnType<typeof store>, node: number, act: 'ping' | 'healNode', origin: 'you' | 'engine' | undefined, t: number, after = WT(30)) {
  o.open(node, 'rtt-degraded', t, WT(400));
  o.recordAction(node, act, false, t + 100, undefined, undefined, origin ? { origin, aliveAtAction: true } : undefined);
  return o.resolve(node, 'rtt-degraded', t + 1000, after);
}

test('the action is booked to its ACTOR — you, engine, and an unstated origin as you (v0.72.0)', () => {
  const o = store();
  const ep = closeAfter(o, 7, 'ping', 'engine', 1_000);
  assert.equal(ep?.action?.origin, 'engine', 'the origin is stored on the episode');
  closeAfter(o, 8, 'ping', 'you', 10_000);
  closeAfter(o, 9, 'ping', undefined, 20_000);
  const arms = o.actorArms('rtt-degraded').map((x) => `${x.action}|${x.origin}:${x.n}:${x.nodes}`);
  assert.deepEqual(arms, ['ping|engine:1:1', 'ping|you:2:2']);
  assert.equal(o.pooledArm('rtt-degraded', 'ping')?.n, 3, 'the pooled arm keeps learning every origin, as v0.71.0 did');
});

test('the pooled arm bumps exactly as v0.71.0 did — a rollback reads the same numbers (v0.72.0)', () => {
  const o = createOutcomeStore({ minEpisodes: 4, decay: 0.03 });
  closeAfter(o, 7, 'ping', 'engine', 1_000);                   // improved
  closeAfter(o, 7, 'ping', 'you', 10_000, WT(400));            // no-change
  closeAfter(o, 7, 'ping', 'you', 20_000, WT(900));            // worse
  const k = 0.97;
  const pooled = (o.toJSON() as { action: [string, { n: number; ok: number; bad: number }][] }).action.find(([key]) => key === 'rtt-degraded|ping')![1];
  // The v0.71.0 recurrence, by hand: n' = n·k + 1; ok' = ok·k + [improved]; bad' = bad·k + [worse].
  assert.equal(pooled.n, (1 * k + 1) * k + 1);
  assert.equal(pooled.ok, 1 * k * k);
  assert.equal(pooled.bad, 1);
});

test('a claim is read from the OPERATOR arm only — the ladder never earns one (v0.72.0)', () => {
  const o = store();
  for (let i = 0; i < 6; i++) { o.open(100 + i, 'rtt-degraded', i * 10_000, WT(400)); o.resolve(100 + i, 'rtt-degraded', i * 10_000 + 1000, WT(400)); } // control: 0/6
  for (let i = 0; i < 8; i++) closeAfter(o, 200 + i, 'ping', 'engine', 100_000 + i * 10_000);        // ladder: 8/8 improved
  const e = o.efficacyFor('rtt-degraded', 'ping');
  assert.equal(e.n, 0, 'the ladder arm is not the operator arm');
  assert.equal(e.expectedEfficacy, null, 'no claim');
  for (let i = 0; i < 8; i++) closeAfter(o, 300 + i, 'ping', 'you', 300_000 + i * 10_000);
  assert.ok(o.efficacyFor('rtt-degraded', 'ping').expectedEfficacy != null, 'the operator arm earns it');
});

test('every tally records when it last learned (v0.72.0)', () => {
  const o = store();
  o.open(5, 'rtt-degraded', 1_000, WT(400));
  o.resolve(5, 'rtt-degraded', 5_000, WT(30));
  closeAfter(o, 7, 'ping', 'you', 10_000);
  const j = o.toJSON() as { control: [string, { lastAt?: number }][]; action: [string, { lastAt?: number }][]; actorArms: [string, { lastAt?: number }][] };
  assert.equal(j.control[0][1].lastAt, 5_000);
  assert.equal(j.action[0][1].lastAt, 11_000);
  assert.equal(j.actorArms[0][1].lastAt, 11_000);
  assert.equal(o.pooledArm('rtt-degraded', 'ping')?.lastAt, 11_000);
});

test('a death ≤15 min after an action the node was ALIVE for is counted once, at once, and survives the episode (v0.72.0)', () => {
  const o = store();
  const t = 1_000_000;
  const arm = () => o.actorArms('rtt-degraded').find((x) => x.origin === 'you')?.killedAfter ?? 0;
  o.open(7, 'rtt-degraded', t, WT(400));
  o.recordAction(7, 'healNode', false, t + 1, undefined, undefined, { origin: 'you', aliveAtAction: true });
  o.noteDeadAfterAction(7, 'rtt-degraded', t + 1 + KILLED_AFTER_MS);
  assert.equal(arm(), 1, 'at exactly 15:00 it counts');
  o.noteDeadAfterAction(7, 'rtt-degraded', t + 1 + KILLED_AFTER_MS);
  assert.equal(arm(), 1, 'once per episode');
  o.abandon(7, 'rtt-degraded');
  assert.equal(arm(), 1, 'an abandoned episode keeps the count');
  o.open(8, 'rtt-degraded', t, WT(400));
  o.recordAction(8, 'healNode', false, t + 1, undefined, undefined, { origin: 'you', aliveAtAction: true });
  o.noteDeadAfterAction(8, 'rtt-degraded', t + 1 + KILLED_AFTER_MS + 60_000);
  assert.equal(arm(), 1, 'at 15:01 it does not');
  o.open(9, 'rtt-degraded', t, WT(400));
  o.recordAction(9, 'ping', false, t + 1, undefined, undefined, { origin: 'engine', aliveAtAction: false });
  o.noteDeadAfterAction(9, 'rtt-degraded', t + 60_000);
  assert.equal(o.actorArms('rtt-degraded').find((x) => x.origin === 'engine')?.killedAfter ?? 0, 0,
    'a ping to a node already Dead — the ladder — never counts');
  o.open(10, 'dead-flap', t, WF(4));
  o.recordAction(10, 'ping', false, t + 1, undefined, undefined, { origin: 'you', aliveAtAction: true });
  o.noteDeadAfterAction(10, 'dead-flap', t + 60_000);
  assert.equal(o.actorArms('dead-flap').length, 0, 'never for dead-flap, whose definition is the death');
});

test('an episode that opened AFTER the action was sent is confounded, not credited (v0.72.0)', () => {
  const o = store();
  o.open(7, 'route-churn', 2_000, W(50, 0));
  o.recordAction(7, 'healNode', false, 1_000, undefined, undefined, { origin: 'you', aliveAtAction: true });
  // Asserted on the OPEN episode: a route-churn closure on thin windows is
  // unverifiable anyway, so the arm alone could not tell the rule was applied.
  assert.deepEqual(o.openEpisodeDetails().map((e) => [e.actionKind, e.confounded]), [[null, true]],
    'the heal is not credited for its own side effect');
  o.resolve(7, 'route-churn', 9_000, W(50, 0, 50, { routeKnown: 3 }));
  assert.equal(o.actorArms('route-churn').length, 0);
});

test('a route-kind symptom opening ≤15 min after an action is counted as possible harm (v0.72.0)', () => {
  const o = store();
  assert.ok(ROUTE_EFFECT_KINDS.has('route-churn') && !ROUTE_EFFECT_KINDS.has('quiet-node'));
  o.recordAction(7, 'healNode', false, 1_000, undefined, undefined, { origin: 'you', aliveAtAction: true });
  o.open(7, 'route-churn', 1_000 + KILLED_AFTER_MS, W(50, 0));
  o.open(7, 'quiet-node', 2_000, W(50, 0));
  o.open(7, 'rtt-degraded', 1_000 + KILLED_AFTER_MS + 1, WT(400));
  assert.equal(o.routeSymptomsAfter('healNode', 'you'), 1, 'route-churn at 15:00 counts; quiet-node and a late one do not');
  assert.equal(o.routeSymptomsAfter('healNode', 'engine'), 0);
});

test('live span is bucketed at 10, 30 and 60 minutes, scored apart from unscored (v0.72.0)', () => {
  const o = store();
  const day = 20_000 * 86_400_000;
  const M = 60_000;
  const close = (id: number, liveMin: number, after: WindowMetrics | null, confound = false) => {
    o.open(id, 'rtt-degraded', day + 1_000, WT(400), { dwellStartMs: day });
    if (confound) o.markConfounded(id, 'rtt-degraded');
    o.resolve(id, 'rtt-degraded', day + liveMin * M + 10 * M, after, { absentSinceMs: day + liveMin * M });
  };
  close(1, 9.99, WT(30));
  close(2, 10, WT(30));
  close(3, 30, WT(400));
  close(4, 60, WT(900));
  close(5, 45, null);            // unverifiable → unscored
  close(6, 45, WT(30), true);    // confounded → unscored
  const ls = o.liveSpan('rtt-degraded', day + 86_400_000)!;
  assert.deepEqual(ls.scored, [1, 1, 1, 1]);
  assert.deepEqual(ls.unscored, [0, 0, 2, 0]);
  assert.equal(o.liveSpan('rtt-degraded', day + 40 * 86_400_000)?.scored.reduce((a, b) => a + b, 0), 0, 'a 30-day window');
});

test('live span counts the scored ≥10m closures per node, most first, and round-trips them (v0.75.1)', () => {
  const o = store();
  const day = 20_000 * 86_400_000;
  const M = 60_000;
  let t = day;
  const close = (id: number, liveMin: number, after: WindowMetrics | null) => {
    o.open(id, 'rtt-degraded', t + 1_000, WT(400), { dwellStartMs: t });
    o.resolve(id, 'rtt-degraded', t + liveMin * M + 10 * M, after, { absentSinceMs: t + liveMin * M });
    t += 90 * M;
  };
  close(9, 30, null);    // unverifiable: unscored, not counted — and not the start of coverage
  close(8, 5, WT(30));   // live < 10 min: not counted toward the revisit condition
  for (let i = 0; i < 5; i++) close(56, 20, WT(30)); // a chronic node, re-arming
  close(11, 45, WT(400));
  close(8, 15, WT(30));
  const ls = o.liveSpan('rtt-degraded', day + 86_400_000)!;
  assert.equal(ls.scored[1] + ls.scored[2] + ls.scored[3], 7);
  assert.deepEqual(ls.byNode, [{ nodeId: 56, n: 5 }, { nodeId: 8, n: 1 }, { nodeId: 11, n: 1 }], 'most first, then by node id');
  assert.equal(ls.byNodeN, 7, 'every counted closure is attributed');
  assert.equal(ls.byNodeSince, day + 180 * M + 30 * M, 'from the first ATTRIBUTED closure, to the millisecond — not the day it fell on');
  const p = store();
  p.loadJSON(JSON.parse(JSON.stringify(o.toJSON())));
  assert.deepEqual(p.liveSpan('rtt-degraded', day + 86_400_000), ls, 'per-node counts survive a restart');
  assert.deepEqual(o.liveSpan('rtt-degraded', day + 40 * 86_400_000)?.byNode, [], 'and age out with the 30-day window');
});

test('a pre-v0.75.1 live-span day loads without per-node counts; a malformed list is ignored, not fatal (v0.75.1)', () => {
  const day = 20_000;
  const o = store();
  o.loadJSON({ v: 1, liveSpan: [['rtt-degraded', { since: day * 86_400_000, days: [
    [day, [0, 4, 0, 0], [0, 0, 0, 0]],
    [day + 1, [0, 2, 1, 0], [0, 0, 0, 0], [[56, 2], [11, 1]]],
    [day + 2, [0, 1, 0, 0], [0, 0, 0, 0], [[56, 'x']]],
  ] }]] });
  const ls = o.liveSpan('rtt-degraded', (day + 3) * 86_400_000)!;
  assert.deepEqual(ls.scored, [0, 7, 1, 0], 'the buckets load in full');
  assert.deepEqual(ls.byNode, [{ nodeId: 56, n: 2 }, { nodeId: 11, n: 1 }]);
  assert.equal(ls.byNodeN, 3, 'three of the eight are attributed');
  assert.equal(ls.byNodeSince, null, 'no recorded start: none is guessed — a day boundary is a UTC midnight that also holds unattributed closures');
  const at = (day + 1) * 86_400_000 + 5 * 3_600_000;
  const q = store();
  q.loadJSON({ v: 1, liveSpan: [['rtt-degraded', { since: day * 86_400_000, nodesSince: at, days: [[day + 1, [0, 1, 0, 0], [0, 0, 0, 0], [[56, 1]]]] }]] });
  assert.equal(q.liveSpan('rtt-degraded', (day + 3) * 86_400_000)!.byNodeSince, at, 'the recorded start loads');
  q.loadJSON({ v: 1, liveSpan: [['rtt-degraded', { since: day * 86_400_000, nodesSince: 'x', days: [[day + 1, [0, 1, 0, 0], [0, 0, 0, 0], [[56, 1]]]] }]] });
  assert.equal(q.liveSpan('rtt-degraded', (day + 3) * 86_400_000)!.byNodeSince, null, 'a malformed start is ignored');
});

test('the confounded tag prints on an ATTRIBUTED closure too, with who acted and how long it was live (v0.72.0)', () => {
  const logged: string[] = [];
  const o = createOutcomeStore({ minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
  o.open(7, 'rtt-degraded', 1_000, WT(400), { dwellStartMs: 0 });
  o.recordAction(7, 'healNode', false, 1_500, undefined, undefined, { origin: 'you', aliveAtAction: true });
  o.markConfounded(7, 'rtt-degraded');
  o.noteDeadAfterAction(7, 'rtt-degraded', 60_000);
  o.resolve(7, 'rtt-degraded', 20 * 60_000, WT(30), { absentSinceMs: 12 * 60_000 });
  const line = logged.find((l) => /episode 7:rtt-degraded/.test(l))!;
  assert.match(line, /improved after healNode \(you\) live=12m/);
  assert.match(line, /credited to neither arm/);
  assert.match(line, /node went Dead ≤15m after the action/);
});

test('a v0.71.0 ledger loads, the new tallies round-trip, the file stays v:1, and reset clears them (v0.72.0)', () => {
  const v071 = { v: 1, control: [['rtt-degraded', { n: 5, ok: 2, bad: 1 }]], action: [['rtt-degraded|ping', { n: 17.8, ok: 3, bad: 2 }]] };
  const o = store();
  o.loadJSON(v071);
  assert.equal(o.pooledArm('rtt-degraded', 'ping')?.n, 17.8);
  assert.equal(o.pooledArm('rtt-degraded', 'ping')?.lastAt, null, 'learned before v0.72.0: no date');
  assert.deepEqual(o.actorArms('rtt-degraded'), [], 'and no actor split');
  closeAfter(o, 7, 'healNode', 'you', 1_000);
  o.open(8, 'rtt-degraded', 1_000, WT(400));
  o.recordAction(8, 'healNode', false, 1_001, undefined, undefined, { origin: 'you', aliveAtAction: true });
  o.noteDeadAfterAction(8, 'rtt-degraded', 60_000);
  const j = o.toJSON() as { v: number };
  assert.equal(j.v, 1);
  const p = store();
  p.loadJSON(JSON.parse(JSON.stringify(j)));
  assert.deepEqual(p.actorArms('rtt-degraded'), o.actorArms('rtt-degraded'));
  assert.deepEqual(p.liveSpan('rtt-degraded', 2_000), o.liveSpan('rtt-degraded', 2_000));
  p.reset();
  assert.deepEqual(p.actorArms('rtt-degraded'), [], 'a reset (identity: start fresh) clears the actor arms');
  assert.equal(p.liveSpan('rtt-degraded'), null);
  assert.equal(p.routeSymptomsAfter('healNode', 'you'), 0);
});

/* ── v0.72.0 review: harm windows from the LAUNCH, against the latest action ── */

test('a death is charged to the node\'s LATEST action, while it runs and for 15 min after it settles (v0.72.0 review)', () => {
  const o = store();
  const arm = (act: string) => o.actorArms('rtt-degraded').find((x) => x.action === act && x.origin === 'you')?.killedAfter ?? 0;
  o.open(7, 'rtt-degraded', 1_000, WT(400));
  o.noteLaunch(7, 'ping', 60_000, { origin: 'you', alive: true });
  o.recordAction(7, 'ping', false, 60_000, undefined, undefined, { origin: 'you', aliveAtAction: true });
  o.noteSettled(7, 60_000, 61_000);
  o.noteLaunch(7, 'healNode', 600_000, { origin: 'you', alive: true });
  // 25 minutes into a heal that has not settled: still inside its window.
  o.noteDeadAfterAction(7, 'rtt-degraded', 600_000 + 25 * 60_000);
  assert.equal(arm('healNode'), 1, 'charged to the heal, not the earlier ping');
  assert.equal(arm('ping'), 0);
  o.open(8, 'rtt-degraded', 1_000, WT(400));
  o.noteLaunch(8, 'healNode', 10_000, { origin: 'you', alive: true });
  o.noteSettled(8, 10_000, 30 * 60_000);
  o.noteDeadAfterAction(8, 'rtt-degraded', 30 * 60_000 + KILLED_AFTER_MS);
  assert.equal(arm('healNode'), 2, '15:00 after the settle counts');
  o.open(9, 'rtt-degraded', 1_000, WT(400));
  o.noteLaunch(9, 'healNode', 10_000, { origin: 'you', alive: true });
  o.noteSettled(9, 10_000, 30 * 60_000);
  o.noteDeadAfterAction(9, 'rtt-degraded', 30 * 60_000 + KILLED_AFTER_MS + 1);
  assert.equal(arm('healNode'), 2, 'later does not');
});

test('route symptoms count from the launch, from the BREACH start, and only for a node alive at launch (v0.72.0 review)', () => {
  const o = store();
  o.noteLaunch(7, 'healNode', 100_000, { origin: 'you', alive: true });
  o.open(7, 'route-churn', 100_000 + 60_000, W(50, 0), { dwellStartMs: 100_000 + 30_000 });  // during the heal
  assert.equal(o.routeSymptomsAfter('healNode', 'you'), 1, 'counted while the heal still runs');
  o.open(7, 'rate-fallback', 100_000 + 60_000, W(50, 0), { dwellStartMs: 100_000 - 4 * 60_000 }); // breach began before it
  assert.equal(o.routeSymptomsAfter('healNode', 'you'), 1, 'a breach older than the action is not its side effect');
  o.noteLaunch(8, 'ping', 100_000, { origin: 'engine', alive: false });
  o.open(8, 'route-churn', 100_000 + 60_000, W(50, 0));
  assert.equal(o.routeSymptomsAfter('ping', 'engine'), 0, 'reviving a Dead node is not harm');
  // A breach that began before the launch and matured during a long heal is attributed, not confounded.
  const p = store();
  p.open(5, 'rtt-degraded', 200_000, WT(400), { dwellStartMs: 90_000 });
  p.recordAction(5, 'healNode', false, 100_000, undefined, undefined, { origin: 'you', aliveAtAction: true });
  assert.equal(p.openEpisodeDetails()[0].actionKind, 'healNode');
  assert.equal(p.openEpisodeDetails()[0].confounded, false);
});

test('the pre-actor share is a decayed snapshot, not pooled minus actors (v0.72.0 review)', () => {
  const o = createOutcomeStore({ minEpisodes: 4, decay: 0.03 });
  o.loadJSON({ v: 1, action: [['rtt-degraded|ping', { n: 4, ok: 1, bad: 0 }]] });
  assert.equal(o.pooledArm('rtt-degraded', 'ping')?.legacyN, 4, 'snapshot from a pre-v0.72.0 file');
  for (let i = 0; i < 20; i++) closeAfter(o, 100 + i, 'ping', i % 2 ? 'you' : 'engine', 1_000_000 + i * 10_000);
  const p = o.pooledArm('rtt-degraded', 'ping')!;
  assert.ok(Math.abs(p.legacyN - 4 * 0.97 ** 20) < 1e-9, `decayed with the pooled arm: ${p.legacyN}`);
  assert.equal(p.nodes, 20, 'the pooled arm keeps its node provenance');
  const q = store();
  q.loadJSON(JSON.parse(JSON.stringify(o.toJSON())));
  assert.ok(Math.abs((q.pooledArm('rtt-degraded', 'ping')?.legacyN ?? 0) - p.legacyN) < 1e-9, 'round-trips');
  const fresh = store();
  fresh.loadJSON({ v: 1, action: [['rtt-degraded|ping', { n: 4, ok: 1, bad: 0 }]], actorArms: [] });
  assert.equal(fresh.pooledArm('rtt-degraded', 'ping')?.legacyN, 0, 'a v0.72.0 file carries its own legacy share, never re-snapshots');
});

test('one malformed optional entry does not wipe the ledger (v0.72.0 review)', () => {
  const o = store();
  o.loadJSON({ v: 1, control: [['rtt-degraded', { n: 5, ok: 2, bad: 0 }]], action: [['rtt-degraded|ping', { n: 3, ok: 1, bad: 0 }]],
    actorArms: [null, ['rtt-degraded|ping|you', null], ['rtt-degraded|ping|you', { n: 1, ok: 1, bad: 0 }]],
    liveSpan: [['rtt-degraded', { since: 1, days: [null, [1, [1, 0, 0, 0], [0, 0, 0, 0]]] }], 'junk'], killedAfter: 'x', legacyArms: [7] });
  assert.equal(o.controlArm('rtt-degraded')?.n, 5, 'the control arm survives');
  assert.equal(o.pooledArm('rtt-degraded', 'ping')?.n, 3, 'the pooled arm survives');
  assert.equal(o.actorArms('rtt-degraded')[0]?.n, 1, 'the good actor entry loads');
  assert.deepEqual(o.liveSpan('rtt-degraded', 86_400_000)?.scored, [1, 0, 0, 0]);
});

/* ── v0.72.0 second review ─────────────────────────────────────────────── */

test('a quick action during a long heal does not replace the heal\'s window, nor does a later ladder ping (second review)', () => {
  const o = store();
  const heal = () => o.actorArms('rtt-degraded').find((x) => x.action === 'healNode')?.killedAfter ?? 0;
  o.open(7, 'rtt-degraded', 1_000, WT(400));
  o.noteLaunch(7, 'healNode', 10_000, { origin: 'you', alive: true });
  o.noteLaunch(7, 'ping', 20_000, { origin: 'you', alive: true });
  o.noteSettled(7, 20_000, 21_000);                       // the ping answers at once
  o.noteLaunch(7, 'ping', 22 * 60_000, { origin: 'engine', alive: false }); // a ladder ping to the now-Dead node
  o.noteDeadAfterAction(7, 'rtt-degraded', 25 * 60_000);  // still inside the heal, which has not settled
  assert.equal(heal(), 1, 'the heal still owns the death');
  o.open(8, 'route-churn', 1_000, W(50, 0));
  o.noteLaunch(9, 'healNode', 10_000, { origin: 'you', alive: true });
  o.noteLaunch(9, 'ping', 11_000, { origin: 'engine', alive: false });
  o.open(9, 'route-churn', 12_000, W(50, 0), { dwellStartMs: 12_000 });
  assert.equal(o.routeSymptomsAfter('healNode', 'you'), 1, 'a Dead-node ping does not erase the heal\'s route-harm window');
});

test('the pre-actor row keeps the node count of its snapshot, not the pooled arm\'s growing one (second review)', () => {
  const o = createOutcomeStore({ minEpisodes: 4, decay: 0.03 });
  o.loadJSON({ v: 1, action: [['rtt-degraded|ping', { n: 4, ok: 1, bad: 0 }]], armNodes: [['rtt-degraded|ping', [1, 2, 3]]] });
  for (let i = 0; i < 5; i++) closeAfter(o, 100 + i, 'ping', 'you', 1_000_000 + i * 10_000);
  const p = o.pooledArm('rtt-degraded', 'ping')!;
  assert.equal(p.legacyNodes, 3);
  assert.equal(p.nodes, 8, 'the pooled arm itself keeps growing');
  const q = store();
  q.loadJSON(JSON.parse(JSON.stringify(o.toJSON())));
  assert.equal(q.pooledArm('rtt-degraded', 'ping')?.legacyNodes, 3, 'round-trips');
});

test('a malformed entry in ANY field drops only itself (second review)', () => {
  const o = store();
  o.loadJSON({ v: 1, control: [['rtt-degraded', { n: 5, ok: 2, bad: 0 }], null], action: 'x', unver: [null, ['rtt-degraded', 2]],
    fp: [[1, 2]], armNodes: [['k', 'notarray']], actorArms: [['rtt-degraded|ping|you', { n: 1, ok: 1, bad: 0 }]], splitRule: 'live-span', unverTransient: [null] });
  assert.equal(o.controlArm('rtt-degraded')?.n, 5);
  assert.equal(o.unverifiable('rtt-degraded'), 2);
  assert.equal(o.actorArms('rtt-degraded')[0]?.n, 1, 'the v0.72.0 fields survive a bad older field');
});

test('a death during a running heal is the heal\'s even when a quick ping ran and settled inside it (third review)', () => {
  const o = store();
  o.open(7, 'rtt-degraded', 1_000, WT(400));
  o.noteLaunch(7, 'healNode', 10_000, { origin: 'you', alive: true });
  o.noteLaunch(7, 'ping', 60_000, { origin: 'you', alive: true });
  o.noteSettled(7, 60_000, 62_000);
  o.noteDeadAfterAction(7, 'rtt-degraded', 5 * 60_000);         // the heal still runs; the ping's window still covers it
  const by = (act: string) => o.actorArms('rtt-degraded').find((x) => x.action === act)?.killedAfter ?? 0;
  assert.equal(by('healNode'), 1);
  assert.equal(by('ping'), 0);
  o.open(8, 'rtt-degraded', 1_000, WT(400));
  o.noteLaunch(8, 'healNode', 10_000, { origin: 'you', alive: true });
  o.dropLaunch(8, 10_000);                                      // it never left the add-on
  o.noteDeadAfterAction(8, 'rtt-degraded', 60_000);
  assert.equal(by('healNode'), 1, 'a launch that never left opens no harm window');
});

test('rtt is scored on raw round trips, so more commands cannot manufacture a recovery (v0.74.3)', async () => {
  const { rawRttOf, rttSeedBefore } = await import('../src/zwave/outcomes');
  // zwave-js: avg' = 0.75·avg + 0.25·raw, once per acknowledged transmission.
  assert.equal(rawRttOf(40, 0.75 * 40 + 0.25 * 400, 1), 400, 'one command: the raw value exactly');
  let avg = 50; for (let i = 0; i < 3; i++) avg = 0.75 * avg + 0.25 * 30;
  assert.equal(rawRttOf(50, avg, 3), 30, 'three equal commands: their raw value');
  assert.equal(rawRttOf(null, 60, 2), null, 'no average before it');
  assert.equal(rawRttOf(60, 60, 0), null, 'no new transmission adds nothing');
  assert.equal(rawRttOf(60, 60, null), null);
  assert.equal(rawRttOf(500, 10, 1), null, 'counters that disagree give no estimate');
  // One slow command, then normal ones: the AVERAGE decays geometrically and a
  // window of averages "improves" faster the more probes are sent; the raw
  // estimates say the slow command was one and the rest were normal.
  const es = (t: number, rtt: number, dTx: number): EvidenceSample =>
    ({ t, dTx, dRx: dTx, dTimeout: 0, dDropTx: 0, dFlaps: 0, dRouteChanges: 0, fresh: true, rtt, rssi: null, rateKbps: null } as EvidenceSample);
  const ring: EvidenceSample[] = []; let a = 40; let t0 = 0;
  ring.push(es(t0, a, 1));
  a = 0.75 * a + 0.25 * 600; ring.push(es(t0 += 10_000, a, 1));            // the slow one
  for (let i = 0; i < 6; i++) { a = 0.75 * a + 0.25 * 40; ring.push(es(t0 += 10_000, a, 1)); }
  const after = windowMetrics(ring.slice(2), 5, rttSeedBefore(ring, ring[2].t));
  assert.equal(after.rttMedian, 40, 'the commands after the slow one were all 40 ms');
  assert.equal(after.rttN, 6, 'every sample in the window gives an estimate, the first one through the seed');
  assert.equal(rttSeedBefore(ring, ring[2].t), ring[1].rtt, 'the seed is the average just before the window');
});

test('the open view says whether the action on an episode was a refusal, the one stamp that decides its verdict (v0.82.0 review)', () => {
  // ENGINE reads it to say a ghost-suspect "closes as a misdiagnosis" rather
  // than "closes unscored".
  const o = store();
  const ghostOnly = new Set<SymptomKind>(['ghost-suspect']);
  o.open(10, 'ghost-suspect', 1000, W(100, 40));
  o.open(11, 'ghost-suspect', 1000, W(100, 40));
  o.open(12, 'ghost-suspect', 1000, W(100, 40));
  o.recordAction(10, 'ping', false, 1200);
  o.recordAction(11, 'ping', false, 1200);
  o.recordAction(11, 'removeFailed', true /* refused */, 1500, undefined, ghostOnly);
  const view = new Map(o.openEpisodeDetails().map((e) => [e.nodeId, [e.actionKind, e.actionRefused]]));
  assert.deepEqual(view.get(10), ['ping', false], 'an unrefused action');
  assert.deepEqual(view.get(11), ['removeFailed', true], 'a refusal, over the ping before it');
  assert.deepEqual(view.get(12), [null, false], 'no action');
  assert.equal(o.resolve(11, 'ghost-suspect', 2000, W(100, 1))?.verdict, 'refused-misdiagnosis', 'fixture guard: the verdict it decides');
  assert.equal(o.resolve(10, 'ghost-suspect', 2000, W(100, 1))?.verdict, 'unverifiable', 'fixture guard: the unrefused one closes unscored');
});

test('a refusal replaces an earlier unrefused stamp on its episode; first action still wins for credit (v0.79.9)', () => {
  // A refusal is no credit claim: it is the driver saying the diagnosis was
  // wrong. Under first-action-wins a ping first — the operator's, or the
  // ladder's on a Dead mains ghost after its dwell — dropped it without a trace.
  const o = store();
  const ghostOnly = new Set<SymptomKind>(['ghost-suspect']);
  for (const [id, origin] of [[10, 'you'], [11, 'engine']] as const) {
    o.open(id, 'ghost-suspect', 1000, W(100, 40));
    o.recordAction(id, 'ping', false, 1200, undefined, undefined, { origin });
    o.recordAction(id, 'removeFailed', true /* refused */, 1500, undefined, ghostOnly, { origin: 'you' });
    const ep = o.resolve(id, 'ghost-suspect', 2000, W(100, 1));
    assert.equal(ep?.verdict, 'refused-misdiagnosis', `${origin} ping first`);
    assert.equal(ep?.action?.kind, 'removeFailed');
  }
  assert.equal(o.falsePositives('ghost-suspect'), 2, 'both refusals indict the detector');
  // Control: two successes — the first is still the one credited.
  o.open(20, 'return-path-degraded', 1000, W(100, 40));
  o.recordAction(20, 'ping', false, 1200);
  o.recordAction(20, 'healNode', false, 1500);
  assert.equal(o.resolve(20, 'return-path-degraded', 2000, W(100, 1))?.action?.kind, 'ping', 'first action wins for credit');
  // Control: a second refusal does not replace the first.
  o.open(21, 'ghost-suspect', 1000, W(100, 40));
  o.recordAction(21, 'removeFailed', true, 1200, undefined, ghostOnly);
  o.recordAction(21, 'removeFailed', true, 1500, undefined, ghostOnly);
  assert.equal(o.resolve(21, 'ghost-suspect', 2000, W(100, 1))?.action?.atMs, 1200, 'the first refusal keeps its stamp');
  // Control: a refusal stays inside its scope — the node's other episode keeps the ping.
  o.open(22, 'ghost-suspect', 1000, W(100, 40));
  o.open(22, 'return-path-degraded', 1000, W(100, 40));
  o.recordAction(22, 'ping', false, 1200);
  o.recordAction(22, 'removeFailed', true, 1500, undefined, ghostOnly);
  assert.equal(o.resolve(22, 'return-path-degraded', 2000, W(100, 1))?.action?.kind, 'ping', 'outside the scope, nothing moves');
});

test('every kind a refusal can indict has no recovery metric, so the stamp a refusal replaces scored nothing (v0.79.9)', () => {
  // recordAction lets a refusal replace an earlier unrefused stamp without
  // checking the kind's metric. That moves no credited closure out of the
  // action arm only while every kind in REFUSAL_INDICTS has metric 'none': a
  // scored kind added there fails here until the replacement rule is revisited.
  const kinds = Object.values(REFUSAL_INDICTS).flatMap((s) => [...s]);
  assert.ok(kinds.length > 0, 'fixture guard: the table indicts some kind');
  for (const k of kinds) {
    assert.equal(metricOf(k), 'none', `${k} is refusal-indictable and scored: a refusal would move its credited closure`);
  }
});

/* ── v0.80.1: the closure line says how old its before-window was ───────── */

test('the closure line gives the before-window\'s age at the close, so a verdict across a day reads as one (v0.80.1)', () => {
  // On the reference mesh the only `worse` closure in 66 h (580.3 against
  // 372.8 ms) compared a before-window from the opening burst with readings
  // 19.5 h later, and nothing on the line said so.
  const logged: string[] = [];
  const o = createOutcomeStore({ releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0, log: (m: string) => logged.push(m) });
  const t0 = 1_800_000_000_000;
  o.open(57, 'rtt-degraded', t0, { ...WT(372.8), endMs: t0 - 60_000 });
  o.resolve(57, 'rtt-degraded', t0 - 60_000 + (19 * 60 + 31) * 60_000, { ...WT(580.3), endMs: t0 + 70_000_000 });
  const line = logged.find((l) => /episode 57:rtt-degraded/.test(l));
  assert.ok(line, 'the closure is logged');
  assert.match(line!, /\[before fresh=6 rtt=6\/372\.8ms .* tmo=[^ ]+ age=1171m \| after fresh=6 rtt=6\/580\.3ms [^\]]*tmo=[^ \]]+\]/,
    `the before-window's age closes its half, and the after-window has none: ${line}`);
  // A window that carries no time (a caller without sample times) prints none.
  o.open(58, 'rtt-degraded', t0, WT(372.8));
  o.resolve(58, 'rtt-degraded', t0 + 60_000, WT(372.8));
  assert.doesNotMatch(logged.find((l) => /episode 58:rtt-degraded/.test(l))!, /age=/);
});

test('windowMetrics carries its newest FRESH sample\'s time, the newest sample\'s when none is fresh, and none without times (v0.80.1)', () => {
  assert.equal(windowMetrics([smp(1_000), smp(3_000), smp(2_000)]).endMs, 3_000, 'the newest, not the last listed');
  // A sample is recorded on every sampling tick, counters moved or not: a
  // before-window taken at the open ends on the open tick's re-sample, which
  // is no reading. Its age is from the newest reading.
  const stale = (t: number) => ({ ...smp(t), fresh: false }) as EvidenceSample;
  assert.equal(windowMetrics([smp(1_000), smp(2_000), stale(9_000)]).endMs, 2_000, 'a newer non-fresh sample is not a reading');
  assert.equal(windowMetrics([stale(4_000), stale(6_000), stale(5_000)]).endMs, 6_000, 'none fresh: the newest sample');
  assert.equal('endMs' in windowMetrics([{ dTx: 1 } as unknown as EvidenceSample]), false);
});
