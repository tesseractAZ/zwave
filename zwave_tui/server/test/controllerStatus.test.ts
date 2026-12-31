import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ControllerStatusLog, parseControllerStatus, CTRL_LOG_SPACING_MS, CTRL_TELL_MS } from '../src/zwave/controllerStatus';

/* ── The controller's own troubles as log lines (v0.82.3) ─────────────────── */

const T = Date.parse('2026-01-02T03:04:05.000Z');
const text = (l: { text: string }[]) => l.map((x) => x.text);

test('the driver\'s three statuses are read, and nothing else (v0.82.3)', () => {
  assert.deepEqual([0, 1, 2].map(parseControllerStatus), ['ready', 'unresponsive', 'jammed']);
  assert.deepEqual([3, -1, '2', null, undefined, {}].map(parseControllerStatus), [null, null, null, null, null, null]);
});

test('a spell is one line at its end, with its length and its start (v0.82.3)', () => {
  const s = new ControllerStatusLog();
  assert.deepEqual(s.note('ready', T), [], 'ready with nothing before it is no news');
  assert.deepEqual(s.note('jammed', T), []);
  assert.deepEqual(s.tick(T + 1_000, true), [], 'not told while it is short');
  assert.deepEqual(s.note('jammed', T + 1_100), [], 'the same status again changes nothing');
  assert.deepEqual(s.note('ready', T + 1_200), [{ severity: 'warn', text: 'radio channel jammed for 1.2 s from 03:04:05Z' }]);
  assert.deepEqual(s.note('ready', T + 1_300), []);
  // The other kind has a spacing of its own, and one trouble can follow the other.
  assert.deepEqual(s.note('unresponsive', T + 2_000), []);
  assert.deepEqual(text(s.note('jammed', T + 5_000)), ['not responding for 3.0 s from 03:04:07Z']);
});

test('a spell that goes on is told while it does, then its end (v0.82.3)', () => {
  const s = new ControllerStatusLog();
  s.note('jammed', T);
  assert.deepEqual(s.tick(T + CTRL_TELL_MS - 1, true), []);
  assert.deepEqual(s.tick(T + CTRL_TELL_MS, true), [{ severity: 'warn', text: 'radio channel jammed since 03:04:05Z, 10.0 s so far' }]);
  assert.deepEqual(s.tick(T + 2 * CTRL_TELL_MS, true), [], 'once');
  assert.deepEqual(s.note('ready', T + 150_000), [{ severity: 'info', text: 'radio channel no longer jammed after 3 min' }]);
  const u = new ControllerStatusLog();
  u.note('unresponsive', T);
  u.tick(T + CTRL_TELL_MS, true);
  assert.deepEqual(text(u.note('ready', T + 12_000)), ['responding again after 12.0 s']);
});

test('spells that follow within the spacing are counted, then told together (v0.82.3)', () => {
  const s = new ControllerStatusLog();
  const jam = (at: number, ms: number) => { s.note('jammed', at); return s.note('ready', at + ms); };
  assert.equal(jam(T, 1_000).length, 1);
  assert.deepEqual(jam(T + 60_000, 4_100), []);
  assert.deepEqual(jam(T + 120_000, 2_000), []);
  // A long one inside the spacing is counted too, not told while it goes on.
  s.note('jammed', T + 180_000);
  assert.deepEqual(s.tick(T + 200_000, true), []);
  assert.deepEqual(s.note('ready', T + 180_000 + 1_500), []);
  const last = T + 1_000; // when the first line was written
  assert.deepEqual(s.tick(last + CTRL_LOG_SPACING_MS - 1, true), []);
  assert.deepEqual(s.tick(last + CTRL_LOG_SPACING_MS, true), [{ severity: 'warn', text: 'radio channel jammed 3 more times from 03:05:05Z, 4.1 s at the longest' }]);
  assert.deepEqual(jam(last + CTRL_LOG_SPACING_MS + 1_000, 1_000), [], 'that line starts a spacing of its own');
  assert.deepEqual(text(s.tick(last + CTRL_LOG_SPACING_MS + 3_000, true, true)), ['radio channel jammed 1 more time from 03:14:07Z, 1.0 s at the longest'], 'told at shutdown, before its time');
  assert.deepEqual(s.tick(last + 5 * CTRL_LOG_SPACING_MS, true), [], 'nothing counted, nothing told');
  assert.equal(jam(last + 5 * CTRL_LOG_SPACING_MS, 1_000).length, 1, 'after a quiet spacing the next one is told at once');
});

test('with the driver link down an open spell is dropped: its end cannot be seen (v0.82.3)', () => {
  const s = new ControllerStatusLog();
  s.note('jammed', T);
  assert.deepEqual(s.tick(T + 2_000, false), [], 'never told, so nothing to take back');
  assert.deepEqual(s.note('ready', T + 60_000), [], 'the next dump says ready: no made-up length');
  s.note('jammed', T + 70_000);
  s.tick(T + 70_000 + CTRL_TELL_MS, true);
  assert.deepEqual(s.tick(T + 90_000, false), [{ severity: 'info', text: 'radio channel jammed when the driver link ended, so its end was not seen' }]);
  assert.deepEqual(s.tick(T + 91_000, false), []);
});
