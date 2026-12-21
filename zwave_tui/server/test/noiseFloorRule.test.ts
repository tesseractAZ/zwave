/**
 * One rule for "is this background-RSSI value a noise-floor reading" (v0.75.2).
 *
 * Before it, the screens' floor and their "measured" tags kept -128 dBm while
 * the detectors and the health score dropped it, and the detectors' "measured"
 * flag only asked whether a driver sample existed. So with every channel at the
 * driver's "no signal detected" stand-in the screens showed `-128 dBm
 * (measured)`, the health score used -95, and weak-signal called its -95
 * fallback measured. These tests feed the SAME channels to every consumer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noiseReading, medianNoiseFloor, NOISE_FLOOR_MIN_DBM, DEFAULT_NOISE_FLOOR } from '../src/zwave/health';
import { computeInterference } from '../src/zwave/interference';
import { createTuiDataProvider } from '../src/telnet/dataProvider';
import type { ControllerSnapshot } from '../src/types';

test('noiseReading: finite, negative, and above -120 dBm (v0.75.2)', () => {
  assert.equal(NOISE_FLOOR_MIN_DBM, -120);
  for (const v of [-104, -119.9, -0.5, -60]) assert.equal(noiseReading(v), v, `${v} is a reading`);
  for (const v of [-120, -128, -125, 0, 0.5, 126, 127, Number.NaN, Number.NEGATIVE_INFINITY, null, undefined]) {
    assert.equal(noiseReading(v as number | null | undefined), null, `${v} is not a reading`);
  }
});

test('medianNoiseFloor: the median of the readings in the leading run of channels (v0.75.2)', () => {
  assert.equal(medianNoiseFloor([-104, -104, -101, -93]), -102.5);
  assert.equal(medianNoiseFloor([-125, -104, -101, -93]), -101, '"no signal detected" stand-ins are not readings');
  assert.equal(medianNoiseFloor([0, -104, null, null]), -104, 'nor is the 0 dBm "no value yet" seed');
  assert.equal(medianNoiseFloor([-128, -128, -128, -128]), null, 'no reading: no floor');
  assert.equal(medianNoiseFloor([-103, null, -90]), -103, 'a null ends the leading run');
  assert.equal(medianNoiseFloor([]), null);
});

test('medianNoiseFloor: a channel 2 that repeats channel 1 is one reading, counted once (v0.80.3)', () => {
  // The 12-01→12-04 archive: channel 2 equalled channel 1 in every one of 240
  // controller samples, and 100 of them read "clean" only because of it.
  assert.equal(medianNoiseFloor([-90, -102, -102, -94]), -94, 'the median of the three channels, not of four');
  const band = (channels: number[]) => computeInterference({
    now: 0, bgChannels: channels, controllerSamples: [], controllerCoarse: [], coarseByNode: new Map(), symptoms: [],
  }).noise.band;
  assert.equal(band([-90, -102, -102, -94]), 'elevated', 'one channel 12 dB up is not hidden behind the copy');
  assert.equal(medianNoiseFloor([-103, -101, -101]), -102, 'without a long-range channel too');
  assert.equal(medianNoiseFloor([-104, -104, -101, -93]), -102.5, 'channels 0 and 1 reading the same are two readings');
  assert.equal(medianNoiseFloor([-104, -100, -104, -94]), -102, 'and so are channels 0 and 2');
  assert.equal(medianNoiseFloor([-90, -102, -98, -94]), -96, 'a channel 2 of its own counts');
  assert.equal(medianNoiseFloor([-128, -128, -128, -95]), -95, 'a copied stand-in is still no reading');
});

const CASES: { name: string; channels: (number | null)[] }[] = [
  { name: 'live floor', channels: [-104, -104, -101, -93] },
  { name: 'one channel at "no signal detected"', channels: [-125, -104, -101, -93] },
  { name: 'every channel at "no signal detected"', channels: [-128, -128, -128, -128] },
  { name: 'a "no value yet" seed in front', channels: [0, -104, null, null] },
  { name: 'every channel at the seed', channels: [0, 0, null, null] },
];

function providerFloor(channels: (number | null)[]): { floor: number; measured: boolean } {
  // The controller snapshot carries the leading run (zwaveData.leadingRun).
  const run: number[] = [];
  for (const ch of channels) { if (ch == null) break; run.push(ch); }
  const { provider, stop } = createTuiDataProvider({
    zwaveData: { snapshot: () => [], controller: () => ({ backgroundRSSI: run } as unknown as ControllerSnapshot), events: () => [] } as never,
    refreshMs: 60_000, routePollMs: 60_000, log: () => {},
  });
  try { return { floor: provider.noiseFloor(), measured: provider.hasRealNoise() }; } finally { stop(); }
}

test('the screens, Interference and the shared rule agree on the floor AND on whether it is measured (v0.75.2)', () => {
  for (const { name, channels } of CASES) {
    const m = medianNoiseFloor(channels);
    const p = providerFloor(channels);
    assert.equal(p.measured, m != null, `${name}: "measured" means the floor came from a reading`);
    assert.equal(p.floor, m ?? DEFAULT_NOISE_FLOOR, `${name}: the screens' floor`);
    const iv = computeInterference({
      now: 0, bgChannels: channels, controllerSamples: [], controllerCoarse: [], coarseByNode: new Map(), symptoms: [],
    });
    assert.equal(iv.noise.floor, m, `${name}: Interference's floor`);
    assert.equal(iv.noise.real, m != null, `${name}: Interference's "real"`);
  }
});

test('every floor in the add-on is computed by the one rule — none re-implements it (v0.75.2)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = (p: string): string => readFileSync(resolve(here, '../src', p), 'utf8');
  // One pin per call SITE, anchored at the start of its line. dataProvider.ts
  // calls the rule twice, so one /medianNoiseFloor\(/ per file stayed green
  // with either call replaced by a copy of the rule.
  const SITES: { file: string; site: RegExp; what: string }[] = [
    { file: 'telnet/dataProvider.ts', site: /^ *return medianNoiseFloor\(controller\?\.backgroundRSSI \?\? \[\]\)/m, what: "the screens' floor" },
    { file: 'telnet/dataProvider.ts', site: /^ *cachedHasNoise = medianNoiseFloor\(controller\?\.backgroundRSSI \?\? \[\]\)/m, what: 'the screens\' "measured" tag' },
    { file: 'zwave/symptoms.ts', site: /^ *const m = medianNoiseFloor\(input\.controller\?\.backgroundRSSI \?\? \[\]\)/m, what: "the detectors' floor" },
    { file: 'zwave/interference.ts', site: /^ *return channels \? medianNoiseFloor\(channels\) : null;/m, what: "Interference's floor" },
    { file: 'zwave/evidenceStore.ts', site: /^ *return medianNoiseFloor\(chs\);/m, what: "the evidence store's per-sample floor" },
  ];
  for (const { file, site, what } of SITES) {
    assert.match(src(file), site, `${file}: ${what} comes from medianNoiseFloor`);
  }
  assert.match(src('zwave/health.ts'), /const nf = noiseReading\(noiseFloor\) \?\? DEFAULT_NOISE_FLOOR;/, 'the health score validates its floor by the same rule');
  const code = (t: string): string => t.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.doesNotMatch(code(src('zwave/symptoms.ts')), /hasRealNoise/, 'the detectors read "measured" from the floor, not from whether a sample exists');
  assert.doesNotMatch(code(src('zwave/zwaveData.ts')), /hasRealNoise:/, 'and the data layer no longer supplies a second answer');
  // v0.79.5 removed the coarse field when no detector read it; v0.82.0 gave it
  // back to ONE detector, missed-replies, whose 24 h window is all it reads.
  assert.equal((code(src('zwave/symptoms.ts')).match(/\binput\.coarse\b/g) ?? []).length, 1, 'only missed-replies reads the coarse tier (v0.82.0)');
  // Handed over as the store's own array through coarseOf: evidenceCoarse
  // copies a node's 14-day ring, which per node per tick is waste (review: the
  // old pin banned the non-copying form and let the copy through).
  assert.match(code(src('zwave/zwaveData.ts')), /\n {8}coarse: \(id\) => this\.coarseOf\(id\),\n/, 'the detector reads the coarse tier through coarseOf');
  assert.match(code(src('zwave/zwaveData.ts')), /private coarseOf\(nodeId: number\): readonly CoarseBucket\[\] \{\n {4}return this\.evidenceStore\?\.coarseForNode\(nodeId\) \?\? \[\];/, 'coarseOf hands over the store\'s array, not a copy');
});
