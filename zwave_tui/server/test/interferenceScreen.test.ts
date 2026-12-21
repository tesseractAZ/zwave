import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderInterference, downsampleMean } from '../src/telnet/screens/interference';
import { visLen } from '../src/telnet/ansi';
import type { DataProvider, ControllerSnapshot, ScreenCtx, ViewState, InterferenceView } from '../src/types';

const now = Date.now();
const ctrl = { homeId: 3586281591 } as ControllerSnapshot;

const cleanView = (over: Partial<InterferenceView> = {}): InterferenceView => ({
  noise: { channels: [-101, -103, -103, -95], floor: -102, real: true, trend: [-101, -102, -103, -102, -101], trendCoarse: [-100, -101, -102, -101, -103, -102], trendCoarseMax: [-98, -99, -100, -99, -82, -100], trendCoarseMin: [], trendCoarseDays: 3, band: 'clean' },
  serial: { nakPerH: 0, canPerH: 0, tmoAckPerH: 0, tmoRespPerH: 2, band: 'healthy', spanH: 6.2 },
  diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 200, rate: h === 18 ? 0.031 : 0.008 })),
  coverageDays: 16,
  correlated: { active: false, degradedNodes: 0, narrative: 'No correlated mesh degradation.' },
  ...over,
});

function data(iv: InterferenceView): DataProvider {
  return {
    interference: () => iv, controller: () => ctrl,
    lastError: () => null, lastUpdated: () => now - 1000, ready: () => true,
    engineStatus: () => ({ ran: true }),
  } as unknown as DataProvider;
}
const mkView = (cols: number, rows: number): ViewState =>
  ({ screen: 'interference', cols, rows, selected: 0, scroll: 0, filter: '', sortKey: 'id', signalDisplay: 'margin', errorsOnly: false, logCursor: 0, logScroll: 0, logRange: 'all', logAnchorSeq: null } as ViewState);
const ctx = (cols: number, rows: number, iv: InterferenceView): ScreenCtx =>
  ({ view: mkView(cols, rows), data: data(iv), visibleNodes: [], filtering: false, actionsEnabled: true } as ScreenCtx);

test('INTERFERENCE holds EXACTLY view.rows lines within view.cols at every size + state', () => {
  const views = [
    cleanView(),
    cleanView({ noise: { channels: [null, null, null, null], floor: null, real: false, trend: [], trendCoarse: [], trendCoarseMax: [], trendCoarseMin: [], trendCoarseDays: 0, band: 'unknown' } }), // no driver-WS
    cleanView({ noise: { channels: [-128, -128, 0, null], floor: null, real: false, trend: [], trendCoarse: [], trendCoarseMax: [], trendCoarseMin: [], trendCoarseDays: 0, band: 'unknown' } }), // connected, no reading (v0.75.2)
    cleanView({ coverageDays: 0.1, diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 0, rate: null })) }), // building
    cleanView({ correlated: { active: true, degradedNodes: 4, narrative: 'Several nodes degraded together (4 of 11 active) — likely an RF-environment event.' } }),
  ];
  for (const iv of views) {
    for (const [cols, rows] of [[60, 16], [96, 24], [120, 40], [200, 50]] as const) {
      const lines = renderInterference(ctx(cols, rows, iv));
      assert.equal(lines.length, rows, `${cols}x${rows}: exactly ${rows} rows`);
      lines.forEach((l, i) => {
        assert.ok(visLen(l) <= cols, `${cols}x${rows} row ${i}: width ${visLen(l)} > ${cols}`);
        assert.ok(!l.includes('undefined'), `${cols}x${rows} row ${i}: leaked "undefined"`);
      });
    }
  }
});

test('a clean mesh shows the measured floor, healthy serial, and no correlated degradation', () => {
  const joined = renderInterference(ctx(100, 30, cleanView())).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.ok(/median -102 dBm/.test(joined), 'measured floor shown');
  assert.ok(/● clean/.test(joined), 'clean band');
  assert.ok(/● healthy/.test(joined), 'healthy serial');
  assert.ok(/✓ No correlated mesh degradation/.test(joined), 'clean correlated state');
  assert.ok(/worst 18:00 3\.1%/.test(joined), 'worst diurnal hour surfaced');
});

test('a channel 2 that copies channel 1 is drawn as =ch1: the cells shown add up to the median beside them (v0.80.3)', () => {
  const strip = (iv: InterferenceView): string => renderInterference(ctx(120, 30, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  const copy = strip(cleanView({ noise: { ...cleanView().noise, channels: [-90, -102, -102, -94], floor: -94, band: 'elevated' } }));
  assert.match(copy, /ch0 +-90 +ch1 -102 +ch2 =ch1 +ch3 +-94 +median -94 dBm/, 'the copy is marked, the median is of the three readings');
  const own = strip(cleanView({ noise: { ...cleanView().noise, channels: [-90, -102, -101, -94], floor: -97.5, band: 'clean' } }));
  assert.match(own, /ch2 -101 +ch3/, 'a channel 2 of its own keeps its reading');
  const none = strip(cleanView({ noise: { channels: [-128, -128, -128, null], floor: null, real: false, trend: [], trendCoarse: [], trendCoarseMax: [], trendCoarseMin: [], trendCoarseDays: 0, band: 'unknown' } }));
  assert.match(none, /ch1 -128 +ch2 -128 +ch3 —/, 'with no reading the stand-ins are shown as they are');
});

test('connected, but every channel a driver stand-in: "no reading", never "not connected" (v0.75.2)', () => {
  const iv = cleanView({ noise: { channels: [-128, -128, 0, null], floor: null, real: false, trend: [], trendCoarse: [], trendCoarseMax: [], trendCoarseMin: [], trendCoarseDays: 0, band: 'unknown' } });
  const joined = renderInterference(ctx(120, 30, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.match(joined, /ch0 -128 +ch1 -128 +ch2 +0 +ch3 — +median — no reading/, 'the channels are shown, with no floor');
  assert.match(joined, /◷ no floor yet {2}≤ −120 = "no signal detected" · 0 = "no value yet" or saturated/);
  assert.doesNotMatch(joined, /not connected/, 'the client IS connected');
  // At the modal 80 columns the −128 explanation survives whole (v0.75.2 review).
  const at80 = renderInterference(ctx(80, 24, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.match(at80, /◷ no floor yet {2}≤ −120 = "no signal detected"/, '80 columns: the claim and the -128 explanation, whole');
  assert.doesNotMatch(at80, /"no signal$/m, 'never cut mid-token');
});

test('without the driver-WS client the noise floor honestly reads unavailable, not fabricated', () => {
  const iv = cleanView({ noise: { channels: [null, null, null, null], floor: null, real: false, trend: [], trendCoarse: [], trendCoarseMax: [], trendCoarseMin: [], trendCoarseDays: 0, band: 'unknown' } });
  const joined = renderInterference(ctx(100, 30, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.ok(/unavailable/.test(joined), 'says unavailable');
  assert.ok(!/median .* dBm/.test(joined), 'no fabricated floor number');
});

test('a sparse-history mesh shows the heatmap as "building", not an empty grid of fake zeros', () => {
  const iv = cleanView({ coverageDays: 0.2, diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 0, rate: null })) });
  const joined = renderInterference(ctx(100, 30, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.ok(/building/.test(joined), 'diurnal heatmap building message');
});

test('the diurnal heat scale is ABSOLUTE, not normalized-to-max (the core honesty property)', () => {
  const stripOf = (iv: InterferenceView): string => {
    const lines = renderInterference(ctx(100, 30, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
    // The heat strip is the 24-char run of shade/·/space cells (no letters).
    // Take the LAST such line: v0.28 draws the diurnal rates as a chart ABOVE
    // the strip, and those rows are also block glyphs with no letters, so a
    // first-match finder now grabs the chart. The strip is the final shaded row
    // on the screen (CORRELATED below it is prose).
    return [...lines].reverse().find((l) => /[░▒▓█]/.test(l) && !/[A-Za-z]/.test(l))?.trim() ?? '';
  };
  // A mesh whose rate never exceeds ~1% must render ALL light cells — a
  // normalized-to-max scale would blow the 1% peak up to a full █ block.
  const cool = stripOf(cleanView({ coverageDays: 16, diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 200, rate: 0.008 })) }));
  assert.ok(/░/.test(cool), 'cool mesh renders light cells');
  assert.ok(!/[▓█]/.test(cool), `1% everywhere must NOT render a dark cell (absolute scale), got "${cool}"`);
  // A genuine 5%+ hour DOES reach a full block on the same fixed scale.
  const hot = stripOf(cleanView({ coverageDays: 16, diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 200, rate: h === 12 ? 0.06 : 0.008 })) }));
  assert.ok(/█/.test(hot), `a real 6% hour reaches a full block, got "${hot}"`);
});

test('diurnal heat colour is not inverted — a HOT hour is red, a cool mesh is green', () => {
  const rawStrip = (iv: InterferenceView): string => {
    // Keep ANSI; grab the heat-strip line (shade cells, no letters after strip).
    const lines = renderInterference(ctx(100, 30, iv));
    // LAST match — see the note in the absolute-scale test above.
    return [...lines].reverse().find((l) => /[░▒▓█]/.test(l) && !/[A-Za-z]/.test(l.replace(/\x1b\[[0-9;]*m/g, ''))) ?? '';
  };
  const hot = rawStrip(cleanView({ coverageDays: 16, diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 200, rate: h === 12 ? 0.06 : 0.008 })) }));
  assert.ok(/\x1b\[(1;)?91m[░▒▓█]/.test(hot), 'a 6% hour renders a RED shade cell (bad = red)');
  const cool = rawStrip(cleanView({ coverageDays: 16, diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 200, rate: 0.008 })) }));
  assert.ok(/\x1b\[92m[░▒▓█]/.test(cool), 'a quiet mesh renders GREEN shade cells (good = green)');
  assert.ok(!/\x1b\[(1;)?91m[░▒▓█]/.test(cool), 'and NOT red — the colour must not be inverted');
});

test('an active correlated event is surfaced in the title rule (never clipped on a short screen)', () => {
  const iv = cleanView({ correlated: { active: true, degradedNodes: 4, narrative: 'Correlated (4 of 11 active).' } });
  const titleLine = renderInterference(ctx(100, 12, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''))[1]; // the title rule
  assert.ok(/⚠ correlated/.test(titleLine), 'the alarm shows in the title even when the body section is clipped');
});

test('correlated degradation is called out with the degraded/active ratio', () => {
  const iv = cleanView({ correlated: { active: true, degradedNodes: 4, narrative: 'Correlated mesh degradation (4 of 11 active) likely from RF interference.' } });
  const joined = renderInterference(ctx(100, 30, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.ok(/⚠ correlated mesh degradation/.test(joined), 'correlated state flagged');
  assert.ok(/4 of 11 active/.test(joined), 'the DETECTOR\'s own coherent ratio (from the narrative) is shown');
});

test('downsampleMean bins a long series into ≤cells means spanning the WHOLE series (not just the tail)', () => {
  // First half noisy (-90), second half quiet (-100). A tail-slice (the old bug)
  // would show only the quiet recent half; downsampling must surface BOTH.
  const vals = Array.from({ length: 100 }, (_, i) => (i < 50 ? -90 : -100));
  const ds = downsampleMean(vals, 24);
  assert.equal(ds.length, 24, 'reduced to the cell count');
  assert.equal(ds[0], -90, 'first cell reflects the OLDEST buckets — not lost to a tail slice');
  assert.equal(ds[ds.length - 1], -100, 'last cell reflects the newest');
  // A short series passes through unchanged (no binning needed).
  assert.deepEqual(downsampleMean([-100, -101], 24), [-100, -101]);
});

test('tall frames draw the persisted series as CHARTS, and add ink rather than moving it', () => {
  // The screen's problem was vertical: a six-day noise history and a 24-hour
  // diurnal profile were each compressed into ONE sparkline row, so data that
  // is collected and persisted across restarts was shown at a resolution that
  // could not answer the question it was collected for. Surplus rows now draw
  // them properly. The load-bearing property is that this ADDS characters —
  // rearranging content can never change the ink count, so a chart that merely
  // moved things would not show up here.
  const iv = cleanView({
    coverageDays: 6,
    diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 200, rate: h >= 18 && h <= 21 ? 0.09 : 0.01 })),
  });
  (iv.noise as { trendCoarse: number[]; trendCoarseDays: number }).trendCoarse =
    Array.from({ length: 200 }, (_, i) => -98 + Math.round(6 * Math.sin(i / 9)));
  (iv.noise as { trendCoarseDays: number }).trendCoarseDays = 6;

  const inkOf = (cols: number, rows: number): number =>
    renderInterference(ctx(cols, rows, iv))
      .reduce((n, l) => n + l.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s/g, '').length, 0);

  const small = inkOf(80, 24);
  const tall = inkOf(200, 60);
  assert.ok(tall > small * 1.5,
    `a tall frame must draw substantially more, got ${small} -> ${tall}`);

  // …and the compact form is untouched: below the surplus threshold the screen
  // renders exactly as it did, so a small terminal pays nothing for this.
  const lines80 = renderInterference(ctx(80, 24, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
  assert.equal(lines80.length, 24);
  const chartish = lines80.filter((l) => /^\s+(-?\d+|\d+\.\d%)\s+[█▁▂▃▄▅▆▇ ]+$/.test(l)).length;
  assert.equal(chartish, 0, 'the 80x24 frame grew a chart it has no room for');

  // Every row still honours the frame contract at the tall size.
  for (const line of renderInterference(ctx(200, 60, iv))) {
    assert.ok(line.replace(/\x1b\[[0-9;]*m/g, '').length <= 200, 'a chart row overflowed the frame');
  }
});

/** The diurnal chart's rows only — between its section header and its hour
 *  axis. A looser "block glyphs, no letters" match also catches the NOISE
 *  chart, whose full blocks are legitimate on its own -110..-80 scale. */
function diurnalChart(cols: number, rows: number, iv: InterferenceView): string[] {
  const lines = renderInterference(ctx(cols, rows, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
  const head = lines.findIndex((l) => l.includes('DIURNAL'));
  const axis = lines.findIndex((l, k) => k > head && /\b0\b.*\b6\b.*\b12\b/.test(l));
  return head < 0 || axis < 0 ? [] : lines.slice(head + 1, axis);
}

test('the diurnal CHART uses the same absolute scale as the strip beneath it', () => {
  // The first version auto-scaled to the peak in flat yellow — exactly what
  // this screen's HEAT_MAX comment forbids. On a uniformly healthy mesh every
  // hour became a solid warning block sitting directly above a strip showing
  // all-clear light cells, for the SAME 24 numbers.
  const cool = cleanView({
    coverageDays: 6,
    diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 200, rate: 0.008 })),
  });
  const chart = diurnalChart(100, 60, cool);
  assert.ok(chart.length > 0, 'the diurnal chart did not render on a tall frame');
  assert.equal(chart.filter((l) => /█/.test(l)).length, 0,
    `a 0.8% mesh drew FULL blocks — the chart is normalized, not absolute:\n${chart.join('\n')}`);

  // …and a genuinely hot hour DOES reach the top on the same fixed scale.
  const hot = cleanView({
    coverageDays: 6,
    diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 200, rate: h === 12 ? 0.06 : 0.008 })),
  });
  assert.ok(diurnalChart(100, 60, hot).some((l) => /█/.test(l)),
    'a real 6% hour must reach a full block on the absolute scale');
});

test('the diurnal chart marks an UNRATED hour as no-data, never as a measured 0%', () => {
  // `rate: null` means "too little traffic to rate", which the strip renders as
  // a grey dot. Substituting 0 drew a measured floor value that was never
  // observed — directly above the dot saying otherwise.
  const sparse = cleanView({
    coverageDays: 6,
    diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 200, rate: h < 10 ? null : 0.03 })),
  });
  const baseline = diurnalChart(100, 60, sparse).find((l) => /^\s+0%\s/.test(l));
  assert.ok(baseline, 'chart baseline row not found');
  const cols = baseline!.replace(/^\s+0%\s/, '');
  assert.equal(cols.slice(0, 10), '·'.repeat(10),
    `unrated hours drew bars instead of no-data dots: ${JSON.stringify(cols.slice(0, 14))}`);
});

/* ── v0.35 (Z3-i): the correlated event states its SCOPE ───────────────────── */

test('an ACTIVE event reports how many distinct nodes are symptomatic', () => {
  // degradedNodes was computed for every view since M6 and only ever reached
  // the screen through the INACTIVE narrative — i.e. it went dark at exactly
  // the moment the operator needed to know how far the event reached.
  const iv = cleanView({ correlated: { active: true, degradedNodes: 7, narrative: 'Correlated mesh degradation (4 of 11 active).' } });
  const joined = renderInterference(ctx(120, 30, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.match(joined, /4 of 11 active/, "the detector's own ratio still leads");
  assert.match(joined, /meanwhile · 7 nodes symptomatic across ALL detectors — not necessarily this event/,
    'labelled as the mesh-wide symptom count, NEVER as the event reach — unrelated faults are in this number');
});

test('an active event with no distinct count adds no companion line', () => {
  const iv = cleanView({ correlated: { active: true, degradedNodes: 0, narrative: 'Correlated mesh degradation.' } });
  const joined = renderInterference(ctx(120, 30, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.ok(!/meanwhile ·/.test(joined));
});

test('the INACTIVE case is untouched — the narrative still owns the count', () => {
  const iv = cleanView({ correlated: { active: false, degradedNodes: 2, narrative: '2 nodes degraded, but not correlated into a mesh event.' } });
  const joined = renderInterference(ctx(120, 30, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.match(joined, /2 nodes degraded, but not correlated/);
  assert.ok(!/meanwhile ·/.test(joined), 'no duplicate count when the narrative already states it');
});

test('the companion line singularises, and the exact-rows contract still holds', () => {
  const iv = cleanView({ correlated: { active: true, degradedNodes: 1, narrative: 'Correlated mesh degradation (1 of 9 active).' } });
  const joined = renderInterference(ctx(120, 30, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.match(joined, /1 node symptomatic across ALL detectors/);
  for (const [cols, rows] of [[60, 16], [96, 24], [120, 40], [200, 50]] as const) {
    const lines = renderInterference(ctx(cols, rows, iv));
    assert.equal(lines.length, rows, `${cols}x${rows}`);
    for (const l of lines) assert.ok(visLen(l) <= cols, `${cols}x${rows}`);
  }
});

test('the worst hour names its DENOMINATOR, and a thin hour says so (v0.49.0)', () => {
  // `tx` is computed, carried across the provider boundary and rendered
  // nowhere, so "worst hour" was picked on rate alone — and at the MIN_HOUR_TX
  // floor of 20 a SINGLE timeout is a 5% rate, exactly HEAT_MAX. One dropped
  // frame in a quiet hour therefore beat a genuinely bad hour with thousands of
  // transmissions behind it.
  const thin = cleanView({
    diurnal: Array.from({ length: 24 }, (_, h) => (
      h === 3 ? { hour: 3, tx: 20, rate: 0.05 }        // one timeout in a dead hour
      : { hour: h, tx: 4000, rate: h === 18 ? 0.03 : 0.002 })),
  });
  const out = renderInterference(ctx(160, 50, thin)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.match(out, /worst 18:00/, `a solid hour must win over a thin one: ${out.slice(0, 900)}`);
  assert.match(out, /of 4000 tx/, 'and the denominator must be shown');
});

test('a genuinely thin winner is FLAGGED rather than hidden (v0.49.0)', () => {
  // When every rated hour is thin the line must still render — but say so.
  const allThin = cleanView({
    diurnal: Array.from({ length: 24 }, (_, h) => ({ hour: h, tx: 25, rate: h === 5 ? 0.04 : 0.004 })),
  });
  const out = renderInterference(ctx(160, 50, allThin)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.match(out, /worst 05:00/);
  assert.match(out, /thin hour, one timeout moves this a lot/);
});

test('the coarse noise PEAK is reported when it exceeds the mean (v0.49.0)', () => {
  // Each bucket's noisiest sample is folded and persisted and was averaged away
  // before reaching a screen, so a five-minute burst diluted across 30 quiet
  // minutes drew a flat line — and the burst is the event worth seeing.
  const bursty = cleanView({
    noise: { channels: [-101, -103, -103, -95], floor: -102, real: true,
      trend: [-101, -102, -103, -102, -101],
      trendCoarse: [-100, -101, -102, -101, -100, -102],
      trendCoarseMax: [-98, -99, -100, -99, -78, -100], trendCoarseMin: [],
      trendCoarseDays: 3, band: 'clean' },
  });
  const out = renderInterference(ctx(160, 60, bursty)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.match(out, /peak -78 dBm/, `the burst must surface: ${out.slice(0, 1200)}`);
  assert.match(out, /above the mean — a burst the mean hides/);
});

test('the correlated-degradation narrative keeps its HEDGE at the modal terminal (v0.51.0)', () => {
  // Verbatim from symptoms.ts — the only narrative for the non-flooding mesh
  // case, so this is the common path. A bare `.slice(0, 2)` dropped, at 80
  // columns, exactly the clause that says this is a GUESS — on a symptom whose
  // basis is 'inferred' and whose basis this screen never renders. A hedge that
  // disappears at the default width leaves a lead reading as a verdict.
  const NARRATIVE = 'Many nodes degraded together with no controller-serial or flooding cause — '
    + 'likely an RF-environment event (interference). No noise-floor measurement is used to '
    + 'confirm this yet; treat as a lead, not a verdict.';
  const lines = renderInterference(ctx(80, 24, cleanView({
    correlated: { active: true, degradedNodes: 4, narrative: NARRATIVE },
  })));
  const joined = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join(' ').replace(/\s+/g, ' ');
  assert.equal(lines.length, 24, 'the frame contract still holds');
  assert.match(joined, /treat as a lead, not a verdict\./,
    `the hedge must survive the modal terminal: ${joined.slice(0, 500)}`);
  // And it fits without frame() having to hide rows — the body had the slack.
  assert.doesNotMatch(joined, /more lines hidden/,
    'the third line was free at 80x24; if this fires, some section above grew');
});

test('the all-clear check mark never marks a line reporting degraded nodes (v0.52.0)', () => {
  // `active` means "correlated into a mesh event"; `degradedNodes` counts ANY
  // per-node symptom. A single weak-signal gives active=false with
  // degradedNodes=1, and the screen printed a GREEN CHECK on a line reading
  // "1 node degraded, but not correlated into a mesh event." Not correlated is
  // not the same as nothing wrong.
  const degraded = renderInterference(ctx(100, 30, cleanView({
    correlated: { active: false, degradedNodes: 2, narrative: '2 nodes degraded, but not correlated into a mesh event.' },
  })));
  const dline = degraded.find((l) => /2 nodes degraded/.test(l.replace(/\x1b\[[0-9;]*m/g, ''))) ?? '';
  assert.ok(dline, 'the narrative must still render');
  assert.doesNotMatch(dline.replace(/\x1b\[[0-9;]*m/g, ''), /✓/,
    `a degraded count must not be ticked: "${dline.replace(/\x1b\[[0-9;]*m/g, '')}"`);

  // The genuine all-clear KEEPS its mark.
  const clean = renderInterference(ctx(100, 30, cleanView({
    correlated: { active: false, degradedNodes: 0, narrative: 'No correlated mesh degradation.' },
  })));
  const cline = clean.map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).find((l) => /No correlated mesh degradation/.test(l)) ?? '';
  assert.match(cline, /✓/, `a real all-clear keeps its mark: "${cline}"`);
});

test('a mesh event HELD under controller-degraded draws a yellow ◷ held line, its narrative and the companion count — no green ✓, no ⚠, every row within view.cols (v0.82.0 review)', () => {
  const HELD = 'Many nodes are still degraded together, but controller-degraded is raised and outranks a mesh event, so the mesh event is held — live, but not among the shown symptoms.';
  for (const k of [0, 2]) {
    const iv = cleanView({ correlated: { active: false, held: true, degradedNodes: k, narrative: HELD } });
    // At 60x24 the charts' rows clip the section, as they do the active
    // one's; frame() discloses it (the companion-count test below).
    for (const [cols, rows] of [[60, 40], [80, 24], [120, 40]] as const) {
      const raw = renderInterference(ctx(cols, rows, iv));
      assert.equal(raw.length, rows, `${cols}x${rows}`);
      for (const l of raw) assert.ok(visLen(l) <= cols, `${cols}x${rows}: ${l}`);
      const lines = raw.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
      const at = lines.indexOf('CORRELATED DEGRADATION');
      assert.ok(at > 0, `${cols}x${rows}: the section is drawn`);
      assert.equal(lines[at + 1], '  ◷ correlated mesh degradation held');
      const head = raw[raw.findIndex((l) => l.replace(/\x1b\[[0-9;]*m/g, '') === 'CORRELATED DEGRADATION') + 1];
      assert.ok(head.includes('\x1b[93m') && !head.includes('\x1b[92m'), `${cols}x${rows}: yellow, not green: ${JSON.stringify(head)}`);
      const joined = lines.join('\n');
      assert.equal(joined.slice(joined.indexOf('◷ correlated mesh degradation held')).replace(/\s+/g, ' ').includes(HELD), true, `${cols}x${rows}: the narrative in full`);
      assert.doesNotMatch(joined, /✓|⚠|not correlated into a mesh event/, `${cols}x${rows}`);
      assert.equal(joined.replace(/\s+/g, ' ').includes('meanwhile · 2 nodes symptomatic across ALL detectors — not necessarily this event'), k === 2,
        `${cols}x${rows}: the count, whole, only when there is one`);
      assert.equal(/meanwhile ·/.test(joined), k === 2, `${cols}x${rows}`);
    }
  }
});

test('the companion count wraps whole — never cut mid-word at the modal 80 columns or at 60 — under an active event and a held one alike (v0.82.0 review)', () => {
  // Round 35: the row is 84-86 columns and push() cut it blind, so at 80x24
  // it read "… — not necessarily this " and at 60 "… — n": the hedge that is
  // the row's reason to exist was what went.
  const ACT = 'Many nodes degraded together with no controller-serial or flooding cause — likely an RF-environment event (interference). No noise-floor measurement is used to confirm this yet; treat as a lead, not a verdict.';
  const HELD = 'Many nodes are still degraded together, but controller-degraded is raised and outranks a mesh event, so the mesh event is held — live, but not among the shown symptoms.';
  for (const [held, narrative] of [[false, ACT], [true, HELD]] as const) {
    for (const k of [1, 2, 12]) {
      const whole = `meanwhile · ${k} node${k === 1 ? '' : 's'} symptomatic across ALL detectors — not necessarily this event`;
      const iv = cleanView({ correlated: { active: !held, held, degradedNodes: k, narrative } });
      for (const [cols, rows] of [[80, 24], [60, 40], [120, 40]] as const) {
        const raw = renderInterference(ctx(cols, rows, iv));
        for (const l of raw) assert.ok(visLen(l) <= cols, `${cols}x${rows}: ${l}`);
        const lines = raw.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
        const at = lines.findIndex((l) => l.startsWith('    meanwhile · '));
        assert.ok(at > 0, `held=${held} k=${k} ${cols}x${rows}: drawn`);
        assert.equal(lines.slice(at).join(' ').replace(/\s+/g, ' ').trim().startsWith(whole), true, `held=${held} k=${k} ${cols}x${rows}: whole: ${lines.slice(at, at + 2).join(' | ')}`);
        assert.match(raw[at], new RegExp(`\x1b\\[97m${k}\x1b`), `held=${held} k=${k} ${cols}x${rows}: the count keeps its emphasis`);
      }
      // Where the rows run out (60x24, under the charts), frame() says so; a
      // row it does draw ends on a whole word.
      const lines = renderInterference(ctx(60, 24, iv)).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
      const at = lines.findIndex((l) => l.startsWith('    meanwhile · '));
      const shown = at > 0 && lines.slice(at).join(' ').replace(/\s+/g, ' ').trim().startsWith(whole);
      assert.ok(shown || lines.some((l) => /↓ \d+ more lines? hidden/.test(l)), `held=${held} k=${k} 60x24: whole, or its loss disclosed`);
      const first = at > 0 ? lines[at].trim() : null;
      assert.ok(first == null || (whole.startsWith(first) && (first.length === whole.length || whole[first.length] === ' ')),
        `held=${held} k=${k} 60x24: never cut mid-word: ${first}`);
    }
  }
});

test('a measured noise BURST is visible at the MODAL terminal, not just in the chart (v0.56.0)', () => {
  // The bucket peak is folded and persisted precisely so a five-minute burst
  // diluted across 30 quiet minutes is not averaged into a flat line. v0.49.0
  // reported it — but only INSIDE the chart branch, which needs `surplus >= 6`.
  // At 80x24 there is no chart, so a 40 dB burst rendered BYTE-IDENTICAL to a
  // flat trend: the exact symptom the fold exists to prevent.
  const flat = Array.from({ length: 48 }, () => -102);
  const burst = flat.slice();
  const iv = (maxes: number[]) => cleanView({
    noise: {
      channels: [-101, -103, -103, -95], floor: -102, real: true,
      trend: flat.slice(0, 24), trendCoarse: flat, trendCoarseMax: maxes, trendCoarseMin: [],
      trendCoarseDays: 3, band: 'clean',
    },
  });
  const quiet = renderInterference(ctx(80, 24, iv(burst.map(() => -101))))
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  const loud = renderInterference(ctx(80, 24, iv([...burst.slice(0, 47).map(() => -101), -62])))
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  assert.notEqual(quiet, loud,
    'a 40 dB burst must not render identically to a flat trend at the modal terminal');
  assert.match(loud, /peak -62 dBm/, `the burst must be NAMED at 80x24:\n${loud}`);
  // And the excess must not be clipped into a different, smaller number, nor
  // cut mid-sentence. The FIRST cut of this fix put the explanation in
  // shedLine's protected HEAD — which has no whole-token path — so at 80x24 it
  // rendered `(4 dB above the mean —` and stopped. Caught on the live mesh.
  const row = loud.split('\n').find((l) => /peak -62/.test(l)) ?? '';
  assert.doesNotMatch(row, /\(\d?$/, `no clipped dB excess: "${row.trim()}"`);
  // THE REAL INVARIANT: the explanation is either COMPLETE or absent with a
  // `+N`. A partial one is the failure mode — shedLine's head has no
  // whole-token path, so anything long placed there is blind-truncated.
  if (/dB above/.test(row)) {
    assert.match(row, /a burst the mean hides\)/,
      `a started explanation must finish: "${row.trim()}"`);
  } else {
    assert.match(row, /\+\d+|peak -62 dBm\s*$/,
      `a dropped explanation must be disclosed or cleanly absent: "${row.trim()}"`);
  }
});

test('the peak EXPLANATION sheds whole, and never costs the correlated hedge a row (v0.56.0)', () => {
  // Two rules in tension: the burst must be callable out at 80x24, and the
  // CORRELATED DEGRADATION hedge — "treat as a lead, not a verdict" — must keep
  // its third line (v0.51.0 pinned that; losing it turns a guess into a
  // verdict). Wrapping the peak's tail to a continuation row broke the second.
  const flat = Array.from({ length: 48 }, () => -102);
  const NARRATIVE = 'Many nodes degraded together with no controller-serial or flooding cause — '
    + 'likely an RF-environment event (interference). No noise-floor measurement is used to '
    + 'confirm this yet; treat as a lead, not a verdict.';
  const lines = renderInterference(ctx(80, 24, cleanView({
    noise: {
      channels: [-101, -103, -103, -95], floor: -102, real: true,
      trend: flat.slice(0, 24), trendCoarse: flat,
      trendCoarseMax: [...flat.slice(0, 47).map(() => -101), -62], trendCoarseMin: [],
      trendCoarseDays: 3, band: 'clean',
    },
    correlated: { active: true, degradedNodes: 4, narrative: NARRATIVE },
  })));
  const joined = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join(' ').replace(/\s+/g, ' ');
  assert.equal(lines.length, 24, 'the frame contract still holds');
  assert.match(joined, /peak -62 dBm/, `the burst is still named: ${joined.slice(0, 400)}`);
  assert.match(joined, /treat as a lead, not a verdict/,
    `and it must not have cost the hedge its row: ${joined.slice(0, 600)}`);
});

test('the QUIETEST floor is published and rendered, not averaged away (v0.62.0)', () => {
  // The one member of the v0.49.0 "nothing is folded, persisted and then
  // averaged away" sweep that was missed. The peak answers "was there a burst?";
  // the floor of the floor answers whether the BACKGROUND itself has risen.
  const flat = Array.from({ length: 48 }, () => -102);
  const lines = renderInterference(ctx(160, 40, cleanView({
    noise: {
      channels: [-101, -103, -103, -95], floor: -102, real: true,
      trend: flat.slice(0, 24), trendCoarse: flat,
      trendCoarseMax: flat.map(() => -101),
      trendCoarseMin: [...flat.slice(0, 47).map(() => -108), -112],
      trendCoarseDays: 3, band: 'clean',
    },
  }))).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
  const joined = lines.join(' ').replace(/\s+/g, ' ');
  assert.match(joined, /quietest -112 dBm/, `the quietest reading must render: ${joined.slice(0, 500)}`);
});

/* ── v0.79.9: the missing floor names the driver link's state ──────────── */

const NO_FLOOR = cleanView({ noise: { channels: [null, null, null, null], floor: null, real: false, trend: [], trendCoarse: [], trendCoarseMax: [], trendCoarseMin: [], trendCoarseDays: 0, band: 'unknown' } });
const FAULT = 'homeId mismatch — driver telemetry PURGED (check driver_ws_url)';
const linkLines = (cols: number, rows: number, st: string, fault: string | null = null): string[] =>
  renderInterference({ ...ctx(cols, rows, NO_FLOOR), data: { ...data(NO_FLOOR), driverWsState: () => st, driverLinkFault: () => fault } as unknown as DataProvider })
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
const STATES = ['connecting', 'handshake', 'backoff', 'dormant', 'stopped', 'live'];

test('the driver_ws_url hint appears only where the option is unset, and every link state names itself (v0.79.9)', () => {
  // driver_ws_url ships SET (ws://core-zwave-js:3000), and this branch means
  // only that no fresh reading reached the view — in every link state. "Not
  // connected … set driver_ws_url" was right for exactly one of them.
  const at80 = (st: string): string => linkLines(80, 24, st).join('\n');
  assert.match(at80('disabled'), /◷ unavailable — the read-only driver-WS client is not configured\./);
  assert.match(at80('disabled'), /\(HA strips backgroundRSSI; set driver_ws_url to enable this\.\)/);
  const said: Record<string, RegExp> = {
    connecting: /◷ unavailable — the driver link is still connecting \(see ENGINE\)\./,
    handshake: /◷ unavailable — the driver link is still starting up \(see ENGINE\)\./,
    backoff: /◷ unavailable — the driver link failed and is retrying \(see ENGINE\)\./,
    dormant: /◷ unavailable — the driver link is dormant \(see ENGINE\)\./,
    stopped: /◷ unavailable — the driver link is stopped \(see ENGINE\)\./,
    live: /◷ unavailable — no background-RSSI reading from the driver in 90 s\./,
  };
  for (const st of STATES) {
    const j = at80(st);
    assert.doesNotMatch(j, /set driver_ws_url|not connected|not configured/, `${st}: the option is set and the client exists`);
    assert.match(j, said[st], st);
  }
  // A wrong URL can be the cause of a backoff or a stop, and of nothing else.
  for (const st of ['backoff', 'stopped']) assert.match(at80(st), /\(check driver_ws_url\.\)/, st);
  for (const st of ['connecting', 'handshake', 'dormant', 'live']) assert.doesNotMatch(at80(st), /driver_ws_url/, st);
});

test('a homeId mismatch is named on the Interference screen, its row whole-token at every width (v0.79.9)', () => {
  // ENGINE named the purge since v0.47.0; this screen still said "set
  // driver_ws_url" over it. The fault carries its own "check driver_ws_url".
  for (const cols of [40, 60, 80, 120]) {
    for (const st of ['stopped', 'live']) {
      const ls = linkLines(cols, 24, st, FAULT);
      const row = ls.find((l) => l.includes('⚠ homeId mismatch')) ?? '';
      assert.ok(row, `${cols} ${st}: the fault row renders`);
      assert.ok(/(?:mismatch|PURGED|\(check driver_ws_url\))$/.test(row), `${cols} ${st}: whole words: "${row}"`);
      // What the fault did survives every width: in the row, or wrapped below it.
      assert.match(ls.join('\n'), /driver telemetry PURGED/, `${cols} ${st}: the fault is never clipped`);
      // Its advice survives every width: in the row, or on its own row below it.
      assert.match(ls.join('\n'), /\(check driver_ws_url\.?\)/, `${cols} ${st}: the advice is never clipped away`);
      assert.doesNotMatch(ls.join('\n'), /no background-RSSI reading|set driver_ws_url/, `${cols} ${st}: a refused reading is not a missing one`);
    }
  }
  assert.match(linkLines(80, 24, 'stopped', FAULT).join('\n'), /the driver link is stopped \(see ENGINE\)\.\n {4}⚠ homeId mismatch — driver telemetry PURGED \(check driver_ws_url\)/);
  assert.match(linkLines(80, 24, 'live', FAULT).join('\n'), /the driver link is live \(see ENGINE\)\./);
  // At 40 the fault wraps at its own " — ", onto rows at the advice's indent.
  assert.match(linkLines(40, 24, 'stopped', FAULT).join('\n'),
    /\n {2}◷ n\/a — link stopped \(ENGINE\)\.\n {4}⚠ homeId mismatch\n {6}driver telemetry PURGED\n {6}\(check driver_ws_url\.\)\n/);
});

test('every link-state line is one whole form at 40/60/80/120 columns and 24/40 rows (v0.79.9)', () => {
  for (const [st, fault] of [['disabled', null], ...STATES.map((s) => [s, null]), ['stopped', FAULT]] as Array<[string, string | null]>) {
    for (const cols of [40, 60, 80, 120]) {
      for (const rows of [24, 40]) {
        const ls = linkLines(cols, rows, st, fault);
        assert.equal(ls.length, rows, `${st} ${cols}x${rows}: exactly ${rows} rows`);
        ls.forEach((l, i) => assert.ok(visLen(l) <= cols, `${st} ${cols}x${rows} row ${i}: ${visLen(l)} > ${cols}`));
        const row = ls.find((l) => l.includes('◷')) ?? '';
        assert.ok(row.endsWith('.'), `${st} ${cols}: the state line ends whole: "${row}"`);
      }
    }
  }
});
