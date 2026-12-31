import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planFor, planAll, REFUSAL_INDICTS, refusalScope, type Plan } from '../src/zwave/planner';
import type { Symptom, SymptomKind } from '../src/zwave/symptoms';
import { NodeStatus } from '../src/types';
import { metricOf } from '../src/zwave/outcomes';
import { unscoreableReason } from '../src/telnet/ledgerText';
import type { NodeSnapshot, NodeStats } from '../src/types';

const now = 1_700_000_000_000;

function stats(over: Partial<NodeStats> = {}): NodeStats {
  return { rtt: 30, rssi: -60, lwr: { repeaters: [], protocolDataRate: 3, rssi: -60, repeaterRSSI: [], routeFailedBetween: null }, nlwr: null, commandsTX: 200, commandsRX: 198, commandsDroppedTX: 0, commandsDroppedRX: 1, timeoutResponse: 0, lastSeen: now - 3000, ...over };
}
function node(id: number, over: Partial<NodeSnapshot> = {}): NodeSnapshot {
  return { nodeId: id, deviceId: 'd' + id, name: `Node ${id}`, area: null, status: NodeStatus.Alive, statusLabel: 'alive', ready: true, isRouting: true, isListening: true, isLongRange: false, isController: id === 1, isSecure: true, securityClass: 'S2', manufacturer: null, model: null, battery: null, firmware: null, stats: stats(), entities: [], ...over };
}
function sym(kind: SymptomKind, over: Partial<Symptom> = {}): Symptom {
  return { kind, nodeId: 7, severity: 'warn', sinceMs: now - 600_000, basis: 'measured', evidence: [{ label: 'x', value: 'y' }], narrative: 'n', ...over };
}

/** Every SymptomKind the detector union can emit. `as const satisfies` pins each
 *  entry to a valid kind; the `_Missing` guard below fails to COMPILE if a new
 *  SymptomKind is added to the union but not listed here — so a new kind can
 *  never silently escape the invariant loops in this file. */
const ALL_KINDS = [
  'return-path-degraded', 'chronic-return-path', 'dead-flap', 'node-down', 'quiet-node',
  'rate-fallback', 'route-churn', 'rtt-degraded', 'weak-signal', 'chatty-device',
  'ghost-suspect', 'controller-degraded', 'edge-cluster', 'mesh-interference',
  's2-desync', 'missed-report', 'repeated-frames', 'missed-replies',
] as const satisfies readonly SymptomKind[];
// Compile-time exhaustiveness: if this errors, a SymptomKind is missing above.
type _MissingKind = Exclude<SymptomKind, (typeof ALL_KINDS)[number]>;
const _kindsExhaustive: _MissingKind extends never ? true : ['MISSING SymptomKind(s):', _MissingKind] = true;
void _kindsExhaustive;

const ON = { writeActions: true };
const OFF = { writeActions: false };

test('every SymptomKind yields a plan with a headline and at least one candidate', () => {
  for (const kind of ALL_KINDS) {
    const p = planFor(sym(kind, { nodeId: kind === 'controller-degraded' || kind === 'mesh-interference' ? null : 7 }), node(7), ON);
    assert.ok(p.headline.length > 0, `${kind}: non-empty headline`);
    assert.ok(p.candidates.length >= 1, `${kind}: ≥1 candidate`);
    assert.equal(p.kind, kind);
    for (const c of p.candidates) {
      assert.ok(c.title.length > 0, `${kind}: candidate has a title`);
      assert.ok(c.rationale.length > 0, `${kind}: candidate has a rationale`);
    }
  }
});

test('LOAD-BEARING: a route rebuild (healNode) is NEVER offered as a runnable candidate', () => {
  // RESEARCH §4.1: a rebuild does not fix a physically bad link and deletes
  // manual priority routes. Wherever the planner mentions healNode, it must be
  // blocked (marked "not recommended / will not help"), never runnable.
  for (const kind of ALL_KINDS) {
    for (const ctx of [ON, OFF]) {
      const p = planFor(sym(kind, { nodeId: 7 }), node(7), ctx);
      for (const c of p.candidates) {
        if (c.action === 'healNode') {
          assert.ok(c.blocked != null, `${kind}: healNode candidate must be blocked, got runnable`);
        }
        // rebuildAll (mesh-wide) must never appear from a per-symptom plan at all.
        assert.notEqual(c.action, 'rebuildAll', `${kind}: mesh-wide rebuild must not be a per-symptom candidate`);
      }
    }
  }
});

test('Long-Range nodes never receive a route/repeater/heal candidate (rebuild THROWS on LR)', () => {
  const lr = node(300, { isLongRange: true });
  for (const kind of ALL_KINDS) {
    const p = planFor(sym(kind, { nodeId: 300 }), lr, ON);
    for (const c of p.candidates) {
      assert.notEqual(c.action, 'healNode', `${kind}: no heal on LR`);
      assert.ok(!/repeater/i.test(c.title), `${kind}: no repeater title on LR ("${c.title}")`);
      if (kind === 'repeated-frames' || kind === 'missed-replies') assert.ok(!/repeater/i.test(c.rationale), `${kind}: no repeater advice on LR ("${c.rationale}")`);
    }
  }
});

test('with write-actions OFF, every executable candidate is blocked; physical guidance stays available', () => {
  for (const kind of ALL_KINDS) {
    const p = planFor(sym(kind, { nodeId: 7 }), node(7), OFF);
    for (const c of p.candidates) {
      if (c.action != null) assert.ok(c.blocked != null, `${kind}: executable "${c.title}" must be blocked when writeActions off`);
    }
    // Every plan still offers at least one physical (action:null) recommendation
    // OR an executable — never leaves the operator with an empty, all-blocked list
    // that gives no guidance.
    assert.ok(p.candidates.some((c) => c.action === null), `${kind}: at least one physical/advisory candidate`);
  }
});

test('with write-actions ON, a benign executable unblocks (refreshValues on a mains node)', () => {
  const p = planFor(sym('return-path-degraded', { nodeId: 7 }), node(7), ON);
  const refresh = p.candidates.find((c) => c.action === 'refreshValues');
  assert.ok(refresh, 'return-path plan offers refreshValues');
  assert.equal(refresh!.blocked, null, 'refreshValues is runnable when writeActions on and node is mains-powered');
});

test('probe actions (ping) are blocked on battery/FLiRS nodes even with write-actions ON', () => {
  const batt = node(7, { battery: { level: 40, isLow: false } });
  const flirs = node(8, { isListening: false });
  for (const n of [batt, flirs]) {
    const p = planFor(sym('dead-flap', { nodeId: n.nodeId }), n, ON);
    const ping = p.candidates.find((c) => c.action === 'ping');
    assert.ok(ping, 'dead-flap plan offers a ping');
    assert.ok(ping!.blocked != null && /battery|FLiRS/i.test(ping!.blocked), `ping blocked on battery/FLiRS (${p.nodeId})`);
  }
});

test('ghost-suspect removal is destructive and executable — never a physical no-op, always verify-first', () => {
  const p = planFor(sym('ghost-suspect', { nodeId: 7 }), node(7), ON);
  const rm = p.candidates.find((c) => c.action === 'removeFailed');
  assert.ok(rm, 'ghost-suspect offers removeFailed');
  assert.equal(rm!.cost, 'destructive', 'removeFailed is tier destructive');
  assert.ok(/verify|confirm|gone|truly/i.test(rm!.rationale), 'rationale insists on verifying first');
  // And a physical "confirm it is really gone" step precedes destruction.
  assert.ok(p.candidates.some((c) => c.action === null), 'ghost-suspect includes a non-destructive confirmation step');
});

test('no candidate fabricates a numeric dB / dBm claim (RESEARCH §1.7 — inferences must not read as measurements)', () => {
  // A number followed by dB or dBm, with or without a space. Covers the LR and
  // inferred branches too — not just the non-LR/measured happy path.
  const dbRe = /-?\d+(\.\d+)?\s?dBm?\b/i;
  const probe = [node(7), node(300, { isLongRange: true })]; // non-LR + LR candidate paths
  for (const kind of ALL_KINDS) {
    for (const n of probe) {
      for (const basis of ['measured', 'inferred'] as const) {
        const p = planFor(sym(kind, { nodeId: n.nodeId, basis }), n, ON);
        for (const c of p.candidates) {
          const text = `${c.title} ${c.rationale}`;
          assert.ok(!dbRe.test(text), `${kind}/${n.nodeId}/${basis}: candidate leaks a numeric dB figure ("${text.slice(0, 60)}…")`);
        }
      }
    }
  }
});

test('planFor tolerates an ABSENT node snapshot (roster miss) and still fails CLOSED', () => {
  // The Remedy screen calls planFor with node===undefined when a symptom outlives
  // its node in the roster. LR must still be recovered from the nodeId (≥256), and
  // a ping probe must be WITHHELD (we cannot prove the absent node is mains).
  const lrPlan = planFor(sym('weak-signal', { nodeId: 300 }), undefined, ON);
  for (const c of lrPlan.candidates) {
    assert.notEqual(c.action, 'healNode', 'no heal for an absent LR node');
    assert.ok(!/repeater/i.test(c.title), 'no repeater for an absent LR node');
  }
  const deadPlan = planFor(sym('dead-flap', { nodeId: 42 }), undefined, ON);
  const ping = deadPlan.candidates.find((c) => c.action === 'ping');
  assert.ok(ping && ping.blocked != null && /roster/i.test(ping.blocked), 'ping withheld on an absent node (fail closed)');
  // A non-LR absent node still yields a sane, non-empty plan.
  const mains = planFor(sym('rtt-degraded', { nodeId: 7 }), undefined, ON);
  assert.ok(mains.candidates.length >= 1 && mains.headline.length > 0, 'absent mains node still gets a plan');
});

test('mesh-interference: inferred vs measured split — inferred is unconfirmed & basis "inference", measured points at the flooder', () => {
  const inferred = planFor(sym('mesh-interference', { nodeId: null, basis: 'inferred' }), undefined, ON);
  assert.ok(/unconfirmed|likely/i.test(inferred.headline), 'inferred headline is hedged');
  assert.ok(inferred.candidates.some((c) => c.basis === 'inference'), 'inferred plan carries an inference-basis candidate');
  assert.ok(inferred.candidates.some((c) => /survey|measurement|noise/i.test(c.rationale)), 'inferred plan asks for a measurement to confirm');

  const measured = planFor(sym('mesh-interference', { nodeId: null, basis: 'measured' }), undefined, ON);
  assert.ok(/flooding|device/i.test(measured.headline), 'measured headline names a flooding device');
  assert.ok(measured.candidates.some((c) => /flooding|chatty|reporting/i.test(c.rationale)), 'measured plan points at the flooder');
});

test('M5: efficacyFor is attached to EXECUTABLE candidates only (physical guidance is unscored)', () => {
  const eff = { expectedEfficacy: 0.9, n: 6, baseRate: 0.2, nodes: 3, ready: true, lowerBound: null, bar: null, minN: 4, baseN: 0, baseNodes: 0, harmed: 0, baseHarmed: 0 };
  const calls: string[] = [];
  const ctx = { writeActions: true, efficacyFor: (k: SymptomKind, a: string) => { calls.push(`${k}:${a}`); return eff; } };
  const p = planFor(sym('return-path-degraded', { nodeId: 7 }), node(7), ctx);
  for (const c of p.candidates) {
    if (c.action != null) assert.deepEqual(c.efficacy, eff, `executable "${c.title}" carries efficacy`);
    else assert.ok(c.efficacy == null, `physical "${c.title}" has no efficacy`);
  }
  // Looked up per (symptom kind, action) — never for physical (null-action) rows.
  assert.ok(calls.every((s) => s.startsWith('return-path-degraded:')));
  assert.ok(calls.length >= 1 && !calls.some((s) => s.endsWith(':null')));
});

test('M5: with no efficacyFor in context, candidates carry no efficacy (advisory reads as before)', () => {
  const p = planFor(sym('dead-flap', { nodeId: 7 }), node(7), ON);
  assert.ok(p.candidates.every((c) => c.efficacy == null), 'no efficacy without a lookup');
});

test('planAll skips symptoms subsumed under a mesh event (their recommendation is the mesh event’s)', () => {
  const symptoms: Symptom[] = [
    sym('weak-signal', { nodeId: 7 }),
    sym('rtt-degraded', { nodeId: 8, subsumedBy: 'mesh-1' }),
    sym('mesh-interference', { nodeId: null, basis: 'inferred' }),
  ];
  const nodeOf = (id: number): NodeSnapshot | undefined => node(id);
  const plans: Plan[] = planAll(symptoms, nodeOf, ON);
  assert.equal(plans.length, 2, 'the subsumed rtt-degraded is dropped');
  assert.ok(!plans.some((p) => p.nodeId === 8), 'node 8 (subsumed) produces no standalone plan');
});

/* ── v0.43.1: a refusal's blast radius is the planner's own offer set ──────── */

test('REFUSAL_INDICTS matches what planFor actually offers, for every symptom kind', () => {
  // The table cannot be allowed to drift from the plans it summarises: if a
  // future detector starts offering removeFailed, a refusal must indict it too;
  // if ghost-suspect stops offering it, the table must stop naming it. Derive
  // the truth from planFor over the exhaustive kind list and compare.
  const offered = new Map<string, Set<SymptomKind>>();
  for (const kind of ALL_KINDS) {
    const nodeId = kind === 'controller-degraded' || kind === 'mesh-interference' ? null : 7;
    for (const ctx of [ON, OFF]) {
      for (const cand of planFor(sym(kind, { nodeId }), node(7), ctx).candidates) {
        if (cand.action == null) continue;
        if (!offered.has(cand.action)) offered.set(cand.action, new Set());
        offered.get(cand.action)!.add(kind);
      }
    }
  }
  for (const [action, table] of Object.entries(REFUSAL_INDICTS)) {
    const real = [...(offered.get(action) ?? new Set<SymptomKind>())].sort();
    assert.deepEqual([...table].sort(), real,
      `REFUSAL_INDICTS.${action} does not match the kinds planFor offers it to`);
  }
  // An action no plan offers has an empty scope — refusing it indicts nothing.
  assert.equal(refusalScope('ping').size, 0, 'a refused ping indicts no detector');
  // And the scope is genuinely narrower than "every kind" — a node-wide stamp
  // is the defect this exists to prevent.
  assert.ok(refusalScope('removeFailed').size < ALL_KINDS.length,
    'a refusal must not reach every detector on the node');
});

test('every blocked reason fits the chip budget — the renderer cannot fix a reason that is too long', () => {
  // The ⊘ chip rides the end of a candidate row whose head (marker, title, cost
  // and basis tags) already runs 60-80 columns at the 80-col default. shedLine
  // carries an over-long chip to a continuation row rather than clipping it,
  // but a reason that needs two continuation rows costs the card its budget —
  // so the bound belongs upstream, here, where the strings are authored.
  //
  // CODE POINTS, not .length: these contain em-dashes and typographic
  // apostrophes, which UTF-16 counts as one unit but a terminal renders as one
  // column — the two agree here only because none are astral, and counting
  // code points is the measure that stays correct if one ever is.
  for (const kind of ALL_KINDS) {
    const nodeId = kind === 'controller-degraded' || kind === 'mesh-interference' ? null : 7;
    for (const ctx of [ON, OFF]) {
      for (const cand of planFor(sym(kind, { nodeId }), node(7), ctx).candidates) {
        if (cand.blocked == null) continue;
        assert.ok([...cand.blocked].length <= 40,
          `${kind}: "${cand.blocked}" is ${[...cand.blocked].length} code points, over the 40 budget`);
      }
    }
  }
});

test('Refresh values is blocked on a Dead node — the driver would send nothing (v0.70.0)', () => {
  const p = planFor(sym('return-path-degraded', { nodeId: 7 }), node(7, { status: NodeStatus.Dead }), ON);
  const refresh = p.candidates.find((c) => c.action === 'refreshValues');
  assert.ok(refresh, 'fixture guard: the card is still offered, so the reason is visible');
  assert.match(String(refresh!.blocked), /node is Dead — zwave-js skips a value refresh on a Dead node/);
});

test('the quiet-node ping card no longer claims pings are never automatic (v0.71.0)', () => {
  const p = planFor(sym('quiet-node', { nodeId: 7 }), node(7), ON);
  const ping = p.candidates.find((c) => c.action === 'ping');
  assert.ok(ping, 'the quiet-node plan offers a consented ping');
  assert.doesNotMatch(ping!.rationale, /not run automatically/, 'the sweep has probed every mains node since v0.37');
  assert.match(ping!.rationale, /one ACK-only attempt on the stored routes, so on a marginal link it can itself mark the node Dead/);
  assert.match(ping!.rationale, /by a routed read where the node has a switch\/light value/);
});

test('the quiet-node ping card says the node is not marked Dead, never that no traffic was attempted (v0.79.9)', () => {
  // With auto-ping's sweep on, every mains node is asked once a cadence and
  // quiet-node fires only after three of them: traffic WAS attempted. What the
  // detector checks is `status !== Dead`, so that is what the card may say. The
  // first rationale line is the one REMEDY renders as the card's grounding.
  const p = planFor(sym('quiet-node', { nodeId: 7 }), node(7), ON);
  const ping = p.candidates.find((c) => c.action === 'ping');
  assert.ok(ping, 'fixture guard: the quiet-node plan offers a consented ping');
  assert.doesNotMatch(ping!.rationale, /no traffic was attempted/);
  assert.match(ping!.rationale, /^The node hasn’t communicated in a while, yet it is not marked Dead — silence is not proof of failure\./);
});

test('node-down on a battery device leads with what can be done, not with a ping the gate withholds, and every node-down says how to end one for a device that is gone (v0.82.3)', () => {
  for (const ctx of [ON, OFF]) {
    for (const over of [{ isListening: false }, { battery: { level: 40, isLow: false } }] as Partial<NodeSnapshot>[]) {
      const p = planFor(sym('node-down', { nodeId: 7, severity: 'crit' }), node(7, { status: NodeStatus.Dead, ...over }), ctx);
      assert.equal(p.headline, 'Battery device is DOWN — the driver proved it, check it in person');
      assert.ok(p.headline.length <= 74, 'whole in REMEDY\'s head row at 80 columns');
      assert.deepEqual(p.candidates.map((c) => [c.title, c.cost, c.blocked]), [
        ['Check the battery, then trigger the device to make it report', 'physical', null],
        ['Check its range if a fresh battery does not help', 'physical', null],
        ['No longer installed? Remove it from the network', 'destructive', null],
      ]);
      assert.ok(p.candidates.every((c) => c.action == null), 'nothing the add-on would send');
    }
    const mains = planFor(sym('node-down', { nodeId: 7, severity: 'crit' }), node(7, { status: NodeStatus.Dead }), ctx);
    assert.match(mains.headline, /a ping often revives it$/);
    assert.deepEqual(mains.candidates.map((c) => c.action), ['ping', null, null]);
    assert.equal(mains.candidates[2].title, 'No longer installed? Remove it from the network');
  }
});

test('the quiet-node card on a node that now reads Dead is node-down\'s card in waiting: the Dead headline, a safe ping, the physical step, no silence-is-benign line (v0.82.0 review)', () => {
  // A shown quiet-node stays shown while node-down arms on its node. The card
  // had kept the quiet headline, priced the ping `caution` with a warning that
  // it could mark the node Dead, and said silence is often not a fault, while
  // node-down's card, a few minutes later, prices the same ping `safe`.
  for (const ctx of [ON, OFF]) {
    const down = planFor(sym('node-down', { nodeId: 7, severity: 'crit' }), node(7, { status: NodeStatus.Dead }), ctx);
    const p = planFor(sym('quiet-node', { nodeId: 7, nodeDead: true }), node(7, { status: NodeStatus.Dead }), ctx);
    assert.equal(p.headline, 'Node is quiet and now marked Dead — the driver proved it, a ping often revives it');
    assert.equal(p.headlineShort, 'Quiet and now marked Dead — a ping often revives it', 'whole in REMEDY\'s head row at 60 and 80 columns');
    const ping = p.candidates.find((c) => c.action === 'ping');
    assert.ok(ping, 'fixture guard: the plan offers a ping');
    assert.equal(ping!.title, 'Ping the node');
    assert.equal(ping!.cost, 'safe', 'priced as node-down prices it');
    assert.match(ping!.rationale, /^The node hasn’t communicated in a while, and the driver now marks it Dead — a transmission to it failed and none has since succeeded\. That is a measured verdict, not an inference from silence\./);
    assert.doesNotMatch(ping!.rationale, /not marked Dead|can itself mark the node Dead/);
    assert.deepEqual(p.candidates.map((c) => c.title), ['Ping the node', 'Power-cycle the device, then exclude/re-include if it persists']);
    assert.ok(p.candidates.every((c) => !/Silence is often not a fault/.test(c.rationale)), 'no silence-is-benign line');
    assert.deepEqual(p.candidates[1], down.candidates[1], 'node-down\'s physical step, word for word');
    assert.equal(ping!.blocked, down.candidates[0].blocked, 'gated as node-down\'s ping is');
  }
});

test('the quiet-node card takes the Dead variant from the tick that judged the symptom, not the live roster: it agrees with the narrative above it, both ways (v0.82.0 review)', () => {
  // Round 35: the roster is refreshed apart from the engine tick, so for up to
  // one tick the card said "now marked Dead" under a narrative saying the
  // driver has not marked it Dead, and the reverse after a revive.
  const judgedAlive = planFor(sym('quiet-node', { nodeId: 7 }), node(7, { status: NodeStatus.Dead }), ON);
  assert.equal(judgedAlive.headline, 'Node is quiet — confirm reachability before assuming a fault', 'judged not Dead, roster now Dead');
  assert.equal(judgedAlive.candidates[0].title, 'Ping (consented reachability check)');
  assert.equal(judgedAlive.candidates[0].cost, 'caution');
  assert.doesNotMatch(judgedAlive.headlineShort ?? '', /Dead/, 'no Dead short form for REMEDY\'s head row to fall back on');
  const judgedDead = planFor(sym('quiet-node', { nodeId: 7, nodeDead: true }), node(7), ON);
  assert.equal(judgedDead.headline, 'Node is quiet and now marked Dead — the driver proved it, a ping often revives it', 'judged Dead, roster now Alive');
  assert.equal(judgedDead.candidates[0].title, 'Ping the node');
  assert.equal(judgedDead.candidates[0].cost, 'safe');
});

test('every plan headline over 74 columns has a headlineShort that fits, so REMEDY\'s head row is whole at 80 columns (v0.80.0 rule, v0.82.0 review)', () => {
  const nodes = [node(7), node(7, { status: NodeStatus.Dead }), node(7, { isLongRange: true }), undefined];
  const extras: Partial<Symptom>[] = [{}, { nodeDead: true }, { members: [7, 8, 9] }, { nodeId: null }];
  for (const kind of ALL_KINDS) {
    for (const n of nodes) {
      for (const x of extras) {
        for (const ctx of [ON, OFF]) {
          const p = planFor(sym(kind, x), n, ctx);
          if (p.headline.length <= 74) continue;
          assert.ok(p.headlineShort != null && p.headlineShort.length <= 74, `${kind} ${JSON.stringify(x)}: "${p.headline}" (${p.headline.length}) needs a short form`);
        }
      }
    }
  }
});

test('the quiet-node card on a node that reads Unknown or Alive keeps the quiet card: not marked Dead, a consented ping (v0.82.0 review)', () => {
  // Unknown is no reading: eligibility admits it, and the card must not say
  // the driver marks the node Dead.
  for (const status of [NodeStatus.Unknown, NodeStatus.Alive]) {
    const p = planFor(sym('quiet-node', { nodeId: 7 }), node(7, { status }), ON);
    assert.equal(p.headline, 'Node is quiet — confirm reachability before assuming a fault', String(status));
    const ping = p.candidates.find((c) => c.action === 'ping');
    assert.equal(ping?.cost, 'caution', String(status));
    assert.match(ping!.rationale, /^The node hasn’t communicated in a while, yet it is not marked Dead — silence is not proof of failure\./, String(status));
    assert.doesNotMatch(ping!.rationale, /now marks it Dead/, String(status));
  }
});

test('missed-replies: power-cycle first (physical), the path second, re-interview blocked third, no ping, no rebuild (v0.82.0)', () => {
  for (const ctx of [ON, OFF]) {
    const p = planFor(sym('missed-replies', { nodeId: 7 }), node(7), ctx);
    assert.equal(p.headline, 'Requests reach it, its replies go missing — start with the device');
    // THREE: REMEDY draws three, and the blocked re-interview is the row that
    // prevents harm (review: as a fourth it was never drawn).
    assert.deepEqual(p.candidates.map((c) => c.action), [null, null, 'reInterview']);
    const [cycle, path, interview] = p.candidates;
    // Whole: the HA recommendation sensor publishes it, and DOCS quotes it (review).
    assert.equal(cycle.title, 'Power-cycle the device, then see whether replies come back');
    assert.equal(cycle.cost, 'physical');
    assert.equal(cycle.blocked, null);
    // The refresh is named, not a row, in the FIRST sentence: REMEDY draws
    // the top candidate's rationale from its start (review: as the third
    // sentence it was never on screen). On a read-only install the Actions
    // menu refuses it, and the line says what it needs (review).
    assert.match(cycle.rationale, ctx.writeActions
      ? /^Then refresh its values \(Actions menu\) to see if replies come back\. /
      : /^With write actions on, a value refresh shows if replies come back\. /, 'the refresh leads the rationale');
    assert.match(cycle.rationale, /The refresh changes nothing on the device/);
    assert.match(path.title, /what sits between it and the controller/);
    assert.equal(path.cost, 'physical');
    assert.equal(interview.blocked, 'replies lost — an interview needs them');
    assert.match(interview.title, /not while replies go missing/);
    assert.equal(interview.cost, 'caution');
    assert.equal(interview.basis, 'source');
    assert.equal(cycle.basis, 'lore');
    assert.equal(path.basis, 'lore');
    assert.ok(!p.candidates.some((c) => c.action === 'ping' || c.action === 'healNode'), 'no ping, no rebuild');
  }
});

test('edge-cluster: the plan says the shared repeater is not marked degrading, not that it looks fine (v0.82.0 review)', () => {
  // The head can show a card of its own that does not mark it degrading
  // (missed-replies among them), so "looks fine" would contradict that card.
  const p = planFor(sym('edge-cluster', { nodeId: 10, members: [6, 7] }), node(10), ON);
  const inspect = p.candidates.find((c) => /Inspect the shared upstream node/.test(c.title));
  assert.ok(inspect, 'fixture guard: the inspect row');
  assert.match(inspect.rationale, /— and that repeater itself is not marked degrading\./);
  assert.doesNotMatch(inspect.rationale, /looks fine/);
  // Nor anything about the other nodes: the detector asks nothing of them (v0.82.2).
  for (const c of p.candidates) assert.doesNotMatch(`${c.title} ${c.rationale}`, /healthy|rest of the mesh/, c.title);
});

test('missed-replies on a Long-Range node names no repeater in any title or rationale', () => {
  const p = planFor(sym('missed-replies', { nodeId: 300 }), node(300, { isLongRange: true }), ON);
  assert.match(p.candidates[1].title, /Long-Range is a direct link/);
  assert.equal(p.candidates[1].cost, 'physical');
  for (const c of p.candidates) assert.ok(!/repeater/i.test(`${c.title} ${c.rationale}`), c.title);
  // A symptom that outlives its node in the roster: the id alone says Long-Range (review).
  const gone = planFor(sym('missed-replies', { nodeId: 300 }), undefined, ON);
  assert.match(gone.candidates[1].title, /Long-Range is a direct link/);
  for (const c of gone.candidates) assert.ok(!/repeater/i.test(`${c.title} ${c.rationale}`), `roster miss: ${c.title}`);
});

test('missed-replies keeps its re-interview blocked on a Dead node and offers no refresh to block', () => {
  const p = planFor(sym('missed-replies', { nodeId: 7 }), node(7, { status: NodeStatus.Dead }), ON);
  assert.equal(p.candidates.some((c) => c.action === 'refreshValues'), false);
  assert.equal(p.candidates[2].blocked, 'replies lost — an interview needs them');
});

test('missed-replies: the lead sentence follows write actions alone, the path row Long-Range alone, on every node shape (review)', () => {
  // The drawn first sentence says what a refresh needs on this install; the
  // second row is the direct link on Long-Range and the path otherwise. Neither
  // depends on the node's status, flags or whether the roster still lists it,
  // and the path row is never blocked: only the re-interview is.
  const ON_RE = /^Then refresh its values \(Actions menu\) to see if replies come back\. /;
  const OFF_RE = /^With write actions on, a value refresh shows if replies come back\. /;
  const shapes: Array<[string, NodeSnapshot | undefined, number, boolean]> = [
    ['mesh', node(7), 7, false], ['Long-Range', node(300, { isLongRange: true }), 300, true],
    ['Long-Range roster miss', undefined, 300, true], ['mesh roster miss', undefined, 7, false],
    ['mesh Dead', node(7, { status: NodeStatus.Dead }), 7, false], ['mesh not listening', node(7, { isListening: false }), 7, false],
  ];
  for (const [name, n, id, isLr] of shapes) {
    for (const ctx of [ON, OFF]) {
      const p = planFor(sym('missed-replies', { nodeId: id }), n, ctx);
      const at = `${name}, write actions ${ctx.writeActions ? 'on' : 'off'}`;
      assert.match(p.candidates[0].rationale, ctx.writeActions ? ON_RE : OFF_RE, at);
      assert.match(p.candidates[1].title, isLr ? /Long-Range is a direct link/ : /what sits between it and the controller/, at);
      for (const c of p.candidates.slice(0, 2)) assert.equal(c.blocked, null, `${at}: ${c.title}`);
    }
  }
});

test('every kind the ledger never scores has the recovery metric none (v0.82.0 review)', () => {
  // REMEDY's owed and no-runner lines test both, and the metric covers the
  // reason: a kind with a reason and a real metric would be scored by the
  // ledger while its card says it is not.
  for (const kind of ALL_KINDS) {
    if (unscoreableReason(kind) != null) assert.equal(metricOf(kind), 'none', kind);
  }
  assert.ok(ALL_KINDS.filter((k) => unscoreableReason(k) != null).length >= 4, 'fixture guard: node-down, missed-report, repeated-frames, missed-replies');
});

test('the ping of a quiet-node judged Dead is withheld where no probe may go: its node off the roster, or on battery (v0.82.0 review)', () => {
  // REMEDY plans on the live roster, up to an engine tick ahead of the symptom.
  const ping = (n: NodeSnapshot | undefined) => planFor(sym('quiet-node', { nodeId: 7, nodeDead: true }), n, ON).candidates.find((c) => c.action === 'ping');
  assert.equal(ping(undefined)?.blocked, 'node not in roster — probe withheld');
  assert.equal(ping(node(7, { battery: { level: 80, isLow: false } }))?.blocked, 'battery/FLiRS — probe skipped');
  assert.equal(ping(node(7, { status: NodeStatus.Dead }))?.blocked, null, 'control');
});

test('a chatty device\'s re-interview is blocked while its replies go missing, after the gates that always apply (v0.82.0 review)', () => {
  const at = (ctx: Parameters<typeof planFor>[2], n: NodeSnapshot | undefined = node(7)) =>
    planFor(sym('chatty-device', { nodeId: 7 }), n, ctx).candidates.find((c) => c.action === 'reInterview')!.blocked;
  assert.equal(at(ON), null);
  assert.equal(at({ ...ON, repliesMissing: false }), null);
  assert.equal(at({ ...ON, repliesMissing: true }), 'replies lost — an interview needs them');
  assert.equal(at({ ...OFF, repliesMissing: true }), at(OFF));
});
