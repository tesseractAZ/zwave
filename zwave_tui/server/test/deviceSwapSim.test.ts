/**
 * v0.79.5 — the registry loads a device swap is seen at, against a model of
 * Home Assistant 2026.11's device registry and zwave_js registration.
 *
 * The model (Registry, Zwave below) follows helpers/device_registry.py and
 * components/zwave_js/__init__.py: async_get_or_create matches an active
 * device by any identifier and merges, else restores a deleted device of the
 * entry, else an orphaned one, with the identifiers passed in; a restored or
 * new device goes to the end of the list. async_register_node_in_dev_reg
 * strips `<home>-<node>` from a device whose hardware id differs (removing its
 * children) and gives it to an orphan holding the new hardware id; a node is
 * registered without a hardware id before its interview and with one when it
 * becomes ready (async_on_node_ready). The entry's setup registers every node,
 * then removes the devices no node has, unless the controller is unknown (the
 * home id changed under the entry). The list returns devices, then children.
 *
 * The poll loop is driven by hand (refreshMs is an hour), so each step is one
 * roster poll and what it loaded is exact.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createZwaveData, homeIdOfDevice } from '../src/zwave/zwaveData';
import type { SymptomState } from '../src/zwave/symptoms';
import type { HaWsClient, HaEventHandler, HaSubscription } from '../src/ha/haWsClient';

const MIN = 60_000;
const DAY = 86_400_000;
const TICK = 30_000;
const HOME = 3586281591;
/** The home id of a controller that replaced this network's. */
const HOME_K = 4012345678;
const P1 = '634:20548:13';
const P3 = '29:12:34';
const P7 = '881:3:20';
/** Two different misreads of node 60's hardware ids. */
const PM = '0:0:0';
const PM2 = '0:1:0';

/* ── Home Assistant's device registry ──────────────────────────────────────── */
type Main = { id: string; entry: string; ids: string[] };
type Child = { id: string; entry: string; ids: string[]; parent: string };
type Del = { id: string; entry: string | null; ids: string[]; child: boolean };

class Registry {
  devices = new Map<string, Main>(); // insertion order = the list's order
  children = new Map<string, Child>();
  deleted = new Map<string, Del>();
  private seq = 0;
  newId(): string { return `dev-${++this.seq}`; }
  getEntry(ids: string[], entry: string): Main | undefined {
    for (const i of ids) for (const d of this.devices.values()) if (d.entry === entry && d.ids.includes(i)) return d;
    return undefined;
  }
  getOrCreate(entry: string, ids: string[]): Main {
    const d = this.getEntry(ids, entry);
    if (d) { for (const i of ids) if (!d.ids.includes(i)) d.ids.push(i); return d; }
    let del: Del | undefined;
    for (const i of ids) {
      const all = [...this.deleted.values()].filter((x) => !x.child && x.entry === entry && x.ids.includes(i));
      if (all.length) { del = all[all.length - 1]; break; }
    }
    del ??= [...this.deleted.values()].find((x) => !x.child && x.entry === null && x.ids.some((i) => ids.includes(i)));
    let dev: Main;
    if (del) { this.deleted.delete(del.id); dev = { id: del.id, entry, ids: [...ids] }; } else dev = { id: this.newId(), entry, ids: [...ids] };
    this.devices.set(dev.id, dev);
    return dev;
  }
  childrenOf(id: string): Child[] { return [...this.children.values()].filter((c) => c.parent === id); }
  remove(id: string): void {
    const c = this.children.get(id);
    if (c) { this.children.delete(id); this.deleted.set(id, { id, entry: c.entry, ids: c.ids, child: true }); return; }
    for (const ch of this.childrenOf(id)) this.remove(ch.id);
    const d = this.devices.get(id)!;
    this.devices.delete(id);
    this.deleted.set(id, { id, entry: d.entry, ids: d.ids, child: false });
  }
}

/* ── zwave_js registration ─────────────────────────────────────────────────── */
type ZNode = { p: string | null; ready: boolean; status: number };
class Zwave {
  nodes = new Map<number, ZNode>();
  constructor(public reg: Registry, public entry: string, public home: number) {}
  H(n: number): string { return `${this.home}-${n}`; }
  register(n: number): Main {
    const node = this.nodes.get(n)!;
    const devId = this.H(n);
    const ext = node.p == null ? null : `${this.home}-${n}-${node.p}`;
    const nodeDev = this.reg.getEntry([devId], this.entry);
    let ids: string[];
    if (ext) {
      if (nodeDev && nodeDev.ids.length === 2 && !nodeDev.ids.includes(ext)) {
        nodeDev.ids = nodeDev.ids.filter((i) => i !== devId);
        for (const c of this.reg.childrenOf(nodeDev.id)) this.reg.remove(c.id);
      }
      const hw = this.reg.getEntry([ext], this.entry);
      if (hw && hw.ids.length === 1) hw.ids.push(devId);
      ids = [devId, ext];
    } else ids = [devId];
    return this.reg.getOrCreate(this.entry, ids);
  }
  /** async_on_node_ready. */
  ready(n: number): void { this.nodes.get(n)!.ready = true; this.register(n); }
  /** Node added and interviewed at once. */
  add(n: number, p: string, status = 4): void {
    this.nodes.set(n, { p: null, ready: false, status: 0 });
    this.register(n);
    this.nodes.get(n)!.p = p;
    this.nodes.get(n)!.status = status;
    this.ready(n);
  }
  /** Node added, its interview still running (ready false, Unknown unless
   *  `status` says otherwise). zwave-js marks a node alive before it emits
   *  "node added" (Controller.ts, `newNode.markAsAlive()` in the inclusion and
   *  the replace tasks), so a replacement as the roster reads it is
   *  `addPending(n, 4)` (v0.82.0). */
  addPending(n: number, status = 0): void {
    this.nodes.set(n, { p: null, ready: false, status });
    this.register(n);
  }
  interview(n: number, p: string, status = 4): void {
    const node = this.nodes.get(n)!;
    node.p = p; node.status = status;
    this.ready(n);
  }
  /** Node removed: a replace keeps the device; an exclusion removes it. */
  removeNode(n: number, reason: 'replaced' | 'excluded'): void {
    const dev = this.reg.getEntry([this.H(n)], this.entry);
    this.nodes.delete(n);
    if (reason === 'excluded' && dev) this.reg.remove(dev.id);
  }
  /** replace_failed_node with no roster poll between its steps. */
  replace(n: number, p: string): void { this.removeNode(n, 'replaced'); this.add(n, p); }
  reinterview(n: number, p: string): void { this.nodes.get(n)!.p = p; this.ready(n); }
  /** The entry's setup: every node registered, then (a known controller) the sweep. */
  setup(unknownController = false): void {
    for (const n of this.nodes.keys()) this.ready(n);
    if (unknownController) return;
    const known = new Set([...this.nodes.keys()].map((n) => this.reg.getEntry([this.H(n)], this.entry)?.id));
    for (const d of [...this.reg.devices.values()]) if (d.entry === this.entry && !known.has(d.id)) this.reg.remove(d.id);
  }
  roster(): Array<Record<string, unknown>> {
    return [...this.nodes.entries()].sort((a, b) => a[0] - b[0]).map(([n, x]) => ({
      node_id: n, status: x.status, ready: x.ready, is_routing: true, is_secure: false, ...(n === 1 ? { is_controller_node: true } : {}),
    }));
  }
}

/* ── The add-on's view of it ───────────────────────────────────────────────── */
type Gate = { wait: Promise<void>; open: () => void; arrived: boolean };
function gate(): Gate {
  let open!: () => void;
  const wait = new Promise<void>((r) => { open = r; });
  return { wait, open, arrived: false };
}
interface Sim {
  reg: Registry; zw: Zwave;
  /** network_status fails with this while set. */
  statusErr?: string;
  /** Holds the next network_status reply; its roster is read when it opens. */
  statusGate?: Gate | null;
  /** Holds the next device list; its rows are read when the request arrives. */
  devicesGate?: Gate | null;
  /** Holds the next get_config_parameters answer (v0.79.5). */
  configGate?: Gate | null;
  /** get_config_parameters fails with this (after its gate) while set. */
  configErr?: string;
}

/** One configuration parameter, labelled with the product the device id's
 *  node 60 holds when the request arrives. */
function configOf(s: Sim, devId: unknown): Record<string, unknown> {
  const dev = s.reg.devices.get(String(devId));
  const hw = dev?.ids.find((i) => /^\d+-\d+-\d+:\d+:\d+$/.test(i)) ?? 'none';
  return { [`60-112-0-1`]: { property: 1, value: 0, metadata: { label: `param of ${hw}`, writeable: true } } };
}

function listRows(s: Sim): Array<Record<string, unknown>> {
  return [
    ...[...s.reg.devices.values()].map((d) => ({ id: d.id, identifiers: d.ids.map((i) => ['zwave_js', i]), name: `Dev ${d.id}`, area_id: null, config_entry_id: d.entry, config_entries: [d.entry], parent_device_id: null })),
    ...[...s.reg.children.values()].map((c) => ({ id: c.id, identifiers: c.ids.map((i) => ['zwave_js', i]), name: `Child ${c.id}`, area_id: null, config_entry_id: c.entry, parent_device_id: c.parent })),
  ];
}

function fakeHa(s: Sim): HaWsClient & { fireReady(): void } {
  const readyCbs: Array<() => void> = [];
  const send = async (cmd: Record<string, unknown>): Promise<unknown> => {
    switch (cmd.type) {
      case 'config_entries/get': return [{ entry_id: s.zw.entry, domain: 'zwave_js', state: 'loaded', title: 'Z-Wave JS' }];
      case 'config/device_registry/list': {
        const rows = listRows(s);
        const g = s.devicesGate;
        if (g) { s.devicesGate = null; g.arrived = true; await g.wait; }
        return rows;
      }
      case 'config/entity_registry/list': return [];
      case 'zwave_js/get_config_parameters': {
        const raw = configOf(s, cmd.device_id);
        const g = s.configGate;
        if (g) { s.configGate = null; g.arrived = true; await g.wait; }
        if (s.configErr) throw new Error(s.configErr);
        return raw;
      }
      case 'get_states': return [];
      case 'zwave_js/network_status': {
        const g = s.statusGate;
        if (g) { s.statusGate = null; g.arrived = true; await g.wait; }
        if (s.statusErr) throw new Error(s.statusErr);
        return { client: { server_version: 't' }, controller: { home_id: s.zw.home, own_node_id: 1, nodes: s.zw.roster() } };
      }
      default: return null;
    }
  };
  return {
    fireReady: () => { for (const cb of [...readyCbs]) cb(); },
    start: () => {}, stop: () => {}, reconnect: () => {},
    ready: () => true, whenReady: () => Promise.resolve(),
    onReady: (cb: () => void) => { readyCbs.push(cb); },
    lastError: () => null,
    send,
    subscribe: async (_c: Record<string, unknown>, _on: HaEventHandler): Promise<HaSubscription> => ({ subscriptionId: 1, unsubscribe: async () => {} }),
  } as unknown as HaWsClient & { fireReady(): void };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 8000, why?: () => string): Promise<void> {
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > ms) throw new Error(`waitFor: condition not met in time${why ? ` — ${why()}` : ''}`);
    await sleep(10);
  }
}
const realNow = Date.now.bind(Date);
let skip = 0;

/** The data layer's private state these tests drive (white-box, labelled as such). */
type Priv = {
  lastOkAt: number | null; sampleEvidence: () => void; statsByNode: Map<number, unknown>;
  tick: () => Promise<void>; pollTimer: ReturnType<typeof setTimeout> | null;
  lastHomeId: number | null; registriesInFlight: Promise<void> | null; rebuildInFlight: boolean;
  rearmStatsFeeds: (why: string) => Promise<void>;
};
const STATS = { rtt: 20, rssi: -60, lwr: null, nlwr: null, commandsTX: 1, commandsRX: 1, commandsDroppedTX: 0, commandsDroppedRX: 0, timeoutResponse: 0, lastSeen: null };

interface Run {
  zd: ReturnType<typeof createZwaveData>; logs: string[]; priv: Priv; ha: ReturnType<typeof fakeHa>;
  /** Registry loads so far. */
  joins: () => number;
  /** One roster poll, as the poll loop runs it (success and failure paths). */
  poll: () => Promise<void>;
  /** An HA reconnect: its registry load, settled. */
  reconnect: () => Promise<void>;
  /** Node `n`'s device-change lines in the log. */
  swaps: (n: number) => number;
  /** One engine tick; whether node `n`'s node-down is raised after it. */
  tick: (n: number) => boolean;
  /** One fresh evidence sample for node `n`. */
  build: (n: number) => void;
  cleared: (n: number) => boolean;
}

/** Nodes 1 (the controller), 7 and 60 (Dead), each registered and interviewed. */
function baseSim(): Sim {
  const reg = new Registry();
  const zw = new Zwave(reg, 'E1', HOME);
  zw.add(1, '271:1:1');
  zw.add(7, P7);
  zw.add(60, P1, 3);
  return { reg, zw };
}

async function withSim(s: Sim, body: (r: Run) => Promise<void>, evictAfterMs?: number): Promise<void> {
  skip = 0;
  Date.now = () => realNow() + skip;
  const dir = mkdtempSync(join(tmpdir(), 'zwtui-swapsim-'));
  const logs: string[] = [];
  const ha = fakeHa(s);
  const bootAt = Date.now() - 5 * DAY;
  const zd = createZwaveData({
    client: ha, refreshMs: 3_600_000, routePollMs: 60_000, evidenceSampleMs: 30 * MIN,
    historyPath: null, evidencePath: join(dir, 'evidence.json'), baselinesPath: join(dir, 'baselines.json'),
    outcomesPath: join(dir, 'outcomes.json'), log: (m: string) => logs.push(m),
    uptimeMs: () => Date.now() - bootAt, ...(evictAfterMs != null ? { evictAfterMs } : {}),
  });
  const priv = zd as unknown as Priv;
  const joins = () => logs.filter((l) => l.startsWith('registry join:')).length;
  const settled = () => priv.registriesInFlight == null && !priv.rebuildInFlight;
  try {
    zd.start();
    ha.fireReady();
    await waitFor(() => zd.snapshot().length > 0 && priv.lastHomeId != null && joins() >= 1 && settled(), 15_000, () => logs.join(' | '));
    await body({
      zd, logs, priv, ha, joins,
      poll: async () => {
        // The loop's own next poll is an hour away; take it out so a hand-driven
        // poll is the only one, and stop() clears the one this poll schedules.
        if (priv.pollTimer) clearTimeout(priv.pollTimer);
        await priv.tick();
      },
      reconnect: async () => {
        const n = joins();
        ha.fireReady();
        await waitFor(() => joins() > n && settled(), 8000, () => logs.join(' | '));
      },
      swaps: (n: number) => logs.filter((l) => l.startsWith(`node ${n}'s device changed in Home Assistant`)).length,
      tick: (n: number) => {
        priv.lastOkAt = Date.now();
        priv.sampleEvidence();
        const up = zd.symptoms().some((x) => x.kind === 'node-down' && x.nodeId === n);
        skip += TICK;
        return up;
      },
      build: (n: number) => {
        priv.statsByNode.set(n, { ...STATS, commandsTX: Math.floor(Math.random() * 1e6) });
        priv.lastOkAt = Date.now();
        priv.sampleEvidence();
      },
      cleared: (n: number) => zd.events().some((e) => e.text === 'node-down cleared' && e.nodeId === n),
    });
  } finally {
    zd.stop();
    Date.now = realNow;
    rmSync(dir, { recursive: true, force: true });
  }
}

function raise(r: Run, n: number): void {
  r.priv.statsByNode.set(n, { ...STATS });
  let up = false;
  for (let i = 0; i <= 20 && !up; i++) up = r.tick(n);
  assert.equal(up, true, `precondition: node-down raised for node ${n}`);
}

const alive = (r: Run, n: number) => r.zd.snapshot().some((x) => x.nodeId === n && x.status === 4);
/** Statistics rebuilds finished so far (a re-arm's ends with one). */
const rebuilt = (r: Run) => r.logs.filter((l) => l.startsWith('live statistics: subscribed')).length;

/* ── T1: a node's ready false→true asks for a load, run in the same poll ───── */

test('registry loads (v0.79.5): a replace by another product while everything runs is acted on in the poll that reads the replacement ready — before the roster is published, so the failed device\'s raised node-down is not logged as cleared; what the replacement builds afterwards is kept', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    // replace_failed_node by another product: the new node is added, then interviewed.
    s.zw.removeNode(60, 'replaced');
    s.zw.addPending(60);
    await r.poll();
    assert.equal(r.zd.snapshot().find((x) => x.nodeId === 60)?.ready, false, 'precondition: read while interviewing');
    s.zw.interview(60, P3, 4);
    const n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1, 'the ready change asked for one load, run in that poll');
    assert.equal(r.swaps(60), 1, 'the swap is acted on in that poll');
    assert.ok(alive(r, 60), 'the roster published in that poll reads the replacement Alive');
    assert.equal(r.zd.snapshot().find((x) => x.nodeId === 60)!.deviceId, r.zd.deviceIdOf(60), 'built from the load: the new device');
    assert.equal(r.tick(60), false, 'the failed device\'s node-down is not carried onto the replacement');
    assert.equal(r.cleared(60), false, 'nor logged as cleared');
    for (let i = 0; i < 4; i++) r.build(60);
    const built = r.zd.evidence(60).length;
    assert.ok(built > 0, 'precondition: the replacement has evidence of its own');
    await r.reconnect();
    assert.equal(r.swaps(60), 1, 'no second swap at the next load');
    assert.ok(r.zd.evidence(60).length >= built, 'the replacement\'s own evidence is kept');
  });
});

test('registry loads (v0.82.0 review): an engine tick while a replaced node is off the roster (its security bootstrap) logs nothing cleared for the failed device either', async () => {
  // The node was not judged at all in the gap: diffSymptomLog keeps an
  // off-roster node's logged symptoms. Through the review the tick in the gap
  // logged "node-down cleared", against the swap's "none ended".
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    s.zw.removeNode(60, 'replaced');
    await r.poll();
    assert.ok(!r.zd.snapshot().some((x) => x.nodeId === 60), 'fixture guard: off the roster');
    assert.equal(r.tick(60), false, 'fixture guard: nothing shown for it in the gap');
    assert.equal(r.cleared(60), false, 'the gap tick logs nothing cleared');
    s.zw.addPending(60);
    await r.poll();
    s.zw.interview(60, P3, 4);
    await r.poll();
    assert.equal(r.swaps(60), 1, 'fixture guard: the swap is acted on');
    assert.equal(r.tick(60), false, 'the failed device\'s node-down is not carried onto the replacement');
    assert.equal(r.cleared(60), false, 'nor logged as cleared after the swap');
  });
});

/* ── v0.82.0: the gap of a replace, as zwave-js and Home Assistant run it ────
 * zwave-js emits "node removed" (reason Replaced) and deletes the failed
 * node, marks the new one alive, assigns its SUC return routes and runs the
 * security bootstrap, then emits "node added" (Controller.ts
 * replaceFailedNodeTask); zwave-js-server-python drops the id from
 * controller.nodes at the one and adds it back at the other, and
 * network_status lists controller.nodes (zwave_js api.py). Home Assistant
 * keeps the failed node's device at a Replaced removal and files the new
 * hardware ids when the replacement becomes ready. */

/** A logged line about node `n` (newest last), as the Log shows it. */
const logOf = (r: Run, n: number) => r.zd.events().filter((e) => e.nodeId === n || e.text.startsWith(`node ${n}'s`) || e.text.startsWith(`node ${n} `))
  .reverse().map((e) => (/^node-down: /.test(e.text) ? 'node-down onset' : e.text.replace(/^Dev [^ ]+ → /, 'status → ')));

test('registry loads (v0.82.0): a replacement comes back Alive and not ready, and the Log judges nothing of the id until the load sent at its ready shows the swap — the failed device\'s node-down is never logged as cleared, though its dwell ends at the Alive reading', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    s.zw.removeNode(60, 'replaced');
    await r.poll();
    assert.ok(!r.zd.snapshot().some((x) => x.nodeId === 60), 'fixture guard: off the roster in the gap');
    r.tick(60);
    s.zw.addPending(60, 4);
    const n = r.joins();
    await r.poll();
    const back = r.zd.snapshot().find((x) => x.nodeId === 60)!;
    assert.deepEqual([back.status, back.ready, r.joins() - n], [4, false, 0], 'fixture guard: back Alive, interviewed, and no load asked');
    assert.equal(r.tick(60), false, 'fixture guard: the dwell ended at the Alive reading');
    assert.equal(r.cleared(60), false, 'the Log does not judge the id while it is interviewed');
    r.tick(60);
    s.zw.interview(60, P3, 4);
    await r.poll();
    assert.equal(r.swaps(60), 1, 'fixture guard: the load sent at its ready shows the swap');
    r.tick(60);
    assert.deepEqual(logOf(r, 60), ['node-down onset', 'status → alive', 'node 60\'s device changed in Home Assistant — its baselines + evidence discarded'],
      'through the gap and the interview: no "node-down cleared"');
  });
});

test('registry loads (v0.82.0): a replacement by the same product is judged once the load sent at its ready has run — the same device to Home Assistant, so its revival is logged as cleared then, not while it is interviewed', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    s.zw.removeNode(60, 'replaced');
    await r.poll();
    s.zw.addPending(60, 4);
    await r.poll();
    r.tick(60);
    assert.equal(r.cleared(60), false, 'fixture guard: held while interviewed');
    s.zw.interview(60, P1, 4);
    const n = r.joins();
    await r.poll();
    assert.deepEqual([r.joins() - n, r.swaps(60)], [1, 0], 'fixture guard: one load, no swap');
    r.tick(60);
    assert.equal(r.cleared(60), true, 'judged again after that load');
  });
});

test('registry loads (v0.82.0): a load sent while the replacement is still interviewed (a reconnect) does not lift the hold — Home Assistant has not filed its hardware ids yet', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    s.zw.removeNode(60, 'replaced');
    await r.poll();
    s.zw.addPending(60, 4);
    await r.poll();
    const n = r.joins();
    await r.reconnect();
    assert.equal(r.joins(), n + 1, 'fixture guard: a load ran while it reads not ready');
    r.tick(60);
    assert.equal(r.cleared(60), false, 'still held');
    s.zw.interview(60, P3, 4);
    await r.poll();
    r.tick(60);
    assert.deepEqual([r.swaps(60), r.cleared(60)], [1, false]);
  });
});

test('registry loads (v0.82.0): a node back from a roster blink reading ready is judged at once — its revival is logged as cleared at the next tick, though the load its ready asks for waits out the spacing', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    // Node 7's interview restarts and ends: a load, which starts the spacing.
    s.zw.nodes.get(7)!.ready = false;
    await r.poll();
    s.zw.nodes.get(7)!.ready = true;
    await r.poll();
    const n = r.joins();
    const was = s.zw.nodes.get(60)!;
    s.zw.nodes.delete(60);
    await r.poll();
    s.zw.nodes.set(60, { ...was, status: 4 });
    await r.poll();
    assert.equal(r.joins(), n, 'fixture guard: no load in the spacing');
    assert.ok(alive(r, 60), 'fixture guard: back Alive and ready');
    r.tick(60);
    assert.equal(r.cleared(60), true, 'judged at once');
  });
});

test('registry loads (v0.82.0): a node that reads not ready without leaving the roster (its interview restarted, or a driver restart that reads it from its cache) is judged as before — its revival is logged as cleared at the next tick', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    const x = s.zw.nodes.get(60)!;
    x.ready = false; x.status = 4;
    await r.poll();
    const n60 = r.zd.snapshot().find((y) => y.nodeId === 60)!;
    assert.deepEqual([n60.status, n60.ready], [4, false], 'fixture guard: Alive and not ready, on the roster throughout');
    r.tick(60);
    assert.equal(r.cleared(60), true);
  });
});

test('registry loads (v0.82.0): a replacement whose security bootstrap keeps the id off the roster past the eviction dwell (an S2 grant and PIN may take 240 s each) is evicted like a departure, and the load sent at its ready drops what it built while interviewed once more', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    s.zw.removeNode(60, 'replaced');
    await r.poll();
    skip += 4 * MIN;
    await r.poll();
    assert.equal(r.logs.some((l) => l.startsWith('node 60 left the network')), false, 'inside the dwell: kept');
    skip += 2 * MIN;
    await r.poll();
    assert.ok(r.logs.some((l) => l.startsWith('node 60 left the network')), 'past it: evicted');
    s.zw.addPending(60, 4);
    const n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1, 'the evicted id back asks for a load, which records the device Home Assistant kept');
    r.tick(60);
    r.build(60); r.build(60);
    assert.ok(r.zd.evidence(60).length > 0, 'fixture guard: the replacement builds evidence while interviewed');
    s.zw.interview(60, P3, 4);
    await r.poll();
    r.tick(60);
    assert.equal(r.zd.evidence(60).length, 0, 'the swap at its ready drops it');
    assert.deepEqual(logOf(r, 60), ['node-down onset', 'node 60 left the network — its baselines + evidence discarded',
      'node 60\'s device changed in Home Assistant — its baselines + evidence discarded'], 'no status line: the eviction forgot its status');
  }, 5 * MIN);
});

/** The add-on log's symptom lines, their dates out (v0.82.1). */
const symptomLines = (r: Run) => r.logs.filter((l) => l.startsWith('symptom ')).map((l) => l.replace(/ since=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/, ' since=…'));

test('the add-on log carries each symptom raised, and why one the data layer forgets has no end: its node left, its device changed, or another network took over (v0.82.1)', async () => {
  for (const [how, why] of [['evict', 'its node left the network'], ['swap', 'its device changed'], ['home', 'another network']] as const) {
    const s = baseSim();
    await withSim(s, async (r) => {
      raise(r, 60);
      const raised = 'symptom 60:node-down raised (crit) since=…';
      assert.deepEqual(symptomLines(r), [raised], `${how}: one line at the raise, none per tick`);
      // White-box: another node's, and a mesh one, which only a network change forgets.
      logged(r).set('7:rtt-degraded', { severity: 'watch', nodeId: 7, kind: 'rtt-degraded' });
      logged(r).set('mesh:mesh-interference', { severity: 'warn', nodeId: null, kind: 'mesh-interference' });
      // One whose id only begins like this node's, and a cluster this node heads.
      logged(r).set('600:rtt-degraded', { severity: 'watch', nodeId: 600, kind: 'rtt-degraded' });
      const { symptomState } = r.zd as unknown as { symptomState: SymptomState };
      const onHead = new Map([[60, Date.now()], [600, Date.now()]]); // a cluster it was a member of
      if (how !== 'home') symptomState.set('9:edge-cluster', { since: Date.now(), lastSeen: Date.now(), hits: 1, onHead });
      const shared = symptomState.shared!; // its part in the fault of another repeater, and another node's in its own
      for (const k of ['60:9', '600:9', '7:60', '7:600']) shared.set(k, { began: Date.now(), at: Date.now() });
      const problems = symptomState.problems!; // since when each has had one
      for (const n of [60, 600]) problems.set(`${n}:route-churn`, { first: 1, last: 1 });
      logged(r).set('60:edge-cluster', { severity: 'warn', nodeId: 60, kind: 'edge-cluster', since: Date.UTC(2026, 0, 2), members: [6, 7] });
      if (how === 'home') {
        s.zw.home = HOME_K;
        s.zw.nodes.clear();
        s.zw.nodes.set(1, { p: '271:1:1', ready: true, status: 4 });
        s.zw.setup(true);
        await r.poll();
        await r.poll();
      } else {
        s.zw.removeNode(60, how === 'evict' ? 'excluded' : 'replaced');
        await r.poll();
        if (how === 'evict') skip += 6 * MIN; else { s.zw.addPending(60); await r.poll(); s.zw.interview(60, P3, 4); }
        await r.poll();
      }
      const gone = `symptom 60:node-down dropped (${why}) since=…`, cluster = `symptom 60:edge-cluster dropped (${why}) since=… members=6,7`;
      assert.deepEqual(symptomLines(r), how === 'home'
        ? [raised, gone, `symptom 7:rtt-degraded dropped (${why})`, `symptom mesh:mesh-interference dropped (${why})`, `symptom 600:rtt-degraded dropped (${why})`, cluster]
        : [raised, gone, cluster], how);
      assert.equal(r.cleared(60), false, `${how}: and the Log says nothing cleared`);
      if (how !== 'home') assert.deepEqual([...onHead.keys()], [600], `${how}: whatever is on the id now was never in that cluster`);
      assert.deepEqual([...shared.keys()], how === 'home' ? [] : ['600:9', '7:600'], `${how}: nor had it, or has another node through it, a part in that fault`);
      assert.deepEqual([...problems.keys()], how === 'home' ? [] : ['600:route-churn'], `${how}: nor had it the old device's problem`);
      assert.deepEqual([...logged(r).keys()], how === 'home' ? [] : ['7:rtt-degraded', 'mesh:mesh-interference', '600:rtt-degraded'], how);
    }, 5 * MIN);
  }
});

test('the add-on log carries a symptom\'s end as the Log does: cleared, from the dwell start it was raised with (v0.82.1)', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    const at = r.logs.find((l) => l.startsWith('symptom 60:node-down raised'))!.split('since=')[1];
    s.zw.nodes.get(60)!.status = 4;
    await r.poll();
    assert.equal(r.tick(60), false, 'fixture guard: ended');
    assert.equal(r.cleared(60), true, 'fixture guard: the Log says so');
    assert.deepEqual(r.logs.filter((l) => l.startsWith('symptom ')).slice(1), [`symptom 60:node-down cleared since=${at}`]);
  });
});

const heldMark = (r: Run, n: number) => ((r.zd as unknown as { returnedUnready: Map<number, unknown> }).returnedUnready).has(n);
const logged = (r: Run) => (r.zd as unknown as { loggedSymptomKeys: Map<string, { severity: string; nodeId: number | null; kind: string; since?: number; members?: number[] }> }).loggedSymptomKeys;
/** Replace node 60 (node-down raised) and read the replacement back Alive and not ready. */
async function replacedBack(r: Run, s: Sim, status = 4): Promise<void> {
  raise(r, 60);
  s.zw.removeNode(60, 'replaced');
  await r.poll();
  s.zw.addPending(60, status);
  await r.poll();
}
/** Node 60 read Dead until its node-down is raised, then Alive again. */
async function dieAndRevive(r: Run, s: Sim): Promise<void> {
  s.zw.nodes.get(60)!.status = 3;
  await r.poll();
  let up = false;
  for (let i = 0; i < 30 && !up; i++) up = r.tick(60);
  assert.ok(up, 'fixture guard: node-down raised');
  s.zw.nodes.get(60)!.status = 4;
  await r.poll();
  r.tick(60);
}

test('registry loads (v0.82.0): a replacement whose interview has not ended is judged on what it raises itself — a node-down raised and ended after it came back is logged cleared, the failed device having had none logged', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    s.zw.removeNode(60, 'replaced');
    await r.poll();
    s.zw.addPending(60, 4);
    await r.poll();
    r.tick(60);
    await dieAndRevive(r, s);
    assert.equal(s.zw.nodes.get(60)!.ready, false, 'fixture guard: still interviewed');
    assert.equal(r.cleared(60), true);
  });
});

test('registry loads (v0.82.0): a key of another kind the replacement raises after it came back is judged while the failed device\'s node-down is held', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    await replacedBack(r, s);
    r.tick(60);
    logged(r).set('60:rtt-degraded', { severity: 'warn', nodeId: 60, kind: 'rtt-degraded' }); // raised after the return (white-box)
    r.tick(60);
    assert.equal(r.zd.events().some((e) => e.text === 'rtt-degraded cleared'), true, 'its end is logged');
    assert.equal(r.cleared(60), false, 'the failed device\'s node-down is still held');
    // A second roster blink keeps the first set: the key raised in between is not taken for the failed device's.
    logged(r).set('60:quiet-node', { severity: 'info', nodeId: 60, kind: 'quiet-node' });
    const was = s.zw.nodes.get(60)!;
    s.zw.nodes.delete(60);
    await r.poll();
    s.zw.nodes.set(60, was);
    await r.poll();
    r.tick(60);
    assert.equal(r.zd.events().some((e) => e.text === 'quiet-node cleared'), true);
  });
});

test('registry loads (v0.82.0): a key of another kind the failed device had logged is held too', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    logged(r).set('60:rtt-degraded', { severity: 'warn', nodeId: 60, kind: 'rtt-degraded' }); // white-box
    s.zw.removeNode(60, 'replaced');
    await r.poll();
    s.zw.addPending(60, 4);
    await r.poll();
    r.tick(60);
    assert.equal(r.zd.events().some((e) => e.text === 'rtt-degraded cleared'), false);
  });
});

test('registry loads (v0.82.0): an edge cluster the failed device headed is judged on its members while the replacement is held — the detector dropping it is logged cleared', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    logged(r).set('60:edge-cluster', { severity: 'warn', nodeId: 60, kind: 'edge-cluster' }); // white-box: shown, its dwell gone
    s.zw.removeNode(60, 'replaced');
    await r.poll();
    s.zw.addPending(60, 4);
    await r.poll();
    r.tick(60);
    assert.equal(r.zd.events().some((e) => e.text === 'edge-cluster cleared'), true);
    assert.equal(r.cleared(60), false);
  });
});

test('registry loads (v0.82.0): a replacement back Asleep, or back Dead and then Alive, while interviewed is held as one back Alive', async () => {
  for (const status of [1, 3]) {
    const s = baseSim();
    await withSim(s, async (r) => {
      await replacedBack(r, s, status);
      r.tick(60);
      s.zw.nodes.get(60)!.status = status === 3 ? 4 : 1;
      await r.poll();
      r.tick(60);
      assert.equal(r.cleared(60), false, `back with status ${status}`);
    });
  }
});

test('registry loads (v0.82.0): the hold lasts until the load sent at its ready — not lifted at the ready reading when the spacing holds that load, nor before the load\'s list has been read', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    await replacedBack(r, s);
    r.tick(60);
    s.zw.nodes.get(7)!.ready = false;
    await r.poll();
    s.zw.nodes.get(7)!.ready = true;
    await r.poll(); // node 7's ready load starts the spacing
    s.zw.interview(60, P3, 4);
    const n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n, 'fixture guard: held by the spacing');
    r.tick(60);
    assert.equal(r.cleared(60), false, 'not judged at the ready reading');
    skip += 61_000;
    const dg = gate();
    s.devicesGate = dg;
    const p = r.poll();
    await waitFor(() => dg.arrived);
    r.tick(60); // an engine tick while the load's list is out
    assert.equal(r.cleared(60), false, 'not judged while the load is out');
    dg.open();
    await p;
    r.tick(60);
    assert.deepEqual([r.swaps(60), r.cleared(60)], [1, false]);
  });
});

test('registry loads (v0.82.0): a load sent before the replacement reads ready that lands after the roster read it ready does not lift the hold — the poll\'s own second load does', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    await replacedBack(r, s);
    r.tick(60);
    const sg = gate();
    s.statusGate = sg;
    const p = r.poll();
    await waitFor(() => sg.arrived);
    const dg = gate();
    s.devicesGate = dg;
    r.ha.fireReady();
    await waitFor(() => dg.arrived);
    s.zw.interview(60, P3, 4);
    sg.open();
    await sleep(20);
    const dg2 = gate();
    s.devicesGate = dg2;
    dg.open();
    await waitFor(() => dg2.arrived);
    r.tick(60);
    assert.equal(r.cleared(60), false, 'not judged between the two loads');
    dg2.open();
    await p;
    r.tick(60);
    assert.deepEqual([r.swaps(60), r.cleared(60)], [1, false]);
  });
});

test('registry loads (v0.82.0): a replacement off the roster again and back ready inside the spacing is still held', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    await replacedBack(r, s);
    r.tick(60);
    s.zw.nodes.get(7)!.ready = false;
    await r.poll();
    s.zw.nodes.get(7)!.ready = true;
    await r.poll();
    const was = s.zw.nodes.get(60)!;
    s.zw.nodes.delete(60);
    await r.poll();
    s.zw.nodes.set(60, was);
    s.zw.interview(60, P3, 4);
    await r.poll();
    r.tick(60);
    assert.equal(r.cleared(60), false);
  });
});

test('registry loads (v0.82.0): an eviction or a home-id change drops the hold — a node on the id afterwards is judged on its own node-down', async () => {
  for (const how of ['evict', 'home'] as const) {
    const s = baseSim();
    await withSim(s, async (r) => {
      await replacedBack(r, s);
      assert.ok(heldMark(r, 60), 'fixture guard: held');
      if (how === 'evict') {
        s.zw.removeNode(60, 'excluded');
        await r.poll();
        skip += 6 * MIN;
        await r.poll();
      } else {
        s.zw.home = HOME_K;
        s.zw.nodes.clear();
        s.zw.nodes.set(1, { p: '271:1:1', ready: true, status: 4 });
        s.zw.setup(true);
        await r.poll();
        await r.poll();
      }
      assert.equal(heldMark(r, 60), false, how);
      s.zw.addPending(60, 4);
      await r.poll();
      r.tick(60);
      await dieAndRevive(r, s);
      assert.equal(r.cleared(60), true, how);
    }, 5 * MIN);
  }
});

test('registry loads (v0.82.0): a held key whose hold runs out while the replacement is interviewed is logged withdrawn unjudged, not cleared after the hold lifts', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    await replacedBack(r, s);
    r.tick(60);
    const now = Date.now();
    logged(r).set('60:missed-replies', { severity: 'warn', nodeId: 60, kind: 'missed-replies' }); // white-box: the failed device's held missed-replies
    (r.zd as unknown as { symptomState: Map<string, unknown> }).symptomState.set('60:missed-replies', { since: now - 3 * DAY, lastSeen: now - DAY - MIN, hits: 50, raised: true, held: true });
    // The mark was taken before the key existed here; take it again with the key.
    (r.zd as unknown as { returnedUnready: Map<number, Set<string>> }).returnedUnready.get(60)!.add('60:missed-replies');
    r.tick(60);
    s.zw.interview(60, P1, 4);
    await r.poll();
    r.tick(60);
    const lines = r.zd.events().filter((e) => e.text.startsWith('missed-replies')).map((e) => e.text);
    assert.deepEqual(lines, ['missed-replies withdrawn unjudged — its hold ran out with no verdict']);
  });
});

test('registry loads (v0.79.5): every node reading ready again in one poll (a driver restart) is one load; a node whose ready flaps costs one load a minute at most — a change inside the spacing waits for the first poll past it', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    for (const x of s.zw.nodes.values()) { x.ready = false; x.status = 0; }
    await r.poll();
    for (const x of s.zw.nodes.values()) { x.ready = true; x.status = 4; }
    let n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1, 'every node ready again: one load');
    // Node 7 flaps inside the minute.
    n = r.joins();
    for (let i = 0; i < 3; i++) {
      s.zw.nodes.get(7)!.ready = false;
      await r.poll();
      s.zw.nodes.get(7)!.ready = true;
      await r.poll();
    }
    assert.equal(r.joins(), n, 'held: no load inside the spacing');
    skip += 61_000;
    await r.poll();
    assert.equal(r.joins(), n + 1, 'the held change is loaded at the first poll past the spacing');
    skip += 61_000;
    await r.poll();
    assert.equal(r.joins(), n + 1, 'and only once');
  });
});

test('registry loads (v0.79.5): a node excluded and another product included on its id inside the eviction dwell, already interviewed when the roster next reads it, is a swap in that poll — an id off the roster reads not ready', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    s.zw.removeNode(60, 'excluded');
    await r.poll();
    assert.ok(!r.zd.snapshot().some((x) => x.nodeId === 60), 'precondition: off the roster');
    // Included and interviewed between two polls: HA restores the deleted device id with P3's hardware id.
    s.zw.add(60, P3, 4);
    const n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1);
    assert.equal(r.swaps(60), 1, 'the restored device with other hardware is a swap, in this poll');
    assert.equal(r.tick(60), false);
    assert.equal(r.cleared(60), false);
  });
});

test('registry loads (v0.79.5): a replace made while Home Assistant was restarting, answered with failed polls until the integration was set up, is a swap in the first poll that succeeds — not left to the next reconnect', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    // HA stops; the driver replaces node 60 by another product meanwhile.
    s.statusErr = 'HA WS error (unknown_command): Unknown command.';
    s.zw.nodes.set(60, { p: P3, ready: true, status: 4 });
    await r.reconnect(); // HA back: the reconnect's load reads the registry as stored
    assert.equal(r.swaps(60), 0, 'precondition: the stored registry shows no swap');
    await r.poll();      // the integration not set up yet
    s.zw.setup();        // setup: node 60 re-registered with P3's hardware id, the orphan swept
    s.statusErr = undefined;
    const n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1, 'the poll that succeeds after failed ones loads the registry');
    assert.equal(r.swaps(60), 1);
    assert.equal(r.tick(60), false);
    assert.equal(r.cleared(60), false, 'the failed device\'s node-down is not logged as cleared');
    skip += 61_000;
    await r.poll();
    assert.equal(r.joins(), n + 1, 'no further load once one was sent after the failures');
  });
});

test('registry loads (v0.79.5): a replace made while Home Assistant was restarting, the reconnect\'s own load read before the integration was set up and no poll failing, is a swap in the first poll that succeeds after the reconnect — one more load per reconnect, none for the first connection', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    let n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n, 'the first connection is no reconnect: the poll after it asks for no load');
    raise(r, 60);
    // HA stops; the driver replaces node 60 by another product meanwhile. No roster poll runs while it is down.
    s.zw.nodes.set(60, { p: P3, ready: true, status: 4 });
    await r.reconnect(); // HA back: the reconnect's own load reads the registry as stored
    assert.equal(r.swaps(60), 0, 'precondition: the stored registry shows no swap');
    s.zw.setup();        // setup after that load: node 60 re-registered with P3's hardware id, the orphan swept
    n = r.joins();
    await r.poll();      // succeeds: the entry is loaded, so set up
    assert.equal(r.joins(), n + 1, 'the first poll that succeeds after the reconnect loads the registry');
    assert.equal(r.swaps(60), 1, 'the swap is acted on in that poll');
    assert.equal(r.tick(60), false, 'the failed device\'s node-down is not carried onto the replacement');
    assert.equal(r.cleared(60), false, 'nor logged as cleared');
    skip += 61_000;
    await r.poll();
    assert.equal(r.joins(), n + 1, 'one load for the reconnect, not one a minute');
    // Another reconnect with nothing changed: its own load, then one more at the poll after it.
    await r.reconnect();
    n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1, 'the poll after the second reconnect loads once');
    skip += 61_000;
    await r.poll();
    assert.equal(r.joins(), n + 1, 'and only once');
    assert.equal(r.swaps(60), 1);
  });
});

test('registry loads (v0.79.5): a zwave_js entry reload a poll saw (not_loaded) is loaded by the poll that succeeds after it; the re-arm that follows loads nothing more', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    s.zw.nodes.set(60, { p: P3, ready: true, status: 4 });
    s.statusErr = 'HA WS error (not_loaded): Config entry E1 not loaded';
    await r.poll();
    s.zw.setup();
    s.statusErr = undefined;
    const n = r.joins();
    const k = rebuilt(r);
    await r.poll();
    assert.equal(r.swaps(60), 1, 'the swap is acted on in that poll');
    assert.equal(r.joins(), n + 1);
    await waitFor(() => r.logs.some((l) => l.includes('re-subscribing (zwave_js config entry reloaded)')), 8000, () => r.logs.join(' | '));
    await waitFor(() => rebuilt(r) > k, 8000, () => r.logs.join(' | '));
    assert.equal(r.joins(), n + 1, 'the re-arm for a reload a poll saw asks for no second load');
    assert.equal(r.cleared(60), false);
  });
});

test('registry loads (v0.79.5): a re-arm for a dead feed, with no reload seen, reloads the registry — a reload quicker than a poll re-registers nodes too', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    const n = r.joins();
    const k = rebuilt(r);
    await r.priv.rearmStatsFeeds('no statistics from any node for 10m');
    assert.ok(rebuilt(r) > k, 'precondition: the re-arm ran');
    assert.equal(r.joins(), n + 1);
  });
});

test('registry loads (v0.79.5): a fetch already out when the roster asks does not serve the ask — the poll fetches again and acts on the swap', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    raise(r, 60);
    s.zw.removeNode(60, 'replaced');
    s.zw.addPending(60);
    await r.poll(); // read while interviewing
    // The next poll's roster reply is held; a reconnect's fetch goes out meanwhile, before the interview ends.
    const sg = gate();
    s.statusGate = sg;
    const p = r.poll();
    await waitFor(() => sg.arrived);
    const dg = gate();
    s.devicesGate = dg;
    r.ha.fireReady();
    await waitFor(() => dg.arrived);
    s.zw.interview(60, P3, 4); // ready, registered with P3's hardware id
    sg.open();
    await sleep(20); // the poll reads the ready change and joins the fetch that is out
    dg.open();
    await p;
    assert.equal(r.swaps(60), 1, 'the swap is acted on in that poll');
    assert.equal(r.cleared(60), false);
  });
});

/* ── T2: a roster node with no record asks for one load ────────────────────── */

test('registry loads (v0.79.5): a node first included since the last load asks for one, so a later replace by another product is a swap', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    s.zw.add(70, P1);
    const n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1, 'the unrecorded node asked for a load');
    r.build(70); r.build(70);
    assert.ok(r.zd.evidence(70).length > 0, 'precondition');
    s.zw.replace(70, P3); // no poll between its steps
    await r.reconnect();
    assert.equal(r.swaps(70), 1);
    assert.equal(r.zd.evidence(70).length, 0, 'the failed device\'s evidence goes');
  });
});

test('registry loads (v0.79.5): an evicted node whose eviction a reconnect consumed while it was away asks for a load when it is back, so a later replace is a swap', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    s.zw.removeNode(60, 'excluded');
    await r.poll();
    skip += 6 * MIN;
    await r.poll();
    assert.ok(r.logs.some((l) => l.startsWith('node 60 left the network')), 'precondition: evicted');
    await r.reconnect(); // consumes the eviction while node 60 is away
    s.zw.add(60, P1);    // re-included, on the device id HA restores
    const n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1, 'back with no record: one load');
    assert.equal(r.swaps(60), 0, 'the return is no swap');
    r.build(60); r.build(60);
    s.zw.replace(60, P3);
    await r.reconnect();
    assert.equal(r.swaps(60), 1);
    assert.equal(r.zd.evidence(60).length, 0);
  });
});

test('registry loads (v0.79.5): an evicted id back on the roster before any load asks for one, in the poll that reads it back', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    s.zw.removeNode(60, 'excluded');
    await r.poll();
    skip += 6 * MIN;
    await r.poll();
    assert.ok(r.logs.some((l) => l.startsWith('node 60 left the network')), 'precondition: evicted');
    s.zw.add(60, P1);
    const n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1);
    assert.equal(r.swaps(60), 0);
  });
});

test('registry loads (v0.79.5): a roster node Home Assistant never registers asks once while it stays on the roster, and once more after it leaves and comes back', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    s.zw.nodes.set(80, { p: null, ready: true, status: 4 }); // on the roster, no device
    let n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1, 'one ask');
    for (let i = 0; i < 3; i++) await r.poll();
    assert.equal(r.joins(), n + 1, 'not one per poll');
    s.zw.nodes.delete(80);
    await r.poll();
    s.zw.nodes.set(80, { p: null, ready: false, status: 0 }); // back, not ready: no ready change to ask for
    n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1, 'back on the roster: asks again');
  });
});

/* ── T3: home-tagged records, and the bound network's devices only ─────────── */

/** A controller with another home id behind the same entry: the old network's
 *  devices stay listed (an unknown controller skips the setup sweep), node 1 re-registered. */
function newController(s: Sim): void {
  s.zw.home = HOME_K;
  s.zw.nodes.clear();
  s.zw.nodes.set(1, { p: '271:1:1', ready: true, status: 4 });
  s.zw.setup(true);
}

test('registry loads (v0.79.5): a home-id change under the same entry, the old network\'s devices kept — they hold no slot, and a node the new network includes on a reused id is no swap at the next load', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    newController(s);
    const n = r.joins();
    await r.poll(); // the home-id change
    assert.ok(r.logs.some((l) => l.startsWith(`controller home_id ${HOME} → ${HOME_K}`)), r.logs.join('\n'));
    assert.equal(r.joins(), n, 'the poll that reads the new home id loads nothing itself: the home-id branch asks for the load');
    await r.poll(); // the load it asked for
    assert.equal(r.joins(), n + 1);
    assert.equal(r.zd.deviceIdOf(60), null, 'the old network\'s node 60 holds no slot');
    assert.equal(r.zd.deviceIdOf(7), null);
    s.zw.add(7, P7);
    await r.poll();
    const dev7 = r.zd.deviceIdOf(7);
    assert.ok(dev7 != null && dev7 === s.zw.reg.getEntry([`${HOME_K}-7`], 'E1')?.id, `node 7 is on the new network's device (${dev7})`);
    r.build(7); r.build(7);
    const ev = r.zd.evidence(7).length;
    await r.reconnect();
    assert.equal(r.swaps(7), 0);
    assert.ok(r.zd.evidence(7).length >= ev, 'its evidence is kept');
  });
});

test('registry loads (v0.79.5): after the migrate_unique_id repair sweeps the old network\'s devices, the new network including node 60 is no swap', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    newController(s);
    await r.poll();
    await r.poll();
    s.zw.setup(false); // the repair fixed: the entry reloads and sweeps
    await r.reconnect();
    s.zw.add(7, P7); s.zw.add(60, P1);
    await r.poll();
    r.build(60); r.build(60);
    const ev = r.zd.evidence(60).length;
    await r.reconnect();
    assert.equal(r.swaps(60), 0);
    assert.ok(r.zd.evidence(60).length >= ev);
  });
});

test('registry loads (v0.79.5): a Home Assistant restart onto a new controller, its load landing before the roster shows the new home id, logs no swap', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    newController(s);
    await r.reconnect(); // the reconnect's load: the home id bound is still the old one
    await r.poll();      // the home-id change
    await r.poll();
    assert.equal(r.swaps(1) + r.swaps(7) + r.swaps(60), 0, r.logs.join('\n'));
  });
});

test('registry loads (v0.79.5): an add-on started on a registry that holds an older network\'s devices loads again once the home id is bound — the older network\'s node 60 then holds no slot; the new network\'s node 60 is no swap, is recorded at once, and its own replacement is one', async () => {
  const s = baseSim();
  newController(s);
  await withSim(s, async (r) => {
    assert.equal(r.zd.deviceIdOf(60), 'dev-3', 'precondition: the first load, before the home id was known, admitted the older network\'s device');
    const n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n + 1, 'the poll after the bind loads again');
    assert.equal(r.zd.deviceIdOf(60), null, 'with the home id known, the older network\'s node 60 holds no slot');
    s.zw.add(60, P1); // the new network includes node 60
    await r.poll();
    assert.equal(r.swaps(60), 0, 'the older network\'s record on the id is not this device\'s');
    r.build(60); r.build(60);
    s.zw.replace(60, P3); // no poll between its steps
    await r.reconnect();
    assert.equal(r.swaps(60), 1, 'recorded when it joined, so its own replacement is a swap');
    assert.equal(r.zd.evidence(60).length, 0);
  });
});

test('registry loads (v0.79.5): with the bound home id\'s devices not listed at all, every device is admitted, as before the home id is known', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    // Every device re-spelled under another home id while the roster still reports HOME.
    for (const d of s.reg.devices.values()) d.ids = d.ids.map((i) => i.replace(String(HOME), String(HOME_K)));
    await r.reconnect();
    assert.equal(r.zd.deviceIdOf(60), 'dev-3', 'admitted: no device of the bound home id is listed');
    assert.equal(r.swaps(60), 0, 'another home id\'s device is not compared with the record');
  });
});

test('registry loads (v0.79.5): another zwave_js entry\'s devices listed after this network\'s at a run\'s first load, before the home id is known, take no slot — and that load asks for no second one', async () => {
  const s = baseSim();
  // A second network on its own entry, registered after this one's devices.
  const other = new Zwave(s.reg, 'E2', HOME_K);
  other.add(1, '271:1:1');
  other.add(60, P7);
  await withSim(s, async (r) => {
    assert.equal(r.zd.deviceIdOf(60), 'dev-3', 'this network\'s node 60 holds the slot at the first load');
    assert.equal(r.zd.deviceIdOf(1), 'dev-1');
    const n = r.joins();
    await r.poll();
    assert.equal(r.joins(), n, 'no other home id was admitted: nothing to load again');
  });
});

test('homeIdOfDevice (v0.79.5): the home id of the identifier the node id is read from; none for a provisioning entry, a node id past the ceiling or another domain', () => {
  const dev = (...ids: string[]) => ({ id: 'd', identifiers: ids.map((x) => ['zwave_js', x]) });
  assert.equal(homeIdOfDevice(dev(`${HOME}-60`)), String(HOME));
  assert.equal(homeIdOfDevice(dev(`${HOME}-60-634:20548:13`)), String(HOME));
  assert.equal(homeIdOfDevice(dev(`${HOME}-60-2`)), String(HOME));
  assert.equal(homeIdOfDevice(dev('provision_12345-67890')), null);
  assert.equal(homeIdOfDevice(dev(`${HOME}-4001`)), null, 'past the Long Range ceiling: no node, so no home id');
  assert.equal(homeIdOfDevice({ id: 'd', identifiers: [['other', `${HOME}-60`]] }), null);
});

/* ── A misread interview, twice in one run (the stated limit) ──────────────── */

test('registry loads (v0.79.5): two different misreads in one run cost two resets — once for each misread value; the same misread again costs none', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    s.zw.reinterview(60, PM);
    await r.reconnect();
    s.zw.reinterview(60, P1);
    await r.reconnect();
    assert.equal(r.swaps(60), 1, 'the first misread');
    s.zw.reinterview(60, PM2);
    await r.reconnect();
    s.zw.reinterview(60, P1);
    await r.reconnect();
    assert.equal(r.swaps(60), 2, 'another misread value: another reset');
    s.zw.reinterview(60, PM);
    await r.reconnect();
    s.zw.reinterview(60, P1);
    await r.reconnect();
    assert.equal(r.swaps(60), 2, 'a value already seen: none');
  });
});

/* ── The node's cached configuration parameters across a swap (v0.79.5) ───── */

test('config parameters (v0.79.5): a swap on the device id Home Assistant restores, with other hardware ids, drops the node\'s cached parameters — the new product is not offered the old one\'s', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    r.zd.requestConfigParams(60);
    await waitFor(() => r.zd.configParams(60).status === 'ready');
    assert.equal(r.zd.configParams(60).params[0]?.label, `param of ${HOME}-60-${P1}`, 'precondition: the old product\'s parameters cached');
    const devBefore = r.zd.deviceIdOf(60);
    s.zw.removeNode(60, 'excluded');
    await r.poll();
    s.zw.add(60, P3, 4); // HA restores the deleted device id with P3's hardware id
    await r.poll();
    assert.equal(r.swaps(60), 1, 'precondition: a swap');
    assert.equal(r.zd.deviceIdOf(60), devBefore, 'precondition: the same device id, so the device-id prune does not fire');
    assert.equal(r.zd.configParams(60).status, 'idle', 'the old product\'s parameters are gone');
    r.zd.requestConfigParams(60);
    await waitFor(() => r.zd.configParams(60).status === 'ready');
    assert.equal(r.zd.configParams(60).params[0]?.label, `param of ${HOME}-60-${P3}`, 'asked again: the new product\'s');
  });
});

test('config parameters (v0.79.5): an answer for the old device that lands after the node\'s device changed is not stored — the next request asks again', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    const g = gate();
    s.configGate = g;
    r.zd.requestConfigParams(60);
    await waitFor(() => g.arrived);
    assert.equal(r.zd.configParams(60).status, 'loading', 'precondition: the fetch is out');
    // replace_failed_node by another product: added, read while interviewing, then ready.
    s.zw.removeNode(60, 'replaced');
    s.zw.addPending(60);
    await r.poll();
    s.zw.interview(60, P3, 4);
    await r.poll();
    assert.equal(r.swaps(60), 1, 'precondition: a swap');
    g.open(); // the old device's answer lands now
    await sleep(50);
    assert.equal(r.zd.configParams(60).status, 'idle', 'not stored as the new device\'s parameters');
    r.zd.requestConfigParams(60);
    await waitFor(() => r.zd.configParams(60).status === 'ready');
    assert.equal(r.zd.configParams(60).params[0]?.label, `param of ${HOME}-60-${P3}`);
  });
});

test('config parameters (v0.79.5): an answer for a fetch a write invalidated is not stored — the parameters are asked again after the write', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    const g = gate();
    s.configGate = g;
    r.zd.requestConfigParams(60);
    await waitFor(() => g.arrived);
    r.zd.invalidateConfigParams(60); // a set_config_parameter write succeeded meanwhile
    g.open();
    await sleep(50);
    assert.equal(r.zd.configParams(60).status, 'idle', 'the answer from before the write is dropped');
  });
});

test('config parameters (v0.79.5): a failure for a fetch the node\'s device change dropped is not stored either — no error is shown for the new device', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    const g = gate();
    s.configGate = g;
    s.configErr = 'node 60 is not ready';
    r.zd.requestConfigParams(60);
    await waitFor(() => g.arrived);
    s.zw.removeNode(60, 'replaced');
    s.zw.addPending(60);
    await r.poll();
    s.zw.interview(60, P3, 4);
    await r.poll();
    assert.equal(r.swaps(60), 1, 'precondition: a swap');
    g.open();
    await sleep(50);
    assert.equal(r.zd.configParams(60).status, 'idle', 'the old device\'s failure is not the new one\'s');
  });
});

test('config parameters (v0.79.5): a replacement starting its interview is not offered the failed product\'s parameters — a ready change drops the cache, whatever the registry shows yet', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    r.zd.requestConfigParams(60);
    await waitFor(() => r.zd.configParams(60).status === 'ready');
    assert.equal(r.zd.configParams(60).params[0]?.label, `param of ${HOME}-60-${P1}`, 'precondition: the failed product\'s parameters cached');
    // replace_failed_node by another product: the new node is added and read while interviewing.
    s.zw.removeNode(60, 'replaced');
    s.zw.addPending(60);
    await r.poll();
    assert.equal(r.zd.snapshot().find((x) => x.nodeId === 60)?.ready, false, 'precondition: read while interviewing');
    assert.equal(r.zd.configParams(60).status, 'idle', 'the failed product\'s parameters are gone at once');
  });
});

test('config parameters (v0.79.5): parameters fetched while a node was interviewing are asked again once it reads ready', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    s.zw.addPending(61);
    await r.poll();
    r.zd.requestConfigParams(61);
    await waitFor(() => r.zd.configParams(61).status === 'ready');
    assert.equal(r.zd.configParams(61).params[0]?.label, 'param of none', 'precondition: fetched before its hardware ids were known');
    s.zw.interview(61, P3, 4);
    await r.poll();
    assert.equal(r.zd.configParams(61).status, 'idle', 'the interview done drops what was read so far');
    r.zd.requestConfigParams(61);
    await waitFor(() => r.zd.configParams(61).status === 'ready');
    assert.equal(r.zd.configParams(61).params[0]?.label, `param of ${HOME}-61-${P3}`, 'asked again: the interviewed product\'s');
  });
});

test('config parameters (v0.79.5): another product included on the freed id while Home Assistant was down — the device id it restores, ready on both sides — loses the old product\'s parameters with the swap', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    r.zd.requestConfigParams(60);
    await waitFor(() => r.zd.configParams(60).status === 'ready');
    assert.equal(r.zd.configParams(60).params[0]?.label, `param of ${HOME}-60-${P1}`, 'precondition: the old product\'s parameters cached');
    const devBefore = r.zd.deviceIdOf(60);
    // HA down: node 60 excluded and another product included on its id; no roster poll runs meanwhile.
    s.zw.removeNode(60, 'excluded');
    s.zw.add(60, P3, 4);
    await r.reconnect();
    await r.poll();
    assert.equal(r.swaps(60), 1, 'precondition: a swap');
    assert.equal(r.zd.deviceIdOf(60), devBefore, 'precondition: the device id Home Assistant restores, so the device-id prune does not drop them');
    assert.equal(r.zd.snapshot().find((x) => x.nodeId === 60)?.ready, true, 'precondition: ready on both sides, so no ready change drops them');
    assert.equal(r.zd.configParams(60).status, 'idle', 'the swap drops the old product\'s parameters');
  });
});

test('registry loads (v0.79.6 review): a roster node whose own-device record is another home id\'s asks for one load though a device is listed for it, and none after', async () => {
  const s = baseSim();
  await withSim(s, async (r) => {
    // Every device re-spelled under another home id while the roster still
    // reports HOME, and a load that admits them (none of HOME's is listed):
    // the records it makes are another home id's.
    for (const d of s.reg.devices.values()) d.ids = d.ids.map((i) => i.replace(String(HOME), String(HOME_K)));
    skip += 61_000;
    s.statusErr = 'HA WS error (unknown_error): boom';
    await r.poll();
    s.statusErr = undefined;
    await r.poll();                       // succeeds after a failed one: the load runs in it
    assert.equal(r.zd.deviceIdOf(60), 'dev-3', 'precondition: a device listed for node 60');
    const n = r.joins();
    for (let i = 0; i < 4; i++) { skip += 2_000; await r.poll(); }
    assert.equal(r.joins() - n, 1, 'one load for the ids with no record of this network, then none');
  });
});
