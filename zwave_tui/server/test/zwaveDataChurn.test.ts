/**
 * ZwaveData across reconnect churn — the class-level tests the v0.26
 * assessment found missing (renderHonesty stubs onReady as a no-op, so none of
 * this was provable before): the displayed-lastSeen replay guard, the
 * connection-epoch double-subscribe guard, and the history dirty gate.
 *
 * The fake HaWsClient below is deliberately dumb: canned result per command
 * type, captured event handlers per subscription type so tests push events,
 * and a scriptable onReady so a test can BE the reconnect.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, existsSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createZwaveData, s2WindowKnown, type ZwaveData } from '../src/zwave/zwaveData';
import { bandOf, N_BANDS } from '../src/zwave/baselines';
import type { OutcomeStore } from '../src/zwave/outcomes';
import { NodeStatus, type NodeSnapshot } from '../src/types';
import type { HaWsClient, HaEventHandler, HaSubscription } from '../src/ha/haWsClient';
import { mockServer } from './_driverWsMock';
import { createRefreshTrial, trialHandle } from '../src/zwave/refreshTrial';
import type { WindowMetrics } from '../src/zwave/outcomes';
import { createEvidenceStore, COARSE_BUCKET_MS, type CoarseBucket, type ControllerSample, type EvidenceSample } from '../src/zwave/evidenceStore';
import { renderRemedy } from '../src/telnet/screens/remedy';
import { visLen } from '../src/telnet/ansi';
import { renderDetail } from '../src/telnet/screens/detail';
import { renderEngine } from '../src/telnet/screens/engine';
import { renderController } from '../src/telnet/screens/controller';
import { renderInterference } from '../src/telnet/screens/interference';
import { mockData, mkView, mkNode } from './_logHelpers';
import type { DataProvider, ScreenView, Symptom } from '../src/types';
import { startAutoPing, type AutoPingSnapshot } from '../src/zwave/autoPing';
import { buildZwaveDataSource, createTuiDataProvider } from '../src/telnet/dataProvider';
import { buildStates, healthConclusions, ENTITY_DEGRADED, ENTITY_SUMMONS, ENTITY_SYMPTOMS, ENTITY_RECOMMENDATION } from '../src/haStates';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A running auto-ping's snapshot, every field set (v0.79.9): non-null is what
 *  "a runner exists" means to ZwaveData. A partial one makes the engine pass
 *  throw where it reads `config.staleMs`; 0 is no sweep cadence. */
const runningAutoPing = (): AutoPingSnapshot => ({
  lastTickMs: null, suppressed: 'none', listening: 0, deadListening: 0, capabilityUnknown: 0,
  staleDue: null, stalestMs: null, verifyOwed: null,
  config: { enabled: true, writeActions: true, afterMs: 10 * 60_000, maxAttempts: 3, staleMs: 0 },
  nodes: [],
});
async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  // Not Date.now, which the blink rig holds still: there the wait never ended.
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > ms) throw new Error('waitFor: condition not met in time');
    await sleep(20);
  }
}

const ENTRY = 'entry-1';
const HOME = 3237998081;
/** Lets one test simulate a stick swap / NVM restore — the ONLY thing that
 *  legitimately changes home_id. Reset to null in that test's finally. */
let homeOverride: number | null = null;
/** Set to an error message to make the roster poll fail — a config-entry reload
 *  is the case that matters (v0.65.0). Reset to null in the test's finally. */
let failNetworkStatus: string | null = null;
/** Roster the fake controller reports. Mutable so a test can make a node
 *  LEAVE the network — the eviction path cannot be reached otherwise. */
const NODE7 = { node_id: 7, status: 4, ready: true, is_routing: true, is_secure: false };
let rosterNodes: Array<Record<string, unknown>> = [NODE7];
const DEV_ID = 'dev-7';
/** Override for the entity registry (v0.70.0). null = the default single switch. */
let entityRegistry: Array<Record<string, unknown>> | null = null;
/** More rows for get_states (v0.72.0) — the owner's pause toggle. Reset in finally. */
let extraStates: Array<Record<string, unknown>> = [];
/** The device registry Home Assistant lists, when not node 7's device alone. */
let deviceRegistry: Array<Record<string, unknown>> | null = null;

function cannedResult(cmd: Record<string, unknown>): unknown {
  switch (cmd.type) {
    case 'config_entries/get':
      return [{ entry_id: ENTRY, domain: 'zwave_js', state: 'loaded', title: 'Z-Wave JS' }];
    case 'config/device_registry/list':
      return deviceRegistry ?? [{ id: DEV_ID, identifiers: [['zwave_js', `${HOME}-7`]], name: 'Node Seven', manufacturer: 'T', model: 'M', area_id: null }];
    case 'config/entity_registry/list':
      return entityRegistry ?? [{ entity_id: 'switch.node_seven', device_id: DEV_ID, disabled_by: null, platform: 'zwave_js', original_name: 'Node Seven Switch' }];
    case 'get_states':
      return [{ entity_id: 'switch.node_seven', state: 'on', attributes: {} }, ...extraStates];
    case 'zwave_js/network_status':
      // A zwave_js config-entry reload (driver restart, add-on update,
      // integration reload) fails exactly this call while it is out (v0.65.0).
      if (failNetworkStatus != null) throw new Error(failNetworkStatus);
      // The roster is built from controller.nodes (not the registry) — the
      // registry only enriches names/entities. Status 4 = Alive.
      return {
        client: { server_version: 't' },
        controller: {
          home_id: homeOverride ?? HOME, own_node_id: 1,
          nodes: rosterNodes,
        },
      };
    default:
      return null;
  }
}

interface FakeHa extends HaWsClient {
  /** Captured live event handlers, keyed by a best-guess feed name. */
  handlers: Map<string, HaEventHandler[]>;
  /** Toggleable connection state, so a test can simulate an OUTAGE without a
   *  reconnect (the idempotency sets survive one; ready() must not). */
  isReady: boolean;
  /** Count of subscriptions ever made, by feed name. */
  subCount: Map<string, number>;
  /** Subscriptions currently LIVE (created and not unsubscribed), by feed. */
  live: Map<string, number>;
  /** Fire onReady callbacks — i.e. simulate (re)connection. */
  fireReady(): void;
  /** Delay every unsubscribe by this long (v0.65.0 review). Production releases
   *  a handle with a WS round trip, and a re-arm releases ~77 of them — so the
   *  roster poll and a reconnect can both land INSIDE the release loop. An
   *  instant fake unsubscribe resolves on a microtask and no timer can
   *  interleave with it, which hides that whole class of race from the tests. */
  unsubDelayMs: number;
  /** Gate: when set, subscribe() for this feed parks until released. Holds
   *  EVERY parked resolver — two runs can be parked at once, and the test must
   *  release both (a last-writer-wins slot silently strands run #1, which
   *  would make even an unguarded double-subscribe invisible). */
  gate: { feed: string | null; releases: Array<() => void>; parked: (() => void) | null };
}

function feedNameOf(cmd: Record<string, unknown>): string {
  if (cmd.type === 'subscribe_events') return String(cmd.event_type ?? 'subscribe_events');
  return String(cmd.type);
}

function fakeHa(): FakeHa {
  const readyCbs: Array<() => void> = [];
  const handlers = new Map<string, HaEventHandler[]>();
  const subCount = new Map<string, number>();
  const live = new Map<string, number>();
  const gate: FakeHa['gate'] = { feed: null, releases: [], parked: null };
  const client: FakeHa = {
    handlers, subCount, live, gate,
    isReady: true,
    unsubDelayMs: 0,
    fireReady: () => { for (const cb of [...readyCbs]) cb(); },
    start: () => { /* the test fires ready explicitly */ },
    stop: () => {},
    reconnect: () => { /* a real client would drop + redial; tests fireReady() */ },
    ready: () => client.isReady,
    whenReady: () => Promise.resolve(),
    onReady: (cb: () => void) => { readyCbs.push(cb); },
    lastError: () => null,
    send: async (cmd: Record<string, unknown>) => cannedResult(cmd),
    subscribe: async (cmd: Record<string, unknown>, onEvent: HaEventHandler): Promise<HaSubscription> => {
      const feed = feedNameOf(cmd);
      if (gate.feed === feed) {
        await new Promise<void>((res) => {
          gate.releases.push(res);
          gate.parked?.();
        });
      }
      handlers.set(feed, [...(handlers.get(feed) ?? []), onEvent]);
      subCount.set(feed, (subCount.get(feed) ?? 0) + 1);
      live.set(feed, (live.get(feed) ?? 0) + 1);
      // A released subscription stops DELIVERING, not just counting (v0.65.0
      // review). Decrementing `live` alone made `handlers` a list of every
      // callback ever created, so a test that fires an event through it could
      // not tell a released feed from a live one — and duplicate delivery, the
      // actual cost of a zombie feed, was unmeasurable. Idempotent: a
      // double-release (the supersede path releases its own handle, and the
      // caller's stand-down walks the same list) must not under-count.
      let released = false;
      return {
        subscriptionId: subCount.size,
        unsubscribe: async () => {
          if (released) return;
          released = true;
          if (client.unsubDelayMs > 0) await sleep(client.unsubDelayMs);
          live.set(feed, Math.max(0, (live.get(feed) ?? 0) - 1));
          handlers.set(feed, (handlers.get(feed) ?? []).filter((h) => h !== onEvent));
        },
      };
    },
  } as unknown as FakeHa;
  return client;
}

function statsEvent(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event: {
      source: 'node', event: 'statistics updated', nodeId: 7,
      commands_tx: 10, commands_rx: 9, commands_dropped_tx: 0, commands_dropped_rx: 0,
      timeout_response: 1, rtt: 25, rssi: -62, ...over,
    },
  };
}

function pushStats(ha: FakeHa, ev: Record<string, unknown>): void {
  for (const h of ha.handlers.get('zwave_js/subscribe_node_statistics') ?? []) h(ev as never);
}

/** Set once a boot has failed: the next one waits briefly, so a fault that
 *  breaks every boot fails this file in about a minute, not in twenty. */
let bootFailed = false;

async function bootedZwaveData(ha: FakeHa, extra: Record<string, unknown> = {}): Promise<ZwaveData> {
  const zd = createZwaveData({
    client: ha, entryId: ENTRY, refreshMs: 60_000, routePollMs: 60_000,
    historyPath: null, evidencePath: null, driverWsUrl: null,
    log: () => {}, ...extra,
  } as never);
  zd.start();
  ha.fireReady();
  // The caller has no handle to stop yet: a wait that fails stops it here, or
  // its timers keep the test file running for ever (v0.82.0 review).
  try {
    await waitFor(() => (ha.subCount.get('zwave_js/subscribe_node_statistics') ?? 0) >= 1, bootFailed ? 250 : 5000);
  } catch (err) { bootFailed = true; zd.stop(); throw err; }
  return zd;
}

test('a connect discovers the entry and joins the registries ONCE, though the boot tick and onReady both ask (v0.75.3 log review)', async () => {
  const ha = fakeHa();
  // Every send parks until "authentication", as haWsClient.send does on waitReady.
  let authed!: () => void;
  const auth = new Promise<void>((r) => { authed = r; });
  const calls = new Map<string, number>();
  ha.send = (async (cmd: Record<string, unknown>) => {
    await auth;
    calls.set(String(cmd.type), (calls.get(String(cmd.type)) ?? 0) + 1);
    return cannedResult(cmd);
  }) as typeof ha.send;
  const zd = createZwaveData({
    client: ha, entryId: null, refreshMs: 60_000, routePollMs: 60_000,
    historyPath: null, evidencePath: null, driverWsUrl: null, log: () => {},
  } as never);
  try {
    zd.start();          // the boot tick asks, and parks
    ha.fireReady();      // authentication: onReady asks too
    authed();
    await waitFor(() => (ha.subCount.get('zwave_js/subscribe_node_statistics') ?? 0) >= 1);
    await sleep(50);
    assert.equal(calls.get('config_entries/get'), 1, 'one entry discovery per connect');
    assert.equal(calls.get('config/device_registry/list'), 1, 'one device-registry fetch');
    assert.equal(calls.get('config/entity_registry/list'), 1, 'one entity-registry fetch');
    // A real reconnect still reloads the registry join (an HA restart can rename devices).
    ha.fireReady();
    await waitFor(() => (calls.get('config/device_registry/list') ?? 0) >= 2);
    assert.equal(calls.get('config_entries/get'), 1, 'the entry id is kept across a reconnect');
  } finally { zd.stop(); }
});

test('displayed lastSeen: a subscribe REPLAY (no counter movement) does not fabricate freshness', async () => {
  const ha = fakeHa();
  // Fast poll: snapshot() serves the roster built at the LAST refresh tick, so
  // the assertions below need the loop turning over quickly.
  const zd = await bootedZwaveData(ha, { refreshMs: 80, routePollMs: 160 });
  try {
    // First delivery — no counter cache yet, so NO arrival stamp (the driver's
    // own lastSeen covers boot; "no data yet" beats a fabricated "just now").
    pushStats(ha, statsEvent());
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7 && n.stats.commandsTX === 10));
    const first = zd.snapshot().find((n: NodeSnapshot) => n.nodeId === 7)!.stats.lastSeen;
    assert.equal(first, null, 'first delivery must not stamp arrival time');

    // Real traffic: counters move → stamped.
    pushStats(ha, statsEvent({ commands_tx: 11 }));
    await waitFor(() => zd.snapshot().find((n: NodeSnapshot) => n.nodeId === 7)!.stats.lastSeen != null);
    const stamped = zd.snapshot().find((n: NodeSnapshot) => n.nodeId === 7)!.stats.lastSeen!;

    // Reconnect replay: identical counters redelivered → stamp CARRIED, not
    // refreshed. (Pre-v0.26 this read "seen 0s ago" for all 39 nodes.)
    await sleep(60);
    ha.fireReady(); // reconnect: re-subscribe fires, snapshot replays
    await waitFor(() => (ha.subCount.get('zwave_js/subscribe_node_statistics') ?? 0) >= 2);
    pushStats(ha, statsEvent({ commands_tx: 11 }));
    await sleep(60);
    const after = zd.snapshot().find((n: NodeSnapshot) => n.nodeId === 7)!.stats.lastSeen;
    assert.equal(after, stamped, `replay refreshed lastSeen (${after} vs ${stamped})`);
  } finally {
    zd.stop();
  }
});

test('epoch guard: a subscribe run spanning a reconnect cannot double-subscribe the activity feed', async () => {
  const ha = fakeHa();
  // Park the FIRST run inside the activity subscribe, exactly where a slow HA
  // would hold it while the socket dies.
  ha.gate.feed = 'state_changed';
  const parked = new Promise<void>((res) => { ha.gate.parked = res; });
  const zd = await bootedZwaveData(ha);
  try {
    await parked; // run #1 is now mid-flight inside subscribeActivityEvents
    ha.fireReady(); // the reconnect: run #2 starts under a new epoch
    // Run #2 must also park (same gate) — release both in close succession.
    // Run #2 must also reach and park at the same gate before we release —
    // otherwise it hasn't yet been exposed to the double-subscribe hazard.
    await waitFor(() => ha.gate.releases.length >= 2);
    ha.gate.feed = null; // stop gating future calls
    for (const r of ha.gate.releases.splice(0)) r();
    await sleep(150);
    // THE INVARIANT: exactly ONE LIVE activity feed. Both runs create a
    // subscription (subCount 2 — unavoidable, the second resolves after the
    // reconnect), but the superseded one must be RELEASED. Left live, it costs
    // HA a fanout of every state change in the whole house for the life of the
    // socket, and double-delivers every activity row until the next disconnect.
    assert.equal(ha.subCount.get('state_changed') ?? 0, 2, 'setup: both runs subscribed');
    assert.equal(
      ha.live.get('state_changed') ?? 0, 1,
      'the superseded run left a ZOMBIE activity subscription live beside the new one',
    );
    // ...and the same must hold for the feeds the FIRST epoch guard did not
    // cover: the controller stats feed and every per-node feed. The v0.26
    // review measured ctrl=2 and two duplicates per node here, unreleasable
    // because those subscribe() handles were discarded.
    assert.equal(
      ha.live.get('zwave_js/subscribe_controller_statistics') ?? 0, 1,
      'the controller statistics feed double-subscribed across the reconnect',
    );
    for (const feed of ['zwave_js/subscribe_node_statistics', 'zwave_js/subscribe_node_status']) {
      assert.ok(
        (ha.live.get(feed) ?? 0) <= 1,
        `${feed} has ${ha.live.get(feed)} live subscriptions for one node — duplicated across the reconnect`,
      );
    }
  } finally {
    zd.stop();
  }
});

test('history dirty gate: an unchanged ring is not rewritten on the flush tick', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-hist-'));
  const path = join(dir, 'history.json');
  const ha = fakeHa();
  const zd = await bootedZwaveData(ha, { historyPath: path, historyFlushMs: 80 });
  try {
    // One real sample → dirty → the next tick writes the file.
    pushStats(ha, statsEvent());
    pushStats(ha, statsEvent({ commands_tx: 11 })); // moved ⇒ history sample recorded
    await waitFor(() => existsSync(path), 4000);
    const m1 = statSync(path).mtimeMs;
    // Three idle ticks: nothing new sampled ⇒ the file must not be rewritten.
    await sleep(300);
    const m2 = statSync(path).mtimeMs;
    assert.equal(m2, m1, 'flush rewrote an unchanged history ring (SD-wear regression)');
    // And the gate re-opens on new data.
    pushStats(ha, statsEvent({ commands_tx: 25, rssi: -70 }));
    await waitFor(() => statSync(path).mtimeMs > m1, 4000);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a DARK S2 log lane records UNKNOWN, not a fabricated zero (v0.26 review)', async () => {
  // With no driver_ws_url the lane can never listen, so every sample must
  // carry dS2Resync = null. Recording 0 would let "switched off" read as
  // "no resyncs happened", which is what let a storm-stop mid-episode score
  // an `improved` outcome the action never earned.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-s2-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), driverWsUrl: null,
  });
  try {
    pushStats(ha, statsEvent());
    pushStats(ha, statsEvent({ commands_tx: 11 }));
    await waitFor(() => zd.evidence(7).length >= 1, 5000);
    const samples = zd.evidence(7);
    assert.ok(samples.length >= 1, 'no evidence samples recorded');
    for (const s of samples) {
      assert.equal(s.dS2Resync, null,
        `a sample recorded dS2Resync=${s.dS2Resync} while the S2 lane was never listening`);
    }
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('s2WindowKnown: S2 counts only when the lane was watched since before the window began (v0.76.0)', () => {
  assert.equal(s2WindowKnown(null, 100), false, 'a dark lane');
  assert.equal(s2WindowKnown(100, null), false, 'a first sample has no window start');
  assert.equal(s2WindowKnown(100, 100), true);
  assert.equal(s2WindowKnown(101, 100), false, 'the lane came up inside the window');
  assert.equal(s2WindowKnown(50, 100), true);
});

const s2Line = (nodeId: number) => ({ source: 'driver', event: 'logging', level: 'info', message: 'failed to decode the message, retrying with SPAN extension...', context: { source: 'controller', type: 'node', nodeId, direction: 'none' } });

test('a live S2 lane: a node\'s first sample is UNKNOWN, a watched window counts, and gaps reach the archive callback (v0.76.0)', async (t) => {
  const srv = await mockServer();
  t.after(() => srv.close());
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-s2w-'));
  const gaps: string[] = [];
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), driverWsUrl: srv.url, onDriverLogGap: (g: { kind: string }) => gaps.push(g.kind),
  });
  try {
    await waitFor(() => gaps.includes('subscribed'));
    pushStats(ha, statsEvent());
    pushStats(ha, statsEvent({ commands_tx: 11 }));
    await waitFor(() => zd.evidence(7).length >= 2);
    const e = zd.evidence(7);
    assert.equal(e[0].dS2Resync, null, 'a node\'s first sample has no window start');
    assert.equal(e[1].dS2Resync, 0, 'a window watched from its start counts, and nothing happened');
    for (let i = 0; i < 3; i++) srv.push(s2Line(7));
    await waitFor(() => zd.evidence(7).reduce((a, x) => a + (x.dS2Resync ?? 0), 0) === 3);
  } finally {
    zd.stop();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a node the driver log\'s node filter leaves out records UNKNOWN S2, never 0 (v0.76.0)', async (t) => {
  const srv = await mockServer({ nodeFilter: [6] });
  t.after(() => srv.close());
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-s2f-'));
  const gaps: string[] = [];
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), driverWsUrl: srv.url, onDriverLogGap: (g: { kind: string }) => gaps.push(g.kind),
  });
  try {
    await waitFor(() => gaps.includes('subscribed'));
    pushStats(ha, statsEvent());
    pushStats(ha, statsEvent({ commands_tx: 11 }));
    await waitFor(() => zd.evidence(7).length >= 3);
    for (const x of zd.evidence(7)) assert.equal(x.dS2Resync, null, 'node 7 logs nothing under a filter of [6]');
  } finally {
    zd.stop();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a node-filter change starts a new S2 window, and a stretch below info reads unknown — at the data layer (v0.76.0 review)', async (t) => {
  const srv = await mockServer({ logLevel: 'info' });
  t.after(() => srv.close());
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-s2c-'));
  const gaps: string[] = [];
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), driverWsUrl: srv.url, onDriverLogGap: (g: { kind: string }) => gaps.push(g.kind),
  });
  // Node 7's S2 readings taken after `t` (samples come on their own cadence,
  // so they are picked by time, not by index).
  const after = (t: number, until = Infinity) => zd.evidence(7).filter((x) => x.t > t && x.t < until).map((x) => x.dS2Resync);
  // A change that lands in the same millisecond as a sample starts the next
  // window AT the change, and that window rightly counts; so each change is
  // tried up to three times, and one must break the window: an unknown
  // reading, then a count again.
  const breaks = async (change: (i: number) => Promise<void>): Promise<boolean> => {
    for (let i = 0; i < 3; i++) {
      const t = Date.now();
      await change(i);
      await waitFor(() => after(t).length >= 3);
      const r = after(t);
      const k = r.indexOf(null);
      if (k >= 0 && r.slice(k + 1).includes(0)) return true;
    }
    return false;
  };
  const cfg = (config: Record<string, unknown>) => srv.push({ source: 'driver', event: 'log config updated', config });
  try {
    await waitFor(() => gaps.includes('subscribed'));
    // The data layer hands the real client's lane through (v0.76.1).
    assert.deepEqual(zd.driverLogWatch(), { level: 'info', laneLive: true, watchdogArmed: false });
    pushStats(ha, statsEvent());
    pushStats(ha, statsEvent({ commands_tx: 11 }));
    await waitFor(() => after(0).includes(0));
    // The filter changes: a window that spans it counted lines under the old one.
    assert.ok(await breaks(async (i) => cfg({ level: 'info', nodeFilter: i % 2 ? [6, 7] : [7] })), 'a filter change breaks the S2 window');
    // Below info the retry line is never written: every reading is unknown.
    cfg({ level: 'warn', nodeFilter: [7] });
    await waitFor(() => gaps.filter((g) => g === 'level').length === 1);
    const t2 = Date.now();
    await waitFor(() => after(t2).length >= 3);
    const t3 = Date.now();
    assert.ok(after(t2, t3).every((x) => x === null), `at warn every sample is unknown, never 0: ${after(t2, t3)}`);
    // Back at info: the window that spans the stretch at warn is unknown.
    let levels = 1;
    const level = async (to: string) => {
      const want = ++levels;
      cfg({ level: to, nodeFilter: [7] });
      await waitFor(() => gaps.filter((g) => g === 'level').length === want);
    };
    assert.ok(await breaks(async (i) => {
      if (i > 0) await level('warn');
      await level('info');
    }), 'the return to info breaks the S2 window');
  } finally {
    zd.stop();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── v0.33: ackEvent — the RED-latch release at the data layer ──────────── */

test('ackEvent releases exactly one error latch, refuses non-errors, repeats, and ghosts', async () => {
  const ha = fakeHa();
  const zd = await bootedZwaveData(ha);
  try {
    // Produce one error and one info event through the real path.
    zd.logAction('error', 7, 'boom');
    zd.logAction('info', 7, 'fine');
    const evs = zd.events();
    const err = evs.find((e) => e.severity === 'error' && e.text === 'boom')!;
    const info = evs.find((e) => e.severity === 'info' && e.text === 'fine')!;
    assert.ok(err && info, 'both events must be on the ring');
    assert.equal(err.acked, undefined, 'an error arrives latched (unacked)');

    assert.equal(zd.ackEvent(info.seq), false, 'a non-error has no latch to release');
    assert.equal(info.acked, undefined);

    assert.equal(zd.ackEvent(err.seq), true, 'the first ack releases the latch');
    assert.equal(err.acked, true);
    assert.equal(zd.ackEvent(err.seq), false, 're-acking an acked error is refused');

    assert.equal(zd.ackEvent(999_999_999), false, 'a seq not on the ring is refused');
  } finally {
    zd.stop();
  }
});

test('feed badges go DARK when the socket drops — a subscription is not liveness (v0.35 review)', async () => {
  // statusSubbed/statsSubbedNodes mean "a subscribe call once succeeded" and
  // are cleared only by the NEXT epoch's resubscribe run — through an outage
  // they stay populated. Unguarded, the EVIDENCE badges would glow green for
  // the entire duration of the largest monitoring hole there is, and the
  // MONITORING HOLE line (which needs both feeds down) could never fire.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-cov-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), driverWsUrl: null,
  });
  try {
    pushStats(ha, statsEvent());
    await waitFor(() => zd.evidenceCoverage(7) != null, 5000);
    const up = zd.evidenceCoverage(7)!;
    assert.equal(up.statsFeedLive, true, 'subscribed + socket up = live');

    ha.isReady = false; // the outage: socket down, idempotency sets untouched
    const down = zd.evidenceCoverage(7)!;
    assert.equal(down.statusFeedLive, false, 'status badge must go dark with the socket');
    assert.equal(down.statsFeedLive, false, 'stats badge must go dark with the socket');

    ha.isReady = true; // service restored — same sets, badges return
    const back = zd.evidenceCoverage(7)!;
    assert.equal(back.statsFeedLive, true, 'recovery needs no resubscribe to read live again');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── v0.36: the verification-probe queue ───────────────────────────────────── */

test('drainVerifyRequests hands out ONE node per tick, spaced, and stops after the burst', async () => {
  // Three probes is exactly the verifier's evidence floor; they must land as
  // three separate readings across the window, not three packets in a second.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-verify-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    const q = zd as unknown as { requestVerification: (n: number) => void };
    q.requestVerification(7);
    const t0 = 1_800_000_000_000;
    assert.deepEqual(zd.drainVerifyRequests(t0).map((e) => e.id), [7], 'first probe is due immediately');
    assert.deepEqual(zd.drainVerifyRequests(t0 + 1_000), [], 'the next is spaced, not back-to-back');
    for (let i = 1; i <= 4; i++) {
      assert.deepEqual(zd.drainVerifyRequests(t0 + i * 80_000).map((e) => e.id), [7], `probe ${i + 1} of the burst`);
    }
    assert.deepEqual(zd.drainVerifyRequests(t0 + 5 * 80_000), [],
      'burst exhausted at five — it does not probe forever');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('repeated requests CAP the outstanding budget — a flapping symptom cannot stack bursts', async () => {
  // Top-up is intended: a second boundary (the symptom going absent) genuinely
  // wants a fresh burst for the after-window. What must never happen is
  // ACCUMULATION — a symptom that flaps ten times must not owe thirty probes.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-verify2-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    const q = zd as unknown as { requestVerification: (n: number) => void };
    const t0 = 1_800_000_000_000;
    for (let i = 0; i < 10; i++) q.requestVerification(7); // ten flaps, back to back
    let fired = 0;
    for (let i = 0; i < 40; i++) if (zd.drainVerifyRequests(t0 + i * 80_000).length) fired++;
    assert.equal(fired, 5, `ten requests must still owe ONE burst, not fifty probes — fired ${fired}`);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('with no auto-ping runner no verification probe is booked: nothing would send it, so neither REMEDY nor DETAIL shows a debt (v0.79.9)', async () => {
  // Only the runner drains verifyOwed, and index.ts hands its snapshot over
  // only when it starts one (auto-ping AND write actions on). Both default
  // off, and every episode on a listening node booked a five-probe burst no
  // lane would ever send — which REMEDY called "the score is pending".
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-norunner-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
    const shadow = zd as unknown as { snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void };
    shadow.snapshot = () => listening;
    assert.equal(zd.autoPingState(), null, 'fixture guard: no runner');
    const t0 = 1_800_000_000_000;
    const symptom = { kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
    shadow.updateEpisodes([symptom], t0);
    assert.equal((zd.openEpisodes() ?? []).filter((e) => e.nodeId === 7).length, 1, 'fixture guard: the episode opened');
    assert.equal(zd.verifyOwedFor(7), 0, 'no runner, no debt');
    // The two screens that show a node's debt, over the engine's own answers.
    const live = { ...symptom, sinceMs: Date.now() - 20 * 60_000, narrative: 'Node 7 round trip is above its own normal.' } as Symptom;
    const cov = { firstSeenAt: 2_000, samples: 500, freshSamples: 480, statusFeedLive: true, statsFeedLive: true,
      probesAsked: 40, probesAnswered: 31, probesSelfProven: 9, probesEchoOnly: 20, probesAttribUnknown: 0, probesUnheard: 11,
      probesReadAsked: 0, probesReadAnswered: 0, laneEpoch: 1_000, creditEpoch: 1_000 };
    const data = (): DataProvider => ({
      ...mockData({ nodes: listening }), symptoms: () => [live], evidenceCoverage: () => cov as never,
      probeable: (id: number) => zd.probeable(id), verifyOwedFor: (id: number) => zd.verifyOwedFor(id),
      autoPingState: () => zd.autoPingState(),
    } as DataProvider);
    const strip = (ls: string[]): string => ls.map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
    const remedy = (): string => strip(renderRemedy({ view: mkView({ screen: 'remedy', cols: 160, rows: 40 }), data: data(), visibleNodes: listening, filtering: false, actionsEnabled: true }));
    const detail = (): string => strip(renderDetail({ view: mkView({ screen: 'detail', cols: 140, rows: 80, selected: listening.findIndex((n) => n.nodeId === 7) }), data: data(), visibleNodes: listening, filtering: false, actionsEnabled: true }));
    assert.doesNotMatch(remedy(), /still owed|score is pending/);
    assert.match(remedy(), /○ auto-ping is off — no verification probes are sent/);
    assert.doesNotMatch(detail(), /verification probes? owed/);
    // Control: with a runner the same request is booked, and both screens show it.
    zd.setAutoPingSnapshot(runningAutoPing);
    assert.equal((zd as unknown as { requestVerification: (n: number) => boolean }).requestVerification(7), true);
    assert.equal(zd.verifyOwedFor(7), 5, 'a runner books the burst as before');
    assert.match(remedy(), /5 verification probes still owed — the score is pending, not absent/);
    assert.match(detail(), /5 verification probes owed — episode evidence is not yet confirmed/);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('with no auto-ping runner an episode on a node whose own traffic fills both windows is still scored (v0.79.9)', async () => {
  // Why REMEDY's card of a kind with a recovery metric says "any score must
  // come from the node's other traffic" and not that no score can come: each
  // kind's evidence floor counts readings of its own signal from any traffic,
  // not only probe replies (here rtt-degraded's round trips). A control — it
  // holds before and after the runner guard.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-norunner-chatty-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
    const shadow = zd as unknown as { snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void; evidenceStore: { forNode: (id: number) => unknown[] } };
    shadow.snapshot = () => listening;
    assert.equal(zd.autoPingState(), null, 'fixture guard: no runner');
    const t0 = 1_800_000_000_000;
    // The node's own traffic every 30 s: slow until a minute past the clear, fast after.
    const samples: unknown[] = [];
    for (let t = t0 - 10 * 60_000; t <= t0 + 13 * 60_000; t += 30_000) {
      samples.push({ t, dTx: 1, dTimeout: 0, dDropTx: 0, dRx: 1, dFlaps: 0, dRouteChanges: 0, dS2Resync: null,
        fresh: true, rtt: t <= t0 + 60_000 ? 340 : 30, rssi: -60, rateKbps: 100, routeKey: 'direct', status: NodeStatus.Alive,
        lastSeen: null, isListening: true, isFrequentListening: true });
    }
    const realForNode = shadow.evidenceStore.forNode.bind(shadow.evidenceStore);
    shadow.evidenceStore.forNode = (id: number) => (id === 7 ? samples : realForNode(id));
    const symptom = { kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0 - 5 * 60_000, basis: 'measured', evidence: [], narrative: '' };
    shadow.updateEpisodes([symptom], t0);
    shadow.updateEpisodes([], t0 + 60_000);
    shadow.updateEpisodes([], t0 + 12 * 60_000);
    const closed = zd.events().filter((e) => e.nodeId === 7 && /rtt-degraded closed/.test(e.text)).map((e) => e.text);
    assert.ok(closed.some((t) => /closed improved/.test(t)), `scored with no probe lane at all: ${JSON.stringify(closed)}`);
    assert.equal(zd.unverifiableCount('rtt-degraded'), 0);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('with no engine configured the queue is inert — no probes requested at all', async () => {
  const ha = fakeHa();
  const zd = await bootedZwaveData(ha, { refreshMs: 80, routePollMs: 120, driverWsUrl: null });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    const q = zd as unknown as { requestVerification: (n: number) => void };
    q.requestVerification(7);
    assert.deepEqual(zd.drainVerifyRequests(Date.now()), [],
      'no outcome ledger means nothing to verify — and nothing to write to the mesh for');
  } finally {
    zd.stop();
  }
});

test('a verification burst carries MARGIN over the evidence floor (v0.37.2)', async () => {
  // v0.36 used exactly MIN_OBS (3) on the reasoning that the floor is "no more
  // traffic than required". Measured in production that leaves no room for the
  // ordinary: three readings must all land, be sampled, and carry a non-null
  // RTT inside one 300s window, from a burst already spanning ~240s at the
  // effective 120s tick-rounded spacing. One lost probe — ~2% of probes on this
  // mesh — and the window holds 2 of 3 and fails closed.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-burst-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    const q = zd as unknown as { requestVerification: (n: number) => void };
    q.requestVerification(7);
    const t0 = 1_800_000_000_000;
    let fired = 0;
    for (let i = 0; i < 40; i++) if (zd.drainVerifyRequests(t0 + i * 80_000).length) fired++;
    assert.ok(fired >= 4, `a burst must exceed the 3-reading floor, got ${fired}`);
    assert.equal(fired, 5, 'five: margin for one lost probe plus tick jitter');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a burst SPANS LESS than the window it must fill — the check that was missing twice', async () => {
  // The defect this pins, stated as arithmetic so it survives any later change
  // to the constants: a burst is useless if it takes longer to deliver than the
  // window that measures it. v0.36 chose the count against MIN_OBS and never
  // checked the span against WINDOW_MS; at the then-effective 120s spacing a
  // 5-probe burst ran 480s against a 300s window, so probes 1-2 aged out before
  // 4-5 arrived and the window never held more than two or three readings.
  // Adding probes lengthened the stream without filling the window.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-span-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    const TICK = 60_000, WINDOW = 5 * 60_000;
    const q = zd as unknown as { requestVerification: (n: number) => void };
    q.requestVerification(7);
    const t0 = 1_800_000_000_000;
    const fired: number[] = [];
    for (let i = 0; i < 40; i++) {
      const at = t0 + i * TICK;
      if (zd.drainVerifyRequests(at).some((e) => e.id === 7)) fired.push(at);
    }
    assert.ok(fired.length >= 3, `a burst must clear the evidence floor, got ${fired.length}`);
    const span = fired[fired.length - 1] - fired[0];
    assert.ok(span < WINDOW,
      `the burst spans ${span / 1000}s but the window is ${WINDOW / 1000}s — every probe past the ` +
      `window's edge is one the verdict can never see`);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every contending node STARTS its burst promptly — a delayed burst misses its window', async () => {
  // The invariant one-per-tick breaks, and the one a span check cannot see.
  // Draining one node per tick is FIFO (Map iteration is insertion-ordered), so
  // each burst stays contiguous and tight — but node B's burst does not BEGIN
  // until node A's five probes are done, five minutes later. A confirmation
  // burst is timed to land inside a specific 300s window; starting it five
  // minutes late puts every probe past the window's edge, where the verdict
  // can never see them. Tight but late is exactly as useless as spread out.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-start-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    const TICK = 60_000;
    const q = zd as unknown as { requestVerification: (n: number) => void };
    for (const id of [7, 8, 9, 10]) q.requestVerification(id);
    const t0 = 1_800_000_000_000;
    const firstAt = new Map<number, number>();
    for (let i = 0; i < 40; i++) {
      const at = t0 + i * TICK;
      for (const { id } of zd.drainVerifyRequests(at)) if (!firstAt.has(id)) firstAt.set(id, at);
    }
    assert.equal(firstAt.size, 4, 'all four nodes must get a burst');
    for (const [id, at] of firstAt) {
      const delayTicks = (at - t0) / TICK;
      assert.ok(delayTicks <= 1,
        `node ${id} waited ${delayTicks} ticks to start its burst — a confirmation burst ` +
        'is timed to a specific window, and a late start puts every probe outside it');
    }
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CONTENTION does not stretch a burst past its window', async () => {
  // The other half, and why tightening the spacing alone was not enough:
  // releasing one node per tick globally re-serialises the bursts, so with N
  // nodes owed each one's probes land N ticks apart and the burst outgrows the
  // window again — undoing the fix that had just been applied.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-cont-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    const TICK = 60_000, WINDOW = 5 * 60_000;
    const q = zd as unknown as { requestVerification: (n: number) => void };
    for (const id of [7, 8, 9, 10]) q.requestVerification(id);
    const t0 = 1_800_000_000_000;
    const seen = new Map<number, number[]>();
    for (let i = 0; i < 40; i++) {
      const at = t0 + i * TICK;
      for (const { id } of zd.drainVerifyRequests(at)) {
        seen.set(id, [...(seen.get(id) ?? []), at]);
      }
    }
    for (const [id, times] of seen) {
      assert.ok(times.length >= 3, `node ${id} got only ${times.length} probes`);
      const span = times[times.length - 1] - times[0];
      assert.ok(span < WINDOW,
        `with four nodes competing, node ${id}'s burst spans ${span / 1000}s > ${WINDOW / 1000}s window`);
    }
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an UNPROBEABLE node opens NO episode at all (v0.38.1)', async () => {
  // Supersedes the v0.38 test that asserted the structural counter accrued for
  // this case. The audit showed a sleeping node churning 16 unverifiable
  // episodes in one buffer — every one unscoreable BY CONSTRUCTION, since no
  // lane may probe the device to fill its windows. The fix moved upstream: the
  // episode never opens, so there is nothing to count. The resolve-time flag
  // and its counter remain (pinned at the outcomes-store level) for the one
  // edge they still cover — a node whose isListening flips mid-episode.
  //
  // The fixture's node 7 carries no `is_listening`, which parses to null under
  // the strict-boolean rule, so it is NOT a ping candidate.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-noep-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    assert.notEqual(zd.snapshot().find((n: NodeSnapshot) => n.nodeId === 7)!.isListening, true,
      'fixture precondition: node 7 must be non-listening');

    const priv = zd as unknown as { updateEpisodes: (s: unknown[], now: number) => void };
    const t0 = 1_800_000_000_000;
    const symptom = { kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
    priv.updateEpisodes([symptom], t0);
    priv.updateEpisodes([], t0 + 60_000);
    priv.updateEpisodes([], t0 + 12 * 60_000);

    assert.equal(zd.unverifiableUnprobeableCount('rtt-degraded'), 0,
      'no episode opened, so nothing accrues — the churn is gone at the source');
    assert.equal(zd.unverifiableCount('rtt-degraded'), 0);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a node whose isListening FLIPS mid-episode still resolves as unprobeable (v0.38.1)', async () => {
  // The one case the resolve-time flag still covers now that unprobeable nodes
  // never open episodes: the episode opened while the node was listening, and
  // by resolve time it is not (a re-interview can change capability flags, and
  // a re-included device can come back different). Without this test the
  // caller-side mutant — hardcoding `unprobeable = false` — survives a green
  // suite, and the structural counter silently loses its last live feeder.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-flip-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const real = zd.snapshot();
    const asListening = real.map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
    const asSleeping = real.map((n) => (n.nodeId === 7 ? { ...n, isListening: false } : n));
    const shadow = zd as unknown as { snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void };

    const t0 = 1_800_000_000_000;
    const symptom = { kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
    shadow.snapshot = () => asListening;      // listening at OPEN — the gate admits it
    shadow.updateEpisodes([symptom], t0);
    shadow.snapshot = () => asSleeping;       // capability flipped mid-episode
    shadow.updateEpisodes([], t0 + 60_000);
    shadow.updateEpisodes([], t0 + 12 * 60_000);  // past CONFIRM_MS -> resolve

    assert.equal(zd.unverifiableUnprobeableCount('rtt-degraded'), 1,
      'the flip is judged at RESOLVE, so the closure lands in the structural counter');
    assert.equal(zd.unverifiableCount('rtt-degraded'), 0);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the first-of-burst flag is true EXACTLY once per burst (v0.38.2)', async () => {
  // The label rides this flag; a flag that is always true hides real spacing,
  // and one that is always false hides every boundary — both directions killed.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-first-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    const q = zd as unknown as { requestVerification: (n: number) => void };
    q.requestVerification(7);
    const t0 = 1_800_000_000_000;
    const flags: boolean[] = [];
    for (let i = 0; i < 12; i++) {
      for (const e of zd.drainVerifyRequests(t0 + i * 80_000)) if (e.id === 7) flags.push(e.first);
    }
    assert.equal(flags.length, 5, 'the whole burst drained');
    assert.deepEqual(flags, [true, false, false, false, false],
      'first on probe 1, and ONLY probe 1');

    q.requestVerification(7); // a new boundary → a new burst
    const flags2: boolean[] = [];
    for (let i = 12; i < 24; i++) {
      for (const e of zd.drainVerifyRequests(t0 + i * 80_000)) if (e.id === 7) flags2.push(e.first);
    }
    assert.equal(flags2[0], true, 'the next burst announces itself too');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an ENGINE write lands in the ring as the engine, not as the operator (v0.41)', async () => {
  // Auto-ping routes its log through this sink. Before v0.41 it shared the
  // operator's, so the Log screen attributed every autonomous probe to the
  // human. NOTE: this pins the SINK; the index.ts wiring that points auto-ping
  // at it is not reachable from a test and is guarded only by review.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-prov-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    zd.logEngineAction('info', 7, 'node 7 probed by the ladder');
    zd.logAction('info', 7, 'node 7 pinged by you');
    // The ROUTER is what index.ts actually calls — the seam a pre-release
    // review caught wired wrong, with autonomous probes logging as operator.
    zd.logByOrigin('error', 7, 'routed as engine', 'engine');
    zd.logByOrigin('info', 7, 'routed as you', 'you');
    zd.logByOrigin('info', 7, 'routed by default', undefined);
    const evs = zd.events();
    const eng = evs.find((e) => e.text.includes('by the ladder'));
    const you = evs.find((e) => e.text.includes('by you'));
    assert.equal(eng?.source, 'engine', 'an autonomous write is the engine\'s');
    assert.equal(you?.source, 'you', 'and an operator action is still yours');
    assert.equal(evs.find((e) => e.text === 'routed as engine')?.source, 'engine',
      'the router sends engine-origin lines to the engine sink');
    assert.equal(evs.find((e) => e.text === 'routed as you')?.source, 'you');
    assert.equal(evs.find((e) => e.text === 'routed by default')?.source, 'you',
      'an unmarked caller is the operator — the conservative default');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a node going DEAD mid-episode is marked confounded by the data layer — the ledger cannot see status (v0.40)', async () => {
  // The audited exemplar: rtt-degraded → node death → dead-remediation revival
  // → booked "improved (no action)". The ledger's guard needs the mark, and
  // only this layer owns node status; a deleted call-site line would leave the
  // guard permanently inert with every gate green (the v0.33 class).
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-confound-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const real = zd.snapshot();
    const asAlive = real.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: true } : n));
    const asDead = real.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Dead, isListening: true } : n));
    const shadow = zd as unknown as {
      snapshot: () => NodeSnapshot[];
      updateEpisodes: (s: unknown[], now: number) => void;
      outcomes: { markConfounded: (n: number | null, k: string) => void };
    };
    const marked: Array<[number | null, string]> = [];
    const orig = shadow.outcomes.markConfounded.bind(shadow.outcomes);
    shadow.outcomes.markConfounded = (n, k) => { marked.push([n, k]); orig(n, k); };

    const t0 = 1_800_000_000_000;
    const symptom = { kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
    shadow.snapshot = () => asAlive;
    shadow.updateEpisodes([symptom], t0);          // episode opens, node alive
    assert.equal(marked.length, 0, 'an alive node is never marked');
    // A dead-flap episode on the same node opens too — Dead status is that
    // symptom's own DEFINITION, so it must NEVER be marked (v0.40 review,
    // critical): marking it would starve the dead-flap control arm forever.
    const flapSymptom = { kind: 'dead-flap', nodeId: 7, severity: 'crit', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
    shadow.updateEpisodes([symptom, flapSymptom], t0 + 30_000);
    shadow.snapshot = () => asDead;
    shadow.updateEpisodes([symptom, flapSymptom], t0 + 60_000); // node goes Dead mid-episode
    assert.ok(marked.some(([n, k]) => n === 7 && k === 'rtt-degraded'),
      `the Dead transition must mark the open episode confounded: ${JSON.stringify(marked)}`);
    // The ENGINE screen reads `confirming` to tell "degraded right now" from
    // "recovered, being scored" — and pendingResolve lives HERE, not in the
    // ledger, so the join is this layer's job (v0.41).
    {
      const openNow = zd.openEpisodes();
      assert.ok(openNow != null, 'a configured ledger returns a list, never null');
      const ep7 = openNow.find((e) => e.nodeId === 7 && e.kind === 'rtt-degraded');
      assert.ok(ep7, `the open episode is visible to a screen: ${JSON.stringify(openNow)}`);
      assert.equal(ep7!.confirming, false, 'symptom still live ⇒ not in its confirmation window');
      shadow.updateEpisodes([], t0 + 70_000);          // symptom goes absent
      const after = zd.openEpisodes()?.find((e) => e.nodeId === 7 && e.kind === 'rtt-degraded');
      assert.equal(after?.confirming, true, 'absent symptom ⇒ confirming, joined from pendingResolve');
      shadow.updateEpisodes([symptom], t0 + 80_000);   // and back, for the checks below
    }
    assert.ok(!marked.some(([, k]) => k === 'dead-flap'),
      `dead-flap is its own definition, never a confound: ${JSON.stringify(marked)}`);

    // A Dead excursion that opens and closes BETWEEN two level samples is
    // invisible to the status read, but the event-driven flap counter saw it
    // (v0.40.2). A death is a death whether or not it straddled a boundary.
    marked.length = 0;
    shadow.snapshot = () => asAlive;                       // status reads Alive again
    // Drive the REAL producer: the event-driven accumulator the driver feeds,
    // drained by sampleEvidence into the per-tick carry the guard reads. Setting
    // the carry directly would prove the guard's branch and nothing about the
    // wiring that fills it (the v0.33 dead-path class).
    const priv = zd as unknown as {
      flapAccum: Map<number, number>;
      flapsThisTick: Map<number, number>;
      statsByNode: Map<number, unknown>;
      lastOkAt: number | null;
      sampleEvidence: () => void;
    };
    priv.flapAccum.set(7, 2);
    // The drain skips a node with no cached stats (fabricating zero counters
    // would poison the delta guards), and bails entirely on a stale cache.
    priv.statsByNode.set(7, {
      rtt: 30, rssi: -60, lwr: null, nlwr: null, commandsTX: 10, commandsRX: 10,
      commandsDroppedTX: 0, commandsDroppedRX: 0, timeoutResponse: 0, lastSeen: Date.now(),
    } as never);
    priv.lastOkAt = Date.now();
    priv.sampleEvidence();
    assert.ok(marked.some(([n, k]) => n === 7 && k === 'rtt-degraded'),
      `a sub-tick death must still confound: ${JSON.stringify(marked)}`);
    // …and the carry is consumed, not latched: a later pass with no new flap
    // must not keep confounding every episode on this node forever.
    assert.equal(priv.flapsThisTick.size, 0, 'the per-tick carry is cleared after use');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a refused removeFailed reaches the ledger as refused-misdiagnosis; a transport failure does not (v0.43.1)', async () => {
  // The blanket `if (!ok) return;` made falsePositives structurally 0 forever.
  // Both directions matter: recording every failure would fabricate accusations
  // against detectors, which is the harm the old conservatism protected.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-refusal-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    // An unprobeable node opens NO episode (v0.38.1), so the node must read as
    // a ping candidate for the ledger to have anything to attribute to.
    const real = zd.snapshot();
    const asListening = real.map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
    const shadow = zd as unknown as {
      snapshot: () => NodeSnapshot[];
      updateEpisodes: (s: unknown[], now: number) => void;
    };
    shadow.snapshot = () => asListening;
    const t0 = 1_800_000_000_000;
    const sym = { kind: 'ghost-suspect', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };

    shadow.updateEpisodes([sym], t0);
    // On the episodes' clock, like the refusal below: otherwise the ledger's
    // "opened after the action" rule confounds the episode and this assertion
    // would pass whether or not the transport failure was stopped.
    zd.recordActionOutcome('removeFailed', 7, false, 'transport', 'you', t0 + 1_000);
    shadow.updateEpisodes([], t0 + 60_000);
    shadow.updateEpisodes([], t0 + 12 * 60_000);
    assert.equal(zd.falsePositives('ghost-suspect'), 0,
      'a transport failure must never be held against a detector');

    shadow.updateEpisodes([sym], t0 + 20 * 60_000);
    // On the episodes' clock (v0.72.0): the ledger keeps an episode that opened
    // AFTER the action was sent out of it, so the stamp must be comparable.
    zd.recordActionOutcome('removeFailed', 7, false, 'refused', 'you', t0 + 20 * 60_000 + 1_000);
    shadow.updateEpisodes([], t0 + 21 * 60_000);
    shadow.updateEpisodes([], t0 + 33 * 60_000);
    assert.equal(zd.falsePositives('ghost-suspect'), 1,
      'a driver REFUSAL is the detector being wrong, and the ledger records it');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a refused removeFailed after a ping on the same episode still files refused-misdiagnosis, and ENGINE shows it (v0.79.9)', async () => {
  // First action wins for CREDIT, and a refusal claims none: it is the driver
  // saying the diagnosis was wrong. The ladder pings a Dead mains ghost after its
  // dwell, usually before an operator reaches `x`, and an operator may ping it
  // first: either way the stamp was taken and the refusal dropped without a trace.
  for (const origin of ['you', 'engine'] as const) {
    const ha = fakeHa();
    const dir = mkdtempSync(join(tmpdir(), 'zwtui-refusal-after-'));
    const zd = await bootedZwaveData(ha, {
      refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
      evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
      outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
    });
    try {
      await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
      const asListening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
      const shadow = zd as unknown as { snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void };
      shadow.snapshot = () => asListening;
      const t0 = 1_800_000_000_000;
      const sym = { kind: 'ghost-suspect', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
      shadow.updateEpisodes([sym], t0);
      zd.recordActionOutcome('ping', 7, true, undefined, origin, t0 + 1_000, false);
      zd.recordActionOutcome('removeFailed', 7, false, 'refused', 'you', t0 + 2_000);
      shadow.updateEpisodes([], t0 + 60_000);
      shadow.updateEpisodes([], t0 + 12 * 60_000);
      assert.equal(zd.falsePositives('ghost-suspect'), 1, `${origin} ping first: the refusal still indicts the detector`);
      const engine = renderEngine({
        view: mkView({ screen: 'engine', cols: 80, rows: 60 }),
        data: { ...mockData(), falsePositives: (k: string) => zd.falsePositives(k as never) } as DataProvider,
        visibleNodes: [], filtering: false, actionsEnabled: true,
      }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
      assert.match(engine, /\n {2}ghost-suspect\n {4}○ 1 refused as misdiagnosis\n/, `${origin}: ENGINE's LEARNED block shows it`);
    } finally {
      zd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('a symptom held through a dark lane keeps its episode open and is never logged cleared — through the real engine pass (v0.76.0 review)', async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-held-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const asListening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
    const shadow = zd as unknown as {
      snapshot: () => NodeSnapshot[];
      updateEpisodes: (s: unknown[], now: number) => void;
      runEngine: (now: number) => void;
      symptomState: Map<string, unknown>;
      loggedSymptomKeys: Map<string, unknown>;
    };
    shadow.snapshot = () => asListening;
    const t0 = 1_800_000_000_000;
    shadow.updateEpisodes([{ kind: 's2-desync', nodeId: 7, severity: 'watch', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' }], t0);
    const open = () => zd.openEpisodes()?.some((e) => e.nodeId === 7 && e.kind === 's2-desync') === true;
    assert.ok(open(), 'precondition: the episode opened');
    shadow.loggedSymptomKeys = new Map([['7:s2-desync', { severity: 'watch', nodeId: 7, kind: 's2-desync' }]]);
    // Matured, then held: the lane went dark (every sample is far outside the
    // engine's window here, so the window reads unknown).
    shadow.symptomState.set('7:s2-desync', { since: t0 - 6 * 60_000, lastSeen: t0, hits: 6, held: true });
    for (const m of [1, 6, 12, 20]) shadow.runEngine(t0 + m * 60_000);
    assert.ok(open(), 'held for 20 min, past the 10-min confirmation window: still open');
    assert.ok(!zd.events().some((e) => /s2-desync cleared/.test(e.text)), 'and not logged cleared');
    // A whole window dark, the hold runs out: withdrawn, still not cleared (v0.82.0 review).
    shadow.runEngine(t0 + 31 * 60_000);
    assert.equal(shadow.symptomState.has('7:s2-desync'), false, 'fixture guard: the hold ran out');
    assert.deepEqual(zd.events().filter((e) => /^s2-desync (cleared|withdrawn)/.test(e.text)).map((e) => e.text),
      ['s2-desync withdrawn unjudged — its hold ran out with no verdict']);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── v0.43.1: engineStatus counts three series, not one ────────────────────── */

test('engineStatus counts EACH baseline series from its own store, not from timeouts', async () => {
  // The pre-v0.43.1 predicate was one line — `timeoutNormal(...)?.ready` — and
  // REMEDY rendered it as "every node has a graduated baseline". A fleet whose
  // RSSI series had never graduated read fully learned. Stub the three series
  // apart so a count that is secretly the timeout count cannot hide.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-engstat-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const seen = { timeout: 0, rtt: 0, rssi: 0 };
  const inner = zd as unknown as { baselines: unknown };
  const real = inner.baselines;
  try {
    inner.baselines = {
      timeoutNormal: () => { seen.timeout += 1; return { ready: true }; },
      rttNormal: () => { seen.rtt += 1; return { ready: false }; },
      rssiNormal: () => { seen.rssi += 1; return { ready: false }; },
    };
    const eng = zd.engineStatus();
    assert.ok(eng.total > 0, 'the fixture has scoreable nodes');
    assert.equal(eng.timeoutReady, eng.total, 'timeout series graduated fleet-wide');
    assert.equal(eng.rttReady, 0, 'rtt series is NOT inferred from timeouts');
    assert.equal(eng.rssiReady, 0, 'rssi series is NOT inferred from timeouts');
    assert.equal(eng.ready, eng.timeoutReady, 'the legacy alias still means what it meant');
    assert.equal(seen.rssi, eng.total, 'the rssi store was actually consulted, once per node');
    assert.equal(seen.rtt, eng.total, 'and so was the rtt store');
    assert.equal(eng.bands, N_BANDS, 'the band count is the real one, not a fallback');
    assert.equal(eng.band, bandOf(Date.now()), 'the band NAMED is the band the counts were measured in');
  } finally {
    // Restore here, not after the asserts: a failing assertion used to skip the
    // restore, and `zd.stop()` then threw a TypeError from the stub — which was
    // the only message reported, hiding the real failure.
    inner.baselines = real;
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('engineStatus and rttYardstick hold a node with no RTT normal to the ceiling only where a probe can reach it (v0.79.0)', async () => {
  // One rule — rttYardstick over the same "can a confirmation reach it" test
  // the detector is given — feeds the count, the accessor DETAIL reads and the
  // detector, so the three cannot disagree about who is judged.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-engceil-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const inner = zd as unknown as { baselines: unknown };
  const real = inner.baselines;
  try {
    inner.baselines = {
      timeoutNormal: () => ({ ready: true }),
      rttNormal: () => ({ median: 0, scale: 8, ready: false, days: 0 }),
      rssiNormal: () => ({ ready: false }),
    };
    // The fixture has one end node and no controller. Make the node a sleeper,
    // add a listening twin and a controller for these synchronous asserts (no refresh can replace the roster between
    // them).
    const roster = zd.snapshot();
    const firstEnd = roster.findIndex((n) => !n.isController);
    roster.push({ ...roster[firstEnd], nodeId: 99, isListening: true });
    roster.push({ ...roster[firstEnd], nodeId: 1, isListening: true, isController: true });
    roster[firstEnd] = { ...roster[firstEnd], isListening: false };
    const nodes = roster.filter((n) => !n.isController);
    const listening = nodes.filter((n) => n.isListening === true);
    const other = nodes.filter((n) => n.isListening !== true);
    assert.ok(listening.length > 0 && other.length === 1, `fixture guard: both kinds of node ${JSON.stringify(nodes.map((n) => [n.nodeId, n.isListening]))}`);
    // No auto-ping runner: no probe can reach anyone, so nobody is judged.
    assert.equal(zd.engineStatus().rttCeiling, 0);
    assert.equal(zd.rttYardstick(listening[0].nodeId), null);
    zd.setAutoPingSnapshot(() => ({}) as never);
    const eng = zd.engineStatus();
    assert.equal(eng.rttReady, 0);
    assert.equal(eng.rttCeiling, listening.length, 'every listening node, and only those');
    assert.deepEqual(zd.rttYardstick(listening[0].nodeId), { line: 300, basis: 'ceiling' });
    assert.equal(zd.rttYardstick(other[0].nodeId), null, 'a sleeping or FLiRS node is not held to it');
    // A graduated band is counted as learned, never as ceiling-only.
    inner.baselines = { ...(inner.baselines as object), rttNormal: () => ({ median: 30, scale: 8, ready: true, days: 5 }) };
    assert.equal(zd.engineStatus().rttCeiling, 0);
    assert.equal(zd.engineStatus().rttReady, nodes.length);
    // The controller is never judged on RTT, even with a graduated band to read.
    const ctrl = roster.find((n) => n.isController);
    assert.ok(ctrl, 'fixture guard: the roster has its controller');
    assert.equal(zd.rttYardstick(ctrl.nodeId), null);
    assert.deepEqual(zd.rttYardstick(listening[0].nodeId), { line: 62, basis: 'learned' }, 'fixture guard: an end node is judged');
    // A node the store never folded has a null normal, not an empty band. It is
    // counted and held to the ceiling the same way.
    inner.baselines = { ...(inner.baselines as object), rttNormal: () => null };
    assert.equal(zd.engineStatus().rttCeiling, listening.length, 'a never-folded listening node is counted too');
    assert.deepEqual(zd.rttYardstick(listening[0].nodeId), { line: 300, basis: 'ceiling' });
  } finally {
    inner.baselines = real;
    zd.setAutoPingSnapshot(null);
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the data layer applies the refusal SCOPE it computes, and only to refusals', async () => {
  // Three wiring facts the ledger-level tests cannot see, because they call the
  // store directly and the bug would live in the caller:
  //   1. the computed scope actually reaches recordAction;
  //   2. an action no detector offered indicts nothing at all;
  //   3. SUCCESS attribution stays node-wide — scoping it would starve every
  //      action arm whose kind did not happen to name the action.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-refscope-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    const oc = (zd as unknown as { outcomes: OutcomeStore }).outcomes;
    const W0 = { tx: 100, rx: 100, timeouts: 40, rate: 0.4, samples: 6, freshN: 6, flaps: 0, s2: 0, s2Known: 6,
      routeChanges: 0, routeKnown: 6, rssiMedian: null, rssiN: 0, rttMedian: null, rttN: 0, rateKbpsMin: null };
    const W1 = { ...W0, timeouts: 1, rate: 0.01 };

    // (1) + the scope itself: a refused removeFailed on a node that is BOTH a
    // ghost-suspect and has a degraded return path.
    for (let i = 0; i < 4; i++) {
      const id = 200 + i;
      oc.open(id, 'ghost-suspect', 1000, W0);
      oc.open(id, 'return-path-degraded', 1000, W0);
      zd.recordActionOutcome('removeFailed', id, false, 'refused');
      oc.resolve(id, 'ghost-suspect', Date.now() + 1, W1);
      oc.resolve(id, 'return-path-degraded', Date.now() + 1, W1);
    }
    assert.equal(oc.falsePositives('ghost-suspect'), 4, 'the detector that called it a ghost is indicted');
    assert.equal(oc.falsePositives('return-path-degraded'), 0,
      'the unrelated detector is NOT — the controller said nothing about the return path');

    // (2) an action no plan offers: refusing it indicts no detector anywhere.
    oc.open(300, 'ghost-suspect', 1000, W0);
    zd.recordActionOutcome('ping', 300, false, 'refused');
    oc.resolve(300, 'ghost-suspect', Date.now() + 1, W1);
    assert.equal(oc.falsePositives('ghost-suspect'), 4, 'unchanged — no detector asked for a ping');

    // (3) success stays node-wide.
    oc.open(400, 'chronic-return-path', 1000, W0);
    oc.open(400, 'return-path-degraded', 1000, W0);
    zd.recordActionOutcome('ping', 400, true);
    oc.resolve(400, 'chronic-return-path', Date.now() + 1, W1);
    oc.resolve(400, 'return-path-degraded', Date.now() + 1, W1);
    assert.ok(oc.efficacyFor('chronic-return-path', 'ping').n > 0, 'credited');
    assert.ok(oc.efficacyFor('return-path-degraded', 'ping').n > 0,
      'credited too — a successful action may well have fixed both');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an episode closure reaches the LOG RING, and `worse` lifts to warn (v0.44.0)', async () => {
  // Every verdict the engine ever scored had exactly one sink: container
  // stdout — which the TUI cannot read and no operator sees. The onset of a
  // symptom was already a ring event; its closure is the other half.
  // Driven through the REAL lifecycle, not by calling pushEvent: the severity
  // decision lives in the resolve loop, and a stub proves nothing about it.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-closure-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    // Node 7 is non-listening in the fixture and the v0.38.1 gate admits no
    // episode for an unprobeable node — shadow it listening, as the
    // capability-flip test above does.
    const real = zd.snapshot();
    const asListening = real.map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
    const shadow = zd as unknown as { snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void };
    shadow.snapshot = () => asListening;
    const t0 = 1_800_000_000_000;
    const symptom = { kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0 - 600_000,
      basis: 'measured', evidence: [], narrative: 'n' };
    shadow.updateEpisodes([symptom], t0);            // opens
    shadow.updateEpisodes([], t0 + 60_000);          // goes absent → confirmation window
    shadow.updateEpisodes([], t0 + 12 * 60_000);     // window elapses → resolves
    const closures = zd.events().filter((e) => /closed/.test(e.text));
    assert.ok(closures.length > 0,
      `a closure must reach the ring: ${JSON.stringify(zd.events().slice(0, 6).map((e) => e.text))}`);
    const c0 = closures[0];
    assert.equal(c0.kind, 'symptom', 'same kind as the ONSET event, so the Log pairs them');
    assert.equal(c0.source, 'engine', 'the engine said it — not the network, not the operator');
    assert.match(c0.text, /rtt-degraded closed /, 'and it names the kind and the verdict');
    // Never `error`: the errorsOnly filter is for things that FAILED, and a
    // closure verdict is a measurement.
    assert.notEqual(c0.severity, 'error');
    assert.ok(c0.severity === 'info' || c0.severity === 'warn');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a `worse` closure is logged at WARN — a regression at info is one nobody sees (v0.44.0)', async () => {
  // Driven through the REAL resolve loop by forcing the windows the verdict is
  // computed from: a timeout rate that rises sharply across the episode scores
  // `worse`, and that verdict must lift the ring event's severity.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-worse-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    const real = zd.snapshot();
    const asListening = real.map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
    const W = (timeouts: number) => ({ tx: 100, rx: 100, timeouts, rate: timeouts / 100, samples: 6,
      freshN: 6, flaps: 0, s2: 0, s2Known: 6, routeChanges: 0, routeKnown: 6,
      rssiMedian: null, rssiN: 0, rttMedian: null, rttN: 0, rateKbpsMin: null });
    let degraded = false;
    const shadow = zd as unknown as {
      snapshot: () => NodeSnapshot[];
      updateEpisodes: (s: unknown[], now: number) => void;
      nodeWindow: (id: number | null, now: number) => unknown;
      degradedWindow: (id: number | null, since: number, now: number) => unknown;
    };
    shadow.snapshot = () => asListening;
    // The BEFORE window comes from degradedWindow (captured at open), the AFTER
    // window from nodeWindow (computed at resolve) — both must be driven.
    shadow.degradedWindow = () => W(2);
    // `return-path-degraded` scores on the TIMEOUT rate — the metric this
    // window actually carries. (rtt-degraded scores on RTT and would close
    // `unverifiable` here, which is the ledger correctly refusing to guess.)
    // BEFORE: a healthy 2% timeout rate. AFTER: 60% — unambiguously worse.
    shadow.nodeWindow = () => (degraded ? W(60) : W(2));

    const t0 = 1_800_000_000_000;
    const symptom = { kind: 'return-path-degraded', nodeId: 7, severity: 'warn', sinceMs: t0 - 600_000,
      basis: 'measured', evidence: [], narrative: 'n' };
    shadow.updateEpisodes([symptom], t0);
    degraded = true;
    shadow.updateEpisodes([], t0 + 60_000);
    shadow.updateEpisodes([], t0 + 12 * 60_000);

    const worse = zd.events().find((e) => /closed worse/.test(e.text));
    assert.ok(worse, `a worse closure must reach the ring: ${JSON.stringify(zd.events().map((e) => e.text).slice(0, 6))}`);
    assert.equal(worse.severity, 'warn',
      'a regression logged at info is a regression nobody sees');
    // Still not `error` — the errorsOnly filter is for things that FAILED.
    assert.notEqual(worse.severity, 'error');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('an install with NO outcome ledger reports null, not an empty list (v0.44.0)', async () => {
  // ENGINE has two branches — "no outcome ledger, the learning loop is off" and
  // "no open episodes, the healthy steady state" — and the first was
  // UNREACHABLE: this returned [] for both, so a dead learning loop rendered as
  // a clean bill of health. The distinction survived only in a test mock that
  // omitted the member, which is how optionality hides a dead feature.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-noledger-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    assert.ok(zd.openEpisodes() != null, 'a configured ledger returns a list');
    // Now take the ledger away, exactly as an install with no baselines store has it.
    (zd as unknown as { outcomes: unknown }).outcomes = null;
    assert.equal(zd.openEpisodes(), null,
      'no ledger must be distinguishable from an idle one — they render differently and must');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('in-flight episodes discarded by a mesh-identity change are COUNTED, not dropped silently (v0.44.0)', async () => {
  // A stick swap or NVM restore changes home_id, and every node-id-keyed cache
  // — including the outcome ledger — is wiped, because id 7 on the new network
  // is different hardware. That is correct. What was wrong is that in-flight
  // experiments vanished with nothing on any screen or in the log saying they
  // had ever existed.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-identity-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    // Two open episodes, then the identity flips underneath them.
    const oc = (zd as unknown as { outcomes: OutcomeStore }).outcomes;
    const W0 = { tx: 100, rx: 100, timeouts: 40, rate: 0.4, samples: 6, freshN: 6, flaps: 0, s2: 0,
      s2Known: 6, routeChanges: 0, routeKnown: 6, rssiMedian: null, rssiN: 0, rttMedian: null, rttN: 0, rateKbpsMin: null };
    oc.open(7, 'return-path-degraded', 1000, W0);
    oc.open(8, 'rtt-degraded', 1000, W0);
    assert.equal(oc.openEpisodes().length, 2, 'two experiments in flight');
    // Our read re-routed node 8 of the OLD network (v0.78.0): its stamp would
    // confound an episode the new network's node 8 opens inside the lookback.
    const rerouteAt = (zd as unknown as { measurementRerouteAt: Map<number, number> }).measurementRerouteAt;
    rerouteAt.set(8, Date.now());
    // …and its confirmation cooldown, which would refuse the new node 8's.
    const confirmAt = (zd as unknown as { rttConfirmAt: Map<number, number> }).rttConfirmAt;
    confirmAt.set(8, Date.now());
    // …an owed confirmation about the old node 9's round trip, and an episode
    // dwell start that would make the new node 8's first episode a re-open.
    const priv = zd as unknown as { requestRttConfirms: (s: Map<number, { t: number; raw: number }>, now: number) => void; episodeDwellStart: Map<string, number> };
    zd.setAutoPingSnapshot(() => ({ suppressed: 'none', config: { staleMs: 0 } }) as never);
    confirmAt.delete(9);
    priv.requestRttConfirms(new Map([[9, { t: Date.now(), raw: 300 }]]), Date.now());
    assert.ok(zd.verifyOwedCount() >= 1, 'fixture guard: a confirmation is owed to the old node 9');
    // …and a burst owed to the old node 10 (v0.82.0 review): it serves an
    // episode of the old network, and node 10 of the new one is other hardware.
    (zd as unknown as { requestVerification: (n: number) => boolean }).requestVerification(10);
    assert.equal(zd.verifyOwedFor(10), 5, 'fixture guard: a burst is owed to the old node 10');
    priv.episodeDwellStart.set('8:rtt-degraded', 1000);
    // …and a route change of the old node 8 still held back from the log (v0.80.3).
    const routeLog = (zd as unknown as { routeLog: Map<number, unknown> }).routeLog;
    routeLog.set(8, { at: Date.now(), held: { n: 1, firstAt: Date.now(), lastAt: Date.now(), lwr: null } });

    // Flip the network underneath it, through the real refresh path — the
    // canned controller now reports a different home_id, exactly as a stick
    // swap or NVM restore does.
    homeOverride = HOME + 1;
    await (zd as unknown as { refresh: () => Promise<void> }).refresh();

    const notice = zd.events().find((e) => /in-flight episode/.test(e.text));
    assert.ok(notice, `the loss must be on the record: ${JSON.stringify(zd.events().map((e) => e.text).slice(0, 8))}`);
    assert.match(notice.text, /2 in-flight episodes discarded/, 'and it must say HOW MANY');
    assert.equal(notice.source, 'engine');
    assert.equal(notice.kind, 'system', 'a cache reset is a system event, not a symptom');
    assert.equal(rerouteAt.size, 0, "the old network's reroute stamps go with it");
    assert.equal(confirmAt.size, 0, 'and its confirmation cooldowns');
    assert.equal(zd.verifyOwedCount(), 0, 'and every probe owed to it, a burst as well as a confirmation (v0.82.0 review)');
    assert.equal(zd.drainVerifyRequests().some((d) => d.confirm), false, 'and its owed confirmations');
    assert.equal(priv.episodeDwellStart.size, 0, 'and its episodes\' dwell starts');
    assert.equal(routeLog.size, 0, 'and its route changes held back from the log');
  } finally {
    homeOverride = null;
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a MANUAL ping is registered for judging; an engine one is not double-pended (v0.47.0)', async () => {
  // The engine has owned the primitive for deciding whether a ping was answered
  // since v0.36 and never applied it to the one probe a human actually asked
  // for — `p` reported "sent" and then said nothing, which is the weakest claim
  // on the screen: "sent" is not "answered". An engine ping is already pended
  // by its own lane; pending it again here would double-attribute it.
  //
  // The runner's launch stamp travels with it (v0.64.5). HA's ping button
  // starts the driver's ping and returns, so the answer can beat HA's reply;
  // a probe pended at the hook's own clock then post-dated it and was judged a
  // miss.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-manual-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    const pended: Array<[number, number | undefined]> = [];
    zd.setProbeNotePending((n, sentAt) => pended.push([n, sentAt]));

    zd.recordActionOutcome('ping', 7, true, undefined, 'you', 1_234);
    assert.deepEqual(pended, [[7, 1_234]], 'an operator ping is owed an answer, dated from its launch');

    zd.recordActionOutcome('ping', 8, true, undefined, 'engine', 2_000);
    assert.deepEqual(pended, [[7, 1_234]], 'an engine ping is pended by its OWN lane, never twice');

    // A ping that never left does not owe an answer.
    zd.recordActionOutcome('ping', 9, false, 'transport', 'you');
    assert.deepEqual(pended, [[7, 1_234]], 'a failed send is not an outstanding probe');

    // And no other action is a probe.
    zd.recordActionOutcome('healNode', 10, true, undefined, 'you', 3_000);
    assert.deepEqual(pended, [[7, 1_234]], 'only a ping is a probe');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('baselineHold reports the quarantine the tick computes, and ranks symptomatic first (v0.48.0)', async () => {
  // The engine computed these two sets on every detector pass and stored them
  // NOWHERE, so DETAIL rendered "still learning · 3d so far" for a node whose
  // learning is FROZEN — the baseline is deliberately not folded while a
  // symptom is live or arming, so that day count is not advancing.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-hold-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    const inner = zd as unknown as {
      lastQuarantineSym: Set<number>;
      lastQuarantineArm: Set<number>;
      lastQuarantineHeld: Set<number>;
    };
    // Nothing held: the screen must render nothing rather than claim learning
    // is running when it cannot know.
    inner.lastQuarantineSym = new Set();
    inner.lastQuarantineArm = new Set();
    assert.equal(zd.baselineHold(7), null);

    inner.lastQuarantineArm = new Set([7]);
    assert.equal(zd.baselineHold(7), 'arming');

    inner.lastQuarantineSym = new Set([7]);
    assert.equal(zd.baselineHold(7), 'symptomatic',
      'a live symptom outranks an arming one when BOTH apply — it is the stronger statement');
    // v0.82.0 review: a held-only node (a subset of arming) reads held, and a
    // shown symptom still outranks it: a carried s2-desync is shown while its
    // entry is still flagged held.
    inner.lastQuarantineHeld = new Set([7]);
    assert.equal(zd.baselineHold(7), 'symptomatic', 'shown outranks held');
    inner.lastQuarantineSym = new Set();
    assert.equal(zd.baselineHold(7), 'held', 'held outranks arming');

    assert.equal(zd.baselineHold(999), null, 'a node in neither set is not held');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the engine tick RETAINS the quarantine it builds (v0.48.0)', async () => {
  // Driven through the real detector pass, not by assigning the fields: the
  // defect was that the tick computed these two sets and threw them away.
  // A node the driver has marked Dead past its dwell fires `node-down`, which
  // puts it in the symptomatic set — so a NON-EMPTY result is what proves the
  // assignment happened, and an `instanceof Set` check would pass vacuously.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-hold2-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    const real = zd.snapshot();
    const deadListening = real.map((n) => (n.nodeId === 7
      ? { ...n, isListening: true, status: NodeStatus.Dead, statusLabel: 'dead' } : n));
    const priv = zd as unknown as {
      runEngine: (now: number) => void;
      lastNodes: NodeSnapshot[];
      lastQuarantineSym: Set<number>;
    };
    // runEngine reads `lastNodes`, NOT snapshot() — the detector runs on the
    // roster the last poll produced.
    priv.lastNodes = deadListening;

    // Two passes: the first arms the dwell, the second is past it.
    const t0 = Date.now();
    priv.runEngine(t0);
    priv.runEngine(t0 + 60 * 60_000);

    const live = zd.symptoms().filter((x) => x.nodeId === 7);
    assert.ok(live.length > 0, `precondition: a symptom must be live — ${JSON.stringify(zd.symptoms())}`);
    assert.ok(priv.lastQuarantineSym.has(7),
      `the computed quarantine must be RETAINED, not discarded — got ${JSON.stringify([...priv.lastQuarantineSym])}`);
    assert.equal(zd.baselineHold(7), 'symptomatic', 'and it reaches the accessor');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a return-path dwell left armed when the window turns undecidable does not hold the node out of learning for hours', async () => {
  // The return-path block calls dwell() only inside `if (w)`, and the window
  // is null under MIN_WINDOW_TX (20) sends in 10 minutes. Armed and then
  // starved, the two entries are neither advanced nor cleared, and qArm is
  // every node with any entry: the node read "arming" in DETAIL, with no
  // symptom, and its baselines folded nothing until its next busy window.
  // Here: 15 good sends, then 9 minutes on 6 sends with 4 reply timeouts
  // (21 sends, 19 %: both detectors arm), then six hours on the 10-minute
  // sweep, every ping answered.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-rpstarve-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    const priv = zd as unknown as {
      runEngine: (now: number) => void;
      lastNodes: NodeSnapshot[];
      lastQuarantineArm: Set<number>;
      symptomState: Map<string, { since: number; lastSeen: number }>;
      baselines: {
        observe: (id: number, s: unknown, q: boolean) => void;
        timeoutNormal: (id: number, at: number) => { rate: number; trials: number; ready: boolean; days: number } | null;
      };
      evidenceStore: { record: (id: number, stats: NodeSnapshot['stats'], status: NodeStatus, extras: { fresh: boolean }, at: number) => void };
    };
    // A learned 2 % timeout normal, so the relative detector can arm too.
    priv.baselines.timeoutNormal = () => ({ rate: 0.02, trials: 500, ready: true, days: 5 });
    const quarantined: boolean[] = [];
    const observe = priv.baselines.observe.bind(priv.baselines);
    priv.baselines.observe = (id, s, q) => {
      if (id === 7) quarantined.push(q);
      observe(id, s, q);
    };
    const roster = zd.snapshot();
    const base = roster.find((n) => n.nodeId === 7)!;
    let t = Date.now();
    let tx = 100;
    let to = 0;
    const published: string[] = [];
    const tick = (dTx: number, dTo: number, stepMs: number) => {
      tx += dTx;
      to += dTo;
      t += stepMs;
      const stats = { ...base.stats, commandsTX: tx, timeoutResponse: to, rtt: 30, rssi: -60 };
      priv.evidenceStore.record(7, stats, NodeStatus.Alive, { fresh: dTx > 0 }, t);
      priv.lastNodes = roster.map((n) => (n.nodeId === 7 ? { ...n, stats } : n));
      priv.runEngine(t);
      for (const s of zd.symptoms()) if (s.nodeId === 7) published.push(`${s.kind}@${t}`);
    };

    tick(0, 0, 60_000); // counters seen once: no deltas yet
    tick(15, 0, 60_000);
    for (let m = 0; m < 8; m++) tick(0, 0, 60_000);
    tick(6, 4, 60_000);
    const armed = [...priv.symptomState.keys()].filter((k) => k.startsWith('7:')).sort();
    assert.deepEqual(armed, ['7:chronic-return-path', '7:return-path-degraded'],
      'precondition: the 21-send window at 19 % arms both return-path dwells');
    tick(0, 0, 60_000);
    // The 15-send sample leaves the window: 6 sends, undecidable from here on.
    for (let m = 0; m < 36; m++) tick(1, 0, 10 * 60_000);

    assert.deepEqual(published, [], 'nothing was ever published for node 7');
    assert.notEqual(zd.baselineHold(7), 'arming',
      `six hours of undecidable windows on a node answering every sweep still hold it as arming — entries ${JSON.stringify([...priv.symptomState.entries()].filter(([k]) => k.startsWith('7:')))}`);
    assert.equal(priv.lastQuarantineArm.has(7), false, 'qArm no longer holds it');
    assert.equal(quarantined[quarantined.length - 1], false, 'and its baselines fold again');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A booted ZwaveData whose engine tick can be driven by hand, with node 7's
 *  baseline fold recorded (v0.77.1). */
async function seedFoldRig(prefix: string) {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const priv = zd as unknown as {
    runEngine: (now: number) => void;
    lastNodes: NodeSnapshot[];
    baselines: {
      observe: (id: number, s: { rtt: number | null; rssi: number | null }, q: boolean) => void;
      rttNormal: (id: number, at: number) => { median: number; scale: number; ready: boolean; days: number } | null;
    };
    evidenceStore: {
      record: (id: number, stats: NodeSnapshot['stats'], status: NodeStatus, extras: { fresh: boolean }, at: number) => void;
      forNode: (id: number) => { rtt: number | null }[];
    };
  };
  const folded: (number | null)[] = [];
  const rssi: (number | null)[] = [];
  const stored: (number | null)[] = [];
  const held: (number | null)[] = [];
  const observe = priv.baselines.observe.bind(priv.baselines);
  priv.baselines.observe = (id, s, q) => {
    if (id === 7) { folded.push(s.rtt); rssi.push(s.rssi); }
    observe(id, s, q);
  };
  const roster = zd.snapshot();
  const base = roster.find((n) => n.nodeId === 7)!;
  let t = Date.now();
  // `fresh: false` is a sample whose counters did not move; `rosterTx` is the
  // count the roster's copy shows, which can trail the recorded one by a poll.
  const tick = (tx: number, rtt: number, o: { fresh?: boolean; rosterTx?: number } = {}) => {
    const stats = { ...base.stats, commandsTX: tx, rtt, rssi: -60 };
    t += 60_000;
    priv.evidenceStore.record(7, stats, NodeStatus.Alive, { fresh: o.fresh ?? true }, t);
    priv.lastNodes = roster.map((n) => (n.nodeId === 7 ? { ...n, stats: { ...stats, commandsTX: o.rosterTx ?? tx } } : n));
    priv.runEngine(t);
    const ring = priv.evidenceStore.forNode(7);
    stored.push(ring[ring.length - 1].rtt);
    held.push(zd.rttSeedHold(7));
  };
  /** An engine tick that recorded nothing for node 7 (the settle rule deferred it). */
  const idle = () => { t += 10_000; priv.runEngine(t); held.push(zd.rttSeedHold(7)); };
  const done = () => { zd.stop(); rmSync(dir, { recursive: true, force: true }); };
  return { priv, tick, idle, folded, rssi, stored, held, done };
}

test('the baseline fold leaves out an RTT reading a driver restart can still move (v0.77.1)', async () => {
  // rtt-degraded no longer arms on the restart seed, so quarantine no longer
  // holds those readings out; the fold has to. The first fresh reading of the
  // lifetime (900 ms at tx 3) bounds what the restart still adds over a 20 ms
  // band median: 0.75^16 × 880 = 8.82 ms > 8 at tx 19, 6.61 ms at tx 20.
  const r = await seedFoldRig('zwtui-seed-');
  try {
    r.priv.baselines.rttNormal = () => ({ median: 20, scale: 8, ready: true, days: 5 });
    for (const tx of [3, 19, 20, 400]) r.tick(tx, 900);
    assert.deepEqual(r.folded, [null, null, 900, 900], 'held out while the restart can still move it by more than 8 ms');
    assert.deepEqual(r.rssi, [-60, -60, -60, -60], 'only the RTT reading is held out');
    assert.deepEqual(r.stored, [900, 900, 900, 900], 'the stored sample is left alone; only the fold sees it nulled');
    assert.deepEqual(r.held, [3, 19, null, null], 'DETAIL is told while learning is paused, with the count');
  } finally {
    r.done();
  }
});

test('the fold measures the restart against the band\'s own median (v0.77.1)', async () => {
  // A first reading of 900 against a 890 ms normal is 10 ms of restart, 7.5 ms
  // one transmission later.
  const r = await seedFoldRig('zwtui-seedmed-');
  try {
    r.priv.baselines.rttNormal = () => ({ median: 890, scale: 8, ready: true, days: 5 });
    for (const tx of [3, 4]) r.tick(tx, 900);
    assert.deepEqual(r.folded, [null, 900]);
  } finally {
    r.done();
  }
});


test('an empty band measures the restart against the node\'s own average since the seed (v0.77.3)', async () => {
  // A route change empties every band, and an empty band reports a median of
  // 0. Measured against 0 a steady 40 ms node was "restart" for six more
  // transmissions (0.75^5 × 40 = 9.5 ms at tx 8). Against what the driver
  // averaged since the seed, (rtt − 0.75^(k − k0) × a0) / (1 − 0.75^(k − k0)),
  // it is none. The seed reading itself has nothing after it, so it is held.
  const r = await seedFoldRig('zwtui-seedempty-');
  try {
    assert.equal(r.priv.baselines.rttNormal(7, Date.now())?.median ?? 0, 0, 'precondition: no learned median');
    r.tick(3, 40);
    r.tick(4, 40);
    r.tick(5, 41);
    assert.deepEqual(r.folded, [null, 40, 41], 'only the seed reading is held');
    assert.deepEqual(r.held, [3, null, null]);
  } finally {
    r.done();
  }
});

test('an empty band still holds a seed that is washing out (v0.77.3)', async () => {
  // Node 63 after the 10-24 restart: a 1390 ms seed over a ~25 ms normal,
  // 25 + 0.75^(k − 1) × 1365 at k transmissions. Its own average since the
  // seed stays near 25, so the excess is held until 0.75^(k − 1) × 1365 < 8.
  const r = await seedFoldRig('zwtui-seedwash-');
  try {
    const avg = (k: number) => Math.round((25 + 0.75 ** (k - 1) * 1365) * 10) / 10;
    for (const k of [1, 2, 10, 18, 25]) r.tick(k, avg(k));
    assert.deepEqual(r.folded, [null, null, null, null, avg(25)]);
    assert.deepEqual(r.held, [1, 2, 10, 18, null]);
  } finally {
    r.done();
  }
});

test('a band with a median measures the restart against it, not the node\'s own average (v0.77.3)', async () => {
  // A steady 900 ms is no restart against the node's own average, and 656 ms
  // of one against a 25 ms band: the band is the normal the detector uses.
  const r = await seedFoldRig('zwtui-seedband-');
  try {
    r.priv.baselines.rttNormal = () => ({ median: 25, scale: 8, ready: true, days: 5 });
    for (const tx of [3, 4]) r.tick(tx, 900);
    assert.deepEqual(r.folded, [null, null]);
  } finally {
    r.done();
  }
});

test('DETAIL reports an RTT hold only once a reading has been held, and until the next is judged (v0.77.3)', async () => {
  // After an add-on restart nothing is withheld until the next fresh reading,
  // but the bound before it (no seed yet: 0.75^(k − 1) × 2 s) showed PAUSED on
  // every node within ~21 transmissions of a driver restart.
  const r = await seedFoldRig('zwtui-seedbanner-');
  try {
    r.tick(3, 900, { fresh: false }); // the first sample after a restart is never fresh
    r.tick(4, 900);                   // the seed reading: held against 0
    r.tick(4, 900, { fresh: false }); // no new reading: the verdict stands
    r.idle();                         // nor does a tick that recorded nothing change it
    r.tick(5, 900);                   // steady since the seed: folded
    assert.deepEqual(r.held, [null, 4, 4, 4, null]);
  } finally {
    r.done();
  }
});

test('a held verdict lapses with the driver lifetime it was judged in (v0.77.3)', async () => {
  // Nothing re-judges it until the next fresh RTT reading, and after a new
  // driver or a re-included device on the same id that can take hours.
  const r = await seedFoldRig('zwtui-seedlapse-');
  try {
    r.tick(3, 900);                   // the seed reading, held
    r.tick(1, 900, { fresh: false }); // a new driver: counters went backwards, no reading yet
    assert.deepEqual(r.held, [3, null]);
  } finally {
    r.done();
  }
  const e = await seedFoldRig('zwtui-seedevict-');
  try {
    e.tick(3, 900);
    (e.priv.evidenceStore as unknown as { evictNode: (id: number) => void }).evictNode(7);
    e.idle();
    assert.deepEqual(e.held, [3, null], 'nor does it outlive the node it was about');
  } finally {
    e.done();
  }
});

test('a tick that recorded nothing for a node folds nothing for it (v0.77.3)', async () => {
  // The settle rule defers a node whose statistics just arrived; the tick then
  // folded the sample the previous tick had already folded.
  const r = await seedFoldRig('zwtui-seedidle-');
  try {
    r.priv.baselines.rttNormal = () => ({ median: 900, scale: 8, ready: true, days: 5 });
    r.tick(3, 900);
    r.idle();
    r.idle();
    assert.deepEqual(r.folded, [900], 'one reading, one fold');
  } finally {
    r.done();
  }
});

test('the fold judges a reading at the count it was recorded with (v0.77.3)', async () => {
  // The roster is polled apart from the statistics feed and can trail it. At
  // tx 3 the seed taken at tx 4 is "from a later count" and the 2 s ceiling
  // (0.75^2 × 1105 = 622 ms) held a reading the seed bounds to 5 ms.
  const r = await seedFoldRig('zwtui-seedlag-');
  try {
    r.priv.baselines.rttNormal = () => ({ median: 895, scale: 8, ready: true, days: 5 });
    r.tick(4, 900, { rosterTx: 3 });
    assert.deepEqual(r.folded, [900]);
    assert.deepEqual(r.held, [null]);
  } finally {
    r.done();
  }
});

test('a departed node discarding its learning is visible IN THE TUI (v0.53.0)', async () => {
  // Eviction throws away weeks of learned baselines, the persisted evidence
  // ring and any in-flight ledger episode. The sibling home-id purge pushes a
  // Log event; this path only wrote to stdout, so from inside the TUI — which
  // cannot read the container log — the loss was invisible.
  const ha = fakeHa();
  const zd = await bootedZwaveData(ha, { refreshMs: 40, routePollMs: 80, evictAfterMs: 1 });
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7));
    // Drop node 7 from the roster and let the eviction window elapse.
    // Add a second node, let it register, then remove ONLY it — an empty
    // roster is (correctly) treated as a transient poll glitch, not a mass
    // exodus, so the eviction path needs a surviving roster to run against.
    rosterNodes = [NODE7, { node_id: 8, status: 4, ready: true, is_routing: true, is_secure: false }];
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 8), 4000);
    // A reroute stamp on the departing node (v0.78.0), which a device re-included
    // on the same id must not inherit.
    const rerouteAt = (zd as unknown as { measurementRerouteAt: Map<number, number> }).measurementRerouteAt;
    rerouteAt.set(8, Date.now());
    const confirmAt = (zd as unknown as { rttConfirmAt: Map<number, number> }).rttConfirmAt;
    confirmAt.set(8, Date.now());
    const routeLog = (zd as unknown as { routeLog: Map<number, unknown> }).routeLog;
    routeLog.set(8, { at: Date.now(), held: { n: 1, firstAt: Date.now(), lastAt: Date.now(), lwr: null } });
    rosterNodes = [NODE7];
    await waitFor(() => zd.events().some((e) => /left the network/.test(e.text)), 4000);
    assert.equal(rerouteAt.has(8), false, 'the departed node takes its reroute stamp with it');
    assert.equal(confirmAt.has(8), false, 'and its confirmation cooldown');
    assert.equal(routeLog.has(8), false, 'and its route changes held back from the log (v0.80.3)');
    const ev = zd.events().find((e) => /left the network/.test(e.text))!;
    assert.match(ev.text, /node 8/, `the id belongs in the TEXT, frozen at push time: ${ev.text}`);
    assert.match(ev.text, /baselines/, 'the event must name what was discarded');
    // nodeId is NULL on purpose: the Log's node column resolves LIVE against
    // the roster, and this is the one path built FOR node-id reuse — a
    // nodeId here would print the REPLACEMENT device's name.
    assert.equal(ev.nodeId, null, 'the row must not resolve against a future occupant of this id');
  } finally { zd.stop(); rosterNodes = [NODE7]; }
});

/* ── v0.64.6 ──────────────────────────────────────────────────────────────── */

test('displayed lastSeen: only a counter that proves the node was HEARD stamps arrival — timeout and dropped-TX do not (v0.64.6)', async () => {
  // zwave-js moves timeoutResponse when the node did NOT answer a command that
  // expected a reply (the report timeout plus its round-trip time after its
  // acknowledgement, in its own statistics event); stamping that as "heard"
  // credited silence as an answer.
  // commandsDroppedTX is excluded defensively (see the onNodeStats comment).
  const ha = fakeHa();
  const zd = await bootedZwaveData(ha, { refreshMs: 80, routePollMs: 160 });
  const S = () => zd.snapshot().find((n: NodeSnapshot) => n.nodeId === 7)?.stats;
  try {
    pushStats(ha, statsEvent());                                          // first delivery: cached, no stamp
    await waitFor(() => S()?.commandsTX === 10);
    pushStats(ha, statsEvent({ commands_tx: 11 }));                       // an acknowledged send: heard
    await waitFor(() => S()?.lastSeen != null);
    let stamp = S()!.lastSeen!;
    await sleep(25);
    pushStats(ha, statsEvent({ commands_tx: 11, timeout_response: 2 }));  // a reply that never came
    await waitFor(() => S()?.timeoutResponse === 2);
    assert.equal(S()!.lastSeen, stamp, 'a response timeout is the node NOT answering');
    await sleep(25);
    pushStats(ha, statsEvent({ commands_tx: 11, timeout_response: 2, commands_dropped_tx: 1 }));   // the dropped-TX counter moved
    await waitFor(() => S()?.commandsDroppedTX === 1);
    assert.equal(S()!.lastSeen, stamp, 'a failed send is not hearing from the node');
    await sleep(25);
    pushStats(ha, statsEvent({ commands_tx: 11, timeout_response: 2, commands_dropped_tx: 1, commands_dropped_rx: 1 }));   // an undecodable frame FROM the node
    await waitFor(() => (S()?.lastSeen ?? 0) > stamp);
    stamp = S()!.lastSeen!;
    await sleep(25);
    pushStats(ha, statsEvent({ commands_tx: 11, timeout_response: 2, commands_dropped_tx: 1, commands_dropped_rx: 1, commands_rx: 10 }));   // a frame from the node
    await waitFor(() => (S()?.lastSeen ?? 0) > stamp);
  } finally {
    zd.stop();
  }
});

const THIN_RTT = { samples: 6, freshN: 1, tx: 5, rx: 5, timeouts: 0, rate: null, flaps: 0, s2: 0, s2Known: 6, routeChanges: 0, routeKnown: 6, rssiMedian: null, rssiN: 0, rttMedian: 400, rttN: 1, rateKbpsMin: 100 };
const FULL_RTT = { ...THIN_RTT, freshN: 6, rttMedian: 30, rttN: 6 };

/** Shadow the windows the ledger scores so only the LIFECYCLE timing decides
 *  the transient/undersampled split: a before-window that never fills, an
 *  after-window that does, and node 7 listening (the v0.38.1 episode gate). */
function liveSpanShadow(zd: ZwaveData): { updateEpisodes: (s: unknown[], now: number) => void } {
  const asListening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
  const shadow = zd as unknown as { snapshot: () => NodeSnapshot[]; degradedWindow: () => unknown; nodeWindow: () => unknown; updateEpisodes: (s: unknown[], now: number) => void };
  shadow.snapshot = () => asListening;
  shadow.degradedWindow = () => ({ ...THIN_RTT });
  shadow.nodeWindow = () => ({ ...FULL_RTT });
  return shadow;
}

async function ledgerZd(prefix: string, evidenceSampleMs = 80): Promise<{ zd: ZwaveData; dir: string }> {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  return { zd, dir };
}

test('a 30-second blink closes TRANSIENT through the real lifecycle — the confirmation window is not live time (v0.64.6)', async () => {
  const { zd, dir } = await ledgerZd('zwtui-blink-');
  try {
    assert.notEqual(zd.openEpisodes(), null, 'precondition: this install has an outcome ledger');
    assert.ok(zd.snapshot().some((n) => n.nodeId === 7), 'precondition: node 7 is on the roster');
    const shadow = liveSpanShadow(zd);
    const t0 = 1_800_000_000_000;
    const symptom = { kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0 - 5 * 60_000, basis: 'measured', evidence: [], narrative: 'n' };
    shadow.updateEpisodes([symptom], t0);                        // opens at dwell maturity
    shadow.updateEpisodes([], t0 + 30_000);                      // first absence, 30 s later
    shadow.updateEpisodes([], t0 + 30_000 + 10 * 60_000);        // the confirmation window elapses → resolves
    assert.equal(zd.unverifiableTransientCount('rtt-degraded'), 1, 'a blink is transient');
    assert.equal(zd.unverifiableUndersampledCount('rtt-degraded'), 0, 'not a reporting-rate problem');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a starved episode LIVE past the burst span still closes UNDERSAMPLED — measured from the dwell start, not the open tick (v0.64.6)', async () => {
  const { zd, dir } = await ledgerZd('zwtui-starved-');
  try {
    assert.notEqual(zd.openEpisodes(), null, 'precondition: this install has an outcome ledger');
    const shadow = liveSpanShadow(zd);
    const t0 = 1_800_000_000_000;
    // The dwell started 7 min before the open tick (the episode opened 2 min
    // after maturity); the reading ages out 3.5 min after the open.
    const symptom = { kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0 - 7 * 60_000, basis: 'measured', evidence: [], narrative: 'n' };
    shadow.updateEpisodes([symptom], t0);
    shadow.updateEpisodes([symptom], t0 + 3 * 60_000);
    shadow.updateEpisodes([], t0 + 3.5 * 60_000);
    shadow.updateEpisodes([], t0 + 13.5 * 60_000);
    assert.equal(zd.unverifiableUndersampledCount('rtt-degraded'), 1, 'it had the time, never the readings');
    assert.equal(zd.unverifiableTransientCount('rtt-degraded'), 0);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an episode whose symptom is breaching again when its close falls due is not closed under it: the raise that follows is the same episode, with no burst of its own — through the real engine pass (v0.82.1)', async () => {
  const M = 60_000;
  for (const matures of [true, false]) {
    const { zd, dir } = await ledgerZd('zwtui-rearm-', M); // samples a minute apart, as in production
    try {
      const priv = zd as unknown as {
        runEngine: (now: number) => void; lastNodes: NodeSnapshot[]; snapshot: () => NodeSnapshot[];
        evidenceStore: { record: (id: number, stats: unknown, status: NodeStatus, extras: unknown, at: number) => unknown };
        requestVerification: (n: number) => boolean; closeHeldRearming: Map<string, number>;
        baselines: { timeoutNormal: (id: number, t: number) => unknown };
      };
      const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
      priv.snapshot = () => listening;
      zd.setAutoPingSnapshot(runningAutoPing);
      priv.baselines.timeoutNormal = () => ({ rate: 0.02, trials: 5_000, ready: true, days: 9 });
      const bursts: number[] = [];
      let min = 0;
      priv.requestVerification = () => { bursts.push(min); return true; };
      // Two sends in five go unanswered while it is bad; none when it is not.
      const KEY = '7:return-path-degraded';
      const t0 = Date.now() + M; // after the counters the rig's own first sample took
      let tx = 1_000, to = 0;
      const seen: { min: number; shown: boolean; opened: number | undefined; confirming: boolean | undefined; held: boolean }[] = [];
      const step = (bad: boolean, sends = 50) => {
        tx += sends; to += bad ? 20 : 0;
        const at = t0 + min * M;
        priv.evidenceStore.record(7, { rtt: 30, rssi: -60, lwr: null, nlwr: null, commandsTX: tx, commandsRX: tx - to, commandsDroppedTX: 0, commandsDroppedRX: 0, timeoutResponse: to, lastSeen: null },
          NodeStatus.Alive, { fresh: true }, at);
        priv.lastNodes = listening;
        priv.runEngine(at);
        const ep = zd.openEpisodes()!.find((e) => e.nodeId === 7 && e.kind === 'return-path-degraded');
        seen.push({ min, shown: zd.symptoms().some((s) => s.nodeId === 7 && s.kind === 'return-path-degraded'), opened: ep?.onsetMs, confirming: ep?.confirming, held: priv.closeHeldRearming.has(KEY) });
        min++;
      };
      const last = () => seen[seen.length - 1];
      const until = (bad: boolean, cond: () => boolean, max: number, what: string) => { for (let i = 0; i < max; i++) { step(bad); if (cond()) return; } assert.fail(`fixture guard: ${what} ${JSON.stringify(seen.slice(-4))}`); };
      step(false);
      until(true, () => last().opened != null, 20, 'raised, its episode open');
      const opened = last().opened;
      until(false, () => last().confirming === true, 30, 'absent');
      const absent = last().min;
      while (min < absent + 8) step(false);
      assert.equal(last().confirming, true, 'fixture guard: still confirming');
      const before = bursts.length;
      assert.equal(before, 2, 'fixture guard: a burst at the open, one for the confirmation');
      const closed = () => zd.events().filter((e) => /^return-path-degraded closed/.test(e.text)).length;
      // Bad again: the breach is in its dwell when the ten minutes end.
      until(true, () => last().min === absent + 10, 5, 'the close falls due');
      assert.deepEqual([last().shown, last().opened, last().held, closed()], [false, opened, true, 0], 'the close is due over a breach in its dwell, and waits');
      if (matures) {
        until(true, () => last().shown, 8, 'shown again');
        assert.deepEqual([last().opened, last().confirming, last().held, closed()], [opened, false, false, 0], 'the same episode, live again');
        assert.equal(bursts.length, before, 'and no burst for a second one');
      } else {
        step(false, 1_000); // enough answered sends to bring the ten-minute rate back under
        assert.equal(last().min, absent + 11);
        assert.equal(seen.some((s) => s.min > absent && s.shown), false, 'fixture guard: it never matured');
        assert.deepEqual([last().opened, last().held, closed()], [undefined, false, 1], 'closed on the tick the breach ended');
        assert.equal(bursts.length, before);
      }
    } finally {
      zd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('a tick that cannot judge a breach already back does not let the close through: a window too thin to rate, or the node off the roster for one tick, at the due tick or later in the hold (v0.82.1 review)', async () => {
  const M = 60_000;
  for (const [how, when] of [['thin', 0], ['thin', 1], ['off', 0], ['off', 1], ['late', 4]] as const) {
    const tag = `${how} at +${when}`;
    const { zd, dir } = await ledgerZd('zwtui-rearmgap-', M);
    try {
      const priv = zd as unknown as {
        runEngine: (now: number) => void; lastNodes: NodeSnapshot[]; snapshot: () => NodeSnapshot[];
        evidenceStore: { record: (id: number, stats: unknown, status: NodeStatus, extras: unknown, at: number) => unknown };
        requestVerification: (n: number) => boolean; symptomState: Map<string, { since: number; lastSeen: number }>;
        baselines: { timeoutNormal: (id: number, t: number) => unknown };
      };
      const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
      let roster = listening;
      priv.snapshot = () => roster;
      zd.setAutoPingSnapshot(runningAutoPing);
      priv.baselines.timeoutNormal = () => ({ rate: 0.02, trials: 5_000, ready: true, days: 9 });
      let bursts = 0;
      priv.requestVerification = () => { bursts++; return true; };
      const KEY = '7:return-path-degraded';
      const t0 = Date.now() + M;
      let min = 0, tx = 1_000, to = 0;
      const step = (sends: number, missed: number, off = false) => {
        tx += sends; to += missed;
        const at = t0 + min++ * M;
        priv.evidenceStore.record(7, { rtt: 30, rssi: -60, lwr: null, nlwr: null, commandsTX: tx, commandsRX: tx - to, commandsDroppedTX: 0, commandsDroppedRX: 0, timeoutResponse: to, lastSeen: null },
          NodeStatus.Alive, { fresh: true }, at);
        roster = off ? listening.filter((n) => n.nodeId !== 7) : listening;
        priv.lastNodes = roster;
        priv.runEngine(at);
        const ep = zd.openEpisodes()!.find((e) => e.nodeId === 7 && e.kind === 'return-path-degraded');
        return { opened: ep?.onsetMs, confirming: ep?.confirming, shown: zd.symptoms().some((s) => s.nodeId === 7 && s.kind === 'return-path-degraded'), judged: priv.symptomState.get(KEY)?.lastSeen === at };
      };
      // Two sends a minute: just enough in ten minutes to be rated.
      let r = step(2, 0);
      for (let i = 0; i < 25 && r.opened == null; i++) r = step(2, 1);
      assert.ok(r.opened != null, `${tag}: fixture guard, raised`);
      const opened = r.opened;
      for (let i = 0; i < 25 && r.confirming !== true; i++) r = step(2, 0);
      assert.equal(r.confirming, true, `${tag}: fixture guard, absent`);
      const due = min - 1 + 10;
      // Bad again: its dwell begins `back` minutes before the close is due.
      const back = due - (how === 'late' ? 1 : 3);
      while (min < back - 1) step(2, 0);
      step(0, 0); // leaves the window at the floor, so one more idle minute is under it
      while (priv.symptomState.get(KEY) == null) { assert.ok(min <= back + 1, `${tag}: fixture guard, back before the close`); step(2, 2); }
      const since = priv.symptomState.get(KEY)!.since;
      while (min < due + when) assert.equal(step(2, 2).opened, opened, `${tag}: +${min - 1 - due}`);
      const n0 = bursts;
      // The tick nothing judges it on.
      r = how === 'off' ? step(2, 2, true) : step(0, 0);
      assert.equal(r.judged, false, `${tag}: fixture guard, not judged`);
      assert.equal(priv.symptomState.get(KEY)?.since, since, `${tag}: fixture guard, its dwell goes on`);
      assert.equal(r.opened, opened, `${tag}: the close waits`);
      for (let i = 0; i < 8 && !r.shown; i++) { r = step(4, 4); assert.equal(r.opened, opened, `${tag}: still one episode`); }
      assert.deepEqual([r.shown, r.confirming, bursts - n0], [true, false, 0], `${tag}: shown again, the same episode, no burst of its own`);
      assert.equal(zd.events().some((e) => /^return-path-degraded closed/.test(e.text)), false, tag);
    } finally {
      zd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a pre-v0.64.6 ledger's discarded split reaches the LOG RING, not only stdout (v0.64.6)", async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-legacysplit-'));
  writeFileSync(join(dir, 'outcomes.json'), JSON.stringify({ v: 1, control: [], action: [], fp: [], unver: [], unverUnprobe: [],
    unverTransient: [['rtt-degraded', 1]], unverUndersampled: [['rtt-degraded', 6]] }));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    const note = zd.events().find((e) => /transient\/undersampled tallies reset/.test(e.text));
    assert.ok(note, `the discard must be visible in the TUI: ${JSON.stringify(zd.events().slice(0, 8).map((e) => e.text))}`);
    assert.match(note!.text, /^7 /, 'count first — the row clips at 80 columns');
    assert.equal(note!.source, 'engine');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the engine reads the STORE's rate run — a persistent same-route fallback fires through the real detector pass (v0.64.6)", async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-raterun-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    const priv = zd as unknown as {
      runEngine: (now: number) => void;
      lastNodes: NodeSnapshot[];
      evidenceStore: { record: (id: number, stats: unknown, status: NodeStatus, extras: unknown, at: number) => unknown };
    };
    priv.lastNodes = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
    const t0 = Date.now();
    const st = (commandsTX: number, protocolDataRate: number) => ({
      rtt: 30, rssi: -60, lwr: { repeaters: [], protocolDataRate, rssi: -60, repeaterRSSI: [], routeFailedBetween: null }, nlwr: null,
      commandsTX, commandsRX: 0, commandsDroppedTX: 0, commandsDroppedRX: 0, timeoutResponse: 0, lastSeen: null,
    });
    const rec = (tx: number, rate: number, at: number) => priv.evidenceStore.record(7, st(tx, rate), NodeStatus.Alive, { fresh: true }, at);
    rec(0, 3, t0 - 10 * 60_000);    // counter baseline
    rec(1, 3, t0 - 9 * 60_000);     // an acknowledged transmission at 100k
    rec(2, 2, t0 - 8 * 60_000);     // below 100k
    rec(3, 2, t0 - 7 * 60_000);     // a second, separate one
    priv.runEngine(t0 - 7 * 60_000);   // arms the dwell
    priv.runEngine(t0);                // past it
    assert.ok(zd.symptoms().some((x) => x.kind === 'rate-fallback' && x.nodeId === 7),
      `the production detector must read the store's rate run: ${JSON.stringify(zd.symptoms())}`);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a node is not sampled inside zwave-js\'s statistics throttle window — once, never twice in a row (v0.64.6 review)', async () => {
  // zwave-js emits a transmission's commandsTX in the leading edge of its 250 ms
  // statistics throttle and the route rate that transmission produced in a
  // trailing event; a sample between them reads the previous frame's rate.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-settle-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    const priv = zd as unknown as {
      lastOkAt: number | null; sampleEvidence: () => void;
      statsByNode: Map<number, { commandsTX: number }>; evidenceStore: { forNode: (id: number) => unknown[] };
    };
    const sample = () => { priv.lastOkAt = Date.now(); priv.sampleEvidence(); };
    pushStats(ha, statsEvent());
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7 && n.stats.commandsTX === 10));
    await sleep(350);                                       // well past the throttle window
    sample();
    const n0 = priv.evidenceStore.forNode(7).length;
    assert.ok(n0 >= 1, 'precondition: a settled node is sampled');
    pushStats(ha, statsEvent({ commands_tx: 11 }));         // a transmission's leading statistics event
    await waitFor(() => priv.statsByNode.get(7)?.commandsTX === 11);
    sample();
    assert.equal(priv.evidenceStore.forNode(7).length, n0, 'sampled inside the throttle window: deferred to the next tick');
    sample();
    assert.equal(priv.evidenceStore.forNode(7).length, n0 + 1, 'but only one tick — the next sample is taken');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pre-v0.64.6 ledger RESUMED from its archive announces the discarded split in the Log ring too (v0.64.6 review)", async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-resume-split-'));
  // The live ledger belongs to another controller; this controller's own ledger,
  // written before v0.64.6, is archived beside it.
  writeFileSync(join(dir, 'outcomes.json'), JSON.stringify({ v: 1, homeId: 12345, control: [] }));
  writeFileSync(join(dir, `outcomes.home-${HOME}.json`), JSON.stringify({ v: 1, homeId: HOME, control: [],
    unverTransient: [['rtt-degraded', 2]], unverUndersampled: [['rtt-degraded', 3]] }));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    await waitFor(() => zd.pendingIdentity() != null);
    assert.equal(zd.events().some((e) => /tallies reset/.test(e.text)), false, 'precondition: nothing was discarded at boot');
    zd.resolveIdentityDecision('resume');
    const note = zd.events().find((e) => /transient\/undersampled tallies reset/.test(e.text));
    assert.ok(note, `the resume's discard must reach the Log: ${JSON.stringify(zd.events().slice(0, 8).map((e) => e.text))}`);
    assert.match(note!.text, /^5 /);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── v0.65.0: the statistics feeds must survive a config-entry reload ─────── */

test('a zwave_js config-entry RELOAD re-arms the statistics feeds (v0.65.0)', async () => {
  // The 2026-09-15 live audit: a driver restart reloads the config entry, which
  // orphans every node-statistics subscription on HA's side — the listener is
  // bound to the Node objects of the driver that just went away. Nothing
  // re-armed them, so the engine ran blind for 22 h 48 m of a 23 h window while
  // auto-ping kept logging healthy verdicts off the separate driver-WS feed.
  const ha = fakeHa();
  const lines: string[] = [];
  const zd = await bootedZwaveData(ha, { refreshMs: 60, log: (m: string) => lines.push(m) });
  const feed = 'zwave_js/subscribe_node_statistics';
  try {
    await waitFor(() => (ha.subCount.get(feed) ?? 0) >= 1);
    const subsBefore = ha.subCount.get(feed) ?? 0;
    const liveBefore = ha.live.get(feed) ?? 0;
    assert.ok(liveBefore >= 1, 'precondition: the node feed is live');

    failNetworkStatus = 'HA WS error (not_loaded): Config entry 01KQ5 not loaded';
    await waitFor(() => lines.some((l) => /refresh failed/.test(l)));
    failNetworkStatus = null;

    await waitFor(() => (ha.subCount.get(feed) ?? 0) > subsBefore, 4000);
    assert.ok(lines.some((l) => /live statistics: re-subscribing \(zwave_js config entry reloaded\)/.test(l)),
      `the re-arm must say why: ${JSON.stringify(lines.slice(-6))}`);
    assert.equal(ha.live.get(feed), liveBefore,
      'the orphaned subscriptions are RELEASED, not left doubled on the socket');
    // …and so are the ACTIVITY feeds (v0.65.0 review). These are
    // `subscribe_events` on HA's core bus, NOT zwave_js Node listeners, so a
    // config-entry reload does not orphan them — the re-arm rebuilds on the
    // same live socket, and without retaining their handles it left a whole
    // -house `state_changed` fanout behind on every single re-arm. The stats
    // feed alone passing is why this shipped: it is the only one asserted above.
    assert.equal(ha.live.get('state_changed') ?? 0, 1,
      'the re-arm left a ZOMBIE whole-house activity feed live beside the new one');
    assert.equal(ha.live.get('zwave_js_notification') ?? 0, 1,
      'the re-arm left a ZOMBIE notification feed live beside the new one');
    // The cost of a zombie, measured rather than inferred: one state change in
    // the house must produce ONE activity row, not one per surviving feed.
    const rowsBefore = zd.events().length;
    for (const h of [...(ha.handlers.get('state_changed') ?? [])]) {
      h({ event: { data: { entity_id: 'switch.node_seven', old_state: { state: 'on' }, new_state: { state: 'off' } } } } as never);
    }
    assert.equal(zd.events().length - rowsBefore, 1,
      'one state change logged more than once — the activity feed is doubled');
  } finally {
    failNetworkStatus = null;
    zd.stop();
  }
});

test('a SECOND config-entry reload inside the throttle window is not swallowed (v0.65.0 review)', async () => {
  // The latch used to be cleared at the CALL SITE, before `rearmStatsFeeds`
  // consulted its 10-minute throttle. Two reloads close together — an add-on
  // update, a driver crash loop, a Core restart followed by a Z-Wave JS restart
  // — therefore spent the latch on a call that returned immediately having done
  // nothing, leaving the second reload's orphaned feeds with no scheduled
  // repair at all. The latch now survives a throttled call and is consumed by
  // the re-arm that actually runs.
  const ha = fakeHa();
  const lines: string[] = [];
  const zd = await bootedZwaveData(ha, { refreshMs: 60, log: (m: string) => lines.push(m) });
  const priv = zd as unknown as { entryReloadSeen: boolean; lastFeedRearmAt: number };
  try {
    // Reload #1 — re-arms, and arms the throttle.
    failNetworkStatus = 'HA WS error (not_loaded): Config entry 01KQ5 not loaded';
    await waitFor(() => lines.some((l) => /refresh failed/.test(l)));
    failNetworkStatus = null;
    await waitFor(() => lines.some((l) => /re-subscribing \(zwave_js config entry reloaded\)/.test(l)), 4000);

    // Reload #2, inside the throttle window. The re-arm cannot run yet — but
    // the request must SURVIVE, or nothing ever rebuilds these feeds.
    lines.length = 0;
    failNetworkStatus = 'HA WS error (not_loaded): Config entry 01KQ5 not loaded';
    await waitFor(() => lines.some((l) => /refresh failed/.test(l)));
    failNetworkStatus = null;
    await sleep(300);   // several successful ticks, all throttled out
    assert.equal(lines.filter((l) => /re-subscribing/.test(l)).length, 0,
      'setup: the throttle must still be holding the second re-arm');
    assert.equal(priv.entryReloadSeen, true,
      'the throttled call spent the latch — the second reload is now unrepairable');

    // Let the window expire: the latched reload rebuilds on the next poll,
    // rather than waiting out the watchdog's separate ten minutes of silence.
    priv.lastFeedRearmAt = 0;
    await waitFor(() => lines.some((l) => /re-subscribing \(zwave_js config entry reloaded\)/.test(l)), 4000);
    assert.equal(priv.entryReloadSeen, false, 'the latch is consumed by the re-arm that RAN');
  } finally {
    failNetworkStatus = null;
    zd.stop();
  }
});

test('two rebuilds never run at once on ONE connection (v0.65.0 review)', async () => {
  // The re-arm force-cleared `statsSubscribed` — the "a run owns this
  // connection" flag — and called straight into `subscribeStatistics`. Both
  // runs then captured the SAME epoch, so `superseded()` was false for both and
  // neither stood down: the v0.26 double subscribe, back on a socket that never
  // closed. Reproduced on the green tree at controller 2, node_statistics 2,
  // node_status 2, state_changed 3, and the loser's ~77 handles discarded
  // unreleasable because `ownedStatsSubs` is assigned, not merged.
  //
  // Both interleavings are real and both are exercised here:
  //  · a rebuild is PARKED inside a subscribe (a slow Core) when the reload
  //    latch fires — the re-arm must not clear the flag under it;
  //  · releasing a handle is a WS round trip, so the roster poll lands inside
  //    the re-arm's release loop — the flag must still be held across it.
  const feeds = [
    'zwave_js/subscribe_controller_statistics',
    'zwave_js/subscribe_node_statistics',
    'zwave_js/subscribe_node_status',
    'state_changed',
    'zwave_js_notification',
  ];
  const ha = fakeHa();
  const lines: string[] = [];
  // Park the first rebuild inside the controller subscribe, exactly where a
  // slow HA holds it, and fire the re-arm beside it.
  ha.gate.feed = 'zwave_js/subscribe_controller_statistics';
  const parked = new Promise<void>((res) => { ha.gate.parked = res; });
  const zd = createZwaveData({
    client: ha, entryId: ENTRY, refreshMs: 40, routePollMs: 60_000,
    historyPath: null, evidencePath: null, driverWsUrl: null,
    log: (m: string) => lines.push(m),
  } as never);
  const priv = zd as unknown as { entryReloadSeen: boolean; lastFeedRearmAt: number };
  try {
    zd.start();
    ha.fireReady();
    await parked;                   // rebuild #1 is mid-flight
    priv.lastFeedRearmAt = 0;
    priv.entryReloadSeen = true;    // a reload lands while it is still building
    await sleep(200);               // several ticks fire the re-arm beside it
    // The request must not be SPENT by a re-arm that stood aside — otherwise
    // deferring is just the swallowed-reload defect wearing a guard's clothes.
    assert.equal(priv.entryReloadSeen, true,
      'the deferred re-arm threw the reload away instead of leaving it latched');
    ha.gate.feed = null;
    for (const r of ha.gate.releases.splice(0)) r();
    await sleep(200);
    for (const feed of feeds) {
      assert.equal(ha.live.get(feed) ?? 0, 1,
        `${feed}: ${ha.live.get(feed)} live feeds — a re-arm ran beside a rebuild in flight`);
    }

    // Now the release-loop interleaving, on a settled connection.
    ha.unsubDelayMs = 60;
    priv.lastFeedRearmAt = 0;
    await waitFor(() => lines.some((l) => /re-subscribing/.test(l)), 4000);
    await sleep(600);               // the loop, the polls and the rebuild settle
    ha.unsubDelayMs = 0;
    for (const feed of feeds) {
      assert.equal(ha.live.get(feed) ?? 0, 1,
        `${feed}: ${ha.live.get(feed)} live feeds — the poll rebuilt inside the release loop`);
    }
  } finally {
    ha.unsubDelayMs = 0;
    ha.gate.feed = null;
    for (const r of ha.gate.releases.splice(0)) r();
    zd.stop();
  }
});

test('the re-arm REPLAY after a driver restart carries lastSeen, it does not restamp it (v0.65.0 review)', async () => {
  // A driver restart is what reloads the config entry, and zwave-js holds node
  // statistics in memory only — the new driver starts every counter at zero.
  // The cached counters deliberately survive the re-arm, so the replay arrives
  // with every counter BELOW the cache. Read as movement, that stamped "heard
  // just now" on the whole roster at once, including the nodes the new driver
  // could not reach: the v0.26 "seen 0s ago for all 39 nodes" fabrication, and
  // the fabricated self-proven credits fix #2 exists to stop, regenerated by
  // fix #1 on the one path guaranteed to run right after a driver restart.
  const ha = fakeHa();
  const zd = await bootedZwaveData(ha, { refreshMs: 80, routePollMs: 160 });
  const seenOf = () => zd.snapshot().find((n: NodeSnapshot) => n.nodeId === 7)!.stats.lastSeen;
  try {
    pushStats(ha, statsEvent());                          // first delivery: no stamp
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7 && n.stats.commandsTX === 10));
    pushStats(ha, statsEvent({ commands_tx: 11 }));       // real traffic: stamped
    await waitFor(() => seenOf() != null);
    const stamped = seenOf()!;

    // The new driver's replay: every counter re-based at zero.
    await sleep(60);
    pushStats(ha, statsEvent({ commands_tx: 0, commands_rx: 0, commands_dropped_rx: 0, commands_dropped_tx: 0, timeout_response: 0 }));
    await sleep(80);
    assert.equal(seenOf(), stamped,
      'a counter that went BACKWARDS is a new driver, not a transmission — the stamp must be carried');

    // POSITIVE CONTROL: the guard must not simply freeze the stamp. The next
    // genuine increment, from the new driver's own zero baseline, stamps.
    pushStats(ha, statsEvent({ commands_tx: 1, commands_rx: 0, commands_dropped_rx: 0, commands_dropped_tx: 0, timeout_response: 0 }));
    await waitFor(() => seenOf() !== stamped);
    assert.ok(seenOf()! > stamped, 'a real increment after the restart must stamp arrival');
  } finally {
    zd.stop();
  }
});

test('the driver-WS readings reach the engine through zwaveData, not only the client (v0.65.0 review)', async (t) => {
  // The producer side of both v0.65.0 driver-WS readings had no test at all:
  // deleting `driverWsConnAt = Date.now()` from the handshake callback, or
  // returning null from either accessor, left the whole suite green. The
  // consumers were pinned with injected stubs, which prove the consumer and
  // nothing about the wiring — the "wire it to the production bridge" hole.
  const srv = await mockServer();          // homeId matches HOME, so the guard passes
  t.after(() => srv.close());
  const ha = fakeHa();
  const zd = await bootedZwaveData(ha, { refreshMs: 60, driverWsUrl: srv.url });
  try {
    const t0 = Date.now();
    await waitFor(() => zd.driverReconnectedAt() != null, 6000);
    const first = zd.driverReconnectedAt()!;
    assert.ok(first >= t0 - 1_000, 'the handshake must stamp when the driver came up, not some default');

    // The blackout reading has to cross the same hop.
    assert.equal(zd.controllerRfOffSince(), null, 'precondition: the radio is up');
    srv.push({ event: 'logging', context: { type: 'controller' }, message: 'Turning RF off...' });
    await waitFor(() => zd.controllerRfOffSince() != null, 6000);
    srv.push({ event: 'logging', context: { type: 'controller' }, message: 'Turning RF on...' });
    await waitFor(() => zd.controllerRfOffSince() == null, 6000);

    // A SECOND driver restart must move the stamp. A stamp that is merely
    // non-null is inert against the very burst it exists to describe: the
    // window is measured from it, so a stale one matches nothing.
    await sleep(30);
    srv.dropClient();
    await waitFor(() => (zd.driverReconnectedAt() ?? 0) > first, 6000);
  } finally {
    zd.stop();
    await srv.close();
  }
});

test('a sleeper\'s declared interval crosses the production hop into the missed-report watch (v0.73.0)', async (t) => {
  // Injected stubs prove the consumer, never the wiring: the dump's
  // declaration must reach sleeperWatches() through the real callback.
  const seen = new Date(Date.now() - 10 * 60_000).toISOString();
  const srv = await mockServer({ nodes: [{
    nodeId: 7, isListening: false, isFrequentListening: true, statistics: { lastSeen: seen },
    values: [{ commandClass: 112, endpoint: 0, property: 1, value: 70, metadata: { label: 'Heartbeat Interval', unit: 'minutes' } }],
  }] });
  t.after(() => srv.close());
  const ha = fakeHa();
  const zd = await bootedZwaveData(ha, { refreshMs: 60, driverWsUrl: srv.url });
  let closed = false;
  try {
    // The declaration lands with the dump; the flags reach the snapshot on its next rebuild.
    await waitFor(() => zd.sleeperWatches().some((w) => w.nodeId === 7 && w.watched), 6000);
    const w = zd.sleeperWatches().find((x) => x.nodeId === 7)!;
    assert.equal(w.periodMs, 70 * 60_000);
    assert.equal(w.source, 'heartbeat');
    assert.equal(w.watched, true, `watched: ${JSON.stringify(w)}`);
    assert.equal(w.severity, null, 'ten minutes into a 70-minute heartbeat is healthy');
    // Duplicate-frame drops cross the hop into the repeated-frames bursts (v0.74.0).
    for (let k = 0; k < 20; k++) {
      srv.push({ event: 'logging', context: { type: 'node', source: 'controller', nodeId: 7 }, message: `Dropping message with invalid payload (Reason: Duplicate command (sequence number ${k}))` });
    }
    await waitFor(() => (zd.duplicateBursts(7)[0]?.n ?? 0) >= 20, 6000);
    assert.equal(zd.duplicateBursts(7).length, 1, 'twenty drops inside a minute are one burst');
    // The radio-off evidence crosses the hop too (v0.73.4 review: only the pure
    // module pinned the guards' inputs).
    srv.push({ event: 'logging', context: { type: 'controller' }, message: 'Turning RF on...' });
    await waitFor(() => zd.sleeperWatches().find((x) => x.nodeId === 7)?.radioAllowance === true, 6000);
    srv.push({ source: 'node', event: 'value updated', nodeId: 7, args: { commandClass: 112, endpoint: 0, property: 1, newValue: 0 } });
    await waitFor(() => zd.sleeperWatches().find((x) => x.nodeId === 7)?.reason === 'interval-disabled', 6000);
    // And so does the link: with the driver gone the watch is blind. (The
    // interval is declared again first: reasons are checked in order.)
    srv.push({ source: 'node', event: 'value updated', nodeId: 7, args: { commandClass: 112, endpoint: 0, property: 1, newValue: 70 } });
    await waitFor(() => zd.sleeperWatches().find((x) => x.nodeId === 7)?.watched === true, 6000);
    const closing = srv.close();
    srv.dropClient();
    await closing;
    closed = true;
    await waitFor(() => zd.sleeperWatches().find((x) => x.nodeId === 7)?.reason === 'link-not-live', 6000);
  } finally {
    zd.stop();
    if (!closed) await srv.close();
  }
});

test('a jam the driver reports is a line in the add-on log and on the Log screen; a second one soon after is counted and told at shutdown (v0.82.3)', async () => {
  const srv = await mockServer();
  const lines: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-jam-'));
  const zd = await bootedZwaveData(fakeHa(), { refreshMs: 60, evidenceSampleMs: 60, evidencePath: join(dir, 'evidence.json'), driverWsUrl: srv.url, log: (m: string) => lines.push(m) });
  const said = () => lines.filter((l) => l.startsWith('controller: '));
  const jam = () => { for (const status of [2, 0]) srv.push({ source: 'controller', event: 'status changed', status }); };
  try {
    await waitFor(() => lines.some((l) => /state dump processed/.test(l)), 6000);
    assert.deepEqual(said(), [], 'a controller that is ready is no news');
    jam();
    await waitFor(() => said().length === 1, 6000);
    assert.match(said()[0], /^controller: radio channel jammed for \d+\.\d s from \d\d:\d\d:\d\dZ$/);
    const shown = zd.events().filter((e) => e.kind === 'system' && e.text.startsWith('controller: '));
    assert.deepEqual(shown.map((e) => [e.source, e.severity, e.nodeId, e.text]), [['net', 'warn', null, said()[0]]]);
    jam();
    const log = (zd as unknown as { ctrlStatus: { open: { at: number } | null; spoken: Map<string, { held: { n: number } | null }> } }).ctrlStatus;
    await waitFor(() => log.spoken.get('jammed')?.held?.n === 1, 6000);
    assert.equal(said().length, 1, 'counted, not told');
    // One that goes on is told on an evidence tick, not only at its end.
    srv.push({ source: 'controller', event: 'status changed', status: 1 });
    await waitFor(() => log.open != null, 6000);
    log.open!.at -= 15_000;
    await waitFor(() => said().length === 2, 6000);
    assert.match(said()[1], /^controller: not responding since \d\d:\d\d:\d\dZ, 15\.\d s so far$/);
  } finally { zd.stop(); await srv.close(); rmSync(dir, { recursive: true, force: true }); }
  assert.match(said()[2] ?? '', /^controller: radio channel jammed 1 more time from \d\d:\d\d:\d\dZ, \d+\.\d s at the longest$/, 'told at shutdown');
  assert.equal(said().length, 3);
});

test('a config-entry reload anchors the driver-restart burst window even with the driver-WS dark (v0.65.0 review)', async () => {
  // `driverReconnectedAt()` used to read ONLY the driver-WS version handshake.
  // A driver restart is the event most likely to take that link down, and in
  // the 2026-09-15 audit the second restart's reconnect ladder stopped after
  // attempt 2 and never handshook again — leaving the reading 22 h stale while
  // 25 of the 28 fabricated self-proven credits were booked. The reload is the
  // teardown half of the same restart, seen on the HA socket, which stayed up.
  const ha = fakeHa();
  const lines: string[] = [];
  const zd = await bootedZwaveData(ha, { refreshMs: 60, log: (m: string) => lines.push(m) });
  try {
    assert.equal(zd.driverReconnectedAt(), null,
      'precondition: no driver-WS link, so no handshake stamp exists');
    const t0 = Date.now();
    failNetworkStatus = 'HA WS error (not_loaded): Config entry 01KQ5 not loaded';
    await waitFor(() => lines.some((l) => /refresh failed/.test(l)));
    failNetworkStatus = null;
    const at = zd.driverReconnectedAt();
    assert.ok(at != null && at >= t0, 'the reload must anchor the restart-burst window');
  } finally {
    failNetworkStatus = null;
    zd.stop();
  }
});

test('a feed that silently stops delivering is re-armed on its own — absence is not success (v0.65.0)', async () => {
  // The positive control. Whatever kills the feed — including a cause nobody
  // has seen yet — ends here, because silence is CHECKED rather than assumed
  // benign. Without it the add-on cannot tell "a quiet mesh" from "no data".
  const ha = fakeHa();
  const lines: string[] = [];
  const zd = await bootedZwaveData(ha, { refreshMs: 60, log: (m: string) => lines.push(m) });
  const feed = 'zwave_js/subscribe_node_statistics';
  try {
    await waitFor(() => (ha.subCount.get(feed) ?? 0) >= 1);
    const subsBefore = ha.subCount.get(feed) ?? 0;
    const priv = zd as unknown as { lastStatsAt: number | null };
    priv.lastStatsAt = Date.now() - 25 * 60_000;   // nothing from ANY node for 25 min
    await waitFor(() => (ha.subCount.get(feed) ?? 0) > subsBefore, 4000);
    assert.ok(lines.some((l) => /re-subscribing \(no statistics from any node for \d+m\)/.test(l)),
      `the watchdog must name the silence: ${JSON.stringify(lines.slice(-6))}`);
    // …ONCE per dead-feed window. A re-subscribe that fails to revive the feed
    // must not become a per-tick reconnect storm against a recovering Core.
    const afterFirst = ha.subCount.get(feed) ?? 0;
    priv.lastStatsAt = Date.now() - 25 * 60_000;
    await sleep(400);
    assert.equal(ha.subCount.get(feed) ?? 0, afterFirst, 'the re-arm is throttled, not repeated every tick');
  } finally {
    zd.stop();
  }
});

test('a feed that has never delivered anything is NOT re-armed in a loop (v0.65.0)', async () => {
  // lastStatsAt is null before the first event ever arrives. Treating that as a
  // dead feed would re-subscribe on every tick of a mesh that is merely new.
  const ha = fakeHa();
  const lines: string[] = [];
  const zd = await bootedZwaveData(ha, { refreshMs: 60, log: (m: string) => lines.push(m) });
  const feed = 'zwave_js/subscribe_node_statistics';
  try {
    await waitFor(() => (ha.subCount.get(feed) ?? 0) >= 1);
    const subsBefore = ha.subCount.get(feed) ?? 0;
    await sleep(400);   // several refresh ticks with no statistics event at all
    assert.equal(ha.subCount.get(feed) ?? 0, subsBefore, 'no re-arm without evidence the feed ever worked');
    assert.equal(lines.filter((l) => /re-subscribing/.test(l)).length, 0);
  } finally {
    zd.stop();
  }
});

test('a REPLAYED statistics snapshot is not proof the feed is alive (v0.67.0)', async () => {
  // `lastStatsAt` is what the dead-feed watchdog AND the degraded sensor both
  // measure silence against, and it was stamped unconditionally — including
  // for the snapshots every (re)subscribe replays. So a re-arm that did NOT
  // revive the feed still zeroed the blindness clock: sustained blindness
  // became a 10-minute sawtooth that the alarm could never latch on.
  const ha = fakeHa();
  const zd = await bootedZwaveData(ha, { refreshMs: 60 });
  const feed = 'zwave_js/subscribe_node_statistics';
  try {
    await waitFor(() => (ha.handlers.get(feed)?.length ?? 0) >= 1);
    const priv = zd as unknown as { lastStatsAt: number | null; statsReplayUntil: number };
    const fire = (tx: number): void => {
      for (const h of ha.handlers.get(feed) ?? []) {
        h({ event: { source: 'node', node_id: 7, nodeId: 7, commands_tx: tx, commands_rx: 1,
          commands_dropped_tx: 0, commands_dropped_rx: 0, timeout_response: 0 } } as never);
      }
    };
    // The window is opened by the SUBSCRIBE path itself, not only by this test
    // poking the field — boot just subscribed, so it must already be armed.
    assert.ok(priv.statsReplayUntil > 0, 'subscribeStatistics must open the replay window');
    // 1. INSIDE the replay window: the snapshot describes the past.
    priv.lastStatsAt = Date.now() - 20 * 60_000;
    const stale = priv.lastStatsAt;
    priv.statsReplayUntil = Date.now() + 15_000;
    fire(11);
    assert.equal(priv.lastStatsAt, stale,
      'a replayed snapshot must not zero the blindness clock — that is the sawtooth');
    // 2. OUTSIDE it, the very same event is the feed proving itself alive.
    priv.statsReplayUntil = 0;
    fire(12);
    assert.ok(priv.lastStatsAt != null && priv.lastStatsAt > stale,
      'a real post-replay event must still mark the feed alive, or the alarm false-fires');
    // 3. The CONTROLLER's snapshot is replayed by every re-subscribe too, and
    //    it writes the same fleet clock — so it carries the same guard.
    const ctrlFeed = 'zwave_js/subscribe_controller_statistics';
    await waitFor(() => (ha.handlers.get(ctrlFeed)?.length ?? 0) >= 1);
    const fireCtrl = (tx: number): void => {
      for (const h of ha.handlers.get(ctrlFeed) ?? []) {
        h({ event: { source: 'controller', messages_tx: tx, messages_rx: 1, messages_dropped_tx: 0,
          messages_dropped_rx: 0, nak: 0, can: 0, timeout_ack: 0, timeout_response: 0, timeout_callback: 0 } } as never);
      }
    };
    priv.lastStatsAt = stale;
    priv.statsReplayUntil = Date.now() + 15_000;
    fireCtrl(5);
    assert.equal(priv.lastStatsAt, stale, "the controller's replay must not zero the clock either");
    priv.statsReplayUntil = 0;
    fireCtrl(6);
    assert.ok(priv.lastStatsAt != null && priv.lastStatsAt > stale,
      'and a real controller event still marks the feed alive');
  } finally {
    zd.stop();
  }
});

test('a node too quiet to rate is reported as UNMEASURED, not clear (v0.67.0)', async () => {
  // `windowTimeoutRate` returns null below MIN_WINDOW_TX and all three of its
  // consumers skip silently, so "38/38 ready" concealed nodes that nothing was
  // measuring. Unmeasured is a third state and it has to be published.
  const ha = fakeHa();
  const zd = await bootedZwaveData(ha, { refreshMs: 60 });
  try {
    await waitFor(() => zd.snapshot().length > 0);
    const inner = zd as unknown as { evidence: (id: number) => unknown[]; baselines: unknown };
    const realEv = inner.evidence;
    const realBl = inner.baselines;
    try {
      // The engine reports `enabled: false` without a baselines store, and that
      // shape has no per-node loop at all.
      inner.baselines = { timeoutNormal: () => ({ ready: true }), rttNormal: () => ({ ready: true }),
        rssiNormal: () => ({ ready: true }) };
      inner.evidence = () => [];                       // no traffic at all to rate
      const blind = zd.engineStatus();
      assert.ok(blind.total > 0, 'fixture guard: there are scoreable nodes');
      assert.equal(blind.timeoutWindowBlind, blind.total, 'every unrateable node is counted');
      const now = Date.now();
      // …and a node with real traffic past the floor is NOT counted.
      inner.evidence = () => Array.from({ length: 25 }, (_, i) => ({ t: now - i * 1000, dTx: 1, dTimeout: 0 }));
      assert.equal(zd.engineStatus().timeoutWindowBlind, 0, 'a node above the floor is measured, not blind');
    } finally {
      inner.evidence = realEv;
      inner.baselines = realBl;
    }
  } finally {
    zd.stop();
  }
});

test('a node too quiet for 10 minutes but rated over 24 h by missed-replies is not UNMEASURED, as of the tick its symptoms come from (v0.82.0)', async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-mru-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    await waitFor(() => zd.snapshot().length > 0);
    const inner = zd as unknown as { runEngine: (now: number) => void; evidence: (id: number) => unknown[]; baselines: unknown;
      lastNodes: NodeSnapshot[]; coarseOf: (id: number) => readonly CoarseBucket[];
      symptomState: Map<string, { since: number; lastSeen: number; hits: number; raised?: true }> };
    const real = { evidence: inner.evidence, baselines: inner.baselines, lastNodes: inner.lastNodes, coarseOf: inner.coarseOf };
    const ready = { timeoutNormal: () => ({ ready: true }), rttNormal: () => ({ ready: true }), rssiNormal: () => ({ ready: true }) };
    try {
      inner.evidence = () => [];                       // every 10-minute window too thin
      const base = zd.snapshot().filter((n) => !n.isController);
      assert.ok(base.length > 0, 'fixture guard: there are scoreable nodes');
      // One engine tick on this roster, then the count as HA reads it. Nothing
      // awaits in between, so no poll or tick of the running instance interleaves.
      const tick = (nodes: NodeSnapshot[]) => { inner.lastNodes = nodes; inner.baselines = real.baselines; inner.runEngine(Date.now()); };
      const count = () => { inner.baselines = ready; try { return zd.engineStatus().timeoutWindowBlind; } finally { inner.baselines = real.baselines; } };
      const as = (over: Partial<NodeSnapshot>) => { tick(base.map((n) => ({ ...n, ...over }))); return count(); };
      const alive = { isListening: true, status: NodeStatus.Alive };
      inner.coarseOf = () => missedReplyRing(Date.now());
      assert.equal(as(alive), 0, 'rated over 24 h: not counted');
      inner.coarseOf = () => missedReplyRing(Date.now()).map((b) => ({ ...b, dTimeout: 0 }));
      assert.equal(as(alive), 0, 'healthy and rated over 24 h: not counted (review: not only a breach)');
      assert.equal(as({ isListening: false, status: NodeStatus.Asleep }), base.length, 'asleep: no timeout detector rates it');
      assert.equal(as({ isListening: true, status: NodeStatus.Dead }), base.length, 'Dead: counted');
      inner.coarseOf = () => [];
      assert.equal(as(alive), base.length, 'thin in both windows: counted');
      // A raised symptom is judged on any send, so a node it is shown for on
      // a 24 h window too thin to RAISE is rated, not "not rated" (review).
      inner.coarseOf = () => missedReplyRing(Date.now()).slice(-3).map((b) => ({ ...b, dTx: 1, dTimeout: 1, dRx: 0 }));
      assert.equal(as(alive), base.length, 'three sends, nothing raised: counted');
      const id0 = base[0].nodeId;
      const k0 = `${id0}:missed-replies`;
      inner.symptomState.set(k0, { since: Date.now() - 3_600_000, lastSeen: Date.now(), hits: 1 });
      assert.equal(as(alive), base.length, 'an arming entry is not raised: still counted');
      inner.symptomState.set(k0, { since: Date.now() - 3_600_000, lastSeen: Date.now(), hits: 1, raised: true });
      try {
        assert.equal(as(alive), base.length - 1, 'raised and judged on three sends: rated');
        assert.ok(zd.symptoms().some((x) => x.kind === 'missed-replies' && x.nodeId === id0), 'and shown, on the same tick');
        // The roster is polled every 2 s and the engine ticks every 10 s. Read
        // Dead between ticks, the node keeps the verdict its shown symptom
        // came from (review: it was shown and counted at once).
        // Read not listening between ticks, the same (review: only Dead was pinned).
        inner.lastNodes = base.map((n) => ({ ...n, ...alive, ...(n.nodeId === id0 ? { isListening: false } : {}) }));
        assert.equal(count(), base.length - 1, 'read not listening between ticks: still rated, as shown');
        const deadNow = base.map((n) => ({ ...n, ...alive, ...(n.nodeId === id0 ? { status: NodeStatus.Dead } : {}) }));
        inner.lastNodes = deadNow;
        assert.equal(count(), base.length - 1, 'read Dead between ticks: still rated, as shown');
        tick(deadNow);
        assert.ok(!zd.symptoms().some((x) => x.kind === 'missed-replies' && x.nodeId === id0), 'the next tick holds it, not shown');
        assert.equal(count(), base.length, 'and counts it');
      } finally {
        inner.symptomState.delete(k0);
      }
    } finally {
      inner.evidence = real.evidence;
      inner.baselines = real.baselines;
      inner.lastNodes = real.lastNodes;
      inner.coarseOf = real.coarseOf;
    }
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a network change forgets the missed-replies verdicts of the old mesh until the new one is judged (v0.82.0 review)', async () => {
  // The wipe sits beside lastSymptoms' reset: a node id the old mesh rated is
  // a different device on the new one, so it is unmeasured until a tick of the
  // new mesh rates it.
  const ha = fakeHa();
  const logged: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-mrn-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 600_000, routePollMs: 600_000, evidenceSampleMs: 600_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null, log: (m: unknown) => { logged.push(String(m)); },
  });
  try {
    await waitFor(() => zd.snapshot().length > 0);
    const inner = zd as unknown as { runEngine: (now: number) => void; evidence: (id: number) => unknown[]; baselines: unknown;
      lastNodes: NodeSnapshot[]; coarseOf: (id: number) => readonly CoarseBucket[]; refresh: () => Promise<void> };
    const ready = { timeoutNormal: () => ({ ready: true }), rttNormal: () => ({ ready: true }), rssiNormal: () => ({ ready: true }) };
    inner.evidence = () => [];
    inner.coarseOf = () => missedReplyRing(Date.now());
    const base = zd.snapshot().filter((n) => !n.isController).map((n) => ({ ...n, isListening: true, status: NodeStatus.Alive }));
    const count = () => { const b = inner.baselines; inner.baselines = ready; try { return zd.engineStatus().timeoutWindowBlind; } finally { inner.baselines = b; } };
    inner.lastNodes = base;
    inner.runEngine(Date.now());
    assert.equal(count(), 0, 'fixture guard: rated on the old mesh');
    homeOverride = HOME + 1;
    await inner.refresh();
    await waitFor(() => logged.some((l) => /network changed/.test(l)));
    inner.lastNodes = base;                              // the new mesh numbers its nodes the same way
    assert.equal(count(), base.length, 'no tick of the new mesh has judged them');
  } finally {
    homeOverride = null;
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an edge-cluster, chatty-device or ghost-suspect episode books no verification burst, at its open or its confirmation; a return-path-degraded episode on the same node books five at each (v0.82.0 review)', async () => {
  // No reading can score an episode of a kind whose recovery metric is none,
  // so its probes could never score it; for an edge cluster they went to the
  // head repeater its members degrade through. The episode still opens and
  // closes: the refused-misdiagnosis path and REMEDY's unscored tally hang on
  // it.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-mnb-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 600_000, routePollMs: 600_000, evidenceSampleMs: 600_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const M = 60_000;
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
    // A ghost-suspect's node is Dead when its episode opens, and back by its
    // confirmation; still a ping candidate, so it opens.
    const dead = listening.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Dead } : n));
    let roster = listening;
    const shadow = zd as unknown as { snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void };
    shadow.snapshot = () => roster;
    zd.setAutoPingSnapshot(runningAutoPing);
    assert.equal(zd.probeable(7), true, 'fixture guard: a listening, probeable node');
    const openOf = (kind: string) => (zd.openEpisodes() ?? []).filter((e) => e.nodeId === 7 && e.kind === kind).length;
    // The runner's lane (index.ts: verifyRequests → drainVerifyRequests), run dry.
    const drain = (from: number): number => {
      let n = 0;
      for (let k = 0; k < 8; k++) n += zd.drainVerifyRequests(from + k * 80_000).filter((e) => e.id === 7).length;
      return n;
    };
    for (const [i, kind] of (['edge-cluster', 'chatty-device', 'ghost-suspect', 'return-path-degraded'] as const).entries()) {
      const t0 = 1_800_000_000_000 + i * 3_600_000;
      const want = kind === 'return-path-degraded' ? 5 : 0;
      const symptom = { kind, nodeId: 7, ...(kind === 'edge-cluster' ? { members: [8, 9] } : {}), severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
      roster = kind === 'ghost-suspect' ? dead : listening;
      shadow.updateEpisodes([symptom], t0);
      roster = listening;
      assert.equal(openOf(kind), 1, `${kind}: fixture guard, the episode opened`);
      assert.equal(zd.verifyOwedFor(7), want, `${kind}: probes owed at its open (DETAIL, REMEDY)`);
      assert.equal(zd.verifyOwedCount(), want === 0 ? 0 : 1, `${kind}: the fleet count (ENGINE verify-owed, the probe line)`);
      assert.equal(drain(t0), want, `${kind}: probes handed to the runner at its open`);
      // Absent from t0+10m; its confirmation burst falls due five minutes on.
      shadow.updateEpisodes([], t0 + 10 * M);
      shadow.updateEpisodes([], t0 + 15 * M);
      assert.equal(openOf(kind), 1, `${kind}: fixture guard, still confirming`);
      assert.equal(zd.verifyOwedFor(7), want, `${kind}: probes owed at its confirmation`);
      assert.equal(drain(t0 + 15 * M), want, `${kind}: probes handed to the runner at its confirmation`);
      shadow.updateEpisodes([], t0 + 22 * M);
      assert.equal(openOf(kind), 0, `${kind}: the episode still closes`);
    }
    assert.equal(zd.unverifiableCount('edge-cluster') + zd.unverifiableCount('chatty-device') + zd.unverifiableCount('ghost-suspect'), 3,
      'each metric-none closure still reaches the unscored tally');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a metric-none episode opening on a node already owed probes leaves them as they were: a scored burst mid-way, an rtt-degraded confirmation; a scored confirmation burst is booked once (v0.82.0 review)', async () => {
  // Through 0.81.0 the metric-none open topped the scored burst back up to
  // five and relabelled its next probe `burst start`; it must neither top it
  // up nor withdraw it. And the helper's acceptance is what marks a
  // confirmation burst sent: a burst booked but not marked is booked again on
  // every tick of its window.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-mnm-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 600_000, routePollMs: 600_000, evidenceSampleMs: 600_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const M = 60_000;
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
    const shadow = zd as unknown as { snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void };
    const priv = zd as unknown as { requestRttConfirms: (s: Map<number, { t: number; raw: number }>, now: number) => void };
    shadow.snapshot = () => listening;
    zd.setAutoPingSnapshot(runningAutoPing);
    const sym = (kind: string, sinceMs: number) => ({ kind, nodeId: 7, ...(kind === 'edge-cluster' ? { members: [8, 9] } : {}), severity: 'warn', sinceMs, basis: 'measured', evidence: [], narrative: '' });
    for (const [i, kind] of (['edge-cluster', 'chatty-device', 'ghost-suspect'] as const).entries()) {
      const t0 = 1_800_000_000_000 + i * 3_600_000;
      const scored = sym('return-path-degraded', t0);
      shadow.updateEpisodes([scored], t0);
      assert.deepEqual(zd.drainVerifyRequests(t0).filter((e) => e.id === 7), [{ id: 7, first: true }], `${kind}: fixture guard, the scored burst starts`);
      zd.drainVerifyRequests(t0 + 80_000);
      assert.equal(zd.verifyOwedFor(7), 3, `${kind}: fixture guard, two of five sent`);
      shadow.updateEpisodes([scored, sym(kind, t0 + 170_000)], t0 + 170_000);
      assert.equal(zd.verifyOwedFor(7), 3, `${kind}: the scored burst is neither topped up nor withdrawn`);
      assert.deepEqual(zd.drainVerifyRequests(t0 + 200_000).filter((e) => e.id === 7), [{ id: 7, first: false }], `${kind}: its next probe is not a burst start`);
      for (let k = 1; k < 8; k++) zd.drainVerifyRequests(t0 + 200_000 + k * 80_000);
      // Both absent from +10 min; the scored confirmation burst falls due at +15.
      shadow.updateEpisodes([], t0 + 10 * M);
      shadow.updateEpisodes([], t0 + 15 * M);
      assert.equal(zd.verifyOwedFor(7), 5, `${kind}: fixture guard, the scored confirmation burst is booked`);
      zd.drainVerifyRequests(t0 + 15 * M);
      shadow.updateEpisodes([], t0 + 16 * M);
      assert.equal(zd.verifyOwedFor(7), 4, `${kind}: booked once, not again on the next tick`);
      for (let k = 0; k < 8; k++) zd.drainVerifyRequests(t0 + 16 * M + k * 80_000);
      shadow.updateEpisodes([], t0 + 30 * M);
      assert.equal((zd.openEpisodes() ?? []).filter((e) => e.nodeId === 7).length, 0, `${kind}: fixture guard, both closed`);
      // An owed rtt-degraded confirmation stays one probe: through 0.81.0 the
      // metric-none open rewrote it into a five-probe episode burst, logged
      // `burst start` and shown on DETAIL as episode evidence owed.
      priv.requestRttConfirms(new Map([[7, { t: t0 + 31 * M, raw: 300 }]]), t0 + 31 * M);
      assert.equal(zd.verifyOwedCount(), 1, `${kind}: fixture guard, one confirmation owed`);
      shadow.updateEpisodes([sym(kind, t0 + 31 * M)], t0 + 31 * M);
      assert.equal(zd.verifyOwedFor(7), 0, `${kind}: still no episode evidence owed (DETAIL, REMEDY)`);
      assert.deepEqual(zd.drainVerifyRequests(t0 + 31 * M).filter((e) => e.id === 7), [{ id: 7, first: false, confirm: true }], `${kind}: the confirmation goes out as one`);
      assert.equal(zd.verifyOwedCount(), 0, `${kind}: and nothing more is owed`);
      shadow.updateEpisodes([], t0 + 32 * M);
      shadow.updateEpisodes([], t0 + 50 * M);
      assert.equal((zd.openEpisodes() ?? []).filter((e) => e.nodeId === 7).length, 0, `${kind}: fixture guard, closed`);
    }
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an edge-cluster or chatty-device card on a node that owes another episode\'s burst draws no owed line: its score never comes (v0.82.0 review)', async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-mrm-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
    const shadow = zd as unknown as { snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void };
    shadow.snapshot = () => listening;
    zd.setAutoPingSnapshot(runningAutoPing);
    // Each beside a scored kind on the same node, which books the burst: a
    // metric-none episode books none of its own.
    for (const [kind, scored] of [['edge-cluster', 'return-path-degraded'], ['chatty-device', 'rtt-degraded']] as const) {
      const t0 = 1_800_000_000_000 + (kind === 'edge-cluster' ? 0 : 3_600_000);
      const symptom = { kind, nodeId: 7, ...(kind === 'edge-cluster' ? { members: [8, 9] } : {}), severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
      const other = { kind: scored, nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
      shadow.updateEpisodes([symptom, other], t0);
      assert.equal((zd.openEpisodes() ?? []).filter((e) => e.nodeId === 7 && e.kind === kind).length, 1, `${kind}: fixture guard, the episode opened`);
      assert.equal(zd.verifyOwedFor(7), 5, `${kind}: fixture guard, the node owes the ${scored} episode's burst`);
      const data = (s: Symptom): DataProvider => ({ ...mockData({ nodes: listening }), symptoms: () => [s],
        probeable: (id: number) => zd.probeable(id), verifyOwedFor: (id: number) => zd.verifyOwedFor(id), autoPingState: () => zd.autoPingState() } as DataProvider);
      const card = (s: Symptom): string => renderRemedy({ view: mkView({ screen: 'remedy', cols: 160, rows: 40 }), data: data(s), visibleNodes: listening, filtering: false, actionsEnabled: true })
        .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
      const live = (s: typeof symptom | typeof other): Symptom => ({ ...s, sinceMs: Date.now() - 20 * 60_000, narrative: 'x' }) as Symptom;
      assert.match(card(live(other)), /○ 5 verification probes still owed — the score is pending, not absent/, `${kind}: fixture guard, the ${scored} card on the same node draws it`);
      assert.doesNotMatch(card(live(symptom)), /still owed|score pending|owed — pending/, `${kind}: no owed line`);
      for (let k = 0; k < 8; k++) zd.drainVerifyRequests(t0 + k * 80_000);
      assert.equal(zd.verifyOwedFor(7), 0, `${kind}: fixture guard, run dry before the next kind`);
    }
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a metric-none episode closes unscored, and its card names that cause through the real provider, not too few readings (v0.82.0 review)', async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-mrt-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const tdp = createTuiDataProvider({ zwaveData: buildZwaveDataSource(zd as never), refreshMs: 60_000, log: () => {} } as never);
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
    const shadow = zd as unknown as { snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void };
    shadow.snapshot = () => listening;
    zd.setAutoPingSnapshot(runningAutoPing);
    // The mesh-scoped kinds open episodes too (nodeId null), and their metric is none (review).
    for (const [i, kind] of (['ghost-suspect', 'chatty-device', 'edge-cluster', 'mesh-interference', 'controller-degraded'] as const).entries()) {
      const t0 = 1_800_000_000_000 + i * 3_600_000;
      const meshScoped = kind === 'mesh-interference' || kind === 'controller-degraded';
      const symptom = { kind, nodeId: meshScoped ? null : 7, ...(kind === 'edge-cluster' ? { members: [8, 9] } : {}), severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
      shadow.updateEpisodes([symptom], t0);
      shadow.updateEpisodes([], t0 + 60_000);
      shadow.updateEpisodes([], t0 + 12 * 60_000);
      assert.equal(zd.unverifiableCount(kind), 1, `${kind}: fixture guard, one closure in the plain counter`);
      assert.equal(zd.unverifiableTransientCount(kind) + zd.unverifiableUndersampledCount(kind) + zd.unverifiableUnprobeableCount(kind), 0,
        `${kind}: fixture guard, filed under no structural counter`);
      const live = { ...symptom, sinceMs: Date.now() - 20 * 60_000, narrative: 'x' } as Symptom;
      const out = renderRemedy({ view: mkView({ screen: 'remedy', cols: 160, rows: 40 }), data: { ...tdp.provider, symptoms: () => [live] } as DataProvider,
        visibleNodes: listening, filtering: false, actionsEnabled: true }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
      assert.match(out, /○ 1 past episode of this kind closed unscored — the kind has no recovery metric; by design, not a gap/, `${kind}:\n${out}`);
      assert.doesNotMatch(out, /too few readings|could not be scored/, `${kind}`);
    }
  } finally {
    tdp.stop();
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a raised missed-replies held while its node reads not listening pauses learning as HELD, not arming, beside a REMEDY with no card (v0.82.0 review)', async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-mrh-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const tdp = createTuiDataProvider({ zwaveData: buildZwaveDataSource(zd as never), refreshMs: 60_000, log: () => {} } as never);
  const M = 60_000;
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const priv = zd as unknown as { runEngine: (now: number) => void; lastNodes: NodeSnapshot[];
      evidenceStore: { coarseForNode: (id: number) => CoarseBucket[] }; symptomState: Map<string, { raised?: true; held?: true; lastSeen: number }> };
    const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
    const deaf = listening.map((n) => (n.nodeId === 7 ? { ...n, isListening: false } : n));
    const t0 = Date.now();
    const shape = missedReplyRing(t0);
    priv.evidenceStore.coarseForNode = (id) => (id === 7 ? shape : []);
    // DETAIL draws the hold inside its EVIDENCE block, which needs coverage.
    const cov = { firstSeenAt: t0 - 3_600_000, samples: 500, freshSamples: 480, statusFeedLive: true, statsFeedLive: true,
      probesAsked: 0, probesAnswered: 0, probesSelfProven: 0, probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0,
      probesReadAsked: 0, probesReadAnswered: 0, laneEpoch: 1_000, creditEpoch: 1_000 };
    const strip = (ls: string[]): string => ls.map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
    const paused = (nodes: NodeSnapshot[]): string[] => strip(renderDetail({ view: mkView({ screen: 'detail', cols: 140, rows: 300, selected: nodes.findIndex((n) => n.nodeId === 7) }),
      data: { ...tdp.provider, evidenceCoverage: () => cov as never } as DataProvider, visibleNodes: nodes, filtering: false, actionsEnabled: true }))
      .split('\n').filter((l) => /Learning is PAUSED/.test(l)).map((l) => l.trim());
    const remedy = (nodes: NodeSnapshot[]): string => strip(renderRemedy({ view: mkView({ screen: 'remedy', cols: 160, rows: 60 }), data: tdp.provider,
      visibleNodes: nodes, filtering: false, actionsEnabled: true }));
    const card = (nodes: NodeSnapshot[]): boolean => /its replies go missing/.test(remedy(nodes));
    priv.lastNodes = listening;
    priv.runEngine(t0);
    assert.equal(zd.baselineHold(7), 'arming', 'fixture guard: the dwell runs');
    priv.runEngine(t0 + 6 * M);
    assert.equal(zd.baselineHold(7), 'symptomatic', 'fixture guard: raised and shown');
    assert.ok(card(listening), 'fixture guard: REMEDY shows the card');
    priv.lastNodes = deaf;
    priv.runEngine(t0 + 7 * M);
    const e = priv.symptomState.get('7:missed-replies');
    assert.ok(e?.raised === true && e.held === true, 'fixture guard: raised and held');
    assert.equal(zd.baselineHold(7), 'held');
    assert.deepEqual(paused(deaf), ['Learning is PAUSED — a held symptom (live, not shown) holds the baseline']);
    assert.equal(card(deaf), false, 'and REMEDY shows no card on the same tick');
    assert.match(remedy(deaf), /\n {4}#7 .* — missed-replies \(cannot be judged now\)\n/, 'but says it has not been seen to end');
    // At exactly the dwell since it was last judged, still counted, and held.
    priv.runEngine(e!.lastSeen + 5 * M);
    assert.equal(zd.baselineHold(7), 'held', 'at exactly the dwell');
    // Unjudged for longer than the dwell, it leaves the quarantine while still held.
    priv.runEngine(e!.lastSeen + 5 * M + 1);
    assert.ok(priv.symptomState.get('7:missed-replies')?.held === true, 'fixture guard: still held');
    assert.equal(zd.baselineHold(7), null);
    // A day unjudged, the hold runs out: withdrawn, not cleared (v0.82.0 review).
    const lines = () => zd.events().filter((x) => /^missed-replies (cleared|withdrawn)/.test(x.text)).map((x) => x.text);
    priv.runEngine(e!.lastSeen + 24 * 60 * M);
    assert.ok(priv.symptomState.has('7:missed-replies'), 'fixture guard: kept at exactly a day');
    assert.deepEqual(lines(), []);
    priv.runEngine(e!.lastSeen + 24 * 60 * M + 1);
    assert.equal(priv.symptomState.has('7:missed-replies'), false, 'fixture guard: gone');
    assert.deepEqual(lines(), ['missed-replies withdrawn unjudged — its hold ran out with no verdict']);
  } finally {
    tdp.stop();
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** One sample a minute over 32 minutes, 0.5 S2 resyncs a minute, the log lane
 *  dark in [darkFrom, darkTo): symptoms.test's s2 ring, through the engine. */
function s2DarkRing(now: number, darkFrom: number, darkTo: number, rtt?: (t: number, last: boolean) => number): EvidenceSample[] {
  const out: EvidenceSample[] = [];
  for (let m = 31; m >= 0; m--) {
    const t = now - m * 60_000;
    out.push({ t, dTx: 100, dTimeout: 0, dDropTx: 0, dRx: 5, dFlaps: 0, dRouteChanges: 0, dS2Resync: t >= darkFrom && t < darkTo ? null : 0.5, fresh: true,
      rtt: rtt ? rtt(t, m === 0) : 30, rssi: -60, rateKbps: 100, routeKey: 'direct', status: NodeStatus.Alive, lastSeen: null, isListening: null, isFrequentListening: null } as EvidenceSample);
  }
  return out;
}

async function s2HoldRig(runner: boolean) {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-s2h-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const tdp = createTuiDataProvider({ zwaveData: buildZwaveDataSource(zd as never), refreshMs: 60_000, log: () => {} } as never);
  const done = () => { tdp.stop(); zd.stop(); rmSync(dir, { recursive: true, force: true }); };
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
  } catch (err) { done(); throw err; }
  const priv = zd as unknown as { runEngine: (now: number) => void; lastNodes: NodeSnapshot[];
    evidenceStore: { forNode: (id: number) => EvidenceSample[] }; symptomState: Map<string, { held?: true }>;
    lastSymptoms: { kind: string; nodeId: number | null }[] };
  const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
  priv.lastNodes = listening;
  if (runner) zd.setAutoPingSnapshot(runningAutoPing);
  const T0 = Math.floor(Date.now() / 60_000) * 60_000;
  const cov = { firstSeenAt: T0 - 3_600_000, samples: 500, freshSamples: 480, statusFeedLive: true, statsFeedLive: true,
    probesAsked: 0, probesAnswered: 0, probesSelfProven: 0, probesEchoOnly: 0, probesAttribUnknown: 0, probesUnheard: 0,
    probesReadAsked: 0, probesReadAnswered: 0, laneEpoch: 1_000, creditEpoch: 1_000 };
  const paused = (): string[] => renderDetail({ view: mkView({ screen: 'detail', cols: 140, rows: 300, selected: listening.findIndex((n) => n.nodeId === 7) }),
    data: { ...tdp.provider, evidenceCoverage: () => cov as never } as DataProvider, visibleNodes: listening, filtering: false, actionsEnabled: true })
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim()).filter((l) => /Learning is PAUSED/.test(l));
  const tick = (m: number, rtt?: (t: number, last: boolean) => number) => {
    const ring = s2DarkRing(T0 + m * 60_000, T0 + 7 * 60_000, T0 + 20 * 60_000, rtt);
    priv.evidenceStore.forNode = (id) => (id === 7 ? ring : []);
    priv.runEngine(T0 + m * 60_000);
    return { held: priv.symptomState.get('7:s2-desync')?.held === true, shown: priv.lastSymptoms.some((s) => s.kind === 's2-desync' && s.nodeId === 7) };
  };
  return { zd, T0, tick, paused, done };
}

test('a carried s2-desync shown while still flagged held reads symptomatic in DETAIL, and held while not shown (v0.82.0 review)', async () => {
  const r = await s2HoldRig(false);
  try {
    let heldShown = 0;
    let heldHidden = 0;
    for (let m = 0; m <= 30; m++) {
      const { held, shown } = r.tick(m);
      if (held && shown) {
        heldShown += 1;
        assert.equal(r.zd.baselineHold(7), 'symptomatic', `m${m}: shown outranks held`);
        assert.deepEqual(r.paused(), ['Learning is PAUSED — a symptom is live, so the baseline is not folding (it must not chase the fault)'], `m${m}`);
      } else if (held) {
        heldHidden += 1;
        assert.equal(r.zd.baselineHold(7), 'held', `m${m}: held, not shown`);
      }
    }
    assert.ok(heldShown > 0, 'fixture guard: a carried tick shows the held entry');
    assert.ok(heldHidden > 0, 'fixture guard: the dark lane holds it unshown');
  } finally { r.done(); }
});

test('a held-only s2-desync with one slow round trip still reads held, not arming (v0.82.0 review)', async () => {
  // One slow round trip puts the node over its RTT line with no rtt dwell; a
  // node held only for a held entry is held whatever else applies.
  const r = await s2HoldRig(true);
  try {
    for (let m = 0; m <= 16; m++) {
      // RTT rising 0.1 ms a minute from about 34 ms; at m15 the newest trip is 900 ms.
      const { held, shown } = r.tick(m, (t, last) => (m === 15 && last ? 900 : Math.round((30 + 0.1 * ((t - r.T0) / 60_000 + 40)) * 10) / 10));
      if (m === 15) {
        assert.ok(held && !shown, 'fixture guard: held, not shown');
        assert.equal(r.zd.baselineHold(7), 'held');
        assert.deepEqual(r.paused(), ['Learning is PAUSED — a held symptom (live, not shown) holds the baseline']);
      }
    }
  } finally { r.done(); }
});

test('a routed read targets the node\'s own switch value, and nothing that merely LOOKS like one (v0.70.0)', async () => {
  const ent = (entity_id: string, unique_id: string, over: Record<string, unknown> = {}) =>
    ({ entity_id, unique_id, device_id: DEV_ID, disabled_by: null, platform: 'zwave_js', original_name: entity_id, ...over });
  const cases: Array<[string, Array<Record<string, unknown>>, string | null]> = [
    ['the switch currentValue', [ent('switch.node_seven', `${HOME}.7-37-0-currentValue`)], 'switch.node_seven'],
    ['a multilevel light', [ent('light.node_seven', `${HOME}.7-38-0-currentValue`)], 'light.node_seven'],
    // Both orders: "lowest wins" must not be "first wins" or "last wins" in disguise.
    ['the lowest endpoint wins (listed last)', [ent('switch.node_seven_2', `${HOME}.7-37-2-currentValue`), ent('switch.node_seven_1', `${HOME}.7-37-1-currentValue`)], 'switch.node_seven_1'],
    ['the lowest endpoint wins (listed first)', [ent('switch.node_seven_1', `${HOME}.7-37-1-currentValue`), ent('switch.node_seven_2', `${HOME}.7-37-2-currentValue`)], 'switch.node_seven_1'],
    ['a config-parameter switch (CC 112) is not a value to read', [ent('switch.node_seven_led', `${HOME}.7-112-0-3`)], null],
    ['node-level entities are not values', [ent('sensor.node_seven_node_status', `${HOME}.7.node_status`), ent('button.node_seven_ping', `${HOME}.7.ping`)], null],
    ['a switch_as_x wrapper is a different platform', [ent('light.node_seven', `${HOME}.7-37-0-currentValue`, { platform: 'switch_as_x' })], null],
    ['a value id naming ANOTHER node is refused', [ent('switch.node_seven', `${HOME}.9-37-0-currentValue`)], null],
    ['a disabled entity is ignored', [ent('switch.node_seven', `${HOME}.7-37-0-currentValue`, { disabled_by: 'user' })], null],
    ['no unique_id at all', [ent('switch.node_seven', '', { unique_id: undefined })], null],
  ];
  for (const [label, reg, want] of cases) {
    entityRegistry = reg;
    const ha = fakeHa();
    const zd = await bootedZwaveData(ha, { refreshMs: 60 });
    try {
      await waitFor(() => zd.snapshot().length > 0);
      assert.equal(zd.readEntityOf(7), want, label);
    } finally {
      zd.stop();
      entityRegistry = null;
    }
  }
});

/* ── v0.71.0: a route our own read changed, and the runner's death feed ──── */

/** A zwaveData with an evidence store and a ledger, plus the private handles
 *  the v0.71.0 tests drive. */
async function rerouteZd(prefix: string, extra: Record<string, unknown> = {}) {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const logged: string[] = [];
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
    log: (m: string) => { logged.push(m); }, ...extra,
  });
  const stop = () => { zd.stop(); rmSync(dir, { recursive: true, force: true }); };
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
  } catch (err) { stop(); throw err; }
  const priv = zd as unknown as {
    ourTxReport: Map<number, { until: number }>;
    noteDeadCrossing: (id: number, died: boolean) => void;
    measurementReroutes: Set<number>;
    routeChangeAccum: Map<number, number>;
    statusSubbed: Set<number>;
    lastOkAt: number | null;
    sampleEvidence: () => void;
    snapshot: () => NodeSnapshot[];
    updateEpisodes: (s: unknown[], now: number) => void;
    outcomes: { markConfounded: (n: number | null, k: string) => void };
  };
  const direct = { repeaters: [], rssi: -80, repeater_rssi: [], route_failed_between: null, protocol_data_rate: 2 };
  const failedOver = { repeaters: ['dev-9'], rssi: -60, repeater_rssi: [-58], route_failed_between: [DEV_ID, 'dev-9'], protocol_data_rate: 3 };
  const quietChange = { repeaters: ['dev-9'], rssi: -60, repeater_rssi: [-58], route_failed_between: null, protocol_data_rate: 3 };
  let tx = 10;
  let last: Record<string, unknown> = direct;
  const route = (lwr: Record<string, unknown>) => { tx += 1; last = lwr; pushStats(ha, statsEvent({ commands_tx: tx, commands_rx: tx, lwr })); };
  /** The shape zwave-js's statistics throttle gives one TX report on a quiet
   *  node: the counter increment at once, with the OLD route, then the route
   *  that report carried in the trailing emit ~250 ms later, counters unchanged. */
  const split = (lwr: Record<string, unknown>) => {
    tx += 1;
    pushStats(ha, statsEvent({ commands_tx: tx, commands_rx: tx - 1, lwr: last }));
    last = lwr;
    pushStats(ha, statsEvent({ commands_tx: tx, commands_rx: tx, lwr }));
  };
  route(direct);                                                       // the first event is a replay: the baseline route
  return { ha, dir, zd, priv, logged, route, split, direct, failedOver, quietChange, stop };
}

test('rtt-degraded is told when our probe last left and how long its answer can take: the probe stamp and the settle span the episode guard uses (v0.80.3)', async () => {
  for (const [sampleMs, span] of [[80, 30_000], [60_000, 120_000]] as const) {
    const R = await rerouteZd('zwtui-answer-', { evidenceSampleMs: sampleMs });
    try {
      const p = R.zd as unknown as { probeSettleSpanMs: () => number; lastProbeAt: Map<number, number> };
      assert.equal(p.probeSettleSpanMs(), span, `a ${sampleMs} ms sample: the answer can land ${span} ms after the send`);
      const at = Date.now() - 1_000;
      R.zd.noteMeasurementProbe(7, at, 'sweep', 'read');
      assert.equal(p.lastProbeAt.get(7), at, 'fixture guard: the stamp the detector reads');
    } finally { R.stop(); }
  }
  // The detector's two inputs come from exactly these, on the engine's one call.
  const here = dirname(fileURLToPath(import.meta.url));
  const code = readFileSync(resolve(here, '../src/zwave/zwaveData.ts'), 'utf8');
  assert.match(code, /^ *measuredProbeAt: \(id\) => this\.lastProbeAt\.get\(id\) \?\? null,$/m);
  assert.match(code, /^ *probeAnswerSpanMs: this\.probeSettleSpanMs\(\),$/m);
  assert.match(code, /^ *return at == null \? null : at \+ this\.probeSettleSpanMs\(\);$/m, 'the episode settle guard reads the same span');
});

test('a route change is LOGGED, one line per node per 10 min: the first change of a burst at once, the newest after the spacing, and what is still held at shutdown (v0.80.3)', async () => {
  const R = await rerouteZd('zwtui-routelog-');
  try {
    const lines = () => R.logged.filter((l) => l.startsWith('route: '));
    R.route(R.quietChange);
    // The fixture's repeater device is not on its roster, so its node id is not known here.
    assert.equal(lines().length, 1);
    assert.match(lines()[0], /^route: node 7 via \d+ at 100k \(was direct at 40k\)$/, 'the real stats path logs it, with the route it left');
    R.route(R.direct);
    R.route(R.quietChange);
    assert.equal(lines().length, 1, 'two more inside the spacing: held back');
    const p = R.zd as unknown as {
      routeLog: Map<number, { at: number; held: { n: number; firstAt: number; lastAt: number } | null }>;
      flushRouteLog: (now: number, force?: boolean) => void;
      logRouteChange: (id: number, from: unknown, to: unknown, now: number) => void;
    };
    const e = p.routeLog.get(7)!;
    assert.equal(e.held?.n, 2);
    p.flushRouteLog(e.at + 10 * 60_000 - 1);
    assert.equal(lines().length, 1, 'not before the spacing has passed');
    const due = e.at + 10 * 60_000;
    p.flushRouteLog(due);
    const last = lines()[1];
    assert.match(last, /^route: node 7 via \d+ at 100k since \d\d:\d\d:\d\dZ — the newest of 2 changes from \d\d:\d\d:\d\dZ held back by the one-line-per-10-min spacing$/);
    assert.equal(p.routeLog.get(7)?.held, null, 'and the count starts again');
    p.flushRouteLog(due + 10 * 60_000);
    assert.equal(p.routeLog.has(7), false, 'nothing held and the spacing passed: forgotten');
    // Held, then a change after the spacing: the held one is logged first, in
    // order, with when the burst began and when its newest change came, and
    // the new one waits its turn behind the line just written.
    const r9 = { repeaters: [9], protocolDataRate: 3, rssi: null, repeaterRSSI: [], routeFailedBetween: null };
    const dir = { repeaters: [], protocolDataRate: 1, rssi: null, repeaterRSSI: [], routeFailedBetween: null };
    const t = Date.UTC(2026, 11, 3, 18, 40, 0);
    p.logRouteChange(8, dir, r9, t);
    p.logRouteChange(8, r9, dir, t + 60_000);
    p.logRouteChange(8, dir, r9, t + 2 * 60_000);
    p.logRouteChange(8, r9, dir, t + 3 * 60_000);
    p.logRouteChange(8, dir, r9, t + 11 * 60_000);
    assert.deepEqual(lines().slice(2), [
      'route: node 8 via 9 at 100k (was direct at 9.6k)',
      'route: node 8 direct at 9.6k since 18:43:00Z — the newest of 3 changes from 18:41:00Z held back by the one-line-per-10-min spacing',
    ]);
    assert.equal(p.routeLog.get(8)?.held?.n, 1, 'held: one line per node per spacing');
    // The evidence sampler's tick logs a held change once its spacing has passed.
    p.routeLog.set(8, { at: Date.now() - 10 * 60_000, held: { n: 1, firstAt: t + 11 * 60_000, lastAt: t + 11 * 60_000, lwr: r9 } as never });
    (R.zd as unknown as { sampleEvidence: () => void }).sampleEvidence();
    assert.equal(lines()[4], 'route: node 8 via 9 at 100k since 18:51:00Z — the newest of 1 change from 18:51:00Z held back by the one-line-per-10-min spacing');
    // And shutdown logs what is still held.
    p.logRouteChange(8, r9, dir, Date.now());
    assert.equal(lines().length, 5);
  } finally { R.stop(); }
  assert.match(R.logged.filter((l) => l.startsWith('route: ')).at(-1)!, /^route: node 8 direct at 9\.6k since .* the newest of 1 change /, 'stop() logs the held change');
});

test('a held route change is logged on the sampler tick even while the stats cache is stale (v0.80.3 review)', async () => {
  const R = await rerouteZd('zwtui-routelog-stale-');
  try {
    const lines = () => R.logged.filter((l) => l.startsWith('route: '));
    const p = R.zd as unknown as { routeLog: Map<number, unknown>; sampleEvidence: () => void; lastOkAt: number | null };
    const r9 = { repeaters: [9], protocolDataRate: 3, rssi: null, repeaterRSSI: [], routeFailedBetween: null };
    const before = lines().length;
    p.routeLog.set(8, { at: Date.now() - 10 * 60_000, held: { n: 1, firstAt: Date.now() - 60_000, lastAt: Date.now() - 60_000, lwr: r9 } });
    p.lastOkAt = null; // the wedge guard: this tick takes no sample
    p.sampleEvidence();
    assert.equal(lines().length, before + 1, 'the held line is due whether or not the tick samples');
  } finally { R.stop(); }
});

test('a SWEEP routed read that fails over is ours: logged, counted into the node\'s reroutes, and kept out of route churn (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-');
  try {
    const churn0 = R.priv.routeChangeAccum.get(7) ?? 0;
    R.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    R.route(R.failedOver);
    assert.equal(R.priv.measurementReroutes.has(7), true, 'marked for the confound guard');
    assert.equal(R.priv.routeChangeAccum.get(7) ?? 0, churn0, 'not route CHURN: our own failover is not the mesh re-routing');
    assert.equal(R.zd.evidenceCoverage(7)?.probeReroutes, 1, 'counted into the persisted stored-route failovers');
    assert.ok(R.logged.some((l) => /auto-ping: node 7's stored route failed on our sweep routed read and the controller delivered it by another/.test(l)),
      JSON.stringify(R.logged));
  } finally { R.stop(); }
});

test('a route change our read did NOT cause — a NoOp probe, a read past the grace, a read that did not fail over, or no probe at all — is route churn as before and confounds nothing (v0.71.0)', async () => {
  const cases: Array<[string, (zd: ZwaveData) => void, 'failedOver' | 'quietChange']> = [
    ['a NoOp cannot compute a route', (zd) => zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'ping'), 'failedOver'],
    ['a read long past the answer grace', (zd) => zd.noteMeasurementProbe(7, Date.now() - 100_000, 'sweep', 'read'), 'failedOver'],
    ['a read that did not fail over only REVEALED the change', (zd) => zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read'), 'quietChange'],
    ['no probe of ours at all', () => {}, 'failedOver'],
  ];
  for (const [label, arrange, lwr] of cases) {
    const R = await rerouteZd('zwtui-reroute-not-');
    try {
      const churn0 = R.priv.routeChangeAccum.get(7) ?? 0;
      arrange(R.zd);
      R.route(lwr === 'failedOver' ? R.failedOver : R.quietChange);
      assert.equal(R.priv.routeChangeAccum.get(7) ?? 0, churn0 + 1, `${label}: still route churn`);
      assert.equal(R.priv.measurementReroutes.has(7), false, `${label}: not ours`);
      assert.equal(R.zd.evidenceCoverage(7)?.probeReroutes ?? 0, 0, `${label}: not a stored-route failover of ours`);
    } finally { R.stop(); }
  }
});

test('a VERIFICATION read that fails over is ours, but only the sweep feeds the persisted reroute count (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-verify-');
  try {
    R.zd.noteMeasurementProbe(7, Date.now(), 'verify', 'read');
    R.route(R.failedOver);
    assert.equal(R.priv.measurementReroutes.has(7), true, 'it still confounds');
    assert.equal(R.zd.evidenceCoverage(7)?.probeReroutes ?? 0, 0, 'a symptom-correlated burst stays out of the comparable count');
    assert.ok(R.logged.some((l) => /failed on our verification routed read/.test(l)));
  } finally { R.stop(); }
});

test('our read\'s failover confounds the node\'s open rate, RTT, signal, return-path and route-churn episodes — not dead-flap, quiet-node or s2-desync — and is consumed by one engine pass (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-confound-');
  try {
    const real = R.priv.snapshot();
    const asAlive = real.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: true } : n));
    R.priv.snapshot = () => asAlive;
    const marked: Array<[number | null, string]> = [];
    const orig = R.priv.outcomes.markConfounded.bind(R.priv.outcomes);
    R.priv.outcomes.markConfounded = (n, k) => { marked.push([n, k]); orig(n, k); };
    const t0 = 1_800_000_000_000;
    const kinds = ['rate-fallback', 'rtt-degraded', 'weak-signal', 'return-path-degraded', 'chronic-return-path',
      'dead-flap', 'route-churn', 'quiet-node', 's2-desync'];
    const syms = kinds.map((kind) => ({ kind, nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' }));
    R.priv.updateEpisodes(syms, t0);                                    // episodes open, nothing re-routed
    assert.equal(marked.length, 0, 'fixture guard: nothing is confounded before the failover');
    const open = new Set((R.zd.openEpisodes() ?? []).filter((e) => e.nodeId === 7).map((e) => e.kind));
    R.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    R.route(R.failedOver);
    R.priv.updateEpisodes(syms, t0 + 60_000);
    assert.deepEqual([...open].sort(), [...kinds].sort(), 'fixture guard: every kind has an open episode');
    const hit = [...new Set(marked.filter(([n]) => n === 7).map(([, k]) => k))].sort();
    assert.deepEqual(hit, ['chronic-return-path', 'rate-fallback', 'return-path-degraded', 'route-churn', 'rtt-degraded', 'weak-signal'],
      'the kinds a new route can clear by itself, and route-churn, whose accumulator our failover is kept out of');
    R.priv.lastOkAt = Date.now();
    R.priv.sampleEvidence();
    assert.equal(R.priv.measurementReroutes.size, 0, 'consumed by the engine pass, not latched');
  } finally { R.stop(); }
});

test('our read\'s failover confounds a route-sensitive episode that opens AFTER it, from the detectors\' lookback before its dwell\'s nominal maturity (v0.78.0)', async () => {
  // A confirmation's answer that failed over can be the second slow round trip
  // that starts rtt-degraded, and a sweep read can fail over during a dwell.
  // The failover's own engine pass consumes measurementReroutes with no
  // episode open yet, so the open itself must see it. A chronic dwell runs for
  // days, and a failover that long before it could mature did not start it.
  // An open held past maturity (subsumed by a mesh event, a pass the symptom
  // was missing from, a window too thin to evaluate) keeps the whole dwell;
  // an episode re-opened on a dwell that already had one counts from then.
  const H = 3_600_000;
  const M = 60_000;
  type Case = [string, string, 'verify' | 'sweep', number, number | null, number, string[],
    { gap?: boolean; prior?: { since: number; open: number; beforeFailover?: boolean } }?];
  // label, kind, lane, dwell start, first seen (subsumed) or null, open — all
  // relative to the failover — what is confounded, and: the symptom missing
  // for a pass after it was first seen; an episode opened and closed earlier
  // on the key (on this dwell or an older one)
  const cases: Case[] = [
    ['nine minutes before the dwell began', 'rtt-degraded', 'verify', 9 * M, null, 14 * M, ['rtt-degraded']],
    ['eleven minutes before it', 'rtt-degraded', 'verify', 11 * M, null, 16 * M, []],
    ['a sweep read during the dwell', 'route-churn', 'sweep', -2 * M, null, 3 * M, ['route-churn']],
    ['the breach it started, opened late behind a mesh event', 'rtt-degraded', 'verify', 0, 5 * M, 20 * M, ['rtt-degraded']],
    ['the same, the symptom missing for a pass meanwhile', 'rtt-degraded', 'verify', 0, 5 * M, 20 * M, ['rtt-degraded'], { gap: true }],
    ['the same, after an episode on an older dwell', 'rtt-degraded', 'verify', 0, 5 * M, 20 * M, ['rtt-degraded'], { prior: { since: -3 * H, open: -2 * H } }],
    ['a first open 36 hours into a dwell its window could not evaluate', 'return-path-degraded', 'verify', -6 * H, null, 30 * H, ['return-path-degraded']],
    ['an episode re-opened 30 hours on, on a dwell that began before it', 'return-path-degraded', 'verify', -6 * H, null, 30 * H, [], { prior: { since: -6 * H, open: M } }],
    ['the same, its first episode opened and closed before the failover', 'return-path-degraded', 'verify', -6 * H, null, 30 * H, [], { prior: { since: -6 * H, open: -5 * H, beforeFailover: true } }],
    ['25 minutes before a weak-signal dwell, inside its event lookback', 'weak-signal', 'verify', 25 * M, null, 30 * M, ['weak-signal']],
    ['35 minutes before one', 'weak-signal', 'verify', 35 * M, null, 40 * M, []],
    ['40 hours before a chronic dwell matured', 'chronic-return-path', 'verify', -8 * H, null, 40 * H, []],
    ['in the quarter hour before one matured', 'chronic-return-path', 'verify', 14 * M - 48 * H, null, 14 * M, ['chronic-return-path']],
  ];
  for (const [label, kind, lane, sinceOff, seenOff, openOff, want, o = {}] of cases) {
    const R = await rerouteZd('zwtui-reroute-open-');
    try {
      const asAlive = R.priv.snapshot().map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: true } : n));
      R.priv.snapshot = () => asAlive;
      const marked: string[] = [];
      const orig = R.priv.outcomes.markConfounded.bind(R.priv.outcomes);
      R.priv.outcomes.markConfounded = (n, k) => { if (n === 7) marked.push(k); orig(n, k); };
      const at = Date.now();
      const open7 = () => (R.zd.openEpisodes() ?? []).filter((e) => e.nodeId === 7);
      const syms = (since: number, subsumedBy?: string) => [kind, 'quiet-node'].map((k) => ({ kind: k, nodeId: 7, severity: 'watch', sinceMs: since, basis: 'measured', evidence: [], narrative: '', ...(subsumedBy ? { subsumedBy } : {}) }));
      const prior = () => {
        const t0 = at + o.prior!.open;
        R.priv.updateEpisodes(syms(at + o.prior!.since), t0);
        assert.equal(open7().length, 2, `${label}: fixture guard, the earlier episode opened`);
        for (let t = t0 + M; t < t0 + 2 * H && open7().length > 0; t += M) R.priv.updateEpisodes([], t);
        assert.equal(open7().length, 0, `${label}: fixture guard, and closed`);
        marked.length = 0;
      };
      if (o.prior?.beforeFailover) prior();
      R.zd.noteMeasurementProbe(7, at, lane, 'read');
      R.route(R.failedOver);
      R.priv.lastOkAt = Date.now();
      R.priv.sampleEvidence(); // the failover's own engine pass, with nothing open
      assert.equal(R.priv.measurementReroutes.size, 0, `${label}: fixture guard, that pass consumed the mark`);
      if (o.prior && !o.prior.beforeFailover) prior();
      const since = at + sinceOff;
      if (seenOff != null) {
        R.priv.updateEpisodes(syms(since, 'ctrl'), at + seenOff);
        assert.equal(open7().length, 0, `${label}: fixture guard, nothing opens while subsumed`);
        if (o.gap) R.priv.updateEpisodes([], at + seenOff + 10_000);
      }
      R.priv.updateEpisodes(syms(since), at + openOff);
      assert.deepEqual(new Set(open7().map((e) => e.kind)), new Set([kind, 'quiet-node']), `${label}: fixture guard`);
      assert.deepEqual([...new Set(marked)], want, `${label}: only a route-sensitive kind, only inside the reach`);
    } finally { R.stop(); }
  }
});

test('recordProbeResult forwards the frame, and evidenceCoverage carries the read counters (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-probe-frame-');
  try {
    R.zd.recordProbeResult(7, true, 'echo-only', 'read');
    R.zd.recordProbeResult(7, false, 'echo-only', 'read');
    R.zd.recordProbeResult(7, true, 'echo-only', 'ping');
    const cov = R.zd.evidenceCoverage(7)!;
    assert.deepEqual([cov.probesAsked, cov.probesAnswered, cov.probesReadAsked, cov.probesReadAnswered], [3, 2, 2, 1]);
  } finally { R.stop(); }
});

test('each Alive→Dead transition reaches the runner once — from the status feed, or the roster diff for a node without one (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-deaths-');
  try {
    R.zd.drainDeadEvents();
    const feed = (event: string) => { for (const h of R.ha.handlers.get('zwave_js/subscribe_node_status') ?? []) h({ event: { event } } as never); };
    R.route(R.direct);                                                 // a counted TX: the node now has a lastSeen
    const seenBefore = (R.priv as unknown as { statsByNode: Map<number, { lastSeen: number | null }> }).statsByNode.get(7)?.lastSeen ?? null;
    assert.ok(seenBefore != null, 'fixture guard: a real lastSeen to carry');
    feed('alive'); feed('dead');
    assert.deepEqual(R.zd.drainDeadEvents(), [], 'a death not yet seen to clear stays with the roster — the runner must not book it twice');
    feed('alive'); feed('alive');
    const first = R.zd.drainDeadEvents();
    assert.deepEqual(first.map((d) => d.nodeId), [7], 'one death, one entry, once it cleared — a revival is not a death');
    assert.ok(Math.abs(first[0].at - Date.now()) < 5_000, 'stamped when it was seen');
    assert.equal(first[0].seen, seenBefore, "it carries the node's lastSeen as of the death");
    assert.equal(first[0].feedLive, true, 'with its statistics feed live');
    assert.ok(first[0].clearedAt != null && first[0].clearedAt >= first[0].at, 'and when the feed saw it clear');
    assert.deepEqual(R.zd.drainDeadEvents(), [], 'drained, not latched');
    // The roster-diff fallback, for a node whose status subscription failed.
    R.priv.statusSubbed.delete(7);
    rosterNodes = [{ ...NODE7, status: 3 }];
    await waitFor(() => R.zd.snapshot().find((n) => n.nodeId === 7)?.status === NodeStatus.Dead, 4000);
    assert.deepEqual(R.zd.drainDeadEvents(), [], 'still Dead: not handed over');
    rosterNodes = [NODE7];
    await waitFor(() => R.zd.snapshot().find((n) => n.nodeId === 7)?.status === NodeStatus.Alive, 4000);
    assert.deepEqual(R.zd.drainDeadEvents().map((d) => d.nodeId), [7], 'the fallback feeds it too, once it cleared');
  } finally {
    rosterNodes = [NODE7];
    R.stop();
  }
});

test('drainVerifyRequests leaves a SKIPPED node\'s burst owed, and hands it out once the skip lifts (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-verify-skip-');
  R.zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    (R.zd as unknown as { requestVerification: (n: number) => void }).requestVerification(7);
    const t0 = 1_800_000_000_000;
    for (let i = 0; i < 10; i++) assert.deepEqual(R.zd.drainVerifyRequests(t0 + i * 80_000, (id) => id === 7), [], 'held: nothing handed out');
    assert.equal(R.zd.verifyOwedCount(), 1, 'and nothing spent — the burst is still owed');
    const got: number[] = [];
    for (let i = 10; i < 20; i++) got.push(...R.zd.drainVerifyRequests(t0 + i * 80_000).map((e) => e.id));
    assert.equal(got.length, 5, `the whole burst goes out after the hold: ${JSON.stringify(got)}`);
  } finally { R.stop(); }
});

test('only the statistics event carrying OUR read\'s TX report can be ours — a later frame\'s failover inside the grace is route churn (v0.71.0)', async () => {
  // zwave-js rewrites lwr from every frame's TX report: the ladder's retry, an
  // operator's ping or an automation's command 30 s after our read would all
  // look like our read's failover to a 90 s window alone.
  const R = await rerouteZd('zwtui-reroute-ours-');
  try {
    const churn0 = R.priv.routeChangeAccum.get(7) ?? 0;
    R.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    R.route(R.direct);                                                 // our read's own report: delivered, no change
    R.route(R.failedOver);                                             // someone else's frame fails over
    assert.equal(R.priv.measurementReroutes.has(7), false, 'the stamp was consumed by our own frame');
    assert.equal(R.priv.routeChangeAccum.get(7) ?? 0, churn0 + 1, 'the later failover is ordinary route churn');
    assert.equal(R.zd.evidenceCoverage(7)?.probeReroutes ?? 0, 0);
  } finally { R.stop(); }
});

test('a node marked Dead drops its measurement stamp — the next frame to reach it is not our probe\'s report (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-dead-');
  try {
    R.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    for (const h of R.ha.handlers.get('zwave_js/subscribe_node_status') ?? []) { h({ event: { event: 'alive' } } as never); h({ event: { event: 'dead' } } as never); }
    R.route(R.failedOver);                                             // the ladder's frame, after the death
    assert.equal(R.priv.measurementReroutes.has(7), false, 'an unacknowledged read was not delivered, by any route');
  } finally { R.stop(); }
});

test('the route event in the Log ring says when the failover was our read\'s (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-ring-');
  try {
    R.zd.noteMeasurementProbe(7, Date.now(), 'verify', 'read');
    R.route(R.failedOver);
    const ev = R.zd.events().filter((e) => e.kind === 'route' && e.nodeId === 7).map((e) => e.text);
    assert.ok(ev.some((x) => /^route → .* \(our verification routed read failed over \d+s after it went out\)$/.test(x)), JSON.stringify(ev));
  } finally { R.stop(); }
});

test('the death queue is bounded when nothing drains it — auto-ping off means no reader (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-deaths-cap-');
  try {
    const feed = (event: string) => { for (const h of R.ha.handlers.get('zwave_js/subscribe_node_status') ?? []) h({ event: { event } } as never); };
    feed('alive');
    for (let i = 0; i < 260; i++) { feed('dead'); feed('alive'); }
    const q = (R.zd as unknown as { deadEvents: unknown[] }).deadEvents;
    assert.equal(q.length, 200, 'held at the cap, oldest dropped');
    assert.equal(R.zd.drainDeadEvents().length, 200);
  } finally { R.stop(); }
});

test('a statistics event that moves no TX counter does not consume the stamp — the node\'s own report is not our read\'s TX report (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-rx-');
  try {
    R.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    pushStats(R.ha, statsEvent({ commands_tx: 11, commands_rx: 11, rssi: -55, lwr: R.direct }));   // no TX movement (an RSSI refresh)
    R.route(R.failedOver);                                             // then our read's own TX report
    assert.equal(R.priv.measurementReroutes.has(7), true, 'our read\'s failover is still ours');
  } finally { R.stop(); }
});

test('our read\'s failover is attributed when the throttle SPLITS its TX report — counters first, the route 250 ms later (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-split-');
  try {
    const churn0 = R.priv.routeChangeAccum.get(7) ?? 0;
    R.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    R.split(R.failedOver);
    assert.equal(R.priv.measurementReroutes.has(7), true, 'the trailing emit carries our read\'s route');
    assert.equal(R.priv.routeChangeAccum.get(7) ?? 0, churn0, 'and it is not route churn');
    assert.equal(R.zd.evidenceCoverage(7)?.probeReroutes, 1);
    assert.ok(R.logged.some((l) => /its open rate, RTT, signal, return-path and route-churn episodes are confounded$/.test(l)), JSON.stringify(R.logged));
  } finally { R.stop(); }
});

test('the trailing window closes: once the counters move again, or after its deadline, a failover is not ours (v0.71.0)', async () => {
  const moved = await rerouteZd('zwtui-reroute-moved-');
  try {
    const churn0 = moved.priv.routeChangeAccum.get(7) ?? 0;
    moved.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    moved.split(moved.direct);                                          // our read: delivered on the stored route
    moved.split(moved.failedOver);                                      // the next frame's report fails over
    assert.equal(moved.priv.measurementReroutes.has(7), false, 'another frame\'s TX report is not ours');
    assert.equal(moved.priv.routeChangeAccum.get(7) ?? 0, churn0 + 1);
  } finally { moved.stop(); }
  const late = await rerouteZd('zwtui-reroute-late-');
  try {
    late.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    pushStats(late.ha, statsEvent({ commands_tx: 12, commands_rx: 11, lwr: late.direct }));   // our counters…
    late.priv.ourTxReport.get(7)!.until = Date.now() - 1;                                        // …and the window lapses
    pushStats(late.ha, statsEvent({ commands_tx: 12, commands_rx: 12, lwr: late.failedOver }));
    assert.equal(late.priv.measurementReroutes.has(7), false, 'a route arriving after the window is not attributed');
  } finally { late.stop(); }
});

test('a read whose launch was refused withdraws its stamp — a later frame\'s failover is route churn (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-withdrawn-');
  try {
    const at = Date.now();
    R.zd.noteMeasurementProbe(7, at, 'sweep', 'read');
    R.zd.clearMeasurementProbe(7, at - 1);                              // a different stamp: kept
    R.zd.clearMeasurementProbe(7, at);                                  // this one never left
    R.route(R.failedOver);
    assert.equal(R.priv.measurementReroutes.has(7), false);
    assert.equal(R.zd.evidenceCoverage(7)?.probeReroutes ?? 0, 0);
  } finally { R.stop(); }
  const kept = await rerouteZd('zwtui-reroute-kept-');
  try {
    const at = Date.now();
    kept.zd.noteMeasurementProbe(7, at, 'sweep', 'read');
    kept.zd.clearMeasurementProbe(7, at - 1);
    kept.route(kept.failedOver);
    assert.equal(kept.priv.measurementReroutes.has(7), true, 'only the matching stamp is withdrawn');
  } finally { kept.stop(); }
});

test('the stamp counts dropped TX too — an RX-only report on a node with past drops does not consume it (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-drops-');
  try {
    pushStats(R.ha, statsEvent({ commands_tx: 12, commands_rx: 12, commands_dropped_tx: 2, lwr: R.direct }));
    R.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    pushStats(R.ha, statsEvent({ commands_tx: 12, commands_rx: 13, commands_dropped_tx: 2, lwr: R.direct }));   // the node's own report
    pushStats(R.ha, statsEvent({ commands_tx: 13, commands_rx: 14, commands_dropped_tx: 2, lwr: R.failedOver })); // our read
    assert.equal(R.priv.measurementReroutes.has(7), true);
  } finally { R.stop(); }
});

test('a revival clears only THAT node\'s queued deaths (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-deaths-other-');
  try {
    R.zd.drainDeadEvents();
    R.priv.noteDeadCrossing(9, true);                                   // node 9 dies and stays Dead
    R.priv.noteDeadCrossing(7, true);
    R.priv.noteDeadCrossing(7, false);                                  // node 7 revives
    assert.deepEqual(R.zd.drainDeadEvents().map((d) => d.nodeId), [7], "node 9's death is not handed over by node 7's revival");
  } finally { R.stop(); }
});

test('one TX report is judged once — a second route change inside its trailing window is route churn (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-once-');
  try {
    R.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    R.route(R.failedOver);                                              // ours, judged
    const churn0 = R.priv.routeChangeAccum.get(7) ?? 0;
    // Back to direct inside the window, still failed over (unknown repeater ids all resolve to 0, so a
    // second repeater would read as the same route).
    pushStats(R.ha, statsEvent({ commands_tx: 12, commands_rx: 12, lwr: { ...R.direct, route_failed_between: [DEV_ID, 'dev-9'] } }));
    assert.equal(R.zd.evidenceCoverage(7)?.probeReroutes, 1, 'not counted twice');
    assert.equal(R.priv.routeChangeAccum.get(7) ?? 0, churn0 + 1);
  } finally { R.stop(); }
});

test('an event whose counters moved by MORE than one TX report is not attributed — its route is a later frame\'s (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-coalesced-');
  try {
    const churn0 = R.priv.routeChangeAccum.get(7) ?? 0;
    R.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    pushStats(R.ha, statsEvent({ commands_tx: 13, commands_rx: 13, lwr: R.failedOver }));   // ours + another, coalesced
    assert.equal(R.priv.measurementReroutes.has(7), false);
    assert.equal(R.priv.routeChangeAccum.get(7) ?? 0, churn0 + 1, 'the later frame\'s failover is churn');
  } finally { R.stop(); }
});

test('a refused read also withdraws a TX report already taken for its own (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-reroute-refused-held-');
  try {
    const at = Date.now();
    R.zd.noteMeasurementProbe(7, at, 'sweep', 'read');
    pushStats(R.ha, statsEvent({ commands_tx: 12, commands_rx: 11, lwr: R.direct }));   // another frame's counters…
    R.zd.clearMeasurementProbe(7, at);                                                  // …then HA refuses our read
    pushStats(R.ha, statsEvent({ commands_tx: 12, commands_rx: 12, lwr: R.failedOver })); // that frame's route
    assert.equal(R.priv.measurementReroutes.has(7), false, 'a read that never left owns no TX report');
    assert.equal(R.zd.evidenceCoverage(7)?.probeReroutes ?? 0, 0);
  } finally { R.stop(); }
});

test('a death on a node whose statistics feed is not live says so — its lastSeen is no reading (v0.71.0)', async () => {
  const R = await rerouteZd('zwtui-deaths-feed-');
  try {
    R.zd.drainDeadEvents();
    (R.zd as unknown as { statsSubbedNodes: Set<number> }).statsSubbedNodes.delete(7);
    R.priv.noteDeadCrossing(7, true);
    R.priv.noteDeadCrossing(7, false);
    assert.deepEqual(R.zd.drainDeadEvents().map((d) => d.feedLive), [false]);
  } finally { R.stop(); }
});

/* ── v0.72.0: the owner's pause reaches the data layer ─────────────────── */

test('the HA pause toggle is read from get_states even before the registry loads, and its state_changed is never a value row (v0.72.0)', async () => {
  const { PAUSE_ENTITY } = await import('../src/zwave/autonomyPause');
  const ha = fakeHa();
  entityRegistry = [];
  extraStates = [{ entity_id: PAUSE_ENTITY, state: 'on', attributes: {}, last_changed: '2026-09-23T14:02:00.000Z' }];
  const zd = await bootedZwaveData(ha);
  try {
    await waitFor(() => zd.autonomyPause() != null);
    assert.deepEqual(zd.autonomyPause()?.by, ['ha']);
    const since = zd.autonomyPause()!.since;
    assert.ok(Math.abs(since - Date.now()) < 60_000, 'aged from when this add-on first saw it pausing, not last_changed');
    const before = zd.events().length;
    for (const h of [...(ha.handlers.get('state_changed') ?? [])]) {
      h({ event: { data: { entity_id: PAUSE_ENTITY, old_state: { state: 'on' }, new_state: { state: 'off', last_changed: '2026-09-23T15:00:00.000Z' } } } } as never);
    }
    assert.equal(zd.autonomyPause(), null, 'off clears the HA source');
    const added = zd.events().slice(0, zd.events().length - before);
    assert.ok(added.every((e) => e.kind !== 'value'), `the toggle is not logged as a device value: ${JSON.stringify(added)}`);
    assert.ok(added.some((e) => e.source === 'engine' && e.severity === 'warn' && /autonomy: RESUMED/.test(e.text)),
      'the transition reaches the Log ring at WARN');
  } finally {
    entityRegistry = null;
    extraStates = [];
    zd.stop();
  }
});

test('a toggle absent from a full read keeps a remembered pause; a deletion event forgets it (v0.72.0 review)', async () => {
  const { PAUSE_ENTITY } = await import('../src/zwave/autonomyPause');
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-pause-absent-'));
  const path = join(dir, 'autonomy.json');
  // Seeded, so the assertion below cannot pass on "never remembered" (the
  // first cut of this test did exactly that).
  writeFileSync(path, JSON.stringify({ v: 1, tui: null, ha: { last: 'on', at: 1, since: 1 } }));
  const ha = fakeHa();
  const zd = await bootedZwaveData(ha, { autonomyPath: path });
  try {
    await waitFor(() => /missing from Home Assistant's states/.test(zd.autonomyPause()?.reason ?? ''));
    assert.deepEqual(zd.autonomyPause()?.by, ['ha'], 'the full read ran and did not unpause');
    for (const h of [...(ha.handlers.get('state_changed') ?? [])]) {
      h({ event: { data: { entity_id: PAUSE_ENTITY, old_state: { state: 'on' }, new_state: null } } } as never);
    }
    assert.equal(zd.autonomyPause(), null, 'deleted');
    const { readFileSync } = await import('node:fs');
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).ha, null, 'and forgotten on disk');
  } finally { zd.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('an action is dated from its LAUNCH: a symptom that cleared while it ran is credited to it, and the episode waits for it (v0.72.0 review)', async () => {
  const R = await rerouteZd('zwtui-launch-');
  try {
    const real = R.priv.snapshot();
    R.priv.snapshot = () => real.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: true } : n));
    const oc = (R.zd as unknown as { outcomes: { openEpisodeDetails: () => { kind: string; actionKind: string | null; confounded: boolean }[] } }).outcomes;
    const t0 = 1_800_000_000_000;
    const sym = [{ kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' }];
    R.priv.updateEpisodes(sym, t0);
    R.zd.noteActionLaunched('healNode', 7, 'you', t0 + 60_000, true);          // a long heal starts
    R.priv.updateEpisodes([], t0 + 2 * 60_000);                               // the symptom clears DURING it
    R.priv.updateEpisodes([], t0 + 20 * 60_000);                              // confirmation window long past…
    assert.equal(oc.openEpisodeDetails().length, 1, '…but the episode waits for the heal');
    R.zd.recordActionOutcome('healNode', 7, true, undefined, 'you', t0 + 60_000, true);
    R.zd.noteActionSettled('healNode', 7, 'you', t0 + 60_000, t0 + 20 * 60_000);
    assert.equal(oc.openEpisodeDetails()[0].actionKind, 'healNode', 'credited: it cleared after the heal was sent');
    assert.equal(oc.openEpisodeDetails()[0].confounded, false);
    R.priv.updateEpisodes([], t0 + 29 * 60_000);
    assert.equal(oc.openEpisodeDetails().length, 1, 'the confirmation window restarts at the settle (second review)…');
    R.priv.updateEpisodes([], t0 + 31 * 60_000);
    assert.equal(oc.openEpisodeDetails().length, 0, '…and it closes a full window after it');
  } finally { R.stop(); }
});

test('FLiRS counts as listening for commands; a sleeper does not; unknown stays unknown (v0.72.0 review)', async () => {
  const R = await rerouteZd('zwtui-flirs-');
  try {
    const dl = (R.zd as unknown as { driverListening: Map<number, { isListening: boolean | null; isFrequentListening: boolean | null }> }).driverListening;
    dl.set(7, { isListening: false, isFrequentListening: true });
    assert.equal(R.zd.listensForCommands(7), true);
    dl.set(7, { isListening: false, isFrequentListening: false });
    assert.equal(R.zd.listensForCommands(7), false);
    dl.set(7, { isListening: false, isFrequentListening: null });
    assert.equal(R.zd.listensForCommands(7), null);
    dl.delete(7);
    assert.equal(R.zd.listensForCommands(7), null);
  } finally { R.stop(); }
});

test('entering a pause clears what verification owed, and nothing is owed while paused (v0.72.0)', async () => {
  const R = await rerouteZd('zwtui-pause-owed-');
  R.zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    const req = (R.zd as unknown as { requestVerification: (n: number) => boolean }).requestVerification.bind(R.zd);
    assert.equal(req(7), true);
    assert.equal(R.zd.verifyOwedCount(), 1, 'precondition: a burst is owed');
    R.zd.pauseAutonomy('tui');
    assert.equal(R.zd.verifyOwedCount(), 0, 'the pause cleared it');
    assert.equal(req(7), false, 'refused while paused');
    assert.equal(R.zd.verifyOwedCount(), 0);
    assert.deepEqual(R.zd.resumeAutonomy(), { resumed: true, stillPausedBy: null });
    assert.equal(req(7), true, 'accepted again once resumed');
  } finally { R.stop(); }
});

test('an episode open during a pause is confounded — it got none of the checks the baseline gets (v0.72.0)', async () => {
  const R = await rerouteZd('zwtui-pause-confound-');
  try {
    const real = R.priv.snapshot();
    const asAlive = real.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: true } : n));
    R.priv.snapshot = () => asAlive;
    const marked: Array<[number | null, string]> = [];
    const orig = R.priv.outcomes.markConfounded.bind(R.priv.outcomes);
    R.priv.outcomes.markConfounded = (n, k) => { marked.push([n, k]); orig(n, k); };
    const t0 = 1_800_000_000_000;
    const syms = ['rtt-degraded', 'dead-flap'].map((kind) => ({ kind, nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' }));
    R.priv.updateEpisodes(syms, t0);
    assert.equal(marked.length, 0, 'running: nothing confounded');
    R.zd.pauseAutonomy('tui');
    R.priv.updateEpisodes(syms, t0 + 30_000);
    assert.equal(marked.length, 0, 'auto-ping off: the pause changes nothing these episodes would have received (v0.72.0 review)');
    R.zd.setAutoPingSnapshot(() => ({ suppressed: 'paused' }) as never);
    R.priv.updateEpisodes(syms, t0 + 60_000);
    assert.deepEqual([...new Set(marked.map(([n, k]) => `${n}:${k}`))].sort(), ['7:dead-flap', '7:rtt-degraded'],
      'every open episode, dead-flap included: the pause is external to what it measures');
  } finally { R.stop(); }
});

test('a check burst the pause refused is still owed when the pause lifts inside its window (v0.72.0)', async () => {
  const R = await rerouteZd('zwtui-pause-burst-');
  R.zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    const real = R.priv.snapshot();
    const asAlive = real.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: true } : n));
    R.priv.snapshot = () => asAlive;
    const t0 = 1_800_000_000_000;
    const sym = [{ kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' }];
    R.priv.updateEpisodes(sym, t0);                 // open (and its onset burst)
    R.priv.updateEpisodes([], t0 + 60_000);         // gone → confirmation window
    R.zd.pauseAutonomy('tui');
    assert.equal(R.zd.verifyOwedCount(), 0, 'the pause cleared the onset burst');
    R.priv.updateEpisodes([], t0 + 60_000 + 6 * 60_000); // the after-window burst comes due while paused
    assert.equal(R.zd.verifyOwedCount(), 0, 'refused while paused');
    R.zd.resumeAutonomy();
    R.priv.updateEpisodes([], t0 + 60_000 + 7 * 60_000);
    assert.equal(R.zd.verifyOwedCount(), 1, 'the refused burst was not marked sent: it goes out after the resume');
  } finally { R.stop(); }
});

test('the ledger learns WHO acted, dated from the launch; a death ≤15 min after an operator action is counted, a later one is not (v0.72.0)', async () => {
  const R = await rerouteZd('zwtui-actor-');
  try {
    const real = R.priv.snapshot();
    let status = NodeStatus.Alive;
    R.priv.snapshot = () => real.map((n) => (n.nodeId === 7 ? { ...n, status, isListening: true } : n));
    const oc = (R.zd as unknown as { outcomes: { openEpisodeDetails: () => { kind: string; actionKind: string | null; confounded: boolean }[];
      actorArms: (k: string) => { origin: string; killedAfter: number }[] } }).outcomes;
    const t0 = 1_800_000_000_000;
    const sym = [{ kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' }];
    R.priv.updateEpisodes(sym, t0);
    R.zd.recordActionOutcome('refreshValues', 7, true, undefined, 'you', t0 + 1_000, true);
    assert.equal(oc.openEpisodeDetails()[0].actionKind, 'refreshValues', 'attributed at the launch stamp');
    status = NodeStatus.Dead;
    R.priv.updateEpisodes(sym, t0 + 1_000 + 5 * 60_000);
    assert.equal(oc.actorArms('rtt-degraded').find((x) => x.origin === 'you')?.killedAfter, 1, 'Dead 5 min after: counted');
    assert.equal(oc.openEpisodeDetails()[0].confounded, true, 'and confounded');
  } finally { R.stop(); }
  const Q = await rerouteZd('zwtui-actor-late-');
  try {
    const real = Q.priv.snapshot();
    let status = NodeStatus.Alive;
    Q.priv.snapshot = () => real.map((n) => (n.nodeId === 7 ? { ...n, status, isListening: true } : n));
    const oc = (Q.zd as unknown as { outcomes: { actorArms: (k: string) => { origin: string; killedAfter: number }[] } }).outcomes;
    const t0 = 1_800_000_000_000;
    const sym = [{ kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' }];
    Q.priv.updateEpisodes(sym, t0);
    Q.zd.recordActionOutcome('refreshValues', 7, true, undefined, 'you', t0 + 1_000, true);
    status = NodeStatus.Dead;
    Q.priv.updateEpisodes(sym, t0 + 1_000 + 20 * 60_000);
    assert.equal(oc.actorArms('rtt-degraded').length, 0, 'Dead 20 min after: not charged');
  } finally { Q.stop(); }
});

test('a death on one of OUR measurement probes is not charged to the operator\'s action (v0.72.0)', async () => {
  const R = await rerouteZd('zwtui-own-kill-');
  try {
    const real = R.priv.snapshot();
    R.priv.snapshot = () => real.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Dead, isListening: true } : n));
    const oc = (R.zd as unknown as { outcomes: { actorArms: (k: string) => { origin: string; killedAfter: number }[] } }).outcomes;
    const t0 = Date.now();
    const sym = [{ kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' }];
    R.priv.updateEpisodes(sym, t0);
    R.zd.recordActionOutcome('refreshValues', 7, true, undefined, 'you', t0 + 1, true);
    R.zd.noteMeasurementProbe(7, Date.now(), 'sweep', 'read');
    R.priv.noteDeadCrossing(7, true);           // died with our probe unanswered
    R.priv.updateEpisodes(sym, t0 + 60_000);
    assert.equal(oc.actorArms('rtt-degraded').find((x) => x.origin === 'you')?.killedAfter ?? 0, 0);
  } finally { R.stop(); }
});

/* ── v0.72.0 second review ─────────────────────────────────────────────── */

async function episodeRig(prefix: string) {
  const R = await rerouteZd(prefix);
  const real = R.priv.snapshot();
  R.priv.snapshot = () => real.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: true } : n));
  const oc = (R.zd as unknown as { outcomes: { openEpisodeDetails: () => { kind: string; actionKind: string | null; confounded: boolean }[] } }).outcomes;
  const t0 = 1_800_000_000_000;
  const sym = [{ kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' }];
  R.priv.updateEpisodes(sym, t0);
  return { R, oc, t0, sym };
}

test('a heal that reached the driver but did not report success confounds the node\'s episodes (second review)', async () => {
  const E = await episodeRig('zwtui-maybe-');
  try {
    E.R.zd.noteActionLaunched('healNode', 7, 'you', E.t0 + 1_000, true);
    E.R.zd.noteActionSettled('healNode', 7, 'you', E.t0 + 1_000, E.t0 + 90_000, 'maybe');
    assert.equal(E.oc.openEpisodeDetails()[0].confounded, true, 'it cannot close as a spontaneous recovery');
  } finally { E.R.stop(); }
  const F = await episodeRig('zwtui-none-');
  try {
    F.R.zd.noteActionLaunched('healNode', 7, 'you', F.t0 + 1_000, true);
    F.R.zd.noteActionSettled('healNode', 7, 'you', F.t0 + 1_000, F.t0 + 2_000, 'none');
    assert.equal(F.oc.openEpisodeDetails()[0].confounded, false, 'a call that never left changes nothing');
  } finally { F.R.stop(); }
});

test('two learned actions that overlapped on a node credit neither — the reply order decides nothing (second review)', async () => {
  // On the REAL clock (the overlap check reads Date.now() at the reply, as in
  // production): with a synthetic episode clock the ledger's opened-after rule
  // confounded the episode and the test passed with the overlap rule removed.
  const R = await rerouteZd('zwtui-overlap-');
  const real = R.priv.snapshot();
  R.priv.snapshot = () => real.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: true } : n));
  const oc = (R.zd as unknown as { outcomes: { openEpisodeDetails: () => { kind: string; actionKind: string | null; confounded: boolean }[] } }).outcomes;
  const t0 = Date.now() - 10 * 60_000;
  R.priv.updateEpisodes([{ kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' }], t0);
  const E = { R, oc };
  try {
    const now = Date.now();
    E.R.zd.noteActionLaunched('healNode', 7, 'you', now - 60_000, true);   // a long heal, left running after Esc
    E.R.zd.noteActionLaunched('ping', 7, 'you', now - 30_000, true);
    E.R.zd.recordActionOutcome('ping', 7, true, undefined, 'you', now - 30_000, true); // the ping answers first
    const ep = E.oc.openEpisodeDetails()[0];
    assert.equal(ep.actionKind, null, 'the ping does not take the heal\'s credit');
    assert.equal(ep.confounded, true);
  } finally { E.R.stop(); }
});

test('a mesh-wide rebuild holds every episode open and confounds it (second review)', async () => {
  const E = await episodeRig('zwtui-meshrebuild-');
  try {
    const lc = E.R.zd as unknown as { lastController: Record<string, unknown> | null };
    lc.lastController = { ...(lc.lastController ?? {}), isRebuildingRoutes: true };
    E.R.priv.updateEpisodes([], E.t0 + 60_000);
    E.R.priv.updateEpisodes([], E.t0 + 30 * 60_000);
    assert.equal(E.oc.openEpisodeDetails().length, 1, 'held while the controller rebuilds');
    assert.equal(E.oc.openEpisodeDetails()[0].confounded, true);
    lc.lastController = { ...lc.lastController, isRebuildingRoutes: false };
    E.R.priv.updateEpisodes([], E.t0 + 31 * 60_000);             // the rebuild ends here
    E.R.priv.updateEpisodes([], E.t0 + 40 * 60_000);
    assert.equal(E.oc.openEpisodeDetails().length, 1, 'a full confirmation window after the rebuild ended');
    E.R.priv.updateEpisodes([], E.t0 + 42 * 60_000);
    assert.equal(E.oc.openEpisodeDetails().length, 0);
  } finally { E.R.stop(); }
});

test('an after-window burst sent while an action ran is sent again once it settles (second review)', async () => {
  const E = await episodeRig('zwtui-burst-hold-');
  E.R.zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    // Probes are spaced per node, so each drain call must move the clock on.
    const drain = () => { let t = Date.now() + 10 * 86_400_000; while (E.R.zd.drainVerifyRequests(t).length) t += 3_600_000; };
    E.R.priv.updateEpisodes([], E.t0 + 60_000);                      // symptom gone: confirmation starts
    drain();
    E.R.priv.updateEpisodes([], E.t0 + 6 * 60_000 + 1_000);          // the after-window burst goes out on the old clock…
    assert.equal(E.R.zd.verifyOwedCount(), 1, 'fixture guard: the burst was sent before the heal');
    drain();
    E.R.zd.noteActionLaunched('healNode', 7, 'you', E.t0 + 7 * 60_000, true);   // …then a heal starts
    E.R.priv.updateEpisodes([], E.t0 + 10 * 60_000);                 // held: that burst no longer fits
    E.R.zd.noteActionSettled('healNode', 7, 'you', E.t0 + 7 * 60_000, E.t0 + 12 * 60_000, 'ok');
    E.R.priv.updateEpisodes([], E.t0 + 13 * 60_000);
    assert.equal(E.R.zd.verifyOwedCount(), 0, 'not yet: the settled after-window starts 5 min after the settle');
    E.R.priv.updateEpisodes([], E.t0 + 17 * 60_000 + 1_000);
    assert.equal(E.R.zd.verifyOwedCount(), 1, 'sent again, inside the settled after-window');
    // …once (v0.82.0 review): marked when it was booked, after the settle. A
    // mark at the first absence, before the settle, would read stale on every
    // tick and top the burst back up to five.
    E.R.zd.drainVerifyRequests(Date.now() + 20 * 86_400_000);
    assert.equal(E.R.zd.verifyOwedFor(7), 4, 'fixture guard: one of the five sent');
    E.R.priv.updateEpisodes([], E.t0 + 18 * 60_000);
    assert.equal(E.R.zd.verifyOwedFor(7), 4, 'not booked again on the next tick');
  } finally { E.R.stop(); }
});

test('a Home Assistant reconnect resets the toggle\'s reading order (second and third review)', async () => {
  const { PAUSE_ENTITY } = await import('../src/zwave/autonomyPause');
  const ha = fakeHa();
  extraStates = [{ entity_id: PAUSE_ENTITY, state: 'off', attributes: {}, last_changed: '2026-01-01T00:00:00.000Z' }];
  const zd = await bootedZwaveData(ha);
  const fetchStates = (zd as unknown as { fetchEntityStates: () => Promise<void> }).fetchEntityStates.bind(zd);
  try {
    await waitFor(() => (ha.handlers.get('state_changed') ?? []).length > 0);
    for (const h of [...(ha.handlers.get('state_changed') ?? [])]) {
      h({ event: { data: { entity_id: PAUSE_ENTITY, old_state: null, new_state: { state: 'on', last_changed: new Date().toISOString() } } } } as never);
    }
    assert.deepEqual(zd.autonomyPause()?.by, ['ha'], 'the live event pauses');
    await fetchStates();
    assert.deepEqual(zd.autonomyPause()?.by, ['ha'], 'a state list older than that event is ignored');
    ha.fireReady();
    await waitFor(() => zd.autonomyPause() == null, 4000);   // the new connection's full read applies
  } finally { extraStates = []; zd.stop(); }
});

test('an episode that opens while an UNKNOWN heal may still be running is confounded; a never-sent heal holds nothing (third review)', async () => {
  const R = await rerouteZd('zwtui-maybe-later-');
  try {
    const real = R.priv.snapshot();
    R.priv.snapshot = () => real.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: true } : n));
    const oc = (R.zd as unknown as { outcomes: { openEpisodeDetails: () => { kind: string; confounded: boolean }[] } }).outcomes;
    const t0 = 1_800_000_000_000;
    R.zd.noteActionLaunched('healNode', 7, 'you', t0, true);
    R.zd.noteActionSettled('healNode', 7, 'you', t0, t0 + 20 * 60_000, 'maybe');     // closed socket: unknown until t0+20m
    const sym = [{ kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0 + 5 * 60_000, basis: 'measured', evidence: [], narrative: '' }];
    R.priv.updateEpisodes(sym, t0 + 6 * 60_000);                                   // opens after the return
    R.priv.updateEpisodes(sym, t0 + 7 * 60_000);
    assert.equal(oc.openEpisodeDetails()[0].confounded, true);
  } finally { R.stop(); }
  const Q = await rerouteZd('zwtui-none-hold-');
  try {
    const real = Q.priv.snapshot();
    Q.priv.snapshot = () => real.map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: true } : n));
    const oc = (Q.zd as unknown as { outcomes: { openEpisodeDetails: () => unknown[] } }).outcomes;
    const t0 = 1_800_000_000_000;
    const sym = [{ kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' }];
    Q.priv.updateEpisodes(sym, t0);
    Q.zd.noteActionLaunched('healNode', 7, 'you', t0 + 1_000, true);
    // A socket that never came up: the call failed after its 10 s ready wait —
    // long enough that a kept hold would push the close past the window below.
    Q.zd.noteActionSettled('healNode', 7, 'you', t0 + 1_000, t0 + 5 * 60_000, 'none');
    Q.priv.updateEpisodes([], t0 + 60_000);
    Q.priv.updateEpisodes([], t0 + 11 * 60_000 + 1_000);
    assert.equal(oc.openEpisodeDetails().length, 0, 'nothing held: the heal never left');
  } finally { Q.stop(); }
});

test('a quick action between two ticks still re-arms the after-window burst (third review)', async () => {
  const E = await episodeRig('zwtui-quick-burst-');
  E.R.zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    const drain = () => { let t = Date.now() + 10 * 86_400_000; while (E.R.zd.drainVerifyRequests(t).length) t += 3_600_000; };
    E.R.priv.updateEpisodes([], E.t0 + 60_000);
    drain();
    E.R.priv.updateEpisodes([], E.t0 + 6 * 60_000 + 1_000);
    assert.equal(E.R.zd.verifyOwedCount(), 1, 'fixture guard: burst sent');
    drain();
    E.R.zd.noteActionLaunched('ping', 7, 'you', E.t0 + 7 * 60_000, true);
    E.R.zd.noteActionSettled('ping', 7, 'you', E.t0 + 7 * 60_000, E.t0 + 7 * 60_000 + 2_000, 'ok'); // between ticks
    E.R.priv.updateEpisodes([], E.t0 + 12 * 60_000 + 3_000);
    assert.equal(E.R.zd.verifyOwedCount(), 1, 'the burst is sent again for the settled after-window');
  } finally { E.R.stop(); }
});

test('a SmartStart provisioning entry is not a node; only <homeId>-<nodeId> names one (v0.73.2)', async () => {
  const { nodeIdOfDevice } = await import('../src/zwave/zwaveData');
  const dev = (...ids: string[]) => ({ id: 'd', identifiers: ids.map((i) => ['zwave_js', i]) }) as never;
  assert.equal(nodeIdOfDevice(dev('3237998081-24')), 24);
  assert.equal(nodeIdOfDevice(dev('3237998081-24-634:20548:12593')), 24, 'the product-info form names the same node');
  // A provisioned-but-not-included device: its DSK split on '-' read "23456".
  assert.equal(nodeIdOfDevice(dev('provision_12345-23456-34567-45678-56789-01234-12345-23456')), null);
  assert.equal(nodeIdOfDevice(dev('3237998081-0')), null);
  assert.equal(nodeIdOfDevice(dev('3237998081-4001')), null, 'past the Long Range ceiling');
  assert.equal(nodeIdOfDevice(dev('3237998081-4000')), 4000);
  assert.equal(nodeIdOfDevice(dev('provision_1-2', '3237998081-7')), 7, 'a later identifier still counts');
});

test('the detector reads the drop record: repeated-frames fires from zwaveData, and opens no episode (v0.74.0 review)', async () => {
  // The hop test stops at the public accessor; this pins the DetectInput wiring
  // and the episode skip. A listening node, so only the skip keeps it out.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-rf-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    const priv = zd as unknown as { runEngine: (now: number) => void; dupDrops: Map<number, number[]>; lastNodes: NodeSnapshot[];
      outcomes: { openEpisodeDetails: () => { kind: string }[] } };
    priv.lastNodes = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
    const t0 = Date.now();
    priv.dupDrops.set(7, Array.from({ length: 20 }, (_, k) => t0 - 60_000 + k * 1_000));
    priv.runEngine(t0);
    priv.runEngine(t0 + 6 * 60_000);
    assert.ok(zd.symptoms().some((x) => x.kind === 'repeated-frames' && x.nodeId === 7), `symptoms: ${JSON.stringify(zd.symptoms().map((x) => x.kind))}`);
    assert.ok(!priv.outcomes.openEpisodeDetails().some((e) => e.kind === 'repeated-frames'), 'no episode for a 24 h count');
  } finally { zd.stop(); rmSync(dir, { recursive: true, force: true }); }
});

/** A coarse ring with node 16's shape on 12-14 (v0.82.0): 18 half-hours, each
 *  with 4 acknowledged sends, 2 or 3 replies missing and 1 command received,
 *  every other half-hour back from the one before `now`'s. */
function missedReplyRing(now: number): CoarseBucket[] {
  const b0 = Math.floor(now / COARSE_BUCKET_MS) * COARSE_BUCKET_MS;
  const out: CoarseBucket[] = [];
  for (let i = 17; i >= 0; i--) {
    out.push({ t0: b0 - (1 + 2 * i) * COARSE_BUCKET_MS, n: 180, freshN: 180, invalidW: 0, dTx: 4, dTimeout: i < 12 ? 3 : 2, dDropTx: 0, dRx: 1,
      flaps: 0, routeChanges: 0, s2: 0, s2N: 0, rssiN: 0, rssiSum: 0, rssiMin: null, rssiMax: null, rttN: 0, rttSum: 0, rateMin: null });
  }
  return out;
}

test('missed-replies is wired from the coarse tier and opens no episode (v0.82.0)', async () => {
  // The store's own coarse tier reaches the detector (coarseOf), the symptom
  // fires on a listening node, and updateEpisodes skips it by kind: an
  // episode's verification reads would go to a node whose replies to them go
  // missing.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-mr-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  try {
    const priv = zd as unknown as { runEngine: (now: number) => void; lastNodes: NodeSnapshot[];
      evidenceStore: { coarseForNode: (id: number) => CoarseBucket[] };
      outcomes: { openEpisodeDetails: () => { kind: string; nodeId: number | null }[] } };
    priv.lastNodes = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
    const t0 = Date.now();
    const shape = missedReplyRing(t0);
    priv.evidenceStore.coarseForNode = (id) => (id === 7 ? shape : []);
    priv.runEngine(t0);
    priv.runEngine(t0 + 6 * 60_000);
    assert.ok(zd.symptoms().some((x) => x.kind === 'missed-replies' && x.nodeId === 7), `symptoms: ${JSON.stringify(zd.symptoms().map((x) => x.kind))}`);
    assert.ok(!priv.outcomes.openEpisodeDetails().some((e) => e.nodeId === 7), 'no episode for a 24 h count');
    assert.equal(zd.verifyOwedFor(7), 0, 'no verification reads owed');
  } finally { zd.stop(); rmSync(dir, { recursive: true, force: true }); }
});


test('an episode is not scored while its last confirmation probe can still time out (v0.75.3 log review)', async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-settle-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const MIN = 60_000;
    const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
    const shadow = zd as unknown as {
      snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void;
      requestVerification: (n: number) => boolean; outcomes: { openEpisodes: () => { key: string }[] };
      heldAfterWindow: (id: number | null, closeAt: number) => unknown;
      evidenceStore: { forNode: (id: number) => { t: number }[] };
    };
    shadow.snapshot = () => listening;
    shadow.requestVerification = () => true;
    // The held window starts 5 min before the NOMINAL close and runs to now (v0.75.3 review).
    const real = shadow.heldAfterWindow.bind(zd);
    const forNode = shadow.evidenceStore.forNode;
    const held: number[] = [];
    shadow.heldAfterWindow = (id, closeAt) => { held.push(closeAt); return real(id, closeAt); };
    const t0 = Date.now() - 30 * MIN;
    const sym = { kind: 'rate-fallback', nodeId: 7, severity: 'watch', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
    shadow.updateEpisodes([sym], t0);
    assert.equal(shadow.outcomes.openEpisodes().length, 1, 'fixture: the episode opened');
    const since = t0 + MIN;
    shadow.updateEpisodes([], since);                         // absent: the confirmation window starts
    const end = since + 10 * MIN;
    zd.noteMeasurementProbe(7, end - 1_200, 'verify', 'read'); // the burst's last read, 1.2 s before the end
    shadow.updateEpisodes([], end);
    assert.equal(shadow.outcomes.openEpisodes().length, 1, 'not cut before that read can time out');
    shadow.updateEpisodes([], end - 1_200 + 30_000);
    assert.equal(shadow.outcomes.openEpisodes().length, 0, 'scored once it has settled');
    assert.deepEqual(held, [end], 'on the window anchored at the nominal close, not a trailing one from the late close');
    // Its bounds: from 5 min before the nominal close, through every later sample.
    const sample = (t: number) => ({ t, dTx: 1, dTimeout: 0, dDropTx: 0, dRx: 1, dFlaps: 0, dRouteChanges: 0, dS2Resync: 0, fresh: true,
      rtt: 30, rssi: -70, rateKbps: 100, routeKey: 'direct', status: NodeStatus.Alive, lastSeen: null, isListening: true, isFrequentListening: null });
    shadow.evidenceStore.forNode = () => [sample(end - 5 * MIN - 1), sample(end - 5 * MIN), sample(end - 1_200), sample(end + 25_000)] as never;
    const w = real(7, end) as { tx: number } | null;
    assert.equal(w?.tx, 3, 'the first burst read at the window start is in; the sample before it is out; the late outcome is in');
    shadow.evidenceStore.forNode = forNode;
  } finally { zd.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('the refresh trial rides the engine tick: decided at 10 minutes live, frozen, sent, measured at +20 in its arm, its death tapped and filed at +30 (v0.75.0)', async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-trial-wire-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const MIN = 60_000;
    const w = (rttMedian: number): WindowMetrics => ({
      samples: 6, freshN: 6, tx: 50, rx: 50, timeouts: 0, rate: 0, flaps: 0, s2: 0, s2Known: 6, routeChanges: 0, routeKnown: 6,
      rssiMedian: -80, rssiN: 6, rttMedian, rttN: 6, rateKbpsMin: 40,
    });
    const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
    const measured: number[] = [];
    const shadow = zd as unknown as {
      snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void; lastHomeId: number | null;
      degradedWindow: () => WindowMetrics; spanWindow: () => WindowMetrics; noteDeadCrossing: (n: number, died: boolean) => void;
      requestVerification: (n: number) => boolean; driverRefreshQueries: Map<number, number>;
    };
    shadow.snapshot = () => listening;
    shadow.degradedWindow = () => w(300);
    shadow.spanWindow = () => w(120);
    shadow.requestVerification = (n) => { measured.push(n); return true; };
    shadow.lastHomeId = 4242;
    // A refresh of node 7 sends more than the probe's one Get (a meter, say).
    shadow.driverRefreshQueries.set(7, 2);
    // The death tap reads the real clock: anchor the episode in the recent past.
    const t0 = Date.now() - 25 * MIN;
    let tickNow = t0;
    zd.setAutoPingSnapshot(() => ({ lastTickMs: tickNow, suppressed: 'none', config: { staleMs: 0 } }) as never);
    const sends: number[] = [];
    const trial = createRefreshTrial({
      enabled: true, path: join(dir, 'refresh_trial.json'),
      handle: trialHandle(async (n) => { sends.push(n); return { ok: true, message: 'ok' }; }, () => null),
      log: () => {}, warn: () => {}, rand: () => 0.1, hourOf: () => 12, now: () => tickNow,
    });
    zd.attachRefreshTrial(trial, { writeActions: true });
    const sym = { kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
    const at = (ms: number, syms: unknown[]): void => { tickNow = ms; shadow.updateEpisodes(syms, ms); };

    at(t0 + 5 * MIN, [sym]);
    assert.equal(zd.refreshTrial()?.open, null, 'live 5 minutes: not yet');
    assert.match(zd.refreshTrial()?.idle ?? '', /live <10m/);
    assert.deepEqual(zd.refreshTrial()?.profile, { mains: 1, differs: 1, unknown: 0 }, 'the per-node refresh profile reaches the trial');
    at(t0 + 10 * MIN, [sym]);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(sends, [7], 'decided at ten minutes live, treated, sent through the handle');
    assert.equal(zd.openEpisodes()?.find((e) => e.nodeId === 7)?.trial, 'treated', 'the ledger episode is the trial\'s');
    // The death tap: ~15 minutes after the decision — harm, not a direct kill.
    shadow.noteDeadCrossing(7, true);
    at(t0 + 11 * MIN, []);
    at(t0 + 22 * MIN, []); // the ledger closes its episode here; the trial does not care
    assert.equal(zd.refreshTrial()?.open?.nodeId, 7, 'still in flight: the trial files at its own horizon');
    const before = measured.length;
    at(t0 + 30 * MIN, []);
    assert.deepEqual(measured.slice(before), [7], 'the +20 minute measurement burst went to the node, once');
    at(t0 + 40 * MIN, []);
    const v = zd.refreshTrial()!;
    assert.equal(v.open, null);
    assert.deepEqual([v.treated.n, v.treated.deaths, v.treated.ok], [1, 1, 0], 'the death inside 30 minutes is harm');
    assert.deepEqual(v.exclusions, [], 'fifteen minutes after the send is not a direct kill');
    assert.equal(zd.controlArm('rtt-degraded'), null, 'and the ledger filed its episode in no arm');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('the trial\'s live gates reach it from the data layer: the refresh profile, the owner\'s pause, an action on the episode (v0.75.0 review)', async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-trial-gates-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const MIN = 60_000;
    const w = (rttMedian: number): WindowMetrics => ({
      samples: 6, freshN: 6, tx: 50, rx: 50, timeouts: 0, rate: 0, flaps: 0, s2: 0, s2Known: 6, routeChanges: 0, routeKnown: 6,
      rssiMedian: -80, rssiN: 6, rttMedian, rttN: 6, rateKbpsMin: 40,
    });
    const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
    const shadow = zd as unknown as {
      snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void; lastHomeId: number | null;
      degradedWindow: () => WindowMetrics; driverRefreshQueries: Map<number, number>;
    };
    shadow.snapshot = () => listening;
    shadow.degradedWindow = () => w(300);
    shadow.lastHomeId = 4242;
    const t0 = 1_800_000_000_000;
    let tickNow = t0;
    // A config (v0.80.1): the 80 ms evidence timer can run an engine pass, which
    // reads `config.staleMs`; without one that pass threw now and then.
    zd.setAutoPingSnapshot(() => ({ lastTickMs: tickNow, suppressed: 'none', config: { staleMs: 0 } }) as never);
    const sends: number[] = [];
    const trial = createRefreshTrial({
      enabled: true, path: join(dir, 'refresh_trial.json'),
      handle: trialHandle(async (n) => { sends.push(n); return { ok: true, message: 'ok' }; }, () => null),
      log: () => {}, warn: () => {}, rand: () => 0.1, hourOf: () => 12, now: () => tickNow,
    });
    zd.attachRefreshTrial(trial, { writeActions: true });
    const sym = { kind: 'rtt-degraded', nodeId: 7, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
    const at = (ms: number): void => { tickNow = ms; shadow.updateEpisodes([sym], ms); };

    at(t0 + 5 * MIN);
    at(t0 + 11 * MIN);
    assert.match(zd.refreshTrial()?.idle ?? '', /node 7: refresh profile unknown/, 'no driver dump for the node yet: not eligible');
    // This fixture's node 7 has no switch/light value, so the probe pings it:
    // a refresh adds something only if it queries at least one CC.
    shadow.driverRefreshQueries.set(7, 0);
    at(t0 + 12 * MIN);
    assert.match(zd.refreshTrial()?.idle ?? '', /node 7: its refresh adds nothing to the probe \(P5\)/, 'a refresh that queries nothing is no treatment');
    shadow.driverRefreshQueries.set(7, 2);
    zd.pauseAutonomy('tui');
    at(t0 + 13 * MIN);
    assert.equal(zd.refreshTrial()?.idle, 'automatic writes paused', 'the pause is read directly, not from auto-ping\'s last pass');
    zd.resumeAutonomy();
    zd.recordActionOutcome('refreshValues', 7, true, undefined, 'you', t0 + 13 * MIN, true);
    at(t0 + 14 * MIN);
    assert.match(zd.refreshTrial()?.idle ?? '', /node 7: already acted on/, 'an action on the episode keeps it out of both arms');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(sends, [], 'nothing was ever sent');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── rtt-degraded: one confirmation probe for one slow round trip (v0.78.0) ── */

/** A booted ZwaveData whose engine is driven by hand at the 10 s sampling
 *  cadence, node 7 listening at 30±8 ms (line 62). `runner: false` is an
 *  install without auto-ping's runner; `listening: false` a FLiRS/battery node. */
async function confirmRig(prefix: string, o: { runner?: boolean; listening?: boolean; staleMs?: number } = {}) {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 10_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const priv = zd as unknown as {
    runEngine: (now: number) => void;
    lastNodes: NodeSnapshot[];
    snapshot: () => NodeSnapshot[];
    requestVerification: (id: number) => boolean;
    requestRttConfirms: (suspects: Map<number, { t: number; raw: number }>, now: number) => void;
    symptomState: Map<string, unknown>;
    lastSymptoms: { kind: string; nodeId: number | null; sinceMs: number }[];
    baselines: {
      rttNormal: (id: number, at: number) => { median: number; scale: number; ready: boolean; days: number } | null;
      observe: (id: number, s: { rtt: number | null; fresh: boolean }, quarantined: boolean) => void;
    };
    evidenceStore: { record: (id: number, stats: NodeSnapshot['stats'], status: NodeStatus, extras: { fresh: boolean }, at: number) => void };
  };
  priv.baselines.rttNormal = () => ({ median: 30, scale: 8, ready: true, days: 9 });
  // What node 7 offers the baselines, and whether it was held out.
  const folds: { rtt: number | null; q: boolean; fresh: boolean }[] = [];
  const observe = priv.baselines.observe.bind(priv.baselines);
  priv.baselines.observe = (id, smp, q) => { if (id === 7) folds.push({ rtt: smp.rtt, q, fresh: smp.fresh }); observe(id, smp, q); };
  const roster = priv.snapshot().map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: o.listening ?? true } : n));
  priv.snapshot = () => roster;
  if (o.runner ?? true) zd.setAutoPingSnapshot(() => ({ suppressed: 'none', config: { staleMs: o.staleMs ?? 0 } }) as never);
  const base = roster.find((n) => n.nodeId === 7)!;
  let t = 1_800_000_000_000;
  let tx = 100;
  let avg = 30;
  const step = (fresh: boolean) => {
    const stats = { ...base.stats, commandsTX: tx, rtt: avg, rssi: -60 };
    t += 10_000;
    priv.evidenceStore.record(7, stats, NodeStatus.Alive, { fresh }, t);
    priv.lastNodes = roster.map((n) => (n.nodeId === 7 ? { ...n, stats } : n));
    priv.runEngine(t);
  };
  /** One acknowledged transmission of `raw` ms, on the next engine tick. */
  const trip = (raw: number) => { tx += 1; avg = Math.round((0.75 * avg + 0.25 * raw) * 10) / 10; step(true); };
  /** `ms` of engine ticks with nothing transmitted. */
  const idle = (ms: number) => { for (let i = 0; i < ms / 10_000; i++) step(false); };
  /** A receive-only statistics event (a reporting sensor): fresh, no transmission. */
  const report = () => step(true);
  for (let i = 0; i < 4; i++) trip(30); // a settled ring
  folds.length = 0;
  const rtt = () => priv.lastSymptoms.find((s) => s.kind === 'rtt-degraded' && s.nodeId === 7);
  const done = () => { zd.stop(); rmSync(dir, { recursive: true, force: true }); };
  return { zd, priv, trip, idle, report, folds, rtt, now: () => t, done };
}

test('one slow round trip owes ONE confirmation probe, flagged, and at most one per window (v0.78.0)', async () => {
  const r = await confirmRig('zwtui-rttconfirm-');
  try {
    r.trip(300);
    assert.equal(r.zd.verifyOwedCount(), 1, 'one node owed');
    assert.equal(r.zd.verifyOwedFor(7), 0, 'and it is not episode evidence (DETAIL/REMEDY)');
    assert.equal(r.zd.baselineHold(7), 'rtt-over-line', 'the slow reading is held out of the baseline as before, and DETAIL says why');
    assert.equal(r.priv.symptomState.has('7:rtt-degraded'), false, 'nothing is arming on one round trip');
    // The runner drains once a minute, the engine every ten seconds: the
    // probe stays owed across the ticks in between.
    r.idle(50_000);
    assert.equal(r.zd.verifyOwedCount(), 1, 'still owed while the round trip is still alone');
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()), [{ id: 7, first: false, confirm: true }]);
    assert.deepEqual(r.zd.drainVerifyRequests(r.now() + 60_000), [], 'ONE probe, not a burst');
    // The probe is lost: 8.5 minutes pass in all with nothing transmitted. The
    // slow round trip is still the newest, but it buys no second probe.
    r.idle(460_000);
    assert.equal(r.zd.verifyOwedCount(), 0, 'one slow round trip buys at most one probe');
    assert.equal(r.rtt(), undefined);
    // The cooldown runs from the round trip asked about, not from the probe
    // handed out 50 s after it: once it has left the window, a NEW slow round
    // trip may ask again.
    r.idle(100_000);
    r.trip(300);
    assert.equal(r.zd.verifyOwedCount(), 1, 'the next slow round trip after the window asks again');
  } finally { r.done(); }
});

test('a confirmation the detector stops asking for is withdrawn before it is sent (v0.78.0)', async () => {
  const r = await confirmRig('zwtui-rttwithdraw-');
  try {
    r.trip(300);
    assert.equal(r.zd.verifyOwedCount(), 1);
    r.trip(27); // the node's own next round trip answered first
    assert.equal(r.zd.verifyOwedCount(), 0, 'withdrawn unsent');
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()), []);
    assert.equal(r.priv.symptomState.has('7:rtt-degraded'), false);
  } finally { r.done(); }
});

test('the confirmation landing slow starts rtt-degraded; it fires five minutes later and its episode owes a burst (v0.78.0)', async () => {
  const r = await confirmRig('zwtui-rttpair-');
  try {
    r.trip(300);
    r.zd.drainVerifyRequests(r.now());
    r.idle(60_000);
    r.trip(280); // the confirmation's answer
    const started = r.now();
    assert.equal(r.priv.symptomState.has('7:rtt-degraded'), true, 'two slow round trips start the dwell');
    assert.equal(r.zd.baselineHold(7), 'arming', 'and DETAIL names the dwell, not the average');
    r.idle(290_000);
    assert.equal(r.rtt(), undefined, 'not before DWELL_MS');
    r.idle(20_000);
    assert.equal(r.rtt()?.sinceMs, started, 'fires DWELL_MS after the second round trip');
    assert.equal(r.zd.verifyOwedFor(7), 5, 'the episode it opens owes its usual burst');
  } finally { r.done(); }
});

test('no confirmation is owed where none can be sent, nor while paused; a refused one leaves no cooldown (v0.78.0)', async () => {
  for (const [label, o] of [['FLiRS/battery node', { listening: false }], ['no auto-ping runner', { runner: false }]] as const) {
    const r = await confirmRig('zwtui-rttnoprobe-', o);
    try {
      r.trip(300);
      assert.equal(r.zd.verifyOwedCount(), 0, `${label}: nothing owed`);
      assert.equal(r.priv.symptomState.has('7:rtt-degraded'), true, `${label}: the newest round trip alone starts the breach`);
    } finally { r.done(); }
  }
  const r = await confirmRig('zwtui-rttpause-');
  try {
    r.zd.pauseAutonomy('tui');
    r.trip(300);
    assert.equal(r.zd.verifyOwedCount(), 0, 'nothing is owed from a paused period');
    assert.equal(r.zd.baselineHold(7), 'rtt-over-line', 'the reading is held out all the same');
    assert.equal(r.priv.symptomState.has('7:rtt-degraded'), false, 'and the pause does not change what the detector needs');
    r.zd.resumeAutonomy();
    r.idle(10_000);
    assert.equal(r.zd.verifyOwedCount(), 1, 'after the pause the same round trip asks: the refusal stamped no cooldown');
  } finally { r.done(); }
});

test('an RTT average over the line stays out of the baseline whether or not its breach started, and folds again under it (v0.78.0)', async () => {
  // A normal answer: 300 then 27 leaves the average at 79.9 over a line of 62,
  // and a reporting sensor offers that average to the baseline every 10 s.
  const r = await confirmRig('zwtui-rttfold-');
  try {
    r.trip(300);
    r.trip(27);
    for (let i = 0; i < 6; i++) r.report();
    assert.equal(r.priv.symptomState.has('7:rtt-degraded'), false, 'fixture guard: no breach started');
    assert.equal(r.zd.verifyOwedCount(), 0, 'fixture guard: no confirmation owed either');
    assert.equal(r.zd.baselineHold(7), 'rtt-over-line');
    const over = r.folds.filter((f) => f.fresh && f.rtt != null && f.rtt > 62);
    assert.equal(over.length, 8, 'fixture guard: 97.5, 79.9 and six reports of it were offered');
    assert.deepEqual(over.filter((f) => !f.q), [], 'none of them was folded');
    r.trip(27); // 66.7
    r.trip(27); // 56.8, under the line
    assert.equal(r.zd.baselineHold(7), null);
    assert.deepEqual(r.folds.at(-1), { rtt: 56.8, q: false, fresh: true }, 'folding resumes under the line');
  } finally { r.done(); }
  // No answer at all: the round trip ages out of the window and the average
  // stays at 97.5. The detector stops asking, and the hold stays.
  const lost = await confirmRig('zwtui-rttfold-lost-');
  try {
    lost.trip(300);
    for (let i = 0; i < 66; i++) lost.report(); // 11 minutes
    assert.equal(lost.zd.verifyOwedCount(), 0, 'fixture guard: the confirmation is withdrawn');
    assert.equal(lost.zd.baselineHold(7), 'rtt-over-line');
    assert.deepEqual(lost.folds.filter((f) => f.fresh && f.rtt != null && f.rtt > 62 && !f.q), [], 'and nothing over the line folded');
  } finally { lost.done(); }
});

test('a confirmation the pause drops unsent leaves no cooldown; one already sent keeps it (v0.78.0)', async () => {
  const r = await confirmRig('zwtui-rttpausedrop-');
  try {
    r.trip(300);
    assert.equal(r.zd.verifyOwedCount(), 1, 'owed');
    r.zd.pauseAutonomy('tui');
    assert.equal(r.zd.verifyOwedCount(), 0, 'the pause drops it unsent');
    r.idle(20_000);
    r.zd.resumeAutonomy();
    r.idle(10_000);
    assert.equal(r.zd.verifyOwedCount(), 1, 'so the same slow round trip asks again');
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()), [{ id: 7, first: false, confirm: true }]);
    r.zd.pauseAutonomy('tui');
    r.zd.resumeAutonomy();
    r.idle(10_000);
    assert.equal(r.zd.verifyOwedCount(), 0, 'one that went out is not asked twice');
  } finally { r.done(); }
});

test('a confirmation never handed out leaves no cooldown: withdrawn for the node\'s own answer, or absorbed by a burst the pause then drops (v0.78.0)', async () => {
  // The cooldown counts probes the runner takes. Withdrawn: the node's own 27 ms answered
  // the first 300 before the runner drained, so the next lone 300 is a new
  // question with nothing spent on it.
  const r = await confirmRig('zwtui-rttwithdrawn-cool-');
  try {
    r.trip(300);
    r.trip(27);
    assert.equal(r.zd.verifyOwedCount(), 0, 'fixture guard: withdrawn unsent');
    r.trip(300);
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()), [{ id: 7, first: false, confirm: true }], 'the next lone slow round trip is asked for');
  } finally { r.done(); }
  // Absorbed: an episode's burst rewrote the owed confirmation, and the pause
  // cleared that burst before its first probe went out.
  const a = await confirmRig('zwtui-rttabsorbed-cool-');
  try {
    a.trip(300);
    a.priv.requestVerification(7);
    assert.equal(a.zd.verifyOwedFor(7), 5, 'fixture guard: the burst absorbed it');
    a.zd.pauseAutonomy('tui');
    a.zd.resumeAutonomy();
    a.idle(10_000);
    assert.deepEqual(a.zd.drainVerifyRequests(a.now()), [{ id: 7, first: false, confirm: true }], 'the same slow round trip asks again');
  } finally { a.done(); }
});

test('the confirmation cooldown is per node, and a burst drains ahead of confirmations owed before it (v0.78.0)', async () => {
  const r = await confirmRig('zwtui-rttpernode-');
  try {
    const f = { t: r.now(), raw: 300 };
    r.priv.requestRttConfirms(new Map([[7, f]]), r.now());
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()).map((d) => d.id), [7]);
    r.priv.requestRttConfirms(new Map([[7, f], [8, f]]), r.now() + 10_000);
    assert.deepEqual(r.zd.drainVerifyRequests(r.now() + 10_000).map((d) => d.id), [8], "node 8 is not in node 7's cooldown, and node 7 is in its own");
    r.priv.requestRttConfirms(new Map([[7, f], [8, f]]), r.now() + 20_000);
    assert.equal(r.zd.verifyOwedCount(), 0, 'and node 8 now in its own');
  } finally { r.done(); }
  const o = await confirmRig('zwtui-rttorder-');
  try {
    const f = { t: o.now(), raw: 300 };
    o.priv.requestRttConfirms(new Map([11, 12, 13, 14].map((id) => [id, f])), o.now());
    o.priv.requestVerification(15); // an episode opens on the same tick
    const out = o.zd.drainVerifyRequests(o.now());
    assert.deepEqual(out[0], { id: 15, first: true }, 'the burst is not held behind them');
    assert.deepEqual(out.slice(1).map((d) => d.id), [11, 12, 13], 'and they fill the rest of the tick in order');
  } finally { o.done(); }
  // A confirmation still wanted is not withdrawn and re-owed behind the
  // others: owed for the same round trip, the one owed first takes the one
  // slot three bursts leave.
  const q = await confirmRig('zwtui-rttfifo-');
  try {
    const f = { t: q.now(), raw: 300 };
    q.priv.requestRttConfirms(new Map([[22, f]]), q.now());
    q.priv.requestRttConfirms(new Map([[21, f], [22, f]]), q.now() + 10_000);
    for (const id of [31, 32, 33]) q.priv.requestVerification(id);
    assert.deepEqual(q.zd.drainVerifyRequests(q.now() + 10_000).map((d) => d.id), [31, 32, 33, 22], 'oldest first, not lowest id first');
  } finally { q.done(); }
  // A confirmation carried to a newer round trip is that round trip's age:
  // one owed later for an older round trip goes ahead of it.
  const c = await confirmRig('zwtui-rttfifo-carry-');
  try {
    const t0 = c.now();
    c.priv.requestRttConfirms(new Map([[21, { t: t0, raw: 300 }]]), t0);
    c.priv.requestRttConfirms(new Map([[21, { t: t0, raw: 300 }], [22, { t: t0 + 10_000, raw: 300 }]]), t0 + 10_000);
    c.priv.requestRttConfirms(new Map([[21, { t: t0 + 20_000, raw: 300 }], [22, { t: t0 + 10_000, raw: 300 }]]), t0 + 20_000);
    for (const id of [31, 32, 33]) c.priv.requestVerification(id);
    assert.deepEqual(c.zd.drainVerifyRequests(t0 + 20_000).map((d) => d.id), [31, 32, 33, 22], 'the older round trip takes the slot');
  } finally { c.done(); }
});

test('the confirmation cooldown runs from its round trip and ends with it at the edge of the lookback, both inclusive (v0.78.0)', async () => {
  // Handed out a minute after the round trip, the cooldown still ends with
  // that round trip's lookback: at exactly 10 minutes the round trip is still
  // in the window and still the detector's question, and it must not buy a
  // second probe there.
  const r = await confirmRig('zwtui-rttedge-');
  try {
    const asked: number[] = [];
    const orig = r.priv.requestRttConfirms.bind(r.priv);
    r.priv.requestRttConfirms = (sus, now) => { if (sus.has(7)) asked.push(now); orig(sus, now); };
    r.trip(300);
    const t0 = r.now();
    r.idle(60_000);
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()), [{ id: 7, first: false, confirm: true }]);
    r.idle(540_000);
    assert.equal(asked.at(-1), t0 + 600_000, 'fixture guard: at exactly ten minutes the round trip is still asked about');
    assert.equal(r.zd.verifyOwedCount(), 0, 'no second probe at the edge');
  } finally { r.done(); }
});

test('a newer lone slow round trip inside the first one\'s window waits for it to leave, then is asked about (v0.78.0 review)', async () => {
  // A's normal answer leaves the average over the line, and B lands alone
  // 290 s after A: no probe while A is still in the lookback, one as soon as
  // it has gone, with B still in its own.
  const r = await confirmRig('zwtui-rttnewer-');
  try {
    r.trip(300);
    const t0 = r.now();
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()), [{ id: 7, first: false, confirm: true }]);
    r.trip(27);
    r.idle(270_000);
    r.trip(300);
    assert.equal(r.priv.symptomState.has('7:rtt-degraded'), false, 'fixture guard: B is alone');
    assert.equal(r.zd.baselineHold(7), 'rtt-over-line', 'fixture guard: and over the line');
    assert.equal(r.zd.verifyOwedCount(), 0, 'not while A is in the window');
    r.idle(t0 + 600_000 - r.now());
    assert.equal(r.zd.verifyOwedCount(), 0, 'nor at its inclusive edge');
    r.idle(10_000);
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()), [{ id: 7, first: false, confirm: true }], 'then B is asked about');
  } finally { r.done(); }
});

test('a confirmation handed out late does not refuse the one its own slow answer needs (v0.78.0 review)', async () => {
  // Held to the lookback's last runner tick (bursts in every slot, the
  // post-kill hold), the probe's slow answer lands once the round trip it was
  // for has left the window: alone, a new question. Counted from the hand-out,
  // the cooldown would refuse it until it too had aged out, and a slow node
  // would never start the breach.
  const r = await confirmRig('zwtui-rttlate-');
  try {
    r.trip(300);
    r.idle(580_000);
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()), [{ id: 7, first: false, confirm: true }], 'handed out on the last runner tick');
    r.idle(20_000);
    r.trip(300); // its answer, ten minutes and ten seconds after the first
    assert.equal(r.priv.symptomState.has('7:rtt-degraded'), false, 'fixture guard: alone, it starts nothing');
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()), [{ id: 7, first: false, confirm: true }], 'it is asked about');
    r.trip(280);
    assert.equal(r.priv.symptomState.has('7:rtt-degraded'), true, 'and a slow answer starts the breach');
  } finally { r.done(); }
  // Still owed when its round trip ages out and a newer slow one lands alone,
  // a confirmation is for the newer one, and its cooldown counts from that.
  const c = await confirmRig('zwtui-rttcarry-');
  try {
    c.trip(300);
    c.idle(600_000);
    c.trip(300); // the first has left the window: alone, and the probe still owed
    assert.equal(c.priv.symptomState.has('7:rtt-degraded'), false, 'fixture guard: alone');
    assert.deepEqual(c.zd.drainVerifyRequests(c.now()), [{ id: 7, first: false, confirm: true }]);
    c.idle(60_000); // its answer is lost
    assert.equal(c.zd.verifyOwedCount(), 0, 'the newer round trip buys no second probe');
  } finally { c.done(); }
});

test('only a confirmation the runner takes is stamped: not one starved of a slot or held, nor a burst probe (v0.78.0 review)', async () => {
  // Each case ends on a lone slow round trip a minute or two after the first,
  // well inside its window: it must be asked about.
  for (const how of ['starved', 'held'] as const) {
    const r = await confirmRig(`zwtui-rttstamp-${how}-`);
    try {
      r.trip(300);
      if (how === 'starved') for (const id of [31, 32, 33, 34]) r.priv.requestVerification(id);
      const out = r.zd.drainVerifyRequests(r.now(), how === 'held' ? (id) => id === 7 : undefined);
      assert.equal(out.some((d) => d.id === 7), false, `${how}: fixture guard, not handed out`);
      r.trip(27); // the node's own answer: withdrawn unsent
      r.idle(60_000);
      r.trip(300);
      // The bursts are held here, so the slot is node 7's if it is owed.
      assert.deepEqual(r.zd.drainVerifyRequests(r.now(), (id) => id !== 7), [{ id: 7, first: false, confirm: true }], `${how}: the next lone slow round trip is asked about`);
    } finally { r.done(); }
  }
  const b = await confirmRig('zwtui-rttstamp-burst-');
  try {
    b.priv.requestVerification(7);
    for (let i = 0; i < 5; i++) { assert.equal(b.zd.drainVerifyRequests(b.now()).length, 1, 'fixture guard: the burst goes out'); b.idle(30_000); }
    assert.equal(b.zd.verifyOwedCount(), 0, 'fixture guard: all of it');
    b.trip(300);
    assert.deepEqual(b.zd.drainVerifyRequests(b.now()), [{ id: 7, first: false, confirm: true }], 'a burst leaves no confirmation cooldown');
  } finally { b.done(); }
});

test('a round trip restored from before a restart gets no confirmation; a newer one is asked about as usual (v0.78.0 review)', async () => {
  // The ring is saved and the cooldown is not, so the restored round trip
  // could otherwise buy its probe twice. Boot grace is off: a freshly booted
  // CI runner would otherwise drop the ring this test restores.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-rttrestart-'));
  const opts = {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 10_000, evidenceBootGraceMs: 0,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  };
  type Priv = {
    snapshot: () => NodeSnapshot[];
    evidenceStore: { record: (id: number, stats: NodeSnapshot['stats'], status: NodeStatus, extras: { fresh: boolean }, at: number) => void };
    restoredUntil: Map<number, number>;
    requestRttConfirms: (s: Map<number, { t: number; raw: number }>, now: number) => void;
  };
  const zd1 = await bootedZwaveData(ha, opts);
  const p1 = zd1 as unknown as Priv;
  const base = p1.snapshot().find((n) => n.nodeId === 7)!;
  const t0 = Date.now() + 60_000; // after anything the boot itself recorded
  for (let i = 0; i < 3; i++) p1.evidenceStore.record(7, { ...base.stats, commandsTX: 100 + i, rtt: 30 }, NodeStatus.Alive, { fresh: true }, t0 + i * 10_000);
  zd1.stop();
  const last = t0 + 20_000;
  const zd2 = await bootedZwaveData(ha, opts);
  try {
    const p2 = zd2 as unknown as Priv;
    assert.equal(p2.restoredUntil.get(7), last, 'fixture guard: the newest restored reading');
    zd2.setAutoPingSnapshot(() => ({ suppressed: 'none', config: { staleMs: 0 } }) as never);
    p2.requestRttConfirms(new Map([[7, { t: last, raw: 300 }]]), last + 10_000);
    assert.equal(zd2.verifyOwedCount(), 0, 'the restored round trip is not asked about again');
    p2.requestRttConfirms(new Map([[7, { t: last + 30_000, raw: 300 }]]), last + 40_000);
    assert.equal(zd2.verifyOwedCount(), 1, 'a newer one is, at once');
  } finally {
    zd2.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every mesh-identity answer forgets the episodes\' dwell starts: fresh, keep and resume (v0.78.0 review)', async () => {
  // The clear runs before any store answers, so a parked ledger reaches it
  // for each choice; resume has no archive here and is refused after it.
  for (const choice of ['fresh', 'keep', 'resume'] as const) {
    const ha = fakeHa();
    const dir = mkdtempSync(join(tmpdir(), `zwtui-identity-dwell-${choice}-`));
    writeFileSync(join(dir, 'outcomes.json'), JSON.stringify({ v: 1, homeId: 12345, control: [] }));
    const zd = await bootedZwaveData(ha, {
      refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
      evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
      outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
    });
    try {
      await waitFor(() => zd.pendingIdentity() != null);
      const dwell = (zd as unknown as { episodeDwellStart: Map<string, number> }).episodeDwellStart;
      dwell.set('7:route-churn', 1000);
      zd.resolveIdentityDecision(choice); // only the ledger is parked here
      assert.equal(dwell.size, 0, `${choice}: the dwell starts are forgotten`);
    } finally {
      zd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('a confirmation never cuts a burst short, and a burst asked for after it is a burst (v0.78.0)', async () => {
  const r = await confirmRig('zwtui-rttburst-');
  try {
    r.priv.requestVerification(7); // an episode's burst is owed
    r.trip(300);
    assert.equal(r.zd.verifyOwedFor(7), 5, 'the burst is not cut to one');
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()), [{ id: 7, first: true }], 'and is not relabelled');
  } finally { r.done(); }
  const r2 = await confirmRig('zwtui-rttburst2-');
  try {
    r2.trip(300);
    r2.priv.requestVerification(7);
    assert.equal(r2.zd.verifyOwedFor(7), 5, 'a burst rewrites an owed confirmation');
    assert.deepEqual(r2.zd.drainVerifyRequests(r2.now()), [{ id: 7, first: true }], 'whose first probe starts the burst');
  } finally { r2.done(); }
});

test('through the real engine pass: one slowdown on a sweep-only node is ONE episode — held between sweeps, nothing re-opened, no after-burst until a reading decides it (v0.79.1)', async () => {
  const r = await confirmRig('zwtui-rtthold-', { staleMs: 120 * 60_000 });
  try {
    r.trip(300);
    r.zd.drainVerifyRequests(r.now());
    r.idle(60_000);
    r.trip(280); // the confirmation answers slow: the breach starts
    r.idle(310_000); // it matures, and its episode opens
    const open = () => r.zd.openEpisodes()?.filter((e) => e.nodeId === 7 && e.kind === 'rtt-degraded') ?? [];
    const closed = () => r.zd.events().filter((e) => /closed/.test(e.text) && /rtt-degraded/.test(e.text));
    const held = () => (r.rtt() as { held?: true } | undefined)?.held === true;
    assert.equal(open().length, 1, 'precondition: one episode open');
    assert.equal(r.zd.verifyOwedFor(7), 5, 'precondition: its opening burst is owed');
    for (let i = 0; i < 5; i++) { r.zd.drainVerifyRequests(r.now()); r.trip(400); r.idle(50_000); } // the burst, answered slow
    assert.equal(r.zd.verifyOwedFor(7), 0, 'fixture guard: the burst is spent');
    // Nothing reads the node until the sweep: 100 minutes of silence. Until
    // v0.79.1 the symptom cleared 10 minutes in, the episode closed, its
    // confirmation burst found the node still slow, and a new breach started.
    r.idle(100 * 60_000);
    assert.ok(r.rtt(), 'still shown');
    assert.ok(held(), 'held on its last reading');
    assert.equal(open().length, 1, 'the same episode, still open');
    assert.equal(r.zd.verifyOwedCount(), 0, 'no confirmation-window burst: nothing is resolving');
    assert.deepEqual(closed(), [], 'and nothing closed');
    // The next sweep reads it slow: the same breach, live again, and no burst.
    r.trip(400);
    assert.ok(r.rtt() && !held(), 'a slow sweep read: live again');
    assert.equal(open().length, 1, 'the same episode');
    assert.equal(r.zd.verifyOwedCount(), 0, 'and nothing owed');
    r.idle(115 * 60_000);
    assert.ok(held(), 'held again until the next sweep');
    assert.deepEqual(closed(), []);
    // The node recovers. The sweep reads it once, normal: the average (about
    // 300) is still over the line, but no slow round trip carries the breach
    // into another hold, so it clears and its episode closes before the next
    // sweep would read it.
    r.trip(25);
    let waited = 0;
    for (; waited < 60 * 60_000 && closed().length === 0; waited += 10_000) {
      if (r.zd.verifyOwedCount() > 0 && r.zd.drainVerifyRequests(r.now()).length > 0) r.trip(25);
      else r.idle(10_000);
    }
    assert.equal(closed().length, 1, `ONE episode for the whole slowdown, closed within the hour: ${JSON.stringify(closed().map((e) => e.text))}`);
    assert.equal(open().length, 0);
  } finally { r.done(); }
});

test('the refresh trial decides only on LIVE rtt-degraded evidence: a held breach is no candidate (v0.79.1 review)', async () => {
  for (const held of [true, false]) {
    const ha = fakeHa();
    const dir = mkdtempSync(join(tmpdir(), 'zwtui-trial-held-'));
    const zd = await bootedZwaveData(ha, {
      refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
      evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
      outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
    });
    try {
      await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
      const MIN = 60_000;
      const w = (rttMedian: number): WindowMetrics => ({
        samples: 6, freshN: 6, tx: 50, rx: 50, timeouts: 0, rate: 0, flaps: 0, s2: 0, s2Known: 6, routeChanges: 0, routeKnown: 6,
        rssiMedian: -80, rssiN: 6, rttMedian, rttN: 6, rateKbpsMin: 40,
      });
      const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
      const shadow = zd as unknown as {
        snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void; lastHomeId: number | null;
        degradedWindow: () => WindowMetrics; driverRefreshQueries: Map<number, number>;
      };
      shadow.snapshot = () => listening;
      shadow.degradedWindow = () => w(300);
      shadow.lastHomeId = 4242;
      shadow.driverRefreshQueries.set(7, 2);
      const t0 = 1_800_000_000_000;
      let tickNow = t0;
      zd.setAutoPingSnapshot(() => ({ lastTickMs: tickNow, suppressed: 'none', config: { staleMs: 0 } }) as never);
      const trial = createRefreshTrial({
        enabled: true, path: join(dir, 'refresh_trial.json'),
        handle: trialHandle(async () => ({ ok: true, message: 'ok' }), () => null),
        log: () => {}, warn: () => {}, rand: () => 0.9, hourOf: () => 12, now: () => tickNow,
      });
      zd.attachRefreshTrial(trial, { writeActions: true });
      const live = { kind: 'rtt-degraded', nodeId: 7, severity: 'watch', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
      const at = (ms: number, sym: object): void => { tickNow = ms; shadow.updateEpisodes([sym], ms); };
      at(t0 + 5 * MIN, live); // the episode opens on live evidence
      at(t0 + 30 * MIN, held ? { ...live, held: true } : live);
      if (held) assert.equal(zd.refreshTrial()?.idle, 'no rtt-degraded episode', 'a held breach is not offered to the trial');
      else assert.notEqual(zd.refreshTrial()?.idle, 'no rtt-degraded episode', 'positive control: the same episode live is a candidate');
    } finally {
      zd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('an episode is not scored while a probe of its node is still waiting for its slot (v0.79.2)', async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-settle-planned-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  zd.setAutoPingSnapshot(runningAutoPing); // auto-ping running
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const MIN = 60_000;
    const listening = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
    const shadow = zd as unknown as {
      snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void;
      requestVerification: (n: number) => boolean; outcomes: { openEpisodes: () => { key: string }[] };
    };
    shadow.snapshot = () => listening;
    shadow.requestVerification = () => true;
    const t0 = Date.now() - 30 * MIN;
    const sym = { kind: 'rate-fallback', nodeId: 7, severity: 'watch', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' };
    shadow.updateEpisodes([sym], t0);
    const since = t0 + MIN;
    shadow.updateEpisodes([], since);
    const end = since + 10 * MIN;
    // An earlier probe was SENT 50 s before the end (the live shape: the node
    // already has a stamp), and the burst's last read waits for a slot 20 s
    // past the window's end.
    zd.noteMeasurementProbe(7, end - 50_000, 'verify', 'read');
    zd.noteMeasurementPlanned(7, end + 20_000);
    shadow.updateEpisodes([], end);
    assert.equal(shadow.outcomes.openEpisodes().length, 1, 'not cut while that read has not left');
    shadow.updateEpisodes([], end + 20_000 + 5_000);
    assert.equal(shadow.outcomes.openEpisodes().length, 1, 'nor before it can have settled');
    shadow.updateEpisodes([], end + 20_000 + 30_000);
    assert.equal(shadow.outcomes.openEpisodes().length, 0, 'scored once it has');
    // A planned probe withdrawn at its slot releases its own wait, and only
    // its own: the guard falls back to the probe SENT before it (v0.79.2 review).
    shadow.updateEpisodes([{ ...sym, sinceMs: end + MIN }], end + MIN);
    shadow.updateEpisodes([], end + 2 * MIN);
    const end2 = end + 12 * MIN;
    zd.noteMeasurementProbe(7, end2 - 10_000, 'verify', 'read');
    zd.noteMeasurementPlanned(7, end2 + 20_000);
    zd.clearMeasurementProbe(7, end2 + 20_000);
    shadow.updateEpisodes([], end2);
    assert.equal(shadow.outcomes.openEpisodes().length, 1, 'the sent probe still has 20 s to settle');
    shadow.updateEpisodes([], end2 + 25_000);
    assert.equal(shadow.outcomes.openEpisodes().length, 0, 'and once it has, the episode closes: the withdrawn plan held nothing');
  } finally { zd.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('through the real engine pass: a lone normal sweep read in a held breach owes ONE confirmation that stays owed until the runner takes it, and a slow answer holds the SAME episode on (v0.79.2 review)', async () => {
  const r = await confirmRig('zwtui-rttdoubt-', { staleMs: 120 * 60_000 });
  try {
    r.trip(300);
    r.zd.drainVerifyRequests(r.now());
    r.idle(60_000);
    r.trip(280);
    r.idle(310_000);
    const open = () => r.zd.openEpisodes()?.filter((e) => e.nodeId === 7 && e.kind === 'rtt-degraded') ?? [];
    const held = () => (r.rtt() as { held?: true } | undefined)?.held === true;
    for (let i = 0; i < 5; i++) { r.zd.drainVerifyRequests(r.now()); r.trip(400); r.idle(50_000); }
    r.idle(100 * 60_000);
    assert.ok(held(), 'fixture guard: held');
    assert.equal(open().length, 1, 'fixture guard: one episode');
    r.trip(25); // the sweep reads it normal, once
    assert.equal(r.zd.verifyOwedCount(), 1, 'one confirmation owed');
    r.idle(50_000); // five engine passes before the runner's next tick
    assert.equal(r.zd.verifyOwedCount(), 1, 'still owed: the detector keeps asking about the same round trip');
    assert.deepEqual(r.zd.drainVerifyRequests(r.now()), [{ id: 7, first: false, confirm: true }], 'handed out as a confirmation');
    r.trip(420); // it answers slow
    assert.ok(r.rtt() && !held(), 'live on the slow answer');
    r.idle(11 * 60_000);
    assert.ok(held(), 'held again once that answer leaves the window');
    assert.equal(open().length, 1, 'the SAME episode: the slowdown was not split');
  } finally { r.done(); }
});

test('routeStability sums every held bucket and spans the first bucket\'s start to the last bucket\'s end (v0.79.5)', () => {
  // No screen test reaches it: every one mocks routeStability. This drives it
  // through createZwaveData over a real evidence.json.
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-routestab-'));
  const path = join(dir, 'evidence.json');
  const base = Math.floor((Date.now() - 6 * 3_600_000) / COARSE_BUCKET_MS) * COARSE_BUCKET_MS;
  let clock = base;
  const stats = (tx: number) => ({ rtt: 30, rssi: -60, lwr: null, nlwr: null, commandsTX: tx, commandsRX: tx,
    commandsDroppedTX: 0, commandsDroppedRX: 0, timeoutResponse: 0, lastSeen: null });
  const ev = createEvidenceStore({ path, now: () => clock, uptimeMs: () => 1e9, bootGraceMs: 0 });
  // Buckets 0, 1 and 3 (bucket 2 never sampled): 2 + 0 + 3 route changes.
  for (const [k, rc] of [[0, 2], [1, 0], [3, 3]] as const) {
    clock = base + k * COARSE_BUCKET_MS + 60_000;
    ev.record(5, stats(10 + k), NodeStatus.Alive, { fresh: true, routeChanges: rc }, clock);
  }
  ev.save();
  const zd = createZwaveData({
    client: fakeHa(), entryId: ENTRY, historyPath: null, evidencePath: path, evidenceBootGraceMs: 0, uptimeMs: () => 1e9,
    baselinesPath: join(dir, 'baselines.json'), outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null, log: () => {},
  });
  try {
    // 5 changes, not 3 (the last bucket alone) nor 2 (the first alone); 2 h
    // is 3 bucket widths from the first start to the last start plus the last
    // bucket's own width, not 1.5 h (the last bucket's width dropped).
    assert.deepEqual(zd.routeStability(5), { changes: 5, hours: 2 });
    assert.deepEqual(zd.routeStability(9), { changes: 0, hours: 0 }, 'no buckets: an empty measurement');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a driver server on another network, proven in its state dump after a home-id change, leaves the driver client stopped, not live, and its S2 lane reads no refusal (v0.79.6)', async () => {
  // The network-change path cycles the client with Home Assistant's new home
  // id already known, so the cross-check proves the mismatch inside the dump's
  // own callbacks and stops the client from there. Until v0.79.6 the dump went
  // on to declare the stopped client live, and the S2 lane read 'refused'.
  const srv = await mockServer(); // reports HOME, whatever Home Assistant says
  const ha = fakeHa();
  const logs: string[] = [];
  const zd = createZwaveData({
    client: ha, entryId: ENTRY, refreshMs: 60_000, routePollMs: 60_000,
    historyPath: null, evidencePath: null, driverWsUrl: srv.url, log: (m: string) => logs.push(m),
  });
  try {
    zd.start();
    ha.fireReady();
    await waitFor(() => zd.driverWsState() === 'live' && zd.controller()?.homeId === HOME);
    homeOverride = HOME + 1;
    await (zd as unknown as { refresh: () => Promise<void> }).refresh();
    await waitFor(() => logs.some((l) => l.includes('telemetry PURGED')));
    await sleep(200);
    assert.equal(srv.connectionCount(), 2, 'the network change cycled the client once');
    assert.equal(zd.driverWsState(), 'stopped', logs.filter((l) => l.startsWith('driver-ws')).join(' | '));
    assert.equal(zd.driverWsStatus(), 'stopped');
    assert.equal(zd.s2LaneFault(), null, 'the server refused nothing');
    assert.equal(zd.driverLinkFault(), 'homeId mismatch — driver telemetry PURGED (check driver_ws_url)');
  } finally {
    homeOverride = null;
    zd.stop();
    await srv.close();
  }
});

test('a home-id change the driver server made too: a cross-check read before the new handshake proves no mismatch on the previous server\'s home id (v0.79.6)', async () => {
  // A stick swap or an NVM restore moves the driver server to the new network
  // with Home Assistant. Until v0.79.6 the cycle kept the previous server's
  // home id, so a read of the cross-check before the new handshake (the
  // sleeper watch reads it on every call) compared it with the new one: the
  // telemetry was purged and the client stopped for the rest of the run.
  const srv = await mockServer();
  const ha = fakeHa();
  const logs: string[] = [];
  const zd = createZwaveData({
    client: ha, entryId: ENTRY, refreshMs: 60_000, routePollMs: 60_000,
    historyPath: null, evidencePath: null, driverWsUrl: srv.url, log: (m: string) => logs.push(m),
  });
  try {
    zd.start();
    ha.fireReady();
    await waitFor(() => zd.driverWsState() === 'live' && zd.controller()?.homeId === HOME);
    homeOverride = HOME + 1;
    srv.configure({ homeId: HOME + 1 });
    await (zd as unknown as { refresh: () => Promise<void> }).refresh();
    assert.notEqual(zd.driverWsState(), 'live', 'fixture guard: the cross-check is read before the new handshake');
    zd.sleeperWatches();
    await waitFor(() => zd.driverWsState() === 'live');
    assert.equal(zd.driverLinkFault(), null, logs.filter((l) => l.startsWith('driver-ws')).join(' | '));
    assert.equal(srv.connectionCount(), 2);
  } finally {
    homeOverride = null;
    zd.stop();
    await srv.close();
  }
});

test('an unverifiable closure names its subtype right after the verdict, and LOG keeps it at 80 columns (v0.80.0)', async () => {
  // The ring line read `closed unverifiable (no action)` for a by-design blink
  // and a fixable evidence gap alike; the subtype was computed and reached
  // stdout only. Placed after the verdict word, it survives the ~46 columns of
  // text a Log list row keeps at 80, where a tag at the end did not.
  const { renderLog } = await import('../src/telnet/screens/log');
  const W = (tx: number) => ({ tx, rx: tx, timeouts: 1, rate: 1 / tx, samples: 6,
    freshN: 6, flaps: 0, s2: 0, s2Known: 6, routeChanges: 0, routeKnown: 6,
    rssiMedian: null, rssiN: 0, rttMedian: null, rttN: 0, rateKbpsMin: null });
  const closeOne = async (liveMin: number, unprobeableAtClose = false): Promise<string> => {
    const ha = fakeHa();
    const dir = mkdtempSync(join(tmpdir(), 'zwtui-subtype-'));
    const zd = await bootedZwaveData(ha, {
      refreshMs: 80, routePollMs: 120, evidenceSampleMs: 80,
      evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
      outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
    });
    try {
      const real = zd.snapshot();
      const asListening = real.map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
      const shadow = zd as unknown as {
        snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void;
        nodeWindow: (id: number | null, now: number) => unknown; degradedWindow: (id: number | null, since: number, now: number) => unknown;
      };
      shadow.snapshot = () => asListening;
      // BEFORE: 2 sends, under the timeout floor. AFTER: 100 sends, over it.
      shadow.degradedWindow = () => W(2);
      shadow.nodeWindow = () => W(100);
      const t0 = 1_800_000_000_000;
      const symptom = { kind: 'return-path-degraded', nodeId: 7, severity: 'warn', sinceMs: t0 - liveMin * 60_000 + 60_000,
        basis: 'measured', evidence: [], narrative: 'n' };
      shadow.updateEpisodes([symptom], t0);
      shadow.updateEpisodes([], t0 + 60_000);
      // A node that stopped listening before the close cannot be probed.
      if (unprobeableAtClose) shadow.snapshot = () => real.map((n) => (n.nodeId === 7 ? { ...n, isListening: false } : n));
      shadow.updateEpisodes([], t0 + 12 * 60_000);
      return zd.events().find((e) => /closed/.test(e.text))?.text ?? '';
    } finally {
      zd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const blink = await closeOne(3);
  assert.equal(blink, 'return-path-degraded closed unverifiable: transient (no action)', blink);
  const slow = await closeOne(30);
  assert.equal(slow, 'return-path-degraded closed unverifiable: undersampled (no action)', slow);
  const asleep = await closeOne(3, true);
  assert.equal(asleep, 'return-path-degraded closed unverifiable: unprobeable (no action)', asleep);
  // On the 80-column list row, behind a long node name, the subtype is kept.
  for (const [kind, sub] of [['rtt-degraded', 'transient'], ['quiet-node', 'undersampled']] as const) {
    const ev = { seq: 1, ts: Date.now(), source: 'engine' as const, severity: 'info' as const, kind: 'symptom' as const, nodeId: 7,
      text: `${kind} closed unverifiable: ${sub} (no action)` };
    const n7 = mkNode({ nodeId: 7, name: 'Back Porch Motion Sensor Long Name' });
    const rows = renderLog({ view: mkView({ screen: 'log', cols: 80, rows: 24 }), data: mockData({ events: [ev], nodes: [n7] }),
      visibleNodes: [n7], filtering: false, actionsEnabled: true }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
    assert.ok(rows.some((l) => l.includes(`${kind} closed unverifiable: ${sub}`)), `${kind}: the subtype survives 80 columns:\n${rows.slice(2, 5).join('\n')}`);
  }
});

/* ── v0.80.1: a route change while quarantined, and every same-hop failover ── */

/** The engine with real baselines and a 25±8 ms RTT normal learned on r4 in
 *  every time-of-day band for node 7 (line 57), driven one evidence tick at a
 *  time (v0.80.1). */
async function learnedLineRig(prefix: string) {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 10_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const priv = zd as unknown as {
    runEngine: (now: number) => void;
    lastNodes: NodeSnapshot[];
    snapshot: () => NodeSnapshot[];
    symptomState: Map<string, unknown>;
    lastSymptoms: { kind: string; nodeId: number | null; evidence: { label: string; value: string }[] }[];
    baselines: {
      observe: (id: number, s: Record<string, unknown>, quarantined: boolean) => void;
      rttNormal: (id: number, at: number) => { median: number; scale: number; ready: boolean; days: number } | null;
    };
    evidenceStore: { record: (id: number, stats: NodeSnapshot['stats'], status: NodeStatus, extras: { fresh: boolean }, at: number) => void };
  };
  const roster = priv.snapshot().map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Alive, isListening: true } : n));
  priv.snapshot = () => roster;
  zd.setAutoPingSnapshot(() => runningAutoPing());
  let t = 1_800_000_000_000;
  for (let d = 1; d <= 4; d++) {
    for (let m = 0; m < 24 * 60; m += 30) {
      priv.baselines.observe(7, { t: t - d * 86_400_000 + m * 60_000, fresh: true, rtt: 25, rssi: -76, routeKey: 'r4', dTx: 1, dTimeout: 0 }, false);
    }
  }
  const base = roster.find((n) => n.nodeId === 7)!;
  const st = { tx: 100, rx: base.stats.commandsRX, avg: 25, lwr: { repeaters: [4], protocolDataRate: 3, rssi: -76, repeaterRSSI: [-70], routeFailedBetween: null } as unknown };
  const step = (fresh: boolean) => {
    const stats = { ...base.stats, commandsTX: st.tx, commandsRX: st.rx, rtt: st.avg, rssi: -60, lwr: st.lwr } as NodeSnapshot['stats'];
    t += 10_000;
    priv.evidenceStore.record(7, stats, NodeStatus.Alive, { fresh }, t);
    priv.lastNodes = roster.map((n) => (n.nodeId === 7 ? { ...n, stats } : n));
    priv.runEngine(t);
  };
  /** One round trip at `raw` ms, folded into the driver's 0.75/0.25 average. */
  const trip = (raw: number) => { st.tx += 1; st.avg = Math.round((0.75 * st.avg + 0.25 * raw) * 10) / 10; step(true); };
  const idle = (ms: number) => { for (let i = 0; i < ms / 10_000; i++) step(false); };
  /** The node's own report: RX only, so a fresh sample with no transmission,
   *  its route and average those of its last TX report. */
  const report = () => { st.rx += 1; step(true); };
  const live = () => priv.lastSymptoms.find((s) => s.kind === 'rtt-degraded' && s.nodeId === 7);
  const norm = () => priv.baselines.rttNormal(7, t);
  /** A breach against the learned line: a slow round trip, its confirmation slow too. */
  const breach = () => {
    for (let i = 0; i < 4; i++) trip(25);
    assert.equal(norm()?.ready, true, 'fixture guard: a graduated normal');
    assert.equal(norm()!.median + 4 * norm()!.scale, 57, 'fixture guard: line 57');
    trip(300);
    zd.drainVerifyRequests(t);
    idle(60_000);
    trip(280);
    idle(310_000);
    assert.ok(live(), 'fixture guard: rtt-degraded is live against the learned line');
  };
  return {
    zd, priv, st, trip, idle, report, live, norm, breach,
    stop: () => { zd.stop(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('a node held to a learned 25 ms line that re-routes while over it is judged against the 300 ms ceiling once the new route has carried a second reading, and its rtt-degraded breach lets go (v0.80.1)', async () => {
  // On the reference mesh node 3 left a direct route (25±8 ms, line 57) for one
  // hop via node 6, where its round trips ran about 61 ms. Every reading on the
  // new route was over the old line, so the node was quarantined on each tick,
  // the route reset never ran, and the recommendation sensor named it for a
  // repeater from the old route's normal.
  const R = await learnedLineRig('zwtui-reroute-q-');
  try {
    R.breach();
    // Re-routed while over the line: round trips via node 6 at 61 ms.
    R.st.lwr = { repeaters: [6], protocolDataRate: 3, rssi: -69, repeaterRSSI: [-69], routeFailedBetween: null };
    R.trip(61);
    assert.equal(R.norm()?.ready, true, 'one reading on r6 is not yet a route change: the r4 normal stays');
    R.idle(10_000);
    assert.ok(R.live(), 'and the breach with it');
    R.trip(61);
    assert.ok(R.st.avg > 57 && R.st.avg < 300, `fixture guard: the average (${R.st.avg}) is over the old line and under the ceiling`);
    assert.equal(R.norm()?.ready, false, 'the second r6 reading emptied the RTT bands although the node was quarantined');
    R.idle(10_000);
    assert.equal(R.zd.rttYardstick(7)?.basis, 'ceiling', 'judged against the ceiling until r6 has a normal');
    assert.equal(R.live(), undefined, 'so the breach lets go');
    assert.equal(R.priv.symptomState.has('7:rtt-degraded'), false, 'and nothing is left arming');
  } finally { R.stop(); }
});

test('one failover reading during a real rtt-degraded breach keeps the learned 25±8 ms normal and the breach (v0.80.1)', async () => {
  // A wipe on the first reading of a new route let such an excursion (our own
  // read failing over once on a suspect node) drop a real breach to the 300 ms
  // ceiling, release it, and let the slow readings be learned on the stored
  // route as its normal.
  const R = await learnedLineRig('zwtui-excursion-');
  try {
    R.breach();
    const r4 = R.st.lwr;
    for (let k = 0; k < 5; k++) { R.idle(60_000); R.trip(150); }
    assert.ok(R.live(), 'fixture guard: still slow on r4, still breached');
    R.st.lwr = { repeaters: [], protocolDataRate: 3, rssi: -80, repeaterRSSI: [], routeFailedBetween: [4, 7] };
    R.trip(150);
    R.st.lwr = r4;
    R.idle(10_000);
    R.trip(150);
    R.idle(10_000);
    const n = R.norm();
    assert.equal(n?.ready, true, 'the r4 normal survives the one-reading excursion');
    assert.equal(n!.median + 4 * n!.scale, 57, 'line 57 still');
    assert.equal(R.zd.rttYardstick(7)?.basis, 'learned');
    assert.ok(R.live(), 'and the breach is still live against it');
    for (let k = 0; k < 5; k++) { R.idle(60_000); R.trip(150); }
    assert.equal(R.norm()!.median, 25, 'five more slow readings on r4: nothing slow has been learned');
    assert.ok(R.live(), 'and the breach holds');
  } finally { R.stop(); }
});

test('one failover transmission during a real rtt-degraded breach keeps the learned normal and the breach though the node\'s own reports still carry the failover route (v0.80.1)', async () => {
  // The driver rewrites `lwr` only from TX reports, so a report the node sends
  // on its own after the failover is a fresh sample with no transmission that
  // still reads the failover route. Taken as the route's second sample, it
  // emptied the bands on a single failover TX and released the breach.
  const R = await learnedLineRig('zwtui-excursion-rx-');
  try {
    R.breach();
    const r4 = R.st.lwr;
    for (let k = 0; k < 5; k++) { R.idle(60_000); R.trip(150); }
    assert.ok(R.live(), 'fixture guard: still slow on r4, still breached');
    R.st.lwr = { repeaters: [], protocolDataRate: 3, rssi: -80, repeaterRSSI: [], routeFailedBetween: [4, 7] };
    R.trip(150);
    R.idle(10_000);
    R.report();
    R.idle(10_000);
    R.report();
    const n0 = R.norm();
    assert.equal(n0?.ready, true, 'the node\'s own reports on the failover route do not confirm it: the r4 normal stays');
    R.st.lwr = r4;
    R.idle(10_000);
    R.trip(150);
    R.idle(10_000);
    const n = R.norm();
    assert.equal(n?.ready, true, 'back on r4, the normal is still ready');
    assert.equal(n!.median + 4 * n!.scale, 57, 'line 57 still');
    assert.equal(R.zd.rttYardstick(7)?.basis, 'learned', 'judged against the learned line, not the ceiling');
    assert.ok(R.live(), 'and the breach is still live against it');
  } finally { R.stop(); }
});

test('the engine judges the node-down hold on its own tick, latched once counted, and the provider the add-on runs on hands it to the degraded alarm and /api/health alike (v0.80.1)', async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-downhold-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const tdp = createTuiDataProvider({ zwaveData: buildZwaveDataSource(zd as never), refreshMs: 60_000, log: () => {} } as never);
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const priv = zd as unknown as { runEngine: (now: number) => void; lastNodes: NodeSnapshot[] };
    const dead = zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, status: NodeStatus.Dead, isListening: true } : n));
    let t = Date.now();
    const node7 = { nodeId: 7, deadSinceMs: t, attempts: 0, nextEligibleMs: null, missStreak: 0, launchFailures: 0, pending: 0,
      gaveUp: false, launchGaveUp: false, talkingWhileDead: false, reads: 0, readOwed: false, firstPingOut: false,
      readRevivals24h: 0, probeKills24h: 0, probeHeldUntilMs: null };
    let ap: AutoPingSnapshot = { ...runningAutoPing(), nodes: [node7] };
    zd.setAutoPingSnapshot(() => ap);
    const tick = () => { t += 10_000; priv.lastNodes = dead; priv.runEngine(t); };
    const bo = { writeActions: false, startedAt: 0 };
    const alarm = () => {
      const deg = buildStates(tdp.provider, t, bo).find((s) => s.entity === ENTITY_DEGRADED)!;
      const h = healthConclusions(tdp.provider, t, bo);
      assert.equal(h.conclusionsReady, true, 'fixture guard: the conclusions are ready');
      assert.equal(h.degraded, deg.state === 'on', '/api/health reads the same hold');
      return { state: deg.state, held: deg.attrs.node_down_held };
    };
    for (let i = 0; i <= 30; i++) tick();
    assert.ok(zd.symptoms().some((s) => s.kind === 'node-down' && s.nodeId === 7), 'fixture guard: node-down raised after 5 minutes Dead');
    assert.deepEqual(zd.nodeDownHeld(), [7], 'held on the tick that raised it: no attempt made yet');
    assert.deepEqual(alarm(), { state: 'off', held: [7] }, 'and the add-on\'s provider carries the hold to the alarm');
    ap = { ...ap, nodes: [{ ...node7, attempts: 1, readOwed: true }] };
    tick();
    assert.deepEqual(zd.nodeDownHeld(), [], 'the first ping judged unanswered: counted');
    assert.deepEqual(alarm(), { state: 'on', held: [] });
    ap = { ...ap, nodes: [{ ...node7, deadSinceMs: t }] };
    tick();
    assert.deepEqual(zd.nodeDownHeld(), [], 'auto-ping restarting its episode does not withdraw it');
    assert.equal(alarm().state, 'on');
  } finally {
    tdp.stop();
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two failovers on the same hop with a return to the stored route between them are two route failures; a repeated event, the next report\'s leading half and a route that blinks out are none (v0.80.1)', async () => {
  // The latch compared each pair with the previous event's `lwr ?? nlwr`, and
  // the driver parks the failing route in `nlwr` when the node goes back to
  // its stored one, so the second failover matched it and was never recorded:
  // on the reference mesh 6 failovers on the add-on's own reads were logged in
  // 66 h and 1 was recorded, while the sensor's lower_bound said the count was
  // complete. Each TX report below comes as the throttle sends it on a quiet
  // node: the counter at once with the old route, the route 250 ms later.
  const R = await rerouteZd('zwtui-rfail-');
  try {
    const stored = { repeaters: ['dev-9'], rssi: -70, repeater_rssi: [-68], route_failed_between: null, protocol_data_rate: 3 };
    const failover = { repeaters: [], rssi: -80, repeater_rssi: [], route_failed_between: ['dev-9', DEV_ID], protocol_data_rate: 3 };
    const ev = (tx: number, lwr: Record<string, unknown> | null, nlwr: Record<string, unknown> | null) =>
      pushStats(R.ha, statsEvent({ commands_tx: tx, commands_rx: tx, lwr, nlwr }));
    ev(20, stored, R.direct);
    const n0 = R.zd.routeFailures(7).length;
    const got = () => R.zd.routeFailures(7).slice(n0).map((f) => f.between);
    ev(21, stored, R.direct);
    ev(21, failover, stored);
    assert.deepEqual(got(), [[0, 7]], 'the first failover is recorded');
    ev(21, failover, stored);
    assert.deepEqual(got(), [[0, 7]], 'the same event again records nothing');
    ev(22, failover, stored);
    ev(22, stored, failover);
    assert.deepEqual(got(), [[0, 7]], 'back on the stored route: the next report\'s leading half still carries the failover, unchanged');
    ev(23, stored, failover);
    ev(23, failover, stored);
    assert.deepEqual(got(), [[0, 7], [0, 7]], 'the second failover on the same hop is recorded too');
    ev(23, null, null);
    ev(23, failover, stored);
    assert.deepEqual(got(), [[0, 7], [0, 7]], 'and the same report after its route blinked out is not recorded again');
    // Two in a row with no other report between them, in one event each: the
    // next one's route statistics differ in their readings.
    ev(24, { ...failover, rssi: -83, repeater_rssi: [] }, stored);
    assert.deepEqual(got(), [[0, 7], [0, 7], [0, 7]], 'a failover straight after a failover is recorded by its new readings');
  } finally { R.stop(); }
});

test('a new driver\'s failover is recorded even at the TX count the old driver\'s last one was recorded at; a first event\'s replayed failover is not (v0.80.1)', async () => {
  const R = await rerouteZd('zwtui-rfail-reset-');
  try {
    const stored = { repeaters: ['dev-9'], rssi: -70, repeater_rssi: [-68], route_failed_between: null, protocol_data_rate: 3 };
    const failover = { repeaters: [], rssi: -80, repeater_rssi: [], route_failed_between: ['dev-9', DEV_ID], protocol_data_rate: 3 };
    const ev = (tx: number, lwr: Record<string, unknown> | null) =>
      pushStats(R.ha, statsEvent({ commands_tx: tx, commands_rx: tx, lwr, nlwr: null }));
    const n0 = R.zd.routeFailures(7).length;
    ev(30, stored);
    ev(31, failover);
    assert.equal(R.zd.routeFailures(7).length - n0, 1, 'fixture guard: recorded at TX 31');
    ev(1, null); // counters backwards: a new driver
    ev(30, stored);
    ev(31, failover);
    assert.equal(R.zd.routeFailures(7).length - n0, 2, 'the new driver\'s TX 31 is another report');
  } finally { R.stop(); }
  // The first event is a replay of driver state: its failover may be old.
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-rfail-replay-'));
  const zd = await bootedZwaveData(ha, { refreshMs: 80, evidencePath: join(dir, 'evidence.json'), driverWsUrl: null });
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const failover = { repeaters: [], rssi: -80, repeater_rssi: [], route_failed_between: ['dev-9', DEV_ID], protocol_data_rate: 3 };
    pushStats(ha, statsEvent({ commands_tx: 40, commands_rx: 40, lwr: failover, nlwr: null }));
    pushStats(ha, statsEvent({ commands_tx: 40, commands_rx: 40, lwr: null, nlwr: null }));
    pushStats(ha, statsEvent({ commands_tx: 40, commands_rx: 40, lwr: failover, nlwr: null }));
    assert.equal(zd.routeFailures(7).length, 0, 'the replay records nothing, and marks its report as seen');
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failover the statistics throttle folded into the return to the stored route is recorded once, from nlwr; the same parked route again, after a blink or after it was seen in lwr, is not (v0.80.1)', async () => {
  // Two TX reports inside one 250 ms throttle window, the failover and the
  // return to the stored route, arrive as one event: `lwr` the stored route,
  // `nlwr` the failover. v0.80.0 recorded it through its `lwr ?? nlwr`
  // fallback; reading `lwr` alone missed it.
  const R = await rerouteZd('zwtui-rfail-coal-');
  try {
    const stored = { repeaters: ['dev-9'], rssi: -70, repeater_rssi: [-68], route_failed_between: null, protocol_data_rate: 3 };
    const other = { repeaters: [], rssi: -75, repeater_rssi: [], route_failed_between: null, protocol_data_rate: 3 };
    const failover = { repeaters: [], rssi: -80, repeater_rssi: [], route_failed_between: ['dev-9', DEV_ID], protocol_data_rate: 3 };
    const ev = (tx: number, lwr: Record<string, unknown> | null, nlwr: Record<string, unknown> | null) =>
      pushStats(R.ha, statsEvent({ commands_tx: tx, commands_rx: tx, lwr, nlwr }));
    ev(50, stored, other);
    const n0 = R.zd.routeFailures(7).length;
    const got = () => R.zd.routeFailures(7).length - n0;
    ev(52, stored, failover);
    assert.equal(got(), 1, 'the folded failover is recorded');
    ev(52, stored, failover);
    ev(53, stored, failover);
    assert.equal(got(), 1, 'the same event again, and the next report with the failover still parked, record nothing');
    ev(53, null, null);
    ev(54, stored, failover);
    assert.equal(got(), 1, 'nor does the parked route after its statistics blink out');
    // The split shape: seen in lwr, recorded there, then parked — one record.
    const second = { ...failover, rssi: -82 };
    ev(55, stored, failover);
    ev(55, second, stored);
    ev(56, second, stored);
    ev(56, stored, second);
    assert.equal(got(), 2, 'a failover seen in lwr and then parked is one failure');
    // Two folded into one event, neither seen in lwr: both are recorded.
    ev(58, { ...failover, rssi: -84 }, { ...failover, rssi: -83 });
    assert.equal(got(), 4, 'a failover in lwr and an unseen one parked in nlwr are two');
    ev(58, { ...failover, rssi: -84 }, { ...failover, rssi: -83 });
    assert.equal(got(), 4, 'and that event again records nothing');
    // The first event after the statistics cache is dropped is a replay: a
    // failover parked in it is old.
    (R.zd as unknown as { forgetSwappedDevice: (id: number, now: number) => void }).forgetSwappedDevice(7, Date.now());
    const n1 = R.zd.routeFailures(7).length;
    ev(60, stored, { ...failover, rssi: -86 });
    assert.equal(R.zd.routeFailures(7).length - n1, 0, 'a replay\'s parked failover is not recorded');
  } finally { R.stop(); }
});

test('a route-failure mark goes with the node\'s statistics cache: after a device swap, a home-id change, a re-discovered entry or an eviction, a failover at the old mark\'s TX count is recorded (v0.80.1)', async () => {
  // The mark outlived the cache it described. The next event then had no
  // previous one, so no counters could go backwards and clear it, and a
  // failover at exactly the marked TX count was dropped as already recorded.
  const stored = { repeaters: ['dev-9'], rssi: -70, repeater_rssi: [-68], route_failed_between: null, protocol_data_rate: 3 };
  const failover = { repeaters: [], rssi: -80, repeater_rssi: [], route_failed_between: ['dev-9', DEV_ID], protocol_data_rate: 3 };
  const node8 = { node_id: 8, status: 4, ready: true, is_routing: true, is_secure: false };
  type Rig = Awaited<ReturnType<typeof rerouteZd>>;
  const paths: Array<[string, Record<string, unknown>, (R: Rig) => Promise<void>]> = [
    ['a device swap', {}, async (R) => { (R.zd as unknown as { forgetSwappedDevice: (id: number, now: number) => void }).forgetSwappedDevice(7, Date.now()); }],
    ['a home-id change', {}, async (R) => {
      homeOverride = HOME + 1;
      await (R.zd as unknown as { refresh: () => Promise<void> }).refresh();
      await waitFor(() => R.logged.some((l) => /network changed/.test(l)));
    }],
    // Only a discovered entry is re-discovered: none is seeded here.
    ['a re-discovered entry', { entryId: undefined }, async (R) => {
      failNetworkStatus = 'HA WS error: boom';
      await waitFor(() => R.logged.some((l) => /re-discovering zwave_js entry/.test(l)), 4000);
      failNetworkStatus = null;
    }],
    ['an eviction', { evictAfterMs: 1 }, async (R) => {
      rosterNodes = [NODE7, node8];
      await waitFor(() => R.zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 8), 4000);
      rosterNodes = [node8];
      await waitFor(() => R.zd.events().some((e) => /node 7 .*left the network|left the network.*node 7/.test(e.text)), 4000);
      rosterNodes = [NODE7, node8];
      await waitFor(() => R.zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    }],
  ];
  for (const [label, extra, drop] of paths) {
    const R = await rerouteZd('zwtui-rfail-stale-', extra);
    try {
      const ev = (tx: number, lwr: Record<string, unknown> | null, nlwr: Record<string, unknown> | null) =>
        pushStats(R.ha, statsEvent({ commands_tx: tx, commands_rx: tx, lwr, nlwr }));
      const n0 = R.zd.routeFailures(7).length;
      ev(30, stored, null);
      ev(31, failover, stored);
      assert.equal(R.zd.routeFailures(7).length - n0, 1, `${label}: fixture guard, recorded at TX 31`);
      await drop(R);
      const n1 = R.zd.routeFailures(7).length;
      ev(30, stored, null); // the first event after the cache was dropped: a replay
      ev(31, failover, stored);
      assert.equal(R.zd.routeFailures(7).length - n1, 1, `${label}: the failover at TX 31 is another TX report`);
    } finally {
      homeOverride = null;
      failNetworkStatus = null;
      rosterNodes = [NODE7];
      R.stop();
    }
  }
});

test('an engine closure line gives its before-window\'s age from the readings that window was built on (v0.80.1)', async () => {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-beforeage-'));
  const logged: string[] = [];
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null, log: (m: string) => { logged.push(m); },
  });
  try {
    const real = zd.snapshot();
    const shadow = zd as unknown as {
      snapshot: () => NodeSnapshot[]; updateEpisodes: (s: unknown[], now: number) => void;
      evidenceStore: { record: (id: number, stats: NodeSnapshot['stats'], status: NodeStatus, extras: { fresh: boolean }, at: number) => void };
    };
    const asListening = real.map((n) => (n.nodeId === 7 ? { ...n, isListening: true } : n));
    shadow.snapshot = () => asListening;
    const base = real.find((n) => n.nodeId === 7)!;
    const t0 = 1_800_000_000_000;
    // Four slow readings, the newest at t0.
    for (let i = 0; i < 4; i++) {
      shadow.evidenceStore.record(7, { ...base.stats, commandsTX: 100 + i, rtt: 400, rssi: -60 }, NodeStatus.Alive, { fresh: true }, t0 - 3 * 60_000 + i * 60_000);
    }
    const symptom = { kind: 'rtt-degraded', nodeId: 7, severity: 'watch', sinceMs: t0 - 4 * 60_000, basis: 'measured', evidence: [], narrative: 'n' };
    shadow.updateEpisodes([symptom], t0);
    shadow.updateEpisodes([], t0 + 60_000);
    shadow.updateEpisodes([], t0 + 12 * 60_000);
    const line = logged.find((l) => /episode 7:rtt-degraded/.test(l)) ?? '';
    assert.match(line, / age=12m \| after /, `twelve minutes from the newest before reading to the close: ${line}`);
  } finally {
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── withdrawn vs cleared through the engine (v0.82.0 review, round 32) ───── */

/** A 32-minute ring for one node, every sample seen except its S2 reading,
 *  which `rate` gives per sample time (null: the lane dark). */
function s2RateRing(now: number, rate: (t: number) => number | null): EvidenceSample[] {
  const out: EvidenceSample[] = [];
  for (let m = 31; m >= 0; m--) {
    const t = now - m * 60_000;
    out.push({ t, dTx: 100, dTimeout: 0, dDropTx: 0, dRx: 5, dFlaps: 0, dRouteChanges: 0, dS2Resync: rate(t), fresh: true,
      rtt: 30, rssi: -60, rateKbps: 100, routeKey: 'direct', status: NodeStatus.Alive, lastSeen: null, isListening: null, isFrequentListening: null } as EvidenceSample);
  }
  return out;
}

/** Nodes 7 and 9 listening; `tick(m, rates)` runs the engine at T0 + m min on
 *  rings built from `rates`. `lines()` is the Log's s2-desync endings, sorted. */
async function s2EndRig() {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-s2end-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const done = () => { zd.stop(); rmSync(dir, { recursive: true, force: true }); };
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
  } catch (err) { done(); throw err; }
  const priv = zd as unknown as { runEngine: (now: number) => void; lastNodes: NodeSnapshot[];
    evidenceStore: { forNode: (id: number) => EvidenceSample[] }; symptomState: Map<string, { held?: true; since: number; lastSeen: number }>;
    lastSymptoms: { kind: string; nodeId: number | null }[] };
  const n7 = zd.snapshot().find((n: NodeSnapshot) => n.nodeId === 7)!;
  priv.lastNodes = [{ ...n7, isListening: true, status: NodeStatus.Alive }, { ...n7, nodeId: 9, name: 'Node 9', isListening: true, status: NodeStatus.Alive }];
  const T0 = Math.floor(Date.now() / 60_000) * 60_000;
  const rings = new Map<number, EvidenceSample[]>();
  priv.evidenceStore.forNode = (id) => rings.get(id) ?? [];
  const tick = (m: number, rates: Record<number, (t: number) => number | null>) => {
    const now = T0 + m * 60_000;
    rings.clear();
    for (const [id, f] of Object.entries(rates)) rings.set(Number(id), s2RateRing(now, f));
    priv.runEngine(now);
  };
  const shown = (id: number) => priv.lastSymptoms.some((s) => s.kind === 's2-desync' && s.nodeId === id);
  const lines = () => zd.events().filter((e) => /^s2-desync (cleared|withdrawn)/.test(e.text)).map((e) => `${e.nodeId}: ${e.text}`).sort();
  return { priv, T0, tick, shown, lines, done };
}
const S2_STORM = () => 0.5;
const S2_DARK = () => null;
const S2_QUIET = () => 0;
const S2_WITHDRAWN = 's2-desync withdrawn unjudged — its hold ran out with no verdict';

test('an s2-desync SHOWN on its last tick, then no engine tick for a whole window and its lane dark, is withdrawn, not cleared (v0.82.0 review)', async () => {
  // Withdrawal reads maturity from the clocks, not the held flag: a host
  // suspend or a stalled loop can leave a shown one unjudged past its window.
  const r = await s2EndRig();
  try {
    for (let m = 0; m <= 6; m++) r.tick(m, { 7: S2_STORM });
    assert.ok(r.shown(7), 'fixture guard: shown');
    assert.notEqual(r.priv.symptomState.get('7:s2-desync')?.held, true, 'fixture guard: not flagged held');
    r.tick(40, { 7: S2_DARK });
    assert.equal(r.priv.symptomState.has('7:s2-desync'), false, 'fixture guard: dropped');
    assert.deepEqual(r.lines(), [`7: ${S2_WITHDRAWN}`]);
  } finally { r.done(); }
});

test('an s2-desync matured at exactly the dwell, then held dark to its deadline, is withdrawn (v0.82.0 review)', async () => {
  // dwell() shows an entry at now − since >= DWELL_MS; one shown at exactly the
  // dwell was announced, so its unjudged end is a withdrawal.
  const r = await s2EndRig();
  try {
    const burst = (t: number) => (t >= r.T0 + 6 * 60_000 ? null : t === r.T0 ? 12 : 0);
    for (let m = 0; m <= 5; m++) r.tick(m, { 7: burst });
    const e = r.priv.symptomState.get('7:s2-desync')!;
    assert.ok(r.shown(7) && e.lastSeen - e.since === 5 * 60_000, 'fixture guard: shown, matured at exactly the dwell');
    for (let m = 6; m <= 36; m++) r.tick(m, { 7: burst });
    assert.equal(r.priv.symptomState.has('7:s2-desync'), false, 'fixture guard: dropped');
    assert.deepEqual(r.lines(), [`7: ${S2_WITHDRAWN}`]);
  } finally { r.done(); }
});

test('after a withdrawal, the same key raised again and judged clear is logged cleared: the withdrawn set is one tick\'s (v0.82.0 review)', async () => {
  const r = await s2EndRig();
  try {
    for (let m = 0; m <= 6; m++) r.tick(m, { 7: S2_STORM });
    r.tick(40, { 7: S2_DARK });
    for (let m = 41; m <= 47; m++) r.tick(m, { 7: S2_STORM });
    assert.ok(r.shown(7), 'fixture guard: raised again');
    r.tick(48, { 7: S2_QUIET });
    assert.equal(r.priv.symptomState.has('7:s2-desync'), false, 'fixture guard: judged clear');
    assert.deepEqual(r.lines(), ['7: s2-desync cleared', `7: ${S2_WITHDRAWN}`]);
  } finally { r.done(); }
});

test('one node\'s s2-desync withdrawn and another\'s judged clear on the same tick are logged apart (v0.82.0 review)', async () => {
  const r = await s2EndRig();
  try {
    for (let m = 0; m <= 6; m++) r.tick(m, { 7: S2_STORM, 9: S2_STORM });
    assert.ok(r.shown(7) && r.shown(9), 'fixture guard: both shown');
    r.tick(40, { 7: S2_DARK, 9: S2_QUIET });
    assert.deepEqual(r.lines(), [`7: ${S2_WITHDRAWN}`, '9: s2-desync cleared']);
  } finally { r.done(); }
});

test('a node off the roster keeps its logged symptoms: none is logged cleared while it is gone or at its eviction, and a device on the freed id is announced afresh (v0.82.0 review)', async () => {
  // The detector judges only roster nodes. Through the review a roster blink
  // logged "missed-replies cleared" and then a fresh onset with the old since,
  // and an exclusion logged it cleared beside "node 7 left the network".
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-offroster-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null, evictAfterMs: 50,
  });
  const node8 = { node_id: 8, status: 4, ready: true, is_routing: true, is_secure: false };
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const priv = zd as unknown as { runEngine: (now: number) => void; tick: () => Promise<void>; pollTimer: ReturnType<typeof setTimeout> | null;
      lastNodes: NodeSnapshot[]; evidenceStore: { coarseForNode: (id: number) => CoarseBucket[] } };
    const poll = async () => { if (priv.pollTimer) clearTimeout(priv.pollTimer); await priv.tick(); };
    const listening = (): NodeSnapshot[] => zd.snapshot().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, status: NodeStatus.Alive } : n));
    const T0 = Date.now();
    const shape = missedReplyRing(T0);
    priv.evidenceStore.coarseForNode = (id) => (id === 7 ? shape : []);
    const lines = () => zd.events().filter((e) => e.kind === 'symptom' && e.nodeId === 7 && /^missed-replies/.test(e.text))
      .reverse().map((e) => (e.text.startsWith('missed-replies:') ? 'onset' : e.text));
    const on7 = () => priv.lastNodes.some((n) => n.nodeId === 7);
    priv.lastNodes = listening();
    priv.runEngine(T0);
    priv.runEngine(T0 + 6 * 60_000);
    assert.deepEqual(lines(), ['onset'], 'fixture guard: raised and logged');
    // A blink: off the roster for one engine tick, back inside the eviction dwell.
    rosterNodes = [node8];
    await poll();
    assert.equal(on7(), false, 'fixture guard: off the roster');
    priv.runEngine(T0 + 7 * 60_000);
    assert.deepEqual(lines(), ['onset'], 'not judged, so not cleared');
    rosterNodes = [NODE7, node8];
    await poll();
    priv.lastNodes = listening();
    priv.runEngine(T0 + 8 * 60_000);
    assert.deepEqual(lines(), ['onset'], 'back with it still shown: no second onset');
    // An exclusion: off the roster, then evicted.
    rosterNodes = [node8];
    await poll();
    priv.runEngine(T0 + 9 * 60_000);
    await sleep(80);
    await poll();
    assert.ok(zd.events().some((e) => /node 7 left the network/.test(e.text)), 'fixture guard: evicted');
    priv.runEngine(T0 + 10 * 60_000);
    assert.deepEqual(lines(), ['onset'], 'nothing cleared at the eviction either');
    // Another device included on the freed id raises it again: a new onset.
    rosterNodes = [NODE7, node8];
    await poll();
    priv.lastNodes = listening();
    priv.runEngine(T0 + 11 * 60_000);
    priv.runEngine(T0 + 17 * 60_000);
    assert.deepEqual(lines(), ['onset', 'onset'], 'the eviction dropped the old key, so the new device\'s symptom is logged');
    // A mesh-level symptom has no node to be off the roster: its end is a clearance.
    (zd as unknown as { loggedSymptomKeys: Map<string, unknown> }).loggedSymptomKeys.set('mesh:controller-degraded', { severity: 'crit', nodeId: null, kind: 'controller-degraded' });
    priv.runEngine(T0 + 18 * 60_000);
    assert.ok(zd.events().some((e) => e.text === 'controller-degraded cleared' && e.nodeId == null), 'a mesh-level end is logged cleared');
  } finally {
    rosterNodes = [NODE7];
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** What node 7 reads in a blink rig: off the roster, or one of these. */
type SevenReads = 'alive' | 'dead' | 'unknown' | 'asleep' | 'gone';
const SEVEN_STATUS: Record<Exclude<SevenReads, 'gone'>, NodeStatus> = { unknown: NodeStatus.Unknown, asleep: NodeStatus.Asleep, dead: NodeStatus.Dead, alive: NodeStatus.Alive };

/** Nodes 7 and 70 on the roster, both listening, each raising missed-replies
 *  on the coarse shape `shapes` holds for it (v0.82.0 review). */
async function offRosterRig() {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-offroster-'));
  const NODE70 = { node_id: 70, status: 4, ready: true, is_routing: true, is_secure: false };
  rosterNodes = [NODE7, NODE70];
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null, evictAfterMs: 50,
  });
  const done = () => { rosterNodes = [NODE7]; zd.stop(); rmSync(dir, { recursive: true, force: true }); };
  try {
    await waitFor(() => [7, 70].every((id) => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === id)), 4000);
  } catch (err) { done(); throw err; }
  const priv = zd as unknown as { runEngine: (now: number) => void; tick: () => Promise<void>; pollTimer: ReturnType<typeof setTimeout> | null;
    lastNodes: NodeSnapshot[]; evidenceStore: { coarseForNode: (id: number) => CoarseBucket[] };
    loggedSymptomKeys: Map<string, { severity: string; nodeId: number | null; kind: string }> };
  const poll = async () => { if (priv.pollTimer) clearTimeout(priv.pollTimer); await priv.tick(); };
  const T0 = Date.now();
  const shapes = new Map<number, CoarseBucket[]>([[7, missedReplyRing(T0)], [70, missedReplyRing(T0)]]);
  priv.evidenceStore.coarseForNode = (id) => shapes.get(id) ?? [];
  const listening = (over: Partial<NodeSnapshot> = {}): NodeSnapshot[] => zd.snapshot()
    .map((n) => (n.nodeId === 7 || n.nodeId === 70 ? { ...n, isListening: true, status: NodeStatus.Alive, ...(n.nodeId === 7 ? over : {}) } : n));
  const lines = (id: number) => zd.events().filter((e) => e.kind === 'symptom' && e.nodeId === id).reverse()
    .map((e) => (/^[a-z0-9-]+: /.test(e.text) ? `onset ${e.text.slice(0, e.text.indexOf(':'))}` : e.text));
  const keysOf = (id: number) => [...priv.loggedSymptomKeys.keys()].filter((k) => k.startsWith(`${id}:`));
  return { zd, priv, poll, T0, shapes, listening, lines, keysOf, done, NODE70 };
}
const cleanRing = (bs: CoarseBucket[]) => bs.map((b) => ({ ...b, dTimeout: 0 }));

test('a node back on the roster after a blink is judged again: its symptom\'s end is logged (v0.82.0 review)', async () => {
  // The round-32 hold kept an off-roster node's keys; nothing pinned that it
  // lets go once the node is back, so a latch that kept such a node unjudged
  // passed the suite and its recovery was never logged.
  const r = await offRosterRig();
  try {
    r.priv.lastNodes = r.listening();
    r.priv.runEngine(r.T0);
    r.priv.runEngine(r.T0 + 6 * 60_000);
    assert.deepEqual(r.lines(7), ['onset missed-replies'], 'fixture guard: raised and logged');
    rosterNodes = [r.NODE70];
    await r.poll();
    r.priv.runEngine(r.T0 + 7 * 60_000);
    rosterNodes = [NODE7, r.NODE70];
    await r.poll();
    r.priv.lastNodes = r.listening();
    r.priv.runEngine(r.T0 + 8 * 60_000);
    assert.deepEqual(r.lines(7), ['onset missed-replies'], 'fixture guard: the blink logged nothing');
    r.shapes.set(7, cleanRing(r.shapes.get(7)!));
    r.priv.runEngine(r.T0 + 9 * 60_000);
    assert.deepEqual(r.lines(7), ['onset missed-replies', 'missed-replies cleared'], 'judged clear once back');
    assert.deepEqual(r.keysOf(7), []);
  } finally { r.done(); }
});

test('a not-ready node on the roster is judged: its missed-replies end is logged, as the detector judges it with no ready gate (v0.82.0 review)', async () => {
  // A failed interview on the faulty node must not blind missed-replies; the
  // Log's roster set must hold every roster node, not only the ready ones.
  const r = await offRosterRig();
  try {
    r.priv.lastNodes = r.listening({ ready: false });
    r.priv.runEngine(r.T0);
    r.priv.runEngine(r.T0 + 6 * 60_000);
    assert.deepEqual(r.lines(7), ['onset missed-replies'], 'fixture guard: raised on a not-ready node');
    r.shapes.set(7, cleanRing(r.shapes.get(7)!));
    r.priv.runEngine(r.T0 + 7 * 60_000);
    assert.deepEqual(r.lines(7), ['onset missed-replies', 'missed-replies cleared']);
  } finally { r.done(); }
});

test('an eviction drops only the evicted node\'s logged keys, every kind of them: node 70 is untouched by node 7\'s, and a device on 7\'s freed id inherits none of them (v0.82.0 review)', async () => {
  const r = await offRosterRig();
  try {
    r.priv.lastNodes = r.listening();
    r.priv.runEngine(r.T0);
    r.priv.runEngine(r.T0 + 6 * 60_000);
    assert.deepEqual(r.lines(70), ['onset missed-replies'], 'fixture guard: 70 raised and logged');
    r.priv.loggedSymptomKeys.set('7:s2-desync', { severity: 'warn', nodeId: 7, kind: 's2-desync' });
    rosterNodes = [r.NODE70];
    await r.poll();
    r.priv.runEngine(r.T0 + 7 * 60_000);
    await sleep(80);
    await r.poll();
    assert.ok(r.zd.events().some((e) => /node 7 left the network/.test(e.text)), 'fixture guard: evicted');
    assert.deepEqual(r.keysOf(7), [], 'every kind of the evicted node\'s keys goes');
    assert.deepEqual(r.keysOf(70), ['70:missed-replies'], 'node 70\'s key is not one of them');
    r.priv.lastNodes = r.listening();
    r.priv.runEngine(r.T0 + 8 * 60_000);
    assert.ok(r.zd.symptoms().some((x) => x.nodeId === 70 && x.kind === 'missed-replies'), 'fixture guard: 70 still shown');
    assert.deepEqual(r.lines(70), ['onset missed-replies'], 'node 70 keeps its key: no second onset');
    // Another device on the freed id, quiet: nothing of the old one is logged.
    r.shapes.set(7, []);
    rosterNodes = [NODE7, r.NODE70];
    await r.poll();
    r.priv.lastNodes = r.listening();
    r.priv.runEngine(r.T0 + 9 * 60_000);
    assert.deepEqual(r.lines(7), ['onset missed-replies'], 'no s2-desync cleared for the new device');
  } finally { r.done(); }
});

test('an eviction or a device swap drops the node\'s owed verification probes, and only its own: a device on the freed id owes the old one nothing (v0.82.0 review)', async () => {
  // The eviction abandoned the node's episodes but kept the burst they had
  // booked: after "node 7 left the network" verifyOwedFor(7) still read 5,
  // and the probes went to whatever device next used the id.
  const r = await offRosterRig();
  try {
    const inner = r.priv as unknown as { verifyOwed: Map<number, { left: number; nextAt: number }>; forgetSwappedDevice: (id: number, now: number) => void };
    const owe = (id: number, left: number) => inner.verifyOwed.set(id, { left, nextAt: 0 });
    owe(7, 5); owe(70, 4);
    assert.equal(r.zd.verifyOwedFor(7), 5, 'fixture guard: 7 owes a burst');
    rosterNodes = [r.NODE70];
    await r.poll();
    r.priv.runEngine(r.T0 + 7 * 60_000);
    await sleep(80);
    await r.poll();
    assert.ok(r.zd.events().some((e) => /node 7 left the network/.test(e.text)), 'fixture guard: evicted');
    assert.equal(r.zd.verifyOwedFor(7), 0, 'the evicted node owes nothing');
    assert.equal(r.zd.verifyOwedFor(70), 4, 'node 70\'s burst is not one of them');
    assert.equal(r.zd.verifyOwedCount(), 1, 'the fleet count drops by one (ENGINE verify-owed)');
    owe(7, 5);
    inner.forgetSwappedDevice(7, r.T0 + 8 * 60_000);
    assert.equal(r.zd.verifyOwedFor(7), 0, 'a swapped device owes nothing of the old one\'s');
    assert.equal(r.zd.verifyOwedFor(70), 4, 'node 70\'s burst is kept through 7\'s swap');
  } finally { r.done(); }
});

/* ── v0.82.0 review: owed probes at a network change ──────────────────────
 * The real auto-ping runner wired to the engine as index.ts wires it, the
 * verification lane included (verifyRequests, verifyOwedCount, departed), a
 * spy for every probe it sends. Nodes 7 and 8 are listening. The poll loop is
 * driven by hand: `step(m)` runs a roster poll and a runner tick at T0 + m
 * min; the runner sends nothing in its first five minutes (its boot window).
 * The episode lifecycle is the engine pass's own updateEpisodes, fed an
 * rtt-degraded symptom per node id by `episodes(m, ids, since)`. With
 * `foreign` the learned stores on disk carry another controller's home id,
 * so the mesh-identity question is pending from the boot; `files` are
 * written beside them first. */
async function owedRig(o: { foreign?: boolean; files?: Record<string, string> } = {}) {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-owed-'));
  const NODE8 = { node_id: 8, status: 4, ready: true, is_routing: true, is_secure: false };
  let seven = true;
  const roster = () => [...(seven ? [NODE7] : []), NODE8];
  rosterNodes = roster();
  if (o.foreign) {
    writeFileSync(join(dir, 'outcomes.json'), JSON.stringify({ v: 1, homeId: 12345, control: [] }));
    writeFileSync(join(dir, 'baselines.json'), JSON.stringify({ v: 0, homeId: 12345 }));
  }
  for (const [name, body] of Object.entries(o.files ?? {})) writeFileSync(join(dir, name), body);
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null, uptimeMs: () => 1e9,
  });
  const tdp = createTuiDataProvider({ zwaveData: buildZwaveDataSource(zd as never), refreshMs: 60_000, log: () => {} } as never);
  const priv = zd as unknown as { tick: () => Promise<void>; pollTimer: ReturnType<typeof setTimeout> | null;
    driverListening: Map<number, { isListening: boolean | null; isFrequentListening: boolean | null }>;
    updateEpisodes: (s: unknown[], now: number) => void; pendingResolve: Map<string, number>;
    verifyOwed: Map<number, { left: number; nextAt: number; confirm?: true }> };
  // The driver link's listening flags (a home-id change drops them; the new
  // network's dump brings them back).
  const listen = () => { for (const id of [7, 8]) priv.driverListening.set(id, { isListening: true, isFrequentListening: false }); };
  listen();
  const MIN = 60_000;
  // After the boot's own stamps, so the rig's clock never runs back past them.
  const T0 = (Math.floor(Date.now() / MIN) + 1) * MIN;
  let clock = T0;
  const realNow = Date.now;
  Date.now = () => clock;
  const sent: { id: number; m: number }[] = [];
  const ap = startAutoPing({
    nodes: () => zd.snapshot(), controller: () => null, ready: () => true,
    ping: async () => true,
    probe: async (id: number) => { sent.push({ id, m: (clock - T0) / MIN }); return true; },
    onMeasurementSent: (n, at, lane, frame) => zd.noteMeasurementProbe(n, at, lane, frame),
    onMeasurementPlanned: (n, at) => zd.noteMeasurementPlanned(n, at),
    onMeasurementWithdrawn: (n, at) => zd.clearMeasurementProbe(n, at),
    onProbeResult: (nodeId, answered, cls, frame) => zd.recordProbeResult(nodeId, answered, cls, frame),
    departed: () => zd.drainDepartedNodes(),
    verifyRequests: (now, skip, notProbed) => zd.drainVerifyRequests(now, skip, notProbed),
    verifyOwedCount: () => zd.verifyOwedCount(),
    log: (sev, id, text) => zd.logEngineAction(sev, id, text),
    log2: Object.assign(() => {}, { warn: () => {}, debug: () => {}, error: () => {} }),
    config: { enabled: true, writeActions: true, afterMs: 10 * MIN, maxAttempts: 3, staleMs: 0 },
    tickMs: 2_000_000_000, now: () => clock, setTimer: () => {}, probeSpacingMs: 0,
  });
  zd.setAutoPingSnapshot(() => ap.snapshot());
  const done = () => { Date.now = realNow; homeOverride = null; ap.stop(); tdp.stop(); rosterNodes = [NODE7]; zd.stop(); rmSync(dir, { recursive: true, force: true }); };
  const poll = async () => { if (priv.pollTimer) clearTimeout(priv.pollTimer); await priv.tick(); };
  const step = async (m: number, on7 = true) => {
    clock = T0 + m * MIN;
    seven = on7;
    rosterNodes = roster();
    await poll();
    ap.tick();
  };
  const episodes = (m: number, ids: number[], since = 0) => priv.updateEpisodes(ids.map((nodeId) => (
    { kind: 'rtt-degraded', nodeId, severity: 'warn', sinceMs: T0 + since * MIN, basis: 'measured', evidence: [], narrative: '' })), T0 + m * MIN);
  /** Probes sent to `id` from minute `from` on, by minute. */
  const sentTo = (id: number, from: number) => sent.filter((s) => s.id === id && s.m >= from).map((s) => s.m);
  /** The Log's verification-probe lines for `id` from minute `from` on, oldest first. */
  const probeLines = (id: number, from: number) => zd.events()
    .filter((e) => e.nodeId === id && /verification probe/.test(e.text) && e.ts >= T0 + from * MIN).map((e) => e.text).reverse();
  /** DETAIL for node `id`, its debt row read from the engine; the probe
   *  coverage is a fixture, since the row sits in the EVIDENCE section. */
  const detail = (id: number): string => {
    const nodes = zd.snapshot();
    const cov = { firstSeenAt: 2_000, samples: 500, freshSamples: 480, statusFeedLive: true, statsFeedLive: true,
      probesAsked: 40, probesAnswered: 31, probesSelfProven: 9, probesEchoOnly: 20, probesAttribUnknown: 0, probesUnheard: 11,
      probesReadAsked: 0, probesReadAnswered: 0, laneEpoch: 1_000, creditEpoch: 1_000 };
    const d = { ...tdp.provider, nodeById: (x: number) => nodes.find((n) => n.nodeId === x), verifyOwedFor: (x: number) => zd.verifyOwedFor(x),
      evidenceCoverage: () => cov as never } as DataProvider;
    return renderDetail({ view: mkView({ screen: 'detail', cols: 140, rows: 120, selected: nodes.findIndex((n) => n.nodeId === id) }), data: d, visibleNodes: nodes, filtering: false, actionsEnabled: true })
      .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  };
  /** The identity-question scenario up to the answer: node 7's episode (live
   *  minutes 6–12, its open burst sent from minute 6) confirming its end from
   *  minute 13; node 8's opened at minute 13, its open burst under way. */
  const confirmingAt15 = async () => {
    for (let m = 0; m < 6; m++) await step(m);
    for (let m = 6; m < 13; m++) { episodes(m, [7], 4); await step(m); }
    for (let m = 13; m < 15; m++) { episodes(m, [8], 11); await step(m); }
  };
  return { zd, priv, ap, step, episodes, sentTo, probeLines, detail, listen, confirmingAt15, done, T0 };
}

test('a home-id change drops every probe the old network was owed: a burst booked for an episode it discards is not sent to the new network\'s node on the same id, and none stays owed on a network without that id (v0.82.0 review)', async () => {
  // Through 0.81.0 the branch dropped only rtt-degraded confirmations: an
  // open burst outlived the episodes the reset discarded, the runner sent it
  // to the new network's node 7 (`verification probe (episode evidence, …)`),
  // and DETAIL there read `N verification probes owed`. With no node 7 on the
  // new network it stayed owed, counted in ENGINE's verify-owed, until the
  // runner, past its gates, handed it out unsent, one probe a minute: the
  // home-id change clears the roster's memory, so no eviction runs for the id.
  for (const newHasSeven of [true, false]) {
    const r = await owedRig();
    const tag = newHasSeven ? 'node 7 on the new network' : 'no node 7 on the new network';
    try {
      for (let m = 0; m < 6; m++) await r.step(m);
      r.episodes(6, [7], 4);
      await r.step(6);
      assert.equal(r.zd.openEpisodes()?.filter((e) => e.nodeId === 7).length, 1, `${tag}: fixture guard, the episode opened`);
      assert.deepEqual(r.sentTo(7, 0), [6], `${tag}: fixture guard, its burst started`);
      assert.equal(r.zd.verifyOwedFor(7), 4, `${tag}: fixture guard, four still owed`);
      assert.match(r.detail(7), /4 verification probes owed — episode evidence is not yet confirmed for this node/, `${tag}: fixture guard, DETAIL shows the debt`);
      homeOverride = HOME + 1;
      await r.step(7, newHasSeven);
      assert.equal(r.zd.openEpisodes()?.length ?? 0, 0, `${tag}: fixture guard, the ledger was reset`);
      assert.equal(r.zd.verifyOwedFor(7), 0, `${tag}: nothing owed for an episode the reset discarded`);
      assert.equal(r.zd.verifyOwedCount(), 0, `${tag}: the fleet count drops with it (ENGINE verify-owed)`);
      r.listen();
      for (let m = 8; m <= 30; m++) await r.step(m, newHasSeven);
      assert.deepEqual(r.sentTo(7, 7), [], `${tag}: no probe of the old burst goes out`);
      assert.deepEqual(r.probeLines(7, 7), [], `${tag}: none is logged`);
      assert.equal(r.zd.verifyOwedCount(), 0, `${tag}: and none is owed at minute 30`);
      if (newHasSeven) assert.doesNotMatch(r.detail(7), /verification probes? owed/, 'DETAIL on the new node 7 shows no debt');
    } finally { r.done(); }
  }
});

test('"Start fresh" at the mesh-identity question withdraws what the episodes it discards were owed: no confirmation burst is booked for them, their keys leave the confirmation window, an open burst under way is withdrawn, and an owed rtt-degraded confirmation stays (v0.82.0 review)', async () => {
  // Through 0.81.0 the answer reset the ledger's open episodes but kept the
  // confirmation timers and the bursts booked for them: node 7's episode,
  // absent from minute 13, still had its five-probe confirmation burst booked
  // at minute 18 and sent, DETAIL read `5 verification probes owed`, and its
  // key stayed in the confirmation window for as long as the symptom stayed
  // away.
  const r = await owedRig({ foreign: true });
  try {
    await r.confirmingAt15();
    assert.ok(r.zd.pendingIdentity() != null, 'fixture guard: the identity question is still pending');
    assert.deepEqual(r.sentTo(7, 0), [6, 7, 8, 9, 10], 'fixture guard: node 7\'s open burst was sent on the parked ledger');
    assert.deepEqual([...r.priv.pendingResolve.keys()], ['7:rtt-degraded'], 'fixture guard: node 7 is confirming its end');
    assert.equal(r.zd.verifyOwedFor(8), 3, 'fixture guard: node 8\'s open burst is under way');
    // An rtt-degraded confirmation owed to a third node: it serves no episode.
    r.priv.verifyOwed.set(9, { left: 1, nextAt: 0, confirm: true });
    assert.equal(r.zd.resolveIdentityDecision('fresh'), true, 'fixture guard: answered');
    assert.equal(r.zd.openEpisodes()?.length ?? 0, 0, 'fixture guard: the ledger was reset');
    assert.deepEqual([...r.priv.pendingResolve.keys()], [], 'the discarded episode leaves the confirmation window');
    assert.equal(r.zd.verifyOwedFor(8), 0, 'node 8\'s open burst is withdrawn');
    assert.deepEqual(r.priv.verifyOwed.get(9), { left: 1, nextAt: 0, confirm: true }, 'the confirmation is kept');
    assert.equal(r.zd.verifyOwedCount(), 1, 'ENGINE verify-owed counts only it');
    r.priv.verifyOwed.delete(9);
    for (let m = 15; m <= 40; m++) {
      r.episodes(m, []);
      await r.step(m);
      if (m === 19) assert.doesNotMatch(r.detail(7), /verification probes? owed/, 'DETAIL on node 7 shows no debt at minute 19');
    }
    assert.equal(r.zd.verifyOwedFor(7), 0, 'no confirmation burst is booked for the discarded episode');
    assert.deepEqual(r.sentTo(7, 15), [], 'none is sent');
    assert.deepEqual(r.sentTo(8, 15), [], 'nor the rest of node 8\'s');
    assert.deepEqual(r.probeLines(7, 15), [], 'none is logged');
    assert.deepEqual([...r.priv.pendingResolve.keys()], [], 'no key is left confirming');
  } finally { r.done(); }
});

test('"Keep", "Resume" and a "Start fresh" whose archive cannot be written leave the episodes opened while the question waited open, and what they are owed: a confirming one still gets its burst (v0.82.0 review)', async () => {
  // The controls for the test above: only a fresh start that reset the
  // ledger discards the episodes, so only it withdraws what they are owed.
  const parked = JSON.stringify({ v: 1, homeId: 12345, control: [] });
  const cases: [string, 'keep' | 'resume' | 'fresh', Record<string, string>][] = [
    ['keep', 'keep', {}],
    // This controller's own archived learning, so Resume is offered.
    ['resume', 'resume', { [`outcomes.home-${HOME}.json`]: JSON.stringify({ v: 1, homeId: HOME, control: [] }),
      [`baselines.home-${HOME}.json`]: JSON.stringify({ v: 0, homeId: HOME })}],
    // Every archive name the previous network's ledger could take is used
    // (homeTag MAX_ARCHIVES, 50), so the ledger refuses and stays parked.
    ['fresh, archive refused', 'fresh', Object.fromEntries(Array.from({ length: 50 }, (_, i) =>
      [i === 0 ? 'outcomes.home-12345.json' : `outcomes.home-12345.${i + 1}.json`, parked]))],
  ];
  for (const [tag, choice, files] of cases) {
    const r = await owedRig({ foreign: true, files });
    try {
      await r.confirmingAt15();
      assert.equal(r.zd.resolveIdentityDecision(choice), choice !== 'fresh', `${tag}: fixture guard, answered (or refused)`);
      assert.deepEqual(r.zd.openEpisodes()?.map((e) => e.key).sort(), ['7:rtt-degraded', '8:rtt-degraded'], `${tag}: the episodes stay open`);
      assert.deepEqual([...r.priv.pendingResolve.keys()], ['7:rtt-degraded'], `${tag}: node 7 is still confirming its end`);
      assert.equal(r.zd.verifyOwedFor(8), 3, `${tag}: node 8's open burst is kept`);
      for (let m = 15; m <= 18; m++) { r.episodes(m, [8], 11); await r.step(m); }
      assert.deepEqual(r.sentTo(7, 15), [18], `${tag}: node 7's confirmation burst starts at minute 18`);
      assert.deepEqual(r.sentTo(8, 15), [15, 16, 17], `${tag}: node 8's open burst finishes`);
    } finally { r.done(); }
  }
});

test('a "Start fresh" the ledger carries out withdraws every burst still owed, one on its last probe and one serving no open episode included, with nothing confirming and the baselines refusing the answer (v0.82.0 review)', async () => {
  // The withdrawal follows the LEDGER's reset, not the answer as a whole: the
  // baselines refuse here (every archive name for the previous network's
  // baselines is taken), so the answer reads false and the question stays
  // pending, but the episodes are gone all the same. Nor does it wait for an
  // episode confirming its end, or for a burst to be one serving an episode
  // still open at the answer.
  const files = Object.fromEntries(Array.from({ length: 50 }, (_, i) =>
    [i === 0 ? 'baselines.home-12345.json' : `baselines.home-12345.${i + 1}.json`, JSON.stringify({ v: 0, homeId: 12345 })]));
  const r = await owedRig({ foreign: true, files });
  try {
    for (let m = 0; m < 6; m++) await r.step(m);
    for (let m = 6; m < 10; m++) { r.episodes(m, [8], 4); await r.step(m); }
    assert.deepEqual(r.sentTo(8, 0), [6, 7, 8, 9], 'fixture guard: node 8\'s open burst is on its last probe');
    assert.equal(r.zd.verifyOwedFor(8), 1, 'fixture guard: one still owed');
    assert.deepEqual([...r.priv.pendingResolve.keys()], [], 'fixture guard: nothing is confirming');
    // A burst owed on a node with no open episode: the refresh trial's
    // measure burst (requestVerification), whose decision the answer drops.
    r.priv.verifyOwed.set(7, { left: 5, nextAt: 0 });
    assert.deepEqual(r.zd.openEpisodes()?.map((e) => e.nodeId), [8], 'fixture guard: node 7 has no open episode');
    assert.equal(r.zd.resolveIdentityDecision('fresh'), false, 'fixture guard: the baselines refused');
    assert.ok(r.zd.pendingIdentity() != null, 'fixture guard: the question is still pending');
    assert.equal(r.zd.openEpisodes()?.length ?? 0, 0, 'fixture guard: the ledger was reset all the same');
    assert.equal(r.zd.verifyOwedFor(8), 0, 'node 8\'s last probe is withdrawn');
    assert.equal(r.zd.verifyOwedFor(7), 0, 'the burst serving no episode is withdrawn');
    assert.equal(r.zd.verifyOwedCount(), 0, 'nothing is owed (ENGINE verify-owed)');
    for (let m = 10; m <= 20; m++) { r.episodes(m, []); await r.step(m); }
    assert.deepEqual(r.sentTo(8, 10), [], 'none of node 8\'s is sent');
    assert.deepEqual(r.sentTo(7, 10), [], 'nor node 7\'s');
    assert.deepEqual(r.probeLines(8, 10), [], 'none is logged');
  } finally { r.done(); }
});

/* ── v0.82.0 review: a roster blink is not a departure ─────────────────────
 * The real auto-ping runner wired to the real engine as index.ts wires it
 * (its snapshot feeds the engine's node-down hold, its log the engine's
 * ring, the engine's departures feed its `departed`), the add-on's own
 * provider under buildStates. Nodes 7 and 8 are listening; 7 goes Dead at
 * minute 6 and stays Dead, its pings unanswered. The poll loop is driven by
 * hand, one roster poll, one runner tick and one engine tick a minute; a
 * roster poll can also run alone at a fractional minute (the 2 s cadence).
 * The data layer's clock is the rig's, so its eviction runs at its default
 * dwell, ROSTER_DEPART_MS. `runnerLagMs` (v0.82.0 review) puts the runner's
 * tick that long after the engine's, after a roster poll of its own, as their
 * separate timers can; `verify` wires the verification lane as index.ts does,
 * its probes counted in `probed`. */
async function blinkRig(o: { runnerLagMs?: number; verify?: boolean } = {}) {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-blink-'));
  const NODE8 = { node_id: 8, status: 4, ready: true, is_routing: true, is_secure: false };
  let seven: SevenReads = 'alive';
  /** What node 7 reads for `ready` (v0.82.0 review): false is a device still
   *  being interviewed, a replacement or one never interviewed. */
  let sevenReady = true;
  /** A node included while the rig runs. */
  let nine = false;
  const roster = () => [...(seven === 'gone' ? [] : [{ ...NODE7, status: SEVEN_STATUS[seven], ready: sevenReady }]), NODE8, ...(nine ? [{ ...NODE8, node_id: 9, ready: false }] : [])];
  rosterNodes = roster();
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null, uptimeMs: () => 1e9,
  });
  const tdp = createTuiDataProvider({ zwaveData: buildZwaveDataSource(zd as never), refreshMs: 60_000, log: () => {} } as never);
  const priv = zd as unknown as { runEngine: (now: number) => void; tick: () => Promise<void>; pollTimer: ReturnType<typeof setTimeout> | null;
    driverListening: Map<number, { isListening: boolean | null; isFrequentListening: boolean | null }> };
  for (const id of [7, 8]) priv.driverListening.set(id, { isListening: true, isFrequentListening: false });
  const MIN = 60_000;
  // After the boot's own stamps, so the rig's clock never runs back past them.
  const T0 = (Math.floor(Date.now() / MIN) + 1) * MIN;
  let clock = T0;
  const realNow = Date.now;
  Date.now = () => clock;
  let paused = false;
  /** The roster the runner reads when it is not the data layer's current one:
   *  index.ts gives it the provider's, up to a 2 s refresh old. */
  let runnerRoster: NodeSnapshot[] | null = null;
  const probed: number[] = [];
  const ap = startAutoPing({
    nodes: () => runnerRoster ?? zd.snapshot(), controller: () => null, ready: () => true,
    ping: async () => true,
    ...(o.verify ? {
      probe: async (id: number) => { probed.push(id); return true; },
      verifyRequests: (now: number, skip?: (id: number) => boolean, notProbed?: (id: number) => string | null) => zd.drainVerifyRequests(now, skip, notProbed),
      verifyOwedCount: () => zd.verifyOwedCount(),
      probeSpacingMs: 0,
    } : {}),
    departed: () => zd.drainDepartedNodes(),
    log: (sev, id, text) => zd.logEngineAction(sev, id, text),
    log2: Object.assign(() => {}, { warn: () => {}, debug: () => {}, error: () => {} }),
    config: { enabled: true, writeActions: true, afterMs: 10 * MIN, maxAttempts: 3, staleMs: 0 },
    tickMs: 2_000_000_000, now: () => clock, paused: () => paused, setTimer: () => {},
  });
  zd.setAutoPingSnapshot(() => ap.snapshot());
  const d = { ...tdp.provider, nodeById: (id: number) => zd.snapshot().find((n) => n.nodeId === id) } as DataProvider;
  const bo = { writeActions: true, startedAt: T0 };
  const done = () => { Date.now = realNow; homeOverride = null; failNetworkStatus = null; deviceRegistry = null; ap.stop(); tdp.stop(); rosterNodes = [NODE7]; zd.stop(); rmSync(dir, { recursive: true, force: true }); };
  const poll = async () => { if (priv.pollTimer) clearTimeout(priv.pollTimer); await priv.tick(); };
  /** What every surface reads at the current minute. */
  const read = () => {
    const st = buildStates(d, clock, bo);
    const deg = st.find((s) => s.entity === ENTITY_DEGRADED)!;
    const sum = st.find((s) => s.entity === ENTITY_SUMMONS)!;
    const h = healthConclusions(d, clock, bo);
    assert.equal(h.degraded, deg.state === 'on', '/api/health reads the same alarm');
    const n7 = ap.snapshot().nodes.find((n) => n.nodeId === 7);
    return { degraded: deg.state, reason: deg.attrs.reason as string, held: deg.attrs.node_down_held as number[],
      summons: sum.state, summonsIds: sum.attrs.node_ids as number[], attempts: n7?.attempts ?? 0, gaveUp: n7?.gaveUp ?? false,
      deadSinceMin: n7?.deadSinceMs == null ? null : (n7.deadSinceMs - T0) / MIN };
  };
  /** A roster poll alone, at minute `m` (fractional: the poll cadence is 2 s). */
  const pollAt = async (m: number, s: SevenReads) => {
    clock = T0 + Math.round(m * MIN);
    seven = s;
    rosterNodes = roster();
    await poll();
  };
  const lag = o.runnerLagMs ?? 0;
  /** One minute: the roster poll, the runner's tick, the engine's tick; with
   *  `runnerLagMs`, the engine's tick, then another poll and the runner's. */
  const step = async (m: number, s: SevenReads) => {
    await pollAt(m, s);
    if (lag > 0) {
      priv.runEngine(clock);
      await pollAt(m + lag / MIN, s);
      ap.tick();
    } else {
      ap.tick();
      priv.runEngine(clock);
    }
    return read();
  };
  /** One minute whose roster poll FAILS (v0.82.0 review): the runner and the
   *  engine tick on the last roster that succeeded. */
  const stepFail = async (m: number) => {
    clock = T0 + Math.round(m * MIN);
    failNetworkStatus = 'timeout';
    try { await poll(); } finally { failNetworkStatus = null; }
    ap.tick();
    priv.runEngine(clock);
    return read();
  };
  /** The recommendation's state and the attributes that name and date it. */
  const rec = () => {
    const a = buildStates(d, clock, bo).find((x) => x.entity === ENTITY_RECOMMENDATION)!;
    return { state: a.state, node_id: a.attrs.node_id, node_name: a.attrs.node_name, since: a.attrs.since, headline: a.attrs.headline };
  };
  const giveUps = () => zd.events().filter((e) => e.nodeId === 7 && /giving up/.test(e.text)).length;
  const pings = () => zd.events().filter((e) => e.nodeId === 7 && /probing \(attempt \d\/3\)/.test(e.text)).map((e) => e.text.match(/attempt (\d)\/3/)![1]).reverse();
  /** Each unanswered probe of node 7, oldest first: its ordinal and the line's severity. */
  const misses = () => zd.events().filter((e) => e.nodeId === 7 && /did NOT answer/.test(e.text)).reverse()
    .map((e) => `${e.text.match(/\((\w+) consecutive miss/)![1]} ${e.severity}`);
  const streak = () => ap.snapshot().nodes.find((n) => n.nodeId === 7)?.missStreak ?? 0;
  const evicted = () => zd.events().some((e) => /^node 7 left the network/.test(e.text));
  const relisten = () => priv.driverListening.set(7, { isListening: true, isFrequentListening: false });
  /** auto-ping's lines for node 7, oldest first. */
  const apLines = () => zd.events().filter((e) => e.nodeId === 7 && /^auto-ping/.test(e.text)).reverse().map((e) => e.text);
  return { zd, step, stepFail, pollAt, read, rec, giveUps, pings, misses, streak, evicted, done, relisten, setPaused: (p: boolean) => { paused = p; }, setReady: (b: boolean) => { sevenReady = b; }, T0,
    ap, d, priv, probed, apLines, now: () => clock, setRunnerRoster: (ns: NodeSnapshot[] | null) => { runnerRoster = ns; }, ha, joinNine: () => { nine = true; } };
}

/** REMEDY and ENGINE from a blink rig, their rows without colour, each checked
 *  against the width. */
const blinkScreen = (r: Awaited<ReturnType<typeof blinkRig>>, screen: 'remedy' | 'engine', cols = 80): string[] => {
  const lines = (screen === 'remedy' ? renderRemedy : renderEngine)({ view: mkView({ screen, cols, rows: screen === 'remedy' ? 30 : 60 }), data: r.d, visibleNodes: [], filtering: false, actionsEnabled: true });
  lines.forEach((l, i) => assert.ok(visLen(l) <= cols, `${screen} ${cols} row ${i}: ${visLen(l)}`));
  return lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
};

/** Node 7 Dead from minute 6, its three pings unanswered, given up at 59. */
const GAVE_UP = { degraded: 'on', reason: '1 node(s) need a human (node 7)', held: [], summons: '1', summonsIds: [7], attempts: 3, gaveUp: true, deadSinceMin: 6 };
/** What every surface reads once auto-ping holds nothing for node 7 and no symptom of it is raised. */
const FORGOTTEN = { degraded: 'off', reason: 'none', held: [], summons: '0', summonsIds: [], attempts: 0, gaveUp: false, deadSinceMin: null };
/** Three ladder misses, the first at info and the rest at warn. */
const LADDER = ['1st info', '2nd warn', '3rd warn'];

for (const blink of [1, 4]) {
  test(`a ${blink}-tick roster blink after the give-up keeps the summons, the attempt count and the one give-up: no second ladder (v0.82.0 review)`, async () => {
    const r = await blinkRig();
    try {
      for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      assert.deepEqual(r.read(), GAVE_UP);
      for (let m = 60; m < 60 + blink; m++) assert.deepEqual(await r.step(m, 'gone'), GAVE_UP, `off the roster at minute ${m}`);
      for (let m = 60 + blink; m <= 130; m++) assert.deepEqual(await r.step(m, 'dead'), GAVE_UP, `back on the roster at minute ${m}`);
      assert.deepEqual(r.pings(), ['1', '2', '3'], 'Through 0.81.0 the ladder ran again: 1, 2, 3, 1, 2, 3');
      assert.equal(r.giveUps(), 1, 'one "giving up" for one outage');
      assert.deepEqual(r.misses(), LADDER);
      assert.equal(r.evicted(), false);
    } finally { r.done(); }
  });

  test(`a ${blink}-tick roster blink right after a pause lifts keeps the counted node-down counted (v0.82.0 review)`, async () => {
    const r = await blinkRig();
    try {
      r.setPaused(true);
      for (let m = 0; m < 12; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      assert.deepEqual(r.read(), { degraded: 'on', reason: '1 critical symptom(s) (node 7)', held: [], summons: '0', summonsIds: [], attempts: 0, gaveUp: false, deadSinceMin: 6 },
        'raised while paused: counted');
      r.setPaused(false);
      await r.step(12, 'dead');
      // Off the roster the engine does not judge the node: its node-down is
      // not among the tick's symptoms, so the alarm reads off for the blink.
      for (let m = 13; m < 13 + blink; m++) {
        const v = await r.step(m, 'gone');
        assert.deepEqual([v.degraded, v.reason, v.held, v.deadSinceMin], ['off', 'none', [], 6], `off the roster at minute ${m}`);
      }
      // Back on the roster: the outage counted is the one still dwelling, and
      // auto-ping's episode is the one from minute 6.
      for (let m = 13 + blink; m <= 30; m++) {
        const v = await r.step(m, 'dead');
        assert.deepEqual([v.degraded, v.reason, v.held, v.deadSinceMin], ['on', '1 critical symptom(s) (node 7)', [], 6], `minute ${m}`);
      }
      assert.deepEqual(r.pings(), ['1', '2'], 'one ladder, from minute 6');
    } finally { r.done(); }
  });
}

test('a roster blink whose roster polls then fail keeps the give-up for as long as the data layer holds the node: no second ladder, and nothing is said forgotten (v0.82.0 review)', async () => {
  // Round 35: the runner forgot the node five minutes after its first tick
  // without it, by its own clock, while the data layer, which evicts only at a
  // roster poll that succeeds, still held its node-down: back on the roster,
  // the ladder ran again — 1, 2, 3, 1, 2, 3.
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    assert.deepEqual(await r.step(60, 'gone'), GAVE_UP);
    for (let m = 61; m < 70; m++) assert.deepEqual(await r.stepFail(m), GAVE_UP, `poll failing at minute ${m}`);
    for (let m = 70; m <= 130; m++) assert.deepEqual(await r.step(m, 'dead'), GAVE_UP, `back on the roster at minute ${m}`);
    assert.deepEqual(r.pings(), ['1', '2', '3']);
    assert.equal(r.giveUps(), 1);
    assert.deepEqual(r.misses(), LADDER);
    assert.equal(r.evicted(), false);
    assert.deepEqual(r.apLines().filter((l) => /forgotten/.test(l)), []);
  } finally { r.done(); }
});

test('a summons kept through a roster blink is on REMEDY and ENGINE: never "All clear" beside Home Assistant\'s summons, and the row says it is off the roster, by its registry name (v0.82.0 review)', async () => {
  // Round 35: off the roster the engine does not judge the node, so REMEDY had
  // no symptom and read "✓ All clear — 1 nodes learned, no symptoms detected."
  // under the title "all clear", while the summons, the degraded alarm and the
  // recommendation sensor named node 7; ENGINE read "candidates 1  dead 0"
  // over "#7 node 7  GAVE UP".
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    await r.step(60, 'gone');
    assert.deepEqual(await r.step(61, 'gone'), GAVE_UP);
    const want: Record<number, string[]> = {
      60: ['    ✗ 1 node needs a human — no card shows it:', '', '    #7 Node Seven — off the roster 60s', '      Node is DOWN — auto-ping gave up after 3 attempts'],
      80: ['    ✗ 1 node needs a human — no card shows it:', '',
        '    #7 Node Seven — off the roster 60s; the engine does not judge it there', '      Node is DOWN — auto-ping gave up after 3 unanswered attempts'],
      120: ['    ✗ 1 node needs a human — no card shows it:', '',
        '    #7 Node Seven — off the roster 60s; the engine does not judge it there', '      Node is DOWN — auto-ping gave up after 3 unanswered attempts'],
    };
    for (const cols of [60, 80, 120]) {
      const rows = blinkScreen(r, 'remedy', cols);
      assert.doesNotMatch(rows.join('\n'), /All clear|all clear|no symptoms detected/, `${cols}`);
      assert.match(rows[1], /  needs a human$/, `${cols}: the title`);
      assert.deepEqual(rows.slice(3, 7), want[cols], `${cols}`);
      blinkScreen(r, 'engine', cols);
    }
    const row = blinkScreen(r, 'engine').find((l) => /^  #7 /.test(l));
    assert.equal(row, '  #7 Node Seven  GAVE UP — needs a human · off the roster 1m · DEAD 55m · +2');
    // Back on the roster: the node-down card carries it, and no row repeats it.
    await r.step(62, 'dead');
    const back = blinkScreen(r, 'remedy').join('\n');
    assert.match(back, /node-down {2}#7 Node Seven/);
    assert.doesNotMatch(back, /off the roster|no card shows/);
    assert.doesNotMatch(blinkScreen(r, 'engine').join('\n'), /off the roster/);
  } finally { r.done(); }
});

test('between the engine\'s tick and auto-ping\'s next, a given-up node back Alive needs no human on REMEDY, and one back from a blink is not said to be off the roster (v0.82.0 review)', async () => {
  // The two ticks are separate timers. In between, REMEDY read "1 node needs a
  // human" over "Node is DOWN" for a node the roster read alive, on every
  // ordinary recovery.
  for (const [how, off] of [['an ordinary recovery', 0], ['a blink', 2]] as const) {
    const r = await blinkRig();
    try {
      for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      for (let m = 60; m < 60 + off; m++) await r.step(m, 'gone');
      await r.pollAt(60 + off + 0.5, 'alive');
      r.priv.runEngine(r.now());
      assert.deepEqual([r.read().summons, r.d.symptoms().length], ['1', 0], `${how}: the summons outlives the node-down`);
      const remedy = blinkScreen(r, 'remedy').join('\n');
      assert.doesNotMatch(remedy, /DOWN|need|off the roster/, how);
      assert.match(remedy, /^ {4}\(auto-ping's summons of #7 is from its last pass; it reads alive now\.\)$/m, how);
      const row = blinkScreen(r, 'engine').find((l) => /^ {2}#7 /.test(l));
      assert.equal(row, off === 0 ? '  #7 Node Seven  GAVE UP — needs a human · DEAD 55m · attempt 3/3 · 3 misses'
        : '  #7 Node Seven  GAVE UP — needs a human · off the roster last pass · +3', how);
      r.ap.tick();
      assert.equal(r.read().summons, '0');
      assert.doesNotMatch(blinkScreen(r, 'remedy').join('\n'), /last pass/, `${how}: auto-ping's own tick ends it`);
    } finally { r.done(); }
  }
});

test('a summons kept while the roster holds only the controller is on REMEDY, not "No nodes yet" (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    rosterNodes = [{ node_id: 1, status: 4, ready: true, is_routing: true, is_secure: false }];
    if (r.priv.pollTimer) clearTimeout(r.priv.pollTimer);
    await r.priv.tick();
    r.ap.tick();
    r.priv.runEngine(r.now());
    assert.equal(r.d.engineStatus().total, 0);
    assert.equal(r.read().summons, '1');
    const rows = blinkScreen(r, 'remedy');
    assert.match(rows[1], /  needs a human$/);
    assert.match(rows[5], /^ {4}#7 Node Seven — off the roster /);
  } finally { r.done(); }
});

test('the node-down date and the name the sensor falls back to end where the data layer\'s own do: no date before the node-down is raised, no name after the eviction (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    for (let m = 0; m < 10; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    assert.deepEqual([r.d.symptoms().length, r.zd.nodeDownSince(7)], [0, null], 'Dead four minutes: its dwell runs, nothing is raised');
    for (let m = 10; m < 14; m++) await r.step(m, 'dead');
    assert.equal(r.zd.nodeDownSince(7), r.d.symptoms().find((s) => s.kind === 'node-down')?.sinceMs);
    assert.equal(typeof r.zd.nodeDownSince(7), 'number');
    for (let m = 14; m < 24 && !r.evicted(); m++) {
      await r.step(m, 'gone');
      if (!r.evicted()) assert.deepEqual([r.zd.nodeName(7), typeof r.zd.nodeDownSince(7)], ['Node Seven', 'number'], `held at minute ${m}`);
    }
    assert.equal(r.evicted(), true);
    assert.deepEqual([r.zd.nodeName(7), r.zd.nodeDownSince(7), r.zd.nodeName(8)], [null, null, r.zd.snapshot().find((n) => n.nodeId === 8)!.name]);
  } finally { r.done(); }
});

test('the recommendation sensor keeps its name and its date through a roster blink, the runner ticking half a minute after the engine as their timers can (v0.82.0 review)', async () => {
  // Round 35: off the roster the summons fell back to auto-ping's Dead time,
  // its own tick's, and to no name: `since` moved half a minute for the blink
  // and back, and node_name read null.
  const r = await blinkRig({ runnerLagMs: 30_000 });
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    const on = r.rec();
    assert.equal(on.state, 'summons');
    assert.equal(on.node_name, 'Node Seven');
    await r.step(60, 'gone');
    assert.deepEqual(r.rec(), on, 'off the roster');
    await r.step(61, 'dead');
    assert.deepEqual(r.rec(), on, 'back');
  } finally { r.done(); }
});

test('the recommendation sensor dates a summons from the node-down\'s hand-over through a roster blink, as its card does (v0.82.0 review)', async () => {
  // A quiet-node handed to node-down is dated from the quiet-node's onset;
  // auto-ping's Dead time is the death's. Off the roster for one tick, the
  // sensor's `since` moved from one to the other and back.
  const r = await supersedeRig();
  try {
    const MIN = 60_000;
    const silent = r.T0 - 7 * 3_600_000;
    const set = (status: NodeStatus) => { const n = r.roster.get(7)!; r.roster.set(7, { ...n, name: 'Node Seven', status, stats: r.link([], silent) } as NodeSnapshot); };
    let apNodes: AutoPingSnapshot['nodes'] = [];
    r.zd.setAutoPingSnapshot(() => ({ ...runningAutoPing(), nodes: apNodes }));
    set(NodeStatus.Alive);
    for (let m = 0; m <= 6; m++) r.tick(m);
    set(NodeStatus.Dead);
    for (let m = 7; m <= 12; m++) r.tick(m);
    assert.deepEqual(r.lines(), ['7 onset quiet-node', '7 onset node-down', '7 quiet-node handed to node-down — the problem did not end']);
    apNodes = [{ nodeId: 7, deadSinceMs: r.T0 + 7 * MIN, attempts: 3, nextEligibleMs: null, missStreak: 3, launchFailures: 0, pending: 0,
      gaveUp: true, launchGaveUp: false, talkingWhileDead: false, reads: 0, readOwed: false, firstPingOut: false, readRevivals24h: 0, probeKills24h: 0, probeHeldUntilMs: null }];
    const rec = (m: number) => buildStates({ ...r.tdp.provider, nodeById: (id: number) => r.roster.get(id) } as DataProvider, r.T0 + m * MIN,
      { writeActions: true, startedAt: r.T0 - 3 * 3_600_000 }).find((y) => y.entity === ENTITY_RECOMMENDATION)!;
    for (let m = 13; m <= 79; m++) r.tick(m);
    const on = rec(79);
    assert.equal(on.state, 'summons');
    assert.equal(Date.parse(String(on.attrs.since)) < r.T0 + 7 * MIN, true, 'dated from the quiet-node\'s onset, before the death');
    const n7 = r.roster.get(7)!;
    r.roster.delete(7);
    r.tick(80);
    assert.deepEqual([rec(80).attrs.since, rec(80).attrs.node_name], [on.attrs.since, 'Node Seven'], 'off the roster');
    r.roster.set(7, n7);
    r.tick(81);
    assert.deepEqual([rec(81).attrs.since, rec(81).attrs.node_name], [on.attrs.since, 'Node Seven'], 'back');
  } finally { r.done(); }
});

test('a verification burst owed to a node blinking off the roster is held owed, not spent unsent: all five of its probes leave (v0.82.0 review)', async () => {
  // Round 35: the verification lane drained the blinking node's owed probe at
  // the tick it was off the roster and the decision dropped it unsent, so the
  // burst sent four of five.
  const r = await blinkRig({ verify: true });
  try {
    for (let m = 0; m < 6; m++) await r.step(m, 'alive');
    assert.equal((r.zd as unknown as { requestVerification: (id: number) => boolean }).requestVerification(7), true);
    assert.equal(r.zd.verifyOwedFor(7), 5);
    for (let m = 6; m <= 16; m++) await r.step(m, m === 8 ? 'gone' : 'alive');
    assert.equal(r.probed.filter((id) => id === 7).length, 5);
    assert.equal(r.zd.verifyOwedFor(7), 0);
  } finally { r.done(); }
  // …and through failed roster polls after the blink, up to VERIFY_HELD_MS;
  // past it the rest is withdrawn unsent, as for any node the lane cannot probe.
  for (const [back, sent, owed] of [[16, 5, 0], [20, 1, 0]] as const) {
    const q = await blinkRig({ verify: true });
    try {
      for (let m = 0; m < 6; m++) await q.step(m, 'alive');
      (q.zd as unknown as { requestVerification: (id: number) => boolean }).requestVerification(7);
      await q.step(6, 'alive');
      await q.step(7, 'gone');
      for (let m = 8; m < back; m++) await q.stepFail(m);
      for (let m = back; m <= back + 8; m++) await q.step(m, 'alive');
      assert.deepEqual([q.probed.filter((id) => id === 7).length, q.zd.verifyOwedFor(7)], [sent, owed], `back at ${back}`);
      assert.equal(q.apLines().filter((t) => /burst withdrawn unsent .*it is off the roster/.test(t)).length, back === 20 ? 1 : 0, `said at ${back}`);
    } finally { q.done(); }
  }
});

test('a home-id change auto-ping drains on a tick that still lists the old network leaves no burst owed for ever to an id the new one lacks (v0.82.0 review)', async () => {
  // The runner drains the hand-over live and reads the provider's roster, up to
  // 2 s old. The home-id change clears what the old network's nodes were owed,
  // and a burst held for an id off the roster is withdrawn at VERIFY_HELD_MS.
  const r = await blinkRig({ verify: true });
  try {
    for (let m = 0; m < 6; m++) await r.step(m, 'alive');
    (r.zd as unknown as { requestVerification: (id: number) => boolean }).requestVerification(7);
    await r.step(6, 'alive');
    const old = r.zd.snapshot();
    homeOverride = HOME + 1;
    await r.pollAt(7, 'gone');
    assert.equal(old.some((n) => n.nodeId === 7), true);
    r.setRunnerRoster(old);
    r.ap.tick();
    r.setRunnerRoster(null);
    r.priv.runEngine(r.now());
    r.priv.driverListening.set(8, { isListening: true, isFrequentListening: false });
    for (let m = 8; m <= 30; m++) await r.step(m, 'gone');
    assert.equal(r.zd.verifyOwedFor(7), 0);
    assert.equal(r.zd.verifyOwedCount(), 0);
    assert.equal(r.ap.snapshot().nodes.some((n) => n.nodeId === 7), false);
  } finally { r.done(); }
});

test('an exclusion: the data layer evicts the node past its default dwell, ROSTER_DEPART_MS, and hands it to auto-ping, whose summons, attempts, give-up and latch go at its next tick; a device included on the id is a new outage (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    assert.deepEqual(r.read(), GAVE_UP);
    // Off the roster from a poll at 59:30, half a tick before the runner's
    // first tick without it. The runner, with the departures wired, keeps the
    // node until the data layer hands it over (v0.82.0 review).
    await r.pollAt(59.5, 'gone');
    for (let m = 60; m <= 64; m++) assert.deepEqual(await r.step(m, 'gone'), GAVE_UP, `kept at minute ${m}`);
    await r.pollAt(64.5, 'gone');
    assert.equal(r.evicted(), false, 'off for exactly the dwell: kept');
    await r.pollAt(64.5 + 3 / 60, 'gone');
    assert.equal(r.evicted(), true, 'the first poll past it evicts the node');
    assert.deepEqual(await r.step(65, 'gone'), FORGOTTEN, 'handed to auto-ping: gone at its next tick');
    assert.deepEqual(r.apLines().filter((l) => /forgotten/.test(l)),
      ['auto-ping: node 7 forgotten — the data layer handed it over as gone (evicted, replaced or filed as another device, back not ready after a poll missed it, removed, or on another network); its summons ends']);
    // A removal reported for an id the roster no longer lists marks nothing:
    // the next device on the id is not handed over at its first blink.
    r.zd.noteNodeRemoved(7);
    // A device included on id 7 (the driver-WS flag dump sends its listening
    // flag again) that goes Dead: a first sighting, with its own ladder.
    r.relisten();
    for (let m = 66; m < 72; m++) await r.step(m, 'alive');
    let held = false;
    for (let m = 72; m <= 130; m++) if ((await r.step(m, 'dead')).held.length === 1) held = true;
    assert.equal(held, true, 'its node-down starts unlatched: held for its first attempt');
    assert.deepEqual(r.read(), { ...GAVE_UP, deadSinceMin: 72 });
    assert.deepEqual(r.pings(), ['1', '2', '3', '1', '2', '3']);
    assert.equal(r.giveUps(), 2);
    assert.deepEqual(r.misses(), [...LADDER, ...LADDER], 'the new device\'s misses are counted from its own first');
    assert.deepEqual(await r.step(131, 'gone'), { ...GAVE_UP, deadSinceMin: 72 }, 'its blink is a blink');
  } finally { r.done(); }
});

test('a device included on the freed id between the eviction and auto-ping\'s next tick is not counted on from the old device\'s misses (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    for (let m = 60; m <= 65; m++) await r.step(m, 'gone');
    assert.deepEqual(r.read(), GAVE_UP, 'off for exactly the dwell: kept');
    await r.pollAt(65 + 3 / 60, 'gone');
    assert.equal(r.evicted(), true);
    r.relisten();                       // the new device's ready event carries its flags
    await r.pollAt(65.5, 'alive');
    assert.deepEqual(await r.step(66, 'alive'), FORGOTTEN, 'on the roster again, but another device');
    assert.equal(r.streak(), 0);
    for (let m = 67; m < 76; m++) await r.step(m, 'alive');
    for (let m = 76; m <= 140; m++) await r.step(m, 'dead');
    assert.deepEqual(r.read(), { ...GAVE_UP, deadSinceMin: 76 });
    assert.deepEqual(r.misses(), [...LADDER, ...LADDER], 'through the design without the hand-over: 1st to 6th, the 4th at warn');
  } finally { r.done(); }
});

test('a home-id change drops auto-ping\'s bookkeeping for every node of the old network at its next tick: no summons names a node of another network (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    assert.deepEqual(r.read(), GAVE_UP);
    homeOverride = HOME + 1;            // another network: node 8 only
    const v = await r.step(60, 'gone');
    assert.deepEqual([v.summons, v.summonsIds, v.attempts, v.gaveUp, v.deadSinceMin], ['0', [], 0, false, null]);
    assert.match(v.reason, /^mesh identity changed/);
  } finally { r.done(); }
});

test('a home-id change with the id on the new network too: the old device\'s bookkeeping goes, the new one\'s node is tracked afresh, and a removal noted on the old network does not outlive it (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    r.zd.noteNodeRemoved(7);            // still listed when the network changes
    homeOverride = HOME + 1;            // another network, with a node 7 that reads Dead
    const v = await r.step(60, 'dead');
    assert.deepEqual([v.summons, v.summonsIds, v.attempts, v.gaveUp, v.deadSinceMin], ['0', [], 0, false, null]);
    r.relisten();                       // the new network's flag dump
    for (let m = 61; m <= 70; m++) await r.step(m, 'dead');
    const since = r.read().deadSinceMin;
    assert.equal(since != null && since >= 60, true, 'the new network\'s node 7 is a first sighting');
    await r.step(71, 'gone');
    assert.equal((await r.step(72, 'dead')).deadSinceMin, since, 'its blink is a blink: the old network\'s removal was not handed over');
  } finally { r.done(); }
});

test('the operator\'s own removal is handed to auto-ping at the first roster poll that no longer lists the node: the summons goes at the next tick, not at the eviction (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    r.zd.noteNodeRemoved(7);            // remove_failed_node answered ok
    assert.deepEqual(await r.step(60, 'dead'), GAVE_UP, 'a poll that still lists it: kept');
    assert.deepEqual(await r.step(61, 'gone'), FORGOTTEN, 'the first poll without it: gone at this tick');
    assert.equal(r.evicted(), false, 'five minutes before the eviction');
    for (let m = 62; m <= 70; m++) assert.deepEqual(await r.step(m, 'gone'), FORGOTTEN, `minute ${m}`);
    assert.equal(r.pings().length, 3);
    // A blink of another node later on the id is a blink again: the removal
    // was handed over once.
    r.relisten();
    for (let m = 71; m < 76; m++) await r.step(m, 'alive');
    for (let m = 76; m < 130; m++) await r.step(m, 'dead');
    assert.deepEqual(r.read(), { ...GAVE_UP, deadSinceMin: 76 });
    assert.deepEqual(await r.step(130, 'gone'), { ...GAVE_UP, deadSinceMin: 76 }, 'a blink of the new device keeps its give-up');
  } finally { r.done(); }
});

test('a device swap on the id starts afresh: the new device reads Alive, and its own death is a new outage with its own ladder, miss count, give-up and hold (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    assert.deepEqual(r.read(), GAVE_UP);
    // replace_failed_node: the id off the roster between "node removed" and
    // "node added", then the new device, which Home Assistant files as
    // another device (the registry load that shows it drops the old one).
    await r.step(60, 'gone');
    (r.zd as unknown as { forgetSwappedDevice: (id: number, now: number) => void }).forgetSwappedDevice(7, Date.now());
    assert.deepEqual(await r.step(61, 'alive'), FORGOTTEN);
    for (let m = 62; m <= 70; m++) await r.step(m, 'alive');
    let held = false;
    for (let m = 71; m <= 130; m++) if ((await r.step(m, 'dead')).held.length === 1) held = true;
    assert.equal(held, true, 'the new node-down is held for its first attempt');
    assert.deepEqual(r.read(), { ...GAVE_UP, deadSinceMin: 71 });
    assert.deepEqual(r.pings(), ['1', '2', '3', '1', '2', '3']);
    assert.equal(r.giveUps(), 2);
    assert.deepEqual(r.misses(), [...LADDER, ...LADDER], 'the new device\'s misses are counted from its own first');
  } finally { r.done(); }
});

test('an edge cluster whose head is off the roster is judged on its members: no line while they still degrade through it, and its end is logged on the tick they recover, not at the head\'s return (v0.82.0 review)', async () => {
  // The Log kept every off-roster node's keys unjudged, an edge cluster's too,
  // though its members are on the roster and judged: once the detector let a
  // head's dwell go with its members recovered, the Log still held the key
  // and wrote "edge-cluster cleared" only when the head came back.
  const r = await offRosterRig();
  try {
    r.shapes.set(7, []);
    r.shapes.set(70, []);
    let per: Partial<EvidenceSample> = { dTx: 100, dTimeout: 40 };
    let at = r.T0;
    const sample = (t: number): EvidenceSample => ({
      t, dTx: 100, dTimeout: 0, dDropTx: 0, dRx: 5, dFlaps: 0, dRouteChanges: 0, dS2Resync: 0, fresh: true,
      rtt: 30, rssi: -60, rateKbps: 100, routeKey: 'r20', status: NodeStatus.Alive,
      lastSeen: null, isListening: true, isFrequentListening: null, ...per,
    });
    (r.priv.evidenceStore as unknown as { forNode: (id: number) => EvidenceSample[] }).forNode = (id) =>
      (id === 7 || id === 70 ? Array.from({ length: 13 }, (_, i) => sample(at - (12 - i) * 60_000)) : []);
    const via20 = { repeaters: [20], protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null };
    const members = () => r.listening().map((n) => (n.nodeId === 7 || n.nodeId === 70 ? { ...n, stats: { ...n.stats, lwr: via20, nlwr: null } } : n));
    const state = (r.zd as unknown as { symptomState: Map<string, { since: number; lastSeen: number; hits: number }> }).symptomState;
    // A cluster at head #20, shown and logged before #20 left the roster.
    state.set('20:edge-cluster', { since: r.T0 - 10 * 60_000, lastSeen: r.T0 - 60_000, hits: 10 });
    r.priv.loggedSymptomKeys.set('20:edge-cluster', { severity: 'warn', nodeId: 20, kind: 'edge-cluster' });
    r.priv.lastNodes = members();
    assert.equal(r.priv.lastNodes.some((n) => n.nodeId === 20), false, 'fixture guard: the head is off the roster');
    r.priv.runEngine(at);
    assert.equal(state.get('20:edge-cluster')?.since, r.T0 - 10 * 60_000, 'both members still degrade through #20: the dwell is kept');
    assert.deepEqual(r.lines(20), [], 'nothing ended: no line');
    assert.deepEqual(r.keysOf(20), ['20:edge-cluster'], 'still logged');
    per = { dTx: 100, dTimeout: 0 };
    at = r.T0 + 60_000;
    r.priv.runEngine(at);
    assert.equal(state.has('20:edge-cluster'), false, 'fixture guard: the members recovered, the detector let it go');
    assert.deepEqual(r.lines(20), ['edge-cluster cleared'], 'its end is logged on the tick the members recover');
    assert.deepEqual(r.keysOf(20), []);
  } finally { r.done(); }
});

test('before the engine\'s first tick since start no screen draws an all-clear mark: CONTROLLER, INTERFERENCE and ENGINE say nothing is judged yet, as REMEDY does, through the real provider (v0.82.0 review)', async () => {
  // Each keyed its all-clear on an empty symptom list, which before the first
  // tick is empty because nothing was judged: "✓ no mesh-scoped symptoms open"
  // and "✓ No correlated mesh degradation." beside REMEDY's "Not judged yet".
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-pretick-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null,
  });
  const tdp = createTuiDataProvider({ zwaveData: buildZwaveDataSource(zd as never), refreshMs: 60_000, log: () => {} } as never);
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
    const nodes = zd.snapshot();
    const render = (fn: (ctx: never) => string[], screen: ScreenView, cols: number, rows: number): string =>
      fn({ view: mkView({ screen, cols, rows }), data: tdp.provider, visibleNodes: nodes, filtering: false, actionsEnabled: true } as never)
        .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
    const screens = () => ({
      controller: render(renderController as never, 'controller', 200, 60),
      interference: render(renderInterference as never, 'interference', 120, 40),
      engine: render(renderEngine as never, 'engine', 80, 40),
      remedy: render(renderRemedy as never, 'remedy', 80, 30),
    });
    assert.equal(tdp.provider.engineStatus().ran, false, 'fixture guard: the roster is in and no tick has run');
    const pre = screens();
    assert.match(pre.remedy, /◷ Not judged yet/, 'fixture guard: REMEDY says so');
    assert.match(pre.controller, /◷ not judged yet — no engine tick since start/);
    assert.doesNotMatch(pre.controller, /✓ no mesh-scoped symptoms open/);
    assert.match(pre.interference, /◷ Not judged yet — no engine tick since start\./);
    assert.doesNotMatch(pre.interference, /✓ No correlated mesh degradation/);
    assert.match(pre.engine, /○ no open episodes — the engine has not ticked since start\./);
    assert.doesNotMatch(pre.engine, /healthy steady state/);
    // One tick with nothing on the mesh: the all-clear marks are earned.
    (zd as unknown as { runEngine: (now: number) => void }).runEngine(Date.now());
    assert.equal(tdp.provider.engineStatus().ran, true, 'fixture guard: ticked');
    const post = screens();
    assert.match(post.controller, /✓ no mesh-scoped symptoms open/);
    assert.match(post.interference, /✓ No correlated mesh degradation\./);
    assert.match(post.engine, /healthy steady state/);
  } finally {
    tdp.stop();
    zd.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A screen rendered through a supersedeRig's real provider, ANSI stripped. */
function rigScreen(r: Awaited<ReturnType<typeof supersedeRig>>, fn: (ctx: never) => string[], screen: ScreenView, cols: number, rows: number): string {
  return fn({ view: mkView({ screen, cols, rows }), data: { ...r.tdp.provider, nodeById: (id: number) => r.roster.get(id) } as DataProvider,
    visibleNodes: [...r.roster.values()], filtering: false, actionsEnabled: true } as never)
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
}

test('through the real engine pass: INTERFERENCE drawn before a tick shows what that tick raised at the next frame, not its own pre-tick view for 10 s — on the first tick since start and on a later one (v0.82.0 review)', async () => {
  // Round 35: the view was memoized for 10 s of wall time and the tick never
  // dropped it, so a frame drawn just before a tick served the pre-tick
  // symptom list after it: "✓ No correlated mesh degradation." beside a crit
  // node-down raised on the first tick, and beside a mesh event raised on a
  // later one.
  const r = await supersedeRig();
  try {
    const interference = () => rigScreen(r, renderInterference as never, 'interference', 120, 40);
    const n7 = r.roster.get(7)!;
    r.roster.set(7, { ...n7, status: NodeStatus.Dead } as NodeSnapshot);
    // A node-down raised before the restart, carried over it.
    const state = (r.zd as unknown as { symptomState: Map<string, { since: number; lastSeen: number; hits: number; latched?: true }> }).symptomState;
    state.set('7:node-down', { since: r.T0 - 30 * 60_000, lastSeen: r.T0 - 60_000, hits: 30, latched: true });
    assert.match(interference(), /◷ Not judged yet — no engine tick since start\./, 'fixture guard: drawn before the first tick');
    r.tick(0);
    assert.equal(r.haState(), '1 node-down', 'fixture guard: the first tick raised it');
    let out = interference();
    assert.match(out, /· 1 node degraded, but not correlated into a mesh event\./, out);
    assert.doesNotMatch(out, /✓ No correlated mesh degradation/, out);
    // A later tick: the node is back, nothing is open, the frame shows ✓ …
    r.roster.set(7, n7);
    state.delete('7:node-down');
    r.tick(1);
    assert.equal(r.haState(), '0 ', 'fixture guard: nothing open');
    assert.match(interference(), /✓ No correlated mesh degradation\./);
    // … and the tick that raises a mesh event is shown at the next frame.
    [5, 6, 7, 8, 9].forEach((i) => r.bad.add(i));
    for (let m = 2; m <= 7; m++) r.tick(m);
    assert.equal(r.haState(), '1 mesh-interference', 'fixture guard: raised on this tick');
    out = interference();
    assert.match(out, /⚠ correlated mesh degradation/, out);
    assert.doesNotMatch(out, /✓ No correlated mesh degradation/, out);
  } finally { r.done(); }
});

test('through the real engine pass: while a shown mesh event is held under controller-degraded, INTERFERENCE draws it held — no green all-clear and no "not correlated" — as ENGINE keeps its episode live; shown again, it reads active (v0.82.0 review)', async () => {
  // Round 35: the view was built from the shown symptoms alone, so the held
  // event read "✓ No correlated mesh degradation." (or "N nodes degraded, but
  // not correlated into a mesh event.") while ENGINE's LEDGER — LIVE listed
  // "MESH mesh-interference  degraded — symptom live".
  const r = await supersedeRig();
  try {
    const at = (cols: number, rows = 60) => rigScreen(r, renderInterference as never, 'interference', cols, rows);
    [5, 6, 7, 8, 9].forEach((i) => r.bad.add(i));
    for (let m = 0; m <= 6; m++) r.tick(m);
    assert.equal(r.haState(), '1 mesh-interference', 'fixture guard: shown');
    assert.match(at(120), /⚠ correlated mesh degradation/);
    r.setNak(2);
    for (let m = 7; m <= 14; m++) r.tick(m);
    assert.equal(r.haState(), '1 controller-degraded', 'fixture guard: held under the controller event');
    assert.equal(r.episode('mesh:mesh-interference')?.confirming, false, 'fixture guard: its episode is open, not confirming an end');
    assert.match(rigScreen(r, renderEngine as never, 'engine', 120, 60), /MESH mesh-interference {2}degraded — symptom live/, 'fixture guard: ENGINE lists it live');
    for (const cols of [60, 80, 120]) {
      const out = at(cols);
      const section = out.slice(out.indexOf('CORRELATED DEGRADATION'));
      assert.match(section, /^CORRELATED DEGRADATION\n {2}◷ correlated mesh degradation held\n/, `${cols}: ${section}`);
      assert.match(section.replace(/\s+/g, ' '), /Many nodes are still degraded together, but controller-degraded is raised and outranks a mesh event, so the mesh event is held — live, but not among the shown symptoms\./, `${cols}: ${section}`);
      assert.doesNotMatch(out, /✓|not correlated into a mesh event|⚠ correlated/, `${cols}: ${out}`);
      for (const l of out.split('\n')) assert.ok(l.length <= cols, `${cols}: ${l}`);
    }
    // A per-node symptom meanwhile is counted, not read as "not correlated".
    const n12 = r.roster.get(12)!;
    r.roster.set(12, { ...n12, status: NodeStatus.Dead } as NodeSnapshot);
    const state = (r.zd as unknown as { symptomState: Map<string, { since: number; lastSeen: number; hits: number; latched?: true }> }).symptomState;
    state.set('12:node-down', { since: r.T0, lastSeen: r.T0 + 14 * 60_000, hits: 15, latched: true });
    r.tick(15);
    assert.equal(r.haState(), '2 controller-degraded,node-down', 'fixture guard: a per-node symptom beside the held event');
    let out = at(120);
    assert.match(out, /◷ correlated mesh degradation held/, out);
    assert.match(out, /meanwhile · 1 node symptomatic across ALL detectors — not necessarily this event/, out);
    assert.doesNotMatch(out, /✓|not correlated into a mesh event/, out);
    // Whole at the modal 80 columns too: cut, it read "… — not necessarily this e".
    out = at(80);
    assert.match(out.slice(out.indexOf('meanwhile')).replace(/\s+/g, ' '), /^meanwhile · 1 node symptomatic across ALL detectors — not necessarily this event /, out);
    for (const l of out.split('\n')) assert.ok(l.length <= 80, l);
    // The controller event ends at the raise line: shown again, read active.
    r.roster.set(12, n12);
    state.delete('12:node-down');
    r.setNak(0);
    r.tick(16);
    assert.equal(r.haState(), '1 mesh-interference', 'fixture guard: shown again');
    out = at(120);
    assert.match(out, /⚠ correlated mesh degradation/, out);
    assert.doesNotMatch(out, /held/, out);
  } finally { r.done(); }
});

test('through the real engine pass: INTERFERENCE\'s fold is reused between ticks and rebuilt by age with no tick — once per tick and per 10 s, never per frame (v0.82.0 review)', async () => {
  // The memo is keyed on the tick's symptom list AND on its age: the list
  // alone would serve a noise floor or a foreign network's purge stale for as
  // long as no tick ran; neither would fold the ~26k coarse buckets per frame.
  const r = await supersedeRig();
  const real = Date.now;
  try {
    r.tick(0);
    const a = r.zd.interference();
    assert.equal(r.zd.interference(), a, 'the next frame, no tick between: the same view, not a fresh fold');
    const t = real();
    Date.now = () => t + 10_001;
    const b = r.zd.interference();
    assert.notEqual(b, a, 'over 10 s old with no tick: rebuilt');
    assert.equal(r.zd.interference(), b, 'and reused again');
  } finally { Date.now = real; r.done(); }
});

/** Thirteen listening nodes, 2–14, through the real engine pass (v0.82.0
 *  review): 2–4 route through repeater 10, the rest direct. Each `bad` node
 *  runs at 40 % timeouts over a 12-minute ring and the rest at 0 %; `nak`
 *  serial NAKs a minute (none at 0). `tick(m)` runs the engine at T0 + m min.
 *  `lines()` is the Log's symptom lines, oldest first, an onset as `onset
 *  <kind>`; `haState()` the symptoms sensor's state and kinds; `rec(m)` the
 *  recommendation sensor at T0 + m min, its state and the attributes that
 *  name the step, `since` in minutes from T0. */
async function supersedeRig() {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-supersede-'));
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null, uptimeMs: () => 1e9,
  });
  const tdp = createTuiDataProvider({ zwaveData: buildZwaveDataSource(zd as never), refreshMs: 60_000, log: () => {} } as never);
  const done = () => { tdp.stop(); zd.stop(); rmSync(dir, { recursive: true, force: true }); };
  try {
    await waitFor(() => zd.snapshot().some((n: NodeSnapshot) => n.nodeId === 7), 4000);
  } catch (err) { done(); throw err; }
  const priv = zd as unknown as { runEngine: (now: number) => void; lastNodes: NodeSnapshot[]; snapshot: () => NodeSnapshot[];
    evidenceStore: { forNode: (id: number) => EvidenceSample[]; controllerSamples: () => ControllerSample[] } };
  const n7 = zd.snapshot().find((n: NodeSnapshot) => n.nodeId === 7)!;
  const link = (reps: number[], lastSeen: number | null = null) => ({ rtt: 30, rssi: -60, lwr: { repeaters: reps, protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null },
    nlwr: null, commandsTX: 200, commandsRX: 198, commandsDroppedTX: 0, commandsDroppedRX: 1, timeoutResponse: 0, lastSeen });
  const roster = new Map<number, NodeSnapshot>([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((id) => [id,
    { ...n7, nodeId: id, name: `Node ${id}`, isListening: true, status: NodeStatus.Alive, ready: true, stats: link([2, 3, 4].includes(id) ? [10] : []) } as NodeSnapshot]));
  priv.snapshot = () => [...roster.values()];
  const bad = new Set<number>();
  let nak = 0;
  const T0 = Math.floor(Date.now() / 60_000) * 60_000;
  let now = T0;
  priv.evidenceStore.forNode = (id) => {
    if (!roster.has(id)) return [];
    const out: EvidenceSample[] = [];
    for (let m = 11; m >= 0; m--) out.push({ t: now - m * 60_000, dTx: 100, dTimeout: bad.has(id) ? 40 : 0, dDropTx: 0, dRx: 5, dFlaps: 0, dRouteChanges: 0, dS2Resync: 0, fresh: true,
      rtt: 30, rssi: -60, rateKbps: 100, routeKey: 'direct', status: NodeStatus.Alive, lastSeen: null, isListening: null, isFrequentListening: null } as EvidenceSample);
    return out;
  };
  priv.evidenceStore.controllerSamples = () => (nak > 0 ? Array.from({ length: 10 }, (_, i) => ({ t: now - i * 60_000, dMsgTx: 100, dMsgDroppedTx: 0, dNak: nak, dCan: 0,
    dTimeoutAck: 0, dTimeoutResponse: 0, fresh: true, bg0: null, bg1: null, bg2: null, bg3: null })) : []);
  const tick = (m: number) => { now = T0 + m * 60_000; priv.lastNodes = [...roster.values()]; priv.runEngine(now); };
  const lines = () => zd.events().filter((e) => e.kind === 'symptom').reverse()
    .map((e) => `${e.nodeId ?? 'mesh'} ${/^[a-z-]+: /.test(e.text) ? `onset ${e.text.slice(0, e.text.indexOf(':'))}` : e.text}`);
  const haState = () => {
    const s = buildStates(tdp.provider, now, { writeActions: false, startedAt: T0 }).find((x) => x.entity === ENTITY_SYMPTOMS)!;
    return `${s.state} ${(s.attrs.kinds as string[]).join(',')}`;
  };
  const episode = (key: string) => zd.openEpisodes()?.find((e) => e.key === key);
  const shown = (kind: string) => zd.symptoms().find((s) => s.kind === kind);
  const rec = (m: number) => {
    const x = buildStates({ ...tdp.provider, nodeById: (id: number) => roster.get(id) } as DataProvider, T0 + m * 60_000, { writeActions: true, startedAt: T0 - 3 * 3_600_000 })
      .find((y) => y.entity === ENTITY_RECOMMENDATION)!;
    const since = x.attrs.since == null ? null : (Date.parse(String(x.attrs.since)) - T0) / 60_000;
    return `${x.state} | ${x.attrs.symptom} | ${x.attrs.headline} | ${x.attrs.recommendation} | ${x.attrs.cost} | since ${since}`;
  };
  return { zd, tdp, roster, bad, setNak: (n: number) => { nak = n; }, tick, lines, haState, episode, shown, rec, link, T0, done };
}

test('through the real engine pass: an edge cluster under a mesh event, and the mesh event under a controller event, are neither logged cleared nor closed; each is shown again at once from its first since when the larger event ends, and its real end is logged cleared (v0.82.0 review)', async () => {
  // Round 32: the Log said "edge-cluster cleared" on the tick mesh-interference
  // matured and "mesh-interference cleared" on the tick controller-degraded
  // did, while the same nodes ran at 40 %; the ledger closed the cluster's
  // episode ten minutes later, and the symptom count read 0 for five minutes
  // after the controller event while five nodes still breached.
  const r = await supersedeRig();
  try {
    const MIN = 60_000;
    [2, 3, 4].forEach((i) => r.bad.add(i));
    for (let m = 0; m <= 6; m++) r.tick(m);
    assert.deepEqual(r.lines(), ['10 onset edge-cluster'], 'fixture guard: the cluster is raised');
    [5, 6].forEach((i) => r.bad.add(i));
    for (let m = 7; m <= 11; m++) r.tick(m);
    assert.equal(r.haState(), '1 edge-cluster', 'fixture guard: the mesh event still arming');
    r.tick(12);
    assert.deepEqual(r.lines(), ['10 onset edge-cluster', 'mesh onset mesh-interference'], 'the cluster is not logged cleared at the mesh event');
    assert.equal(r.haState(), '1 mesh-interference');
    r.setNak(2);
    for (let m = 13; m <= 18; m++) {
      r.tick(m);
      const ep = r.episode('10:edge-cluster');
      assert.ok(ep?.onsetMs === r.T0 + 5 * MIN && ep.confirming === false, `T0+${m}: the cluster's one episode stays open, not confirming an end`);
    }
    assert.deepEqual(r.lines().slice(2), ['mesh onset controller-degraded'], 'the mesh event is not logged cleared at the controller event');
    assert.equal(r.haState(), '1 controller-degraded');
    assert.deepEqual(r.zd.unshownSymptoms().filter((u) => u.nodeId == null), [{ nodeId: null, kind: 'mesh-interference', why: 'held' }], 'held, as a symptom of the mesh, of no node off the roster');
    r.tick(19);
    assert.equal(r.episode('mesh:mesh-interference')?.confirming, false, 'nor its episode confirming an end');
    r.setNak(0);
    r.tick(20);
    assert.deepEqual(r.lines().slice(3), ['mesh controller-degraded cleared']);
    assert.equal(r.haState(), '1 mesh-interference', 'the mesh event is shown on the tick the controller event ends, not five minutes later');
    assert.equal(r.shown('mesh-interference')?.sinceMs, r.T0 + 7 * MIN, 'from its first since');
    for (let m = 22; m <= 28; m++) r.tick(m);
    assert.equal(r.lines().length, 4, 'nothing logged while it goes on');
    // The mesh event ends with two of the cluster's members still breaching.
    r.bad.clear();
    [2, 3].forEach((i) => r.bad.add(i));
    r.tick(29);
    assert.deepEqual(r.lines().slice(4), ['mesh mesh-interference cleared'], 'a real end is logged cleared');
    assert.equal(r.haState(), '1 edge-cluster', 'the cluster is shown on the tick the event ends');
    assert.equal(r.shown('edge-cluster')?.sinceMs, r.T0, 'from its first since');
    assert.deepEqual(r.shown('edge-cluster')?.members, [2, 3]);
    assert.equal(r.episode('10:edge-cluster')?.onsetMs, r.T0 + 5 * MIN, 'still its first episode');
    // Its members recover: a real end, logged cleared.
    r.bad.clear();
    r.tick(30);
    assert.deepEqual(r.lines().filter((l) => l.startsWith('10 ')), ['10 onset edge-cluster', '10 edge-cluster cleared'], 'one onset, and its real end');
  } finally { r.done(); }
});

test('through the real engine pass: a mesh event that matures while the cluster\'s head is off the roster logs no "edge-cluster cleared" at the head\'s return, and the cluster goes on from its first since once the event ends (v0.82.0 review)', async () => {
  // Round 34: the key was dropped under the event though the head was not
  // judged, so its return logged "edge-cluster cleared" and, five minutes
  // later, a fresh onset.
  const r = await supersedeRig();
  try {
    [2, 3, 4].forEach((i) => r.bad.add(i));
    for (let m = 0; m <= 6; m++) r.tick(m);
    assert.deepEqual(r.lines(), ['10 onset edge-cluster'], 'fixture guard: raised');
    const head = r.roster.get(10)!;
    r.roster.delete(10);
    r.tick(7);
    [5, 6].forEach((i) => r.bad.add(i));
    for (let m = 8; m <= 13; m++) r.tick(m);
    assert.equal(r.haState(), '1 mesh-interference', 'fixture guard: the event matured with the head away');
    r.roster.set(10, head);
    r.tick(14);
    r.tick(15);
    assert.deepEqual(r.lines(), ['10 onset edge-cluster', 'mesh onset mesh-interference'], 'the head is back under the event: nothing about the cluster');
    r.bad.clear();
    [2, 3].forEach((i) => r.bad.add(i));
    r.tick(16);
    assert.deepEqual(r.lines().slice(2), ['mesh mesh-interference cleared']);
    assert.equal(r.shown('edge-cluster')?.sinceMs, r.T0, 'shown at once, from its first since');
    for (let m = 17; m <= 22; m++) r.tick(m);
    assert.equal(r.lines().filter((l) => l.startsWith('10 ')).length, 1, 'one onset, no end and no second onset');
    // Away again, and its members recover meanwhile: a cluster is judged on
    // its members, which are on the roster (round 34), so the end is logged
    // on the tick they recover, and nothing more when the head is back.
    r.roster.delete(10);
    r.tick(23);
    assert.equal(r.lines().length, 3, 'fixture guard: nothing at the head\'s departure');
    r.bad.clear();
    r.tick(24);
    assert.deepEqual(r.lines().slice(3), ['10 edge-cluster cleared'], 'a real end, judged on its members');
    r.roster.set(10, head);
    r.tick(25);
    assert.equal(r.lines().length, 4, 'nothing more at the head\'s return');
  } finally { r.done(); }
});

test('through the real engine pass: a shown cluster whose head is off the roster longer than the confirmation window keeps its one episode open — no closure, nothing booked unverifiable, no episode for a member\'s own card — and goes on from its first since at the head\'s return (v0.82.0 review)', async () => {
  // Round 34 kept the cluster live in the detector and the Log but not in the
  // ledger: ten minutes into the head's absence its episode closed
  // "unverifiable: unprobeable (no action)", each member's own card, no
  // longer subsumed, opened an episode, and the cluster opened a second at
  // the head's return. The rig runs no roster poll, so no eviction ends the
  // gap (in the add-on it comes after ROSTER_DEPART_MS): the gap here is the
  // episode lifecycle's alone.
  const r = await supersedeRig();
  try {
    const MIN = 60_000;
    // The members' timeout baselines are learned, so each shows its own card.
    const bl = (r.zd as unknown as { baselines: { timeoutNormal: (id: number, now: number) => unknown } }).baselines;
    const learned = bl.timeoutNormal.bind(bl);
    bl.timeoutNormal = (id, now) => ([2, 3, 4].includes(id) ? { rate: 0.02, trials: 500, ready: true, days: 5 } : learned(id, now));
    const ten = () => r.lines().filter((l) => l.startsWith('10 '));
    const memberCards = (subsumed: boolean) => r.zd.symptoms().filter((s: Symptom) => s.kind === 'return-path-degraded' && (s.subsumedBy === '10:edge-cluster') === subsumed).length;
    const memberEpisodes = () => (r.zd.openEpisodes() ?? []).filter((e) => [2, 3, 4].includes(e.nodeId as number)).map((e) => e.key);
    [2, 3, 4].forEach((i) => r.bad.add(i));
    for (let m = 0; m <= 6; m++) r.tick(m);
    assert.deepEqual(ten(), ['10 onset edge-cluster'], 'fixture guard: raised');
    assert.equal(memberCards(true), 3, 'fixture guard: the members\' own cards, subsumed under it');
    assert.deepEqual(memberEpisodes(), [], 'fixture guard: none opens an episode');
    const head = r.roster.get(10)!;
    r.roster.delete(10);
    for (let m = 7; m <= 22; m++) {
      r.tick(m);
      const ep = r.episode('10:edge-cluster');
      assert.ok(ep?.onsetMs === r.T0 + 5 * MIN && ep.confirming === false, `T0+${m}: its one episode stays open, not confirming an end`);
      assert.deepEqual(memberEpisodes(), [], `T0+${m}: no member's card opens an episode of its own`);
    }
    assert.equal(memberCards(false), 3, 'fixture guard: the members\' cards are shown meanwhile');
    assert.deepEqual(ten(), ['10 onset edge-cluster'], 'no closure, no cleared line');
    assert.deepEqual([r.zd.unverifiableCount('edge-cluster'), r.zd.unverifiableUnprobeableCount('edge-cluster')], [0, 0], 'nothing booked unverifiable, unprobeable or not');
    r.roster.set(10, head);
    r.tick(23);
    assert.equal(r.shown('edge-cluster')?.sinceMs, r.T0, 'shown at the return, from its first since');
    assert.equal(r.episode('10:edge-cluster')?.onsetMs, r.T0 + 5 * MIN, 'still its first episode');
    assert.equal(memberCards(true), 3, 'its members subsumed under it again');
    assert.deepEqual(memberEpisodes(), [], 'and none of theirs opened');
    assert.deepEqual(ten(), ['10 onset edge-cluster'], 'no second onset');
  } finally { r.done(); }
});

test('through the real engine pass: while a cluster\'s head is off the roster, a second repeater on its members\' routes forms no cluster over them, so the Log never credits two live clusters with the same members, nor logs the second cleared at the head\'s return (v0.82.0 review)', async () => {
  // Members routed [12, 10]: with 10 present it wins the tie with 12. With
  // 10 away its off-roster quorum left the members free, so 12 matured over
  // them, and was logged cleared when 10 came back.
  const r = await supersedeRig();
  try {
    for (const id of [2, 3, 4]) r.roster.set(id, { ...r.roster.get(id)!, stats: r.link([12, 10]) } as NodeSnapshot);
    r.roster.set(12, { ...r.roster.get(12)!, stats: r.link([10]) } as NodeSnapshot);
    [2, 3, 4].forEach((i) => r.bad.add(i));
    for (let m = 0; m <= 6; m++) r.tick(m);
    assert.deepEqual(r.lines(), ['10 onset edge-cluster'], 'fixture guard: 10 wins the tie');
    const head = r.roster.get(10)!;
    r.roster.delete(10);
    for (let m = 7; m <= 16; m++) r.tick(m);
    assert.equal(r.zd.symptoms().filter((s: Symptom) => s.kind === 'edge-cluster').length, 0, 'nothing shown while 10 is away');
    r.roster.set(10, head);
    for (let m = 17; m <= 18; m++) r.tick(m);
    assert.deepEqual(r.lines(), ['10 onset edge-cluster'], 'nothing about 12, and no end for 10');
    assert.deepEqual([r.shown('edge-cluster')?.nodeId, r.shown('edge-cluster')?.sinceMs], [10, r.T0], 'the cluster goes on from its first since');
    assert.equal(r.episode('12:edge-cluster'), undefined, 'no episode for 12');
  } finally { r.done(); }
});

test('through the real engine pass: while a cluster is held with its head off the roster, only the members it claims are held under it — a member\'s episode opened before the cluster matured stays open, with no closure, and a node outside the cluster opens its own (v0.82.0 review)', async () => {
  // Every node's card marked held under the cluster would leave a node that
  // degrades meanwhile with no episode until the head's return; a member's
  // card dropped from the episode lifecycle would close the episode it
  // opened before the cluster formed, its card still shown.
  const r = await supersedeRig();
  try {
    const MIN = 60_000;
    const bl = (r.zd as unknown as { baselines: { timeoutNormal: (id: number, now: number) => unknown } }).baselines;
    const learned = bl.timeoutNormal.bind(bl);
    bl.timeoutNormal = (id, now) => ([2, 3, 4, 5].includes(id) ? { rate: 0.02, trials: 500, ready: true, days: 5 } : learned(id, now));
    const card = (id: number) => r.zd.symptoms().find((s: Symptom) => s.kind === 'return-path-degraded' && s.nodeId === id);
    const own = (id: number) => r.episode(`${id}:return-path-degraded`);
    r.bad.add(2);
    for (let m = 0; m <= 2; m++) r.tick(m);
    [3, 4].forEach((i) => r.bad.add(i));
    for (let m = 3; m <= 8; m++) r.tick(m);
    assert.equal(r.shown('edge-cluster')?.sinceMs, r.T0 + 3 * MIN, 'fixture guard: the cluster shown, from when 3 and 4 joined 2');
    assert.equal(own(2)?.onsetMs, r.T0 + 5 * MIN, 'fixture guard: node 2\'s own episode, opened before the cluster matured');
    assert.deepEqual([own(3), own(4)], [undefined, undefined], 'fixture guard: 3 and 4 opened none');
    const head = r.roster.get(10)!;
    r.roster.delete(10);
    r.bad.add(5); // direct to the controller: not a member
    for (let m = 9; m <= 21; m++) {
      r.tick(m);
      assert.equal(card(2)?.heldUnder, '10:edge-cluster', `T0+${m}: fixture guard, node 2's card held under the cluster`);
      const ep = own(2);
      assert.ok(ep?.onsetMs === r.T0 + 5 * MIN && ep.confirming === false, `T0+${m}: node 2's episode stays open, not confirming an end`);
      assert.deepEqual([own(3), own(4)], [undefined, undefined], `T0+${m}: 3 and 4 open none`);
      assert.equal(card(5) == null || card(5)!.heldUnder == null, true, `T0+${m}: node 5's card is its own`);
    }
    assert.ok(card(5), 'fixture guard: node 5 shows its card');
    assert.equal(own(5)?.onsetMs, r.T0 + 14 * MIN, 'node 5 opened its own episode after its dwell, the head still away');
    assert.equal(r.lines().filter((l) => /closed/.test(l)).length, 0, 'no closure logged');
    r.roster.set(10, head);
    r.tick(22);
    assert.equal(r.shown('edge-cluster')?.sinceMs, r.T0 + 3 * MIN, 'the cluster goes on from its first since');
    assert.deepEqual([own(2)?.onsetMs, r.episode('10:edge-cluster')?.onsetMs], [r.T0 + 5 * MIN, r.T0 + 8 * MIN], 'each still its first episode');
  } finally { r.done(); }
});

test('through the real engine pass: while a cluster is held with its head off the roster, a larger repeater that claims some of its members takes them out from under it — their cards open their own episodes, as with the head present, and the cluster keeps the rest (v0.82.0 review)', async () => {
  // Nodes 2 and 3 route through 10, 4 and 5 through [12, 10], 6, 7 and 8
  // through 12; nodes 15 to 30 keep seven degrading nodes short of a mesh
  // event. Marking every node routed through the absent head as held under
  // it left 4 and 5, claimed by 12, with no episode while 12 armed.
  for (const away of [true, false]) {
    const r = await supersedeRig();
    try {
      const MIN = 60_000;
      const base = r.roster.get(14)!;
      for (let id = 15; id <= 30; id++) r.roster.set(id, { ...base, nodeId: id, name: `Node ${id}`, stats: r.link([]) } as NodeSnapshot);
      const bl = (r.zd as unknown as { baselines: { timeoutNormal: (id: number, now: number) => unknown } }).baselines;
      const learned = bl.timeoutNormal.bind(bl);
      bl.timeoutNormal = (id, now) => ([2, 3, 4, 5, 6, 7, 8].includes(id) ? { rate: 0.02, trials: 500, ready: true, days: 5 } : learned(id, now));
      for (const id of [4, 5]) r.roster.set(id, { ...r.roster.get(id)!, stats: r.link([12, 10]) } as NodeSnapshot);
      for (const id of [6, 7, 8]) r.roster.set(id, { ...r.roster.get(id)!, stats: r.link([12]) } as NodeSnapshot);
      const cards = () => r.zd.symptoms().filter((s: Symptom) => s.kind === 'return-path-degraded')
        .map((s: Symptom) => `${s.nodeId}${s.heldUnder ? `^${s.heldUnder}` : ''}${s.subsumedBy ? `<${s.subsumedBy}` : ''}`).sort();
      const own = () => (r.zd.openEpisodes() ?? []).filter((e) => e.kind === 'return-path-degraded').map((e) => `${e.nodeId}@${(e.onsetMs - r.T0) / MIN}`).sort();
      [2, 3, 4, 5].forEach((i) => r.bad.add(i));
      for (let m = 0; m <= 6; m++) r.tick(m);
      assert.deepEqual(r.shown('edge-cluster')?.members, [2, 3, 4, 5], 'fixture guard: 10 shown over all four');
      assert.deepEqual(own(), [], 'fixture guard: none of theirs opened');
      if (away) {
        r.roster.delete(10);
        r.tick(7);
        assert.deepEqual(cards(), ['2^10:edge-cluster', '3^10:edge-cluster', '4^10:edge-cluster', '5^10:edge-cluster'], 'fixture guard: all four held under it');
      } else r.tick(7);
      [6, 7, 8].forEach((i) => r.bad.add(i));
      r.tick(8);
      assert.equal(r.shown('mesh-interference'), undefined, 'fixture guard: no mesh event');
      assert.deepEqual(cards(), away ? ['2^10:edge-cluster', '3^10:edge-cluster', '4', '5'] : ['2<10:edge-cluster', '3<10:edge-cluster', '4', '5'],
        `10 ${away ? 'away' : 'present'}: 12, arming, claims 4 and 5, and 10 keeps 2 and 3`);
      assert.equal(r.episode('10:edge-cluster')?.confirming, false, `10 ${away ? 'away' : 'present'}: the cluster, still at quorum over 2 and 3, stays open`);
      assert.deepEqual(own(), ['4@8', '5@8'], `10 ${away ? 'away' : 'present'}: 4 and 5 open their own episodes`);
    } finally { r.done(); }
  }
});

test('through the real engine pass: a shown missed-report outlasts a driver restart and a Dead reading, then is handed to node-down — never logged cleared (v0.82.3)', async () => {
  // Seen on a live mesh: "missed-report cleared" as a Z-Wave JS update ended
  // the driver link, and no warning for the 90 minutes until node-down.
  const r = await supersedeRig();
  try {
    let link = 'live';
    const z = r.zd as unknown as { driverWs: unknown; driverDeclared: Map<number, unknown> };
    z.driverWs = new Proxy({ state: () => link, rfWatchSince: () => r.T0 - 48 * 3_600_000, stop: () => {} } as Record<string, unknown>, { get: (o, k) => o[k as string] ?? (() => null) });
    z.driverDeclared.set(7, { ms: 3_600_000, source: 'heartbeat' });
    const set = (status: NodeStatus) => { r.roster.set(7, { ...r.roster.get(7)!, isListening: false, status, stats: r.link([], r.T0 - 160 * 60_000) } as NodeSnapshot); };
    set(NodeStatus.Asleep);
    for (let m = 0; m <= 6; m++) r.tick(m);
    assert.deepEqual(r.lines(), ['7 onset missed-report'], 'fixture guard: raised');
    link = 'connecting';
    r.tick(7);
    link = 'live';
    set(NodeStatus.Dead);
    for (let m = 8; m <= 12; m++) {
      r.tick(m);
      assert.equal(r.haState(), '1 missed-report', `T0+${m}: still counted while node-down arms`);
    }
    assert.deepEqual(r.lines(), ['7 onset missed-report'], 'nothing logged by the restart or the Dead reading');
    r.tick(13);
    assert.deepEqual(r.lines(), ['7 onset missed-report', '7 onset node-down', '7 missed-report handed to node-down — the problem did not end']);
    assert.equal(r.haState(), '1 node-down');
    // An hour of the PROBLEM, not of the node-down: the hour runs from the missed report.
    r.tick(61);
    assert.equal(r.rec(61), 'physical | node-down | Battery device is DOWN — the driver proved it, check it in person | Check the battery, then trigger the device to make it report | physical | since 0');
  } finally { r.done(); }
});

test('through the real engine pass: a shown quiet-node whose node reads Dead stays shown while node-down arms, then is handed to node-down — never logged cleared, and the symptom count never reads 0 (v0.82.0 review)', async () => {
  // Round 32: "quiet-node cleared" on the first Dead reading, and the
  // symptoms sensor went 1 → 0 → 1 over node-down's five-minute dwell.
  const r = await supersedeRig();
  try {
    const silent = r.T0 - 7 * 3_600_000;
    const set = (status: NodeStatus) => { const n = r.roster.get(7)!; r.roster.set(7, { ...n, status, stats: r.link([], silent) } as NodeSnapshot); };
    set(NodeStatus.Alive);
    for (let m = 0; m <= 6; m++) r.tick(m);
    assert.deepEqual(r.lines(), ['7 onset quiet-node'], 'fixture guard: raised');
    set(NodeStatus.Dead);
    for (let m = 7; m <= 11; m++) {
      r.tick(m);
      assert.equal(r.haState(), '1 quiet-node', `T0+${m}: still counted while node-down arms`);
      assert.equal(r.episode('7:quiet-node')?.confirming, false, `T0+${m}: its episode is not confirming an end`);
    }
    assert.deepEqual(r.lines(), ['7 onset quiet-node'], 'nothing logged while node-down arms');
    const card = renderRemedy({ view: mkView({ screen: 'remedy', cols: 160, rows: 40 }), data: { ...r.tdp.provider, nodeById: (id: number) => r.roster.get(id) } as DataProvider,
      visibleNodes: [...r.roster.values()], filtering: false, actionsEnabled: true }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
    assert.match(card, /Node 7 is now marked Dead by the driver — a transmission to it failed\./, card);
    assert.match(card, /▎ Node is quiet and now marked Dead — the driver proved it, a ping often revives it/, card);
    assert.match(card, /▸ Ping the node \[safe · source\]\n\s+The node hasn’t communicated in a while, and the driver now marks it Dead — a transmission to it failed and none has since succeeded\./, card);
    assert.match(card, /· Power-cycle the device, then exclude\/re-include if it persists \[physical · lore\]/, card);
    assert.doesNotMatch(card, /not marked Dead|has not marked it Dead|confirm reachability|consented|Check it is powered/, card);
    r.tick(12);
    assert.deepEqual(r.lines(), ['7 onset quiet-node', '7 onset node-down', '7 quiet-node handed to node-down — the problem did not end']);
    assert.equal(r.haState(), '1 node-down', 'one card for one fault');
    for (let m = 13; m <= 21; m++) r.tick(m);
    assert.equal(r.lines().length, 3, 'no closure before its confirmation window');
    r.tick(22);
    assert.match(r.lines()[3], /^7 quiet-node closed /, 'the episode closes ten minutes after the hand-over');
  } finally { r.done(); }
});

test('through the real engine pass: a held edge cluster whose head degrades too under the mesh event is not logged cleared; the event over, with the head healthy, it is shown from its first since, one episode throughout (v0.82.0 review)', async () => {
  // The head-healthy gate dropped the held cluster on the head's first
  // degrading tick: "edge-cluster cleared" while its three members still ran
  // at 40 %, then "closed unverifiable" ten minutes later.
  const r = await supersedeRig();
  try {
    const MIN = 60_000;
    [2, 3, 4].forEach((i) => r.bad.add(i));
    for (let m = 0; m <= 6; m++) r.tick(m);
    [5, 6].forEach((i) => r.bad.add(i));
    for (let m = 7; m <= 12; m++) r.tick(m);
    assert.deepEqual(r.lines(), ['10 onset edge-cluster', 'mesh onset mesh-interference'], 'fixture guard: held under the event');
    r.bad.add(10);
    for (let m = 13; m <= 19; m++) {
      r.tick(m);
      const ep = r.episode('10:edge-cluster');
      assert.ok(ep?.onsetMs === r.T0 + 5 * MIN && ep.confirming === false, `T0+${m}: its one episode stays open, not confirming an end`);
    }
    assert.deepEqual(r.lines(), ['10 onset edge-cluster', 'mesh onset mesh-interference'], 'no "edge-cluster cleared" while its head degrades under the event');
    r.bad.clear();
    [2, 3].forEach((i) => r.bad.add(i));
    r.tick(20);
    assert.deepEqual(r.lines().slice(2), ['mesh mesh-interference cleared']);
    assert.equal(r.haState(), '1 edge-cluster');
    assert.equal(r.shown('edge-cluster')?.sinceMs, r.T0, 'from its first since');
    assert.equal(r.episode('10:edge-cluster')?.onsetMs, r.T0 + 5 * MIN, 'still its first episode');
  } finally { r.done(); }
});

test('through the real engine pass: a mesh event held under controller-degraded whose breadth is under the raise line when the controller event ends is withdrawn unjudged, not shown again and not logged cleared (v0.82.0 review)', async () => {
  // Judged at the release line, it was shown again at once from its first
  // since at 3 of 13 (23 %), with a narrative ruling out a controller cause.
  const r = await supersedeRig();
  try {
    [5, 6, 7, 8, 9].forEach((i) => r.bad.add(i));
    for (let m = 0; m <= 6; m++) r.tick(m);
    assert.equal(r.haState(), '1 mesh-interference', 'fixture guard: 5 of 13');
    r.setNak(2);
    for (let m = 7; m <= 14; m++) r.tick(m);
    assert.equal(r.haState(), '1 controller-degraded', 'fixture guard: held under the controller event');
    r.bad.clear();
    [5, 6, 7].forEach((i) => r.bad.add(i));
    for (let m = 15; m <= 18; m++) r.tick(m);
    r.setNak(0);
    r.tick(19);
    assert.deepEqual(r.lines(), ['mesh onset mesh-interference', 'mesh onset controller-degraded', 'mesh controller-degraded cleared',
      'mesh mesh-interference withdrawn unjudged — its hold ran out with no verdict']);
    for (let m = 19; m <= 27; m++) {
      if (m > 19) r.tick(m);
      assert.equal(r.haState(), '0 ', `T0+${m}: nothing shown at 3 of 13`);
    }
    assert.equal(r.lines().length, 4, 'nothing re-arms under the raise line');
  } finally { r.done(); }
});

test('through the real engine pass: after the hand-over, an Unknown reading for seven minutes and then Dead again raise no quiet-node beside node-down and log no second hand-over (v0.82.0 review)', async () => {
  // Unknown is no reading, so node-down stays raised through it; quiet-node
  // was raised beside it after its dwell, and the next Dead reading logged
  // "handed to node-down" again on a tick node-down did not newly raise.
  const r = await supersedeRig();
  try {
    const silent = r.T0 - 7 * 3_600_000;
    const set = (status: NodeStatus) => { const n = r.roster.get(7)!; r.roster.set(7, { ...n, status, stats: r.link([], silent) } as NodeSnapshot); };
    set(NodeStatus.Alive);
    for (let m = 0; m <= 6; m++) r.tick(m);
    set(NodeStatus.Dead);
    for (let m = 7; m <= 12; m++) r.tick(m);
    const handed = ['7 onset quiet-node', '7 onset node-down', '7 quiet-node handed to node-down — the problem did not end'];
    assert.deepEqual(r.lines(), handed, 'fixture guard: handed over');
    set(NodeStatus.Unknown);
    for (let m = 13; m <= 19; m++) {
      r.tick(m);
      assert.equal(r.haState(), '1 node-down', `T0+${m}: one card for one fault`);
    }
    set(NodeStatus.Dead);
    for (let m = 20; m <= 21; m++) {
      r.tick(m);
      assert.equal(r.haState(), '1 node-down', `T0+${m}`);
    }
    assert.deepEqual(r.lines(), handed, 'no quiet-node onset, no second hand-over');
  } finally { r.done(); }
});

test('through the real engine pass: the recommendation for a quiet-node shown an hour names node-down\'s safe ping while it is held on a Dead node, and keeps its step and since across the hand-over (v0.82.0 review)', async () => {
  // The held card kept the quiet headline and priced the ping `caution`, and
  // at the hand-over the sensor fell to `none`: node-down, five minutes old,
  // had not lasted the hour, though the node had been silent all along.
  const r = await supersedeRig();
  try {
    const silent = r.T0 - 7 * 3_600_000;
    const set = (status: NodeStatus) => { const n = r.roster.get(7)!; r.roster.set(7, { ...n, status, stats: r.link([], silent) } as NodeSnapshot); };
    set(NodeStatus.Alive);
    for (let m = 0; m <= 70; m++) r.tick(m);
    assert.equal(r.rec(70), 'action | quiet-node | Node is quiet — confirm reachability before assuming a fault | Ping (consented reachability check) | caution | since 0', 'fixture guard');
    set(NodeStatus.Dead);
    for (let m = 71; m <= 75; m++) {
      r.tick(m);
      assert.equal(r.rec(m), 'action | quiet-node | Node is quiet and now marked Dead — the driver proved it, a ping often revives it | Ping the node | safe | since 0', `T0+${m}`);
    }
    for (let m = 76; m <= 78; m++) {
      r.tick(m);
      assert.equal(r.haState(), '1 node-down', `T0+${m}: fixture guard, handed over`);
      assert.equal(r.rec(m), 'action | node-down | Node is DOWN — the driver proved it, a ping often revives it | Ping the node | safe | since 0', `T0+${m}`);
    }
  } finally { r.done(); }
});

test('through the real engine pass: a node-down armed before an Unknown spell a quiet-node matured in is dated from its own start at the hand-over, the earlier of the two, so the recommendation comes when it would without the quiet-node (v0.82.0 review)', async () => {
  // Round 35: the hand-over copied the quiet-node's since onto node-down
  // unconditionally. Dead at T0+2, Unknown T0+3–44 (no reading: node-down's
  // dwell neither ends nor advances, and quiet-node, eligible, matures at
  // T0+35), Dead from T0+45: node-down raised at once from T0+2, but dated
  // T0+30, and the recommendation read `none` until T0+90 where the same
  // outage without the quiet-node reads `action … since 2` from T0+62.
  const MIN = 60_000;
  const run = async (silentMs: number, unknownTo: number, last: number) => {
    const r = await supersedeRig();
    try {
      const set = (status: NodeStatus) => { const n = r.roster.get(7)!; r.roster.set(7, { ...n, status, stats: r.link([], r.T0 - silentMs) } as NodeSnapshot); };
      const recs = new Map<number, string>();
      set(NodeStatus.Alive);
      for (let m = 0; m <= last; m++) {
        if (m === 2 || m === unknownTo + 1) set(NodeStatus.Dead);
        if (m === 3) set(NodeStatus.Unknown);
        r.tick(m);
        recs.set(m, r.rec(m));
      }
      const nd = r.shown('node-down');
      return { lines: r.lines(), recs, since: nd?.sinceMs == null ? null : (nd.sinceMs - r.T0) / MIN,
        problem: nd?.problemSinceMs == null ? null : (nd.problemSinceMs - r.T0) / MIN };
    } finally { r.done(); }
  };
  const handed = ['7 onset quiet-node', '7 onset node-down', '7 quiet-node handed to node-down — the problem did not end'];
  const down = 'action | node-down | Node is DOWN — the driver proved it, a ping often revives it | Ping the node | safe | since 2';
  const quiet = await run(5.5 * 3_600_000, 44, 62);
  assert.deepEqual(quiet.lines.slice(0, 3), handed, 'fixture guard: quiet-node shown in the Unknown spell and handed over at T0+45');
  assert.equal(quiet.since, 2, 'fixture guard: node-down keeps its own dwell start');
  assert.equal(quiet.problem, 2, 'dated from the earlier of its own start and the quiet-node\'s (T0+30)');
  assert.match(quiet.recs.get(61)!, /^none \|/, 'T0+61: the problem has lasted 59 min');
  assert.equal(quiet.recs.get(62), down, 'T0+62: an hour since node-down\'s own start');
  // Control: the same outage with no quiet-node (heard 1 h before T0).
  const plain = await run(3_600_000, 44, 62);
  assert.deepEqual(plain.lines, ['7 onset node-down'], 'fixture guard: no quiet-node');
  assert.equal(plain.recs.get(62), down, 'the hand-over changes nothing for the recommendation');
  // An Unknown spell long enough for the quiet-node to be due first: at the
  // hand-over `since` moves to node-down's earlier start, and never to none.
  const due = await run(5.5 * 3_600_000, 95, 96);
  assert.equal(due.recs.get(95), 'action | quiet-node | Node is quiet — confirm reachability before assuming a fault | Ping (consented reachability check) | caution | since 30', 'fixture guard: the quiet-node is due');
  assert.deepEqual(due.lines.slice(0, 3), handed, 'fixture guard: handed over at T0+96');
  assert.equal(due.recs.get(96), down, 'T0+96: dated from node-down\'s own start, earlier than the quiet-node\'s');
});

test('through the real engine pass: the quiet-node card and the recommendation take the Dead variant from the tick that judged the symptom, not the live roster, so card, narrative and sensor agree until the next tick, both ways (v0.82.0 review)', async () => {
  // Round 35: the planner and the recommendation read the roster, refreshed
  // apart from the engine tick, while the narrative and evidence are the
  // tick's: for up to one tick one card said both "The driver has not marked
  // it Dead" and "Node is quiet and now marked Dead", and after a revive both
  // "is now marked Dead by the driver" and "yet it is not marked Dead".
  const r = await supersedeRig();
  try {
    const silent = r.T0 - 7 * 3_600_000;
    const set = (status: NodeStatus, lastSeen = silent) => { const n = r.roster.get(7)!; r.roster.set(7, { ...n, status, stats: r.link([], lastSeen) } as NodeSnapshot); };
    const card = (cols: number) => renderRemedy({ view: mkView({ screen: 'remedy', cols, rows: 40 }), data: { ...r.tdp.provider, nodeById: (id: number) => r.roster.get(id) } as DataProvider,
      visibleNodes: [...r.roster.values()], filtering: false, actionsEnabled: true }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
    const quietRec = 'action | quiet-node | Node is quiet — confirm reachability before assuming a fault | Ping (consented reachability check) | caution | since 0';
    const deadRec = 'action | quiet-node | Node is quiet and now marked Dead — the driver proved it, a ping often revives it | Ping the node | safe | since 0';
    set(NodeStatus.Alive);
    for (let m = 0; m <= 70; m++) r.tick(m);
    assert.equal(r.rec(70), quietRec, 'fixture guard');
    // (a) The driver marks it Dead; the roster has it, the engine has not ticked.
    set(NodeStatus.Dead);
    for (const cols of [60, 80, 120]) card(cols).forEach((l, i) => assert.ok(l.length <= cols, `${cols} cols, row ${i}: ${l}`));
    let at = card(120).join('\n');
    assert.match(at, /Node 7 is a mains node that has not been heard from in 8\.2h\. The driver has not marked it Dead/, at);
    assert.match(at, /▎ Node is quiet — confirm reachability before assuming a fault\n\s+▸ Ping \(consented reachability check\) \[caution · source\]/, at);
    assert.doesNotMatch(at, /now marked Dead|now marks it Dead/, at);
    assert.equal(r.rec(70), quietRec, 'the sensor names the step the card shows');
    r.tick(71);
    at = card(120).join('\n');
    assert.match(at, /Node 7 is now marked Dead by the driver — a transmission to it failed\./, at);
    assert.match(at, /▎ Node is quiet and now marked Dead — the driver proved it, a ping often revives it\n\s+▸ Ping the node \[safe · source\]/, at);
    assert.equal(r.rec(71), deadRec, 'both switch on the tick that shows the Dead narrative');
    // (b) A ping revives it before node-down is raised; no tick yet.
    for (let m = 72; m <= 73; m++) r.tick(m);
    set(NodeStatus.Alive, r.T0 + 73 * 60_000 + 30_000);
    at = card(120).join('\n');
    assert.match(at, /last heard 8\.2h ago {2}· {2}driver status Dead/, at);
    assert.match(at, /▎ Node is quiet and now marked Dead — the driver proved it, a ping often revives it\n\s+▸ Ping the node \[safe · source\]/, at);
    assert.doesNotMatch(at, /not marked Dead|confirm reachability|consented/, at);
    assert.equal(r.rec(73), deadRec, 'the sensor too');
    r.tick(74);
    assert.equal(r.haState(), '0 ', 'heard again: the card is gone at the next tick');
  } finally { r.done(); }
});

test('through the real engine pass: a cluster still arming when its head leaves the roster is dropped, so the head\'s return after a mesh event raises nothing at once (v0.82.0 review)', async () => {
  // The off-roster exemption kept the arming key through the event, and on
  // the head's return the cluster was raised at once, dated from before the
  // event. Since round 35 an arming key goes when its head leaves.
  const r = await supersedeRig();
  try {
    [2, 3, 4].forEach((i) => r.bad.add(i));
    for (let m = 0; m <= 2; m++) r.tick(m);
    const head = r.roster.get(10)!;
    r.roster.delete(10);
    [5, 6].forEach((i) => r.bad.add(i));
    for (let m = 3; m <= 9; m++) r.tick(m);
    assert.equal(r.haState(), '1 mesh-interference', 'fixture guard: the event, with the head away');
    r.bad.clear();
    [2, 3].forEach((i) => r.bad.add(i));
    for (let m = 10; m <= 11; m++) r.tick(m);
    r.roster.set(10, head);
    for (let m = 12; m <= 16; m++) {
      r.tick(m);
      assert.equal(r.haState(), '0 ', `T0+${m}: arming afresh from the head's return`);
    }
    r.tick(17);
    assert.equal(r.shown('edge-cluster')?.sinceMs, r.T0 + 12 * 60_000, 'raised after its own dwell, from the return');
    assert.deepEqual(r.lines(), ['mesh onset mesh-interference', 'mesh mesh-interference cleared', '10 onset edge-cluster']);
  } finally { r.done(); }
});

test('through the real engine pass: a roster that holds only the controller reads REMEDY\'s controller-only state, not "no roster" or "nothing has been measured", while the engine still judges the controller\'s serial link (v0.82.0 review)', async () => {
  // REMEDY read `◷ No nodes yet.` and "No roster has loaded yet, or it holds
  // only the controller, so nothing has been measured, diagnosed or cleared."
  // under the title `no roster`, with the roster loaded, the engine ticking
  // and the controller sampled; a serial fault then raised controller-degraded
  // on the same roster.
  const r = await supersedeRig();
  let tdp: ReturnType<typeof createTuiDataProvider> | null = null;
  try {
    const n7 = r.roster.get(7)!;
    r.roster.clear();
    r.roster.set(1, { ...n7, nodeId: 1, name: 'Controller', isController: true, stats: r.link([]) } as NodeSnapshot);
    for (let m = 0; m <= 6; m++) r.tick(m);
    const st = r.zd.engineStatus();
    assert.ok(st.enabled && st.total === 0 && st.ran === true, `fixture guard: a roster of the controller alone, judged: ${JSON.stringify(st)}`);
    assert.equal(r.zd.ready(), true, 'fixture guard: the roster has loaded');
    // A TUI provider made now, so its cached roster and ready flag are this roster's.
    tdp = createTuiDataProvider({ zwaveData: buildZwaveDataSource(r.zd as never), refreshMs: 60_000, log: () => {} } as never);
    const p = tdp.provider;
    assert.deepEqual(p.nodes().map((n) => n.nodeId), [1], 'fixture guard: the provider serves the controller-only roster');
    const remedy = (cols: number) => renderRemedy({ view: mkView({ screen: 'remedy', cols, rows: 30 }), data: p, visibleNodes: p.nodes(), filtering: false, actionsEnabled: true } as never)
      .map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
    for (const cols of [60, 80, 120]) {
      const lines = remedy(cols);
      const all = lines.join('\n');
      assert.ok((lines.find((l) => l.includes('REMEDY')) ?? '').trimEnd().endsWith('controller only'), `${cols}: title token: ${all}`);
      assert.match(all.replace(/\s+/g, ' '), /○ No devices besides the controller\. The roster holds no node besides the controller, so no other device is measured or diagnosed\. Its serial link is shown on INTERFERENCE\./, `${cols}: ${all}`);
      assert.doesNotMatch(all, /No nodes yet|No roster has loaded|no roster|nothing has been measured/, `${cols}: ${all}`);
      for (const l of lines) assert.ok(l.length <= cols, `${cols}: ${l}`);
    }
    // The same roster: a serial fault is judged and shown, so the state was
    // never one in which nothing was measured or diagnosed.
    r.setNak(2);
    for (let m = 7; m <= 14; m++) r.tick(m);
    assert.deepEqual(r.zd.symptoms().map((s) => s.kind), ['controller-degraded']);
    const shown = remedy(80).join('\n');
    assert.match(shown, /controller-degraded/, shown);
    assert.doesNotMatch(shown, /No devices besides the controller/, shown);
    // The serial fault ends; its episode is confirming, with no live
    // symptom, so the controller-only state names it, as every no-symptom
    // state does (v0.46.0). It drew the state alone, the episode unmentioned.
    r.setNak(0);
    let m = 15;
    for (; m <= 40 && r.zd.symptoms().length > 0; m++) r.tick(m);
    r.tick(m);
    assert.deepEqual(r.zd.symptoms(), [], 'fixture guard: the serial fault has ended');
    assert.deepEqual((r.zd.openEpisodes() ?? []).map((e) => `${e.key} ${e.confirming}`), ['mesh:controller-degraded true'], 'fixture guard: its episode is confirming');
    const LEDGER: Record<number, string> = {
      60: '    ◷ 1 open (1 confirming), 1 unscoreable — ENGINE.',
      80: '    ◷ 1 open episode (1 confirming); it cannot be scored — see ENGINE.',
      120: '    ◷ The ledger has 1 open episode (1 in the confirmation window); it cannot be scored — see ENGINE.',
    };
    for (const cols of [60, 80, 120]) {
      const lines = remedy(cols);
      const all = lines.join('\n');
      assert.ok((lines.find((l) => l.includes('REMEDY')) ?? '').trimEnd().endsWith('controller only'), `${cols}: title token: ${all}`);
      assert.ok(lines.includes(LEDGER[cols]), `${cols}: the ledger line: ${all}`);
      assert.ok(lines.indexOf(LEDGER[cols]) > lines.findIndex((l) => /INTERFERENCE\.$/.test(l)), `${cols}: after the paragraph: ${all}`);
      for (const l of lines) assert.ok(l.length <= cols, `${cols}: ${l}`);
    }
  } finally {
    tdp?.stop();
    r.done();
  }
});

test('through the real engine pass: an episode of a node off the roster goes on, as the Log keeps its symptom, past the confirmation window; one already confirming runs its window on, and one whose symptom ended before the node left is not reopened (v0.82.0 review)', async () => {
  // The Log kept an off-roster node's symptom unjudged while the ledger took
  // its absence as an end: the episode read "confirming — symptom absent" from
  // the first tick of a roster blink or a replace_failed_node gap.
  const r = await supersedeRig();
  try {
    const MIN = 60_000;
    const inner = r.zd as unknown as { baselines: object; evidenceStore: { forNode: (id: number) => EvidenceSample[] } };
    inner.baselines = Object.assign(Object.create(Object.getPrototypeOf(inner.baselines)), inner.baselines, { timeoutNormal: () => ({ rate: 0.02, trials: 500, ready: true, days: 5 }) });
    const orig = inner.evidenceStore.forNode;
    let chatty = true;
    inner.evidenceStore.forNode = (id) => orig(id).map((x) => (id === 14 && chatty ? { ...x, dRx: 500 } : x));
    r.bad.add(5);
    const kept = new Map([5, 14].map((id) => [id, r.roster.get(id)!] as const));
    const eps = () => (r.zd.openEpisodes() ?? []).map((e) => `${e.key}@${(e.onsetMs - r.T0) / MIN} ${e.confirming}`).sort();
    for (let m = 0; m <= 8; m++) r.tick(m);
    const open = ['14:chatty-device@5 false', '5:return-path-degraded@5 false'];
    assert.deepEqual(eps(), open, 'fixture guard: a kind no reading scores and a scored one');
    const logged = r.lines();
    for (const id of kept.keys()) r.roster.delete(id);
    for (let m = 9; m <= 20; m++) {
      r.tick(m);
      assert.deepEqual(r.zd.symptoms(), [], 'fixture guard: neither is judged');
      assert.deepEqual(eps(), open, `T0+${m}: off the roster, neither confirms an end nor closes`);
    }
    for (const [id, n] of kept) r.roster.set(id, n);
    r.tick(21);
    assert.deepEqual(eps(), open, 'back: the same episodes');
    assert.deepEqual(r.lines(), logged, 'and the Log says neither ended');
    // Ended on a judged tick, then off the roster: the window runs on.
    chatty = false;
    r.tick(22);
    assert.deepEqual(eps(), ['14:chatty-device@5 true', open[1]], 'its end was judged');
    assert.equal(r.lines().at(-1), '14 chatty-device cleared');
    r.roster.delete(14);
    for (let m = 23; m <= 31; m++) r.tick(m);
    assert.deepEqual(eps(), ['14:chatty-device@5 true', open[1]], 'one minute short of the window');
    r.tick(32);
    assert.deepEqual(eps(), [open[1]], 'closed ten minutes after the end');
  } finally { r.done(); }
});

test('through the real engine pass: an episode of the device that left is held, not confirming, while the id is back and being interviewed; one the replacement raises itself is judged (v0.82.0 review)', async () => {
  const r = await supersedeRig();
  try {
    const inner = r.zd as unknown as { returnedUnready: Map<number, Set<string>>; evidenceStore: { forNode: (id: number) => EvidenceSample[] } };
    const orig = inner.evidenceStore.forNode;
    const chatty = new Set([13, 14]);
    inner.evidenceStore.forNode = (id) => orig(id).map((x) => (chatty.has(id) ? { ...x, dRx: 500 } : x));
    const eps = () => (r.zd.openEpisodes() ?? []).map((e) => `${e.key} ${e.confirming}`).sort();
    for (let m = 0; m <= 8; m++) r.tick(m);
    assert.deepEqual(eps(), ['13:chatty-device false', '14:chatty-device false'], 'fixture guard');
    // 14 came back with its key logged before the gap; 13 raised its own after.
    inner.returnedUnready.set(14, new Set(['14:chatty-device']));
    inner.returnedUnready.set(13, new Set(['13:node-down']));
    chatty.clear();
    for (let m = 9; m <= 18; m++) {
      r.tick(m);
      assert.deepEqual(eps(), ['13:chatty-device true', '14:chatty-device false'], `T0+${m}`);
    }
    assert.deepEqual(r.lines().slice(2), ['13 chatty-device cleared'], 'the Log judges the same one');
    inner.returnedUnready.clear();
    r.tick(19);
    assert.deepEqual(eps(), ['14:chatty-device true'], 'judged once the load at its ready has run');
    assert.ok(r.lines().includes('14 chatty-device cleared'), 'by the Log too');
  } finally { r.done(); }
});

test('through the real engine pass: ENGINE says an edge cluster held under a mesh event, the mesh event held under a controller event, and their confirmations feed no arm and are unscoreable, and REMEDY no longer says the ledger is scoring them (v0.82.0 review)', async () => {
  // Their rows read `degraded — symptom live · no action — control arm`, then
  // `confirming — symptom absent, scoring · no action — control arm`, and
  // REMEDY's all-clear `The ledger is still scoring 3 episodes`: no reading
  // can score any of the three (metricOf 'none'), and each closes unverifiable.
  const r = await supersedeRig();
  try {
    const age = (l: string): string => l.replace(/ · open \S+/, ' · open X');
    const eng = (cols: number): string[] => {
      const ls = renderEngine({ view: mkView({ screen: 'engine', cols, rows: 60 }), data: { ...r.tdp.provider, nodeById: (id: number) => r.roster.get(id) } as DataProvider,
        visibleNodes: [...r.roster.values()], filtering: false, actionsEnabled: true }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
      for (const l of ls) assert.ok(l.length <= cols, `fits ${cols}: "${l}"`);
      return ls.filter((l) => /^ {2}(#\d+|MESH) /.test(l)).map(age);
    };
    const remedy = (cols: number): string => renderRemedy({ view: mkView({ screen: 'remedy', cols, rows: 40 }),
      data: { ...r.tdp.provider, nodeById: (id: number) => r.roster.get(id),
        engineStatus: () => ({ ...r.tdp.provider.engineStatus(), ready: 13, total: 13, timeoutReady: 13, timeoutWindowBlind: 0, rttReady: 13, rttCeiling: 0, rssiReady: 13 }) } as DataProvider,
      visibleNodes: [...r.roster.values()], filtering: false, actionsEnabled: true }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
    [2, 3, 4].forEach((i) => r.bad.add(i));
    for (let m = 0; m <= 6; m++) r.tick(m);
    [5, 6].forEach((i) => r.bad.add(i));
    for (let m = 7; m <= 13; m++) r.tick(m);
    assert.equal(r.haState(), '1 mesh-interference', 'fixture guard: the cluster is held under the mesh event');
    // Held: live (its quorum is judged on every tick), not shown, its episode
    // open and not confirming, so `degraded — symptom live` is true of it.
    assert.deepEqual(eng(80), [
      '  #10 edge-cluster  degraded — symptom live · no action — no arm · open X',
      '  MESH mesh-interference  degraded — symptom live · no action — no arm · +1',
    ]);
    r.setNak(2);
    for (let m = 14; m <= 19; m++) r.tick(m);
    assert.equal(r.haState(), '1 controller-degraded', 'fixture guard: the mesh event is held under the controller event');
    assert.deepEqual(eng(120), [
      '  #10 edge-cluster  degraded — symptom live · no action — no arm · open X',
      '  MESH mesh-interference  degraded — symptom live · no action — no arm · open X',
      '  MESH controller-degraded  degraded — symptom live · no action — no arm · open X',
    ]);
    r.setNak(0);
    r.bad.clear();
    r.tick(20);
    r.tick(21);
    assert.equal(r.haState(), '0 ', 'fixture guard: all three ended');
    assert.deepEqual(eng(120), [
      '  #10 edge-cluster  confirming — symptom absent, unscoreable · no action — no arm · open X',
      '  MESH mesh-interference  confirming — symptom absent, unscoreable · no action — no arm · open X',
      '  MESH controller-degraded  confirming — symptom absent, unscoreable · no action — no arm · open X',
    ]);
    assert.deepEqual(eng(80), [
      '  #10 edge-cluster  confirming · no action — no arm · open X',
      '  MESH mesh-interference  confirming · no action — no arm · open X',
      '  MESH controller-degraded  confirming · no action — no arm · open X',
    ]);
    assert.deepEqual(eng(60), [
      '  #10 edge-cluster  confirming · no action — no arm · +1',
      '  MESH mesh-interference  confirming · no arm · open X',
      '  MESH controller-degraded  confirming · no arm · open X',
    ]);
    assert.match(remedy(120), /\n {4}◷ The ledger has 3 open episodes \(3 in the confirmation window\); none can be scored — see ENGINE\.\n/);
    assert.match(remedy(80), /\n {4}◷ 3 open episodes \(3 confirming\); none can be scored — see ENGINE\.\n/);
    assert.match(remedy(60), /\n {4}◷ 3 open \(3 confirming\), 3 unscoreable — ENGINE\.\n/);
    assert.doesNotMatch(remedy(120), /scoring/);
    // …and none is scored: each closes unverifiable.
    for (let m = 22; m <= 32; m++) r.tick(m);
    assert.deepEqual(r.zd.openEpisodes(), [], 'fixture guard: all three closed');
    assert.deepEqual(r.zd.events().filter((e) => / closed /.test(e.text)).map((e) => e.text).sort(),
      ['controller-degraded closed unverifiable (no action)', 'edge-cluster closed unverifiable (no action)', 'mesh-interference closed unverifiable (no action)']);
  } finally { r.done(); }
});

test('through the real engine pass: ENGINE says a pinged chatty-device feeds no arm and is unscoreable, and a ghost-suspect names its refused removal; REMEDY counts both as unscoreable, not as closing unscored (v0.82.0 review)', async () => {
  const r = await supersedeRig();
  const shadow = r.zd as unknown as { updateEpisodes: (s: unknown[], now: number) => void };
  try {
    const age = (l: string): string => l.replace(/ · open \S+/, ' · open X');
    const eng = (cols: number): string[] => {
      const ls = renderEngine({ view: mkView({ screen: 'engine', cols, rows: 60 }), data: { ...r.tdp.provider, nodeById: (id: number) => r.roster.get(id) } as DataProvider,
        visibleNodes: [...r.roster.values()], filtering: false, actionsEnabled: true }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
      for (const l of ls) assert.ok(l.length <= cols, `fits ${cols}: "${l}"`);
      return ls.filter((l) => /^ {2}(#\d+|MESH) /.test(l)).map(age);
    };
    const remedy = (cols: number): string[] => renderRemedy({ view: mkView({ screen: 'remedy', cols, rows: 40 }),
      data: { ...r.tdp.provider, nodeById: (id: number) => r.roster.get(id),
        engineStatus: () => ({ ...r.tdp.provider.engineStatus(), ran: true, ready: 13, total: 13, timeoutReady: 13, timeoutWindowBlind: 0, rttReady: 13, rttCeiling: 0, rssiReady: 13 }) } as DataProvider,
      visibleNodes: [...r.roster.values()], filtering: false, actionsEnabled: true }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).filter((l) => /◷/.test(l));
    const t0 = r.T0;
    const n7 = r.roster.get(7)!;
    // A ghost-suspect's node is Dead: its episode is confounded on the tick it opens.
    r.roster.set(7, { ...n7, status: NodeStatus.Dead });
    const sym = (kind: string, nodeId: number) => ({ kind, nodeId, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' });
    shadow.updateEpisodes([sym('ghost-suspect', 7), sym('chatty-device', 8)], t0);
    r.zd.recordActionOutcome('ping', 8, true, undefined, 'you', t0 + 1_000, true);
    assert.deepEqual(eng(120), [
      '  #7 ghost-suspect  degraded — symptom live · confounded — neither arm · open X',
      '  #8 chatty-device  degraded — symptom live · action: ping — no arm · open X',
    ]);
    // The driver refuses the removal: the node answered.
    r.roster.set(7, { ...n7, status: NodeStatus.Alive });
    r.zd.recordActionOutcome('removeFailed', 7, false, 'refused', 'you', t0 + 2_000);
    shadow.updateEpisodes([], t0 + 60_000);
    assert.deepEqual(eng(120), [
      '  #7 ghost-suspect  confirming — symptom absent, removeFailed refused · confounded — neither arm · open X',
      '  #8 chatty-device  confirming — symptom absent, unscoreable · action: ping — no arm · open X',
    ]);
    assert.deepEqual(eng(80), [
      '  #7 ghost-suspect  confirming · confounded — neither arm · open X',
      '  #8 chatty-device  confirming · action: ping — no arm · open X',
    ]);
    // REMEDY's line is true of the refusal too: it cannot be scored, and it
    // will not close "unscored" (its card keeps a misdiagnosis apart).
    assert.deepEqual(remedy(120), ['    ◷ The ledger has 2 open episodes (2 in the confirmation window); none can be scored — see ENGINE.']);
    assert.deepEqual(remedy(80), ['    ◷ 2 open episodes (2 confirming); none can be scored — see ENGINE.']);
    shadow.updateEpisodes([], t0 + 12 * 60_000);
    assert.deepEqual(r.zd.events().filter((e) => / closed /.test(e.text)).map((e) => e.text).sort(),
      ['chatty-device closed unverifiable after ping (you)', 'ghost-suspect closed refused-misdiagnosis after removeFailed (you)'], 'neither is scored');
    assert.equal(r.zd.falsePositives('ghost-suspect'), 1);
    assert.equal(r.zd.unverifiableCount('ghost-suspect'), 0, 'the refusal is not booked unscored');
    assert.equal(r.zd.unverifiableCount('chatty-device'), 1);
  } finally { r.done(); }
});

test('through the real data layer: a ghost-suspect whose removal the driver CARRIED OUT reads unscoreable, not refused, and its eviction discards it with no close, which is why the row names no close (v0.82.0 review)', async () => {
  // `closes unscored` was false here: the removed node leaves the roster, and
  // its eviction drops the episode without a verdict.
  const r = await offRosterRig();
  const shadow = r.zd as unknown as { updateEpisodes: (s: unknown[], now: number) => void; snapshot: () => NodeSnapshot[] };
  try {
    const realSnap = shadow.snapshot.bind(r.zd);
    shadow.snapshot = () => realSnap().map((n) => (n.nodeId === 7 ? { ...n, isListening: true, ready: true, status: NodeStatus.Dead } : n));
    const t0 = Date.now();
    const sym = (kind: string, nodeId: number) => ({ kind, nodeId, severity: 'warn', sinceMs: t0, basis: 'measured', evidence: [], narrative: '' });
    shadow.updateEpisodes([sym('ghost-suspect', 7)], t0);
    r.zd.recordActionOutcome('removeFailed', 7, true, undefined, 'you', t0 + 2_000);
    r.zd.noteNodeRemoved(7);
    rosterNodes = [r.NODE70];
    await r.poll();
    shadow.updateEpisodes([], t0 + 60_000);
    assert.deepEqual((r.zd.openEpisodes() ?? []).map((e) => [e.key, e.actionKind, e.actionRefused, e.confirming]), [['7:ghost-suspect', 'removeFailed', false, true]],
      'fixture guard: stamped with the removal it carried out, in its confirmation window');
    const eng = (cols: number): string[] => renderEngine({ view: mkView({ screen: 'engine', cols, rows: 60 }), data: r.zd as unknown as DataProvider,
      visibleNodes: [], filtering: false, actionsEnabled: true }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''))
      .filter((l) => /^ {2}(#\d+|MESH) /.test(l)).map((l) => l.replace(/ · open \S+/, ' · open X'));
    assert.deepEqual(eng(120), ['  #7 ghost-suspect  confirming — symptom absent, unscoreable · confounded — neither arm · open X']);
    await sleep(80);
    await r.poll();
    assert.deepEqual(r.zd.openEpisodes(), [], 'the eviction discarded it');
    assert.deepEqual(r.zd.events().filter((e) => / closed /.test(e.text)), [], 'with no close');
    assert.ok(r.zd.events().some((e) => e.text === "1 in-flight episode + node 7's baselines discarded — it left the network"));
  } finally { r.done(); }
});

/* ── v0.82.0 review: a verification burst owed to a node auto-ping will not
 * probe ─────────────────────────────────────────────────────────────────────
 * The real auto-ping runner wired to the real engine as index.ts wires it:
 * the ledger's queue (verifyRequests, verifyOwedCount), the measurement
 * stamps, the death and departure feeds, the engine's Log. The ladder's ping
 * and the measurement lanes' probe are counted apart. Nodes 7 and 8 listen;
 * one roster poll, one evidence sample (which runs the engine) and one runner
 * tick a minute. Node 7 flaps Alive↔Dead from minute 1, so a REAL dead-flap
 * matures through the detector and its episode books the burst. */
async function deadBurstRig() {
  const ha = fakeHa();
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-deadburst-'));
  const NODE8 = { node_id: 8, status: 4, ready: true, is_routing: true, is_secure: false };
  let seven: 'alive' | 'dead' | 'gone' = 'alive';
  let sevenReady = true;
  const roster = () => [...(seven === 'gone' ? [] : [{ ...NODE7, status: seven === 'dead' ? 3 : 4, ready: sevenReady }]), NODE8];
  rosterNodes = roster();
  const zd = await bootedZwaveData(ha, {
    refreshMs: 60_000, routePollMs: 60_000, evidenceSampleMs: 60_000,
    evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), driverWsUrl: null, uptimeMs: () => 1e9,
  });
  const tdp = createTuiDataProvider({ zwaveData: buildZwaveDataSource(zd as never), refreshMs: 60_000, log: () => {} } as never);
  const priv = zd as unknown as { sampleEvidence: () => void; tick: () => Promise<void>; pollTimer: ReturnType<typeof setTimeout> | null;
    driverListening: Map<number, { isListening: boolean | null; isFrequentListening: boolean | null }>;
    verifyOwed: Map<number, { left: number; nextAt: number }>;
    requestEpisodeBurst: (id: number, kind: string) => boolean;
    forgetSwappedDevice: (id: number, now: number) => void };
  for (const id of [7, 8]) priv.driverListening.set(id, { isListening: true, isFrequentListening: false });
  const MIN = 60_000;
  const T0 = (Math.floor(Date.now() / MIN) + 1) * MIN;
  let clock = T0;
  const realNow = Date.now;
  Date.now = () => clock;
  let tx = 10;
  /** Every frame the runner put on the air for node 7, by lane. */
  const sent: { lane: 'ladder' | 'probe'; at: number }[] = [];
  const ap = startAutoPing({
    nodes: () => zd.snapshot(), controller: () => null, ready: () => true,
    ping: async (n) => { if (n === 7) sent.push({ lane: 'ladder', at: clock }); return true; },
    probe: async (n) => { if (n === 7) sent.push({ lane: 'probe', at: clock }); return true; },
    onMeasurementSent: (n, at, lane, frame) => zd.noteMeasurementProbe(n, at, lane, frame),
    onMeasurementPlanned: (n, at) => zd.noteMeasurementPlanned(n, at),
    onMeasurementWithdrawn: (n, at) => zd.clearMeasurementProbe(n, at),
    deaths: () => zd.drainDeadEvents(),
    departed: () => zd.drainDepartedNodes(),
    verifyRequests: (now, skip, notProbed) => zd.drainVerifyRequests(now, skip, notProbed),
    verifyOwedCount: () => zd.verifyOwedCount(),
    log: (sev, id, text) => zd.logEngineAction(sev, id, text),
    log2: Object.assign(() => {}, { warn: () => {}, debug: () => {}, error: () => {} }),
    config: { enabled: true, writeActions: true, afterMs: 10 * MIN, maxAttempts: 3, staleMs: 0 },
    tickMs: 2_000_000_000, now: () => clock, setTimer: () => {},
  });
  zd.setAutoPingSnapshot(() => ap.snapshot());
  const d = { ...tdp.provider, nodeById: (id: number) => zd.snapshot().find((n) => n.nodeId === id) } as DataProvider;
  const done = () => { Date.now = realNow; ap.stop(); tdp.stop(); rosterNodes = [NODE7]; zd.stop(); rmSync(dir, { recursive: true, force: true }); };
  const poll = async () => { if (priv.pollTimer) clearTimeout(priv.pollTimer); await priv.tick(); };
  /** One minute: the roster poll, a statistics report from each node, the
   *  evidence sample (the engine runs off it), the runner's tick. `ready`
   *  is node 7's on the roster: false while an interview runs. */
  const step = async (m: number, s: 'alive' | 'dead' | 'gone', ready = true) => {
    clock = T0 + Math.round(m * MIN);
    seven = s;
    sevenReady = ready;
    rosterNodes = roster();
    await poll();
    tx += 1;
    if (s === 'alive') pushStats(ha, statsEvent({ commands_tx: tx, commands_rx: tx, last_seen: new Date(clock).toISOString() }));
    pushStats(ha, { event: { ...(statsEvent({ commands_tx: tx, commands_rx: tx }).event as object), nodeId: 8 } });
    clock += 5_000;
    priv.sampleEvidence();
    ap.tick();
  };
  const strip = (ls: string[]): string => ls.map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
  const engine = (cols = 80): string => strip(renderEngine({ view: mkView({ screen: 'engine', cols, rows: 80 }), data: d, visibleNodes: zd.snapshot(), filtering: false, actionsEnabled: true }));
  const remedy = (cols = 80): string => strip(renderRemedy({ view: mkView({ screen: 'remedy', cols, rows: 80 }), data: d, visibleNodes: zd.snapshot(), filtering: false, actionsEnabled: true }));
  const verifyLines = () => zd.events().filter((e) => e.nodeId === 7 && /verification/.test(e.text)).map((e) => e.text).reverse();
  return { zd, priv, d, step, sent, engine, remedy, verifyLines, done, T0 };
}

/** Node 7 flaps Alive↔Dead over minutes 1–5 and reads Dead from minute 5, so
 *  its dead-flap matures at minute 8 with the node Dead. */
const FLAPS: ('alive' | 'dead')[] = ['alive', 'dead', 'alive', 'dead', 'alive', 'dead'];
const flapThen = (m: number, after: 'alive' | 'dead'): 'alive' | 'dead' => (m < FLAPS.length ? FLAPS[m] : after);
const sentAt = (r: { sent: { lane: string; at: number }[]; T0: number }, lane: string) =>
  r.sent.filter((x) => x.lane === lane).map((x) => Math.floor((x.at - r.T0) / 60_000));

test('through the real engine pass: a dead-flap whose node reads Dead keeps both its bursts owed and held, none handed out or sent, and the second is withdrawn unsent when the episode closes, on the record, so a node back after the closure is sent nothing; the ladder\'s pings are not verification probes (v0.82.0 review)', async () => {
  // Through 0.81.0 the queue handed a Dead node's probes out one a tick and
  // the runner dropped each unsent: verifyOwedFor(7) read 4, 3, 2, 1, 0 over
  // minutes 8–12 and again over 16–20, REMEDY "3 verification probes still
  // owed — the score is pending, not absent" at minute 9, and not one probe
  // left. Held without the closure's withdrawal, the second burst outlived
  // the episode it was booked for: a node back at minute 22 was sent all five
  // after "dead-flap closed unverifiable", each logged as episode evidence.
  for (const back of [Infinity, 22]) {
    const r = await deadBurstRig();
    try {
      const owed: number[] = [];
      const engineOwed: string[] = [];
      let remedyAt9 = '';
      for (let m = 0; m < 30; m++) {
        await r.step(m, m < back ? flapThen(m, 'dead') : 'alive');
        owed.push(r.zd.verifyOwedFor(7));
        engineOwed.push(r.engine().match(/verify-owed (\S+)/)![1]);
        if (m === 9) remedyAt9 = r.remedy();
      }
      // Booked at the open (minute 8) and topped up by the confirmation burst
      // (minute 16, five minutes after the symptom's first absence), both
      // held; the closure at minute 21 withdraws what is owed.
      assert.deepEqual(owed, [0, 0, 0, 0, 0, 0, 0, 0, ...Array(13).fill(5), ...Array(9).fill(0)], `back=${back}`);
      assert.deepEqual(engineOwed.slice(8), [...Array(13).fill('1'), ...Array(9).fill('0')], 'ENGINE counts the held node as owed, then not');
      assert.match(remedyAt9, /○ 5 verification probes held, not sent — the lane is not probing this node/);
      assert.doesNotMatch(remedyAt9, /pending/, 'a held burst is not called a pending score');
      assert.deepEqual(sentAt(r, 'probe'), [], `back=${back}: no verification probe, before the closure or after it`);
      assert.deepEqual(sentAt(r, 'ladder'), back === Infinity ? [15, 25] : [15], 'the ladder\'s own pings went, and spent nothing owed');
      assert.deepEqual(r.verifyLines(), ['auto-ping: node 7 burst withdrawn unsent — 5 verification probes owed, none sent in 5m; its last open episode closed']);
      const texts = r.zd.events().filter((e) => e.nodeId === 7).map((e) => e.text).reverse();
      assert.equal(texts.indexOf(r.verifyLines()[0]), texts.indexOf('dead-flap closed unverifiable (no action)') + 1,
        'withdrawn right after the closure, which rested on none of them');
    } finally { r.done(); }
  }
});

test('through the real engine pass: a dead-flap node back within ten minutes gets the burst it was owed while Dead, from its start, at the tick cadence (v0.82.0 review)', async () => {
  // Through 0.81.0 the burst was spent over minutes 8–12 with the node Dead,
  // so nothing went once it answered again.
  const r = await deadBurstRig();
  try {
    const owed: number[] = [];
    for (let m = 0; m < 20; m++) {
      await r.step(m, m < 11 ? flapThen(m, 'dead') : 'alive');
      owed.push(r.zd.verifyOwedFor(7));
    }
    assert.deepEqual(owed.slice(8, 16), [5, 5, 5, 4, 3, 2, 1, 0]);
    assert.deepEqual(sentAt(r, 'probe'), [11, 12, 13, 14, 15]);
    assert.deepEqual(sentAt(r, 'ladder'), [], 'back before its dwell ran out: no ladder ping');
    const lines = r.verifyLines();
    assert.equal(lines.length, 5);
    assert.match(lines[0], /^auto-ping: node 7 verification probe \(episode evidence, burst start, 1 node owed\)/);
    assert.match(lines[1], /^auto-ping: node 7 verification probe \(episode evidence, \+60s, 1 node owed\)/);
    assert.ok(lines.every((l) => !/withdrawn/.test(l)));
  } finally { r.done(); }
});

test('through the real engine pass: across a replace_failed_node gap the failed node\'s held burst is not sent to the replacement while it reads not ready; the swap seen at its ready reading drops it unsent, and one Home Assistant keeps as the same device is sent it once ready (v0.82.0 review)', async () => {
  // Node 7 reads Dead from minute 5 (its dead-flap books the burst at 8), is
  // off the roster over minutes 10–11 (the failed node removed, the
  // replacement not yet added) and back at 12, not ready while its interview
  // runs (to 14). Through 0.81.0 the burst was spent unsent over minutes
  // 8–11 and its last probe went to the replacement at 12; held without the
  // not-ready rule, it went to the replacement at 12, 13 and 14, before the
  // registry load at its ready reading could see the swap.
  for (const swap of [true, false]) {
    const r = await deadBurstRig();
    try {
      const owed: number[] = [];
      for (let m = 0; m < 20; m++) {
        // The load that finds the swap runs in the poll that reads the
        // replacement ready (§2.3), before the runner's tick.
        if (swap && m === 15) r.priv.forgetSwappedDevice(7, r.T0 + m * 60_000);
        await r.step(m, m < 10 ? flapThen(m, 'dead') : m < 12 ? 'gone' : 'alive', !(m >= 12 && m < 15));
        owed.push(r.zd.verifyOwedFor(7));
      }
      assert.equal(r.zd.snapshot().find((n) => n.nodeId === 7)?.ready, true, 'fixture guard: ready again');
      assert.deepEqual(owed.slice(8, 15), [5, 5, 5, 5, 5, 5, 5], `swap=${swap}: held while Dead, off the roster and not ready`);
      if (swap) {
        assert.deepEqual(owed.slice(15), [0, 0, 0, 0, 0], 'the swap drops it');
        assert.deepEqual(sentAt(r, 'probe'), [], 'the replacement is sent nothing of the failed device\'s');
      } else {
        assert.deepEqual(sentAt(r, 'probe'), [15, 16, 17, 18, 19], 'kept as the same device: sent from its ready reading');
      }
      assert.ok(r.verifyLines().every((l) => !/withdrawn/.test(l)), `swap=${swap}: no withdrawal line`);
    } finally { r.done(); }
  }
});

test('a burst owed to a node off the roster is held through a blink and sent on its return; past the departure dwell the eviction drops it with no withdrawal line (v0.82.0 review)', async () => {
  for (const back of [true, false]) {
    const r = await deadBurstRig();
    try {
      for (let m = 0; m < 3; m++) await r.step(m, 'alive');
      assert.equal(r.priv.requestEpisodeBurst(7, 'rtt-degraded'), true, 'fixture guard: booked');
      const owed: number[] = [];
      for (let m = 3; m < 14; m++) {
        await r.step(m, back && m >= 6 ? 'alive' : 'gone');
        owed.push(r.zd.verifyOwedFor(7));
      }
      if (back) {
        assert.deepEqual(owed.slice(0, 3), [5, 5, 5], 'held while off the roster');
        assert.deepEqual(sentAt(r, 'probe'), [6, 7, 8, 9, 10]);
      } else {
        assert.ok(r.zd.events().some((e) => /^node 7 left the network/.test(e.text)), 'fixture guard: evicted');
        assert.equal(owed[owed.length - 1], 0, 'the eviction dropped it');
        assert.deepEqual(sentAt(r, 'probe'), []);
      }
      assert.ok(r.verifyLines().every((l) => !/withdrawn/.test(l)), `back=${back}: no withdrawal line`);
    } finally { r.done(); }
  }
});

test('drainVerifyRequests holds a node auto-ping does not probe for VERIFY_HELD_MS from its first held tick, then withdraws it unsent to the ring and the add-on log at the first drain past it; a tick it can be probed restarts the span, a gate outlasts it, and the post-kill hold is not bounded (v0.82.0 review)', async () => {
  const R = await rerouteZd('zwtui-verify-held-');
  R.zd.setAutoPingSnapshot(runningAutoPing);
  try {
    const req = (R.zd as unknown as { requestVerification: (n: number, p?: number) => boolean }).requestVerification.bind(R.zd);
    const MIN = 60_000;
    const t0 = 1_800_000_000_000;
    const dead = (id: number) => (id === 7 ? 'it reads Dead' : null);
    const withdrawn = () => R.zd.events().filter((e) => /withdrawn unsent/.test(e.text)).map((e) => `${e.nodeId} ${e.severity} ${e.text}`).reverse();
    req(7);
    assert.deepEqual(R.zd.drainVerifyRequests(t0, undefined, dead), [], 'held: nothing handed out');
    assert.equal(R.zd.verifyHeld(7), true, 'and said to be held (REMEDY, DETAIL)');
    assert.deepEqual(R.zd.drainVerifyRequests(t0 + 10 * MIN - 1, undefined, dead), [], 'a millisecond short of the span: still held');
    assert.equal(R.zd.verifyOwedFor(7), 5, 'and nothing spent');
    assert.deepEqual(R.zd.drainVerifyRequests(t0 + 10 * MIN, undefined, dead), [], 'at the span: withdrawn, not handed out');
    assert.equal(R.zd.verifyOwedFor(7), 0);
    assert.equal(R.zd.verifyOwedCount(), 0);
    assert.equal(R.zd.verifyHeld(7), false);
    const line = 'auto-ping: node 7 burst withdrawn unsent — 5 verification probes owed, none sent in 10m; it reads Dead';
    assert.deepEqual(withdrawn(), [`7 info ${line}`]);
    assert.ok(R.logged.includes(line), 'and to the add-on log');
    // A tick the node can be probed on hands a probe out and restarts the span.
    req(7);
    R.zd.drainVerifyRequests(t0 + 20 * MIN, undefined, dead);
    assert.deepEqual(R.zd.drainVerifyRequests(t0 + 25 * MIN).map((e) => e.id), [7], 'probed again: handed out');
    assert.equal(R.zd.verifyHeld(7), false, 'and no longer held');
    assert.deepEqual(R.zd.drainVerifyRequests(t0 + 26 * MIN, undefined, dead), []);
    assert.deepEqual(R.zd.drainVerifyRequests(t0 + 35 * MIN, undefined, dead), [], 'nine minutes into the new span');
    assert.equal(R.zd.verifyOwedFor(7), 4, 'still owed: the span counts from 26, not 20');
    // …and so does a tick it is merely due and probeable, even with no slot
    // for it or held by the runner: the span is about not being probed at all.
    R.zd.drainVerifyRequests(t0 + 35.5 * MIN, () => true);
    assert.deepEqual(R.zd.drainVerifyRequests(t0 + 36 * MIN, undefined, dead), [], 'held afresh from 36');
    assert.equal(R.zd.verifyOwedFor(7), 4);
    R.zd.drainVerifyRequests(t0 + 46 * MIN, undefined, dead);
    assert.equal(R.zd.verifyOwedFor(7), 0, 'withdrawn ten minutes after 36');
    assert.equal(withdrawn()[1], '7 info auto-ping: node 7 burst withdrawn unsent — 4 verification probes owed, none sent in 10m; it reads Dead');
    // The last probe of a burst is counted in the singular.
    req(7);
    for (let i = 0; i < 4; i++) R.zd.drainVerifyRequests(t0 + 47 * MIN + i * 30_000);
    assert.equal(R.zd.verifyOwedFor(7), 1);
    R.zd.drainVerifyRequests(t0 + 49 * MIN, undefined, dead);
    R.zd.drainVerifyRequests(t0 + 59 * MIN, undefined, dead);
    assert.equal(withdrawn()[2], '7 info auto-ping: node 7 burst withdrawn unsent — 1 verification probe owed, none sent in 10m; it reads Dead');
    // An rtt-degraded confirmation says what it was.
    req(7, 1);
    R.zd.drainVerifyRequests(t0 + 60 * MIN, undefined, () => 'it is not an auto-ping candidate');
    R.zd.drainVerifyRequests(t0 + 72 * MIN, undefined, () => 'it is off the roster');
    assert.equal(withdrawn()[3], '7 info auto-ping: node 7 confirmation withdrawn unsent — rtt-degraded probe not sent in 12m; it is off the roster');
    // The minutes are the span's, rounded to the nearest: a drain a
    // millisecond past ten minutes reads 10m, one 10.6 minutes in reads 11m
    // (a tick late, or a gate between drains).
    req(7);
    R.zd.drainVerifyRequests(t0 + 80 * MIN, undefined, dead);
    R.zd.drainVerifyRequests(t0 + 90 * MIN + 1, undefined, dead);
    assert.match(withdrawn()[4], /none sent in 10m; it reads Dead$/);
    req(7);
    R.zd.drainVerifyRequests(t0 + 100 * MIN, undefined, dead);
    R.zd.drainVerifyRequests(t0 + 110.6 * MIN, undefined, dead);
    assert.match(withdrawn()[5], /none sent in 11m; it reads Dead$/);
    // A gate longer than the span reads no queue, so it withdraws nothing:
    // a node that can be probed when the gate opens is sent what it owes.
    req(7);
    R.zd.drainVerifyRequests(t0 + 120 * MIN, undefined, dead);
    assert.deepEqual(R.zd.drainVerifyRequests(t0 + 150 * MIN), [{ id: 7, first: true }], 'held through a 30-minute gate, then sent');
    assert.equal(withdrawn().length, 6, 'and not withdrawn');
    R.zd.drainVerifyRequests(t0 + 200 * MIN);
    R.zd.drainVerifyRequests(t0 + 201 * MIN);
    R.zd.drainVerifyRequests(t0 + 202 * MIN);
    R.zd.drainVerifyRequests(t0 + 203 * MIN);
    assert.equal(R.zd.verifyOwedCount(), 0, 'fixture guard: run dry');
    // The post-kill hold alone is not bounded by it (v0.71.0, unchanged).
    req(7);
    for (let i = 0; i < 30; i++) R.zd.drainVerifyRequests(t0 + 210 * MIN + i * MIN, () => true);
    assert.equal(R.zd.verifyOwedFor(7), 5, 'held 29 minutes by the skip alone: still owed');
    assert.equal(R.zd.verifyHeld(7), false, 'and not called held: the hold is the runner\'s skip, not an unprobeable node');
  } finally { R.stop(); }
});

test('an rtt-degraded confirmation withdrawn unsent leaves no cooldown: a new lone slow round trip is asked about at once (v0.82.0 review)', async () => {
  // The cooldown is stamped when the runner TAKES a confirmation (v0.78.0);
  // one withdrawn unsent was never taken, so it must not refuse the next.
  const R = await rerouteZd('zwtui-verify-held-cool-');
  R.zd.setAutoPingSnapshot(runningAutoPing);
  const realNow = Date.now;
  try {
    const priv = R.zd as unknown as { requestVerification: (n: number, p?: number) => boolean;
      requestRttConfirms: (s: Map<number, { t: number; raw: number | null }>, now: number) => void };
    const MIN = 60_000;
    let clock = realNow() + 60 * MIN;
    Date.now = () => clock;
    const t0 = clock;
    priv.requestRttConfirms(new Map([[7, { t: t0, raw: 400 }]]), t0);
    assert.equal(R.zd.verifyOwedCount(), 1, 'fixture guard: one confirmation owed');
    R.zd.drainVerifyRequests(t0, undefined, () => 'it is not ready');
    clock = t0 + 10 * MIN;
    R.zd.drainVerifyRequests(clock, undefined, () => 'it is not ready');
    assert.equal(R.zd.verifyOwedCount(), 0, 'fixture guard: withdrawn by the span');
    assert.ok(R.zd.events().some((e) => /^auto-ping: node 7 confirmation withdrawn unsent — rtt-degraded probe not sent in 10m; it is not ready$/.test(e.text)));
    priv.requestRttConfirms(new Map([[7, { t: clock, raw: 450 }]]), clock);
    assert.deepEqual(R.zd.drainVerifyRequests(clock), [{ id: 7, first: false, confirm: true }], 'asked about at once');
  } finally { Date.now = realNow; R.stop(); }
});

test('a burst held for a node auto-ping does not probe goes when the node\'s LAST open episode closes, on the record; not while another is open, not one the refresh trial\'s open decision may still measure, not a held confirmation, and not one being sent (v0.82.0 review)', async () => {
  const R = await rerouteZd('zwtui-verify-held-close-');
  R.zd.setAutoPingSnapshot(runningAutoPing);
  try {
    const priv = R.zd as unknown as { requestVerification: (n: number, p?: number) => boolean;
      updateEpisodes: (s: unknown[], now: number) => void; outcomes: OutcomeStore };
    const oc = priv.outcomes;
    const W0 = { tx: 100, rx: 100, timeouts: 40, rate: 0.4, samples: 6, freshN: 6, flaps: 0, s2: 0,
      s2Known: 6, routeChanges: 0, routeKnown: 6, rssiMedian: null, rssiN: 0, rttMedian: null, rttN: 0, rateKbpsMin: null };
    const MIN = 60_000;
    const dead = () => 'it reads Dead';
    const closures = () => R.zd.events().filter((e) => e.nodeId === 7 && /closed|withdrawn/.test(e.text)).map((e) => e.text).reverse();
    /** Opens `kinds` on node 7 at t, owes it a burst (or a confirmation) and
     *  drains it at t: held when `held`, one probe handed out when not. */
    const setUp = (t: number, kinds: string[], o: { held?: boolean; confirm?: boolean } = {}) => {
      for (const k of kinds) oc.open(7, k as never, t, W0 as never);
      priv.requestVerification(7, o.confirm ? 1 : undefined);
      R.zd.drainVerifyRequests(t, undefined, o.held === false ? undefined : dead);
    };
    const live = (kind: string, t: number) => [{ nodeId: 7, kind, sinceMs: t, severity: 'warn', subsumedBy: null }];
    // Two open: the rtt-degraded one closes, the return-path one is live.
    let t = Date.now();
    setUp(t, ['rtt-degraded', 'return-path-degraded']);
    priv.updateEpisodes(live('return-path-degraded', t), t);
    priv.updateEpisodes(live('return-path-degraded', t), t + 10 * MIN);
    assert.equal(oc.openEpisodes().length, 1, 'fixture guard: one closed, one open');
    assert.equal(R.zd.verifyOwedFor(7), 5, 'kept: the open episode can still use it');
    // …then the last one closes: withdrawn, right after its closure line.
    priv.updateEpisodes([], t + 10 * MIN + 1);
    priv.updateEpisodes([], t + 20 * MIN + 1);
    assert.equal(oc.openEpisodes().length, 0, 'fixture guard: both closed');
    assert.equal(R.zd.verifyOwedFor(7), 0);
    assert.equal(closures().at(-1), 'auto-ping: node 7 burst withdrawn unsent — 5 verification probes owed, none sent in 20m; its last open episode closed');
    assert.match(closures().at(-2) ?? '', /^return-path-degraded closed /);
    assert.ok(R.logged.includes(closures().at(-1)!), 'and to the add-on log');
    // Not one being sent: a burst handed a probe at its last drain is left to finish.
    t += 30 * MIN;
    setUp(t, ['rtt-degraded'], { held: false });
    assert.equal(R.zd.verifyOwedFor(7), 4, 'fixture guard: one handed out');
    priv.updateEpisodes([], t);
    priv.updateEpisodes([], t + 10 * MIN);
    assert.equal(oc.openEpisodes().length, 0, 'fixture guard: closed');
    assert.equal(R.zd.verifyOwedFor(7), 4, 'a burst being sent is not withdrawn');
    for (let i = 0; i < 4; i++) R.zd.drainVerifyRequests(t + 11 * MIN + i * MIN);
    assert.equal(R.zd.verifyOwedCount(), 0, 'fixture guard: run dry');
    // Not a held rtt-degraded confirmation: it serves no episode, and the
    // detector withdraws it when it stops asking.
    t += 30 * MIN;
    setUp(t, ['rtt-degraded'], { confirm: true });
    priv.updateEpisodes([], t);
    priv.updateEpisodes([], t + 10 * MIN);
    assert.equal(R.zd.verifyOwedCount(), 1, 'a held confirmation stays');
    R.zd.drainVerifyRequests(t + 11 * MIN);
    // Not one the refresh trial's open decision on the node may still measure.
    t += 30 * MIN;
    R.zd.attachRefreshTrial({ tick: () => {}, view: () => ({ open: { nodeId: 7 } }), dropOpen: () => {}, onDead: () => {},
      noteOperatorAction: () => {}, save: () => true } as never, { writeActions: true });
    setUp(t, ['rtt-degraded']);
    priv.updateEpisodes([], t);
    priv.updateEpisodes([], t + 10 * MIN);
    assert.equal(oc.openEpisodes().length, 0, 'fixture guard: closed');
    assert.equal(R.zd.verifyOwedFor(7), 5, 'kept for the trial, bounded by the span');
    assert.equal(closures().filter((l) => /withdrawn/.test(l)).length, 1, 'only the first case withdrew anything');
  } finally { R.stop(); }
});

/* ── v0.82.0 review, round 36 ─────────────────────────────────────────── */

for (const gap of [1, 3]) {
  test(`a replacement back Alive and still being interviewed after ${gap} poll(s) without the id is not judged on the failed device's ladder ping: auto-ping forgets the failed device at its first tick back (v0.82.0 review)`, async () => {
    // Round 36: the ping was judged against the replacement, which had never
    // been pinged ("did NOT answer its probe (1st consecutive miss…)"), and its
    // miss stayed on the replacement's streak.
    const r = await blinkRig();
    try {
      let m = 0;
      for (; r.pings().length === 0 && m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      for (const end = m + gap; m < end; m++) assert.equal((await r.step(m, 'gone')).attempts, 1, 'kept through the gap');
      r.setReady(false);
      assert.deepEqual(await r.step(m, 'alive'), FORGOTTEN);
      assert.deepEqual([r.streak(), r.misses()], [0, []]);
      assert.match(r.apLines().at(-1)!, /^auto-ping: node 7 forgotten — the data layer handed it over as gone \(evicted, replaced or filed/);
      // Its own death, after one Alive tick: its own ping comes first.
      const n = m + 1;
      for (m = n; m <= n + 12; m++) await r.step(m, 'dead');
      assert.deepEqual(r.pings(), ['1', '1'], 'a new ladder');
      assert.deepEqual(r.misses(), ['1st info']);
    } finally { r.done(); }
  });
}

test('auto-ping forgets a given-up node that was ready before a gap and is back not ready, Dead or not; one never ready that is back Dead keeps its give-up (v0.82.0 review)', async () => {
  // Another node object is on the id: a same-product replacement kept the
  // failed device's read revivals and miss streak, so its own outage got no
  // routed read. One never ready reads the same after a plain blink.
  for (const [ready, back, want] of [[true, 'dead', FORGOTTEN], [true, 'alive', FORGOTTEN], [false, 'dead', GAVE_UP], [false, 'alive', FORGOTTEN]] as const) {
    const r = await blinkRig();
    const what = `ready ${ready} before the gap, back ${back}`;
    try {
      r.setReady(ready);
      for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      assert.deepEqual(r.read(), GAVE_UP, what);
      await r.step(60, 'gone');
      r.setReady(false);
      const v = await r.step(61, back);
      assert.deepEqual([v.summons, v.attempts, v.gaveUp], [want.summons, want.attempts, want.gaveUp], what);
      assert.equal(r.streak(), want === GAVE_UP ? 3 : 0, what);
      // The mark is the gap's: a later blink that comes back as it left is one.
      if (want === GAVE_UP) {
        await r.step(62, 'gone');
        assert.deepEqual(await r.step(63, 'dead'), GAVE_UP, what);
      }
    } finally { r.done(); }
  }
});

test('ready before one gap is not ready before the next: a replacement never interviewed, given up on, keeps its give-up through a blink (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    for (let m = 0; m < 6; m++) await r.step(m, 'alive');
    await r.step(6, 'gone');
    r.setReady(false);
    for (let m = 7; m < 80; m++) await r.step(m, m < 12 ? 'alive' : 'dead');
    const up = { ...GAVE_UP, deadSinceMin: 12 };
    assert.deepEqual(r.read(), up);
    await r.step(80, 'gone');
    assert.deepEqual(await r.step(81, 'dead'), up);
  } finally { r.done(); }
});

test('a home-id change whose next roster polls fail leaves no node of the old network with auto-ping: the roster it was drained on, read again, is no newer (v0.82.0 review)', async () => {
  // Round 36: the second tick on that roster cleared the mark that times the
  // id out, and ENGINE kept `#7 … off the roster 89m · DEAD 1.5h`.
  for (const fails of [0, 1, 2]) {
    const r = await blinkRig();
    try {
      for (let m = 0; m < 6; m++) await r.step(m, 'alive');
      homeOverride = HOME + 1;
      await r.step(6, 'dead');            // the first poll with the new home id still lists it
      for (const id of [7, 8]) r.priv.driverListening.set(id, { isListening: true, isFrequentListening: false });
      for (let m = 7; m < 7 + fails; m++) await r.stepFail(m);
      for (let m = 7 + fails; m <= 16 + fails; m++) await r.step(m, 'gone');
      assert.equal(r.ap.snapshot().nodes.some((n) => n.nodeId === 7), false, `${fails} failed polls`);
      assert.doesNotMatch(blinkScreen(r, 'engine', 120).join('\n'), /#7 /);
    } finally { r.done(); }
  }
});

test('the operator\'s removal of a node whose replacement no poll saw arrive is served once: a later roster blink of the replacement keeps its give-up (v0.82.0 review)', async () => {
  // Round 36: the mark outlived the swap, and the replacement's first blink was
  // handed over as a departure: its summons went and its ladder ran again.
  // Round 37: nor was it served when the failed node already read not ready, or
  // the whole interview fell between two polls: `ready` never went false.
  for (const how of ['another device', 'the same product', 'one not ready before', 'one interviewed while the polls failed'] as const) {
    const r = await blinkRig();
    try {
      if (how === 'one not ready before') r.setReady(false);
      for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      r.zd.noteNodeRemoved(7);          // remove_failed_node answered ok
      if (how === 'one interviewed while the polls failed') { /* it reads ready, as the failed node did */ }
      else if (how === 'another device') (r.zd as unknown as { forgetSwappedDevice: (id: number, now: number) => void }).forgetSwappedDevice(7, Date.now());
      else r.setReady(false);           // included on the id again before the next poll
      assert.deepEqual(await r.step(60, 'alive'), FORGOTTEN, how);
      r.setReady(true);
      for (let m = 61; m <= 130; m++) await r.step(m, m <= 70 ? 'alive' : 'dead');
      const up = { ...GAVE_UP, deadSinceMin: 71 };
      assert.deepEqual(r.read(), up, how);
      assert.deepEqual(await r.step(131, 'gone'), up, how);
      assert.deepEqual(await r.step(132, 'dead'), up, how);
    } finally { r.done(); }
  }
  // Another product, Dead since before its first poll: only the registry load
  // that shows the swap can tell, so it serves the mark.
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    r.zd.noteNodeRemoved(7);
    (r.zd as unknown as { forgetSwappedDevice: (id: number, now: number) => void }).forgetSwappedDevice(7, Date.now());
    for (let m = 60; m <= 130; m++) await r.step(m, 'dead');
    const up = { ...GAVE_UP, deadSinceMin: 61 };   // the tick after the one that forgot the old device
    assert.deepEqual(r.read(), up);
    assert.deepEqual(await r.step(131, 'gone'), up);
    assert.deepEqual(await r.step(132, 'dead'), up);
  } finally { r.done(); }
});

test('the recommendation sensor keeps a summons\' date on the engine tick that reads its node alive, until auto-ping\'s next tick ends it (v0.82.0 review)', async () => {
  // The node-down's dwell went on that tick, and the summons fell back to
  // auto-ping's Dead time, half a minute later here; after a hand-over from a
  // quiet-node, later by the quiet-node's whole head start.
  // Round 37: off the roster for an engine tick or more first, the node-down
  // was not among the symptoms shown, and the date moved all the same.
  // Round 38: one engine tick kept it, and production runs six for each of
  // auto-ping's (10 s and 60 s): the date moved from the second.
  for (const gap of [0, 1, 3]) {
    const r = await blinkRig({ runnerLagMs: 30_000 });
    const what = `${gap} minutes off the roster`;
    try {
      for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      const on = r.rec();
      assert.equal(on.state, 'summons', what);
      const m = 60 + gap;
      for (let g = 60; g < m; g++) { await r.step(g, 'gone'); assert.deepEqual(r.rec(), on, what); }
      await r.pollAt(m, 'alive');
      r.priv.runEngine(r.now());
      assert.deepEqual(r.zd.symptoms(), [], 'fixture guard: the node-down ended');
      assert.deepEqual(r.rec(), on, what);
      for (let s = 10; s <= 50; s += 10) {
        await r.pollAt(m + s / 60, 'alive');
        r.priv.runEngine(r.now());
        assert.deepEqual(r.rec(), on, `${what}, ${s} s after`);
      }
      await r.pollAt(m + 55 / 60, 'alive');
      r.ap.tick();
      assert.equal(r.rec().state, 'none', what);
      r.priv.runEngine(r.now() + 5_000);
      assert.equal(r.zd.nodeDownSince(7), null, `${what}: not kept past the summons`);
    } finally { r.done(); }
  }
  // Served with a hand-over's start, it keeps that one, and no other kind's nor
  // one still arming; a home-id change drops it.
  const q = await blinkRig();
  try {
    const own = q.zd as unknown as { symptomState: Map<string, Record<string, unknown>> };
    own.symptomState.set('7:node-down', { since: 5000, handedSince: 2000, lastSeen: 6000, latched: true });
    own.symptomState.set('7:dead-flap', { since: 9000, lastSeen: 9000, latched: true });
    own.symptomState.set('8:node-down', { since: 5000, lastSeen: 6000 });
    await q.step(1, 'alive');
    assert.deepEqual([q.zd.nodeDownSince(7), q.zd.nodeDownSince(8)], [2000, null]);
    homeOverride = HOME + 1;
    await q.pollAt(2, 'gone');
    assert.equal(q.zd.nodeDownSince(7), null);
  } finally { q.done(); }
});

/** A supersedeRig whose node 5 has a `return-path-degraded` episode open since
 *  minute 5, shown until minute 8, its timeouts learned at 2 %. */
async function unjudgedRig() {
  const r = await supersedeRig();
  const inner = r.zd as unknown as { baselines: object; returnedUnready: Map<number, Set<string>>; unjudgedSince: Map<string, unknown> };
  inner.baselines = Object.assign(Object.create(Object.getPrototypeOf(inner.baselines)), inner.baselines, { timeoutNormal: () => ({ rate: 0.02, trials: 500, ready: true, days: 5 }) });
  r.bad.add(5);
  try {
    for (let m = 0; m <= 8; m++) r.tick(m);
    assert.equal(r.episode('5:return-path-degraded')?.confirming, false, 'fixture guard: open');
  } catch (err) { r.done(); throw err; }
  const n5 = r.roster.get(5)!;
  /** Off the roster; back not ready, its replacement being interviewed; ready, its registry load run. */
  const poll = () => { (r.zd as unknown as { lastNodes: NodeSnapshot[] }).lastNodes = [...r.roster.values()]; };
  const leave = () => { r.roster.delete(5); poll(); };
  const back = (ready: boolean, held = !ready) => {
    r.roster.set(5, { ...n5, ready } as NodeSnapshot);
    poll();
    if (held) inner.returnedUnready.set(5, new Set(['5:return-path-degraded'])); else inner.returnedUnready.delete(5);
  };
  const act = (kind: 'ping' | 'healNode', from: number, to: number) => {
    const at = r.T0 + from * 60_000;
    r.zd.noteActionLaunched(kind, 5, 'you', at, true);
    r.zd.noteActionSettled(kind, 5, 'you', at, r.T0 + to * 60_000);
    r.zd.recordActionOutcome(kind, 5, true, undefined, 'you', at, true);
  };
  const closed = () => r.lines().filter((l) => / closed /.test(l));
  const scored = () => r.zd.liveSpan('return-path-degraded')?.scored ?? null;
  return { ...r, inner, leave, back, act, closed, scored };
}

test('an action sent while nothing judges a returned node\'s symptom is not credited with its end: the device on the id may be a replacement (v0.82.0 review)', async () => {
  // Round 36: the held episode was in no confirmation window, the only thing
  // the attribution guard read, so a ping of a healthy replacement closed the
  // failed device's episode "improved after ping (you)" and taught its arm.
  for (const [what, from, to, ready] of [['a ping while it is interviewed', 16, 16, 25], ['a heal that answers after the interview', 16, 27, 25], ['a ping off the roster', 9, 9, 25]] as const) {
    const r = await unjudgedRig();
    try {
      r.leave();
      r.tick(9);
      if (to === 9) r.act('ping', 9, 9);
      r.bad.delete(5);
      for (let m = 10; m <= 50; m++) {
        if (m === 10) r.back(false);
        if (m === ready) r.back(true);
        r.tick(m);
        if (m === to) r.act(to === from ? 'ping' : 'healNode', from, to);
        if (m === 24) assert.equal(r.episode('5:return-path-degraded')?.confirming, false, 'fixture guard: held, not confirming');
      }
      assert.equal(r.closed().length, 1, what);
      assert.doesNotMatch(r.closed()[0], / after /, `${what}: ${r.closed()[0]}`);
      assert.equal(r.zd.efficacyFor('return-path-degraded', from === to ? 'ping' : 'healNode')?.n ?? 0, 0, what);
      assert.equal(r.inner.unjudgedSince.size, 0, 'nothing kept past the close');
    } finally { r.done(); }
  }
  // Control: a symptom the same device still shows after a blink is live, and
  // an action against it is credited as before.
  const r = await unjudgedRig();
  try {
    r.leave();
    r.tick(9);
    r.back(true);
    for (let m = 10; m <= 50; m++) {
      if (m === 31) r.bad.delete(5);
      r.tick(m);
      if (m === 20) r.act('ping', 20, 20);
    }
    assert.equal(r.closed().length, 1);
    assert.match(r.closed()[0], / after ping \(you\)/);
  } finally { r.done(); }
});

test('the span nothing judged is not counted as time the symptom was live: a roster blink or an interview ends it where it was last seen (v0.82.0 review)', async () => {
  // Round 36: a five-minute blink closed `live=14m` for a symptom last seen at
  // nine minutes, in the ≥10m bucket, and an interview of an hour in the last.
  for (const [what, back, ready] of [['a plain roster blink', 14, 14], ['a replacement\'s interview', 12, 75]] as const) {
    const r = await unjudgedRig();
    try {
      r.leave();
      r.bad.delete(5);
      for (let m = 9; m <= ready + 11; m++) {
        if (m === back) r.back(ready === back);
        if (m === ready) r.back(true);
        r.tick(m);
      }
      assert.equal(r.closed().length, 1, what);
      assert.deepEqual(r.scored(), [1, 0, 0, 0], what);
    } finally { r.done(); }
  }
  // Shown again after a blink, it was live through it.
  const r = await unjudgedRig();
  try {
    r.leave();
    for (let m = 9; m <= 11; m++) r.tick(m);
    r.back(true);
    for (let m = 12; m <= 14; m++) r.tick(m);
    r.bad.delete(5);
    for (let m = 15; m <= 26; m++) r.tick(m);
    assert.deepEqual(r.scored(), [0, 1, 0, 0]);
  } finally { r.done(); }
});

test('ENGINE says an open episode whose symptom nothing judges is not judged, and why; one the device on the id shows is live, and one confirming its end reads so (v0.82.0 review)', async () => {
  // Round 36: `degraded — symptom live` for a node off the roster, and for a
  // healthy replacement through its whole interview, beside REMEDY's "No
  // symptoms".
  const r = await unjudgedRig();
  try {
    const row = (cols: number) => rigScreen(r, renderEngine as never, 'engine', cols, 60).split('\n').find((l) => /^ {2}#5 return-path-degraded/.test(l))!
      .replace(/ · open \S+/, ' · open X');
    const rows = (life: string, short: string) => {
      assert.equal(row(120), `  #5 return-path-degraded  ${life} · no action — control arm · open X · fresh=12`);
      assert.match(row(60), new RegExp(`^  #5 return-path-degraded  ${short} · `));
      for (const cols of [60, 80, 100, 120]) assert.ok(row(cols).length <= cols, `${cols}`);
    };
    rows('degraded — symptom live', 'degraded');
    r.leave();
    r.tick(9);
    assert.deepEqual(r.zd.symptoms(), []);
    rows('not judged — node off the roster', 'not judged');
    r.back(false);
    r.tick(10);
    assert.equal(r.shown('return-path-degraded')?.nodeId, 5, 'fixture guard: the device on the id shows it');
    rows('degraded — symptom live', 'degraded');
    r.bad.delete(5);
    r.tick(11);
    rows('not judged — interview unfinished', 'not judged');
    r.back(true, true);
    r.tick(12);
    rows('not judged — node just interviewed', 'not judged');
    r.back(true);
    r.tick(13);
    rows('confirming — symptom absent, scoring', 'confirming');
    assert.equal(r.episode('5:return-path-degraded')?.unjudged, undefined);
  } finally { r.done(); }
});

test('a Start fresh answer and a home-id change forget what no detector judged with the episodes they discard (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    const own = r.zd as unknown as { unjudgedSince: Map<string, unknown>; readyAtLoss: Set<number>; pendingIdentity: () => unknown; outcomes: { resolveIdentity: (c: string) => boolean };
      baselines: unknown; historyStore: unknown; resolveIdentityDecision: (c: string) => boolean };
    await r.step(0, 'alive');
    await r.step(1, 'gone');
    assert.deepEqual([...own.readyAtLoss], [7]);
    own.unjudgedSince.set('7:rtt-degraded', 1);
    homeOverride = HOME + 1;
    await r.pollAt(2, 'gone');
    assert.deepEqual([own.unjudgedSince.size, own.readyAtLoss.size], [0, 0]);
    own.unjudgedSince.set('7:rtt-degraded', 1);
    own.pendingIdentity = () => ({});
    own.outcomes.resolveIdentity = () => true;
    own.baselines = null;
    own.historyStore = null;
    own.resolveIdentityDecision('keep');
    assert.equal(own.unjudgedSince.size, 1, 'keep: the episodes stay');
    own.resolveIdentityDecision('fresh');
    assert.equal(own.unjudgedSince.size, 0);
  } finally { r.done(); }
});

test('a quiet-node of the device that left is handed to the node-down of the device back on its id, on the tick that is raised, and logged so (v0.82.0 review)', async () => {
  // The held key is reported on the tick of its hand-over, as on any judged
  // one: without that, the quiet-node's episode stayed open for ever.
  const r = await supersedeRig();
  try {
    const silent = r.T0 - 7 * 3_600_000;
    const n7 = { ...r.roster.get(7)!, stats: r.link([], silent) } as NodeSnapshot;
    r.roster.set(7, n7);
    for (let m = 0; m <= 6; m++) r.tick(m);
    assert.deepEqual(r.lines(), ['7 onset quiet-node'], 'fixture guard');
    r.roster.delete(7);
    r.tick(7);
    (r.zd as unknown as { returnedUnready: Map<number, Set<string>> }).returnedUnready.set(7, new Set(['7:quiet-node']));
    r.roster.set(7, { ...n7, ready: false, status: NodeStatus.Dead } as NodeSnapshot);
    for (let m = 8; m <= 40; m++) r.tick(m);
    assert.deepEqual(r.lines().slice(1, 3), ['7 onset node-down', '7 quiet-node handed to node-down — the problem did not end']);
    assert.equal(r.episode('7:quiet-node'), undefined, 'and its episode closed after its window');
  } finally { r.done(); }
});

test('ENGINE calls an empty ledger the healthy steady state only while no symptom is shown (v0.82.0 review)', async () => {
  // A kind that opens no episode (node-down, missed-replies…) stood on REMEDY
  // beside "Nothing is being measured (this is the healthy steady state)".
  const r = await supersedeRig();
  try {
    const row = (cols: number) => rigScreen(r, renderEngine as never, 'engine', cols, 60).split('\n').find((l) => /○ no open episodes/.test(l));
    r.tick(0);
    assert.match(row(80)!, /healthy steady state/);
    r.roster.set(7, { ...r.roster.get(7)!, status: NodeStatus.Dead } as NodeSnapshot);
    for (let m = 1; m <= 7; m++) r.tick(m);
    assert.equal(r.haState(), '1 node-down');
    assert.deepEqual(r.zd.openEpisodes(), []);
    assert.deepEqual([40, 60, 80, 120].map((cols) => row(cols)), ['  ○ no open episodes — see REMEDY.', ...Array.from({ length: 3 }, () => '  ○ no open episodes — no live symptom has one; see REMEDY.')]);
  } finally { r.done(); }
});

/* ── v0.82.0 review, round 37 ─────────────────────────────────────────── */

test('an s2-desync held through a dark log lane when its node leaves the roster is not judged: its row says so and an action sent then is not credited (v0.82.0 review)', async () => {
  // Its flag stays as the last judged tick left it, so the episode counted as
  // live off the roster and through a replacement's interview.
  const r = await supersedeRig();
  try {
    const own = r.zd as unknown as { evidenceStore: { forNode: (id: number) => EvidenceSample[] }; unjudgedSince: Map<string, number> };
    const all = own.evidenceStore.forNode;
    // Resyncs to minute 16, the lane dark in minutes 6 to 13.
    own.evidenceStore.forNode = (id) => all(id).map((s) => {
      const m = (s.t - r.T0) / 60_000;
      return { ...s, dS2Resync: id !== 5 ? 0 : m >= 6 && m <= 13 ? null : m <= 16 ? 3 : 0 } as unknown as EvidenceSample;
    });
    const row = () => rigScreen(r, renderEngine as never, 'engine', 120, 60).split('\n').find((l) => /^ {2}#5 s2-desync/.test(l)) ?? '';
    for (let m = 0; m <= 16; m++) r.tick(m);
    assert.ok(r.episode('5:s2-desync'), 'fixture guard: open');
    assert.match(row(), /degraded — symptom live/);
    const n5 = r.roster.get(5)!;
    r.roster.delete(5);
    r.tick(17);
    r.tick(18);
    assert.equal((r.zd as unknown as { symptomState: Map<string, { held?: boolean }> }).symptomState.get('5:s2-desync')?.held, true, 'fixture guard: still flagged held');
    assert.equal(own.unjudgedSince.get('5:s2-desync'), r.T0 + 17 * 60_000);
    assert.match(row(), /not judged — node off the roster/);
    const at = r.T0 + 18 * 60_000;
    r.zd.noteActionLaunched('ping', 5, 'you', at, true);
    r.zd.noteActionSettled('ping', 5, 'you', at, at);
    r.zd.recordActionOutcome('ping', 5, true, undefined, 'you', at, true);
    r.roster.set(5, n5);
    for (let m = 19; m <= 70; m++) r.tick(m);
    const closed = r.lines().filter((l) => /^5 s2-desync closed /.test(l));
    assert.equal(closed.length, 1, r.lines().join('\n'));
    assert.doesNotMatch(closed[0], / after ping/);
    assert.equal(r.zd.efficacyFor('s2-desync', 'ping')?.n ?? 0, 0);
  } finally { r.done(); }
});

test('an episode that began on one device and ends on another feeds neither arm: the poll that reads the id back not ready marks every one open on it confounded (v0.82.0 review)', async () => {
  // Which returns are another node object's: auto-ping's hand-over rule.
  const cases = [
    { ready: true, gap: true, backReady: false, back: 'alive', marked: true },
    { ready: true, gap: true, backReady: false, back: 'dead', marked: true },
    { ready: false, gap: true, backReady: false, back: 'alive', marked: true },
    { ready: false, gap: true, backReady: false, back: 'dead', marked: false },  // may be the same one, never interviewed
    { ready: true, gap: true, backReady: true, back: 'alive', marked: false },   // a plain blink
    { ready: true, gap: false, backReady: false, back: 'alive', marked: false }, // a re-interview
  ] as const;
  for (const c of cases) {
    const r = await blinkRig();
    try {
      const oc = (r.zd as unknown as { outcomes: { open: (id: number | null, kind: string, now: number, before: unknown) => unknown } }).outcomes;
      r.setReady(c.ready);
      await r.pollAt(0, 'alive');
      for (const [id, kind] of [[7, 'dead-flap'], [7, 'return-path-degraded'], [8, 'dead-flap']] as const) oc.open(id, kind, r.now(), null);
      if (c.gap) await r.pollAt(1, 'gone');
      r.setReady(c.backReady);
      await r.pollAt(2, c.back);
      const open = r.zd.openEpisodes()!;
      const marks = open.filter((e) => e.confounded === true).map((e) => `${e.nodeId}:${e.kind}`).sort();
      assert.deepEqual(marks, c.marked ? ['7:dead-flap', '7:return-path-degraded'] : [], JSON.stringify(c));
      assert.equal(open.length, 3);
    } finally { r.done(); }
  }
});

test('through the real evidence store: a ping of a healthy replacement, the failed device\'s last flaps still in the window, is not credited with ending its dead-flap, nor is it booked as a self-heal; the same after a plain blink is (v0.82.0 review)', async () => {
  // Round 37: the detectors read the id's ring, so the symptom was shown on the
  // replacement for some minutes and nothing was "not judged".
  const run = async (o: { replaced: boolean; ping: boolean }) => {
    const r = await blinkRig();
    try {
      const own = r.zd as unknown as { statsByNode: Map<number, unknown>; sampleEvidence: () => void };
      let tx = 100;
      const go = async (m: number, s: 'alive' | 'dead' | 'gone') => {
        await r.step(m, s);
        if (s !== 'gone') {
          tx += 5;
          own.statsByNode.set(7, { rtt: 30, rssi: -60, lwr: null, nlwr: null, commandsTX: tx, commandsRX: tx, commandsDroppedTX: 0, commandsDroppedRX: 0, timeoutResponse: 0, lastSeen: r.now() });
        }
        own.sampleEvidence();
      };
      for (let m = 0; m < 16; m++) await go(m, m % 2 === 0 ? 'alive' : 'dead');
      assert.ok(r.zd.openEpisodes()?.some((e) => e.nodeId === 7 && e.kind === 'dead-flap'), 'fixture guard: open');
      await go(16, 'gone');
      if (o.replaced) r.setReady(false);
      let shown = 0;
      for (let m = 17; m <= 45; m++) {
        if (m === 30) r.setReady(true);
        await go(m, 'alive');
        if (r.zd.symptoms().some((s) => s.nodeId === 7 && s.kind === 'dead-flap')) shown++;
        if (m === 18 && o.ping) {
          const at = r.now();
          r.zd.noteActionLaunched('ping', 7, 'you', at, true);
          r.zd.noteActionSettled('ping', 7, 'you', at, at);
          r.zd.recordActionOutcome('ping', 7, true, undefined, 'you', at, true);
        }
      }
      assert.ok(shown > 1, 'fixture guard: still shown from the last flaps');
      const closed = r.zd.events().filter((e) => e.nodeId === 7 && /^dead-flap closed /.test(e.text)).map((e) => e.text);
      assert.equal(closed.length, 1);
      return { line: closed[0].replace(/^(dead-flap closed \S+).*?( \(confounded\))?( after ping \(you\)| \(no action\)).*$/, '$1$2$3'),
        ping: Math.round(r.zd.efficacyFor('dead-flap', 'ping')?.n ?? 0), control: Math.round(r.zd.controlArm('dead-flap')?.n ?? 0), confounded: r.zd.confoundedCount('dead-flap'), scored: r.zd.liveSpan('dead-flap')?.scored ?? null };
    } finally { r.done(); }
  };
  const none = { ping: 0, control: 0, confounded: 1, scored: [0, 0, 0, 0] };
  assert.deepEqual(await run({ replaced: true, ping: true }), { line: 'dead-flap closed improved (confounded) after ping (you)', ...none });
  assert.deepEqual(await run({ replaced: true, ping: false }), { line: 'dead-flap closed improved (confounded) (no action)', ...none });
  const ping = await run({ replaced: false, ping: true });
  assert.deepEqual([ping.line, ping.ping, ping.control, ping.confounded], ['dead-flap closed improved after ping (you)', 1, 0, 0]);
  const self = await run({ replaced: false, ping: false });
  assert.deepEqual([self.line, self.ping, self.control, self.confounded], ['dead-flap closed improved (no action)', 0, 1, 0]);
});

test('ENGINE does not call an empty ledger healthy while auto-ping holds a summons for a node off the roster (v0.82.0 review)', async () => {
  // Round 37: `GAVE UP — needs a human · off the roster` stood above "nothing
  // being measured (the healthy steady state)", the node's node-down not shown.
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    const rows = (d: DataProvider) => [40, 60, 80, 120].map((cols) => blinkScreen({ ...r, d }, 'engine', cols).find((l) => /○ no open episodes/.test(l)));
    const plain = ['  ○ no open episodes — see REMEDY.', '  ○ no open episodes — see REMEDY.', '  ○ no open episodes — see REMEDY.', '  ○ no open episodes — see REMEDY.'];
    await r.step(60, 'gone');
    assert.deepEqual(r.zd.symptoms(), [], 'fixture guard');
    assert.ok(blinkScreen(r, 'engine', 120).some((l) => /GAVE UP — needs a human/.test(l)));
    assert.deepEqual(rows(r.d), plain);
    // The other give-up, on launches that never left, is one too, and so is a
    // kept outage auto-ping still works: the Log holds its node-down open, and
    // REMEDY lists it. The summons alone is enough, and so is the open Log.
    const as = (over: object) => ({ ...r.d, autoPingState: () => { const s = r.d.autoPingState()!; return { ...s, nodes: s.nodes.map((n) => ({ ...n, gaveUp: false, ...over })) }; } }) as DataProvider;
    assert.deepEqual(rows(as({ launchGaveUp: true })), plain);
    assert.deepEqual(rows(as({})), plain);
    assert.match(blinkScreen({ ...r, d: as({}) }, 'remedy', 80).join('\n'), /◷ No symptom is shown, but 1 has not been seen to end:\n\n {4}#7 Node Seven — node-down \(off the roster\)/);
    const shut = (d: DataProvider): DataProvider => ({ ...d, unshownSymptoms: () => [] });
    assert.deepEqual(rows(shut(r.d)), plain);
    assert.deepEqual(rows(shut(as({ launchGaveUp: true }))), plain);
    assert.match(rows(shut(as({})))[2]!, /healthy steady state/);
  } finally { r.done(); }
});

/* ── v0.82.0 review, round 38 ─────────────────────────────────────────── */

test('a summons keeps the date it was served with on every engine tick until auto-ping drops it: a hand-over\'s start, a give-up on launches that never left, and through the eviction (v0.82.0 review)', async () => {
  // At 10 s and 60 s the hand-over's start was lost from the second engine
  // tick, and an evicted node's from the first: `since` moved by hours.
  for (const [what, handed, unsent, evict] of [['a hand-over', true, false, false], ['a launch give-up', true, true, false], ['an eviction', true, false, true], ['an eviction, no hand-over', false, false, true]] as const) {
    const r = await blinkRig({ runnerLagMs: 30_000 });
    try {
      for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      const e = (r.zd as unknown as { symptomState: Map<string, { since: number; handedSince?: number }> }).symptomState.get('7:node-down')!;
      if (handed) e.handedSince = r.T0 - 3 * 3_600_000;
      if (unsent) r.zd.setAutoPingSnapshot(() => { const s = r.ap.snapshot(); return { ...s, nodes: s.nodes.map((n) => ({ ...n, gaveUp: false, launchGaveUp: n.gaveUp })) }; });
      r.priv.runEngine(r.now());
      const want = new Date(e.handedSince ?? e.since).toISOString();
      const served = () => { const { state, since } = r.rec(); return [state, since]; };
      assert.deepEqual(served(), ['summons', want], `${what}: fixture guard`);
      let m = 60;
      if (evict) { for (; m < 65; m++) await r.step(m, 'gone'); }
      for (let s = 10; s <= 50; s += 10) {
        await r.pollAt(m + s / 60, evict ? 'gone' : 'alive');
        r.priv.runEngine(r.now());
        assert.deepEqual(served(), ['summons', want], `${what}, ${s} s after`);
      }
      assert.equal(r.evicted(), evict, `${what}: fixture guard`);
      r.ap.tick();
      assert.equal(r.rec().state, 'none', what);
    } finally { r.done(); }
  }
  // A node-down raised again while the summons of the last one stands is dated
  // from its own dwell, from the tick that raises it.
  const q = await blinkRig();
  try {
    const own = q.zd as unknown as { symptomState: Map<string, Record<string, unknown>>; endedDownSince: Map<number, number> };
    own.endedDownSince.set(7, 2000);
    assert.equal(q.zd.nodeDownSince(7), 2000);
    own.symptomState.set('7:node-down', { since: 5000, lastSeen: 6000 });
    assert.equal(q.zd.nodeDownSince(7), 2000, 'still arming');
    own.symptomState.set('7:node-down', { since: 5000, lastSeen: 6000, latched: true });
    assert.equal(q.zd.nodeDownSince(7), 5000);
  } finally { q.done(); }
});

/** A blink rig's minute over the real evidence store: node 7 on the roster
 *  sends and has answered five frames more. */
const feeding = (r: Awaited<ReturnType<typeof blinkRig>>) => {
  const own = r.zd as unknown as { statsByNode: Map<number, unknown>; sampleEvidence: () => void };
  let tx = 100;
  return async (m: number, reads: SevenReads): Promise<void> => {
    await r.step(m, reads);
    if (reads !== 'gone') {
      tx += 5;
      own.statsByNode.set(7, { rtt: 30, rssi: -60, lwr: null, nlwr: null, commandsTX: tx, commandsRX: tx, commandsDroppedTX: 0, commandsDroppedRX: 0, timeoutResponse: 0, lastSeen: r.now() });
    }
    own.sampleEvidence();
  };
};

/** Node 7 in a blink rig over the real evidence store. `reads` is what each minute's poll finds; it comes back
 *  from its gap not ready unless `same`, and is ready 14 minutes on. With
 *  `ping`, it is pinged a minute after its dead-flap episode opened. Returns
 *  the episode's marks as it opened, and how it closed. */
async function flapRun(o: { reads: (m: number) => SevenReads; gapAt: number; same?: boolean; ping?: boolean; gapWhenConfirming?: boolean }) {
  const r = await blinkRig();
  try {
    const go = feeding(r);
    const ep = () => r.zd.openEpisodes()?.find((e) => e.nodeId === 7 && e.kind === 'dead-flap');
    let gap = o.gapWhenConfirming ? Infinity : o.gapAt;
    let opened: { m: number; confounded: boolean } | null = null;
    let pinged = false;
    for (let m = 0; m <= 60; m++) {
      if (gap === Infinity && ep()?.confirming) gap = m;
      if (m === gap + 1 && !o.same) r.setReady(false);
      if (m === gap + 15) r.setReady(true);
      await go(m, m === gap ? 'gone' : o.reads(m));
      const now = ep();
      if (now && opened == null) opened = { m, confounded: now.confounded === true };
      if (o.ping && !pinged && opened != null && m > opened.m) {
        pinged = true;
        const at = r.now();
        r.zd.noteActionLaunched('ping', 7, 'you', at, true);
        r.zd.noteActionSettled('ping', 7, 'you', at, at);
        r.zd.recordActionOutcome('ping', 7, true, undefined, 'you', at, true);
      }
    }
    const closed = r.zd.events().filter((e) => e.nodeId === 7 && /^dead-flap closed /.test(e.text)).map((e) => e.text);
    assert.equal(closed.length, 1, 'fixture guard: one episode');
    return { opened: opened!, gap, line: closed[0].replace(/^(dead-flap closed \S+).*?( \(confounded\))?( after ping \(you\)| \(no action\)).*$/, '$1$2$3'),
      arms: [r.zd.efficacyFor('dead-flap', 'ping')?.n ?? 0, r.zd.controlArm('dead-flap')?.n ?? 0].map(Math.round), confounded: r.zd.confoundedCount('dead-flap') };
  } finally { r.done(); }
}

test('an episode that opens on the replacement from the failed device\'s flaps feeds neither arm either, nor does one the gap found in its confirmation window (v0.82.0 review)', async () => {
  // Round 38: only the episodes open at the return were marked. A breach the
  // failed device began matures on the replacement a tick or more after it.
  const flap = (m: number): SevenReads => (m % 2 === 0 ? 'alive' : 'dead');
  for (const ping of [true, false]) {
    const line = `dead-flap closed improved (confounded)${ping ? ' after ping (you)' : ' (no action)'}`;
    for (const gapAt of [4, 6, 8]) {
      const got = await flapRun({ reads: (m) => (m < gapAt ? flap(m) : 'alive'), gapAt, ping });
      assert.ok(got.opened.m > gapAt, `gap at ${gapAt}: fixture guard, opened at ${got.opened.m}`);
      assert.deepEqual([got.line, got.arms, got.confounded], [line, [0, 0], 1], `gap at ${gapAt}, ${ping ? 'pinged' : 'left alone'}`);
      // Control: the same device back from the same blink.
      const same = await flapRun({ reads: (m) => (m < gapAt ? flap(m) : 'alive'), gapAt, ping, same: true });
      assert.deepEqual([same.line, same.arms, same.confounded], [line.replace(' (confounded)', ''), ping ? [1, 0] : [0, 1], 0], `the same device, gap at ${gapAt}`);
    }
  }
  // The breach starts at the return itself: two deaths before the gap, the
  // third crossing the replacement's first Alive reading.
  const late = await flapRun({ reads: (m) => (m >= 1 && m <= 8 || m === 10 ? 'dead' : 'alive'), gapAt: 11 });
  assert.ok(late.opened.m >= 16, `fixture guard: opened at ${late.opened.m}`);
  assert.deepEqual([late.line, late.arms, late.confounded], ['dead-flap closed improved (confounded) (no action)', [0, 0], 1]);
  // The symptom ended on the failed device; half the window that scores it is
  // the replacement's.
  const confirming = await flapRun({ reads: (m) => (m < 16 ? flap(m) : 'alive'), gapAt: 0, gapWhenConfirming: true });
  assert.ok(confirming.gap > 16 && confirming.gap < 60, `fixture guard: the gap at ${confirming.gap}`);
  assert.deepEqual([confirming.line, confirming.arms, confirming.confounded], ['dead-flap closed improved (confounded) (no action)', [0, 0], 1]);
});

test('a breach is a failed device\'s for the longest window a detector reads after another device came on the id, and no longer; an eviction, a device swap and a home-id change end it (v0.82.0 review)', async () => {
  // dead-flap shown at its fifth minute: the open is judged on the dwell's
  // start, not on the tick it opens.
  const flapping = async (r: Awaited<ReturnType<typeof blinkRig>>, from: number) => {
    const own = r.zd as unknown as { symptomState: Map<string, { since: number }> };
    const go = feeding(r);
    for (let m = from; m < from + 20; m++) {
      await go(m, m % 2 === 0 ? 'alive' : 'dead');
      const e = r.zd.openEpisodes()?.find((x) => x.nodeId === 7 && x.kind === 'dead-flap');
      if (e) return { since: (own.symptomState.get('7:dead-flap')!.since - r.T0) / 60_000, confounded: e.confounded === true };
    }
    assert.fail('fixture guard: no episode');
  };
  for (const [ago, marked] of [[30, true], [31, false]] as const) {
    const first = await blinkRig();
    let since = 0;
    try { await first.step(0, 'alive'); since = (await flapping(first, 1)).since; } finally { first.done(); }
    const r = await blinkRig();
    try {
      await r.step(0, 'alive');
      (r.zd as unknown as { otherDeviceAt: Map<number, number> }).otherDeviceAt.set(7, r.T0 + (since - ago) * 60_000);
      (r.zd as unknown as { otherDeviceAt: Map<number, number> }).otherDeviceAt.set(8, r.T0 + since * 60_000);
      assert.deepEqual(await flapping(r, 1), { since, confounded: marked }, `${ago} minutes`);
    } finally { r.done(); }
  }
  for (const how of ['an eviction', 'a device swap', 'a home-id change'] as const) {
    const r = await blinkRig();
    try {
      const own = r.zd as unknown as { otherDeviceAt: Map<number, number>; forgetSwappedDevice: (id: number, now: number) => void };
      await r.step(0, 'alive');
      await r.step(1, 'gone');
      r.setReady(false);
      await r.step(2, 'alive');
      assert.deepEqual([...own.otherDeviceAt], [[7, r.T0 + 2 * 60_000]], `${how}: fixture guard`);
      let m = 3;
      if (how === 'a device swap') own.forgetSwappedDevice(7, r.now());
      else if (how === 'an eviction') { for (; m <= 9; m++) await r.step(m, 'gone'); assert.equal(r.evicted(), true); r.relisten(); }
      else { homeOverride = HOME + 1; await r.pollAt(m, 'gone'); }
      assert.equal(own.otherDeviceAt.size, 0, how);
      if (how === 'a home-id change') continue;
      r.setReady(true);
      if (m % 2 === 1) m++;
      assert.equal((await flapping(r, m)).confounded, false, `${how}: the device on the id now is judged on its own flaps`);
    } finally { r.done(); }
  }
});

test('the operator\'s removal makes the id another device\'s: the episodes open on it feed neither arm, whether or not a poll saw the gap (v0.82.0 review)', async () => {
  // The failed device's episode was scored on the replacement's health where no
  // poll saw the gap, and where the failed one had never been interviewed.
  for (const [what, ready, gap, back, marked] of [
    ['no poll saw the gap', true, false, 'alive', true],
    ['no poll saw the gap: Unknown', true, false, 'unknown', true],
    ['a poll that still lists the failed node', true, false, 'dead', false],
    ['never interviewed, back Dead', false, true, 'dead', true],
  ] as const) {
    const r = await blinkRig();
    try {
      const oc = (r.zd as unknown as { outcomes: { open: (id: number | null, kind: string, now: number, before: unknown) => unknown } }).outcomes;
      r.setReady(ready);
      await r.pollAt(0, 'dead');
      for (const id of [7, 8]) oc.open(id, 'dead-flap', r.now(), null);
      r.zd.noteNodeRemoved(7);
      if (gap) await r.pollAt(1, 'gone');
      await r.pollAt(2, back);
      assert.deepEqual(r.zd.openEpisodes()!.filter((e) => e.confounded === true).map((e) => e.nodeId), marked ? [7] : [], what);
      assert.equal((r.zd as unknown as { otherDeviceAt: Map<number, number> }).otherDeviceAt.has(7), marked, what);
    } finally { r.done(); }
  }
});

test('a removal is served by the first poll that reads the id anything but Dead, an Unknown or Asleep one included, and never twice (v0.82.0 review)', async () => {
  const up = { ...GAVE_UP };
  for (const first of ['unknown', 'asleep'] as const) {
    const r = await blinkRig();
    try {
      for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      r.zd.noteNodeRemoved(7);
      await r.step(60, first);
      for (let m = 61; m <= 130; m++) await r.step(m, 'dead');
      const had = { ...up, deadSinceMin: r.read().deadSinceMin };
      assert.deepEqual(r.read(), had, `${first}: fixture guard, given up again`);
      assert.deepEqual(await r.step(131, 'gone'), had, first);
      assert.deepEqual(await r.step(132, 'dead'), had, first);
    } finally { r.done(); }
  }
  // The next device on the id is Dead at every poll, so nothing but the first
  // miss can serve the mark: served again, or noted once the node was evicted,
  // it made a departure of that device's first blink.
  for (const [what, before] of [['noted before the first poll without the node', true], ['noted after the eviction', false]] as const) {
    const r = await blinkRig();
    try {
      for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      if (before) r.zd.noteNodeRemoved(7);
      const back = before ? 63 : 68;
      for (let m = 60; m < back; m++) await r.step(m, 'gone');
      if (!before) { assert.equal(r.evicted(), true); r.zd.noteNodeRemoved(7); r.relisten(); }
      for (let m = back; m <= 135; m++) await r.step(m, 'dead');
      const had = { ...up, deadSinceMin: r.read().deadSinceMin };
      assert.deepEqual(r.read(), had, `${what}: fixture guard, given up again`);
      assert.deepEqual(await r.step(136, 'gone'), had, what);
      assert.deepEqual(await r.step(137, 'dead'), had, what);
    } finally { r.done(); }
  }
});

test('an action sent once the symptom has already gone is not credited with its end: the engine tells the ledger which episodes are confirming (v0.82.0 review)', async () => {
  const r = await unjudgedRig();
  try {
    let sent = false;
    for (let m = 9; m <= 60; m++) {
      if (m === 12) r.bad.delete(5);
      r.tick(m);
      if (!sent && r.episode('5:return-path-degraded')?.confirming) { r.act('ping', m, m); sent = true; }
    }
    assert.equal(sent, true, 'fixture guard');
    assert.equal(r.closed().length, 1);
    assert.match(r.closed()[0], /\(confounded\) \(no action\)/);
    assert.equal(r.zd.efficacyFor('return-path-degraded', 'ping')?.n ?? 0, 0);
  } finally { r.done(); }
});

test('ENGINE says a kept row is off the roster at 80 columns when auto-ping has filed its node as talking too (v0.82.0 review)', async () => {
  // The stale-flag bit of a node heard just before it died came first, and the
  // reason for the row fell into the `+N` count under a header that read `dead 0`.
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    for (const m of [60, 61, 62, 63]) await r.step(m, 'gone');
    const d = { ...r.d, autoPingState: () => { const s = r.d.autoPingState()!; return { ...s, nodes: s.nodes.map((n) => ({ ...n, talkingWhileDead: true })) }; } } as DataProvider;
    const row = (cols: number) => blinkScreen({ ...r, d }, 'engine', cols).find((l) => /^ {2}#7 /.test(l));
    assert.equal(row(80), '  #7 Node Seven  GAVE UP — needs a human · off the roster 3m · +4');
    assert.equal(row(120), '  #7 Node Seven  GAVE UP — needs a human · off the roster 3m · reads Dead but TALKING — stale flag · DEAD 57m · +2');
  } finally { r.done(); }
});

/* ── v0.82.0 review, round 39 ─────────────────────────────────────────── */

test('a second replacement on the same id dates the id anew: an episode that opens on it from the first one\'s flaps feeds neither arm (v0.82.0 review)', async () => {
  // A replacement by the same product shows no swap, so the first one's date
  // stands for the run; kept over the second's, it judged the second on it.
  const r = await blinkRig();
  try {
    const own = r.zd as unknown as { otherDeviceAt: Map<number, number>; symptomState: Map<string, { since: number }> };
    const go = feeding(r);
    let opened: { m: number; since: number; confounded: boolean } | null = null;
    for (let m = 0; m <= 110; m++) {
      if (m === 2 || m === 53) r.setReady(false);
      if (m === 3 || m === 60) r.setReady(true);
      await go(m, m === 1 || m === 52 ? 'gone' : m >= 48 && m < 52 && m % 2 === 0 ? 'dead' : 'alive');
      if (m === 47) assert.deepEqual([own.otherDeviceAt.get(7), r.zd.openEpisodes()!.length], [r.T0 + 2 * 60_000, 0], 'fixture guard: the first replacement');
      const e = r.zd.openEpisodes()!.find((x) => x.nodeId === 7 && x.kind === 'dead-flap');
      if (e && opened == null) opened = { m, since: (own.symptomState.get('7:dead-flap')!.since - r.T0) / 60_000, confounded: e.confounded === true };
    }
    assert.equal(own.otherDeviceAt.get(7), r.T0 + 53 * 60_000);
    assert.ok(opened != null && opened.m > 53 && opened.since > 32, `fixture guard: past the first's window, ${JSON.stringify(opened)}`);
    assert.equal(opened.confounded, true);
    assert.equal(r.zd.controlArm('dead-flap')?.n ?? 0, 0);
  } finally { r.done(); }
});

test('a kept summons names its node as the roster last did when Home Assistant no longer lists the device, and by the registry when it does (v0.82.0 review)', async () => {
  // Home Assistant deletes the device of a node excluded there, and any
  // registry load inside the eviction dwell (a node joining, a reconnect)
  // turned the name into "Node 7" on the sensor and both screens.
  for (const [what, listed, name] of [['a node joins', false, 'Node Seven'], ['a reconnect', false, 'Node Seven'], ['renamed meanwhile', true, 'Hall Seven']] as const) {
    const r = await blinkRig();
    try {
      for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      await r.step(60, 'gone');
      assert.deepEqual([r.rec().state, r.rec().node_name], ['summons', 'Node Seven'], `${what}: fixture guard`);
      const dev = (id: string, node: number, as: string) => ({ id, identifiers: [['zwave_js', `${HOME}-${node}`]], name: as, manufacturer: 'T', model: 'M', area_id: null });
      deviceRegistry = [...(listed ? [dev(DEV_ID, 7, 'Hall Seven')] : []), dev('dev-9', 9, 'New Nine')];
      const own = r.zd as unknown as { deviceByNodeId: Map<number, { name: string }> };
      if (what === 'a node joins') r.joinNine(); else r.ha.fireReady();
      await r.step(61, 'gone');
      await waitFor(() => own.deviceByNodeId.get(9)?.name === 'New Nine');
      assert.equal(own.deviceByNodeId.has(7), listed, `${what}: fixture guard`);
      for (let m = 62; m < 65; m++) {
        await r.step(m, 'gone');
        assert.deepEqual([r.rec().state, r.rec().node_name], ['summons', name], `${what}, minute ${m}`);
        assert.ok(blinkScreen(r, 'engine').some((l) => l.startsWith(`  #7 ${name}  GAVE UP`)), what);
        assert.ok(blinkScreen(r, 'remedy').some((l) => l.startsWith(`    #7 ${name} — off the roster`)), what);
      }
      for (let m = 65; m < 75 && !r.evicted(); m++) await r.step(m, 'gone');
      assert.equal(r.evicted(), true, `${what}: fixture guard`);
      assert.equal(r.zd.nodeName(7), null, `${what}: gone with the node`);
    } finally { r.done(); }
  }
  // An earlier replacement left an orphan on the id: with the node's own device
  // deleted it takes the id's slot in the registry, and its name was served.
  const dev = (id: string, as: string, ...ids: string[]) => ({ id, identifiers: ids.map((x) => ['zwave_js', x]), name: as, manufacturer: 'T', model: 'M', area_id: null });
  const orphan = dev('dev-old', 'Old Lamp', `${HOME}-7-1:2:3`);
  const nine = dev('dev-9', 'New Nine', `${HOME}-9`);
  const own7 = (as: string) => dev(DEV_ID, as, `${HOME}-7`, `${HOME}-7-9:9:9`);
  for (const [what, before, after, name] of [
    ['excluded beside an orphan', [orphan, own7('Hall Plug')], [orphan, nine], 'Hall Plug'],
    ['excluded beside an orphan listed last', [own7('Hall Plug'), orphan], [nine, orphan], 'Hall Plug'],
    ['renamed beside an orphan', [orphan, own7('Hall Plug')], [orphan, own7('Hall Seven'), nine], 'Hall Seven'],
  ] as const) {
    deviceRegistry = [...before];
    const q = await blinkRig();
    try {
      const own = q.zd as unknown as { deviceByNodeId: Map<number, { name: string }> };
      for (let m = 0; m < 60; m++) await q.step(m, m < 6 ? 'alive' : 'dead');
      await q.step(60, 'gone');
      assert.deepEqual([q.rec().state, q.rec().node_name], ['summons', 'Hall Plug'], `${what}: fixture guard`);
      deviceRegistry = [...after];
      q.joinNine();
      await q.step(61, 'gone');
      await waitFor(() => own.deviceByNodeId.get(9)?.name === 'New Nine');
      assert.equal(own.deviceByNodeId.get(7)?.name, name === 'Hall Plug' ? 'Old Lamp' : name, `${what}: fixture guard`);
      await q.step(62, 'gone');
      assert.deepEqual([q.rec().state, q.rec().node_name], ['summons', name], what);
    } finally { q.done(); }
  }
  // Renamed while on the roster, then excluded: the last name, not the first.
  const s = await blinkRig();
  try {
    const own = s.zd as unknown as { deviceByNodeId: Map<number, { name: string }> };
    for (let m = 0; m < 60; m++) await s.step(m, m < 6 ? 'alive' : 'dead');
    deviceRegistry = [own7('Hall Seven')];
    s.ha.fireReady();
    await waitFor(() => own.deviceByNodeId.get(7)?.name === 'Hall Seven');
    await s.step(60, 'dead');
    assert.equal(s.rec().node_name, 'Hall Seven', 'fixture guard');
    deviceRegistry = [nine];
    s.joinNine();
    await s.step(61, 'gone');
    await waitFor(() => own.deviceByNodeId.has(9) && !own.deviceByNodeId.has(7));
    await s.step(62, 'gone');
    assert.deepEqual([s.rec().state, s.rec().node_name], ['summons', 'Hall Seven']);
  } finally { s.done(); }
  // Renamed by the load a poll itself runs, and gone from the next poll: the
  // name the roster was published with, not the one it was built with.
  deviceRegistry = [own7('Hall Plug')];
  const t = await blinkRig();
  try {
    const own = t.zd as unknown as { deviceByNodeId: Map<number, { name: string }> };
    for (let m = 0; m < 60; m++) await t.step(m, m < 6 ? 'alive' : 'dead');
    deviceRegistry = [own7('Hall Seven'), nine];
    t.joinNine();
    await t.step(60, 'dead');
    assert.equal(t.zd.snapshot().find((n) => n.nodeId === 7)?.name, 'Hall Seven', 'fixture guard: the load ran in the poll');
    deviceRegistry = [nine];
    t.ha.fireReady();
    await waitFor(() => !own.deviceByNodeId.has(7));
    await t.step(61, 'gone');
    assert.deepEqual([t.rec().state, t.rec().node_name], ['summons', 'Hall Seven']);
    // The Log names it so too, in its rows and in the detail pane.
    const { renderLog } = await import('../src/telnet/screens/log');
    const log = renderLog({ view: mkView({ screen: 'log', cols: 120, rows: 40, logAnchorSeq: t.d.events().find((x) => x.nodeId === 7)!.seq }), data: t.d, visibleNodes: t.d.nodes(), filtering: false, actionsEnabled: true }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n');
    assert.match(log, /\d\d:\d\d.*#7 Hall Seven/);
    assert.match(log, /\n {2}Device {2}#7 Hall Seven *\n/);
    assert.doesNotMatch(log, /#7 node 7/);
  } finally { t.done(); }
  // A home-id change: node 7 of the old network is no node of the new one.
  const r = await blinkRig();
  try {
    await r.step(0, 'alive');
    await r.step(1, 'gone');
    assert.equal(r.zd.nodeName(7), 'Node Seven', 'fixture guard');
    homeOverride = HOME + 1;
    await r.pollAt(2, 'gone');
    assert.equal(r.zd.nodeName(7), null);
  } finally { r.done(); }
});

test('ENGINE says why a node its header counts Dead has no row: the pass that cleared a handed-over id\'s record timed no outage for it (v0.82.0 review)', async () => {
  // The header read `dead 1` over "no node is in a dead episode" for up to a
  // minute, until auto-ping's next pass.
  const WHY = '  ○ 1 node read Dead has no row: the last pass cleared what was held for it.';
  const lines = (r: Awaited<ReturnType<typeof blinkRig>>, cols = 80) => blinkScreen(r, 'engine', cols);
  const calm = /no node is in a dead episode/;
  for (const how of ['evicted and back', 'replaced', 'removed by the operator', 'a home-id change'] as const) {
    const r = await blinkRig();
    try {
      let m = 0;
      for (; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      if (how === 'evicted and back') { for (; !r.evicted() && m < 90; m++) await r.pollAt(m, 'gone'); r.relisten(); await r.pollAt(m, 'dead'); }
      else if (how === 'replaced') { await r.pollAt(60, 'gone'); r.setReady(false); await r.pollAt(60.5, 'dead'); }
      else if (how === 'a home-id change') { homeOverride = HOME + 1; await r.pollAt(60, 'dead'); r.relisten(); await r.pollAt(60.5, 'dead'); }
      else { r.setRunnerRoster(r.zd.snapshot()); r.zd.noteNodeRemoved(7); await r.pollAt(60, 'gone'); }
      r.ap.tick();
      const at = lines(r).findIndex((l) => /^ {2}candidates \d {2}dead 1 /.test(l));
      assert.ok(at > 0, `${how}: fixture guard`);
      assert.equal(lines(r)[at + 1], WHY, how);
      assert.doesNotMatch(lines(r).join('\n'), calm, how);
      assert.ok(lines(r, 60).includes('  ○ 1 read Dead has no row: its record was cleared'), how);
      assert.ok(lines(r, 40).includes('  ○ 1 read Dead, record cleared'), how);
      if (how === 'removed by the operator') continue;
      // The next pass times the outage: its row is back, and nothing explains it.
      await r.step(how === 'evicted and back' ? m + 1 : 62, 'dead');
      assert.ok(lines(r).some((l) => /^ {2}#7 .* {2}DEAD /.test(l)), how);
      assert.doesNotMatch(lines(r).join('\n'), /has no row|no node is in/, how);
    } finally { r.done(); }
  }
  // Beside rows, and for more than one node; a node kept off the roster is not
  // of the header's count and does not make up for one that is.
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    const as = (deadListening: number, over: object = {}) => ({ ...r, d: { ...r.d, autoPingState: () => { const s = r.d.autoPingState()!; return { ...s, deadListening, nodes: s.nodes.map((n) => ({ ...n, ...over })) }; } } as DataProvider });
    const why = (x: typeof r, cols = 80) => blinkScreen(x, 'engine', cols).filter((l) => /read Dead/.test(l));
    assert.deepEqual(why(as(1)), []);
    assert.deepEqual(why(as(2)), [WHY]);
    const under = lines(as(2));
    assert.ok(under.indexOf(WHY) > under.findIndex((l) => /^ {2}#7 /.test(l)), 'under the rows that need a human');
    assert.deepEqual(why(as(3), 120), ['  ○ 2 nodes read Dead have no row: the last pass cleared what was held for them.']);
    assert.deepEqual(why(as(3)), ['  ○ 2 nodes read Dead have no row: the last pass cleared what was held for them.']);
    assert.deepEqual(why(as(3), 60), ['  ○ 2 read Dead have no row: their records were cleared']);
    assert.deepEqual(why(as(3), 40), ['  ○ 2 read Dead, records cleared']);
    assert.deepEqual(why(as(1, { offRosterSinceMs: r.now() })), [WHY]);
    assert.deepEqual(why(as(0, { offRosterSinceMs: r.now() })), []);
    // A row for a miss streak is no outage.
    assert.deepEqual(why(as(1, { deadSinceMs: null, gaveUp: false, attempts: 0, missStreak: 1 })), [WHY]);
  } finally { r.done(); }
});

test('ENGINE says a kept row is off the roster at 80 columns when auto-ping gave up on launches that never left (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    for (let m = 0; m < 60; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    const d = { ...r.d, autoPingState: () => { const s = r.d.autoPingState()!; return { ...s, nodes: s.nodes.map((n) => ({ ...n, gaveUp: false, launchGaveUp: true })) }; } } as DataProvider;
    const row = (cols: number) => blinkScreen({ ...r, d }, 'engine', cols).find((l) => /^ {2}#7 /.test(l))!;
    assert.match(row(80), /^ {2}#7 Node Seven {2}CANNOT SEND — our fault, not the node's · /);
    for (const m of [60, 61, 62, 63]) await r.step(m, 'gone');
    assert.equal(row(80), '  #7 Node Seven  CANNOT SEND — our fault · off the roster 3m · DEAD 57m · +3');
  } finally { r.done(); }
});

/* ── v0.82.0 review, round 40 ─────────────────────────────────────────── */

test('REMEDY\'s open-episode line does not say the ledger is scoring an episode ENGINE\'s row calls not judged (v0.82.0 review)', async () => {
  const r = await unjudgedRig();
  try {
    const line = () => rigScreen(r, renderRemedy, 'remedy', 80, 30).split('\n').filter((l) => /◷ .*(ledger|open)/i.test(l));
    const row = () => rigScreen(r, renderEngine, 'engine', 120, 60).split('\n').find((l) => /#5 return-path-degraded/.test(l)) ?? '';
    const IDLE = ['    ◷ The ledger has 1 open episode (1 not judged) — see ENGINE.'];
    r.leave();
    r.bad.delete(5);
    for (let m = 9; m <= 25; m++) {
      if (m === 11) r.back(false);
      if (m === 25) r.back(true);
      r.tick(m);
      if (m < 25) assert.match(row(), m < 11 ? /not judged — node off the roster/ : /not judged — interview unfinished/, `fixture guard, minute ${m}`);
      assert.deepEqual(line(), m < 25 ? IDLE : ['    ◷ The ledger is still scoring 1 episode (1 confirming) — see ENGINE.'], `minute ${m}`);
    }
  } finally { r.done(); }
});

/* ── v0.82.0 review, round 41 ─────────────────────────────────────────── */

test('REMEDY draws no all-clear, and ENGINE no healthy steady state, while the Log holds a symptom open that no card shows; the coverage state is back on the tick its end is logged (v0.82.0 review)', async () => {
  // `✓ All clear … no symptom is firing` stood beside an onset with no end in
  // the Log and ENGINE's `degraded — symptom live` or `not judged`: five
  // minutes for an edge cluster whose head left the roster or a node that
  // blinked off it, up to a day for a missed-replies nothing can judge.
  type Rig = Awaited<ReturnType<typeof supersedeRig>>;
  const own = (r: Rig) => r.zd as unknown as { baselines: object; evidenceStore: { coarseForNode: (id: number) => CoarseBucket[]; forNode: (id: number) => EvidenceSample[] } };
  const set = (r: Rig, id: number, over: Partial<NodeSnapshot>) => { r.roster.set(id, { ...r.roster.get(id)!, ...over } as NodeSnapshot); };
  const cases: { what: string; key: string; row: string; raise: (r: Rig) => void; hide: (r: Rig) => void; end: (r: Rig) => void }[] = [
    { what: 'an edge cluster whose head is off the roster', key: '10 edge-cluster', row: '#10 Node 10 — edge-cluster (off the roster)',
      // The members run at 16 % against their own 6 %: no card of their own.
      raise: (r) => {
        const o = own(r);
        o.baselines = Object.assign(Object.create(Object.getPrototypeOf(o.baselines)), o.baselines, { timeoutNormal: () => ({ rate: 0.06, trials: 500, ready: true, days: 5 }) });
        const all = o.evidenceStore.forNode;
        o.evidenceStore.forNode = (id) => all(id).map((s) => ({ ...s, dTimeout: s.dTimeout ? 16 : 0 }));
        [2, 3, 4].forEach((i) => r.bad.add(i));
      },
      hide: (r) => { r.roster.delete(10); }, end: (r) => { r.bad.clear(); } },
    { what: 'a missed-replies on a node that reads Dead', key: '5 missed-replies', row: '#5 Node 5 — missed-replies (cannot be judged now)',
      raise: (r) => { own(r).evidenceStore.coarseForNode = (id) => (id === 5 ? missedReplyRing(r.T0) : []); },
      hide: (r) => set(r, 5, { status: NodeStatus.Dead }),
      end: (r) => { set(r, 5, { status: NodeStatus.Alive }); own(r).evidenceStore.coarseForNode = (id) => (id === 5 ? missedReplyRing(r.T0).map((b) => ({ ...b, dTimeout: 0 })) : []); } },
    { what: 'a symptom on a node off the roster', key: '5 return-path-degraded', row: '#5 Node 5 — return-path-degraded (off the roster)',
      raise: (r) => {
        const o = own(r);
        o.baselines = Object.assign(Object.create(Object.getPrototypeOf(o.baselines)), o.baselines, { timeoutNormal: () => ({ rate: 0.02, trials: 500, ready: true, days: 5 }) });
        r.bad.add(5);
      },
      hide: (r) => { r.roster.delete(5); }, end: (r) => { r.bad.delete(5); r.roster.set(5, { ...r.roster.get(6)!, nodeId: 5, name: 'Node 5' } as NodeSnapshot); } },
  ];
  for (const x of cases) {
    const r = await supersedeRig();
    try {
      const remedy = (cols: number) => rigScreen(r, renderRemedy as never, 'remedy', cols, 30);
      const engine = () => rigScreen(r, renderEngine as never, 'engine', 120, 60);
      x.raise(r);
      for (let m = 0; m <= 6; m++) r.tick(m);
      assert.deepEqual(r.lines(), [x.key.replace(' ', ' onset ')], `${x.what}: fixture guard, raised`);
      assert.deepEqual(r.zd.unshownSymptoms(), [], `${x.what}: shown`);
      x.hide(r);
      for (let m = 7; m <= 10; m++) {
        r.tick(m);
        assert.deepEqual(r.zd.symptoms(), [], `${x.what}: fixture guard, minute ${m}`);
        for (const cols of [40, 80, 120]) assert.doesNotMatch(remedy(cols), /All clear|all clear|No symptoms|no symptom is firing|Learning/, `${x.what} at ${cols}, minute ${m}`);
        assert.ok(remedy(80).includes(`\n    ◷ No symptom is shown, but 1 has not been seen to end:\n\n    ${x.row}\n\n`), `${x.what}: ${remedy(80)}`);
        assert.match(remedy(80).split('\n')[1], / not seen to end$/, x.what);
        assert.doesNotMatch(engine(), /healthy steady state/, x.what);
      }
      x.end(r);
      r.tick(11);
      assert.deepEqual(r.lines(), [x.key.replace(' ', ' onset '), `${x.key} cleared`], `${x.what}: its end is logged`);
      assert.deepEqual(r.zd.unshownSymptoms(), [], x.what);
      assert.match(remedy(80), /All clear|No symptoms|Learning/, x.what);
    } finally { r.done(); }
  }
});

test('a symptom not seen to end says why by where its node stands, and goes with its node at the eviction, before the next engine tick (v0.82.0 review)', async () => {
  const r = await unjudgedRig();
  try {
    const why = () => r.zd.unshownSymptoms().map((u) => `${u.nodeId} ${u.kind} ${u.why}`);
    r.leave();
    r.bad.delete(5);
    // Each reason is as of the frame: before the engine's next tick, and after it.
    // ENGINE's row for its open episode gives the same reason in the same frame
    // (round 43: it kept the last tick's, "node off the roster" of a node back on it).
    const text = { 'off-roster': 'off the roster', interview: 'interview unfinished', registry: 'just interviewed', back: 'back, not judged yet' };
    const engine = { 'off-roster': 'node off the roster', interview: 'interview unfinished', registry: 'node just interviewed', back: 'node back on the roster' };
    const reads = (w: keyof typeof text, when: string) => {
      assert.deepEqual(why(), [`5 return-path-degraded ${w}`], when);
      assert.ok(rigScreen(r, renderRemedy, 'remedy', 80, 30).includes(`\n    #5 Node 5 — return-path-degraded (${text[w]})\n`), when);
      assert.match(rigScreen(r, renderEngine as never, 'engine', 120, 60), new RegExp(`\n {2}#5 return-path-degraded {2}not judged — ${engine[w]} · `), when);
    };
    r.tick(9);
    reads('off-roster', 'left');
    r.back(false);
    reads('interview', 'back not ready, before a tick');
    r.tick(10);
    reads('interview', 'back not ready');
    r.leave();
    reads('off-roster', 'left again, before a tick');
    r.back(true, true);
    reads('registry', 'ready, its load not run, before a tick');
    r.tick(11);
    reads('registry', 'ready, its load not run');
    r.back(true);
    reads('back', 'its load run, before a tick');
    r.tick(12);
    assert.deepEqual([why(), r.lines().at(-1)], [[], '5 return-path-degraded cleared'], 'judged again, and seen to end');
  } finally { r.done(); }
  const q = await blinkRig();
  try {
    for (let m = 0; m < 20; m++) await q.step(m, m < 6 ? 'alive' : 'dead');
    for (let m = 20; m <= 24; m++) await q.step(m, 'gone');
    assert.deepEqual(q.zd.unshownSymptoms(), [{ nodeId: 7, kind: 'node-down', why: 'off-roster' }]);
    await q.pollAt(26, 'gone');
    assert.deepEqual(q.zd.unshownSymptoms(), [], 'evicted by the poll');
    assert.doesNotMatch(blinkScreen(q, 'remedy', 80).join('\n'), /seen to end|#7/);
  } finally { q.done(); }
  // Round 44: through the real registry load, which runs in the poll that reads
  // the interview finished, the row goes from `interview unfinished` straight to
  // `back`. It read "node back since the last tick" of a node every tick of the
  // interview had read on the roster.
  const w = await blinkRig();
  try {
    let bad = true;
    const stores = w.zd as unknown as { baselines: object; evidenceStore: { forNode: (id: number) => unknown[] } };
    stores.baselines = Object.assign(Object.create(Object.getPrototypeOf(stores.baselines)), stores.baselines, { timeoutNormal: () => ({ rate: 0.02, trials: 500, ready: true, days: 5 }) });
    stores.evidenceStore.forNode = (id) => id !== 7 ? [] : Array.from({ length: 12 }, (_, i) => ({ t: w.now() - (11 - i) * 60_000, dTx: 100, dTimeout: bad ? 40 : 0, dDropTx: 0, dRx: 5, dFlaps: 0, dRouteChanges: 0, dS2Resync: 0, fresh: true, rtt: 30, rssi: -60, rateKbps: 100, routeKey: 'direct', status: 4, lastSeen: null, isListening: null, isFrequentListening: null }));
    const rows = () => [blinkScreen(w, 'engine', 120).find((l) => l.startsWith('  #7 return-path-degraded  '))?.replace(/ · .*/, '').trim(),
      blinkScreen(w, 'remedy', 80).find((l) => l.startsWith('    #7 Node Seven — return-path-degraded'))?.trim()];
    for (let m = 0; m <= 8; m++) await w.step(m, 'alive');
    bad = false;
    await w.step(9, 'gone');
    w.setReady(false);
    for (let m = 10; m <= 20; m++) await w.step(m, 'alive');
    assert.deepEqual(rows(), ['#7 return-path-degraded  not judged — interview unfinished', '#7 Node Seven — return-path-degraded (interview unfinished)']);
    w.setReady(true);
    await w.pollAt(20.5, 'alive');
    assert.deepEqual(rows(), ['#7 return-path-degraded  not judged — node back on the roster', '#7 Node Seven — return-path-degraded (back, not judged yet)']);
    await w.step(21, 'alive');
    assert.deepEqual(rows(), ['#7 return-path-degraded  confirming — symptom absent, scoring', undefined], 'judged by the next tick');
  } finally { w.done(); }
});

/* ── v0.82.0 review, round 42 ─────────────────────────────────────────── */

test('a replaced node\'s node-down is not seen to end until its interview is over and a tick judges it: REMEDY lists it all that time, from the poll that brings it back (v0.82.0 review)', async () => {
  // Round 41 left out a node-down whose node reads Alive, as one the next tick
  // ends. Nothing judges a replacement's id until a registry load after its
  // interview, so REMEDY read "All clear" for the whole of it, beside an onset
  // with no end in the Log and ENGINE's "see REMEDY".
  const learned = { enabled: true, ready: 2, total: 2, timeoutReady: 2, timeoutWindowBlind: 0, rttReady: 2, rttCeiling: 0, rssiReady: 2, band: 3, bands: 6 };
  for (const gaveUp of [false, true]) {
    const r = await blinkRig();
    try {
      const d = { ...r.d, engineStatus: () => learned } as DataProvider;
      const last = gaveUp ? 60 : 20;
      const log = () => r.zd.events().filter((e) => e.kind === 'symptom' && e.nodeId === 7).map((e) => e.text.replace(/:.*/s, '')).reverse();
      const reads = (why: string, when: string) => {
        const what = `${gaveUp ? 'given up' : 'worked'}, ${when}`;
        const t = blinkScreen({ ...r, d }, 'remedy', 80);
        assert.deepEqual(log(), ['node-down'], `${what}: fixture guard, open`);
        assert.ok(t[1].endsWith('  not seen to end'), `${what}: ${t[1]}`);
        assert.ok(t.some((l) => l.trimEnd() === `    #7 Node Seven — node-down (${why})`), `${what}: ${t.join('\n')}`);
        assert.match(blinkScreen({ ...r, d }, 'engine', 120).join('\n'), /○ no open episodes — see REMEDY\./, what);
      };
      for (let m = 0; m < last; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
      await r.step(last, 'gone');
      await r.step(last + 1, 'gone');
      r.setReady(false);
      await r.pollAt(last + 1.5, 'alive');
      reads('interview unfinished', 'back, before a tick');
      for (let m = last + 2; m <= last + 40; m++) {
        await r.step(m, 'alive');
        if (m % 6 === 0 || m === last + 2) reads('interview unfinished', `minute ${m}`);
      }
      r.setReady(true);
      let m = last + 41;
      for (; m < last + 50 && log().length === 1; m++) await r.step(m, 'alive');
      assert.deepEqual(log(), ['node-down', 'node-down cleared'], 'its end is logged once it is judged');
      assert.ok(blinkScreen({ ...r, d }, 'remedy', 80)[1].endsWith('  all clear'));
    } finally { r.done(); }
  }
});

test('a home-id change takes the old network\'s open symptoms: none is listed as not seen to end, and none is logged as cleared (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    for (let m = 0; m < 20; m++) await r.step(m, m < 6 ? 'alive' : 'dead');
    await r.step(20, 'gone');
    assert.deepEqual(r.zd.unshownSymptoms(), [{ nodeId: 7, kind: 'node-down', why: 'off-roster' }], 'fixture guard');
    homeOverride = HOME + 1;
    await r.pollAt(20.5, 'gone');
    assert.deepEqual(r.zd.unshownSymptoms(), [], 'at the poll');
    for (let m = 21; m <= 40; m++) await r.step(m, 'gone');
    assert.deepEqual(r.zd.unshownSymptoms(), [], 'and after it');
    assert.doesNotMatch(blinkScreen(r, 'remedy', 80).join('\n'), /#7|seen to end/);
    assert.equal(r.zd.events().some((e) => /^node-down (cleared|withdrawn)/.test(e.text)), false);
  } finally { r.done(); }
});

test('with no statistics or no engine tick for over 10 minutes every node but one shown with missed-replies is unmeasured, whatever the last day held (v0.82.0 review)', async () => {
  // The day's verdict was reached before the outage: the count read 0 for a
  // day with the feed dead, and without end with the roster poll failing,
  // beside "statistics feed silent, the engine is blind".
  const r = await blinkRig();
  try {
    const inner = r.zd as unknown as { evidenceStore: { coarseForNode: (id: number) => CoarseBucket[] }; lastStatsAt: number | null; lastEngineAt: number | null };
    const M = 60_000;
    const day = missedReplyRing(r.T0);
    const answered = day.map((b) => ({ ...b, dTimeout: 0, dRx: 4 }));
    inner.evidenceStore.coarseForNode = (id) => (id === 7 ? day : id === 8 ? answered : []);
    const count = () => { const e = r.zd.engineStatus(); return [e.timeoutWindowBlind, e.stale]; };
    const published = () => buildStates(r.d, r.now(), { writeActions: true, startedAt: r.T0 }).find((x) => x.attrs.detectors_unmeasured !== undefined)!.attrs.detectors_unmeasured;
    // Never delivered since start: dated from the engine's first tick.
    assert.equal(inner.lastStatsAt, null, 'fixture guard');
    for (let m = 0; m <= 10; m++) await r.step(m, 'alive');
    assert.ok(r.zd.symptoms().some((s) => s.kind === 'missed-replies' && s.nodeId === 7), 'fixture guard: shown');
    assert.deepEqual(count(), [0, false], 'at exactly 10 minutes');
    await r.step(11, 'alive');
    assert.deepEqual(count(), [1, true], 'node 8, not node 7, whose card is shown');
    assert.equal(published(), 1);
    assert.match(blinkScreen(r, 'remedy', 120).join('\n') + blinkScreen({ ...r, d: { ...r.d, symptoms: () => [] } as DataProvider }, 'remedy', 120).join('\n'), /1 not rated — no fresh data|1 of 2: not rated on timeouts — no fresh data/);
    // The feed delivers: rated again; then it stops.
    inner.lastStatsAt = r.now();
    assert.deepEqual(count(), [0, false]);
    for (let m = 12; m <= 21; m++) await r.step(m, 'alive');
    assert.deepEqual(count(), [0, false], 'silent for exactly 10 minutes');
    await r.step(22, 'alive');
    assert.deepEqual(count(), [1, true], 'silent for longer');
    // Statistics arriving, but no engine tick.
    inner.lastStatsAt = r.now();
    assert.deepEqual(count(), [0, false]);
    await r.pollAt(32, 'alive');
    inner.lastStatsAt = r.now();
    assert.equal(r.now() - inner.lastEngineAt!, 10 * M, 'fixture guard');
    assert.deepEqual(count(), [0, false], 'no tick for exactly 10 minutes');
    await r.pollAt(32.1, 'alive');
    inner.lastStatsAt = r.now();
    assert.deepEqual(count(), [1, true], 'for longer');
  } finally { r.done(); }
});

test('through the real engine: a node sent only pings is unmeasured, and pings alone do not clear a raised missed-replies: held, then withdrawn (v0.82.0 review)', async () => {
  // The sweep pings a node with no value to read. A ping owes no reply, so a
  // day of them judges nothing, but it rated the node, and logged "cleared"
  // for one that never answered.
  const r = await supersedeRig();
  try {
    const inner = r.zd as unknown as { evidenceStore: { coarseForNode: (id: number) => CoarseBucket[]; forNode: (id: number) => EvidenceSample[] } };
    inner.evidenceStore.forNode = () => [];
    const day = missedReplyRing(r.T0);
    const pings = day.map((b) => ({ ...b, dTx: 1, dTimeout: 0, dRx: 0 }));
    const answered = day.map((b) => ({ ...b, dTx: 1, dTimeout: 0, dRx: 1 }));
    let five = day;
    inner.evidenceStore.coarseForNode = (id) => (id === 5 ? five : id === 6 ? pings : answered);
    for (let m = 0; m <= 6; m++) r.tick(m);
    assert.deepEqual(r.lines(), ['5 onset missed-replies'], 'fixture guard');
    assert.equal(r.zd.engineStatus().timeoutWindowBlind, 1, 'node 6, sent only pings');
    five = pings;
    r.tick(7);
    assert.deepEqual([r.lines().length, r.zd.symptoms(), r.zd.unshownSymptoms()], [1, [], [{ nodeId: 5, kind: 'missed-replies', why: 'held' }]]);
    assert.equal(r.zd.engineStatus().timeoutWindowBlind, 2);
    r.tick(6 + 24 * 60);
    assert.equal(r.lines().length, 1, 'held for a day since it was last judged');
    r.tick(6 + 24 * 60 + 1);
    assert.match(r.lines().at(-1)!, /^5 missed-replies withdrawn unjudged/);
    assert.deepEqual(r.zd.unshownSymptoms(), []);
  } finally { r.done(); }
});

test('an edge cluster whose head is back is judged at the next tick on its members, ready or not: REMEDY says back, neither interviewed nor held (v0.82.0 review)', async () => {
  const r = await supersedeRig();
  try {
    const inner = r.zd as unknown as { baselines: object; lastNodes: NodeSnapshot[]; returnedUnready: Map<number, Set<string>>; evidenceStore: { forNode: (id: number) => EvidenceSample[] } };
    inner.baselines = Object.assign(Object.create(Object.getPrototypeOf(inner.baselines)), inner.baselines, { timeoutNormal: () => ({ rate: 0.06, trials: 500, ready: true, days: 5 }) });
    const all = inner.evidenceStore.forNode;
    inner.evidenceStore.forNode = (id) => all(id).map((s) => ({ ...s, dTimeout: s.dTimeout ? 16 : 0 }));
    [2, 3, 4].forEach((i) => r.bad.add(i));
    for (let m = 0; m <= 6; m++) r.tick(m);
    const head = r.roster.get(10)!;
    r.roster.delete(10);
    r.tick(7);
    assert.deepEqual(r.zd.unshownSymptoms(), [{ nodeId: 10, kind: 'edge-cluster', why: 'off-roster' }], 'fixture guard');
    // The poll that brings it back, not ready: a replacement, interviewed.
    r.roster.set(10, { ...head, ready: false } as NodeSnapshot);
    inner.lastNodes = [...r.roster.values()];
    inner.returnedUnready.set(10, new Set(['10:edge-cluster']));
    assert.deepEqual(r.zd.unshownSymptoms(), [{ nodeId: 10, kind: 'edge-cluster', why: 'back' }]);
    r.tick(8);
    assert.deepEqual([r.zd.unshownSymptoms(), r.shown('edge-cluster')?.nodeId], [[], 10], 'judged at that tick, and shown');
  } finally { r.done(); }
});

/* ── v0.82.0 review, round 43 ─────────────────────────────────────────── */

test('a symptom the detector held at the last tick reads held only while its node is on the roster, and a wait for another symptom of the node is not its own (v0.82.0 review)', async () => {
  const r = await blinkRig();
  try {
    const own = r.zd as unknown as { evidenceStore: { coarseForNode: (id: number) => CoarseBucket[] }; returnedUnready: Map<number, Set<string>> };
    const day = missedReplyRing(r.T0);
    own.evidenceStore.coarseForNode = (id) => (id === 7 ? day : []);
    const why = () => r.zd.unshownSymptoms().filter((u) => u.kind === 'missed-replies').map((u) => u.why);
    for (let m = 0; m <= 6; m++) await r.step(m, 'alive');
    assert.ok(r.zd.symptoms().some((s) => s.kind === 'missed-replies' && s.nodeId === 7), 'fixture guard');
    await r.step(7, 'dead');
    assert.deepEqual(why(), ['held'], 'reads Dead: not judged');
    // A mark left by an absence before this symptom rose waits for another one.
    own.returnedUnready.set(7, new Set(['7:rtt-degraded']));
    assert.deepEqual(why(), ['held']);
    own.returnedUnready.delete(7);
    await r.pollAt(7.5, 'gone');
    assert.deepEqual(why(), ['off-roster'], 'left since the tick');
  } finally { r.done(); }
});
