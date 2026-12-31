import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildStates, startHaStates, failureReason, conclusionsReady, healthConclusions, ENTITY_DEGRADED, ENTITY_SUMMONS, ENTITY_ENGINE, ENTITY_ROUTE_FAILURES, ENTITY_RECOMMENDATION, ROUTE_FAIL_WINDOW_MS } from '../src/haStates';
import type { DataProvider, Symptom } from '../src/types';
import { raisedMissedReplies } from './_missedReplies';

const AP = (over: Record<string, unknown> = {}) => ({
  lastTickMs: 1, suppressed: 'none', listening: 35, deadListening: 0, capabilityUnknown: 0,
  staleDue: 0, stalestMs: null, verifyOwed: 0,
  config: { enabled: true, writeActions: true, afterMs: 1, maxAttempts: 3, staleMs: 1 },
  nodes: [], ...over,
});

// `...over` is load-bearing: the first draft omitted it, so every fixture was a
// warn symptom and the CRITICAL test passed while asserting nothing.
const sym = (over: Partial<Symptom> = {}): Symptom =>
  ({ kind: 'dead-flap', nodeId: 7, severity: 'warn', since: 1, narrative: 'x', basis: 'measured', members: [], ...over } as never);

const data = (over: Partial<DataProvider> = {}): DataProvider => ({
  ready: () => true,
  symptoms: () => [],
  engineStatus: () => ({ enabled: true, ready: 3, total: 38, timeoutReady: 38, timeoutWindowBlind: 0, rttReady: 22, rttCeiling: 0, rssiReady: 22, band: 0, bands: 6 }),
  autoPingState: () => AP() as never,
  autonomyPause: () => null,
  sleeperWatches: () => [],
  autonomyPauseOverdue: () => false,
  nodeById: () => undefined,
  efficacyFor: () => null,
  ...over,
} as never);

const by = (states: ReturnType<typeof buildStates>, id: string) => states.find((s) => s.entity === id)!;

test('a healthy mesh is NOT degraded — an alert that is always on is not an alert', () => {
  // Deliberately not "any symptom exists": a warn-level symptom on one node is
  // the resting state of a real 39-node mesh.
  const syms = [sym(), sym({ nodeId: 9 })];
  assert.ok(syms.every((x) => x.severity === 'warn'), 'fixture guard: these must really be warn-level');
  const s = buildStates(data({ symptoms: () => syms }));
  assert.equal(by(s, ENTITY_DEGRADED).state, 'off', 'two warn symptoms are not a page-worthy event');
  assert.equal(by(s, ENTITY_SUMMONS).state, '0');
});

test('a node the ladder GAVE UP on is a summons, and it degrades the mesh', () => {
  // The ladder has spent its whole budget and is asking for a person — the one
  // conclusion this engine makes that is not advisory.
  const s = buildStates(data({
    autoPingState: () => AP({ nodes: [
      { nodeId: 49, gaveUp: true, launchGaveUp: false },
      { nodeId: 7, gaveUp: false, launchGaveUp: false },
    ] }) as never,
  }));
  assert.equal(by(s, ENTITY_SUMMONS).state, '1');
  assert.deepEqual(by(s, ENTITY_SUMMONS).attrs.node_ids, [49], 'and it names WHICH node');
  assert.equal(by(s, ENTITY_DEGRADED).state, 'on');
  assert.match(String(by(s, ENTITY_DEGRADED).attrs.reason), /need a human/);
});

test('a CRITICAL symptom degrades the mesh; a warning does not', () => {
  const crit = buildStates(data({ symptoms: () => [sym({ severity: 'crit' as never })] }));
  assert.equal(by(crit, ENTITY_DEGRADED).state, 'on');
  assert.match(String(by(crit, ENTITY_DEGRADED).attrs.reason), /critical/);
});

test('an engine that CANNOT SEE the mesh degrades it — a monitoring gap is not health', () => {
  // `no-capability-data` means the driver-WS flag dump is dark, so auto-ping's
  // candidate set is empty by construction (v0.52.0). Reporting that as healthy
  // is the exact defect that fix closed, one surface over.
  for (const why of ['storm', 'no-capability-data']) {
    const s = buildStates(data({ autoPingState: () => AP({ suppressed: why }) as never }));
    assert.equal(by(s, ENTITY_DEGRADED).state, 'on', `${why} must degrade`);
    assert.equal(by(s, ENTITY_ENGINE).state, `suppressed:${why}`,
      'and the REASON survives — storm and no-capability-data mean opposite things');
  }
  // A benign suppression does not page anyone.
  const boot = buildStates(data({ autoPingState: () => AP({ suppressed: 'boot-window' }) as never }));
  assert.equal(by(boot, ENTITY_DEGRADED).state, 'off', 'a boot window is not an incident');
});

test('the publisher no-ops without the Supervisor\'s socket, and never throws on a Core restart', async (t) => {
  // Bare dev must never reach the network; and when HA Core restarts every POST
  // fails at once — which must not crash the add-on.
  const fetched = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 200 }));
  for (const socketPath of [undefined, null, '']) {
    const said: string[] = [];
    const noSocket = startHaStates({ writeActions: false, data: data(), socketPath, log: (m) => said.push(m) });
    await noSocket.publishNow();
    noSocket.stop();
    assert.equal(fetched.mock.callCount(), 0, 'no socket ⇒ no network');
    assert.deepEqual(said, [], 'and no failure to report');
  }

  const logs: string[] = [];
  const failing = startHaStates({
    writeActions: false,
    data: data(), log: (m) => logs.push(m),
    fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as never,
  });
  await failing.publishNow();
  await failing.publishNow();
  failing.stop();
  assert.equal(logs.length, 1, 'a repeated failure is latched, not printed every tick');
  assert.match(logs[0], /not reaching HA/);
});

/* ── v0.65.0: a blind engine is a degraded mesh ───────────────────────────── */

test('a statistics feed that has gone SILENT degrades the mesh — the engine is blind (v0.65.0)', () => {
  // The 2026-09-15 audit: a zwave_js config-entry reload orphaned the feeds and
  // this sensor read `off` for 22 h 48 m while every detector starved. An
  // add-on whose evidence has stopped arriving is not a healthy mesh.
  const s = buildStates(data({ lastStatsUpdated: () => Date.now() - 42 * 60_000 } as never));
  assert.equal(by(s, ENTITY_DEGRADED).state, 'on');
  assert.match(String(by(s, ENTITY_DEGRADED).attrs.reason), /statistics feed silent 42m/);
});

test('a feed that is merely quiet for a few minutes does NOT degrade the mesh (v0.65.0)', () => {
  const s = buildStates(data({ lastStatsUpdated: () => Date.now() - 3 * 60_000 } as never));
  assert.equal(by(s, ENTITY_DEGRADED).state, 'off');
});

test('a feed that has never delivered anything is not called silent (v0.65.0)', () => {
  // A fresh start has nothing to have gone quiet — absence of a reading is not
  // a reading of absence.
  const s = buildStates(data({ lastStatsUpdated: () => null } as never));
  assert.equal(by(s, ENTITY_DEGRADED).state, 'off');
  assert.equal(by(s, ENTITY_DEGRADED).attrs.reason, 'none');
});

test('an unchanged healthy mesh still publishes a CHANGED attribute set — the sensor must be able to fail (v0.66.0)', () => {
  // THE defect this pins. HA's `async_set_internal` fast-paths a write whose
  // state and attributes both match what it holds: `last_reported` moves in
  // place, `last_changed`/`last_updated` do not, and that event reaches neither
  // the recorder, nor `subscribe_entities`, nor the REST payload (a cached dict
  // the fast path never invalidates). So a healthy mesh and a DEAD add-on were
  // byte-identical from every surface an automation can reach — the 2026-09-17
  // log review found this entity `off` with last_updated frozen two days, across
  // a full add-on restart. The publisher has to move something itself.
  const healthy = data();
  const a = by(buildStates(healthy, 1_760_000_000_000), ENTITY_DEGRADED);
  const b = by(buildStates(healthy, 1_760_000_000_000 + 61_000), ENTITY_DEGRADED);
  assert.equal(a.state, b.state, 'fixture guard: the mesh itself must be unchanged between the two');
  assert.equal(a.attrs.reason, b.attrs.reason, 'fixture guard: …and its reason unchanged too');
  assert.notDeepEqual(a.attrs, b.attrs,
    'a minute apart on an unchanged mesh must still differ, or HA files it as no-change and the entity goes mute');
});

test('the heartbeat is QUANTIZED to the minute, so it cannot flood the recorder (v0.66.0)', () => {
  // The recorder writes a row per change. At the 30 s publish cadence an
  // unquantized stamp books 2 880 rows a day on a Raspberry Pi to carry a
  // freshness signal nothing reads faster than the 10-minute dead-feed
  // watchdog. Quantizing is what makes the heartbeat affordable, so it is a
  // property, not an implementation detail.
  const healthy = data();
  const base = 1_760_000_000_000;
  const at = (ms: number) => String(by(buildStates(healthy, ms), ENTITY_DEGRADED).attrs.published_at);
  assert.match(at(base), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/, 'a whole minute, in ISO 8601');
  assert.equal(at(base + 1_000), at(base + 29_000),
    'two publishes inside the same minute must be identical — that is the whole saving');
  assert.notEqual(at(base), at(base + 61_000), '…and it must still move once the minute turns');
});

test('the heartbeat reports the PUBLISHER, not the mesh — it moves even while degraded (v0.66.0)', () => {
  // A heartbeat that only ran while healthy would go quiet at exactly the
  // moment the operator needs to know the add-on is still the one saying so.
  const sick = data({ lastStatsUpdated: () => 1_760_000_000_000 - 42 * 60_000 } as never);
  const a = by(buildStates(sick, 1_760_000_000_000), ENTITY_DEGRADED);
  const b = by(buildStates(sick, 1_760_000_000_000 + 61_000), ENTITY_DEGRADED);
  assert.equal(a.state, 'on', 'fixture guard: this fixture must really be degraded');
  // ONE clock per publish: the silence in the reason and the heartbeat beside it
  // are measured from the same instant, or the two disagree on the same entity.
  assert.match(String(a.attrs.reason), /statistics feed silent 42m/, 'the silence is measured against the injected clock');
  assert.notEqual(a.attrs.published_at, b.attrs.published_at, 'the heartbeat does not stop when the mesh is sick');
});

test('a publish failure is logged at WARN — the one line that must outlive log_level: warning (v0.66.1)', async () => {
  // The add-on logger is a callable with `.warn` hung off it, and this module
  // typed its sink as a bare function — so the severity was dropped and the
  // line went out at info. `log_level: warning` is exactly what an operator
  // sets to quiet a chatty add-on, and it filtered out the only notice that
  // the engine's conclusions had stopped reaching HA. Three real failures in
  // the 24 h after v0.66.0 shipped were invisible at that level.
  const plain: string[] = [], warned: string[] = [];
  const log = Object.assign((m: string) => plain.push(m), { warn: (m: string) => warned.push(m) });
  const h = startHaStates({
    writeActions: false,
    data: data(), log, intervalMs: 1_000_000,
    fetchImpl: (async () => ({ ok: false, status: 502 })) as never,
  });
  await h.publishNow();
  h.stop();
  assert.equal(warned.length, 1, `the failure must reach warn, got plain=${plain.length} warn=${warned.length}`);
  assert.match(warned[0], /publish failed \(HTTP 502\)/);
  assert.equal(plain.length, 0, 'and it must NOT also go out at info — one failure is one line');
});

test('a bare log function still works — the warn sink is optional (v0.66.1)', async () => {
  // Tests and bare dev pass a plain function; it must be called exactly as before.
  const plain: string[] = [];
  const h = startHaStates({
    writeActions: false,
    data: data(), log: (m: string) => plain.push(m), intervalMs: 1_000_000,
    fetchImpl: (async () => ({ ok: false, status: 400 })) as never,
  });
  await h.publishNow();
  h.stop();
  assert.equal(plain.length, 1, 'a sink without .warn is still called');
  assert.match(plain[0], /publish failed \(HTTP 400\)/);
});

test('the engine sensor publishes how many nodes are UNMEASURED (v0.67.0)', () => {
  // A skipped timeout window read as clear. detectors_ready said 38/38 while
  // three detectors were silently skipping quiet nodes.
  const s = buildStates(data({ engineStatus: () => ({ enabled: true, ready: 35, total: 38,
    timeoutReady: 35, timeoutWindowBlind: 7, rttReady: 20, rttCeiling: 0, rssiReady: 20, band: 0, bands: 6 }) } as never));
  assert.equal(by(s, ENTITY_ENGINE).attrs.detectors_unmeasured, 7,
    'the unmeasured count reaches HA, or a quiet node reads as a healthy one');
});

test('the engine sensor publishes how many nodes the RTT ceiling alone judges (v0.79.0)', () => {
  // rtt_ready counts graduated bands only. Without this, 10 of 38 read as "the
  // rest are blind" while most of them are held to the ceiling.
  const s = buildStates(data({ engineStatus: () => ({ enabled: true, ready: 38, total: 38,
    timeoutReady: 38, timeoutWindowBlind: 0, rttReady: 10, rttCeiling: 25, rssiReady: 10, band: 0, bands: 6 }) } as never));
  assert.equal(by(s, ENTITY_ENGINE).attrs.rtt_ready, 10);
  assert.equal(by(s, ENTITY_ENGINE).attrs.rtt_ceiling_only, 25);
});

test('one entity HA rejects does not stop the other three publishing (v0.68.0)', async () => {
  // The loop used to `return` on the first failure, so a 400 on one payload
  // silently muted every conclusion behind it for as long as it kept failing.
  const posted: string[] = [];
  const h = startHaStates({
    writeActions: false,
    data: data(), log: () => {}, intervalMs: 1_000_000,
    fetchImpl: (async (url: string) => {
      posted.push(url);
      return url.endsWith(ENTITY_DEGRADED) ? { ok: false, status: 400 } : { ok: true, status: 200 };
    }) as never,
  });
  await h.publishNow();
  h.stop();
  assert.ok(posted[0].endsWith(ENTITY_DEGRADED), 'fixture guard: the rejected entity is the FIRST one published');
  assert.equal(posted.length, buildStates(data()).length, `every entity must still be attempted, got ${posted.length}`);
});

test('a steady outage logs once — the latch is the message, not the count beside it (v0.68.0)', async () => {
  // A count that wobbles between ticks would defeat a latch keyed on it and
  // re-log the same outage every 30 s.
  let tick = 0;
  const warned: string[] = [];
  const log = Object.assign(() => {}, { warn: (m: string) => warned.push(m) });
  const h = startHaStates({
    writeActions: false,
    data: data(), log, intervalMs: 1_000_000,
    fetchImpl: (async (url: string) =>
      // tick 1 fails all four; tick 2 fails only the first — same cause, new count
      (tick === 1 || url.endsWith(ENTITY_DEGRADED)) ? { ok: false, status: 502 } : { ok: true, status: 200 }) as never,
  });
  tick = 1; await h.publishNow();
  tick = 2; await h.publishNow();
  h.stop();
  assert.equal(warned.length, 1, `one outage, one line: ${JSON.stringify(warned)}`);
  assert.match(warned[0], /for \d+ of \d+ entities/, 'and the line says how much of the publish failed');
});

test('a publish requested mid-tick joins that tick instead of doubling it (v0.68.0)', async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const h = startHaStates({
    writeActions: false,
    data: data(), log: () => {}, intervalMs: 1_000_000,
    fetchImpl: (async () => { calls += 1; await gate; return { ok: true, status: 200 }; }) as never,
  });
  const joined = h.publishNow();                 // arrives while the start-up tick is in flight
  release();
  await joined;
  h.stop();
  assert.equal(calls, buildStates(data()).length, `one tick, not two overlapping ticks: ${calls} posts`);
});


// ── route failures (v0.68.0) ─────────────────────────────────────────────
const NOW = 1_760_000_000_000;
const DAY = 86_400_000;
const rfData = (rings: Record<number, { t: number; between: [number, number] }[]>, over: Partial<DataProvider> = {}) =>
  data({
    nodes: () => [{ nodeId: 1, isController: true }, ...Object.keys(rings).map((id) => ({ nodeId: Number(id), isController: false }))] as never,
    routeFailures: (id: number) => rings[id] ?? [],
    ...over,
  } as never);

test('route failures reach HA as a 7-day tally, ranked by link (v0.68.0)', () => {
  // Recorded and shown on the topology screen since v0.3x, but never published:
  // the richest link-level evidence the engine holds was invisible to HA.
  const d = rfData({
    31: [{ t: NOW - 1 * DAY, between: [3, 31] }, { t: NOW - 2 * DAY, between: [3, 31] }, { t: NOW - 9 * DAY, between: [3, 31] }],
    // [6,16] recorded FIRST, so insertion order disagrees with link order and
    // only a real tie-break puts [5,16] ahead of it.
    16: [{ t: NOW - 3 * DAY + 60_000, between: [6, 16] }, { t: NOW - 3 * DAY, between: [5, 16] }],
  });
  const e = by(buildStates(d, NOW), ENTITY_ROUTE_FAILURES);
  assert.equal(e.state, '4', 'only failures INSIDE the window count — the 9-day-old one is out');
  assert.deepEqual(e.attrs.links, [
    { between: [3, 31], failures: 2 }, { between: [5, 16], failures: 1 }, { between: [6, 16], failures: 1 },
  ], 'ranked by count, ties broken by the link itself — never by recency or iteration order');
  assert.deepEqual(e.attrs.node_ids, [16, 31], 'reporting nodes, sorted');
  assert.equal(e.attrs.last_failure_at, new Date(NOW - 1 * DAY).toISOString(), 'the newest EVENT time, not the tick');
  assert.equal(e.attrs.lower_bound, false);
  assert.ok(ROUTE_FAIL_WINDOW_MS === 7 * DAY, 'the window is a week');
});

test('an unchanged week republishes byte-identically — no recorder churn (v0.68.0)', () => {
  // HA writes a recorder row per attribute change. Anything tick-derived here
  // (an age, a now-stamp) would book a row every 30 s for nothing.
  const d = rfData({ 31: [{ t: NOW - DAY, between: [3, 31] }] });
  const a = by(buildStates(d, NOW), ENTITY_ROUTE_FAILURES);
  const b = by(buildStates(d, NOW + 90_000), ENTITY_ROUTE_FAILURES);
  assert.deepEqual({ s: a.state, ...a.attrs }, { s: b.state, ...b.attrs }, 'nothing about the entity may move with the clock alone');
});

test('a blind feed publishes unknown, never a false zero (v0.68.0)', () => {
  // A dead statistics feed records no route failures, so its 0 is not a reading.
  // A node IS on the roster, so blindness is the ONLY reason left for unknown —
  // with a controller-only roster the boot guard (v0.68.1) would mask it.
  const d = rfData({ 16: [] }, { lastStatsUpdated: () => NOW - 42 * 60_000 } as never);
  assert.equal(by(buildStates(d, NOW), ENTITY_ROUTE_FAILURES).state, 'unknown');
  assert.equal(by(buildStates(rfData({ 16: [] }), NOW), ENTITY_ROUTE_FAILURES).state, '0', 'a healthy feed with no failures IS zero');
});

test('a full ring still inside the window marks the count as a floor (v0.68.0)', () => {
  const full = Array.from({ length: 20 }, (_, i) => ({ t: NOW - (i + 1) * 3_600_000, between: [5, 16] as [number, number] }));
  assert.equal(by(buildStates(rfData({ 16: full }), NOW), ENTITY_ROUTE_FAILURES).attrs.lower_bound, true,
    'twenty entries all inside the week may have evicted older ones in it');
  const old = full.map((f, i) => ({ ...f, t: NOW - (i === 19 ? 10 * DAY : (i + 1) * 3_600_000) }));
  assert.equal(by(buildStates(rfData({ 16: old }), NOW), ENTITY_ROUTE_FAILURES).attrs.lower_bound, false,
    'a full ring whose oldest entry predates the window lost nothing inside it');
});

test('before the roster loads, route failures read unknown — never a boot-time zero (v0.68.1)', () => {
  // v0.68.0 live: the first publish after a restart ran before the first
  // roster poll and sent 0 for ~30 s, then 23 — a false all-clear written into
  // HA history on every restart.
  assert.equal(by(buildStates(rfData({}), NOW), ENTITY_ROUTE_FAILURES).state, 'unknown',
    'a roster holding only the controller has nothing to have counted failures for');
  const empty = data({ nodes: () => [], routeFailures: () => [] } as never);
  assert.equal(by(buildStates(empty, NOW), ENTITY_ROUTE_FAILURES).state, 'unknown', 'an empty roster is not a reading');
  assert.equal(by(buildStates(rfData({ 16: [] }), NOW), ENTITY_ROUTE_FAILURES).state, '0',
    'once a node is on the roster, no failures IS zero');
});

test('a refused publish names the REASON the refusal gave (v0.69.0)', async () => {
  // Three HTTP 400s logged bare; the Supervisor's body said why all along:
  // "System is not ready with state: shutdown" during a host reboot.
  const warned: string[] = [];
  const log = Object.assign(() => {}, { warn: (m: string) => warned.push(m) });
  const h = startHaStates({
    writeActions: false,
    data: data(), log, intervalMs: 1_000_000,
    fetchImpl: (async () => ({ ok: false, status: 400,
      text: async () => JSON.stringify({ result: 'error', message: 'System is not ready with state: shutdown' }) })) as never,
  });
  await h.publishNow();
  h.stop();
  assert.equal(warned.length, 1);
  assert.match(warned[0], /publish failed \(HTTP 400: System is not ready with state: shutdown\)/);
});

test('an odd or empty refusal body never makes a failing publish fail harder (v0.69.0)', async () => {
  assert.equal(await failureReason({}), '', 'no body reader');
  assert.equal(await failureReason({ text: async () => '' }), '', 'empty body');
  assert.equal(await failureReason({ text: async () => { throw new Error('boom'); } }), '', 'a reader that throws');
  assert.equal(await failureReason({ text: async () => '<html>Bad\n  Gateway</html>' }), ': <html>Bad Gateway</html>', 'plain text, whitespace collapsed');
  assert.ok((await failureReason({ text: async () => 'x'.repeat(5_000) })).length <= 162, 'bounded');
});

test('a pause is published on the engine sensor, and does NOT degrade the mesh until it is overdue (v0.72.0)', () => {
  const since = Date.parse('2026-09-23T14:02:00Z');
  const paused = { by: ['tui' as const], since, reason: 'paused from the TUI' };
  const fresh = buildStates(data({ autoPingState: () => AP({ suppressed: 'paused' }) as never, autonomyPause: () => paused }), since + 3_600_000);
  assert.equal(by(fresh, ENTITY_ENGINE).state, 'suppressed:paused');
  assert.deepEqual(by(fresh, ENTITY_ENGINE).attrs.paused_by, ['tui']);
  assert.equal(by(fresh, ENTITY_ENGINE).attrs.paused_since, '2026-09-23T14:02:00.000Z');
  assert.equal(by(fresh, ENTITY_ENGINE).attrs.auto_remediation, 'none-admitted');
  assert.equal(by(fresh, ENTITY_DEGRADED).state, 'off', 'a fresh pause is what the owner asked for');
  const old = buildStates(data({ autoPingState: () => AP({ suppressed: 'paused' }) as never, autonomyPause: () => paused, autonomyPauseOverdue: () => true }), since + 25 * 3_600_000);
  assert.equal(by(old, ENTITY_DEGRADED).state, 'on', 'a pause past 24 h is itself the degraded condition');
  assert.match(String(by(old, ENTITY_DEGRADED).attrs.reason), /automatic writes paused 25h \(by tui\) — nothing checks the mesh/);
  const running = buildStates(data());
  assert.equal(by(running, ENTITY_ENGINE).attrs.paused_by, null);
  assert.equal(by(running, ENTITY_ENGINE).attrs.paused_since, null);
});

test('a pause never hides no-capability-data from the degraded alarm (v0.72.0)', () => {
  // `paused` ranks below storm and no-capability-data in decideAutoPings, so a
  // paused add-on that has gone blind still reports the blindness.
  const s = buildStates(data({ autoPingState: () => AP({ suppressed: 'no-capability-data' }) as never,
    autonomyPause: () => ({ by: ['ha'], since: Date.now(), reason: 'x' }) }));
  assert.equal(by(s, ENTITY_DEGRADED).state, 'on');
});

test('the recommendation is the sixth entity; the other five keep their ids and keys, the engine gaining exactly three (v0.72.0), two more (v0.73.0) and the trial\'s seven (v0.75.0)', () => {
  const s = buildStates(data(), 1_800_000_000_000, { writeActions: true, startedAt: 1_799_999_000_000 });
  assert.deepEqual(s.map((x) => x.entity), [ENTITY_DEGRADED, ENTITY_SUMMONS, 'sensor.zwave_tui_symptoms', ENTITY_ENGINE, ENTITY_ROUTE_FAILURES, ENTITY_RECOMMENDATION]);
  assert.deepEqual(Object.keys(by(s, ENTITY_ENGINE).attrs),
    ['friendly_name', 'detectors_ready', 'detectors_unmeasured', 'detectors_total', 'rtt_ready',
      // v0.79.0: the nodes judged against the fixed RTT ceiling alone.
      'rtt_ceiling_only', 'paused_by', 'paused_since', 'auto_remediation',
      // v0.73.0: the missed-report watch's two counts.
      'sleepers_watched', 'sleepers_total',
      // v0.75.0: the refresh trial's phase and counts.
      'refresh_trial', 'refresh_trial_treated', 'refresh_trial_treated_improved', 'refresh_trial_treated_deaths',
      'refresh_trial_held', 'refresh_trial_held_improved', 'refresh_trial_held_deaths',
      // v0.76.1: the driver log lane.
      'driver_log_level', 's2_lane', 'silence_watchdog']);
  const r = by(s, ENTITY_RECOMMENDATION);
  assert.equal(r.state, 'none');
  assert.equal(r.attrs.automatic, false);
  assert.equal(r.attrs.watching_since, new Date(1_799_999_000_000).toISOString());
  const again = buildStates(data(), 1_800_000_060_000, { writeActions: true, startedAt: 1_799_999_000_000 });
  assert.equal(JSON.stringify(by(again, ENTITY_RECOMMENDATION)), JSON.stringify(r), 'an unchanged recommendation republishes byte-identically');
});

test('an overdue pause degrades the mesh only while it is what stops auto-ping; an active recommendation republishes byte-identically (v0.72.0 review)', () => {
  const since = Date.parse('2026-09-23T14:02:00Z');
  const paused = { by: ['tui' as const], since, reason: 'x' };
  const stopping = buildStates(data({ autoPingState: () => AP({ suppressed: 'paused' }) as never, autonomyPause: () => paused, autonomyPauseOverdue: () => true }), since + 25 * 3_600_000);
  assert.equal(by(stopping, ENTITY_DEGRADED).state, 'on');
  const idle = buildStates(data({ autoPingState: () => AP({ suppressed: 'write-actions-off' }) as never, autonomyPause: () => paused, autonomyPauseOverdue: () => true }), since + 25 * 3_600_000);
  assert.equal(by(idle, ENTITY_DEGRADED).state, 'off', 'a pause that changes nothing is not an alarm');
  const sym = { kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: since, basis: 'measured', evidence: [], narrative: '' } as never;
  const at = since + 2 * 3_600_000;
  const a = buildStates(data({ symptoms: () => [sym] }), at, { writeActions: true, startedAt: since - 1 });
  const b = buildStates(data({ symptoms: () => [sym] }), at + 60_000, { writeActions: true, startedAt: since - 1 });
  assert.notEqual(by(a, ENTITY_RECOMMENDATION).state, 'none', 'fixture guard: a recommendation is raised');
  assert.equal(JSON.stringify(by(b, ENTITY_RECOMMENDATION)), JSON.stringify(by(a, ENTITY_RECOMMENDATION)), 'nothing in it moves per minute');
});

test('the publisher hands the recommendation the master gate it was started with (v0.72.0)', async () => {
  // dead-flap's plan leads with a ping: an `action` with write actions on, and
  // `physical` with them off. Only the gate passed to startHaStates decides it.
  const sym = { kind: 'dead-flap', nodeId: 7, severity: 'crit', sinceMs: Date.now() - 2 * 3_600_000, basis: 'measured', evidence: [], narrative: '' } as never;
  const posted = async (writeActions: boolean): Promise<string> => {
    const bodies: { url: string; body: string }[] = [];
    const h = startHaStates({
      writeActions, data: data({ symptoms: () => [sym],
        nodeById: (id: number) => ({ nodeId: id, name: `Node ${id}`, isListening: true, isLongRange: false, isController: false, status: 'alive', stats: {}, entities: [] }) as never }),
      intervalMs: 1_000_000,
      fetchImpl: (async (url: string, init: { body: string }) => { bodies.push({ url, body: init.body }); return new Response('', { status: 200 }); }) as never,
    });
    await h.publishNow();
    h.stop();
    return JSON.parse(bodies.find((b) => b.url.endsWith(ENTITY_RECOMMENDATION))!.body).state;
  };
  assert.equal(await posted(true), 'action');
  assert.equal(await posted(false), 'physical');
});

test('a transient suppressor above an overdue pause does not clear its alarm (second review)', () => {
  const since = Date.parse('2026-09-23T14:02:00Z');
  const paused = { by: ['ha' as const], since, reason: 'x' };
  for (const sup of ['operator-action', 'rebuilding-routes', 'boot-window', 'none']) {
    const s = buildStates(data({ autoPingState: () => AP({ suppressed: sup }) as never, autonomyPause: () => paused, autonomyPauseOverdue: () => true }), since + 25 * 3_600_000);
    assert.equal(by(s, ENTITY_DEGRADED).state, 'on', sup);
  }
  const off = buildStates(data({ autoPingState: () => null, autonomyPause: () => paused, autonomyPauseOverdue: () => true }), since + 25 * 3_600_000);
  assert.equal(by(off, ENTITY_DEGRADED).state, 'off', 'auto-ping not running: the pause changes nothing');
});

test('a storm names itself in degraded\'s reason even under an overdue pause (third review)', () => {
  const since = Date.parse('2026-09-23T14:02:00Z');
  const s = buildStates(data({ autoPingState: () => AP({ suppressed: 'storm' }) as never, autonomyPause: () => ({ by: ['tui'], since, reason: 'x' }), autonomyPauseOverdue: () => true }), since + 30 * 3_600_000);
  assert.equal(by(s, ENTITY_DEGRADED).state, 'on');
  assert.match(String(by(s, ENTITY_DEGRADED).attrs.reason), /storm/);
});

test('the engine publishes how many sleepers the missed-report watch covers (v0.73.0)', () => {
  const w = (nodeId: number, watched: boolean) =>
    ({ nodeId, watched, reason: watched ? null : 'link-not-live', periodMs: null, source: null, silentMs: null, radioAllowance: false, severity: null }) as never;
  const s = buildStates(data({ sleeperWatches: () => [w(60, true), w(61, true), w(63, false)] }), 1_800_000_000_000, { writeActions: true, startedAt: 1_799_999_000_000 });
  const a = by(s, ENTITY_ENGINE).attrs;
  assert.equal(a.sleepers_watched, 2);
  assert.equal(a.sleepers_total, 3);
});


test('the refresh trial: a phase word and plain counts on the engine; a latch is degraded only while the trial is on (v0.75.0)', () => {
  const tally = (n: number, ok: number, deaths: number) => ({ n, ok, worse: 0, deaths, unscoreable: 0, lost: 0, over: 0 });
  const view = (over: Record<string, unknown> = {}) => ({
    enabled: true, phase: 'running', startedAt: 1, deadlineAt: 2, target: 30,
    treated: tally(4, 2, 1), held: tally(5, 1, 0), latch: null, exclusions: [], open: null, idle: null, verdict: null, decided24h: 1,
    profile: { mains: 35, differs: 3, unknown: 0 }, ...over,
  });
  const s = buildStates(data({ refreshTrial: () => view() as never }), 1_800_000_000_000);
  const a = by(s, ENTITY_ENGINE).attrs;
  assert.deepEqual([a.refresh_trial, a.refresh_trial_treated, a.refresh_trial_treated_improved, a.refresh_trial_treated_deaths, a.refresh_trial_held, a.refresh_trial_held_improved, a.refresh_trial_held_deaths],
    ['running', 4, 2, 1, 5, 1, 0]);
  assert.equal(by(s, ENTITY_DEGRADED).state, 'off');
  const latched = buildStates(data({ refreshTrial: () => view({ latch: { at: 1, reason: 'a second direct kill within 7 days', clear: 'restart-with-option-off' } }) as never }), 1_800_000_000_000);
  assert.equal(by(latched, ENTITY_ENGINE).attrs.refresh_trial, 'latched');
  assert.equal(by(latched, ENTITY_DEGRADED).state, 'on', 'a latch needs the owner');
  assert.match(String(by(latched, ENTITY_DEGRADED).attrs.reason), /refresh trial latched: a second direct kill .* start the add-on with refresh_trial_enabled off/);
  const unreadable = buildStates(data({ refreshTrial: () => view({ latch: { at: 1, reason: 'trial file unreadable (x)', clear: 'move-file-aside' } }) as never }), 1_800_000_000_000);
  assert.match(String(by(unreadable, ENTITY_DEGRADED).attrs.reason), /move \/data\/refresh_trial\.json aside/, 'each latch names its own way out');
  const off = buildStates(data({ refreshTrial: () => view({ enabled: false, latch: { at: 1, reason: 'x', clear: 'move-file-aside' } }) as never }), 1_800_000_000_000);
  assert.equal(by(off, ENTITY_ENGINE).attrs.refresh_trial, 'off');
  assert.equal(by(off, ENTITY_DEGRADED).state, 'off', 'a trial the owner switched off raises nothing');
  assert.equal(by(buildStates(data(), 1_800_000_000_000), ENTITY_ENGINE).attrs.refresh_trial, 'off', 'no trial attached reads off');
  // A latch can sit for days; a storm or a blind add-on must still name itself (v0.75.0 review).
  for (const why of ['storm', 'no-capability-data'] as const) {
    const both = buildStates(data({ autoPingState: () => AP({ suppressed: why }) as never, refreshTrial: () => view({ latch: { at: 1, reason: 'a second direct kill within 7 days', clear: 'restart-with-option-off' } }) as never }), 1_800_000_000_000);
    assert.equal(by(both, ENTITY_DEGRADED).state, 'on');
    assert.match(String(by(both, ENTITY_DEGRADED).attrs.reason), new RegExp(`suppressed:${why}`), `${why} is not hidden by the trial latch`);
  }
});

test('the engine sensor carries the driver log lane: level, S2 lane state, silence watchdog (v0.76.1)', () => {
  const eng = (over: Partial<DataProvider>) => by(buildStates(data(over)), ENTITY_ENGINE).attrs;
  const lw = (o: Partial<{ level: string | null; laneLive: boolean; watchdogArmed: boolean }> = {}) =>
    () => ({ level: 'verbose', laneLive: true, watchdogArmed: true, ...o }) as never;
  // No driver client (an install that opted out): nothing to report.
  assert.deepEqual([eng({}).driver_log_level, eng({}).s2_lane, eng({}).silence_watchdog], [null, 'disabled', null]);
  const live = { driverWsState: () => 'live' as never };
  assert.deepEqual([eng({ ...live, driverLogWatch: lw() }).driver_log_level, eng({ ...live, driverLogWatch: lw() }).s2_lane, eng({ ...live, driverLogWatch: lw() }).silence_watchdog], ['verbose', 'live', 'armed']);
  assert.equal(eng({ ...live, driverLogWatch: lw({ watchdogArmed: false, level: 'info' }) }).silence_watchdog, 'disarmed');
  // Dark: the fault names why; with none it is pending; a link that is not live is down.
  assert.equal(eng({ ...live, driverLogWatch: lw({ laneLive: false }), s2LaneFault: () => 'storm-paused' }).s2_lane, 'storm-paused');
  assert.equal(eng({ ...live, driverLogWatch: lw({ laneLive: false }), s2LaneFault: () => null }).s2_lane, 'pending');
  assert.equal(eng({ driverWsState: () => 'backoff' as never, driverLogWatch: lw() }).s2_lane, 'down');
});

test('nothing is published before the symptom engine has run: a node-down carried across a restart is not raised yet, and degraded would be sent off once (v0.79.3)', async () => {
  let ran = false;
  let posts = 0;
  const eng = { enabled: true, ready: 3, total: 38, timeoutReady: 38, timeoutWindowBlind: 0, rttReady: 22, rttCeiling: 0, rssiReady: 22, band: 0, bands: 6 };
  const pub = startHaStates({
    data: data({ engineStatus: () => ({ ...eng, ran }) }), baseUrl: 'http://x', writeActions: false, intervalMs: 3_600_000,
    fetchImpl: (async () => { posts += 1; return { ok: true } as Response; }) as never,
  });
  try {
    await pub.publishNow();
    assert.equal(posts, 0, 'the engine has not run: nothing is sent');
    ran = true;
    await pub.publishNow();
    assert.ok(posts > 0, 'it has: everything is sent');
  } finally { pub.stop(); }
});

test('nothing is published before the first roster: the engine sensor read "0 of 0" for ~30 s at boot (v0.76.1)', async () => {
  let ready = false;
  let posts = 0;
  const pub = startHaStates({
    data: data({ ready: () => ready }), baseUrl: 'http://x', writeActions: false, intervalMs: 3_600_000,
    fetchImpl: (async () => { posts += 1; return { ok: true } as Response; }) as never,
  });
  try {
    await pub.publishNow();
    assert.equal(posts, 0, 'not ready: nothing is sent');
    ready = true;
    await pub.publishNow();
    assert.ok(posts > 0, 'ready: everything is sent');
  } finally { pub.stop(); }
});

test('/api/health waits for the publisher\'s gate: before the engine has run, degraded is null and the engine half empty — not off, and not on either (v0.79.5)', () => {
  const eng = { enabled: true, ready: 3, total: 38, timeoutReady: 38, timeoutWindowBlind: 0, rttReady: 22, rttCeiling: 0, rssiReady: 22, band: 0, bands: 6 };
  let ran = false;
  let syms: Symptom[] = [];
  let ready = false;
  const d = data({ ready: () => ready, engineStatus: () => ({ ...eng, ran }), symptoms: () => syms });
  const bo = { writeActions: false, startedAt: 0 };
  assert.deepEqual(healthConclusions(d, 1e12, bo), { conclusionsReady: false, degraded: null, degradedReason: 'not judged yet — waiting for the first roster and engine tick', engine: {} });
  // The roster in, the tick still to come: the reason names only that (v0.82.0 review).
  ready = true;
  assert.deepEqual(healthConclusions(d, 1e12, bo), { conclusionsReady: false, degraded: null, degradedReason: 'not judged yet — waiting for the engine\'s first tick', engine: {} });
  syms = [sym({ severity: 'crit' })];
  assert.equal(healthConclusions(d, 1e12, bo).degraded, null, 'nothing is judged before the first tick, whatever the list holds');
  ran = true;
  const after = healthConclusions(d, 1e12, bo);
  assert.equal(after.conclusionsReady, true);
  assert.equal(after.degraded, true);
  assert.equal(after.degradedReason, '1 critical symptom(s) (node 7)');
  assert.deepEqual(Object.keys(after.engine).sort(), buildStates(d, 1e12, bo).map((s) => s.entity.split('.')[1]).sort());
  assert.equal(after.engine.zwave_tui_degraded!.state, 'on');
  syms = [];
  assert.equal(healthConclusions(d, 1e12, bo).degraded, false, 'a healthy mesh, once judged');
  assert.equal(healthConclusions(d, 1e12, bo).degradedReason, 'none');
});

test('/api/health and the publisher share one gate: the roster and the first tick, with an absent `ran` read as run (v0.79.5)', async () => {
  const eng = { enabled: true, ready: 3, total: 38, timeoutReady: 38, timeoutWindowBlind: 0, rttReady: 22, rttCeiling: 0, rssiReady: 22, band: 0, bands: 6 };
  const cases: Array<{ ready: boolean; ran: boolean | undefined; want: boolean }> = [
    { ready: false, ran: true, want: false },
    { ready: true, ran: false, want: false },
    { ready: false, ran: false, want: false },
    { ready: true, ran: true, want: true },
    { ready: true, ran: undefined, want: true },
  ];
  for (const c of cases) {
    const d = data({ ready: () => c.ready, engineStatus: () => (c.ran === undefined ? eng : { ...eng, ran: c.ran }) });
    assert.equal(conclusionsReady(d), c.want, JSON.stringify(c));
    assert.equal(healthConclusions(d, 1e12, { writeActions: false, startedAt: 0 }).conclusionsReady, c.want, JSON.stringify(c));
    let posts = 0;
    const pub = startHaStates({
      data: d, baseUrl: 'http://x', writeActions: false, intervalMs: 3_600_000,
      fetchImpl: (async () => { posts += 1; return { ok: true } as Response; }) as never,
    });
    try {
      await pub.publishNow();
    } finally { pub.stop(); }
    assert.equal(posts > 0, c.want, `publisher: ${JSON.stringify(c)}`);
  }
});

// ── v0.80.1: a node-down waits for auto-ping's first revive attempt ─────────
// On the reference mesh one node was flagged Dead by the morning commands and
// revived by the first ladder ping 10 minutes later; node-down's 5-minute dwell
// had set degraded for the 5 to 6 minutes in between, while auto-ping logged
// that no human was needed. The engine judges the hold (nodeDownHold.test.ts);
// buildStates reads its answer, so the publisher and /api/health share it.
const nodeDown = (nodeId = 6): Symptom => sym({ kind: 'node-down' as never, nodeId, severity: 'crit' as never });
const SYMPTOMS = 'sensor.zwave_tui_symptoms';

test('a node-down the engine holds is left out of the degraded alarm and its reason and named in node_down_held; the symptoms sensor still counts it, and /api/health agrees (v0.80.1)', () => {
  const bo = { writeActions: false, startedAt: 0 };
  const d = data({ symptoms: () => [nodeDown()], nodeDownHeld: () => [6] });
  const s = buildStates(d);
  assert.equal(by(s, ENTITY_DEGRADED).state, 'off', 'the alarm waits');
  assert.equal(by(s, ENTITY_DEGRADED).attrs.reason, 'none');
  assert.deepEqual(by(s, ENTITY_DEGRADED).attrs.node_down_held, [6], 'and says which node-down it holds');
  assert.equal(by(s, SYMPTOMS).attrs.critical, 1, 'the symptom count stays truthful');
  assert.equal(healthConclusions(d, 1e12, bo).degraded, false, '/api/health agrees with Home Assistant');
  // Not held, or no hold reported at all: raised as before.
  for (const [label, over] of [['held: none', { nodeDownHeld: () => [] }], ['no hold reported', {}]] as const) {
    const d2 = data({ symptoms: () => [nodeDown()], ...over });
    assert.equal(by(buildStates(d2), ENTITY_DEGRADED).state, 'on', label);
    assert.equal(by(buildStates(d2), ENTITY_DEGRADED).attrs.reason, '1 critical symptom(s) (node 6)', label);
    assert.deepEqual(by(buildStates(d2), ENTITY_DEGRADED).attrs.node_down_held, [], label);
    assert.equal(healthConclusions(d2, 1e12, bo).degraded, true, `${label}: /api/health agrees`);
  }
});

test('the alarm\'s reason names the nodes behind its count: each once, in order, at most eight, none for the whole mesh, none held (v0.82.3)', () => {
  const reason = (over: Partial<DataProvider>) => by(buildStates(data(over)), ENTITY_DEGRADED).attrs.reason;
  const crit = (nodeId: number | null, kind = 'dead-flap') => sym({ kind: kind as never, nodeId, severity: 'crit' as never });
  assert.equal(reason({ symptoms: () => [crit(12), crit(7), crit(12, 'node-down'), sym({ nodeId: 3 })] }), '3 critical symptom(s) (nodes 7, 12)', 'node 3 is only a warning');
  assert.equal(reason({ symptoms: () => [crit(null, 'controller-degraded')] }), '1 critical symptom(s)');
  assert.equal(reason({ symptoms: () => [nodeDown(6), crit(9)], nodeDownHeld: () => [6] }), '1 critical symptom(s) (node 9)', 'the held one is not counted and not named');
  assert.equal(reason({ symptoms: () => Array.from({ length: 10 }, (_, i) => crit(20 - i)) }), '10 critical symptom(s) (nodes 11, 12, 13, 14, 15, 16, 17, 18 and 2 more)');
  assert.equal(reason({ symptoms: () => Array.from({ length: 8 }, (_, i) => crit(11 + i)) }), '8 critical symptom(s) (nodes 11, 12, 13, 14, 15, 16, 17, 18)');
});

test('the hold is node-down\'s alone: another critical kind on the same node raises the alarm, the reason counts only what is not held, and a held id with no node-down holds nothing (v0.80.1)', () => {
  const d = data({
    symptoms: () => [nodeDown(), sym({ kind: 'dead-flap' as never, nodeId: 6, severity: 'crit' as never })],
    nodeDownHeld: () => [6],
  });
  const s = buildStates(d);
  assert.equal(by(s, ENTITY_DEGRADED).state, 'on');
  assert.equal(by(s, ENTITY_DEGRADED).attrs.reason, '1 critical symptom(s) (node 6)', 'the dead-flap, not the held node-down');
  assert.equal(by(s, SYMPTOMS).attrs.critical, 2, 'the symptom count keeps both');
  assert.deepEqual(by(s, ENTITY_DEGRADED).attrs.node_down_held, [6]);
  assert.equal(healthConclusions(d, 1e12, { writeActions: false, startedAt: 0 }).degradedReason, '1 critical symptom(s) (node 6)', '/api/health agrees');
  const gone = buildStates(data({ symptoms: () => [nodeDown(9)], nodeDownHeld: () => [6] }));
  assert.equal(by(gone, ENTITY_DEGRADED).state, 'on', 'node 9\'s node-down is not node 6\'s');
  assert.deepEqual(by(gone, ENTITY_DEGRADED).attrs.node_down_held, []);
});

test('the first full publish after a failure logs the recovery: how long it lasted and how many ticks failed (v0.80.1)', async () => {
  // Only the failure was logged, so a one-minute Core restart and a publisher
  // stuck for hours left the same single WARNING line.
  let clockMs = 0;
  let failing: 'all' | 'one' | null = null;
  const plain: string[] = [], warned: string[] = [];
  const log = Object.assign((m: string) => plain.push(m), { warn: (m: string) => warned.push(m) });
  // Each POST takes a second on this clock, so the line, logged after the
  // recovering tick's POSTs, is measured there and not at the tick's start.
  const h = startHaStates({
    writeActions: false,
    data: data(), log, intervalMs: 1_000_000, clock: () => clockMs,
    fetchImpl: (async (url: string) => {
      const failed = failing === 'all' || (failing === 'one' && url.endsWith(ENTITY_DEGRADED));
      clockMs += 1_000;
      return failed ? { ok: false, status: 502 } : { ok: true, status: 200 };
    }) as never,
  });
  try {
    await h.publishNow();
    assert.deepEqual(plain, [], 'a healthy publish says nothing');
    failing = 'all';
    clockMs = 30_000; await h.publishNow();
    clockMs = 60_000; await h.publishNow();
    failing = 'one';
    clockMs = 90_000; await h.publishNow();
    failing = null;
    clockMs = 117_000; await h.publishNow();
    clockMs = 147_000; await h.publishNow();
  } finally { h.stop(); }
  assert.equal(warned.length, 1, 'fixture guard: one outage, one warning');
  // From the first failed tick's start (30 s) to the line, after the six
  // POSTs of the tick that started at 117 s: 93 s, not the 87 s between the
  // two ticks' starts.
  assert.deepEqual(plain, ['ha-states: publish recovered after 93 s (3 tick(s) failed)'],
    'one line, at info, on the first tick that published every entity — a partly failed tick is a failed tick');
});

test('a missed-replies symptom as the detector publishes it raises no summons and leaves degraded off (v0.82.0)', () => {
  // From a real detector run, not a fixture's severity (review: a 'warn'
  // written here could not catch the detector publishing 'crit').
  const mr = raisedMissedReplies();
  assert.equal(mr.severity, 'warn', 'fixture guard');
  const s = buildStates(data({ symptoms: () => [mr] }));
  assert.equal(by(s, ENTITY_DEGRADED).state, 'off');
  assert.equal(by(s, ENTITY_SUMMONS).state, '0');
});
