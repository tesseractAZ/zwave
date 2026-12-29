/**
 * sensor.zwave_tui_recommendation (v0.72.0): escalation, not execution.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRecommendation, RECOMMEND_PERSIST_MS, RECOMMENDATION_ATTRS, type RecommendationInput } from '../src/zwave/recommendation';
import { NodeStatus, type NodeSnapshot } from '../src/types';
import type { Symptom, SymptomKind } from '../src/zwave/symptoms';

const NOW = 1_800_000_000_000;
const node = (id: number, over: Partial<NodeSnapshot> = {}): NodeSnapshot => ({
  nodeId: id, deviceId: `d${id}`, name: `Node ${id}`, area: null, status: NodeStatus.Alive, statusLabel: 'alive',
  ready: true, isRouting: true, isListening: true, isLongRange: false, isController: false, isSecure: true, securityClass: 'S2',
  manufacturer: null, model: null, battery: null, firmware: null,
  stats: { rtt: 30, rssi: -60, lwr: { repeaters: [], protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null }, nlwr: null,
    commandsTX: 100, commandsRX: 100, commandsDroppedTX: 0, commandsDroppedRX: 0, timeoutResponse: 0, lastSeen: NOW - 1000 },
  entities: [], ...over,
});
const sym = (kind: SymptomKind, nodeId: number | null, ageMs: number, over: Partial<Symptom> = {}): Symptom => ({
  kind, nodeId, severity: 'warn', sinceMs: NOW - ageMs, basis: 'measured', evidence: [{ label: 'x', value: 'y' }], narrative: 'n', ...over,
});
const apNode = (nodeId: number, over: Record<string, unknown> = {}) => ({
  nodeId, deadSinceMs: null, attempts: 0, missStreak: 0, launchFailures: 0, gaveUp: false, launchGaveUp: false, pending: 0, ...over,
});
const inp = (over: Partial<RecommendationInput> = {}): RecommendationInput => ({
  symptoms: [], nodeOf: (id) => node(id), writeActions: true, efficacyFor: () => null,
  ap: null, startedAt: NOW - 5 * 3_600_000, now: NOW, ...over,
});
const AP = (nodes: ReturnType<typeof apNode>[], suppressed = 'none') => ({ config: { maxAttempts: 3 }, nodes, suppressed } as never);

test('nothing below the persistence bar: 59:59 is none, 60:00 is not (v0.72.0)', () => {
  assert.equal(RECOMMEND_PERSIST_MS, 60 * 60_000);
  assert.equal(buildRecommendation(inp({ symptoms: [sym('rtt-degraded', 7, RECOMMEND_PERSIST_MS - 1000)] })).state, 'none');
  const r = buildRecommendation(inp({ symptoms: [sym('rtt-degraded', 7, RECOMMEND_PERSIST_MS)] }));
  assert.notEqual(r.state, 'none');
  assert.equal(r.attrs.since, new Date(NOW - RECOMMEND_PERSIST_MS).toISOString());
  assert.equal(r.attrs.node_id, 7);
  assert.equal(r.attrs.node_name, 'Node 7');
});

test('a node the ladder gave up on outranks every symptom (v0.72.0)', () => {
  const r = buildRecommendation(inp({
    symptoms: [sym('dead-flap', 5, 3 * 3_600_000, { severity: 'crit' })],
    ap: AP([apNode(9, { gaveUp: true, deadSinceMs: NOW - 2 * 3_600_000 }), apNode(4, { launchGaveUp: true, deadSinceMs: NOW - 3_600_000 })]),
  }));
  assert.equal(r.state, 'summons');
  assert.equal(r.attrs.node_id, 4, 'the lowest node id');
  assert.equal(r.attrs.others, 1);
  assert.equal(r.attrs.symptom, 'node-down');
});

test('a symptom whose node is off the roster is named from the registry, a summons or not (v0.82.0 review)', () => {
  // An edge-cluster is judged from its members, so its head can be off the
  // roster; a summons is kept through a roster blink.
  const gone = { nodeOf: () => undefined, nameOf: (id: number) => (id === 7 ? 'Hall Outlet' : null) };
  const name = (over: Partial<RecommendationInput>): unknown => buildRecommendation(inp({ ...gone, ...over })).attrs.node_name;
  assert.equal(name({ symptoms: [sym('edge-cluster', 7, 2 * 3_600_000)] }), 'Hall Outlet');
  assert.equal(name({ ap: AP([apNode(7, { gaveUp: true, attempts: 3, deadSinceMs: NOW - 3_600_000 })]) }), 'Hall Outlet');
  assert.equal(name({ symptoms: [sym('edge-cluster', 8, 2 * 3_600_000)] }), null, 'no name known');
  assert.equal(name({ symptoms: [sym('mesh-interference', null, 2 * 3_600_000)] }), null, 'no node');
  assert.equal(name({ symptoms: [sym('edge-cluster', 7, 2 * 3_600_000)], nodeOf: (id) => node(id) }), 'Node 7', 'the roster\'s name first');
});

test('a summons headline says what the ladder did, never that a ping often revives it (v0.72.1)', () => {
  const down = sym('node-down', 7, 2 * 3_600_000, { severity: 'crit' });
  const gave = buildRecommendation(inp({ symptoms: [down], ap: AP([apNode(7, { deadSinceMs: NOW - 2 * 3_600_000, attempts: 3, gaveUp: true })]) }));
  assert.equal(gave.state, 'summons');
  assert.equal(gave.attrs.headline, 'Node is DOWN — auto-ping gave up after 3 unanswered attempts');
  const one = buildRecommendation(inp({ symptoms: [down], ap: AP([apNode(7, { deadSinceMs: NOW - 3_600_000, attempts: 1, gaveUp: true })]) }));
  assert.equal(one.attrs.headline, 'Node is DOWN — auto-ping gave up after 1 unanswered attempt');
  const unsent = buildRecommendation(inp({ symptoms: [down], ap: AP([apNode(7, { deadSinceMs: NOW - 3_600_000, attempts: 0, launchGaveUp: true })]) }));
  assert.equal(unsent.attrs.headline, 'Node is DOWN — auto-ping could not send its pings, so the node itself was not tested');
  const both = buildRecommendation(inp({ symptoms: [down], ap: AP([apNode(7, { deadSinceMs: NOW - 3_600_000, attempts: 3, gaveUp: true, launchGaveUp: true })]) }));
  assert.match(String(both.attrs.headline), /gave up after 3/, 'a ladder that did test the node says so');
  // Before the ladder gives up the planner's headline still leads.
  const paused = buildRecommendation(inp({ symptoms: [down], ap: AP([apNode(7, { deadSinceMs: NOW - 2 * 3_600_000, attempts: 1 })], 'paused') }));
  assert.match(String(paused.attrs.headline), /a ping often revives it/);
});

test('a summons whose launches ran out after a ping went unanswered says how many, never that the node was not tested (v0.79.9)', () => {
  // `attempts` counts only pings that left (a failed launch gives its attempt
  // back), and launchFailures is cleared only by a recovery or a departure: one
  // unanswered ping, then three failed launches, is launchGaveUp at attempts 1.
  const down = sym('node-down', 7, 2 * 3_600_000, { severity: 'crit' });
  const head = (attempts: number): string => String(buildRecommendation(inp({ symptoms: [down],
    ap: AP([apNode(7, { deadSinceMs: NOW - 3_600_000, attempts, launchFailures: 3, launchGaveUp: true })]) })).attrs.headline);
  assert.equal(head(1), 'Node is DOWN — auto-ping could not send its pings after 1 unanswered attempt');
  assert.equal(head(2), 'Node is DOWN — auto-ping could not send its pings after 2 unanswered attempts');
  // Control: none left, so the node itself was not tested.
  assert.equal(head(0), 'Node is DOWN — auto-ping could not send its pings, so the node itself was not tested');
});

test('the first step is never destructive and never blocked: signal problems and a ghost are physical (v0.72.0)', () => {
  for (const kind of ['rate-fallback', 'chatty-device', 'ghost-suspect'] as SymptomKind[]) {
    const r = buildRecommendation(inp({ symptoms: [sym(kind, 7, 61 * 60_000)] }));
    assert.equal(r.state, 'physical', kind);
    assert.equal(r.attrs.action, null, kind);
    assert.notEqual(r.attrs.cost, 'destructive', kind);
  }
  const ghost = buildRecommendation(inp({ symptoms: [sym('ghost-suspect', 7, 61 * 60_000)] }));
  assert.match(String(ghost.attrs.recommendation), /First confirm the device is truly gone/);
});

test('a device the ladder is still working is physical; once it gives up, a summons (v0.72.0)', () => {
  const down = sym('node-down', 7, 2 * 3_600_000, { severity: 'crit' });
  const working = buildRecommendation(inp({ symptoms: [down], ap: AP([apNode(7, { deadSinceMs: NOW - 2 * 3_600_000, attempts: 1 })]) }));
  assert.equal(working.state, 'physical');
  assert.equal(working.attrs.action, null);
  const done = buildRecommendation(inp({ symptoms: [down], ap: AP([apNode(7, { deadSinceMs: NOW - 2 * 3_600_000, attempts: 3, gaveUp: true })]) }));
  assert.equal(done.state, 'summons');
  // Paused, the ladder is NOT working it (v0.72.0 review): its attempts do not move.
  const paused = buildRecommendation(inp({ symptoms: [down], ap: AP([apNode(7, { deadSinceMs: NOW - 2 * 3_600_000, attempts: 1 })], 'paused') }));
  assert.equal(paused.state, 'action', 'the person is asked to act, because nothing else is trying');
});

test('a quiet-node on a node that now reads Dead gets node-down\'s step: physical while the ladder works the node, the safe ping when nothing does (v0.82.0 review)', () => {
  // A shown quiet-node stays shown while node-down arms on its node; the
  // sensor must not change its step at the hand-over.
  const dead = (id: number) => node(id, { status: NodeStatus.Dead });
  const quiet = sym('quiet-node', 7, 2 * 3_600_000, { nodeDead: true });
  const down = sym('node-down', 7, 2 * 3_600_000, { severity: 'crit' });
  const ap = AP([apNode(7, { deadSinceMs: NOW - 60_000, attempts: 1 })]);
  for (const s of [quiet, down]) {
    const working = buildRecommendation(inp({ symptoms: [s], nodeOf: dead, ap }));
    assert.equal(working.state, 'physical', `${s.kind}: the ladder is working the node`);
    assert.equal(working.attrs.recommendation, 'Power-cycle the device, then exclude/re-include if it persists', s.kind);
    const idle = buildRecommendation(inp({ symptoms: [s], nodeOf: dead }));
    assert.equal(idle.state, 'action', s.kind);
    assert.equal(idle.attrs.recommendation, 'Ping the node', s.kind);
    assert.equal(idle.attrs.cost, 'safe', s.kind);
  }
  // Control: on a node that does not read Dead, the quiet card's consented ping.
  const alive = buildRecommendation(inp({ symptoms: [sym('quiet-node', 7, 2 * 3_600_000)], ap }));
  assert.equal(alive.state, 'action', 'not Dead: the ladder is not what is working it');
  assert.equal(alive.attrs.recommendation, 'Ping (consented reachability check)');
  assert.equal(alive.attrs.cost, 'caution');
});

test('a quiet-node takes node-down\'s step as the tick that judged it read the node, not as the live roster reads it now, so the sensor and REMEDY\'s card change together (v0.82.0 review)', () => {
  // Round 35: the sensor read the roster, refreshed apart from the tick, and
  // named node-down's step up to one tick before the card's narrative did.
  const ap = AP([apNode(7, { deadSinceMs: NOW - 60_000, attempts: 1 })]);
  const judgedAlive = buildRecommendation(inp({ symptoms: [sym('quiet-node', 7, 2 * 3_600_000)], nodeOf: (id) => node(id, { status: NodeStatus.Dead }), ap }));
  assert.equal(judgedAlive.state, 'action', 'judged not Dead: the ladder is not the card\'s step yet');
  assert.equal(judgedAlive.attrs.headline, 'Node is quiet — confirm reachability before assuming a fault');
  assert.equal(judgedAlive.attrs.recommendation, 'Ping (consented reachability check)');
  assert.equal(judgedAlive.attrs.cost, 'caution');
  const judgedDead = sym('quiet-node', 7, 2 * 3_600_000, { nodeDead: true });
  const working = buildRecommendation(inp({ symptoms: [judgedDead], ap }));
  assert.equal(working.state, 'physical', 'judged Dead, roster now Alive: the ladder\'s step until the next tick');
  const idle = buildRecommendation(inp({ symptoms: [judgedDead] }));
  assert.equal(idle.attrs.headline, 'Node is quiet and now marked Dead — the driver proved it, a ping often revives it');
  assert.equal(idle.attrs.recommendation, 'Ping the node');
  assert.equal(idle.attrs.cost, 'safe');
});

test('a node-down a shown quiet-node was handed to is judged, ranked and dated from when the quiet-node began: no fall to none and no move of since at the hand-over (v0.82.0 review)', () => {
  const dead = (id: number) => node(id, { status: NodeStatus.Dead });
  const handed = sym('node-down', 7, 5 * 60_000, { severity: 'crit', problemSinceMs: NOW - 75 * 60_000 });
  const r = buildRecommendation(inp({ symptoms: [handed], nodeOf: dead }));
  assert.equal(r.state, 'action', 'due: the problem has lasted 75 min');
  assert.equal(r.attrs.symptom, 'node-down');
  assert.equal(r.attrs.since, new Date(NOW - 75 * 60_000).toISOString(), 'dated from the quiet-node, as the quiet-node was');
  assert.equal(r.attrs.recommendation, 'Ping the node');
  // Control: the same node-down raised on its own is five minutes old.
  const own = buildRecommendation(inp({ symptoms: [sym('node-down', 7, 5 * 60_000, { severity: 'crit' })], nodeOf: dead }));
  assert.equal(own.state, 'none');
  // Ranked by the problem's age: older than a 70-min crit dead-flap elsewhere.
  const both = buildRecommendation(inp({ symptoms: [sym('dead-flap', 5, 70 * 60_000, { severity: 'crit' }), handed], nodeOf: (id) => (id === 7 ? dead(id) : node(id)) }));
  assert.equal(both.attrs.node_id, 7);
  // A summons keeps the same since.
  const given = buildRecommendation(inp({ symptoms: [handed], nodeOf: dead, ap: AP([apNode(7, { deadSinceMs: NOW - 5 * 60_000, attempts: 3, gaveUp: true })]) }));
  assert.equal(given.state, 'summons');
  assert.equal(given.attrs.since, new Date(NOW - 75 * 60_000).toISOString());
});

test('an executable first step makes it an action, with the reason a person runs it (v0.72.0)', () => {
  // dead-flap's plan leads with a ping; rtt-degraded's with a physical check.
  const r = buildRecommendation(inp({ symptoms: [sym('dead-flap', 7, 2 * 3_600_000, { severity: 'crit' })] }));
  assert.equal(r.state, 'action');
  assert.equal(r.attrs.action, 'ping');
  assert.equal(r.attrs.manual_because, "runs only as auto-ping's retry; HA returns no result");
  assert.equal(buildRecommendation(inp({ symptoms: [sym('rtt-degraded', 7, 2 * 3_600_000)] })).state, 'physical');
  const off = buildRecommendation(inp({ writeActions: false, symptoms: [sym('dead-flap', 7, 2 * 3_600_000, { severity: 'crit' })] }));
  assert.equal(off.state, 'physical', 'with write actions off, no verb can be the first step');
});

test('severity, then age, then node id pick the one named; subsumed symptoms are ignored (v0.72.0)', () => {
  const r = buildRecommendation(inp({ symptoms: [
    sym('rtt-degraded', 3, 5 * 3_600_000),
    sym('dead-flap', 9, 2 * 3_600_000, { severity: 'crit' }),
    sym('dead-flap', 8, 2 * 3_600_000, { severity: 'crit' }),
    sym('node-down', 2, 9 * 3_600_000, { severity: 'crit', subsumedBy: 'mesh-interference' }),
  ] }));
  assert.equal(r.attrs.node_id, 8);
  assert.equal(r.attrs.others, 2, 'the subsumed one is not counted');
});

test('severity is that of the problem named, crit for a device given up on and null with nothing to name: what the notification example of DOCS 12.11 compares (v0.82.2)', () => {
  const old = 2 * 3_600_000;
  const told = (over: Partial<RecommendationInput>) => { const { attrs } = buildRecommendation(inp(over)); return [attrs.severity, attrs.symptom, attrs.node_id]; };
  assert.deepEqual([
    told({}),
    told({ symptoms: [sym('rate-fallback', 5, old, { severity: 'watch' })] }),
    told({ symptoms: [sym('rate-fallback', 5, old, { severity: 'watch' }), sym('route-churn', 6, old)] }),
    told({ symptoms: [sym('route-churn', 6, old)], ap: AP([apNode(7, { gaveUp: true, attempts: 3, deadSinceMs: NOW - 3_600_000 })]) }),
  ], [[null, null, null], ['watch', 'rate-fallback', 5], ['warn', 'route-churn', 6], ['crit', 'node-down', 7]]);
});

test('automatic is false in every state, and the attribute set is exactly the allowlist (v0.72.0)', () => {
  const cases = [
    inp(),
    inp({ symptoms: [sym('rate-fallback', 7, 2 * 3_600_000)] }),
    inp({ symptoms: [sym('rtt-degraded', 7, 2 * 3_600_000)] }),
    inp({ ap: AP([apNode(9, { gaveUp: true, deadSinceMs: NOW - 3_600_000 })]) }),
  ];
  for (const c of cases) {
    const r = buildRecommendation(c);
    assert.equal(r.attrs.automatic, false, r.state);
    assert.deepEqual(Object.keys(r.attrs), [...RECOMMENDATION_ATTRS], r.state);
    assert.equal(r.attrs.watching_since, new Date(NOW - 5 * 3_600_000).toISOString());
  }
  const none = buildRecommendation(inp());
  for (const k of RECOMMENDATION_ATTRS) {
    if (k === 'friendly_name' || k === 'automatic' || k === 'watching_since') continue;
    assert.equal(none.attrs[k], null, `${k} is null on none`);
  }
});

test('missed-replies recommends the power-cycle after the persistence bar, with write actions on and off (v0.82.0)', () => {
  for (const writeActions of [true, false]) {
    assert.equal(buildRecommendation(inp({ writeActions, symptoms: [sym('missed-replies', 16, RECOMMEND_PERSIST_MS - 1000)] })).state, 'none');
    const r = buildRecommendation(inp({ writeActions, symptoms: [sym('missed-replies', 16, RECOMMEND_PERSIST_MS)] }));
    assert.equal(r.state, 'physical', `writeActions ${writeActions}`);
    assert.equal(r.attrs.action, null);
    assert.equal(r.attrs.symptom, 'missed-replies');
    // Whole: an automation may match on it, and DOCS quotes it (review).
    assert.equal(r.attrs.recommendation, 'Power-cycle the device, then see whether replies come back');
  }
});
