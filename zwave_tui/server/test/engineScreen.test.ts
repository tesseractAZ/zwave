/**
 * ENGINE screen (v0.41) — the engine's own runtime, made visible.
 *
 * The gap analysis that motivated this screen found its predecessors' failure
 * mode was never a crash: it was silence. A value computed and never rendered,
 * a bridge member the production provider forgot to wire, a block that only
 * fits at 200 columns. So these tests pin the CONTENT at the modal 80x24, and
 * the production bridge is pinned separately in driverWsClient.test.ts.
 */

import { test } from 'node:test';
import { unscoreableReason } from '../src/telnet/ledgerText';
import assert from 'node:assert/strict';
import type { LiveSpanView } from '../src/zwave/outcomes';
import { renderEngine } from '../src/telnet/screens/engine';
import { visLen } from '../src/telnet/ansi';
import { NodeStatus } from '../src/types';
import type {
  DataProvider, NodeSnapshot, ControllerSnapshot, ScreenCtx, ViewState,
  AutoPingSnapshot, OpenEpisodeSummary, SymptomKind,
} from '../src/types';

const NOW = Date.now();
const node = (id: number): NodeSnapshot => ({
  nodeId: id, deviceId: 'd' + id, name: `Node ${id} Long Name`, area: null, status: NodeStatus.Alive,
  statusLabel: 'alive', ready: true, isRouting: true, isListening: true, isLongRange: false,
  isController: id === 1, isSecure: true, securityClass: 'S2', manufacturer: null, model: null,
  battery: null, firmware: null, stats: {} as never, entities: [],
});
const nodes = [node(1), node(7), node(49)];

const AP = (over: Partial<AutoPingSnapshot> = {}): AutoPingSnapshot => ({
  lastTickMs: NOW - 30_000, suppressed: 'none', listening: 35, deadListening: 0, capabilityUnknown: 0,
  staleDue: 4, stalestMs: 90 * 60_000, verifyOwed: 0,
  config: { enabled: true, writeActions: true, afterMs: 600_000, maxAttempts: 3, staleMs: 7_200_000 },
  nodes: [], ...over,
});

function data(over: Partial<DataProvider> = {}): DataProvider {
  return {
    nodes: () => nodes, nodeById: (id) => nodes.find((n) => n.nodeId === id),
    controller: () => ({ homeId: 1 } as ControllerSnapshot), events: () => [],
    scoreFor: () => ({ score: 90, grade: 'A', state: 'ok', flags: [] }),
    noiseFloor: () => -100, hasRealNoise: () => true,
    history: () => ({ rssi: [], rtt: [] }), historyLong: () => ({ rssi: [], rtt: [] }),
    lastUpdated: () => NOW - 1000, ready: () => true, lastError: () => null, symptoms: () => [],
    engineStatus: () => ({ enabled: true, ready: 3, total: 3, timeoutReady: 3, timeoutWindowBlind: 0, rttReady: 3, rttCeiling: 0, rssiReady: 3, band: 0, bands: 6 }), efficacyFor: () => null,
    interference: () => ({ noise: { channels: [null,null,null,null], floor: null, real: false, trend: [], trendCoarse: [], trendCoarseMax: [], trendCoarseMin: [], trendCoarseDays: 0, band: 'unknown' }, serial: { nakPerH: null, canPerH: null, tmoAckPerH: null, tmoRespPerH: null, band: 'unknown', spanH: 0 }, diurnal: [], coverageDays: 0, correlated: { active: false, degradedNodes: 0, activeNodes: 0, narrative: '' } }),
    entityStates: () => [], configParams: () => ({ status: 'ready', params: [] }), requestConfigParams: () => {},
    // Required on DataProvider as of v0.44.0. This literal is `as DataProvider`,
    // so omitting them COMPILES and fails at runtime — which is precisely the
    // hole that made these members optional worth closing.
    openEpisodes: () => [], controlArm: () => null, autoPingState: () => null,
    actorArms: () => [], pooledArm: () => null, liveSpan: () => null, routeSymptomsAfter: () => 0,
    autonomyPause: () => null,
    sleeperWatches: () => [],
    ...over,
  } as DataProvider;
}
const mkView = (cols: number, rows: number): ViewState =>
  ({ screen: 'engine', cols, rows, selected: 0, scroll: 0, filter: '', sortKey: 'id', signalDisplay: 'margin', errorsOnly: false, logCursor: 0, logScroll: 0, logRange: 'all', logAnchorSeq: null } as ViewState);
const ctx = (cols: number, rows: number, over: Partial<DataProvider> = {}): ScreenCtx =>
  ({ view: mkView(cols, rows), data: data(over), visibleNodes: nodes, filtering: false, actionsEnabled: true });
const plain = (lines: string[]): string => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');

test('ENGINE holds EXACTLY view.rows lines within view.cols at every size', () => {
  const rich: Partial<DataProvider> = {
    autoPingState: () => AP({ nodes: [{ nodeId: 49, deadSinceMs: NOW - 1_800_000, attempts: 2, nextEligibleMs: NOW + 600_000, missStreak: 3, launchFailures: 0, pending: 1, gaveUp: false, launchGaveUp: false, talkingWhileDead: false, reads: 0, readOwed: false, firstPingOut: false, readRevivals24h: 0, probeKills24h: 0, probeHeldUntilMs: null }] }),
    openEpisodes: () => ([{ key: '7:rtt-degraded', nodeId: 7, kind: 'rtt-degraded' as SymptomKind, onsetMs: NOW - 300_000, actionKind: null, confounded: false, beforeFreshN: 4, confirming: true }]),
    controlArm: () => ({ n: 6.2, ok: 5.1, bad: 0, nodes: 3, minN: 4 }),
  };
  for (const [cols, rows] of [[40, 12], [80, 24], [120, 40], [200, 50]] as const) {
    for (const over of [{}, rich]) {
      const lines = renderEngine(ctx(cols, rows, over));
      assert.equal(lines.length, rows, `${cols}x${rows}: exactly ${rows} rows`);
      lines.forEach((l, i) => assert.ok(visLen(l) <= cols, `${cols}x${rows} row ${i}: ${visLen(l)} > ${cols}`));
    }
  }
});

test('at the MODAL 80x24 the operator sees auto-ping state, the live ledger, and a base rate WITH its n', () => {
  // The v0.35 lesson: a disclosure that only fits at 200 columns is not a
  // disclosure. Everything load-bearing must survive the default terminal.
  const joined = plain(renderEngine(ctx(80, 24, {
    autoPingState: () => AP({ nodes: [{ nodeId: 49, deadSinceMs: NOW - 1_800_000, attempts: 2, nextEligibleMs: NOW + 600_000, missStreak: 0, launchFailures: 0, pending: 0, gaveUp: false, launchGaveUp: false, talkingWhileDead: false, reads: 0, readOwed: false, firstPingOut: false, readRevivals24h: 0, probeKills24h: 0, probeHeldUntilMs: null }] }),
    openEpisodes: () => ([{ key: '7:rtt-degraded', nodeId: 7, kind: 'rtt-degraded' as SymptomKind, onsetMs: NOW - 300_000, actionKind: null, confounded: false, beforeFreshN: 4, confirming: false }]),
    controlArm: (k) => (k === 'rtt-degraded' ? { n: 6.2, ok: 5.1, bad: 0, nodes: 3, minN: 4 } : null),
  })));
  assert.match(joined, /AUTO-PING/);
  assert.match(joined, /running/, 'suppression state is visible');
  assert.match(joined, /#49/, 'the node the ladder is tracking is named');
  assert.match(joined, /attempt 2\/3/, 'its ladder position is visible');
  assert.match(joined, /#7 rtt-degraded/, 'the open episode is visible');
  assert.match(joined, /degraded — symptom live/, 'and its lifecycle state');
  assert.match(joined, /self-heal 82%/, 'the base rate renders');
  assert.match(joined, /n≈6\.2/, 'ALWAYS with its n — as a WEIGHT, not a tally (v0.43.1)');
});

test('a suppressed engine says WHY, and a disabled one says it is off — neither renders as empty', () => {
  const stormy = plain(renderEngine(ctx(80, 24, { autoPingState: () => AP({ suppressed: 'storm' }) })));
  assert.match(stormy, /suppressed: storm/);
  const off = plain(renderEngine(ctx(80, 24, { autoPingState: () => null })));
  assert.match(off, /off — auto-ping is disabled/);
  assert.ok(!/suppressed/.test(off), 'a disabled feature is not described as suppressed');
});

test('an idle ledger is distinguished from an absent one', () => {
  const idle = plain(renderEngine(ctx(80, 24, { openEpisodes: () => [] })));
  assert.match(idle, /no open episodes/);
  // NULL is how "there is no ledger" is said now (v0.44.0) — it used to be
  // said by the member being ABSENT, which production never did: zwaveData
  // returned [] with no store, so a dead learning loop rendered as healthy.
  const absent = plain(renderEngine(ctx(80, 24, { openEpisodes: () => null })));
  assert.match(absent, /no outcome ledger/);
});

test('the confirmation window is called out — a node being scored is recovering, not degraded', () => {
  const joined = plain(renderEngine(ctx(100, 30, {
    openEpisodes: () => ([{ key: '7:rtt-degraded', nodeId: 7, kind: 'rtt-degraded' as SymptomKind, onsetMs: NOW - 300_000, actionKind: 'ping', confounded: true, beforeFreshN: 5, confirming: true } as OpenEpisodeSummary]),
  })));
  assert.match(joined, /confirming — symptom absent, scoring/);
  assert.match(joined, /confounded — neither arm/,
    'a confounded episode must say so before it says which action it carried — a clipped flag reads as a clean control point');
});

test('a node the add-on cannot SEND to is blamed on us, not on the device (v0.40.2)', () => {
  const joined = plain(renderEngine(ctx(100, 30, {
    autoPingState: () => AP({ nodes: [{ nodeId: 49, deadSinceMs: NOW - 600_000, attempts: 0, nextEligibleMs: null, missStreak: 0, launchFailures: 3, pending: 0, gaveUp: false, launchGaveUp: true, talkingWhileDead: false, reads: 0, readOwed: false, firstPingOut: false, readRevivals24h: 0, probeKills24h: 0, probeHeldUntilMs: null }] }),
  })));
  assert.match(joined, /3 unsent/);
  assert.match(joined, /CANNOT SEND — our fault, not the node's/);
});

/* ── v0.41 render-honesty edits (from the TUI gap analysis) ────────────────── */

test('no screen or detector claims a probe that may never have been sent (v0.41)', async () => {
  // The quiet-node narrative asserted "the sweep has asked and nothing has come
  // back" on installs where auto-ping is off by default, where the sweep is
  // disabled by staleMs=0, or where the one-node-per-tick queue simply has not
  // reached that node. A rendered measurement claim about a probe never sent.
  const { readFileSync } = await import('node:fs');
  const symptoms = readFileSync(new URL('../src/zwave/symptoms.ts', import.meta.url), 'utf8');
  assert.ok(!/the sweep has asked/.test(symptoms),
    'the quiet-node narrative must not assert a probe was sent');
  const planner = readFileSync(new URL('../src/zwave/planner.ts', import.meta.url), 'utf8');
  assert.ok(!/auto-ping may already have/.test(planner),
    'the planner must not assert auto-ping behaviour it cannot check');
});

/* ── v0.41.0 pre-release review fixes ─────────────────────────────────────── */

test('a GAVE UP alarm survives the modal 80x24 — an alarm dropped to truncation is worse than a clipped label', () => {
  // The first cut put the two human-summoning flags LAST, so at 80 cols they
  // vanished entirely while cosmetic context survived.
  const joined = plain(renderEngine(ctx(80, 24, {
    autoPingState: () => AP({ nodes: [{ nodeId: 49, deadSinceMs: NOW - 9_000_000, attempts: 3, nextEligibleMs: NOW + 600_000, missStreak: 7, launchFailures: 2, pending: 3, gaveUp: true, launchGaveUp: false, talkingWhileDead: false, reads: 0, readOwed: false, firstPingOut: false, readRevivals24h: 0, probeKills24h: 0, probeHeldUntilMs: null }] }),
  })));
  assert.match(joined, /GAVE UP — needs a human/, 'the alarm survives a narrow terminal');
});

test('a bit is rendered WHOLE or not at all — a clipped percentage is a false reading', () => {
  // A measured 41% rendering as `4` is not a truncation, it is a wrong number.
  // fitBits emits whole bits in priority order and discloses the rest as +N.
  for (const cols of [60, 70, 80, 90, 100, 140]) {
    const raw = renderEngine(ctx(cols, 24, {
      controlArm: () => ({ n: 6.25, ok: 2.5, bad: 0, nodes: 4, minN: 4 }),
      efficacyFor: () => ({ expectedEfficacy: 0.41, n: 12.5, baseRate: 0.4, nodes: 3, ready: true, blocked: null } as never),
    })).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
    const line = raw.find((l) => l.includes('self-heal')) ?? '';
    if (line.includes('self-heal')) {
      assert.match(line, /self-heal \d+% \(n≈6\.3, 4 nodes\)/,
        `${cols} cols: the self-heal bit must be whole: "${line}"`);
    }
    // Any action-arm percentage present must carry its complete n, never a
    // half-written one.
    const armed = raw.find((l) => /ping \d+%/.test(l));
    if (armed) assert.match(armed, /ping \d+% \(n≈12\.5, 3 nodes\)/, `${cols} cols: "${armed}"`);
    // And an overflow is DISCLOSED rather than silently dropped.
    for (const l of raw) assert.ok(!/·\s*$/.test(l), `${cols} cols: dangling separator: "${l}"`);
  }
});

test('a suppressed pass reports its queues as NOT COMPUTED, never as measured zeros', () => {
  // decideAutoPings returns before reading the sweep/verify queues when
  // suppressed, so 0 there asserts an empty backlog nothing looked at.
  const joined = plain(renderEngine(ctx(100, 30, {
    autoPingState: () => AP({ suppressed: 'storm', staleDue: null, verifyOwed: null, stalestMs: null }),
  })));
  assert.match(joined, /sweep-due —/, 'an uncomputed queue reads as —');
  assert.match(joined, /verify-owed —/);
  assert.ok(!/sweep-due 0/.test(joined), 'never a fabricated zero');
});

test('a node the ladder has ABANDONED shows no next retry — it has no next attempt', () => {
  const joined = plain(renderEngine(ctx(120, 30, {
    autoPingState: () => AP({ nodes: [{ nodeId: 49, deadSinceMs: NOW - 9_000_000, attempts: 3, nextEligibleMs: NOW + 3_000_000, missStreak: 0, launchFailures: 0, pending: 0, gaveUp: true, launchGaveUp: false, talkingWhileDead: false, reads: 0, readOwed: false, firstPingOut: false, readRevivals24h: 0, probeKills24h: 0, probeHeldUntilMs: null }] }),
  })));
  assert.match(joined, /GAVE UP/);
  assert.ok(!/next in/.test(joined), 'a given-up node is not promised a retry');
});

test('an arm whose node provenance was never recorded says so — 0 is unknown, not zero (v0.41.1)', () => {
  // Seen on the live fleet minutes after this screen shipped:
  //   route-churn  self-heal 100% (n≈1.0, 0 nodes)
  // Efficacy.nodes is 0 when UNKNOWN (a ledger written before provenance was
  // tracked). Beside a positive n, "0 nodes" is a self-contradiction — and this
  // is the number that separates "six nodes agreed" from "one node repeated".
  const joined = plain(renderEngine(ctx(120, 30, {
    controlArm: (k) => (k === 'route-churn' ? { n: 1.0, ok: 1.0, bad: 0, nodes: 0, minN: 4 } : null),
  })));
  // The PROVENANCE invariant is unchanged and is what this test exists for.
  assert.match(joined, /sources not recorded/, `unknown provenance must say so: ${joined}`);
  // COPY CHANGE (v0.50.0): this fixture is also BELOW readiness (n≈1.0 of 4),
  // and `outcomes.baseRate()` refuses to publish a rate there — so quoting
  // "100%" was this screen disagreeing with the store about the same tally.
  // Note the fixture is the real live row that motivated the v0.41.1 fix; it
  // now motivates this one too.
  assert.doesNotMatch(joined, /self-heal 100%/, 'a rate below readiness is not quoted');
  assert.match(joined, /self-heal still learning \(n≈1\.0 of 4, sources not recorded\)/);
  assert.ok(!/0 nodes/.test(joined), 'never asserts a measured zero');
});

test('ENGINE shows a node whose Dead flag its own traffic contradicts (v0.42.0)', () => {
  const joined = plain(renderEngine(ctx(120, 30, {
    autoPingState: () => AP({ nodes: [{ nodeId: 49, deadSinceMs: NOW - 600_000, attempts: 0, nextEligibleMs: null, missStreak: 0, launchFailures: 0, pending: 0, gaveUp: false, launchGaveUp: false, talkingWhileDead: true, reads: 0, readOwed: false, firstPingOut: false, readRevivals24h: 0, probeKills24h: 0, probeHeldUntilMs: null }] }),
  })));
  assert.match(joined, /reads Dead but TALKING — stale flag/);
});

test('ENGINE classifies the driver link on its STATE, never on the prose (v0.43.0)', () => {
  // driverWsStatus() existed from the day the client shipped and NOTHING read
  // it — that socket feeds bgRSSI, S2-resync detection and the real lastSeen.
  // The first cut of this fix pattern-matched the human sentence, which reads
  // three unhealthy states as benign: the initial 'not started', and every
  // backoff line (`${reason} — retry in Ns (attempt N)`), whose text need
  // contain none of the words a regex looks for.
  const live = plain(renderEngine(ctx(120, 30, {
    driverWsStatus: () => 'live (schema 41, home 3586281591)', driverWsState: () => 'live',
  })));
  assert.match(live, /DRIVER LINK/);
  assert.match(live, /live · live \(schema 41/);

  // Every non-live state must stand out — including the two the prose hides.
  for (const [st, line] of [
    ['dormant', 'schema mismatch (server max 38 < our min 39)'],
    ['backoff', 'connect failed (ECONNREFUSED) — retry in 8s (attempt 3)'],
    ['stopped', 'not started'],
    ['disabled', 'disabled (no driver_ws_url)'],
  ] as const) {
    const raw = renderEngine(ctx(120, 30, { driverWsStatus: () => line, driverWsState: () => st }))
      .find((l) => /DRIVER LINK/.test(l)) ?? '';
    assert.ok(/\x1b\[93m/.test(raw), `${st} must be highlighted, not rendered as healthy: ${JSON.stringify(raw)}`);
    assert.ok(raw.includes(st), `and must name the state: ${JSON.stringify(raw)}`);
  }
  const rawOk = renderEngine(ctx(120, 30, { driverWsStatus: () => 'live (schema 41)', driverWsState: () => 'live' }))
    .find((l) => /DRIVER LINK/.test(l)) ?? '';
  assert.ok(!/\x1b\[93m/.test(rawOk), `a healthy link is not highlighted: ${JSON.stringify(rawOk)}`);
});

test('the n≈ legend renders only where a weight is on screen, and fits narrow terminals (v0.43.1)', () => {
  // A legend explaining a notation that appears nowhere is noise, and at 40
  // cols the long form truncated away the saturation figure it exists to give.
  const empty = plain(renderEngine(ctx(120, 30)));
  assert.match(empty, /nothing learned yet/);
  assert.doesNotMatch(empty, /recent-weighted|decays, saturates/,
    'no weight on screen ⇒ no legend explaining one');

  const learned: Partial<DataProvider> = {
    controlArm: (k) => (k === 'rtt-degraded' ? { n: 6.2, ok: 5.1, bad: 0, nodes: 3, minN: 4 } : null),
  };
  for (const cols of [40, 60, 80, 100, 140, 200]) {
    const joined = plain(renderEngine(ctx(cols, 30, learned)));
    const line = joined.split('\n').find((l) => /n≈ /.test(l) && !/self-heal|not distinguishable/.test(l));
    assert.ok(line, `${cols} cols: legend missing entirely`);
    assert.match(line, /33/, `${cols} cols: the saturation figure was truncated away — "${line.trim()}"`);
    assert.ok(plain([line]).length <= cols, `${cols} cols: legend overflows`);
  }
});

test('ENGINE distinguishes three arm states, and shows the bound that GRANTED a claim (v0.44.0)', () => {
  // An arm below readiness was rendered with the same words as one that was
  // measured and found wanting. "not distinguishable" is a learned verdict; it
  // was being applied to arms nobody had tried often enough to judge.
  const arms: Partial<DataProvider> = {
    efficacyFor: (_k, a) => {
      if (a === 'ping') return { expectedEfficacy: 0.75, n: 8, baseRate: 0.2, nodes: 5, ready: true, lowerBound: 0.46, bar: 0.25, minN: 4, baseN: 9, baseNodes: 4, harmed: 0, baseHarmed: 0 };
      if (a === 'refreshValues') return { expectedEfficacy: null, n: 9, baseRate: 0.6, nodes: 3, ready: true, lowerBound: 0.52, bar: 0.65, minN: 4, baseN: 9, baseNodes: 4, harmed: 0, baseHarmed: 0 };
      if (a === 'healNode') return { expectedEfficacy: null, n: 2, baseRate: 0.6, nodes: 1, ready: false, lowerBound: null, bar: null, minN: 4, baseN: 9, baseNodes: 4, harmed: 0, baseHarmed: 0 };
      return null;
    },
  };
  const joined = plain(renderEngine(ctx(200, 40, arms)));
  assert.match(joined, /ping 75% \(n≈8\.0, 5 nodes\)/,
    `granted claim: ${joined.slice(0, 900)}`);
  // The bound is its OWN bit (v0.44.0) so fitBits can shed it without taking
  // the whole arm — and it names its action so it can never be orphaned.
  assert.match(joined, /ping ≥46% at 95%/, 'the bound that earned the claim');
  assert.match(joined, /refreshValues not distinguishable \(n≈9\.0, 3 nodes\)/);
  assert.match(joined, /healNode still learning \(n≈2\.0 of 4, 1 node\)/);
  // The unjudged arm must not borrow the judged arm's words.
  assert.doesNotMatch(joined, /healNode not distinguishable/);
});

test('the granted-claim bound is qualified — a bare second percentage is a range endpoint of unknown kind (v0.44.0)', () => {
  const arms: Partial<DataProvider> = {
    efficacyFor: (_k, a) => (a === 'ping'
      ? { expectedEfficacy: 0.75, n: 8, baseRate: 0.2, nodes: 5, ready: true, lowerBound: 0.46, bar: 0.25, minN: 4, baseN: 9, baseNodes: 4, harmed: 0, baseHarmed: 0 }
      : null),
  };
  const line = plain(renderEngine(ctx(200, 40, arms))).split('\n').find((l) => /ping 75%/.test(l)) ?? '';
  assert.match(plain(renderEngine(ctx(200, 40, arms))), /ping ≥46% at 95%/,
    `the bound must say WHAT it is and WHOSE it is: "${line.trim()}"`);
});

test('at the modal 80x24 a harmful arm keeps BOTH its efficacy and its regression count (v0.44.0)', () => {
  // Welding the harm count and the bound into the arm bit pushed the whole arm
  // past 80 columns, and fitBits drops WHOLE bits — so the modal terminal lost
  // the efficacy AND the harm together, while 24 body rows sat blank.
  const arms: Partial<DataProvider> = {
    controlArm: (k) => (k === 'rtt-degraded' ? { n: 9, ok: 3, bad: 1, nodes: 4, minN: 4 } : null),
    efficacyFor: (_k, a) => (a === 'ping'
      ? { expectedEfficacy: 0.75, n: 8, baseRate: 0.33, nodes: 5, ready: true, lowerBound: 0.46,
          bar: 0.38, minN: 4, baseN: 9, baseNodes: 4, harmed: 2, baseHarmed: 1 }
      : null),
  };
  const joined = plain(renderEngine(ctx(80, 24, arms)));
  assert.match(joined, /ping 75%/, `the efficacy must survive 80 cols: ${joined.slice(0, 900)}`);
  assert.match(joined, /ping: n≈2\.0 worse/,
    'and so must the regression count — it is the bit that argues against acting');
});

test('the regression count is marked as the decayed WEIGHT it is (v0.44.0)', () => {
  // This screen's own legend says bare numbers are cumulative node counts, so
  // a bare "2.0 worse" beside "5 nodes" reads as a second tally.
  const arms: Partial<DataProvider> = {
    efficacyFor: (_k, a) => (a === 'ping'
      ? { expectedEfficacy: null, n: 8, baseRate: 0.33, nodes: 5, ready: true, lowerBound: 0.2,
          bar: 0.38, minN: 4, baseN: 9, baseNodes: 4, harmed: 2, baseHarmed: 0 }
      : null),
  };
  const joined = plain(renderEngine(ctx(200, 40, arms)));
  assert.match(joined, /ping: n≈2\.0 worse/);
  assert.doesNotMatch(joined, /[^≈]2\.0 worse/, 'never a bare number where the legend says tally');
});

test('the CONTROL arm discloses its own regressions too (v0.44.0)', () => {
  // controlArm().bad was tallied, persisted and plumbed end-to-end while no
  // screen showed it. A kind that self-heals 60% and self-worsens 30% is not
  // the same animal as one that self-heals 60% and stalls 40%.
  const arms: Partial<DataProvider> = {
    controlArm: (k) => (k === 'rtt-degraded' ? { n: 10, ok: 6, bad: 3, nodes: 4, minN: 4 } : null),
  };
  const joined = plain(renderEngine(ctx(200, 40, arms)));
  assert.match(joined, /self-heal 60% \(n≈10\.0, 4 nodes, n≈3\.0 worse\)/,
    `the control arm's own harm: ${joined.slice(0, 900)}`);
});

test('an arm with no control arm to compare against says THAT, not "not distinguishable" (v0.44.0)', () => {
  // "Not distinguishable" asserts a comparison was made and came out level.
  // With no control arm, no comparison was performed at all — REMEDY has said
  // so since v0.43.1 while this screen still claimed the verdict.
  const arms: Partial<DataProvider> = {
    controlArm: () => null,
    efficacyFor: (_k, a) => (a === 'ping'
      ? { expectedEfficacy: null, n: 8, baseRate: null, nodes: 5, ready: true, lowerBound: 0.4,
          bar: null, minN: 4, baseN: 0, baseNodes: 0, harmed: 0, baseHarmed: 0 }
      : null),
  };
  const joined = plain(renderEngine(ctx(200, 40, arms)));
  assert.match(joined, /ping measured, no control arm yet \(n≈8\.0, 5 nodes\)/);
  assert.doesNotMatch(joined, /ping not distinguishable/,
    'a comparison that was never performed cannot have come out level');
});

test('a driver-link FAULT is named ahead of the client prose (v0.47.0)', () => {
  // A homeId mismatch PURGES driver telemetry, and the operator saw only the
  // bare word `stopped`. The one fact that explains it — and points at the
  // misconfiguration behind it — sat in a field no screen read.
  const joined = plain(renderEngine(ctx(200, 40, {
    driverWsState: () => 'stopped',
    driverWsStatus: () => 'stopped (backoff 30s)',
    driverLinkFault: () => 'homeId mismatch — driver telemetry PURGED (check driver_ws_url)',
  })));
  assert.match(joined, /homeId mismatch — driver telemetry PURGED/,
    `the cause must render: ${joined.slice(0, 700)}`);
  const line = joined.split('\n').find((l) => /DRIVER LINK/.test(l)) ?? '';
  void line;
  // The fault gets its own row: as a BIT it was the thing shed exactly when the
  // line got busy, which is when an operator most needs it.
  const faultRow = joined.split('\n').find((l) => /homeId mismatch/.test(l)) ?? '';
  assert.doesNotMatch(faultRow, /DRIVER LINK/, 'its own row, not competing for the label line');
  assert.match(faultRow, /⚠/, 'and marked as an alarm');
});

test('a healthy driver link renders no fault bit at all (v0.47.0)', () => {
  const joined = plain(renderEngine(ctx(200, 40, {
    driverWsState: () => 'live', driverWsStatus: () => 'live (schema 41, home 1)',
    driverLinkFault: () => null,
  })));
  assert.match(joined, /DRIVER LINK/);
  assert.doesNotMatch(joined, /homeId mismatch|PURGED|⚠/, 'no fault ⇒ no alarm row at all');
});

test('the driver-link fault survives the modal 80 columns (v0.47.0)', () => {
  // fitBits sheds from the right, and the client's prose is the LAST bit — so
  // the fault outranks it for space. A purged link that renders as `stopped`
  // with no cause is the defect this exists to prevent.
  const joined = plain(renderEngine(ctx(80, 24, {
    driverWsState: () => 'stopped',
    driverWsStatus: () => 'stopped (backoff 30s, retry 4/8, last error ECONNREFUSED at 19:04:11)',
    driverLinkFault: () => 'homeId mismatch — driver telemetry PURGED (check driver_ws_url)',
  })));
  assert.match(joined, /homeId mismatch/, `the fault must survive 80 cols: ${joined.slice(0, 700)}`);
});

test('a control arm AT readiness does quote its rate (v0.50.0)', () => {
  // The gate must not swallow a legitimately-measured base rate.
  const joined = plain(renderEngine(ctx(140, 30, {
    controlArm: (k) => (k === 'rtt-degraded' ? { n: 12.9, ok: 11.2, bad: 1, nodes: 13, minN: 4 } : null),
  })));
  assert.match(joined, /self-heal 87% \(n≈12\.9, 13 nodes, n≈1\.0 worse\)/,
    `a ready arm still publishes: ${joined.slice(0, 800)}`);
  assert.doesNotMatch(joined, /self-heal still learning/);
});

test('the LEARNED tallies row sheds whole tallies with +N, never a mid-word cut (v0.51.0)', () => {
  // This row used a raw join into `push`, which blind-truncates. At 80 columns
  // it read "...· 2 undersampled (node r" and THREE tallies vanished — among
  // them `refused as misdiagnosis`, the ledger's own count of times it decided
  // a detector was WRONG. The row eight lines above already used fitBits.
  const k = 'rtt-degraded' as SymptomKind;
  const all: Partial<DataProvider> = {
    controlArm: (kind) => (kind === k ? { n: 6.2, ok: 5.1, bad: 0, nodes: 3, minN: 4 } : null),
    unverifiableCount: (kind) => (kind === k ? 3 : 0),
    unverifiableTransientCount: (kind) => (kind === k ? 1 : 0),
    unverifiableUndersampledCount: (kind) => (kind === k ? 2 : 0),
    unverifiableUnprobeableCount: (kind) => (kind === k ? 1 : 0),
    confoundedCount: (kind) => (kind === k ? 1 : 0),
    falsePositives: (kind) => (kind === k ? 4 : 0),
  };
  for (const cols of [80, 120, 200]) {
    const lines = renderEngine(ctx(cols, 40, all));
    const row = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).find((l) => l.includes('○ 3 unscoreable'));
    assert.ok(row, `${cols}: the tallies row must render`);
    if (!row.includes('refused as misdiagnosis')) {
      // Shed is fine — a SILENT shed is not.
      assert.match(row, /\+\d+\s*$/, `${cols}: a shortened tallies row must disclose "+N": "${row}"`);
    }
    // And never a bare mid-word cut: the row must end on a complete tally or +N.
    assert.doesNotMatch(row, /\(node r$|misdiagnos$|unscoreabl$/, `${cols}: mid-word cut: "${row}"`);
  }
});

test('ENGINE NAMES the kind it cannot score, rather than omitting it (v0.55.0)', () => {
  // SCORED_KINDS never contained `node-down`, so the mesh's most alarming kind
  // was ABSENT from the screen whose job is "what has it learned?" — a fourth
  // way of saying nothing beside the three empty states above it. Absence read
  // as "no episode has closed yet"; the truth is "this arm was never fed and
  // never will be". node-down opens no episode at all, so no counter can bring
  // the row into existence: it must be UNGATED.
  for (const cols of [40, 48, 60, 80, 100, 120, 200]) {
    const lines = renderEngine(ctx(cols, 40));
    const joined = plain(lines);
    assert.match(joined, /node-down/, `${cols}: the unscoreable kind must be named`);
    const row = joined.split('\n').find((l) => /not scored/.test(l)) ?? '';
    assert.ok(row, `${cols}: the reason must render`);
    assert.match(row, /REMEDY/,
      `${cols}: the pointer to the card that explains it must survive: "${row}"`);
    assert.match(row, /by design/,
      `${cols}: "by design" separates "never will be" from "still learning": "${row}"`);
    lines.forEach((l) => assert.ok(visLen(l) <= cols, `${cols}: row over width: "${l}"`));
  }
});

test('ENGINE names every kind the shared ORACLE calls unscoreable (v0.55.0)', () => {
  // Bound in BOTH directions: the screen's list is not a second opinion. A
  // future unscoreable kind added to ledgerText must not be silently omitted
  // here, and a kind listed here that the oracle can score must not claim it.
  const joined = plain(renderEngine(ctx(120, 40)));
  const KINDS: SymptomKind[] = [
    'return-path-degraded', 'chronic-return-path', 'quiet-node', 'dead-flap', 's2-desync',
    'weak-signal', 'rtt-degraded', 'rate-fallback', 'route-churn', 'node-down',
    'missed-report', 'repeated-frames', 'missed-replies',
  ];
  for (const k of KINDS) {
    if (unscoreableReason(k) != null) {
      assert.ok(joined.includes(k), `the oracle calls ${k} unscoreable — ENGINE must say so`);
    }
  }
});

test('ENGINE tells "auto-ping off" apart from "write actions off" (v0.59.0)', () => {
  // Two different facts with OPPOSITE remedies — one is a feature toggle, the
  // other is the master safety gate that also silences every manual action on
  // every screen — and the screen has both, but printed "one or the other".
  const off = plain(renderEngine({ ...ctx(120, 30, { autoPingState: () => null }), actionsEnabled: false }));
  assert.match(off, /WRITE ACTIONS are off/, `the master gate must be named: ${off.slice(0, 400)}`);
  assert.match(off, /neither can you/, 'and its consequence for the operator stated');

  const apOff = plain(renderEngine({ ...ctx(120, 30, { autoPingState: () => null }), actionsEnabled: true }));
  assert.match(apOff, /auto-ping is disabled/, `the feature toggle must be named: ${apOff.slice(0, 400)}`);
  assert.match(apOff, /manual actions still work/, 'and its DIFFERENT consequence stated');
  assert.notEqual(off, apOff, 'the two states must not render identically');
});

test('ENGINE says WHY the S2 lane is dark, not just that the socket is live (v0.62.0; v0.76.0)', () => {
  // The socket can be `live` while the log subscription feeding S2-desync
  // detection is dark — refused, paused by the storm guard, silent, or below
  // info — and the detector is then blind on a screen still rendering DRIVER LINK `live`.
  // `s2LaneLive` collapsed the causes into one boolean whose callers record
  // `null`, so "nothing to report" and "cannot report" were one value.
  const resumeAt = NOW + 5 * 60_000;
  for (const [fault, phrase] of [
    ['storm-paused', /paused; it resumes on its own at \d\d:\d\d/],
    ['refused', /refused the log subscription; it is asked for again on the next reconnect/],
    ['silent', /no driver log line after verbose ones; re-subscribed once, back with the next line\.\n.*The log forwarder may be detached \(a Z-Wave JS UI debug capture\), or the level was lowered with no event\./],
    ['level', /the driver logs below info, which never writes the lines it counts; back at info\./],
  ] as const) {
    const joined = plain(renderEngine(ctx(140, 40, {
      driverWsStatus: () => 'live (schema 41)',
      driverWsState: () => 'live',
      s2LaneFault: () => fault,
      s2LaneResumeAt: () => (fault === 'storm-paused' ? resumeAt : null),
    })));
    assert.match(joined, new RegExp(`S2 lane ${fault}`), `${fault}: the lane's state must reach the row`);
    assert.match(joined, phrase, `${fault}: and the CAUSE must be named: ${joined.slice(0, 500)}`);
    assert.doesNotMatch(joined, /Raise its log level/, 'the subscription never depends on the level (zwave-js-server server.ts)');
    // A reconnect does not re-attach a forwarder another client holds started.
    if (fault === 'silent') assert.doesNotMatch(joined, /or a reconnect/, 'silent: a reconnect is not promised to bring it back');
  }
  const noTime = plain(renderEngine(ctx(140, 40, {
    driverWsStatus: () => 'live (schema 41)', driverWsState: () => 'live', s2LaneFault: () => 'storm-paused',
  })));
  assert.match(noTime, /it resumes on its own\./, 'no resume time known: none is invented');
  // A healthy lane says nothing — an always-on row is noise.
  const ok = plain(renderEngine(ctx(140, 40, {
    driverWsStatus: () => 'live (schema 41)', driverWsState: () => 'live', s2LaneFault: () => null,
  })));
  assert.doesNotMatch(ok, /S2 lane/, 'a live lane raises no row');
});

test('ENGINE shows a node held after an own-probe kill, and its own-probe kills in 24 h (v0.71.0)', () => {
  const ap = (over: Record<string, unknown>) => AP({ nodes: [{ nodeId: 49, deadSinceMs: null, attempts: 0, nextEligibleMs: null, missStreak: 0,
    launchFailures: 0, pending: 0, gaveUp: false, launchGaveUp: false, talkingWhileDead: false, reads: 0, readOwed: false, firstPingOut: false,
    readRevivals24h: 0, probeKills24h: 0, probeHeldUntilMs: null, ...over }] });
  const held = plain(renderEngine(ctx(120, 30, { autoPingState: () => ap({ probeKills24h: 2, probeHeldUntilMs: NOW + 9 * 60_000 }) })));
  assert.match(held, /#49 .*2 own-probe kills 24h/, 'a node our probes knocked Dead is tracked, with the count');
  assert.match(held, /probes held (8|9)m/, 'and the hold says how long it has left');
  const once = plain(renderEngine(ctx(120, 30, { autoPingState: () => ap({ probeKills24h: 1, probeHeldUntilMs: NOW - 1 }) })));
  assert.match(once, /#49 .*1 own-probe kill 24h/, 'singular, and still tracked after the hold lifts');
  assert.doesNotMatch(once, /probes held/, 'a lifted hold is not shown');
  const quiet = plain(renderEngine(ctx(120, 30, { autoPingState: () => ap({}) })));
  assert.doesNotMatch(quiet, /#49/, 'a node with nothing to show is not a tracked row');
});

test('the ENGINE header says automatic remediation is not admitted, in words that fit (v0.72.0)', () => {
  for (const [cols, want] of [[160, /automatic remediation: none admitted \(DESIGN §3\.5\)/], [80, /auto-remediation: none admitted/]] as const) {
    const raw = renderEngine(ctx(cols, 24));
    const head = plain(raw).split('\n').find((l) => l.startsWith('AUTO-PING')) ?? '';
    assert.match(head, want, `${cols} cols: "${head}"`);
    for (const l of raw) assert.ok(visLen(l) <= cols, `${cols} cols: ${visLen(l)} > ${cols}`);
  }
});

test('a paused ENGINE names who paused, since when, and how to resume — and fits (v0.72.0)', () => {
  const since = NOW - 2 * 3_600_000;
  // At 80 columns the HA exit takes its short form (second review): the full
  // entity id was clipped mid-name there.
  const hows: Record<string, Record<number, RegExp>> = {
    tui: { 80: /resume: Controller 3 → A/, 120: /resume: Controller 3 → A/ },
    ha: { 80: /resume: the HA toggle off/, 120: /resume: turn off input_boolean\.zwave_tui_pause_autonomy/ },
  };
  for (const [by] of [[['tui']], [['ha']]] as const) {
    for (const cols of [80, 120]) {
      const how = hows[by[0]][cols];
      const raw = renderEngine(ctx(cols, 24, {
        autoPingState: () => AP({ suppressed: 'paused' }),
        autonomyPause: () => ({ by: [...by], since, reason: 'x' }),
        sleeperWatches: () => [],
      }));
      const joined = plain(raw);
      assert.match(joined, new RegExp(`suppressed: paused \\(by ${by[0]} since \\d\\d:\\d\\d, 2\\.0h\\)`), `${cols}: ${joined}`);
      assert.match(joined, how, `${cols} cols`);
      for (const l of raw) assert.ok(visLen(l) <= cols, `${cols} cols: ${visLen(l)} > ${cols}`);
    }
  }
  const running = plain(renderEngine(ctx(120, 24)));
  assert.doesNotMatch(running, /resume:/, 'no resume hint while running');
  assert.match(running, /\[Z\] PAUSE|Z PAUSE/, 'the command bar offers the pause');
});

test('LEARNED shows the ladder arm apart, the pooled legacy arm as unclaimed, deaths after an action, and live span — and fits 80 columns (v0.72.0)', () => {
  const day = 86_400_000;
  const over: Partial<DataProvider> = {
    controlArm: (k) => (k === 'rtt-degraded' ? { n: 6, ok: 3, bad: 0, nodes: 4, minN: 4 } : null),
    efficacyFor: (k, a) => (k === 'rtt-degraded' && a === 'healNode'
      ? { expectedEfficacy: null, n: 1, baseRate: 0.5, nodes: 1, ready: false, lowerBound: null, bar: null, minN: 4, baseN: 6, baseNodes: 4, harmed: 0, baseHarmed: 0 }
      : null),
    actorArms: (k) => (k === 'rtt-degraded' ? [
      { action: 'ping', origin: 'engine', n: 3.2, ok: 1, bad: 0, nodes: 2, lastAt: NOW - 3 * day, killedAfter: 0 },
      { action: 'healNode', origin: 'you', n: 1, ok: 0, bad: 0, nodes: 1, lastAt: NOW - day, killedAfter: 2 },
    ] : []),
    pooledArm: (k, a) => (k === 'rtt-degraded' && a === 'ping' ? { n: 17.8, lastAt: null, nodes: 9, legacyN: 14.6, legacyNodes: 5 } : null),
    liveSpan: (k) => (k === 'rtt-degraded' ? { since: NOW - 5 * day, scored: [4, 2, 1, 0], unscored: [9, 3, 1, 1], byNode: [{ nodeId: 56, n: 2 }, { nodeId: 11, n: 1 }], byNodeN: 3, byNodeSince: NOW - 5 * day } : null),
    routeSymptomsAfter: (a, o) => (a === 'healNode' && o === 'you' ? 1 : 0),
  };
  for (const [cols, rows] of [[80, 60], [140, 60]] as const) {
    const raw = renderEngine(ctx(cols, rows, over));
    for (const l of raw) assert.ok(visLen(l) <= cols, `${cols} cols: ${visLen(l)} > ${cols}: ${l}`);
    const j = plain(raw);
    assert.match(j, /ladder ping n≈3\.2/, `${cols}: the ladder arm has its own row`);
    assert.match(j, /shown, never claimed/, `${cols}`);
    assert.match(j, /\(learned before v0\.72\.0, all origins: ping n≈14\.6, 5 nodes — not claimed\)/, `${cols}: the decayed pre-actor share, with the nodes that had taught it at the snapshot (not the pooled arm's growing 9)`);
    assert.match(j, /healNode: Dead ≤15m after ×2/, `${cols}: a death after the operator's heal is harm evidence`);
    assert.match(j, /live ≥10m: 3\/8 scored since \d\d-\d\d from 2 nodes \(node 56: 2\)/, `${cols}: the episode count names its nodes, in the same bit`);
    assert.match(j, /route symptoms opened ≤15m after: healNode \(you\) ×1/, `${cols}`);
    if (cols >= 140) assert.match(j, /last scored 72\.0h ago/, 'when the ladder arm last learned');
  }
});

test('the live-span count names its nodes: partial coverage says how many and since when; one node is named (v0.75.1)', () => {
  const day = 86_400_000;
  const render = (ls: Partial<LiveSpanView>): string => plain(renderEngine(ctx(140, 60, {
    controlArm: (k) => (k === 'rtt-degraded' ? { n: 6, ok: 3, bad: 0, nodes: 4, minN: 4 } : null),
    liveSpan: (k) => (k === 'rtt-degraded' ? { since: NOW - 20 * day, scored: [0, 30, 6, 1], unscored: [0, 5, 2, 1], byNode: [], byNodeN: 0, byNodeSince: null, ...ls } : null),
  })));
  assert.match(render({}), /live ≥10m: 37\/45 scored since \d\d-\d\d(?! from| ·)/, 'no per-node counts yet: the count alone');
  // …on its own row, so the tallies before it cannot crowd it out at 80 columns (v0.75.1 review).
  const crowded = plain(renderEngine(ctx(80, 60, {
    controlArm: (k) => (k === 'rtt-degraded' ? { n: 6, ok: 3, bad: 0, nodes: 4, minN: 4 } : null),
    unverifiableCount: (k) => (k === 'rtt-degraded' ? 3 : 0),
    falsePositives: (k) => (k === 'rtt-degraded' ? 2 : 0),
    liveSpan: (k) => (k === 'rtt-degraded' ? { since: NOW - 20 * day, scored: [0, 30, 6, 1], unscored: [0, 5, 2, 1], byNode: [], byNodeN: 0, byNodeSince: null } : null),
  })));
  assert.match(crowded, /live ≥10m: 37\/45 scored/, 'the count alone is never crowded out at 80 columns');
  const partial = render({ byNode: [{ nodeId: 56, n: 4 }, { nodeId: 11, n: 1 }], byNodeN: 5, byNodeSince: NOW - day });
  assert.match(partial, /live ≥10m: 37\/45 scored since \d\d-\d\d · 5 since \d\d-\d\d \d\d:\d\d from 2 nodes \(node 56: 4\)/, 'partial: how many are covered, and since when, to the minute');
  assert.match(render({ byNode: [{ nodeId: 56, n: 4 }, { nodeId: 11, n: 1 }], byNodeN: 5, byNodeSince: null }),
    /live ≥10m: 37\/45 scored since \d\d-\d\d · 5 of them from 2 nodes \(node 56: 4\)/, 'no recorded start: none is printed');
  const one = render({ scored: [0, 3, 0, 0], unscored: [0, 0, 0, 0], byNode: [{ nodeId: 56, n: 3 }], byNodeN: 3, byNodeSince: NOW - 20 * day });
  assert.match(one, /live ≥10m: 3\/3 scored since \d\d-\d\d from 1 node \(node 56\)/);
  const spread = render({ scored: [0, 3, 0, 0], unscored: [0, 0, 0, 0], byNode: [{ nodeId: 8, n: 1 }, { nodeId: 11, n: 1 }, { nodeId: 56, n: 1 }], byNodeN: 3, byNodeSince: NOW - 20 * day });
  assert.match(spread, /live ≥10m: 3\/3 scored since \d\d-\d\d from 3 nodes(?! \()/, 'no node is named when none has more than one');
});

test('the live-span row keeps the count AND its nodes at every width, with two-digit counts (v0.75.1 review)', () => {
  const day = 86_400_000;
  const ls: LiveSpanView = { since: NOW - 20 * day, scored: [0, 30, 6, 1], unscored: [0, 5, 2, 1],
    byNode: [{ nodeId: 156, n: 14 }, { nodeId: 111, n: 9 }], byNodeN: 23, byNodeSince: NOW - 2 * day };
  // Three-digit counts at the narrowest session width (60): the shortest form still ends in "nodes".
  const big: LiveSpanView = { since: NOW - 20 * day, scored: [0, 200, 30, 10], unscored: [0, 40, 5, 5],
    byNode: [{ nodeId: 156, n: 80 }, { nodeId: 111, n: 25 }], byNodeN: 105, byNodeSince: NOW - 2 * day };
  for (const cols of [60, 61, 62]) {
    const j = plain(renderEngine(ctx(cols, 60, {
      controlArm: (k) => (k === 'rtt-degraded' ? { n: 6, ok: 3, bad: 0, nodes: 4, minN: 4 } : null),
      liveSpan: (k) => (k === 'rtt-degraded' ? big : null),
    })));
    assert.match(j, /live ≥10m: 240\/290 scored · 105 from 2 nodes/, `${cols}: count, how many attributed, and "nodes" whole`);
  }
  for (const cols of [60, 61, 62, 80, 100, 140]) {
    const raw = renderEngine(ctx(cols, 60, {
      controlArm: (k) => (k === 'rtt-degraded' ? { n: 6, ok: 3, bad: 0, nodes: 4, minN: 4 } : null),
      unverifiableCount: (k) => (k === 'rtt-degraded' ? 3 : 0),
      liveSpan: (k) => (k === 'rtt-degraded' ? ls : null),
    }));
    for (const l of raw) assert.ok(visLen(l) <= cols, `${cols} cols: ${visLen(l)} > ${cols}: ${l}`);
    const j = plain(raw);
    assert.match(j, /live ≥10m: 37\/45 scored/, `${cols}: the count is never dropped`);
    assert.match(j, /from 2 nodes/, `${cols}: and never shown without its nodes`);
    assert.match(j, /23 (since|attributed|from)/, `${cols}: nor without how many are attributed`);
  }
  assert.match(plain(renderEngine(ctx(140, 60, { controlArm: (k) => (k === 'rtt-degraded' ? { n: 6, ok: 3, bad: 0, nodes: 4, minN: 4 } : null), liveSpan: (k) => (k === 'rtt-degraded' ? ls : null) }))),
    /live ≥10m: 37\/45 scored since \d\d-\d\d · 23 since \d\d-\d\d \d\d:\d\d from 2 nodes \(node 156: 14\)/, 'the longest form where it fits');
});

test('ENGINE shows the pause from its own state: before the next pass, beneath a higher suppression, and with auto-ping off (v0.72.0 review)', () => {
  const since = NOW - 3_600_000;
  const pause = () => ({ by: ['tui' as const], since, reason: 'x' });
  const lag = plain(renderEngine(ctx(120, 30, { autoPingState: () => AP({ suppressed: 'none' }), autonomyPause: pause })));
  assert.match(lag, /suppressed: paused \(by tui since \d\d:\d\d, 60m\)/, 'right after Z, before auto-ping has run a pass');
  const storm = plain(renderEngine(ctx(120, 30, { autoPingState: () => AP({ suppressed: 'storm' }), autonomyPause: pause })));
  assert.match(storm, /suppressed: storm/);
  assert.match(storm, /also paused \(by tui since \d\d:\d\d, 60m\) · resume: Controller 3 → A/);
  const off = plain(renderEngine(ctx(120, 30, { autoPingState: () => null, autonomyPause: pause })));
  assert.match(off, /automatic writes paused \(by tui since \d\d:\d\d, 60m\) — nothing to stop while auto-ping is off/);
  const resuming = plain(renderEngine(ctx(120, 30, { autoPingState: () => AP({ suppressed: 'paused' }) })));
  assert.match(resuming, /resuming — auto-ping sends again at its next pass/);
});

test('the pause shows before auto-ping\'s first pass, and every pause line fits 80 columns with both sources (second review)', () => {
  const since = NOW - 3_600_000;
  const both = () => ({ by: ['tui' as const, 'ha' as const], since, reason: 'x' });
  const first = plain(renderEngine(ctx(80, 30, { autoPingState: () => AP({ lastTickMs: null }), autonomyPause: both })));
  assert.match(first, /automatic writes paused/);
  for (const [label, over] of [
    ['also-paused', { autoPingState: () => AP({ suppressed: 'storm' }), autonomyPause: both }],
    ['off', { autoPingState: () => null, autonomyPause: both }],
    ['paused', { autoPingState: () => AP({ suppressed: 'paused' }), autonomyPause: both }],
    ['missing', { autoPingState: () => AP({ suppressed: 'paused' }), autonomyPause: () => ({ ...both(), haMissing: true }) }],
  ] as const) {
    const raw = renderEngine(ctx(80, 30, over as never));
    for (const l of raw) assert.ok(visLen(l) <= 80, `${label}: ${visLen(l)} > 80`);
    const hint = plain(raw).split('\n').find((l) => /resume:/.test(l)) ?? '';
    assert.match(hint, /resume: (Controller 3 → A|the HA toggle off|3 → A \+ HA toggle|HA toggle off)/, `${label}: "${hint}"`);
    assert.doesNotMatch(hint, /input_boolean\.zwave_tui_pause_au(?!tonomy)/, `${label}: the entity id is never clipped`);
    if (label === 'missing') assert.doesNotMatch(hint, /HA toggle off/, 'a missing toggle has no switch to name');
  }
});

test('every pause line fits a 40-column terminal whole (third review)', () => {
  const since = NOW - 3_600_000;
  for (const by of [['tui'], ['ha'], ['tui', 'ha']] as const) {
    for (const over of [{ autoPingState: () => AP({ suppressed: 'paused' }) }, { autoPingState: () => AP({ suppressed: 'storm' }) }, { autoPingState: () => null }]) {
      const raw = renderEngine(ctx(40, 30, { ...over, autonomyPause: () => ({ by: [...by], since, reason: 'x' }) } as never));
      const hint = plain(raw).split('\n').find((l) => /resume:/.test(l)) ?? '';
      assert.match(hint, /resume: (Controller 3 → A|HA toggle off|3 → A \+ HA toggle|the HA toggle off)\s*$/, `${by}: "${hint}"`);
    }
  }
});

test('at 80 columns a missing HA toggle is still named on ENGINE (fourth review)', () => {
  const raw = renderEngine(ctx(80, 30, { autoPingState: () => AP({ suppressed: 'paused' }),
    autonomyPause: () => ({ by: ['ha' as const], since: NOW - 60_000, reason: 'x', haMissing: true }) }));
  const hint = plain(raw).split('\n').find((l) => /resume:/.test(l)) ?? '';
  assert.match(hint, /Controller 3 → A \(HA toggle gone\)/, hint);
  for (const l of raw) assert.ok(visLen(l) <= 80);
});

test('ENGINE says how many sleepers the missed-report watch covers, and why each other one is not (v0.73.0)', () => {
  const w = (nodeId: number, watched: boolean, reason: string | null) =>
    ({ nodeId, watched, reason, periodMs: null, source: null, silentMs: null, radioAllowance: false, severity: null }) as never;
  const out = plain(renderEngine(ctx(120, 40, {
    driverWsStatus: () => 'live (schema 41, home 3586281591)', driverWsState: () => 'live',
    sleeperWatches: () => [w(60, true, null), w(61, true, null), w(63, false, 'no-declared-interval')],
  })));
  assert.match(out, /SLEEPERS {2}2 of 3 watched for a missed report/);
  assert.match(out, /#63 declares no report interval/);
  const none = plain(renderEngine(ctx(120, 40, { driverWsStatus: () => 'live', driverWsState: () => 'live', sleeperWatches: () => [] })));
  assert.doesNotMatch(none, /SLEEPERS/, 'a mesh with no sleepers has no row');
});

test('ENGINE names missed-report, repeated-frames and missed-replies as not scored, each with its own reason (v0.74.1, v0.82.0)', () => {
  for (const cols of [40, 60, 80, 120, 200]) {
    const joined = plain(renderEngine(ctx(cols, 60)));
    for (const kind of ['missed-report', 'repeated-frames', 'missed-replies']) {
      const at = joined.split('\n').findIndex((l) => l.trim() === kind);
      assert.ok(at >= 0, `${cols}: ${kind} must be named`);
      const row = joined.split('\n')[at + 1] ?? '';
      assert.match(row, /not scored/, `${cols}: ${kind} reason: "${row}"`);
      assert.match(row, /REMEDY/, `${cols}: ${kind} keeps its pointer: "${row}"`);
      assert.doesNotMatch(row, /outage|control arm/, `${cols}: ${kind} must not borrow node-down's reason: "${row}"`);
      // 49-106 columns fit the middle form, not only the shortest (review: dropping it passed).
      if (cols === 60 || cols === 80) assert.match(row, /see its REMEDY card/, `${cols}: ${kind}: "${row}"`);
    }
  }
  const wide = plain(renderEngine(ctx(200, 60)));
  assert.match(wide, /sleeping device cannot be probed/);
  assert.match(wide, /duplicate bursts/);
  assert.match(wide, /a 24 h count of missed replies/);
  // The widest form whole, the reason and the card it points to (review: each
  // clause could be cut and the fragments above still matched).
  assert.match(wide, /\n {2,}○ not scored by design — a 24 h count of missed replies, not a per-sample reading\. See its REMEDY card\.\n/);
});


test('REFRESH TRIAL: off, latched, in flight and the counts, each in words (v0.75.0)', () => {
  const tally = (n: number, ok: number, deaths: number) => ({ n, ok, worse: 0, deaths, unscoreable: 1, lost: 0, over: 0 });
  const view = (over: Record<string, unknown> = {}) => ({
    enabled: true, phase: 'running', startedAt: NOW - 86_400_000, deadlineAt: NOW + 86_400_000 * 100, target: 30,
    treated: tally(4, 2, 1), held: tally(5, 1, 0), latch: null, exclusions: [], open: null, idle: 'outside 09:00–20:00', verdict: null, decided24h: 1,
    profile: { mains: 35, differs: 3, unknown: 0 }, ...over,
  });
  const at = (v: unknown): string => plain(renderEngine(ctx(140, 60, { refreshTrial: () => v as never })));
  assert.match(at(view({ enabled: false, startedAt: null })), /REFRESH TRIAL[\s\S]*off — refresh_trial_enabled is off\. Nothing is randomized or sent\./);
  const running = at(view());
  assert.match(running, /running +· waiting: outside 09:00–20:00/);
  assert.match(running, /treated 4\/30 \(2 improved, 1 died\) · held 5\/30 \(1 improved\)/);
  assert.match(at(view({ latch: { at: NOW - 60_000, reason: 'a second direct kill within 7 days', clear: 'restart-with-option-off' } })), /LATCHED: a second direct kill within 7 days .* clear: start the add-on with refresh_trial_enabled off/);
  assert.match(at(view({ latch: { at: NOW - 60_000, reason: 'trial file unreadable (x)', clear: 'move-file-aside' } })), /LATCHED: trial file unreadable .* clear: move \/data\/refresh_trial\.json aside/);
  assert.match(at(view({ enabled: false, startedAt: null, latch: { at: NOW, reason: 'trial file unreadable (x)', clear: 'move-file-aside' } })), /off — refresh_trial_enabled is off[\s\S]*latched while off: trial file unreadable/, 'off with an unreadable file: off, and how to clear it');
  // The revisit condition's second half, per node: why a plain-switch mesh never decides.
  assert.match(at(view({ profile: { mains: 35, differs: 0, unknown: 0 } })), /eligible nodes: 0 of 35 mains — a refresh must send more than the probe's one Get \(P5\)/);
  assert.match(at(view({ treated: { ...tally(30, 20, 1), over: 2 } })), /past 30: 2\+0/);
  assert.match(at(view({ open: { nodeId: 56, arm: 'treated', decidedAt: NOW - 120_000, send: 'ok' } })), /#56 treated .* send ok .* in flight/);
  assert.match(at(view({ exclusions: [{ nodeId: 12, until: NOW + 86_400_000 }] })), /#12 excluded to/);
  assert.doesNotMatch(plain(renderEngine(ctx(140, 60))), /REFRESH TRIAL/, 'no trial attached, no block');
});

test('LEARNED shows the refusal tally of a kind SCORED_KINDS omits — ghost-suspect — on its own two rows, at every width (v0.79.9)', () => {
  // ghost-suspect is the ONE kind a driver refusal indicts (REFUSAL_INDICTS),
  // and LEARNED iterated only SCORED_KINDS, which never held it: the tally
  // reached REMEDY's card and no row here. The only fp test above feeds
  // rtt-degraded, which production can never refuse.
  const ghost: Partial<DataProvider> = { falsePositives: (k) => (k === 'ghost-suspect' ? 2 : 0) };
  for (const cols of [40, 60, 80, 120]) {
    for (const rows of [24, 60]) {
      const lines = renderEngine(ctx(cols, rows, ghost));
      assert.equal(lines.length, rows, `${cols}x${rows}`);
      lines.forEach((l, i) => assert.ok(visLen(l) <= cols, `${cols}x${rows} row ${i}: ${visLen(l)} > ${cols}`));
    }
    // Room to show the whole LEARNED block: the tally is a whole bit, never cut.
    const shown = plain(renderEngine(ctx(cols, 60, ghost)));
    assert.match(shown, /\n {2}ghost-suspect\n {4}○ 2 refused as misdiagnosis\n/, `${cols}`);
    assert.doesNotMatch(shown, /nothing learned yet/, `${cols}: a refusal is something learned`);
  }
  // Silent at zero, like every tally: a clean detector says nothing.
  const clean = plain(renderEngine(ctx(120, 60)));
  assert.doesNotMatch(clean, /ghost-suspect/);
  assert.match(clean, /nothing learned yet/, 'control: an empty ledger still says so');
});

test('the n≈ legend needs a weight on screen: a refusal-only or tallies-only LEARNED block gets none (v0.79.9)', () => {
  // The legend keyed on anyLearned, which a refusal tally or a kind with only
  // unscoreable tallies sets with no n≈ anywhere in LEARNED.
  // Every whole form's head, the 40-column one included; a weight (n≈6.2) is not one.
  const legend = /n≈ (?:is recent-weighted|decays, )/;
  const ghost: Partial<DataProvider> = { falsePositives: (k) => (k === 'ghost-suspect' ? 2 : 0) };
  const tallies: Partial<DataProvider> = { unverifiableCount: (k) => (k === 'rtt-degraded' ? 3 : 0) };
  for (const cols of [40, 60, 80, 120]) {
    // Tallies first: they render on the base too, so the case fails on its own reason.
    const t = plain(renderEngine(ctx(cols, 60, tallies)));
    assert.match(t, /3 unscoreable/, `${cols}: fixture guard: the tallies row`);
    assert.doesNotMatch(t, legend, `${cols}: tallies-only, no legend`);
    const g = plain(renderEngine(ctx(cols, 60, ghost)));
    assert.match(g, /2 refused as misdiagnosis/, `${cols}: fixture guard: the refusal row`);
    assert.doesNotMatch(g, /n≈\d/, `${cols}: fixture guard: no weight drawn`);
    assert.doesNotMatch(g, legend, `${cols}: refusal-only, no legend`);
  }
  // Control: a weight on screen brings the legend, with the refusal rows beside it,
  // and the legend is one of its whole forms at every width, 40 included.
  const weighted: Partial<DataProvider> = { ...ghost,
    controlArm: (k) => (k === 'rtt-degraded' ? { n: 6.2, ok: 5.1, bad: 0, nodes: 3, minN: 4 } : null) };
  const both = plain(renderEngine(ctx(120, 60, weighted)));
  assert.match(both, /n≈6\.2/);
  assert.match(both, legend);
  const forms = [
    'n≈ is recent-weighted and saturates near 33; node counts are cumulative',
    'n≈ decays, saturates ~33; nodes cumulative',
    'n≈ decays, caps ~33; nodes cumulative',
  ];
  for (const cols of [40, 60, 80, 120]) {
    const row = plain(renderEngine(ctx(cols, 60, weighted))).split('\n').find((l) => /^ {2}n≈ /.test(l)) ?? '';
    assert.ok(forms.includes(row.trim()), `${cols}: "${row}" is a whole legend form`);
  }
});

/* ── v0.80.0: what the engine already knows, ordered by urgency at 80x24 ── */

const apNode = (nodeId: number, over: Partial<AutoPingSnapshot['nodes'][number]> = {}): AutoPingSnapshot['nodes'][number] => ({
  nodeId, deadSinceMs: null, attempts: 0, nextEligibleMs: null, missStreak: 0, launchFailures: 0, pending: 0,
  gaveUp: false, launchGaveUp: false, talkingWhileDead: false, reads: 0, readOwed: false, firstPingOut: false, readRevivals24h: 0,
  probeKills24h: 0, probeHeldUntilMs: null, ...over,
});

test('ENGINE ranks the tracked nodes alarm-first before its 8-row cap (v0.80.0)', () => {
  // The snapshot is in node-id order and the cap is a fixed 8: six low-id
  // nodes holding a 24 h own-probe kill, plus two Dead ones, filled the list,
  // and the highest-id node — the one that GAVE UP — fell into "1 more".
  const ns = [
    ...[2, 3, 4, 5, 6, 8].map((id) => apNode(id, { probeKills24h: 1 })),
    apNode(9, { missStreak: 2 }),
    apNode(10, { deadSinceMs: NOW - 25 * 60_000, attempts: 2 }),
    apNode(38, { gaveUp: true, attempts: 3, deadSinceMs: NOW - 3_600_000 }),
    apNode(39, { launchGaveUp: true }),
  ];
  const lines = plain(renderEngine(ctx(80, 24, { autoPingState: () => AP({ nodes: ns }) }))).split('\n');
  const rows = lines.filter((l) => /^ {2}#\d+ /.test(l)).map((l) => Number(/#(\d+)/.exec(l)![1]));
  assert.deepEqual(rows, [38, 39, 10, 9, 2, 3, 4, 5],
    `give-ups first, then Dead, then a miss streak, then the rest by id: ${JSON.stringify(rows)}`);
  assert.ok(lines.some((l) => /#38 .*GAVE UP — needs a human/.test(l)), 'the summons row survives the cap at 80x24');
  assert.ok(lines.some((l) => /○ 2 more tracked node\(s\)/.test(l)), 'and the two it hides are counted');
  // Control: with no alarm row the order is plain node id, as before.
  const calm = plain(renderEngine(ctx(80, 24, { autoPingState: () => AP({ nodes: [5, 3, 4].map((id) => apNode(id, { probeKills24h: 1 })) }) })))
    .split('\n').filter((l) => /^ {2}#\d+ /.test(l)).map((l) => Number(/#(\d+)/.exec(l)![1]));
  assert.deepEqual(calm, [3, 4, 5]);
});

test('a dormant driver link names its cause and what it costs on rows of their own at 80x24 (v0.80.0)', () => {
  // As the second bit the prose was shed at 80: `DRIVER LINK  dormant · +1`,
  // with the schema mismatch and the watches it turned off on no row at all.
  const prose = 'schema mismatch (server 20..31, tested 32..41) — driver telemetry dormant';
  for (const st of ['dormant', 'backoff', 'stopped'] as const) {
    const joined = plain(renderEngine(ctx(80, 24, { driverWsState: () => st, driverWsStatus: () => prose })));
    const at = joined.split('\n').findIndex((l) => /DRIVER LINK/.test(l));
    const rows = joined.split('\n').slice(at, at + 3);
    assert.match(rows[0], new RegExp(`DRIVER LINK\\s+${st}$`), `the label row names the state alone: ${JSON.stringify(rows)}`);
    assert.match(rows[1], /schema mismatch \(server 20\.\.31, tested 32\.\.41\)/, `the cause is on its own row: ${JSON.stringify(rows)}`);
    assert.match(rows[2], /background RSSI, S2-desync and duplicate-frame watches are off/, `and what it costs: ${JSON.stringify(rows)}`);
  }
  // Disabled: the prose row, no consequence — the link was never configured.
  const off = plain(renderEngine(ctx(80, 24, { driverWsState: () => 'disabled', driverWsStatus: () => 'disabled (no driver_ws_url)' })));
  assert.match(off, /\n {4}disabled \(no driver_ws_url\)/);
  assert.doesNotMatch(off, /watches are off/);
  // Live, connecting and handshake keep the prose as a bit beside the state.
  const live = plain(renderEngine(ctx(80, 24, { driverWsState: () => 'live', driverWsStatus: () => 'live (schema 41)' })));
  assert.match(live, /DRIVER LINK\s+live · live \(schema 41\)/);
  assert.doesNotMatch(live, /watches are off/);
  for (const st of ['connecting', 'handshake'] as const) {
    const up = plain(renderEngine(ctx(80, 24, { driverWsState: () => st, driverWsStatus: () => 'connecting to ws://core:3000' })));
    assert.match(up, new RegExp(`DRIVER LINK\\s+${st} · connecting to ws://core:3000`), up);
  }
});

const ep = (nodeId: number, kind: SymptomKind, over: Partial<OpenEpisodeSummary> = {}): OpenEpisodeSummary =>
  ({ key: `${nodeId}:${kind}`, nodeId, kind, onsetMs: NOW - 15 * 60_000, actionKind: null, confounded: false, beforeFreshN: 4, confirming: false, ...over });

test('LEDGER — LIVE keeps the arm bit at 80 columns by shortening the lifecycle word (v0.80.0)', () => {
  // The 36-column long form made fitBits shed the ARM bit at 80, so a
  // confounded episode and a clean control point both read
  // `confirming — symptom absent, scoring · +3`.
  const eps = [
    ep(12, 'return-path-degraded', { confounded: true }),
    ep(14, 'chronic-return-path', { confirming: true }),
    ep(23, 'route-churn', { confirming: true, confounded: true }),
  ];
  const lines = plain(renderEngine(ctx(80, 24, { openEpisodes: () => eps }))).split('\n');
  const row = (id: number): string => lines.find((l) => l.startsWith(`  #${id} `)) ?? '';
  assert.match(row(12), /return-path-degraded\s+degraded · confounded — neither arm/, row(12));
  assert.match(row(14), /chronic-return-path\s+confirming · no action — control arm/, row(14));
  assert.match(row(23), /route-churn\s+confirming · confounded — neither arm/, row(23));
  // Where the arm bit fits after it, the long form stays.
  const wide = plain(renderEngine(ctx(200, 24, { openEpisodes: () => eps })));
  assert.match(wide, /#14 chronic-return-path\s+confirming — symptom absent, scoring · no action — control arm/);
});

test('LEDGER — LIVE keeps a short arm word at 60 columns, so a confounded episode, a control point and an action arm read apart (v0.80.0)', () => {
  // At 60, the session's minimum, even the one-word lifecycle form shed the
  // arm behind a long kind name: both rows read `· +3`.
  const eps = [
    ep(12, 'return-path-degraded', { confounded: true }),
    ep(14, 'chronic-return-path', { confirming: true }),
    ep(23, 'route-churn', { confirming: true, confounded: true }),
    ep(31, 'chronic-return-path', { actionKind: 'healNode' }),
    ep(41, 'return-path-degraded', { confirming: true, actionKind: 'healNode' }),
    ep(4000, 'return-path-degraded', { confirming: true, actionKind: 'refreshValues' }),
  ];
  const lines = plain(renderEngine(ctx(60, 24, { openEpisodes: () => eps }))).split('\n');
  const row = (id: number): string => lines.find((l) => l.startsWith(`  #${id} `)) ?? '';
  assert.equal(row(12), '  #12 return-path-degraded  degraded · confounded · +2');
  assert.equal(row(14), '  #14 chronic-return-path  confirming · control arm · +2');
  assert.notEqual(row(12).replace(/^ {2}#\d+ \S+\s+\S+/, ''), row(14).replace(/^ {2}#\d+ \S+\s+\S+/, ''), 'the two arms read differently');
  assert.match(row(23), /^ {2}#23 route-churn {2}confirming · confounded · open 15m · \+1$/, row(23));
  // An action arm that fits keeps its words, `action: healNode`.
  assert.match(row(31), /degraded · action: healNode/, row(31));
  // One that does not steps down to its kind, then to `action` — never the
  // bare count a confounded row or a control point could also show.
  assert.equal(row(41), '  #41 return-path-degraded  confirming · healNode · +2');
  // A Long Range id and the longest kind leave room only for the word.
  assert.equal(row(4000), '  #4000 return-path-degraded  confirming · action · +2');
  for (const l of lines) assert.ok(l.length <= 60, `fits 60: "${l}"`);
  // Control: at 80 the full arm words stay.
  const wide = plain(renderEngine(ctx(80, 24, { openEpisodes: () => eps })));
  assert.match(wide, /#12 return-path-degraded\s+degraded · confounded — neither arm/);
  assert.match(wide, /#14 chronic-return-path\s+confirming · no action — control arm/);
});

test('LEDGER — LIVE says a metric-none episode feeds no arm and is unscoreable — never "scoring" or "control arm" (v0.82.0 review)', () => {
  // No reading can score ghost-suspect, chatty-device, edge-cluster or a
  // mesh-scoped kind: computeVerdict closes it unverifiable, or
  // refused-misdiagnosis after a refused removal. The row read `confirming —
  // symptom absent, scoring · no action — control arm`. It states present
  // facts, not the close: an eviction or a restart discards the episode with
  // no verdict at all.
  const mesh = (kind: SymptomKind, over: Partial<OpenEpisodeSummary> = {}): OpenEpisodeSummary =>
    ({ ...ep(0, kind, over), key: `mesh:${kind}`, nodeId: null, beforeFreshN: null });
  const eps = [
    ep(10, 'edge-cluster', { confirming: true }),
    ep(8, 'chatty-device', { confirming: true, actionKind: 'ping' }),
    ep(7, 'ghost-suspect', { confirming: true, actionKind: 'removeFailed', actionRefused: true, confounded: true }),
    mesh('controller-degraded', { confirming: true }),
    mesh('mesh-interference'),
    ep(4000, 'chatty-device', { actionKind: 'refreshValues' }),
  ];
  const rows = (cols: number, list: OpenEpisodeSummary[] = eps): string[] => {
    const lines = plain(renderEngine(ctx(cols, 40, { openEpisodes: () => list }))).split('\n');
    for (const l of lines) assert.ok(l.length <= cols, `fits ${cols}: "${l}"`);
    return lines.filter((l) => /^ {2}(#\d+|MESH) /.test(l));
  };
  assert.deepEqual(rows(120), [
    '  #10 edge-cluster  confirming — symptom absent, unscoreable · no action — no arm · open 15m',
    '  #8 chatty-device  confirming — symptom absent, unscoreable · action: ping — no arm · open 15m',
    '  #7 ghost-suspect  confirming — symptom absent, removeFailed refused · confounded — neither arm · open 15m',
    '  MESH controller-degraded  confirming — symptom absent, unscoreable · no action — no arm · open 15m',
    '  MESH mesh-interference  degraded — symptom live · no action — no arm · open 15m',
    '  #4000 chatty-device  degraded — symptom live · action: refreshValues — no arm · open 15m',
  ]);
  // Where the long form would shed the arm, the one word carries the row.
  assert.deepEqual(rows(80), [
    '  #10 edge-cluster  confirming · no action — no arm · open 15m',
    '  #8 chatty-device  confirming · action: ping — no arm · open 15m',
    '  #7 ghost-suspect  confirming · confounded — neither arm · open 15m',
    '  MESH controller-degraded  confirming · no action — no arm · open 15m',
    '  MESH mesh-interference  degraded — symptom live · no action — no arm · +1',
    '  #4000 chatty-device  degraded · action: refreshValues — no arm · open 15m',
  ]);
  // At 60 the arm steps down, and an action's last rung is `no arm`, never `control arm` or `action`.
  assert.deepEqual(rows(60), [
    '  #10 edge-cluster  confirming · no action — no arm · +1',
    '  #8 chatty-device  confirming · action: ping — no arm · +1',
    '  #7 ghost-suspect  confirming · confounded · open 15m',
    '  MESH controller-degraded  confirming · no arm · open 15m',
    '  MESH mesh-interference  degraded · no action — no arm · +1',
    '  #4000 chatty-device  degraded · no arm · open 15m',
  ]);
  // The middle rung: where `action: X — no arm` does not fit, `X — no arm` does, before the bare `no arm`.
  assert.deepEqual(rows(60, [ep(40, 'chatty-device', { actionKind: 'refreshValues' })]),
    ['  #40 chatty-device  degraded · refreshValues — no arm · +1']);
  // Only a refusal names one. Confounded alone is not a refusal, and neither is
  // a removal the driver carried out (the node then leaves the network, and its
  // eviction discards the episode).
  assert.deepEqual(rows(120, [
    ep(10, 'edge-cluster', { confirming: true, confounded: true }),
    ep(7, 'ghost-suspect', { confirming: true, confounded: true, actionKind: 'removeFailed', actionRefused: false }),
    ep(9, 'ghost-suspect', { confirming: true, actionKind: 'removeFailed', actionRefused: false }),
  ]), [
    '  #10 edge-cluster  confirming — symptom absent, unscoreable · confounded — neither arm · open 15m',
    '  #7 ghost-suspect  confirming — symptom absent, unscoreable · confounded — neither arm · open 15m',
    '  #9 ghost-suspect  confirming — symptom absent, unscoreable · action: removeFailed — no arm · open 15m',
  ]);
  // No promise of how it closes, at any width.
  for (const cols of [60, 80, 120]) assert.doesNotMatch(rows(cols).join('\n'), /scoring|control arm|closes|fresh=/, `${cols}`);
  // Control: a scored kind beside them keeps `scoring`, `control arm` and its `fresh=N`.
  const scored = plain(renderEngine(ctx(120, 40, { openEpisodes: () => [ep(14, 'chronic-return-path', { confirming: true }), ep(15, 'rtt-degraded', { confirming: true, actionRefused: false, actionKind: 'ping' })] })));
  assert.match(scored, /#14 chronic-return-path {2}confirming — symptom absent, scoring · no action — control arm · open 15m · fresh=4\n/);
  assert.match(scored, /#15 rtt-degraded {2}confirming — symptom absent, scoring · action: ping · open 15m · fresh=4\n/);
});

test('LEDGER — LIVE lists confirming episodes first and counts the confirming ones it hides (v0.80.0)', () => {
  // Oldest first, six rows: seven chronic episodes hid the one in its
  // confirmation window, behind a bare `○ 2 more open episode(s)`.
  const old = Array.from({ length: 7 }, (_, i) => ep(30 + i, 'chronic-return-path', { onsetMs: NOW - (90 - i) * 60_000 }));
  const eps = [...old, ep(9, 'rtt-degraded', { confirming: true })];
  const lines = plain(renderEngine(ctx(80, 24, { openEpisodes: () => eps }))).split('\n');
  const ids = lines.filter((l) => /^ {2}#\d+ /.test(l)).map((l) => Number(/#(\d+)/.exec(l)![1]));
  assert.deepEqual(ids, [9, 30, 31, 32, 33, 34], `the confirming one first, then the rest in ledger order: ${JSON.stringify(ids)}`);
  assert.ok(lines.some((l) => /○ 2 more open episodes$/.test(l)), 'none of the hidden two is confirming');
  // Eight confirming: the overflow line says how many of the hidden are.
  const many = [...eps, ...Array.from({ length: 7 }, (_, i) => ep(50 + i, 'route-churn', { confirming: true }))];
  const more = plain(renderEngine(ctx(80, 24, { openEpisodes: () => many })));
  assert.match(more, /○ 9 more open episodes \(2 confirming\)/);
});
