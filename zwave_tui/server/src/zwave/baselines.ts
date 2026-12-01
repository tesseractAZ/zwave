/**
 * Per-node learned BASELINES (M3, DESIGN.md §3.2) — each node's "normal" for the
 * signals the symptom engine compares against, learned from the evidence stream
 * and persisted so restarts and power blips don't reset weeks of learning.
 *
 * The design review's load-bearing lesson: ONE statistic does not fit all
 * series. This module keeps THREE per series-class:
 *
 *  - COUNTING series (timeoutResponse rate): a decayed Poisson rate λ =
 *    Σevents / Σtrials over a minimum-traffic denominator. Never median/MAD —
 *    a mostly-zero series has MAD 0, which would make any nonzero reading look
 *    infinitely anomalous. Anomaly = the Poisson upper tail (in symptoms.ts).
 *  - CONTINUOUS series (rssi, rtt): median + MAD via a fixed-bin decayed
 *    histogram, with a MAD FLOOR tied to instrument precision (≥3 dB rssi,
 *    ≥1 EMA-step rtt) so a degenerate low-dispersion band can't manufacture an
 *    unbounded z-score. Fed FRESH observations only (a re-sampled driver EMA
 *    carries no new information — pseudo-replication collapses dispersion).
 *  - DISCRETE series (routeKey): handled by the detectors directly (categorical
 *    change/dwell), not here.
 *
 * Bands: normals are split into TIME-OF-DAY bands — interference is diurnal
 * (a baby monitor at night must not poison the daytime baseline). rssi/rtt are
 * additionally reset on a routeKey change (a new route legitimately shifts both;
 * the sanctioned minimum vs full per-route stratification).
 *
 * Honest learning units: a band GRADUATES (its detectors may fire) only after
 * it has seen enough INDEPENDENT observations across ≥K distinct calendar days —
 * not raw 10 s snapshots, which are ~99 % autocorrelated. A dormant band renders
 * `learning (d/K days)`, never a fabricated prior.
 *
 * Baseline lifecycle: windows inside an active symptom's dwell (including the
 * pre-emission arming window) are QUARANTINED from updates (the baseline must
 * not chase the pathology), though a route change still empties the rssi and
 * rtt bands once the new route has carried two transmissions in a row, each on
 * its own sample (v0.80.1, below); aggregates DECAY slowly so genuine
 * improvements are eventually absorbed; and a home-id change (everything), or a
 * node leaving the
 * mesh or its own device changing in Home Assistant (that node, v0.79.5),
 * forces a reset. A route change empties that node's rssi and rtt bands, all
 * six (see Bands above), and leaves its timeout rate alone; a re-interview HA
 * keeps on the node's device resets nothing, and the decay absorbs a lasting
 * shift. One that misreads the node's hardware ids is filed under a new device
 * (zwaveData forgetSwappedDevice): a reset once for each misread value while
 * the add-on runs, none when the correct read comes before the next registry
 * load (a restart between the misread and the correct read costs a second).
 *
 * The route reset has a cost: a band needs ~23 fresh readings to graduate,
 * about 12 days at sweep cadence, so a node that re-routes even weekly never
 * has a learned RTT normal (23 of 38 nodes on the reference mesh, 2026-11-13).
 * rtt-degraded judges such a node against a fixed ceiling instead
 * (symptoms.ts `RTT_CEILING_MS`, v0.79.0).
 *
 * Because of the quarantine, a permanently-symptomatic node's baseline FREEZES
 * at its last-healthy normal — accepted (v0.14 review): that keeps a
 * genuinely-broken node that stays on its route flagged against its own healthy
 * history rather than normalizing the fault. A route change is honoured while
 * quarantined too (v0.80.1), once the new route has carried two transmissions
 * in a row, each on its own sample: the first records the route as pending (in
 * memory, so a restart forgets it), the second empties the six rssi and rtt
 * bands and re-stamps the key, one on a third route replaces it, and a sample
 * back on the stored route drops the pending one. A sample with no transmission
 * on the new route, such as the node's own report, neither records nor confirms
 * one, so a one-sample excursion (our own read failing over once) keeps the
 * normal and the breach, unless a sample catches the next transmission's
 * commandsTX (the return's, or one on a third route) before the route it
 * produced (the sampler's settle rule defers a node at most one tick in a row):
 * that sample reads the pending route with a transmission and confirms it. The
 * cost: a failover that carries two transmissions in a row, each on its own
 * sample, during a breach empties the bands all the same. rtt-degraded then
 * judges a node a confirmation probe can reach by `rttYardstick`'s 300 ms
 * ceiling, so a breach whose average is under it lets go, while one over it
 * keeps the breach; a FLiRS or sleeping node is not judged on RTT until the new
 * route's band graduates. Once the breach is released, the slow readings that
 * follow may be learned as the normal of whichever route the node is on, the
 * stored route's included once the node returns to it (its first unquarantined
 * sample there re-stamps it and empties its bands). Unquarantined, the first
 * sample on a new route empties the bands, fresh or not, as before.
 * DESIGN's bounded-quarantine/forced-re-baseline-after-K-weeks is a
 * future refinement, not needed for correctness.
 */

import type { IdentityChoice, IdentityDecision } from './homeTag';
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { readHomeTag, tagToWrite, archiveLiveFile, hasArchiveFor, restoreArchive } from './homeTag';
import type { LogSink } from '../logger';
import { uptime as osUptime } from 'node:os';
import type { EvidenceSample } from './evidenceStore';

/** Time-of-day bands: 6 × 4 h — diurnal resolution without over-fragmenting. */
export const N_BANDS = 6;
export function bandOf(t: number): number {
  // Local hour → band. Uses the wall clock; a pre-NTP boot can misband a few
  // samples, which the decay + multi-day graduation absorb.
  const hour = new Date(t).getHours();
  return Math.min(N_BANDS - 1, Math.floor(hour / (24 / N_BANDS)));
}

/** RSSI histogram: 2 dB bins from −120 to −20 dBm. */
const RSSI_LO = -120;
const RSSI_HI = -20;
const RSSI_BIN = 2;
const RSSI_NBINS = (RSSI_HI - RSSI_LO) / RSSI_BIN; // 50
/** RTT histogram: 41 log-ish bins, fine near 0 and coarser past 1 s. */
const RTT_EDGES = ((): number[] => {
  const e: number[] = [];
  for (let ms = 0; ms <= 100; ms += 10) e.push(ms); // 0..100 by 10
  for (let ms = 125; ms <= 500; ms += 25) e.push(ms); // 100..500 by 25
  for (let ms = 600; ms <= 2000; ms += 100) e.push(ms); // 500..2000 by 100
  e.push(Infinity);
  return e;
})();

/** MAD floors (instrument precision, RESEARCH §1.11) — a MAD below the floor is
 *  "insufficient dispersion evidence", scaled UP to the floor for z-scoring. */
export const RSSI_MAD_FLOOR = 3; // dB
export const RTT_MAD_FLOOR = 8; // ms (~1 EMA step at typical RTTs)

/** Minimum independent observations AND distinct days before a band graduates. */
const MIN_OBS = 20;
const MIN_DAYS = 3;
/** Per-observation decay — gentle; effective memory ~1/α observations. */
const DECAY = 0.01;
/** Distinct-day ring cap (graduation only needs ≥ MIN_DAYS). */
const DAYS_RING = 10;

export interface RateBaseline {
  /** Decayed Σ events (e.g. timeouts). */
  events: number;
  /** Decayed Σ trials (commandsTX). */
  trials: number;
  /** Decayed independent-observation count. */
  obs: number;
  /** Distinct day-indices seen (bounded). */
  days: number[];
}

export interface HistBaseline {
  /** Decayed bin counts. */
  bins: number[];
  obs: number;
  days: number[];
}

export interface NodeBaseline {
  timeout: RateBaseline[]; // [band]
  rssi: HistBaseline[]; // [band]
  rtt: HistBaseline[]; // [band]
  /** routeKey the rssi/rtt histograms were learned under; a change resets them. */
  routeKey: string | null;
}

/** A learned rate normal, or null when the band hasn't graduated. */
export interface RateNormal {
  rate: number; // events per trial
  trials: number; // decayed denominator (confidence)
  ready: boolean;
  days: number;
}

/** A learned continuous normal, or not-ready. */
export interface ContNormal {
  median: number;
  /** MAD raised to at least the instrument-precision floor. */
  scale: number;
  ready: boolean;
  days: number;
}

export interface BaselineStoreOptions {
  path: string;
  maxAgeMs?: number; // discard a whole file older than this (0 = never; baselines are long-lived)
  bootGraceMs?: number; // kept: baselines are age-judgment-free, boot-grace does NOT drop them
  now?: () => number;
  uptimeMs?: () => number;
  /** Widened to LogSink (v0.53.0) so a failed save can claim `error` — it was
   *  the only report of a store that stopped persisting, and it vanished at
   *  `log_level: warning` along with the routine chatter. */
  log?: LogSink;
}

export interface BaselineStore {
  readonly path: string;
  /**
   * Fold one evidence sample into the node's baselines. `quarantined` = the node
   * has an active symptom → fold nothing (don't chase the pathology); a route
   * change is still honoured once the new route has carried two transmissions
   * in a row, each on its own sample (v0.80.1). Returns nothing; mutates in
   * place.
   */
  observe(nodeId: number, s: EvidenceSample, quarantined: boolean): void;
  /** The learned timeout-rate normal for a node's current-time band. */
  timeoutNormal(nodeId: number, at: number): RateNormal | null;
  /** The learned rssi normal for a node's current-time band. */
  rssiNormal(nodeId: number, at: number): ContNormal | null;
  /** The learned rtt normal for a node's current-time band. */
  rttNormal(nodeId: number, at: number): ContNormal | null;
  /** Drop ONE node's learned normals. Correct after the node leaves the mesh:
   *  a later re-include on the same id is a DIFFERENT device, and comparing it
   *  against a stranger's baseline is how the engine invents symptoms. */
  resetNode(nodeId: number): void;
  /** Drop everything (home-id change) and rewrite disk immediately. */
  reset(): void;
  load(): void;
  save(): void;
  /** Bind the live controller identity. The first known id validates what was
   *  restored; a CHANGE parks the store (memory wiped, saves latched off, file
   *  untouched) and waits for `resolveIdentity`. */
  bindHomeId(id: number): void;
  /** The identity decision waiting on the operator, or null. */
  pendingIdentity(): IdentityDecision | null;
  /** Answer it. `fresh` archives the previous network's file and starts over;
   *  `keep` re-adopts it under the live identity. False = still pending (the
   *  archive failed, so saves stay latched rather than overwrite it). */
  resolveIdentity(choice: IdentityChoice): boolean;
}

interface Persisted {
  v: number;
  savedAt: number;
  /** Controller these normals were learned on. OPTIONAL, and NOT a schema bump
   *  — the gate below is a strict `!== SCHEMA_V`, so bumping would discard
   *  every install's baselines. Absent reads as UNKNOWN ⇒ adopted. */
  homeId?: number | null;
  nodes: Record<string, NodeBaseline>;
}

const SCHEMA_V = 1;
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days — baselines are long-lived
const DEFAULT_BOOT_GRACE_MS = 180 * 1000;

function emptyRate(): RateBaseline {
  return { events: 0, trials: 0, obs: 0, days: [] };
}
function emptyHist(nbins: number): HistBaseline {
  return { bins: new Array(nbins).fill(0), obs: 0, days: [] };
}
function emptyNode(): NodeBaseline {
  return {
    timeout: Array.from({ length: N_BANDS }, emptyRate),
    rssi: Array.from({ length: N_BANDS }, () => emptyHist(RSSI_NBINS)),
    rtt: Array.from({ length: N_BANDS }, () => emptyHist(RTT_EDGES.length - 1)),
    routeKey: null,
  };
}

function dayIndex(t: number): number {
  return Math.floor(t / 86_400_000);
}
function noteDay(days: number[], day: number): void {
  if (days.length && days[days.length - 1] === day) return;
  if (days.includes(day)) return;
  days.push(day);
  if (days.length > DAYS_RING) days.shift();
}

function rssiBin(dbm: number): number {
  if (dbm < RSSI_LO || dbm > RSSI_HI) return -1;
  return Math.min(RSSI_NBINS - 1, Math.floor((dbm - RSSI_LO) / RSSI_BIN));
}
function rttBin(ms: number): number {
  for (let i = 0; i < RTT_EDGES.length - 1; i++) {
    if (ms < RTT_EDGES[i + 1]) return i;
  }
  return RTT_EDGES.length - 2;
}
/** Representative value at a histogram bin's center. */
function rssiCenter(i: number): number {
  return RSSI_LO + i * RSSI_BIN + RSSI_BIN / 2;
}
function rttCenter(i: number): number {
  const hi = RTT_EDGES[i + 1] === Infinity ? RTT_EDGES[i] + 100 : RTT_EDGES[i + 1];
  return (RTT_EDGES[i] + hi) / 2;
}

/** Weighted median + MAD from a decayed histogram, with the precision floor. */
function histStats(h: HistBaseline, center: (i: number) => number, madFloor: number): ContNormal | null {
  const ready = h.obs >= MIN_OBS && h.days.length >= MIN_DAYS;
  const total = h.bins.reduce((a, b) => a + b, 0);
  if (total <= 0) return { median: 0, scale: madFloor, ready: false, days: h.days.length };
  // Weighted median.
  const half = total / 2;
  let acc = 0;
  let median = center(0);
  for (let i = 0; i < h.bins.length; i++) {
    acc += h.bins[i];
    if (acc >= half) {
      median = center(i);
      break;
    }
  }
  // MAD: weighted median of |center - median|. Build a small deviation list.
  const devs: { d: number; w: number }[] = [];
  for (let i = 0; i < h.bins.length; i++) {
    if (h.bins[i] > 0) devs.push({ d: Math.abs(center(i) - median), w: h.bins[i] });
  }
  devs.sort((a, b) => a.d - b.d);
  let dacc = 0;
  let mad = 0;
  for (const { d, w } of devs) {
    dacc += w;
    if (dacc >= half) {
      mad = d;
      break;
    }
  }
  // 1.4826·MAD ≈ σ for a normal; floor it to instrument precision.
  const scale = Math.max(1.4826 * mad, madFloor);
  return { median, scale, ready, days: h.days.length };
}

export function createBaselineStore(opts: BaselineStoreOptions): BaselineStore {
  const path = opts.path;
  const tmp = `${path}.tmp`;
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const bootGraceMs = opts.bootGraceMs ?? DEFAULT_BOOT_GRACE_MS;
  const now = opts.now ?? Date.now;
  const uptimeMs = opts.uptimeMs ?? (() => osUptime() * 1000);
  const log: LogSink = opts.log ?? (() => {});

  const map = new Map<number, NodeBaseline>();
  /** nodeId → a route a quarantined node's fresh sample has used once, not yet
   *  confirmed by a second (v0.80.1). In memory only: a restart forgets it. */
  const pendingRoute = new Map<number, string>();
  let dirty = false;
  /** Set even when the payload is rejected below — see homeTag.ts. */
  let loadedHomeId: number | null = null;
  let boundHomeId: number | null = null;
  let persistBlocked = false;
  /** The foreign id awaiting an operator decision (null = none pending). */
  let pendingPrevious: number | null = null;
  /** A decision is open. Separate from pendingPrevious, which is legitimately
   *  null for a returning stick with nothing live to conflict with. */
  let pendingAsked = false;

  const nodeOf = (id: number): NodeBaseline => {
    let n = map.get(id);
    if (!n) {
      n = emptyNode();
      map.set(id, n);
    }
    return n;
  };

  /** Decay a rate baseline toward 0 by one observation-step, then add. */
  function foldRate(r: RateBaseline, events: number, trials: number, at: number): void {
    r.events = r.events * (1 - DECAY) + events;
    r.trials = r.trials * (1 - DECAY) + trials;
    r.obs = r.obs * (1 - DECAY) + 1;
    noteDay(r.days, dayIndex(at));
  }
  function foldHist(h: HistBaseline, bin: number, at: number): void {
    if (bin < 0 || bin >= h.bins.length) return;
    for (let i = 0; i < h.bins.length; i++) h.bins[i] *= 1 - DECAY;
    h.bins[bin] += 1;
    h.obs = h.obs * (1 - DECAY) + 1;
    noteDay(h.days, dayIndex(at));
  }

  return {
    path,

    observe(nodeId, s, quarantined): void {
      // A ROUTE CHANGE IS HONOURED WHILE QUARANTINED (v0.80.1). The route block
      // below ran after the quarantine return, and quarantine holds every node
      // whose RTT average is over the line (zwaveData's qRtt), so the first
      // slow reading on a new route was quarantined on its own tick. The wipe
      // never ran, and the node was judged against its old route's normal for
      // as long as each reading on the new route stayed over that line: on the
      // reference mesh a node at 61 ms one hop out was held to the 57 ms line
      // of its old direct route, and the recommendation sensor named it for a
      // repeater. The route block now runs first, and a quarantined sample
      // still folds nothing; a route change still leaves the timeout rate
      // alone. A quarantined sample makes no entry for a node with none: there
      // is nothing to wipe, and the first sample it folds adopts the route.
      const n = quarantined ? map.get(nodeId) : nodeOf(nodeId);
      if (n == null) return;
      // rssi/rtt — reset on a route change (a new route legitimately shifts
      // both); folded below from FRESH observations only.
      //
      // BOTH ENDPOINTS MUST BE KNOWN (v0.47.0). This was a bare `!==`, and the
      // driver reports statistics with NO `lwr` at all — `routeKeyOfLwr`
      // returns null for those. So a node routed via `r4` whose next sample
      // simply omitted the route saw `null !== 'r4'` and had all six bands
      // wiped; the sample after that flipped it back and wiped them again. Two
      // full resets for ZERO re-routing.
      //
      // This is the identical hazard `isRouteChange` was written and tested to
      // prevent for the route-churn DETECTOR (see the comment at its call site
      // in zwaveData: "a route we cannot see has not moved; we have merely
      // stopped watching it"). That rule was applied to the detector and not
      // to this, the far more destructive consumer — a miscounted churn event
      // needs four to fire a symptom, while one spurious wipe here costs the
      // node every band it had learned.
      //
      // An UNKNOWN route leaves the stored key alone: we have stopped watching,
      // not moved. A first observation adopts the key without wiping, because
      // there is nothing yet to wipe.
      if (s.routeKey != null) {
        if (s.routeKey === n.routeKey) pendingRoute.delete(nodeId);
        if (n.routeKey != null && s.routeKey !== n.routeKey) {
          // TWO TRANSMISSIONS WHILE QUARANTINED, EACH ON ITS OWN SAMPLE
          // (v0.80.1). One sample is not a new route: our own verification or
          // confirmation read can fail over once on a suspect node and come
          // straight back, and a wipe on that sample could let a real breach go
          // against the 300 ms ceiling and the slow readings be learned on the
          // stored route. A fresh sample that carried a transmission records the
          // route as pending, a second such sample on it confirms, and a sample
          // back on the stored route (above) drops it. A non-fresh sample, or a
          // fresh one with no transmission known, neither records nor confirms
          // one: the node's own report still carries the failover route, since
          // the driver rewrites `lwr` only from TX reports. Unquarantined, the
          // first sample still wipes.
          if (quarantined && (!(s.fresh && (s.dTx ?? 0) > 0) || pendingRoute.get(nodeId) !== s.routeKey)) {
            if (s.fresh && (s.dTx ?? 0) > 0) pendingRoute.set(nodeId, s.routeKey);
            return;
          }
          pendingRoute.delete(nodeId);
          for (let b = 0; b < N_BANDS; b++) {
            n.rssi[b] = emptyHist(RSSI_NBINS);
            n.rtt[b] = emptyHist(RTT_EDGES.length - 1);
          }
        }
        if (n.routeKey !== s.routeKey) {
          n.routeKey = s.routeKey;
          dirty = true;
        }
      }
      if (quarantined) return; // don't chase the pathology
      const band = bandOf(s.t);
      // Timeout RATE — only valid windows WITH traffic (a null/zero-tx window
      // carries no rate information).
      if (s.dTx != null && s.dTx > 0 && s.dTimeout != null) {
        foldRate(n.timeout[band], s.dTimeout, s.dTx, s.t);
        dirty = true;
      }
      if (s.fresh && s.rssi != null) {
        foldHist(n.rssi[band], rssiBin(s.rssi), s.t);
        dirty = true;
      }
      if (s.fresh && s.rtt != null && s.rtt >= 0) {
        foldHist(n.rtt[band], rttBin(s.rtt), s.t);
        dirty = true;
      }
    },

    timeoutNormal(nodeId, at): RateNormal | null {
      const n = map.get(nodeId);
      if (!n) return null;
      const r = n.timeout[bandOf(at)];
      const ready = r.obs >= MIN_OBS && r.days.length >= MIN_DAYS && r.trials > 0;
      return { rate: r.trials > 0 ? r.events / r.trials : 0, trials: r.trials, ready, days: r.days.length };
    },
    rssiNormal(nodeId, at): ContNormal | null {
      const n = map.get(nodeId);
      if (!n) return null;
      return histStats(n.rssi[bandOf(at)], rssiCenter, RSSI_MAD_FLOOR);
    },
    rttNormal(nodeId, at): ContNormal | null {
      const n = map.get(nodeId);
      if (!n) return null;
      return histStats(n.rtt[bandOf(at)], rttCenter, RTT_MAD_FLOOR);
    },

    resetNode(nodeId): void {
      pendingRoute.delete(nodeId);
      if (map.delete(nodeId)) dirty = true;
    },
    reset(): void {
      map.clear();
      pendingRoute.clear();
      dirty = true;
      this.save();
    },

    load(): void {
      map.clear();
      pendingRoute.clear();
      try {
        if (!existsSync(path)) return;
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<Persisted>;
        // IDENTITY FIRST — the schema gate and the 30-day age gate below both
        // `return`, and the age gate is reachable on a swap-while-stopped.
        loadedHomeId = readHomeTag(parsed);
        if (!parsed || typeof parsed !== 'object' || parsed.v !== SCHEMA_V) {
          if (parsed && parsed.v !== SCHEMA_V) log(`baselines: schema ${String(parsed.v)} unsupported — starting fresh`);
          return;
        }
        const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : 0;
        // Baselines are age-judgment-free learned state: boot-grace does NOT
        // drop them (a daily power blip must not wipe weeks of learning). Only
        // an explicitly ancient file (or none) is discarded — and even the age
        // check is skipped under boot-grace, when the clock itself is untrusted.
        const grace = bootGraceMs > 0 && uptimeMs() < bootGraceMs;
        if (!grace && maxAgeMs > 0 && savedAt > 0 && now() - savedAt > maxAgeMs) {
          log('baselines: file older than max age — starting fresh');
          return;
        }
        const nodes = parsed.nodes;
        if (!nodes || typeof nodes !== 'object') return;
        for (const [k, v] of Object.entries(nodes)) {
          const id = Number(k);
          if (!Number.isInteger(id) || id <= 0 || !v) continue;
          const restored = coerceNode(v as Partial<NodeBaseline>);
          if (restored) map.set(id, restored);
        }
        log(`baselines: restored ${map.size} node(s) from ${path}`);
      } catch (e) {
        log(`baselines: load failed (${(e as Error).message}) — starting fresh`);
        map.clear();
      }
      dirty = false;
    },

    bindHomeId(id: number): void {
      if (boundHomeId === id) return;
      // ASK when the live state is not already this controller's — which covers
      // TWO cases, not one. The obvious one is a conflicting tag. The other is
      // a RETURNING stick with nothing live to conflict with: swap A→B, never
      // save on B, swap back to A. `loadedHomeId` is null there, so a
      // conflict-only test finds nothing and A's own archived learning is never
      // offered — the archive exists and the operator is never told.
      const conflict = loadedHomeId != null && loadedHomeId !== id;
      const returning = loadedHomeId !== id && hasArchiveFor(path, id);
      boundHomeId = id;
      if (!conflict && !returning) { loadedHomeId = id; return; }
      // DECIDE NOTHING. Park: wipe memory so the engine cannot act on another
      // network's learning, latch saves so nothing overwrites the file, and
      // wait to be asked.
      pendingPrevious = loadedHomeId;
      pendingAsked = true;
      persistBlocked = true;
      // Foreign normals describe different hardware in different rooms; keeping
      // them would have the engine invent symptoms against a stranger.
      this.reset();
    },

    pendingIdentity(): IdentityDecision | null {
      if (!pendingAsked || boundHomeId == null) return null;
      return {
        previous: pendingPrevious,
        live: boundHomeId,
        resumable: hasArchiveFor(path, boundHomeId),
      };
    },

    resolveIdentity(choice: 'fresh' | 'keep' | 'resume'): boolean {
      if (!pendingAsked || boundHomeId == null) return false;
      if (choice === 'fresh') {
        // Archive FIRST: if the previous network's file cannot be moved to
        // safety, stay latched rather than resume saving over it.
        if (!archiveLiveFile(path, pendingPrevious, (m) => log(m))) return false;
        this.reset();
      } else if (choice === 'resume') {
        // The returning stick's own learning. restoreArchive parks what is live
        // before moving the archive in, so a failure changes nothing.
        if (!restoreArchive(path, boundHomeId, pendingPrevious, (m) => log(m))) return false;
        this.load();
      } else {
        // KEEP: the operator says this is the same mesh under a new identity
        // (the NVM-restore case). Re-read, then RE-STAMP below — load() puts
        // the OLD id back, and without the re-stamp the next swap would archive
        // this file under the wrong controller.
        this.load();
      }
      loadedHomeId = boundHomeId;
      pendingPrevious = null;
      pendingAsked = false;
      persistBlocked = false;
      dirty = true; // the re-stamp (or the fresh/resumed state) must reach disk
      return true;
    },

    save(): void {
      if (!dirty) return;
      // The foreign file we could not move is still there — leave it be.
      if (persistBlocked) return;
      try {
        const nodes: Persisted['nodes'] = {};
        for (const [id, n] of map) {
          if (!Number.isInteger(id) || id <= 0) continue;
          nodes[String(id)] = n;
        }
        const payload: Persisted = { v: SCHEMA_V, savedAt: now(), homeId: tagToWrite(boundHomeId, loadedHomeId), nodes };
        writeFileSync(tmp, JSON.stringify(payload), 'utf8');
        renameSync(tmp, path);
        dirty = false;
      } catch (e) {
        (log.error ?? log)(`baselines: save failed (${(e as Error).message})`);
      }
    },
  };
}

/** Coerce a persisted node structure back into a well-formed NodeBaseline. */
function coerceNode(v: Partial<NodeBaseline>): NodeBaseline | null {
  const n = emptyNode();
  n.routeKey = typeof v.routeKey === 'string' ? v.routeKey : null;
  const okRate = (a: unknown): a is RateBaseline[] => Array.isArray(a) && a.length === N_BANDS;
  const okHist = (a: unknown, nbins: number): a is HistBaseline[] =>
    Array.isArray(a) && a.length === N_BANDS && a.every((h) => h && Array.isArray((h as HistBaseline).bins) && (h as HistBaseline).bins.length === nbins);
  if (okRate(v.timeout)) {
    for (let b = 0; b < N_BANDS; b++) {
      const r = v.timeout[b];
      n.timeout[b] = {
        events: num(r?.events),
        trials: num(r?.trials),
        obs: num(r?.obs),
        days: Array.isArray(r?.days) ? r.days.filter((d) => Number.isFinite(d)).slice(-DAYS_RING) : [],
      };
    }
  }
  if (okHist(v.rssi, RSSI_NBINS)) n.rssi = v.rssi.map((h) => coerceHist(h, RSSI_NBINS));
  if (okHist(v.rtt, RTT_EDGES.length - 1)) n.rtt = v.rtt.map((h) => coerceHist(h, RTT_EDGES.length - 1));
  return n;
}
function coerceHist(h: HistBaseline, nbins: number): HistBaseline {
  return {
    bins: h.bins.slice(0, nbins).map(num),
    obs: num(h.obs),
    days: Array.isArray(h.days) ? h.days.filter((d) => Number.isFinite(d)).slice(-DAYS_RING) : [],
  };
}
function num(x: unknown): number {
  return typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 0;
}
