// Shared fixtures for missed-replies (v0.82.0): the coarse-tier shapes the
// detector judges, and one run of the real detector for tests that need the
// symptom it publishes.
import { detectSymptoms, DWELL_MS, type DetectInput, type Symptom, type SymptomState } from '../src/zwave/symptoms';
import type { BaselineStore, RateNormal, ContNormal } from '../src/zwave/baselines';
import { NodeStatus, type NodeSnapshot, type ControllerSnapshot } from '../src/types';
import { COARSE_BUCKET_MS, type CoarseBucket, type EvidenceSample } from '../src/zwave/evidenceStore';

export const T = 1_000_000_000_000;
export const H = COARSE_BUCKET_MS;
/** The bucket `T` falls in: `T` is 1 000 000 ms (16 min 40 s) into it. */
export const B0 = Math.floor(T / H) * H;
export const MIN = 60_000;
export const DAY = 86_400_000;

export function node(id: number, over: Partial<NodeSnapshot> = {}): NodeSnapshot {
  return {
    nodeId: id, deviceId: 'd' + id, name: `Node ${id}`, area: null, status: NodeStatus.Alive,
    statusLabel: 'alive', ready: true, isRouting: true, isListening: true, isLongRange: false,
    isController: id === 1, isSecure: true, securityClass: 'S2', manufacturer: null, model: null,
    battery: null, firmware: null, stats: {} as never, entities: [], ...over,
  };
}

/** One full coarse bucket `k` half-hours before the current one. */
export function bucket(k: number, c: { tx?: number; to?: number; rx?: number } = {}): CoarseBucket {
  return {
    t0: B0 - k * H, n: 180, freshN: 180, invalidW: 0, dTx: c.tx ?? 0, dTimeout: c.to ?? 0, dDropTx: 0, dRx: c.rx ?? 0,
    flaps: 0, routeChanges: 0, s2: 0, s2N: 0, rssiN: 0, rssiSum: 0, rssiMin: null, rssiMax: null, rttN: 0, rttSum: 0, rateMin: null,
  };
}
export const ring = (...bs: CoarseBucket[]): CoarseBucket[] => [...bs].sort((a, b) => a.t0 - b.t0);

/** Node 16's live shape on 12-14: 72 acknowledged sends, 48 replies missing,
 *  every one of the 18 half-hours with a send missed at least once. */
export function node16(): CoarseBucket[] {
  const out: CoarseBucket[] = [];
  for (let i = 0; i < 18; i++) out.push(bucket(1 + 2 * i, { tx: 4, to: i < 12 ? 3 : 2, rx: 1 }));
  return ring(...out);
}

export function baselines(): BaselineStore {
  const timeout: RateNormal = { rate: 0.02, trials: 500, ready: true, days: 5 };
  const cont: ContNormal = { median: 30, scale: 8, ready: true, days: 5 };
  return {
    path: '/x', observe() {}, resetNode() {}, reset() {}, load() {}, save() {},
    timeoutNormal: () => timeout, rssiNormal: () => cont, rttNormal: () => cont,
  } as unknown as BaselineStore;
}

export function input(now: number, coarse: Record<number, CoarseBucket[]>, opts: { nodes?: NodeSnapshot[]; sweepMs?: number; recent?: (id: number) => EvidenceSample[] } = {}): DetectInput {
  return {
    now,
    nodes: opts.nodes ?? [node(1), node(16)],
    controller: { backgroundRSSI: [] } as unknown as ControllerSnapshot,
    baselines: baselines(),
    latest: () => undefined, recent: opts.recent ?? (() => []),
    controllerSamples: () => [], coverage: () => null, rateRun: () => null, rttSeed: () => null,
    ...(opts.sweepMs != null ? { sweepMs: opts.sweepMs } : {}),
    recordingSince: () => now - 30 * DAY,
    sleeperWatch: () => null, duplicateBursts: () => [],
    coarse: (id) => coarse[id] ?? [],
  };
}

export const mr = (out: Symptom[], id = 16): Symptom | undefined => out.find((s) => s.kind === 'missed-replies' && s.nodeId === id);

/** Two ticks a dwell apart, on a fresh state: whether it raised. */
export function raises(coarse: CoarseBucket[], opts: { nodes?: NodeSnapshot[]; sweepMs?: number; id?: number } = {}): Symptom | undefined {
  const state: SymptomState = new Map();
  detectSymptoms(input(T, { [opts.id ?? 16]: coarse }, opts), state);
  return mr(detectSymptoms(input(T + DWELL_MS, { [opts.id ?? 16]: coarse }, opts), state), opts.id);
}

export const KEY = '16:missed-replies';
/** A raised entry, matured an hour ago and judged 10 s ago. */
export const matured = () => ({ since: T - 3_600_000, lastSeen: T - 10_000, hits: 300, raised: true as const });

/** The symptom the detector publishes for node 16's live shape. */
export function raisedMissedReplies(): Symptom {
  const s = raises(node16());
  if (!s) throw new Error('fixture: node 16 did not raise');
  return s;
}
