/**
 * The degraded alarm's node-down hold (v0.80.1): a node-down waits for
 * auto-ping's first revive attempt, once counted it stays counted until it
 * ends, and it is never held past auto-ping's dwell plus the answer grace and
 * two ticks.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNodeDownHold, firstAttemptPending, NODE_DOWN_HOLD_PAST_DWELL_MS } from '../src/zwave/nodeDownHold';
import { startAutoPing, type AutoPingNodeState, type AutoPingSnapshot } from '../src/zwave/autoPing';
import { buildStates, healthConclusions, ENTITY_DEGRADED } from '../src/haStates';
import { NodeStatus, type DataProvider, type NodeSnapshot, type Symptom } from '../src/types';
import { mkNode } from './_logHelpers';

const MIN = 60_000;
const AFTER = 10 * MIN;
const T = 1_800_000_000_000;

const nodeDown = (sinceMs: number, nodeId = 6): Symptom =>
  ({ kind: 'node-down', nodeId, severity: 'crit', sinceMs, basis: 'measured', evidence: [], narrative: 'x' });
/** Auto-ping's view of node 6 in a dead episode, before its first attempt. */
const dying = (over: Partial<AutoPingNodeState> = {}): AutoPingNodeState => ({
  nodeId: 6, deadSinceMs: T - 5 * MIN, attempts: 0, nextEligibleMs: null, missStreak: 0, launchFailures: 0, pending: 0,
  gaveUp: false, launchGaveUp: false, talkingWhileDead: false, reads: 0, readOwed: false, firstPingOut: false,
  readRevivals24h: 0, probeKills24h: 0, probeHeldUntilMs: null, ...over,
});
const AP = (over: Partial<AutoPingSnapshot> = {}): AutoPingSnapshot => ({
  lastTickMs: T, suppressed: 'none', listening: 7, deadListening: 1, capabilityUnknown: 0,
  staleDue: 0, stalestMs: null, verifyOwed: 0,
  config: { enabled: true, writeActions: true, afterMs: AFTER, maxAttempts: 3, staleMs: 0 },
  nodes: [dying()], ...over,
});

// A CONTROL: the first build's hold agreed here; it pins the hold this round
// keeps rather than a defect it repairs.
test('a node-down is held before auto-ping\'s first attempt and while its first ladder ping is out (v0.80.1)', () => {
  const s = nodeDown(T - 5 * MIN);
  assert.equal(firstAttemptPending(s, AP(), T), true, 'not yet made (the dwell, or the node heard within it)');
  assert.equal(firstAttemptPending(s, AP({ nodes: [dying({ attempts: 1, pending: 1, firstPingOut: true })] }), T), true, 'its ping out');
});

test('a node-down is not held once the first attempt is judged, on a give-up or a failed launch, or with auto-ping off, suppressed, paused or not tracking the node (v0.80.1)', () => {
  const s = nodeDown(T - 5 * MIN);
  const cases: Array<[string, AutoPingSnapshot | null]> = [
    ['the first ping unanswered, its routed read owed', AP({ nodes: [dying({ attempts: 1, readOwed: true })] })],
    ['the first ping unanswered, its routed read out', AP({ nodes: [dying({ attempts: 1, pending: 1, reads: 1 })] })],
    ['the first ping judged, a manual ping out', AP({ nodes: [dying({ attempts: 1, pending: 1 })] })],
    ['the second attempt out', AP({ nodes: [dying({ attempts: 2, pending: 1 })] })],
    ['a launch that never left', AP({ nodes: [dying({ launchFailures: 1 })] })],
    ['given up', AP({ nodes: [dying({ gaveUp: true })] })],
    ['given up on launches', AP({ nodes: [dying({ launchGaveUp: true })] })],
    ['not in a dead episode', AP({ nodes: [dying({ deadSinceMs: null })] })],
    ['another node tracked', AP({ nodes: [dying({ nodeId: 9 })] })],
    ['auto-ping suppressed (boot window)', AP({ suppressed: 'boot-window' })],
    ['auto-ping paused', AP({ suppressed: 'paused' })],
    ['auto-ping off', null],
  ];
  for (const [label, ap] of cases) assert.equal(firstAttemptPending(s, ap, T), false, label);
  assert.deepEqual(createNodeDownHold().judge([{ ...s, kind: 'dead-flap' }], AP(), T), [], 'only a node-down is held');
});

test('a node-down is not held once it has lasted auto-ping\'s dwell plus the answer grace and two ticks, whatever auto-ping\'s episode says (v0.80.1)', () => {
  // A node reading Unknown across a driver restart ends auto-ping's episode,
  // and the next Dead reading starts one at attempts 0: an hour-old outage
  // read as one whose first attempt is still to come.
  assert.equal(NODE_DOWN_HOLD_PAST_DWELL_MS, 90_000 + 2 * MIN);
  const fresh = AP({ nodes: [dying({ deadSinceMs: T })] });
  const bound = AFTER + NODE_DOWN_HOLD_PAST_DWELL_MS;
  assert.equal(firstAttemptPending(nodeDown(T - bound), fresh, T), true, 'at the bound, still held');
  assert.equal(firstAttemptPending(nodeDown(T - bound - 1), fresh, T), false, 'past it, released');
  assert.equal(firstAttemptPending(nodeDown(T - 60 * MIN), fresh, T), false, 'an hour-old node-down');
  // The bound follows the configured dwell.
  const long = AP({ config: { ...AP().config, afterMs: 120 * MIN }, nodes: [dying({ deadSinceMs: T })] });
  assert.equal(firstAttemptPending(nodeDown(T - 60 * MIN), long, T), true, 'inside a 120-minute dwell');
});

test('the latch: a node-down that has counted keeps counting until it ends, and a new node-down on the node starts unlatched (v0.80.1)', () => {
  const h = createNodeDownHold();
  const s = nodeDown(T - 5 * MIN);
  assert.deepEqual(h.judge([s], AP({ suppressed: 'paused' }), T), [], 'raised while paused: counted');
  assert.deepEqual(h.judge([s], AP(), T + MIN), [], 'the pause lifts during the first attempt: still counted');
  assert.deepEqual(h.judge([s], AP({ nodes: [dying({ attempts: 1, pending: 1, firstPingOut: true })] }), T + 2 * MIN), [],
    'and while the first ping is out');
  // A new node-down on the same node, though the old one never left a tick
  // without a symptom: its own start keys it.
  const next = nodeDown(T + 3 * MIN);
  assert.deepEqual(h.judge([next], AP(), T + 4 * MIN), [6], 'a node-down with a new start is held again');
  assert.deepEqual(h.judge([], AP(), T + 5 * MIN), [], 'it ends');
  assert.deepEqual(h.judge([next], AP(), T + 6 * MIN), [6], 'and nothing of it is left counted');
  // Two nodes are judged apart.
  assert.deepEqual(h.judge([nodeDown(T, 6), nodeDown(T, 9)], AP({ nodes: [dying(), dying({ nodeId: 9 })] }), T + 7 * MIN), [6, 9]);
  assert.deepEqual(h.judge([nodeDown(T, 6), nodeDown(T, 9)], AP({ nodes: [dying(), dying({ nodeId: 9, readOwed: true, attempts: 1 })] }), T + 8 * MIN), [6]);
  assert.deepEqual(h.judge([nodeDown(T, 6), nodeDown(T, 9)], AP({ nodes: [dying(), dying({ nodeId: 9 })] }), T + 9 * MIN), [6],
    'node 9 counted and stays counted; node 6 is still held');
});

test('the latch lasts as long as the node-down\'s dwell, not only the ticks it is in the symptoms: a node off the roster keeps it counted (v0.82.0)', () => {
  const dwells = new Map<number, number>();
  const h = createNodeDownHold(() => dwells);
  const s = nodeDown(T - 5 * MIN);
  dwells.set(6, s.sinceMs);
  const firstOut = AP({ nodes: [dying({ attempts: 1, pending: 1, firstPingOut: true })] });
  assert.deepEqual(h.judge([s], AP({ suppressed: 'paused' }), T), [], 'raised while paused: counted');
  assert.deepEqual(h.judge([], AP(), T + MIN), [], 'off the roster: not judged, its dwell kept');
  assert.deepEqual(h.judge([s], firstOut, T + 2 * MIN), [], 'back during the first attempt: still counted');
  dwells.delete(6);
  assert.deepEqual(h.judge([], AP(), T + 3 * MIN), [], 'its dwell gone (an eviction, a device swap, a network change)');
  dwells.set(6, s.sinceMs);
  assert.deepEqual(h.judge([s], firstOut, T + 4 * MIN), [6], 'and the latch with it: judged afresh');
  // Without the dwells the latch ends with the first tick missing it.
  const bare = createNodeDownHold();
  bare.judge([s], AP({ suppressed: 'paused' }), T);
  bare.judge([], AP(), T + MIN);
  assert.deepEqual(bare.judge([s], firstOut, T + 2 * MIN), [6]);
});

/* ── through the real auto-ping runner, one minute a step ───────────────── */

const bo = { writeActions: true, startedAt: T };

interface World {
  node: NodeSnapshot;
  paused: boolean;
  /** The ladder ping is heard: lastSeen moves past it. */
  answer: boolean;
  /** …and the node reads Alive again. */
  revive: boolean;
  clock: number;
  manual: () => void;
}

/**
 * Drive a real auto-ping runner and the hold one minute at a time, the engine
 * raising node 6's node-down 5 minutes after its first Dead reading (Unknown
 * is no reading: a raised one stays raised through it), and read the degraded
 * alarm from buildStates and /api/health at every step. Returns each change of
 * the alarm as `minute:state`, `held` added while the hold applies.
 */
function timeline(minutes: number, hook: (m: number, w: World) => void): string[] {
  const node = mkNode({ nodeId: 6, isListening: true, status: NodeStatus.Alive, stats: { ...mkNode().stats, lastSeen: T - 30_000 } });
  const others = [2, 3, 4, 5, 8, 9].map((id) => mkNode({ nodeId: id, isListening: true, status: NodeStatus.Alive, stats: { ...mkNode().stats, lastSeen: T } }));
  const w: World = { node, paused: false, answer: false, revive: false, clock: T, manual: () => r.notePending(6, 'manual', w.clock) };
  const r = startAutoPing({
    nodes: () => [node, ...others], controller: () => null, ready: () => true,
    ping: async (id: number) => {
      if (id === 6 && w.answer) {
        node.stats = { ...node.stats, lastSeen: w.clock };
        if (w.revive) node.status = NodeStatus.Alive;
      }
      return true;
    },
    read: async () => true, canRead: () => true,
    log: () => {}, log2: Object.assign(() => {}, { warn: () => {}, debug: () => {} }),
    config: { enabled: true, writeActions: true, afterMs: AFTER, maxAttempts: 3, staleMs: 0 },
    tickMs: 3_600_000_000, now: () => w.clock, paused: () => w.paused, setTimer: () => {},
  } as never);
  const hold = createNodeDownHold();
  let downSince: number | null = null;
  let raised = false;
  const out: string[] = [];
  let prev = '';
  try {
    for (let m = 0; m <= minutes; m++) {
      w.clock = T + m * MIN;
      hook(m, w);
      r.tick();
      if (node.status === NodeStatus.Dead) downSince ??= w.clock;
      else if (node.status !== NodeStatus.Unknown) { downSince = null; raised = false; }
      if (downSince != null && node.status === NodeStatus.Dead && w.clock - downSince >= 5 * MIN) raised = true;
      const syms = raised && downSince != null ? [nodeDown(downSince)] : [];
      const ap = r.snapshot();
      const held = hold.judge(syms, ap, w.clock);
      const d = {
        ready: () => true, symptoms: () => syms, nodeDownHeld: () => held, autoPingState: () => ap,
        engineStatus: () => ({ enabled: true, ready: 3, total: 38, timeoutReady: 38, timeoutWindowBlind: 0, rttReady: 22, rttCeiling: 0, rssiReady: 22, band: 0, bands: 6, ran: true }),
        autonomyPause: () => (w.paused ? { since: T, by: ['ha'] } : null), sleeperWatches: () => [], autonomyPauseOverdue: () => false,
        nodeById: () => undefined, efficacyFor: () => null,
      } as unknown as DataProvider;
      const deg = buildStates(d, w.clock, bo).find((s) => s.entity === ENTITY_DEGRADED)!;
      const health = healthConclusions(d, w.clock, bo);
      assert.equal(health.degraded, deg.state === 'on', `t+${m}m: /api/health's degraded is Home Assistant's`);
      assert.equal(health.degradedReason, deg.attrs.reason, `t+${m}m: and so is its reason`);
      const line = `${deg.state}${held.length > 0 ? ' held' : ''}`;
      if (line !== prev) out.push(`${m}:${line}`);
      prev = line;
    }
  } finally { r.stop(); }
  return out;
}

// A CONTROL: the first build's hold agreed here too; it pins the timeline the
// hold exists for, through the real runner, and /api/health beside it.
test('through the real runner: a silent outage raises the alarm once the first ping is judged, a first ping that revives raises nothing, and /api/health agrees at every step (v0.80.1)', () => {
  // Dead at minute 6 (past the 5-minute boot window): node-down at 11, the
  // first ping at 16 (auto-ping's 10-minute dwell from its first Dead tick),
  // judged unanswered at 18.
  assert.deepEqual(timeline(40, (m, w) => { if (m === 6) w.node.status = NodeStatus.Dead; }),
    ['0:off', '11:off held', '18:on']);
  assert.deepEqual(timeline(40, (m, w) => { if (m === 6) { w.node.status = NodeStatus.Dead; w.answer = true; w.revive = true; } }),
    ['0:off', '11:off held', '16:off'], 'revived by the first ping: never on');
});

test('through the real runner: a node-down raised while auto-ping was paused is not withdrawn when the pause lifts during the first attempt (v0.80.1)', () => {
  // Paused from the start; lifted at minute 16, after the node-down was raised
  // (minute 11) and counted, and inside the age bound (6 + 10 + 3.5). The
  // first ping then goes out and is judged at 18: held while it is out, the
  // alarm would go on, off and on.
  const states = timeline(40, (m, w) => {
    if (m === 0) w.paused = true;
    if (m === 6) w.node.status = NodeStatus.Dead;
    if (m === 16) w.paused = false;
  });
  assert.deepEqual(states, ['0:off', '11:on'], 'on at the raise, and on through the first attempt');
});

test('through the real runner: an hour-old node-down stays on when an Unknown reading restarts auto-ping\'s episode (v0.80.1)', () => {
  const states = timeline(90, (m, w) => {
    if (m === 6) w.node.status = NodeStatus.Dead;
    if (m === 70) w.node.status = NodeStatus.Unknown; // a driver restart
    if (m === 71) w.node.status = NodeStatus.Dead;
  });
  assert.deepEqual(states, ['0:off', '11:off held', '18:on'], 'raised at 18 and never withdrawn');
});

test('through the real runner: a manual ping out when the first ladder ping is judged heard does not hold the alarm, nor does one after it (v0.80.1)', () => {
  // The ladder ping goes out at minute 16 and is heard, the node still Dead;
  // a manual ping follows 31 s later and is judged a tick after the ladder's.
  // Held on any probe out, the alarm stayed off at 18 for the manual ping.
  const states = timeline(30, (m, w) => {
    if (m === 6) { w.node.status = NodeStatus.Dead; w.answer = true; }
  });
  assert.deepEqual(states, ['0:off', '11:off held', '18:on'], 'fixture guard: a heard first ping, the node still Dead, raises at 18');
  const withManual = timeline(30, (m, w) => {
    if (m === 6) { w.node.status = NodeStatus.Dead; w.answer = true; }
    if (m === 17) { w.clock = T + 16 * MIN + 31_000; w.manual(); w.clock = T + 17 * MIN; }
    if (m === 25) w.manual();
  });
  assert.deepEqual(withManual, ['0:off', '11:off held', '18:on'], 'the manual pings hold nothing');
});
