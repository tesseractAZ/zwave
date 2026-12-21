import { test } from 'node:test';
import type { CoarseBucket } from '../src/types';
import assert from 'node:assert/strict';
import { renderDetail, formatEntityState } from '../src/telnet/screens/detail';
import { pickDisplayAttrs } from '../src/zwave/zwaveData';
import { visLen } from '../src/telnet/ansi';
import { NodeStatus } from '../src/types';
import type {
  ConfigParamsResult,
  ControllerSnapshot,
  DataProvider,
  EntityLiveState,
  HealthResult,
  NodeSnapshot,
  NodeStats,
  ScreenCtx,
  ViewState,
} from '../src/types';

const now = 1_700_000_000_000;
const strip = (l: string): string => l.replace(/\x1b\[[0-9;]*m/g, '');

function stats(over: Partial<NodeStats> = {}): NodeStats {
  return { rtt: 30, rssi: -60, lwr: { repeaters: [], protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null }, nlwr: null, commandsTX: 200, commandsRX: 198, commandsDroppedTX: 0, commandsDroppedRX: 1, timeoutResponse: 0, lastSeen: now - 3000, ...over };
}
function node(over: Partial<NodeSnapshot> = {}): NodeSnapshot {
  return { nodeId: 8, deviceId: 'd8', name: 'Kitchen Lamp', area: 'Kitchen', status: NodeStatus.Alive, statusLabel: 'alive', ready: true, isRouting: true, isListening: true, isLongRange: false, isController: false, isSecure: true, securityClass: 'S2', manufacturer: 'Zooz', model: 'ZEN72', battery: null, firmware: null, stats: stats(), entities: [], ...over };
}
function ent(over: Partial<EntityLiveState> = {}): EntityLiveState {
  return { entityId: 'light.kitchen', domain: 'light', name: 'Kitchen Lamp', state: 'on', attrs: {}, ...over };
}

const ctrl = { homeId: 3586281591 } as ControllerSnapshot;
const okScore: HealthResult = { score: 90, grade: 'A', state: 'ok', flags: [] };

interface DataOver {
  node?: NodeSnapshot;
  entityStates?: EntityLiveState[];
  configParams?: ConfigParamsResult;
  onRequestConfig?: (n: number) => void;
}
function mkData(o: DataOver = {}): { data: DataProvider; nodes: NodeSnapshot[] } {
  const n = o.node ?? node();
  const nodes = [n];
  const data: DataProvider = {
    nodes: () => nodes,
    nodeById: (id) => nodes.find((x) => x.nodeId === id),
    controller: () => ctrl,
    events: () => [],
    scoreFor: () => okScore,
    noiseFloor: () => -92,
    hasRealNoise: () => true,
    history: () => ({ rssi: [-60, -59, -58], rtt: [30, 31] }),
    historyLong: () => ({ rssi: [], rtt: [] }),
    lastUpdated: () => now - 1000,
    ready: () => true,
    lastError: () => null,
    symptoms: () => [],
    engineStatus: () => ({ enabled: false, ready: 0, total: 0, timeoutReady: 0, timeoutWindowBlind: 0, rttReady: 0, rttCeiling: 0, rssiReady: 0, band: 0, bands: 6 }),
    efficacyFor: () => null,
    interference: () => ({ noise: { channels: [null, null, null, null], floor: null, real: false, trend: [], trendCoarse: [], trendCoarseMax: [], trendCoarseMin: [], trendCoarseDays: 0, band: 'unknown' }, serial: { nakPerH: null, canPerH: null, tmoAckPerH: null, tmoRespPerH: null, band: 'unknown', spanH: 0 }, diurnal: [], coverageDays: 0, correlated: { active: false, degradedNodes: 0, activeNodes: 0, narrative: '' } }),
    entityStates: () => o.entityStates ?? [],
    configParams: () => o.configParams ?? { status: 'ready', params: [] },
    openEpisodes: () => [],
    controlArm: () => null,
    autoPingState: () => null,
    requestConfigParams: (id) => o.onRequestConfig?.(id),
    pendingIdentity: () => null,
    resolveIdentityDecision: () => false,
    autonomyPause: () => null, pauseAutonomy: () => ({ by: ["tui"], since: 0, reason: "" }), resumeAutonomy: () => ({ resumed: false, stillPausedBy: null }), autonomyPauseOverdue: () => false,
    sleeperWatches: () => [],
    actorArms: () => [], pooledArm: () => null, liveSpan: () => null, routeSymptomsAfter: () => 0,
  };
  return { data, nodes };
}

const mkView = (cols: number, rows: number, over: Partial<ViewState> = {}): ViewState =>
  ({ screen: 'detail', cols, rows, selected: 0, scroll: 0, filter: '', sortKey: 'id', signalDisplay: 'margin', errorsOnly: false, detailScroll: 0, logCursor: 0, logScroll: 0, logRange: 'all', logAnchorSeq: null, ...over } as ViewState);
const ctx = (view: ViewState, data: DataProvider, nodes: NodeSnapshot[]): ScreenCtx =>
  ({ view, data, visibleNodes: nodes, filtering: false, actionsEnabled: true });

/* ── formatEntityState: the per-domain live-state vocabulary ───────────────── */

test('formatEntityState: light on/off + dimmer %', () => {
  assert.equal(strip(formatEntityState(ent({ domain: 'light', state: 'off' }))), 'off');
  assert.equal(strip(formatEntityState(ent({ domain: 'light', state: 'on' }))), 'on');
  assert.equal(strip(formatEntityState(ent({ domain: 'light', state: 'on', attrs: { brightness: 128 } }))), 'on · 50%');
});
test('formatEntityState: switch/fan', () => {
  assert.equal(strip(formatEntityState(ent({ domain: 'switch', state: 'on' }))), 'on');
  assert.equal(strip(formatEntityState(ent({ domain: 'switch', state: 'off' }))), 'off');
  assert.equal(strip(formatEntityState(ent({ domain: 'fan', state: 'on', attrs: { percentage: 66 } }))), 'on · 66%');
});
test('fan speed survives the data-layer whitelist end-to-end (regression: percentage was stripped)', () => {
  // The bug: pickDisplayAttrs dropped `percentage`, so the fan branch always saw
  // undefined and rendered bare "on". Feed a fan's raw attrs THROUGH the whitelist.
  const cached = pickDisplayAttrs({ percentage: 40, supported_features: 48 });
  assert.equal(strip(formatEntityState(ent({ domain: 'fan', state: 'on', attrs: cached }))), 'on · 40%');
});
test('formatEntityState: binary_sensor is device-class aware', () => {
  assert.equal(strip(formatEntityState(ent({ domain: 'binary_sensor', state: 'on', attrs: { device_class: 'motion' } }))), 'detected');
  assert.equal(strip(formatEntityState(ent({ domain: 'binary_sensor', state: 'off', attrs: { device_class: 'motion' } }))), 'clear');
  assert.equal(strip(formatEntityState(ent({ domain: 'binary_sensor', state: 'on', attrs: { device_class: 'door' } }))), 'open');
  assert.equal(strip(formatEntityState(ent({ domain: 'binary_sensor', state: 'off', attrs: { device_class: 'door' } }))), 'closed');
  // unknown device_class → generic on/off
  assert.equal(strip(formatEntityState(ent({ domain: 'binary_sensor', state: 'on', attrs: {} }))), 'on');
});
test('formatEntityState: sensor shows value + unit; enum sensor shows the string', () => {
  assert.equal(strip(formatEntityState(ent({ domain: 'sensor', state: '72', attrs: { unit_of_measurement: '°F' } }))), '72 °F');
  assert.equal(strip(formatEntityState(ent({ domain: 'sensor', state: 'idle', attrs: {} }))), 'idle');
});
test('formatEntityState: climate mode + setpoint/current', () => {
  const s = strip(formatEntityState(ent({ domain: 'climate', state: 'cool', attrs: { temperature: 74, current_temperature: 75 } })));
  assert.equal(s, 'cool · set 74° · now 75°');
  assert.equal(strip(formatEntityState(ent({ domain: 'climate', state: 'off', attrs: {} }))), 'off');
});
test('formatEntityState: cover open/closed + position', () => {
  assert.equal(strip(formatEntityState(ent({ domain: 'cover', state: 'open', attrs: { current_position: 100 } }))), 'open · 100%');
  assert.equal(strip(formatEntityState(ent({ domain: 'cover', state: 'closed', attrs: {} }))), 'closed');
});
test('formatEntityState: lock + update + unavailable/null', () => {
  assert.equal(strip(formatEntityState(ent({ domain: 'lock', state: 'locked' }))), 'locked');
  assert.equal(strip(formatEntityState(ent({ domain: 'lock', state: 'unlocked' }))), 'unlocked');
  assert.equal(strip(formatEntityState(ent({ domain: 'update', state: 'on' }))), 'update available');
  assert.equal(strip(formatEntityState(ent({ domain: 'update', state: 'off' }))), 'up to date');
  assert.equal(strip(formatEntityState(ent({ domain: 'sensor', state: null }))), '—');
  assert.equal(strip(formatEntityState(ent({ domain: 'sensor', state: 'unavailable' }))), 'unavailable');
});

/* ── screen: exact geometry + section presence ─────────────────────────────── */

test('Detail holds EXACTLY view.rows lines within view.cols at every size', () => {
  const entities = Array.from({ length: 8 }, (_, i) => ent({ entityId: `sensor.s${i}`, domain: 'sensor', name: `Sensor ${i}`, state: String(i), attrs: { unit_of_measurement: 'x' } }));
  const params = Array.from({ length: 8 }, (_, i) => ({ key: `1-1-0-${i}`, label: `Param ${i}`, value: i, valueLabel: null, unit: null, writeable: true, min: 0, max: 10, property: i, propertyKey: null, endpoint: 0, states: null }));
  const { data, nodes } = mkData({ entityStates: entities, configParams: { status: 'ready', params } });
  for (const [cols, rows] of [[40, 12], [72, 20], [80, 24], [120, 46], [200, 50]] as const) {
    const lines = renderDetail(ctx(mkView(cols, rows), data, nodes));
    assert.equal(lines.length, rows, `${cols}x${rows}: exactly ${rows} rows`);
    lines.forEach((l, i) => {
      assert.ok(visLen(l) <= cols, `${cols}x${rows} row ${i}: width ${visLen(l)} > ${cols}`);
      assert.ok(!l.includes('undefined'), `${cols}x${rows} row ${i}: leaked "undefined"`);
    });
  }
});

test('Detail renders the LIVE ENTITIES section with formatted state', () => {
  const { data, nodes } = mkData({ entityStates: [ent({ domain: 'light', name: 'Kitchen Lamp', state: 'on', attrs: { brightness: 255 } })] });
  const out = renderDetail(ctx(mkView(100, 46), data, nodes)).map(strip).join('\n');
  assert.match(out, /LIVE ENTITIES/);
  assert.match(out, /Kitchen Lamp/);
  assert.match(out, /on · 100%/);
});

test('Detail renders CONFIG PARAMETERS with value + enum meaning', () => {
  const params = [{ key: '3-112-0-16', label: 'Switch Mode', value: 2, valueLabel: 'Always off', unit: null, writeable: true, min: null, max: null, property: 16, propertyKey: null, endpoint: 0, states: { '0': 'On', '2': 'Always off' } }];
  const { data, nodes } = mkData({ configParams: { status: 'ready', params } });
  const out = renderDetail(ctx(mkView(100, 46), data, nodes)).map(strip).join('\n');
  assert.match(out, /CONFIG PARAMETERS/);
  assert.match(out, /Switch Mode/);
  assert.match(out, /Always off/);
});

test('Detail requests config params for the shown node (lazy fetch trigger)', () => {
  let requested: number | null = null;
  const { data, nodes } = mkData({ onRequestConfig: (n) => { requested = n; } });
  renderDetail(ctx(mkView(100, 46), data, nodes));
  assert.equal(requested, 8, 'requestConfigParams called with the node id');
});

test('Detail config status: loading / error / empty each show an honest line', () => {
  const load = renderDetail(ctx(mkView(100, 46), mkData({ configParams: { status: 'loading', params: [] } }).data, mkData().nodes)).map(strip).join('\n');
  assert.match(load, /loading configuration/);
  const err = renderDetail(ctx(mkView(100, 46), mkData({ configParams: { status: 'error', params: [], error: 'boom' } }).data, mkData().nodes)).map(strip).join('\n');
  assert.match(err, /configuration unavailable: boom/);
  const empty = renderDetail(ctx(mkView(100, 46), mkData({ configParams: { status: 'ready', params: [] } }).data, mkData().nodes)).map(strip).join('\n');
  assert.match(empty, /no configurable parameters/);
});

/* ── scroll model ──────────────────────────────────────────────────────────── */

test('Detail clamps an over-scrolled offset and writes it back into the view', () => {
  const entities = Array.from({ length: 30 }, (_, i) => ent({ entityId: `sensor.s${i}`, domain: 'sensor', name: `Sensor ${i}`, state: String(i) }));
  const { data, nodes } = mkData({ entityStates: entities });
  const view = mkView(100, 20, { detailScroll: 9999 });
  renderDetail(ctx(view, data, nodes));
  assert.ok(view.detailScroll < 9999, 'over-scroll was clamped');
  assert.ok(view.detailScroll >= 0, 'clamp stays non-negative');
});

test('Detail scrolling reveals different content rows', () => {
  const entities = Array.from({ length: 30 }, (_, i) => ent({ entityId: `sensor.s${i}`, domain: 'sensor', name: `RowMarker${i}`, state: String(i) }));
  const { data, nodes } = mkData({ entityStates: entities });
  const top = renderDetail(ctx(mkView(100, 20, { detailScroll: 0 }), data, nodes)).map(strip).join('\n');
  const down = renderDetail(ctx(mkView(100, 20, { detailScroll: 12 }), data, nodes)).map(strip).join('\n');
  assert.notEqual(top, down, 'scrolling changes the visible window');
});

test('Detail shows a scroll position token only when the dossier overflows', () => {
  const big = mkData({ entityStates: Array.from({ length: 40 }, (_, i) => ent({ entityId: `sensor.s${i}`, domain: 'sensor', name: `S${i}`, state: String(i) })) });
  const over = renderDetail(ctx(mkView(120, 16), big.data, big.nodes)).map(strip).join('\n');
  assert.match(over, /\d+–\d+\/\d+/, 'a "a–b/N" scroll token appears when overflowing');
});

test('CONFIG PARAMETERS keep their VALUES at every width (v0.27 columnise regression)', () => {
  // Columnising PRE-RENDERED full-width rows deleted every value: configParamRow
  // right-aligns the value at `inner` via lr(), so hstack's left-anchored cut at
  // the narrower column width kept the label and dropped the number — silently,
  // at 80 cols and wider. The section exists to show those values.
  const params = Array.from({ length: 8 }, (_, i) => ({
    key: `8-112-0-${i + 1}`, label: `Parameter ${i + 1}`, value: 100 + i,
    valueLabel: null, unit: null, writeable: true, min: 0, max: 255,
    property: i + 1, propertyKey: null, endpoint: 0, options: [],
  }));
  const { data, nodes } = mkData({ configParams: { status: 'ready', params } as never });
  const strip = (x: string) => x.replace(/\x1b\[[0-9;]*m/g, '');

  for (const cols of [60, 73, 80, 100, 120, 160, 200]) {
    const out = renderDetail(ctx(mkView(cols, 60), data, nodes));
    const text = out.map(strip).join('\n');
    for (const p of params) {
      assert.ok(text.includes(String(p.value)),
        `at ${cols} cols the value ${p.value} for "${p.label}" was dropped from the dossier`);
    }
    assert.equal(out.length, 60, `${cols} cols broke the exact-rows contract`);
  }
});

test('columnize keeps the 80-column terminal single-column (no name collapse)', () => {
  // The split fired from 73 cols up, giving the DEFAULT terminal two ~37-column
  // panes in which entity names became indistinguishable stubs — density bought
  // with information at the one size every operator sees.
  const entityStates = Array.from({ length: 6 }, (_, i) => ({
    entityId: `sensor.kitchen_power_meter_${i}`, domain: 'sensor',
    name: `Kitchen Power Meter Channel ${i}`, state: `${i * 11}`,
    attrs: { unit_of_measurement: 'W' },
  }));
  const { data, nodes } = mkData({ entityStates: entityStates as never });
  const strip = (x: string) => x.replace(/\x1b\[[0-9;]*m/g, '');
  const intact = (cols: number): boolean =>
    renderDetail(ctx(mkView(cols, 60), data, nodes)).map(strip).join('\n')
      .includes('Kitchen Power Meter Channel 0');
  assert.ok(intact(80), 'an 80-col terminal truncated entity names into stubs');
  assert.ok(intact(100), 'a 100-col terminal truncated entity names into stubs');
});

/* ── v0.35: the EVIDENCE section — what the ENGINE can see ─────────────────── */

type Cov = { firstSeenAt: number; samples: number; freshSamples: number; statusFeedLive: boolean; statsFeedLive: boolean };

// `coarse` was declared as `{ t0; samples }[]` — a shape naming a `samples`
// field the runtime CoarseBucket does not have (v0.63.1).
function withEvidence(cov: Cov | null, coarse: CoarseBucket[] = []): { data: DataProvider; nodes: NodeSnapshot[] } {
  const d = mkData();
  (d.data as { evidenceCoverage?: (n: number) => Cov | null }).evidenceCoverage = () => cov;
  (d.data as { evidenceCoarse?: (n: number) => CoarseBucket[] }).evidenceCoarse = () => coarse;
  return d;
}
const evidenceLines = (d: { data: DataProvider; nodes: NodeSnapshot[] }, rows = 60): string[] =>
  renderDetail(ctx(mkView(120, rows), d.data, d.nodes)).map(strip);

test('EVIDENCE names the feeds and the window behind every other number on the screen', () => {
  const out = evidenceLines(withEvidence(
    { firstSeenAt: Date.now() - 3 * 86_400_000, samples: 500, freshSamples: 450, statusFeedLive: true, statsFeedLive: true },
    // `samples` was a phantom field — the real bucket counts with `n`.
    [CB({ t0: Date.now() - 2 * 86_400_000, n: 10 })],
  ));
  const body = out.join('\n');
  assert.match(body, /EVIDENCE/);
  assert.match(body, /status/);
  assert.match(body, /stats/);
  assert.match(body, /500/, 'the cumulative sample count');
  assert.match(body, /450 \(90% lifetime\)/,
    'fresh is a share AND says it is cumulative — it cannot show current staleness and must not imply it');
  assert.match(body, /3d/, 'how long this node has been watched');
  assert.match(body, /span ·/,
    'the History figure is a SPAN (first bucket to now), not continuous coverage — a gap lives inside it');
});

test('BOTH feeds down reads as a MONITORING HOLE, never as a quiet node', () => {
  // The distinction the whole section exists for: every quiet verdict elsewhere
  // on this dossier depends on someone having been listening.
  const out = evidenceLines(withEvidence(
    { firstSeenAt: Date.now() - 86_400_000, samples: 12, freshSamples: 0, statusFeedLive: false, statsFeedLive: false },
  ));
  assert.match(out.join('\n'), /MONITORING HOLE/);
});

test('feeds up but ZERO samples says so, instead of implying a clean bill', () => {
  const out = evidenceLines(withEvidence(
    { firstSeenAt: Date.now() - 60_000, samples: 0, freshSamples: 0, statusFeedLive: true, statsFeedLive: true },
  ));
  const body = out.join('\n');
  assert.match(body, /No samples yet/);
  assert.ok(!/MONITORING HOLE/.test(body), 'a live feed with no data yet is not a hole');
});

test('no coarse history renders "none yet", never a fabricated span', () => {
  const out = evidenceLines(withEvidence(
    { firstSeenAt: Date.now() - 60_000, samples: 4, freshSamples: 4, statusFeedLive: true, statsFeedLive: true }, [],
  ));
  assert.match(out.join('\n'), /none yet/);
});

test('a provider WITHOUT evidence coverage renders exactly as before', () => {
  // The v0.33 bridge lesson, both directions: absent ⇒ no section, present ⇒ it
  // must actually reach the screen.
  const plain = evidenceLines({ ...mkData() });
  assert.ok(!plain.join('\n').includes('EVIDENCE'));
  const wired = evidenceLines(withEvidence(
    { firstSeenAt: Date.now() - 3600_000, samples: 9, freshSamples: 9, statusFeedLive: true, statsFeedLive: true },
  ));
  assert.ok(wired.join('\n').includes('EVIDENCE'));
});

test('the render contract holds with the EVIDENCE section at every size', () => {
  const d = withEvidence(
    { firstSeenAt: Date.now() - 86_400_000, samples: 500, freshSamples: 100, statusFeedLive: true, statsFeedLive: false },
    [CB({ t0: Date.now() - 86_400_000, n: 10 })],
  );
  for (const [cols, rows] of [[200, 60], [120, 40], [100, 24], [80, 24], [64, 20], [40, 12]] as const) {
    const out = renderDetail(ctx(mkView(cols, rows), d.data, d.nodes));
    assert.equal(out.length, rows, `rows at ${cols}x${rows}`);
    for (const l of out) assert.ok(visLen(l) <= cols, `width at ${cols}x${rows}: ${strip(l)}`);
  }
});

/* ── v0.35: the engine's LEARNED yardstick, and the HA device id ───────────── */

type Norm = { median: number; scale: number; ready: boolean; days: number };
function withNormal(rn: Norm | null): { data: DataProvider; nodes: NodeSnapshot[] } {
  const d = withEvidence({ firstSeenAt: Date.now() - 86_400_000, samples: 100, freshSamples: 95, statusFeedLive: true, statsFeedLive: true });
  (d.data as { rssiNormal?: (n: number) => Norm | null }).rssiNormal = () => rn;
  return d;
}

test('a GRADUATED baseline is quoted — the yardstick behind every "below its own normal"', () => {
  const out = evidenceLines(withNormal({ median: -62.4, scale: 3.2, ready: true, days: 9 }));
  const line = out.find((l) => /^\s*Normal/.test(l));
  assert.ok(line, 'the Normal row must render');
  assert.match(line!, /-62 dBm/);
  assert.match(line!, /±3 dB/);
  assert.match(line!, /9d/, 'the days behind it qualify the claim');
  assert.match(line!, /this time-of-day band/,
    'the store keeps a normal per 4h band — unlabelled, the yardstick reads as contradicting itself across the day');
});

test('an UNGRADUATED baseline says "still learning", never quotes a median', () => {
  // Quoting a median nobody should act on is worse than admitting it is early:
  // it looks exactly like a graduated band on screen.
  const out = evidenceLines(withNormal({ median: -71.9, scale: 12, ready: false, days: 1 }));
  const line = out.find((l) => /^\s*Normal/.test(l));
  assert.ok(line, 'the row still renders');
  assert.match(line!, /still learning/);
  assert.ok(!/-72 dBm|-71 dBm/.test(line!), 'no median from an un-graduated band');
});

test('no baseline at all renders no Normal row', () => {
  const out = evidenceLines(withNormal(null));
  assert.ok(!out.some((l) => /^\s*Normal/.test(l)));
});

test('the HA device id is shown — the string an automation needs and HA hides', () => {
  const d = mkData({ node: node({ deviceId: 'abc123def456' }) });
  const out = renderDetail(ctx(mkView(120, 60), d.data, d.nodes)).map(strip);
  assert.ok(out.some((l) => /HA id/.test(l) && /abc123def456/.test(l)), 'device id row present');
});

test('a node whose registry join FAILED shows no empty HA id row', () => {
  const d = mkData({ node: node({ deviceId: '' }) });
  const out = renderDetail(ctx(mkView(120, 60), d.data, d.nodes)).map(strip);
  assert.ok(!out.some((l) => /HA id/.test(l)), 'omit the row rather than print a blank field');
});

test('the fresh-sample share is TONED by how stale it is — not green regardless', () => {
  // Asserted on the raw escape codes, deliberately. Every other test in this
  // file strips ANSI, which made the tone invisible to the suite: a mutant that
  // painted a 5%-fresh feed green survived a fully-passing run.
  const raw = (freshSamples: number): string =>
    renderDetail(ctx(mkView(120, 60), ...(() => {
      const d = withEvidence({ firstSeenAt: Date.now() - 86_400_000, samples: 100, freshSamples, statusFeedLive: true, statsFeedLive: true });
      return [d.data, d.nodes] as const;
    })())).find((l) => /fresh/.test(strip(l))) ?? '';

  const GREEN = '\x1b[92m', YELLOW = '\x1b[93m', RED = '\x1b[91m';
  const healthy = raw(95);
  assert.ok(healthy.includes(GREEN), '95% fresh is green');
  const stale = raw(5);
  assert.ok(stale.includes(RED), `5% fresh must be RED, got: ${JSON.stringify(strip(stale))}`);
  assert.ok(!stale.includes(GREEN), 'and must not ALSO carry green — a mostly-stale feed is not healthy');
  const middling = raw(55);
  assert.ok(middling.includes(YELLOW), '55% fresh is the middle band');
});

test('ZERO samples renders a DASH for the fresh share — never a confident 0%', () => {
  // The pct==null branch is the code that keeps "no measurement" visually
  // distinct from "0% fresh" — the review found it had no assertion and no
  // mutant, which is exactly how such branches rot.
  const out = evidenceLines(withEvidence(
    { firstSeenAt: Date.now() - 60_000, samples: 0, freshSamples: 0, statusFeedLive: true, statsFeedLive: true },
  ));
  const row = out.find((l) => /Samples/.test(l));
  assert.ok(row, 'the Samples row renders');
  // v0.77.1: honestPct() prints a dash over zero samples too, so "a dash
  // somewhere" passed for "fresh 0 (— lifetime)": a count and a share claimed
  // over no measurement. The dash must BE the reading.
  assert.match(row!, /fresh —(?!\S)/, 'no measurement is a dash');
  assert.ok(!/lifetime/.test(row!), 'zero samples claims no lifetime share — not 0%, not a dash share');
  // ...while samples with none fresh IS a measured 0%: the guard is on the
  // sample count, not the fresh count.
  const measured = evidenceLines(withEvidence(
    { firstSeenAt: Date.now() - 60_000, samples: 12, freshSamples: 0, statusFeedLive: true, statsFeedLive: true },
  )).find((l) => /Samples/.test(l));
  assert.match(measured!, /fresh 0 \(0% lifetime\)/, 'twelve stale samples are a reading, not a dash');
});

/* ── v0.37: the liveness sweep's own record ────────────────────────────────── */

type Cov37 = Cov & { probesAsked: number; probesAnswered: number; probesSelfProven: number;
  probesEchoOnly: number; probesAttribUnknown: number; probesUnheard: number };
function withProbes(p: Partial<Cov37>): { data: DataProvider; nodes: NodeSnapshot[] } {
  const d = mkData();
  const cov: Cov37 = {
    firstSeenAt: Date.now() - 7 * 86_400_000, samples: 500, freshSamples: 480,
    statusFeedLive: true, statsFeedLive: true,
    probesAsked: 0, probesAnswered: 0, probesSelfProven: 0, probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0, ...p,
  };
  (d.data as { evidenceCoverage?: (n: number) => Cov37 }).evidenceCoverage = () => cov;
  return d;
}

test('the probe reply rate reaches the screen — a rate collected and never shown is not a measurement', () => {
  const out = evidenceLines(withProbes({ probesAsked: 84, probesAnswered: 81, probesSelfProven: 22, probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0 }));
  const row = out.find((l) => /^\s*Probes/.test(l));
  assert.ok(row, 'the Probes row must render');
  assert.match(row!, /81\/84 answered \(96%, lifetime\)/);
  assert.match(row!, /22 self-proven/, 'and how many the node had already answered for itself');
});

test('one unanswered probe is never "100%", and a sliver of fresh samples is never "0%" (v0.74.1)', () => {
  const out = evidenceLines(withProbes({ samples: 638906, freshSamples: 748, probesAsked: 475, probesAnswered: 474, probesSelfProven: 35, probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0 }));
  const probes = out.find((l) => /^\s*Probes/.test(l)) ?? '';
  assert.match(probes, /474\/475 answered \(>99%, lifetime\)/, probes);
  const samples = out.find((l) => /^\s*Samples/.test(l)) ?? '';
  assert.match(samples, /fresh 748 \(<1% lifetime\)/, samples);
});

test('a node that mostly MISSES its probes is toned as such', () => {
  // Asserted on the escape codes: the tone is the finding, and stripping ANSI
  // is how a mutant painting everything green survived a fully-passing run once.
  const raw = (asked: number, answered: number): string => {
    const d = withProbes({ probesAsked: asked, probesAnswered: answered });
    return renderDetail(ctx(mkView(120, 60), d.data, d.nodes)).find((l) => /Probes/.test(strip(l))) ?? '';
  };
  assert.ok(raw(20, 20).includes('\x1b[92m'), '100% is green');
  assert.ok(raw(20, 3).includes('\x1b[91m'), '15% is red');
  assert.ok(!raw(20, 3).includes('\x1b[92m'), 'and not also green');
});

test('a node never swept renders WHY, and never 0/0 as a rate (v0.47.0)', () => {
  // The original invariant stands: 0 of 0 is not a reliability of zero, it is
  // an absence of evidence, and rendering it as a RATE would be a fabricated
  // reading. What changed (v0.47.0) is that the absence used to render as
  // NOTHING, which conflated four different statements — see below.
  const out = evidenceLines(withProbes({ probesAsked: 0 }));
  const row = out.find((l) => /^\s*Probes/.test(l));
  assert.ok(row, 'the row must exist and explain itself');
  assert.doesNotMatch(row, /0\/0|\(0%\)/, 'never a fabricated rate');
  assert.match(row, /no probe evidence|not a sweep candidate/);
});

test('the four zero-probe states are told APART (v0.47.0)', () => {
  // "Sweep not running", "device can never be probed", "sweep suppressed" and
  // "due but not yet reached" all rendered as a blank row. The first two are
  // PERMANENT and the last two are TRANSIENT — an operator staring at a blank
  // row cannot tell whether waiting will help.
  const AP = (over: Record<string, unknown> = {}): unknown => ({
    lastTickMs: Date.now(), suppressed: 'none', listening: 35, deadListening: 0,
    staleDue: 0, stalestMs: null, verifyOwed: 0,
    config: { enabled: true, writeActions: true, afterMs: 600_000, maxAttempts: 3, staleMs: 7_200_000 },
    nodes: [], ...over,
  });
  const withAp = (ap: unknown, node?: Partial<NodeSnapshot>) => {
    const d = withProbes({ probesAsked: 0 });
    if (node) { const n = d.nodes[0]; Object.assign(n, node); }
    (d.data as { autoPingState?: () => unknown }).autoPingState = () => ap;
    return renderDetail(ctx(mkView(120, 60), d.data, d.nodes)).map(strip)
      .find((l) => /^\s*Probes/.test(l)) ?? '';
  };
  assert.match(withAp(null), /sweep is not running/);
  assert.match(withAp(AP({ config: { enabled: true, writeActions: true, afterMs: 1, maxAttempts: 3, staleMs: 0 } })), /sweep is disabled/);
  assert.match(withAp(AP({ suppressed: 'storm' })), /sweep suppressed \(storm\)/);
  assert.match(withAp(AP()), /due, but the sweep has not reached this node/);
  // A sleeping device is NOT a candidate, and that outranks every transient
  // reason — waiting will never produce evidence for it.
  assert.match(withAp(AP({ suppressed: 'storm' }), { isListening: false, isRouting: false }),
    /not a sweep candidate — sleeping device, never probed/);
  // THE CONTROLLER is never a sweep candidate either, however listening it is —
  // `isPingCandidate` is `!isController && isListening === true`, and that
  // first half is exactly what a hand-rolled copy in this screen would drop.
  // DETAIL can select it (it renders a `controller` capability tag), so this is
  // reachable, not hypothetical.
  assert.match(withAp(AP(), { isController: true, isListening: true }),
    /not a sweep candidate/, 'the controller is not swept, however listening');
});

test('self-proven is omitted when there is none, not printed as zero', () => {
  const out = evidenceLines(withProbes({ probesAsked: 10, probesAnswered: 10, probesSelfProven: 0, probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0 }));
  const row = out.find((l) => /^\s*Probes/.test(l))!;
  assert.match(row, /10\/10 answered/);
  assert.ok(!/self-proven/.test(row));
});

test('the lifetime-tally caveat follows the RATIO it qualifies, not the self-proven count (v0.45.0)', () => {
  // The pre-v0.40.2 blend inflated probesAsked/probesAnswered for exactly the
  // nodes under investigation — an effect entirely independent of whether any
  // self-proven credit ever landed. So a node with a fully blended history and
  // ZERO self-proven credits was the worst case, and the one case that got no
  // caveat at all.
  const out = evidenceLines(withProbes({ probesAsked: 40, probesAnswered: 31, probesSelfProven: 0, probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0 }));
  assert.ok(out.some((l) => /lifetime tally/.test(l)),
    `a blended history with no self-proven credit is the WORST case: ${JSON.stringify(out.filter((l) => /Probe/i.test(l)))}`);
});

test('the caveat is never cut mid-claim — a short form exists for narrow terminals (v0.45.0)', () => {
  const d = withProbes({ probesAsked: 40, probesAnswered: 31, probesSelfProven: 0, probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0 });
  for (const cols of [80, 100, 120, 160, 200]) {
    const lines = renderDetail(ctx(mkView(cols, 60), d.data, d.nodes)).map(strip);
    const row = lines.find((l) => /lifetime tally/.test(l));
    assert.ok(row, `${cols} cols: the caveat must render`);
    // It ends on a complete claim, never mid-word.
    assert.ok(/boot credits\s*$|pre-v0\.40\.2\s*$/.test(row),
      `${cols} cols: the caveat is cut mid-claim — "${row.trim()}"`);
    assert.ok(visLen(row) <= cols, `${cols} cols: overflow`);
  }
});

test('a node with NO probes carries no caveat at all (v0.45.0)', () => {
  const out = evidenceLines(withProbes({ probesAsked: 0, probesAnswered: 0, probesSelfProven: 0, probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0 }));
  assert.ok(!out.some((l) => /lifetime tally/.test(l)), 'nothing to qualify');
});


/* ── v0.48.0: the dossier states what the engine actually knows ───────────── */

/** withProbes + arbitrary extra provider members. */
function withYard(over: Record<string, unknown>, node?: Partial<NodeSnapshot>) {
  const d = withProbes({ probesAsked: 10, probesAnswered: 10 });
  if (node) Object.assign(d.nodes[0], node);
  Object.assign(d.data as unknown as Record<string, unknown>, over);
  return d;
}
const yardLines = (d: { data: DataProvider; nodes: NodeSnapshot[] }, cols = 140): string[] =>
  renderDetail(ctx(mkView(cols, 60), d.data, d.nodes)).map(strip);

test('all THREE learned yardsticks reach the dossier, not just the one that arms nothing', () => {
  // rssi was bridged and rtt/timeout were not — backwards, since
  // `grep -n 'baselines\.' symptoms.ts` returns exactly timeoutNormal and
  // rttNormal. The two numbers every "above its own normal" verdict is measured
  // against were the two the screen could not show.
  const out = yardLines(withYard({
    rssiNormal: () => ({ median: -62, scale: 3, ready: true, days: 9 }),
    rttNormal: () => ({ median: 41, scale: 7, ready: true, days: 9 }),
    timeoutNormal: () => ({ rate: 0.021, trials: 480, ready: true, days: 9 }),
  }));
  const norms = out.filter((l) => /Normal|Norm /.test(l));
  assert.ok(norms.some((l) => /-62 dBm ±3 dB · 9d · this time-of-day band/.test(l)),
    `rssi: ${JSON.stringify(norms)}`);
  assert.ok(norms.some((l) => /41 ms ±7 ms · 9d · this time-of-day band/.test(l)),
    `rtt: ${JSON.stringify(norms)}`);
  assert.ok(norms.some((l) => /2\.1% of ≈480 tx · 9d · this time-of-day band/.test(l)),
    `timeout: ${JSON.stringify(norms)}`);
});

test('an un-graduated yardstick says so instead of quoting a median', () => {
  const out = yardLines(withYard({ rttNormal: () => ({ median: 41, scale: 7, ready: false, days: 2 }) }));
  const row = out.find((l) => /Norm RTT/.test(l)) ?? '';
  assert.match(row, /still learning · 2d so far — not yet a yardstick/);
  assert.doesNotMatch(row, /41 ms/, 'a median nobody should act on yet is not quoted');
});

test('an un-graduated RTT normal says when the fixed ceiling judges the node meanwhile, and why it may not graduate (v0.79.0)', () => {
  const out = yardLines(withYard({
    rttNormal: () => ({ median: 0, scale: 8, ready: false, days: 1 }),
    rttYardstick: () => ({ line: 300, basis: 'ceiling' }),
    routeStability: () => ({ changes: 12, hours: 168 }),
  }));
  const row = out.find((l) => /Norm RTT/.test(l)) ?? '';
  assert.match(row, /still learning · 1d so far — held to the 300 ms ceiling meanwhile/);
  assert.ok(out.some((l) => /The RTT normal restarts on every route change: 12 in the last 7d/.test(l)), JSON.stringify(out));
  // Not judged at all (no probe can reach it): the old wording, still with the reason.
  const blind = yardLines(withYard({
    rttNormal: () => ({ median: 0, scale: 8, ready: false, days: 1 }),
    rttYardstick: () => null,
    routeStability: () => ({ changes: 3, hours: 30 }),
  }));
  assert.match(blind.find((l) => /Norm RTT/.test(l)) ?? '', /still learning · 1d so far — not yet a yardstick/);
  assert.ok(blind.some((l) => /restarts on every route change: 3 in the last 30h/.test(l)));
  // A node that never re-routed is not told it did.
  const steady = yardLines(withYard({
    rttNormal: () => ({ median: 0, scale: 8, ready: false, days: 1 }),
    rttYardstick: () => ({ line: 300, basis: 'ceiling' }),
    routeStability: () => ({ changes: 0, hours: 168 }),
  }));
  assert.ok(!steady.some((l) => /restarts on every route change/.test(l)));
});

test('a node the store never folded still shows the ceiling it is held to, and the re-route span reads in hours under 48 h (v0.79.0)', () => {
  // No band at all (rttNormal null), but the detector judges it against the
  // ceiling: DETAIL must say so, or the engine's count names a node DETAIL hides.
  const never = yardLines(withYard({
    rttNormal: () => null,
    rttYardstick: () => ({ line: 300, basis: 'ceiling' }),
  }));
  assert.match(never.find((l) => /Norm RTT/.test(l)) ?? '', /no normal yet — held to the 300 ms ceiling meanwhile/);
  // Not judged either: no row, as before.
  const unjudged = yardLines(withYard({ rttNormal: () => null, rttYardstick: () => null }));
  assert.ok(!unjudged.some((l) => /Norm RTT/.test(l)));
  // The span switches to days at 48 h and rounds, on both sides of the switch.
  const span = (hours: number) => yardLines(withYard({
    rttNormal: () => ({ median: 0, scale: 8, ready: false, days: 1 }),
    rttYardstick: () => ({ line: 300, basis: 'ceiling' }),
    routeStability: () => ({ changes: 2, hours }),
  })).find((l) => /restarts on every route change/.test(l)) ?? '';
  assert.match(span(47), /2 in the last 47h/);
  assert.match(span(48), /2 in the last 2d/);
  assert.match(span(60), /2 in the last 3d/, 'rounded, not floored');
});

test('a graduated RTT normal whose line is over the ceiling says it is capped, and a graduated one is not told about re-routes (v0.79.0)', () => {
  const out = yardLines(withYard({
    rttNormal: () => ({ median: 280, scale: 20, ready: true, days: 9 }),
    rttYardstick: () => ({ line: 300, basis: 'capped' }),
    routeStability: () => ({ changes: 5, hours: 168 }),
  }));
  assert.match(out.find((l) => /Norm RTT/.test(l)) ?? '', /280 ms ±20 ms · 9d · this time-of-day band · line capped at 300 ms/);
  assert.ok(!out.some((l) => /restarts on every route change/.test(l)), 'a graduated band is not explained away');
  const learned = yardLines(withYard({
    rttNormal: () => ({ median: 41, scale: 7, ready: true, days: 9 }),
    rttYardstick: () => ({ line: 69, basis: 'learned' }),
  }));
  assert.doesNotMatch(learned.find((l) => /Norm RTT/.test(l)) ?? '', /capped/);
});

test('a node whose learning is PAUSED says so — "3d so far" is not advancing', () => {
  // The baseline is deliberately not folded while a symptom is live or arming
  // (it must not chase the pathology), so a held node's day count is frozen and
  // the row implied it was still climbing. The engine computed this set every
  // tick and stored it nowhere.
  for (const [hold, want] of [
    ['symptomatic', /a symptom is live, so the baseline is not folding/],
    ['arming', /arming a symptom, so the baseline is held/],
    // v0.82.0 review: a matured symptom not shown this tick is held, not arming.
    ['held', /a held symptom \(live, not shown\) holds the baseline/],
    // v0.78.0: one slow round trip lifts the RTT average but arms nothing.
    ['rtt-over-line', /RTT average is over its line with no breach started/],
  ] as const) {
    const out = yardLines(withYard({ baselineHold: () => hold })).join('\n');
    assert.match(out, /Learning is PAUSED/, `${hold}: the hold must render`);
    assert.match(out, want, `${hold}: and say WHICH hold`);
    if (hold === 'held') assert.doesNotMatch(out, /arming/, 'held: nothing is arming');
  }
  assert.doesNotMatch(yardLines(withYard({ baselineHold: () => null })).join('\n'),
    /Learning is PAUSED/, 'a node that is learning says nothing');
});

test('RTT learning paused by a driver restart says so, with the count (v0.77.1)', () => {
  const out = yardLines(withYard({ baselineHold: () => null, rttSeedHold: () => 12 })).join('\n');
  assert.match(out, /RTT learning is PAUSED/, 'the hold must render');
  assert.match(out, /driver restarted 12 tx ago/, 'and say how far into the new average it is');
  assert.doesNotMatch(yardLines(withYard({ baselineHold: () => null, rttSeedHold: () => null })).join('\n'),
    /RTT learning is PAUSED/, 'a node whose RTT is learning says nothing');
});

test("a ROUTED node's RSSI normal is labelled last-hop, and loses its health colour", () => {
  // `stats.rssi` is the signal from whatever repeater relayed the frame, so for
  // a routed node this row describes a link the device is not on either end of.
  const lwr = { repeaters: [4], protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null };
  const rn = { rssiNormal: () => ({ median: -62, scale: 3, ready: true, days: 9 }) };
  const routed = yardLines(withYard(rn, { stats: { ...node().stats, lwr } as never }), 160)
    .find((l) => /^\s*Normal\s/.test(l)) ?? '';
  // WORDING SPLIT in v0.56.0: the two-word claim is welded to the number and
  // the explanation moved to a shedding tail. At 160 columns both render.
  assert.match(routed, /last-hop/, `routed: "${routed}"`);
  assert.match(routed, /not the device/, `the explanation still renders when it fits: "${routed}"`);
  const direct = yardLines(withYard(rn), 160).find((l) => /^\s*Normal\s/.test(l)) ?? '';
  assert.doesNotMatch(direct, /last-hop/, `a direct node's rssi IS the device's: "${direct}"`);
});

test("the last-hop qualifier survives the terminal, not just the wide case (v0.56.0)", () => {
  // `kv()` ends in a bare truncate and the qualifier used to be appended LAST,
  // so it was the FIRST thing cut: at the modal 80x24 the row printed
  // `· last-hop, not the devi` — cut mid-word, unmarked — and at <=55 columns
  // the routed row was BYTE-IDENTICAL to a direct node's. The screen then
  // presents a REPEATER's signal as the device's own radio, silently.
  const lwr = { repeaters: [4], protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null };
  const rn = { rssiNormal: () => ({ median: -62, scale: 3, ready: true, days: 9 }) };
  for (const cols of [48, 55, 60, 72, 80, 100, 160]) {
    const routed = yardLines(withYard(rn, { stats: { ...node().stats, lwr } as never }), cols)
      .find((l) => /^\s*Normal\s/.test(l)) ?? '';
    const direct = yardLines(withYard(rn), cols).find((l) => /^\s*Normal\s/.test(l)) ?? '';
    if (!routed) continue;
    assert.match(routed, /last-hop/,
      `${cols}: a routed node's yardstick must say whose signal it is: "${routed.trim()}"`);
    assert.notEqual(routed, direct,
      `${cols}: routed and direct rows must never be byte-identical: "${routed.trim()}"`);
    // And never a mid-word cut of the claim itself.
    assert.doesNotMatch(routed, /last-ho$|last-h$|the devi$|the dev$/,
      `${cols}: the qualifier must not be clipped mid-word: "${routed.trim()}"`);
  }
});

test('the EVIDENCE verdict is PINNED outside the scroll window (v0.48.0)', () => {
  // The EVIDENCE block is LAST in a dossier that does not fit 80x24 for any
  // device shape, so its verdict was unreachable without scrolling — and an
  // operator who never scrolls never learns the node is unmonitored.
  const d = withProbes({ probesAsked: 5, probesAnswered: 5, statusFeedLive: false, statsFeedLive: false });
  for (const rows of [24, 30, 46]) {
    const out = renderDetail(ctx(mkView(100, rows), d.data, d.nodes)).map(strip);
    assert.equal(out.length, rows, `${rows}: exact rows`);
    // Row 2 is the telemetry slot, directly under the title rule and OUTSIDE
    // the scroll window.
    assert.match(out[2], /BOTH FEEDS DOWN/,
      `${rows}: the verdict must be pinned, not scrolled — got "${out[2]}"`);
  }
  // Scrolled to the bottom, it is STILL there.
  const scrolled = renderDetail({ ...ctx(mkView(100, 24), d.data, d.nodes),
    view: { ...mkView(100, 24), detailScroll: 999 } } as never).map(strip);
  assert.match(scrolled[2], /BOTH FEEDS DOWN/, 'scrolling cannot move it');
});

test('a healthy node pins NOTHING — the slot is for a verdict, not a heading (v0.48.0)', () => {
  const d = withProbes({ probesAsked: 5, probesAnswered: 5 });
  (d.data as unknown as Record<string, unknown>).lastStatsUpdated = () => Date.now();
  const out = renderDetail(ctx(mkView(100, 24), d.data, d.nodes)).map(strip);
  assert.doesNotMatch(out[2], /⚠/, `nothing to pin: "${out[2]}"`);
  assert.equal(out.length, 24);
});

test('a SUBSCRIBED but silent stats feed is called out (v0.48.0)', () => {
  // The feed badges prove a subscription exists; they say nothing about whether
  // statistics are arriving. `lastStatsUpdated` is the only number that can,
  // and it reached /api/health and no screen.
  const d = withProbes({ probesAsked: 5, probesAnswered: 5 });
  (d.data as unknown as Record<string, unknown>).lastStatsUpdated = () => Date.now() - 47 * 60_000;
  const out = renderDetail(ctx(mkView(120, 40), d.data, d.nodes)).map(strip);
  assert.match(out[2], /No statistics fleet-wide for 47m/, 'the pin carries it');
  assert.match(out[2], /subscribed, but nothing is arriving/);
  // At 40 rows the in-body row is BELOW the window ("1–35/36") — which is the
  // exact condition the pin exists for. Give it room and it is there too.
  const tall = renderDetail(ctx(mkView(120, 60), d.data, d.nodes)).map(strip).join('\n');
  assert.match(tall, /No statistics fleet-wide for 47m — the feed is subscribed but silent/,
    'and the dossier still reads coherently when scrolled');

  // A single missed event is not a dead feed.
  (d.data as unknown as Record<string, unknown>).lastStatsUpdated = () => Date.now() - 3 * 60_000;
  assert.doesNotMatch(renderDetail(ctx(mkView(120, 40), d.data, d.nodes)).map(strip).join('\n'),
    /subscribed but silent/, 'headroom over the poll cadence');
});

test('the pinned row is BUDGETED — no spurious "more lines hidden" (v0.48.0)', () => {
  // frame() spends an extra row for telemetry, but detail.ts sizes its OWN
  // body. Without the matching subtraction the body is one row too long and
  // frame discloses a hidden line that is not actually hidden.
  const d = withProbes({ probesAsked: 5, probesAnswered: 5, statusFeedLive: false, statsFeedLive: false });
  for (const rows of [24, 30, 46, 60]) {
    const out = renderDetail(ctx(mkView(120, rows), d.data, d.nodes)).map(strip);
    assert.equal(out.length, rows, `${rows}: exact rows`);
    const hidden = out.find((l) => /more line/.test(l));
    // At 60 rows the dossier fits, so any "hidden" disclosure is spurious.
    if (rows >= 60) {
      assert.ok(!hidden, `${rows}: nothing is hidden, so nothing should say so — "${hidden}"`);
    }
  }
});

test('a stale-feed pin does not fire on a single missed statistics event (v0.48.0)', () => {
  const d = withProbes({ probesAsked: 5, probesAnswered: 5 });
  (d.data as unknown as Record<string, unknown>).lastStatsUpdated = () => Date.now() - 3 * 60_000;
  const out = renderDetail(ctx(mkView(120, 40), d.data, d.nodes)).map(strip);
  assert.doesNotMatch(out[2], /nothing is arriving/,
    `3 minutes is one missed event at a ~2-minute cadence, not a dead feed — "${out[2]}"`);
  // ...and it DOES fire once the silence clears the headroom.
  (d.data as unknown as Record<string, unknown>).lastStatsUpdated = () => Date.now() - 12 * 60_000;
  assert.match(renderDetail(ctx(mkView(120, 40), d.data, d.nodes)).map(strip)[2], /nothing is arriving/);
});

test('the timeout yardstick marks its DECAYED trials count as a weight (v0.48.1)', () => {
  // `r.trials = r.trials * (1 - DECAY) + trials` — a weight, not a tally. It
  // rendered live as `4.4% of 184.865275555814 tx`: fifteen decimals of
  // precision the number does not have. Same rule v0.43.1 set for the ledger's
  // `n` — a decayed weight is never printed as an exact count.
  const out = yardLines(withYard({
    timeoutNormal: () => ({ rate: 0.044, trials: 184.865275555814, ready: true, days: 10 }),
  }));
  const row = out.find((l) => /Norm TMO/.test(l)) ?? '';
  assert.match(row, /4\.4% of ≈185 tx/, `weight, rounded and marked: "${row}"`);
  assert.doesNotMatch(row, /184\.86/, 'never the raw float');
});

test('every EVIDENCE label fits the 8-column cell so the values align (v0.48.1)', () => {
  // kv() pads the label to 8; a longer one overflows and pushes its value out
  // of the column every other row lines up on. `Normal RTT` (10) did exactly
  // that live.
  const out = yardLines(withYard({
    rssiNormal: () => ({ median: -62, scale: 3, ready: true, days: 9 }),
    rttNormal: () => ({ median: 41, scale: 7, ready: true, days: 9 }),
    timeoutNormal: () => ({ rate: 0.021, trials: 480, ready: true, days: 9 }),
  }), 160);
  const cols = out.filter((l) => /^\s{2}(Normal|Norm |Samples|Probes|Feeds)/.test(l))
    .map((l) => l.indexOf(l.trim().split(/\s{2,}/)[1] ?? ''));
  const starts = new Set(cols.filter((i) => i > 0));
  assert.equal(starts.size, 1, `values must start in ONE column, got ${JSON.stringify([...starts])}`);
});

/* ── v0.49.0: the coarse tier reaches a screen ────────────────────────────── */

// TYPED AS THE REAL SHAPE (v0.63.1). This returned
// `Record<string, number | null>`, which let it carry members production does
// not have (`rttMin`, `rttMax`, `dFlaps`, `dS2Resync`, `dRouteChanges`) and
// OMIT ones it does (`dDropTx`, `dRx`, `flaps`, `routeChanges`, `s2`) — so
// every test using it fed the screen an object the store never produces, and
// the compiler could not say so. The v0.33 lesson: a cast on a fixture
// disables the check the fixture exists to perform.
const CB = (over: Partial<CoarseBucket> = {}): CoarseBucket => ({
  t0: 0, n: 10, freshN: 8, invalidW: 0, dTx: 100, dTimeout: 2, dDropTx: 1, dRx: 95,
  flaps: 0, routeChanges: 0, s2: 0, s2N: 10,
  rssiN: 10, rssiSum: -650, rssiMin: -70, rssiMax: -60,
  rttN: 10, rttSum: 400, rateMin: 100, ...over,
});

test('the persisted RF ENVELOPE reaches the dossier — not just its mean (v0.49.0)', () => {
  // 14 of the 18 CoarseBucket fields had zero consumers. The mean is the least
  // useful of them: a node whose signal collapsed for an hour has the same mean
  // as one that never moved, and the WORST is the reading being looked for.
  const d = withProbes({ probesAsked: 5, probesAnswered: 5 });
  (d.data as unknown as Record<string, unknown>).evidenceCoarse = () => [
    CB({ rssiMin: -70, rssiMax: -60, rateMin: 100 }),
    CB({ t0: 1, rssiMin: -91, rssiMax: -62, rateMin: 40 }),
  ];
  const out = renderDetail(ctx(mkView(160, 60), d.data, d.nodes)).map(strip);
  const row = out.find((l) => /Long RF/.test(l)) ?? '';
  assert.match(row, /-91…-60 dBm/, `the ENVELOPE, not the mean: "${row}"`);
  assert.match(row, /worst rate 40k/, 'and the worst negotiated rate');
});

test('evidence quality is reported only when some windows were VOID (v0.49.0)', () => {
  // `invalidW` counts windows whose counter arithmetic was void — a driver
  // restart or an over-long gap. Folded, persisted, read by nobody: a node
  // whose evidence is largely garbage looked identical to one whose is clean.
  const clean = withProbes({ probesAsked: 5, probesAnswered: 5 });
  (clean.data as unknown as Record<string, unknown>).evidenceCoarse = () => [CB({ invalidW: 0 })];
  assert.doesNotMatch(renderDetail(ctx(mkView(160, 60), clean.data, clean.nodes)).map(strip).join('\n'),
    /invalid/, 'a permanent "0 invalid" trains an operator to stop reading the row');

  const dirty = withProbes({ probesAsked: 5, probesAnswered: 5 });
  (dirty.data as unknown as Record<string, unknown>).evidenceCoarse = () => [CB({ n: 10, invalidW: 4 })];
  const row = renderDetail(ctx(mkView(160, 60), dirty.data, dirty.nodes)).map(strip)
    .find((l) => /Windows/.test(l)) ?? '';
  assert.match(row, /4 of 10 invalid \(40%\)/, `the share: "${row}"`);
  assert.match(row, /counter arithmetic void/);
});

test('the four-way probe judgment reaches the screen, not just its one recorded arm (v0.49.0)', () => {
  // Only `self-proven` was ever recorded; the other three were computed,
  // described in a log line, and discarded every tick. They separate "never
  // speaks except to answer us" from "genuinely silent" — opposite readings of
  // the SAME answered/asked ratio.
  const d = withProbes({ probesAsked: 40, probesAnswered: 31, probesSelfProven: 5,
    probesEchoOnly: 22, probesUnheard: 9, probesAttribUnknown: 4 });
  const row = renderDetail(ctx(mkView(180, 60), d.data, d.nodes)).map(strip)
    .find((l) => /Probe cls/.test(l)) ?? '';
  assert.match(row, /22 echo-only/, `echo-only: "${row}"`);
  assert.match(row, /9 unheard/);
  assert.match(row, /4 unattributed/);

  // A node with only self-proven probes says nothing extra.
  const quiet = withProbes({ probesAsked: 10, probesAnswered: 10, probesSelfProven: 10 });
  assert.doesNotMatch(renderDetail(ctx(mkView(180, 60), quiet.data, quiet.nodes)).map(strip).join('\n'),
    /Probe cls/, 'no news is no row');
});

test('the coarse RTT trend renders beside its RSSI twin (v0.49.0)', () => {
  // Accumulated, persisted, restored AND bridged — and read by no screen. Its
  // RSSI twin has rendered since v0.41; this is the same data on the same
  // horizon for the series that actually arms a detector.
  const d = mkData();
  (d.data as unknown as Record<string, unknown>).historyLong = () => ({
    rssi: [-70, -68, -66, -65, -64],
    rtt: [40, 55, 48, 120, 61],
  });
  const out = renderDetail(ctx(mkView(140, 60), d.data, d.nodes)).map(strip);
  assert.ok(out.some((l) => /Sig long/.test(l)), 'precondition: the RSSI twin renders');
  assert.ok(out.some((l) => /RTT long/.test(l)),
    `the coarse RTT trend must render: ${JSON.stringify(out.filter((l) => /long/.test(l)))}`);
  const row = out.find((l) => /RTT long/.test(l)) ?? '';
  assert.match(row, /40…120 ms/, `with its own range: "${row}"`);
});

test('a DEAD node greys its long RTT trend like every other row (v0.49.0)', () => {
  // Shipping the raw band colour once already drew health-green sparklines
  // under a greyed `RSSI —` for a dead node.
  const d = mkData({ node: node({ status: NodeStatus.Dead, statusLabel: 'dead' }) });
  (d.data as unknown as Record<string, unknown>).historyLong = () => ({
    rssi: [-70, -68, -66], rtt: [40, 42, 41],
  });
  const raw = renderDetail(ctx(mkView(140, 60), d.data, d.nodes));
  const row = raw.find((l) => /RTT long/.test(strip(l))) ?? '';
  assert.ok(row, 'the row renders');
  assert.doesNotMatch(row, /\x1b\[9[23]m/, `a dead node's trend is not health-coloured: "${strip(row)}"`);
});

test('a rounded-to-zero invalid share says "<1%", never "(0%)" (v0.49.1)', () => {
  // It rendered live as `37 of 32053 invalid (0%)` — a share that is not true
  // sitting beside a count that is.
  const d = withProbes({ probesAsked: 5, probesAnswered: 5 });
  (d.data as unknown as Record<string, unknown>).evidenceCoarse = () => [CB({ n: 32053, invalidW: 37 })];
  const row = renderDetail(ctx(mkView(160, 60), d.data, d.nodes)).map(strip)
    .find((l) => /Windows/.test(l)) ?? '';
  assert.match(row, /37 of 32053 invalid \(<1%\)/, `"${row}"`);
  assert.doesNotMatch(row, /\(0%\)/, 'a non-zero count never carries a zero share');

  // A share that really is a whole percent still prints as one.
  (d.data as unknown as Record<string, unknown>).evidenceCoarse = () => [CB({ n: 100, invalidW: 40 })];
  assert.match(renderDetail(ctx(mkView(160, 60), d.data, d.nodes)).map(strip)
    .find((l) => /Windows/.test(l)) ?? '', /40 of 100 invalid \(40%\)/);
});

test("the Long RF ENVELOPE says whose signal it is, like every other RSSI row (v0.59.0)", () => {
  // A multi-day worst…best envelope reads as the DEVICE's radio history. For a
  // routed node it is a repeater's, and this row rendered byte-identically for
  // both — in the same bright white the dossier uses for the device's own
  // measurements, while every other RSSI row on the same screen qualifies itself.
  const lwr = { repeaters: [4], protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null };
  const coarse = [{ t0: 1, n: 96, freshN: 72, invalidW: 0, dTx: 480, dTimeout: 6, dDropTx: 1, dRx: 460,
    flaps: 0, routeChanges: 2, s2: 0, rssiN: 72, rssiSum: -4464, rssiMin: -70, rssiMax: -55,
    rttN: 72, rttSum: 2160, rateMin: 100 }];
  const withCoarse = { evidenceCoarse: () => coarse };
  const routed = yardLines(withYard(withCoarse, { stats: { ...node().stats, lwr } as never }), 160)
    .find((l) => /Long RF/.test(l)) ?? '';
  const direct = yardLines(withYard(withCoarse), 160).find((l) => /Long RF/.test(l)) ?? '';
  if (!routed || !direct) return;              // the row is size-gated; skip if absent
  assert.match(routed, /last-hop/, `a routed envelope must say whose signal it is: "${routed.trim()}"`);
  assert.doesNotMatch(direct, /last-hop/, `a direct node's envelope IS the device's: "${direct.trim()}"`);
  assert.notEqual(routed, direct, 'and the two must never be byte-identical');
});

test('the dossier says what fraction of its grade is ASSUMED (v0.61.0)', () => {
  // A `B` built half out of neutral defaults and a `B` built out of
  // measurements are different claims about a device, and only one of them is
  // worth acting on. The composite discarded every lane contribution, so the
  // dossier could not tell them apart.
  const assumed = { score: 74, grade: 'C', state: 'ok', flags: [], assumedPct: 45, assumedLanes: ['signal', 'route'] };
  const joined = yardLines(withYard({ scoreFor: () => assumed as never }), 140).join('\n');
  assert.match(joined, /45% of this grade is assumed/, `the share must render: ${joined.slice(0, 500)}`);
  assert.match(joined, /signal \+ route/, 'and WHICH lanes — a percentage with no names is not actionable');

  // A fully measured node says nothing — an always-on warning is noise.
  const measured = { score: 92, grade: 'A', state: 'ok', flags: [], assumedPct: 0, assumedLanes: [] };
  const clean = yardLines(withYard({ scoreFor: () => measured as never }), 140).join('\n');
  assert.doesNotMatch(clean, /is assumed/, 'a measured grade carries no caveat');
});

test('the per-node VERIFICATION DEBT is visible on the dossier (v0.62.0)', () => {
  // ENGINE carries one fleet number, which cannot answer the question an
  // operator asks while looking at a dossier: is THIS node's evidence going to
  // be confirmed, or is it queued behind something? A debt that never drains is
  // the starvation this lane exists to prevent.
  const owed = yardLines(withYard({ verifyOwedFor: () => 3 }), 140).join('\n');
  assert.match(owed, /3 verification probes owed/, `the debt must render: ${owed.slice(0, 400)}`);
  const none = yardLines(withYard({ verifyOwedFor: () => 0 }), 140).join('\n');
  assert.doesNotMatch(none, /verification probe/, 'no debt ⇒ no row');
});

test('a verification debt HELD for a node the lane does not probe says so on the dossier, not that evidence is merely unconfirmed (v0.82.0 review)', () => {
  const held = yardLines(withYard({ verifyOwedFor: () => 5, verifyHeld: () => true }), 140).join('\n');
  assert.match(held, /5 verification probes held, not sent — the verification lane is not probing this node/, held.slice(0, 400));
  assert.doesNotMatch(held, /probes owed — episode evidence/);
  const one = yardLines(withYard({ verifyOwedFor: () => 1, verifyHeld: () => true }), 140).join('\n');
  assert.match(one, /1 verification probe held, not sent/);
  const owed = yardLines(withYard({ verifyOwedFor: () => 5, verifyHeld: () => false }), 140).join('\n');
  assert.match(owed, /5 verification probes owed — episode evidence is not yet confirmed for this node/);
  // A held flag with nothing owed (a held rtt-degraded confirmation) draws no row.
  assert.doesNotMatch(yardLines(withYard({ verifyOwedFor: () => 0, verifyHeld: () => true }), 140).join('\n'), /verification probe/);
  // The reason goes whole or not at all.
  const want: Record<number, string> = {
    60: '5 verification probes held, not sent',
    80: '5 verification probes held, not sent — the lane is not probing it',
    120: '5 verification probes held, not sent — the verification lane is not probing this node',
  };
  for (const cols of [60, 80, 120]) {
    const lines = yardLines(withYard({ verifyOwedFor: () => 5, verifyHeld: () => true }), cols);
    assert.ok(lines.every((l) => [...l].length <= cols), `${cols}: a row overflows`);
    assert.equal(lines.find((l) => /verification probes held/.test(l))?.trim(), want[cols], `${cols}`);
  }
});

test('the probe caveat RETIRES for a node with no pre-upgrade counts (v0.63.1)', () => {
  // Its gate was `probesAsked > 0` — inside a branch that already requires
  // exactly that — so it was unconditional, and a node first seen long after
  // the v0.40.2 upgrade carried a permanent disclosure about data it does not
  // contain. That is over-disclosure that can never retire.
  const base = { samples: 100, freshSamples: 80, statusFeedLive: true, statsFeedLive: true,
    probesAsked: 10, probesAnswered: 10, probesSelfProven: 2, probesEchoOnly: 0,
    probesAttribUnknown: 0, probesUnheard: 0 };
  const after = withProbes({ ...base, firstSeenAt: 5_000, laneEpoch: 1_000 } as never);
  assert.doesNotMatch(evidenceLines(after).join('\n'), /pre-v0\.40\.2|mixed probe lanes/,
    'a node first seen AFTER the stamp has nothing to disclose');

  // Before the stamp: the counters really do blend lanes, so it stays — and
  // with ZERO self-proven credits, which is the worst case and the one a
  // counter-based gate leaves uncovered (the v0.45.0 defect, one shape on).
  const before = withProbes({ ...base, probesSelfProven: 0, firstSeenAt: 500, laneEpoch: 1_000 } as never);
  assert.match(evidenceLines(before).join('\n'), /pre-v0\.40\.2|mixed probe lanes/,
    'a node first seen BEFORE the stamp keeps the caveat');

  // And a store that predates the stamp keeps it for everyone — absent is the
  // conservative direction, not a licence to drop the disclosure.
  const legacy = withProbes({ ...base, firstSeenAt: 5_000, laneEpoch: null } as never);
  assert.match(evidenceLines(legacy).join('\n'), /pre-v0\.40\.2|mixed probe lanes/,
    'no stamp ⇒ no claim ⇒ the caveat stays');
});

/* ── v0.64.4: revival credits are disclosed, and retire on their own stamp ─ */

test('the REVIVAL-CREDIT caveat has its own stamp and retires on it (v0.64.4)', () => {
  // v0.50.0–v0.64.2 counted a sweep probe that knocked a node Dead as ANSWERED
  // whenever the ladder's retry revived it inside the answer grace.
  const base = { samples: 100, freshSamples: 80, statusFeedLive: true, statsFeedLive: true,
    probesAsked: 25, probesAnswered: 25, probesSelfProven: 0, probesEchoOnly: 0,
    probesAttribUnknown: 0, probesUnheard: 0 };
  const credit = /sweep that knocked the node Dead|probe that killed it/;
  const lane = /pre-v0\.40\.2|mixed probe lanes/;
  const before = evidenceLines(withProbes({ ...base, firstSeenAt: 500, laneEpoch: 100, creditEpoch: 1_000 } as never)).join('\n');
  assert.match(before, credit, 'a node first seen before the stamp keeps it');
  assert.doesNotMatch(before, lane, 'while the lane caveat retires on ITS stamp, independently');
  const after = evidenceLines(withProbes({ ...base, firstSeenAt: 5_000, laneEpoch: 1_000, creditEpoch: 1_000 } as never)).join('\n');
  assert.doesNotMatch(after, credit, 'a node first seen after it has no such credits');
  const legacy = evidenceLines(withProbes({ ...base, firstSeenAt: 5_000, laneEpoch: 1_000, creditEpoch: null } as never)).join('\n');
  assert.match(legacy, credit, 'no stamp ⇒ no claim ⇒ the caveat stays');
});

test('the revival-credit caveat is never cut mid-claim (v0.64.4)', () => {
  const d = withProbes({ probesAsked: 25, probesAnswered: 25, firstSeenAt: 500, laneEpoch: 100, creditEpoch: 1_000 } as never);
  // 60 is the browser console's floor (wsConsole.ts); 73 sits between the forms.
  for (const cols of [60, 66, 73, 80, 87, 88, 100, 120, 160, 200]) {
    const lines = renderDetail(ctx(mkView(cols, 60), d.data, d.nodes)).map(strip);
    const row = lines.find((l) => /v0\.64\.4/.test(l));
    assert.ok(row, `${cols} cols: the caveat must render`);
    assert.ok(/answered\s*$/.test(row!), `${cols} cols: the caveat is cut mid-claim — "${row!.trim()}"`);
    assert.ok(visLen(row!) <= cols, `${cols} cols: overflow`);
  }
});

/* ── v0.71.0: what the sweep sent, and the stored-route failovers it survived ─ */

test('the Frame row tells a routed-read history from a NoOp one, and splits a mixed one with each rate toned (v0.71.0)', () => {
  const frameRow = (p: Record<string, number>, raw = false): string => {
    const d = withProbes({ probesAsked: 30, probesAnswered: 27, ...p } as never);
    const lines = renderDetail(ctx(mkView(120, 60), d.data, d.nodes));
    return (raw ? lines : lines.map(strip)).find((l) => /Frame/.test(strip(l))) ?? '';
  };
  assert.match(frameRow({ probesReadAsked: 0, probesReadAnswered: 0 }), /all NoOp pings: answered = reached on a stored route/);
  assert.match(frameRow({ probesAsked: 30, probesAnswered: 30, probesReadAsked: 30, probesReadAnswered: 30 }), /all routed reads: answered = reached by any route/);
  assert.match(frameRow({ probesReadAsked: 10, probesReadAnswered: 10 }), /read 10\/10 \(100%, any route\) · ping 17\/20 \(85%, stored routes\)/,
    'the lifetime tally split by frame');
  const raw = frameRow({ probesReadAsked: 10, probesReadAnswered: 10 }, true);
  assert.ok(raw.includes('\x1b[92m') && raw.includes('\x1b[93m'), 'each rate carries its own tone');
  assert.match(frameRow({}), /all NoOp pings/, 'a provider predating the counters reads as all NoOp');
});

test('the Frame and Rerouted rows are never cut mid-claim, 60 to 200 columns (v0.71.0)', () => {
  const d = withProbes({ probesAsked: 1234, probesAnswered: 1200, probesReadAsked: 1000, probesReadAnswered: 999, probeReroutes: 3 } as never);
  for (const cols of [60, 66, 73, 80, 87, 100, 120, 160, 200]) {
    const lines = renderDetail(ctx(mkView(cols, 60), d.data, d.nodes)).map(strip);
    const frame = lines.find((l) => /^\s*Frame/.test(l));
    assert.ok(frame, `${cols} cols: the Frame row renders`);
    assert.match(frame!, /read 999\/1000( \(>99%(, any route)?\))? · ping 201\/234( \(86%(, stored routes)?\))?\s*$/, `${cols} cols: "${frame!.trim()}"`);
    assert.ok(visLen(frame!) <= cols, `${cols} cols: overflow`);
    const rr = lines.find((l) => /^\s*Rerouted/.test(l));
    assert.ok(rr, `${cols} cols: the Rerouted row renders`);
    assert.match(rr!, /3 (sweep reads failed over from a stored route to another|stored-route failovers on our sweep)\s*$/, `${cols} cols: "${rr!.trim()}"`);
    assert.ok(visLen(rr!) <= cols, `${cols} cols: overflow`);
  }
  const none = evidenceLines(withProbes({ probesAsked: 5, probesAnswered: 5, probeReroutes: 0 } as never));
  assert.ok(!none.some((l) => /Rerouted/.test(l)), 'no failovers, no row');
});

test('the all-NoOp and all-read Frame forms fit whole, 60 to 200 columns (v0.71.0)', () => {
  // Every node loads ra=0 on upgrade day, so the all-NoOp form is what every
  // DETAIL screen shows first.
  const cases: Array<[Record<string, number>, RegExp]> = [
    [{ probesAsked: 30, probesAnswered: 29, probesReadAsked: 0, probesReadAnswered: 0 },
      /(all NoOp pings: answered = reached on a stored route|all NoOp pings \(stored routes only\))\s*$/],
    [{ probesAsked: 30, probesAnswered: 30, probesReadAsked: 30, probesReadAnswered: 30 },
      /(all routed reads: answered = reached by any route|all routed reads \(any route\))\s*$/],
  ];
  for (const [p, want] of cases) {
    const d = withProbes(p as never);
    const seen = new Set<string>();
    for (const cols of [60, 66, 73, 80, 87, 100, 120, 160, 200]) {
      const row = renderDetail(ctx(mkView(cols, 60), d.data, d.nodes)).map(strip).find((l) => /^\s*Frame/.test(l));
      assert.ok(row, `${cols} cols: the Frame row renders`);
      assert.match(row!, want, `${cols} cols: "${row!.trim()}"`);
      assert.ok(visLen(row!) <= cols, `${cols} cols: overflow`);
      seen.add(/answered = /.test(row!) ? 'long' : 'short');
    }
    assert.deepEqual([...seen].sort(), ['long', 'short'], 'fixture guard: both forms are exercised');
  }
});

/* ── v0.80.0 ──────────────────────────────────────────────────────────────── */

test('the Probes ratio carries its window on the value, so a post-epoch node still reads it as lifetime (v0.80.0)', () => {
  // The only word saying the ratio is cumulative was the pre-v0.40.2 caveat
  // three rows down, and that caveat retires for a node first seen after the
  // epoch — leaving `84/98 answered (86%)`, which reads as a recent rate.
  const post = withProbes({ probesAsked: 98, probesAnswered: 84, probesSelfProven: 31, firstSeenAt: 5_000, laneEpoch: 1_000, creditEpoch: 1_000 } as never);
  const out = evidenceLines(post);
  const row = out.find((l) => /^\s*Probes/.test(l)) ?? '';
  assert.match(row, /84\/98 answered \(86%, lifetime\) · 31 self-proven/, row);
  assert.ok(!out.some((l) => /lifetime tally/.test(l)), 'fixture: the caveat has retired for this node');
  // Whole at every width: a shorter form of the ratio, the self-proven count shed with +1.
  const at = (W: number): string => renderDetail(ctx(mkView(W, 80), post.data, post.nodes)).map(strip).find((l) => /^\s*Probes/.test(l)) ?? '';
  assert.equal(at(40), '  Probes   84/98 (86%, lifetime) +1');
  assert.equal(at(60), '  Probes   84/98 answered (86%, lifetime) · 31 self-proven');
  assert.equal(at(80), '  Probes   84/98 answered (86%, lifetime) · 31 self-proven');
});

test("Detail's command bar shows the page and end keys at 80x24 (v0.80.0)", () => {
  // Space/b page and G jumps to EVIDENCE, the section below the fold at 80x24,
  // and the bar named only the one-row scroll.
  const { data, nodes } = mkData();
  const bar = (W: number): string => strip(renderDetail(ctx(mkView(W, 24), data, nodes)).at(-1) ?? '');
  assert.match(bar(80), /\[␣\/b\] PAGE .*\[G\] END/, bar(80));
  assert.match(bar(80), /\[Q\] BACK/, 'the way out stays');
  // Narrower, they are the first caps shed, and the shed is counted.
  assert.doesNotMatch(bar(60), /PAGE|END/);
  assert.match(bar(60), /\+\d/, bar(60));
});

test('the flag legend says "RF health nominal" only when the score is 80 or more (v0.80.0)', () => {
  // An unflagged 66/D read "RF health nominal" under `SCORE 66 (D)`: no lane
  // crossed its own flag threshold, and the points were lost below them.
  const legend = (score: number, grade: string, W = 80): string => {
    const d = mkData();
    d.data.scoreFor = () => ({ score, grade, state: 'ok', flags: [] });
    const lines = renderDetail(ctx(mkView(W, 24), d.data, d.nodes)).map(strip);
    return lines[lines.length - 2];
  };
  assert.equal(legend(66, 'D'), ' no flag threshold crossed — the score is lost in sub-threshold lanes');
  assert.equal(legend(66, 'D', 120), ' no flag threshold crossed — the score is lost in sub-threshold lanes (see RTT/Margin/Timeouts/LWR)');
  assert.equal(legend(66, 'D', 40), ' no flag crossed — lost below thresholds');
  assert.equal(legend(79, 'C'), ' no flag threshold crossed — the score is lost in sub-threshold lanes');
  // Control: at 80 and above nothing changes.
  assert.equal(legend(80, 'B'), ' RF health nominal');
  assert.equal(legend(95, 'A'), ' RF health nominal');
});
