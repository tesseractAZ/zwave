/**
 * Remediation PLANNER (M4, DESIGN.md §3.4) — pure `Symptom → Plan`. It turns a
 * detected symptom into a ranked list of candidate remediations, each with a
 * grounded rationale, a `basis` label (so a lore-grade heuristic never reads
 * like a measurement), a cost tier, and — when it can't run right now — a
 * `blocked` reason.
 *
 * Advisory-only: the planner only RECOMMENDS. Nothing here executes; the engine
 * is advisory by design (the executor + auto-tier are deferred, not built). A
 * candidate that maps to an `ActionKind` can be run by the human through the
 * existing type-CONFIRM Actions Menu; a candidate with `action: null` is
 * PHYSICAL guidance (place a repeater, move the stick) — the majority of correct
 * Z-Wave remediations, and not something software can do. M5 attaches learned
 * `efficacy` to executable candidates (from the outcome ledger).
 *
 * The causal table is grounded in RESEARCH.md and follows the spec-backed
 * remediation ORDER (§4.3): controller/interference → ghost cleanup → traffic
 * hygiene → repeater/placement → targeted rebuild (topology change ONLY) →
 * mesh-wide rebuild (last resort). Route rebuild is deliberately almost never
 * the recommendation — it needs topology-change evidence HA's WS can't provide
 * and "does not fix a physically bad link" (RESEARCH §4.1), so it appears only
 * as a caveated, blocked last resort.
 */

import type { NodeSnapshot, ActionKind, Efficacy } from '../types';
import { NodeStatus } from '../types';
import type { Symptom, SymptomKind } from './symptoms';

/** Evidence-grade of a recommendation — surfaced so the UI can distinguish a
 *  measured fact from a construction-class heuristic (DESIGN §3.4, DR). */
export type Basis = 'spec' | 'source' | 'empirical' | 'lore' | 'inference' | 'learned';

/** Cost/blast-radius tier of a candidate. */
export type Cost = 'physical' | 'safe' | 'caution' | 'disruptive' | 'destructive';

export interface PlanCandidate {
  /** Executable verb (Actions Menu / type-CONFIRM), or null for physical guidance. */
  action: ActionKind | null;
  /** Short recommendation label. */
  title: string;
  /** A shorter whole form of `title` (v0.80.0), for a title that cannot keep
   *  its [cost · basis] tag at 80 columns; REMEDY prefers it to a shed tag. */
  short?: string;
  /** Grounded explanation — NO numeric dB claims (RESEARCH §1.7). */
  rationale: string;
  basis: Basis;
  cost: Cost;
  /** Why this can't run right now (protocol / gate / precondition), or null. */
  blocked: string | null;
  /** M5 learned efficacy vs the no-action arm — populated for executable
   *  candidates when the outcome ledger has data; null otherwise. */
  efficacy?: Efficacy | null;
}

export interface Plan {
  kind: SymptomKind;
  nodeId: number | null;
  /** One-line headline recommendation. */
  headline: string;
  /** A shorter whole form of `headline` (v0.80.0), for one over 74 columns. */
  headlineShort?: string;
  /** Ranked candidates (best first). */
  candidates: PlanCandidate[];
}

export interface PlanContext {
  /** Is the write-actions master gate on? (executable candidates need it) */
  writeActions: boolean;
  /** M5: learned efficacy lookup (from the outcome ledger). Optional — when
   *  absent, candidates carry no efficacy note (advisory reads as before). */
  efficacyFor?: (kind: SymptomKind, action: ActionKind) => Efficacy | null;
  /** A missed-replies card is shown on the symptom's node (v0.82.0 review): it
   *  blocks a re-interview, a fact about the node, so every card on it does. */
  repliesMissing?: boolean;
}

const REPLIES_LOST = 'replies lost — an interview needs them';

const REPEATER_RATIONALE =
  'A device far from the controller or behind an RF-hostile wall (metal, foil, stucco-over-lath) is an RF edge node. A mains-powered repeater on an interior path — or relocating the controller — is the physically correct fix. A route rebuild cannot repair a marginal link and can make it worse by discarding a working route.';

/** LR nodes have NO mesh routing — route/repeater/priority remediations are
 *  invalid (rebuild THROWS on them). Only physical/antenna/power apply.
 *  `nodeId` is the authoritative fallback: node ids ≥ 256 are Long-Range by
 *  protocol, so we can recover the LR fact from the symptom's own nodeId even
 *  when the node snapshot is missing (a roster miss) — never failing OPEN into
 *  offering a route/repeater/rebuild candidate for an LR node. */
function isLR(node: NodeSnapshot | undefined, nodeId?: number | null): boolean {
  if (node) return node.isLongRange || node.nodeId >= 256;
  return nodeId != null && nodeId >= 256;
}
/** Battery/FLiRS nodes must not receive test-frame-heavy actions (§4.6). */
function isBatteryOrFlirs(node: NodeSnapshot | undefined): boolean {
  return !!node && (node.battery != null || node.isListening === false);
}

/** Gate an executable candidate: returns a TERSE blocked-reason (rendered as an
 *  inline chip on the Remedy card) or null. Safety gates FAIL CLOSED: when the
 *  node snapshot is missing (a roster miss — the symptom outlived the node in
 *  the roster) we cannot prove a probe is safe, so we withhold it rather than
 *  assume a mains, always-listening node. */
function gateExecutable(node: NodeSnapshot | undefined, ctx: PlanContext, opts: { probes?: boolean } = {}): string | null {
  if (!ctx.writeActions) return 'write actions off';
  if (opts.probes) {
    if (node === undefined) return 'node not in roster — probe withheld';
    if (isBatteryOrFlirs(node)) return 'battery/FLiRS — probe skipped';
  }
  return null;
}

/** The repeater-placement physical candidate — the recurring first-line fix. */
function repeaterCandidate(): PlanCandidate {
  return { action: null, title: 'Add/relocate a repeater on an interior path', rationale: REPEATER_RATIONALE, basis: 'lore', cost: 'physical', blocked: null };
}

/** A node that is down because it was taken away (v0.82.3): its card stays for
 *  as long as the network lists it, and no other step says how that ends. */
function goneCandidate(): PlanCandidate {
  return { action: null, title: 'No longer installed? Remove it from the network', rationale: 'A device that was taken away stays in the network, and this card with it. If it still works, exclude it in Z-Wave JS. If it does not, use "Remove failed node" in the Actions menu, which deletes it from the controller for good: a device that is still needed would have to be included again.', basis: 'source', cost: 'destructive', blocked: null };
}

/** Build the plan for one symptom. Pure. */
/**
 * Which detectors ASK for a given action — the scope of a driver refusal
 * (v0.43.1).
 *
 * A refusal is the driver rejecting a specific premise. `removeFailed` refused
 * means "this node is not failed", which indicts the detector that called it a
 * ghost and nothing else. Attribution by node alone would mark every other open
 * symptom on that node a false positive too — DESIGN.md §M5 deferred refusal
 * detection partly for exactly this reason, and it is why the ledger scopes the
 * stamp instead of widening it.
 *
 * This table is asserted against `planFor` itself in test/planner.test.ts, so
 * it cannot drift from the plans it claims to summarise.
 */
export const REFUSAL_INDICTS: Readonly<Record<string, ReadonlySet<SymptomKind>>> = {
  removeFailed: new Set<SymptomKind>(['ghost-suspect']),
};

/** The kinds a refusal of `action` may indict; empty ⇒ it indicts nothing. */
export function refusalScope(action: ActionKind): ReadonlySet<SymptomKind> {
  return REFUSAL_INDICTS[action] ?? new Set<SymptomKind>();
}

export function planFor(symptom: Symptom, node: NodeSnapshot | undefined, ctx: PlanContext): Plan {
  const nodeId = symptom.nodeId;
  const lr = isLR(node, nodeId);
  const candidates: PlanCandidate[] = [];
  let headline = '';
  let headlineShort: string | undefined;

  switch (symptom.kind) {
    case 'return-path-degraded':
    case 'chronic-return-path':
    case 'weak-signal':
    case 'rtt-degraded': {
      headline = lr
        ? 'Long-Range link — improve placement/antenna (no mesh route to change)'
        : 'Improve the RF path — a repeater or relocation, not a rebuild';
      if (lr) {
        candidates.push({ action: null, title: 'Move the device or the controller / improve antenna', rationale: 'Long-Range nodes talk directly to the controller (no repeaters, no routes). The only fixes are physical: relocate the device or the controller, or improve the antenna. The radio manages its own transmit power.', basis: 'spec', cost: 'physical', blocked: null });
      } else {
        candidates.push(repeaterCandidate());
        // A benign re-poll can confirm the current values without touching routes.
        // Blocked on a Dead node (v0.70.0): zwave_js/refresh_node_values runs the
        // driver's refresh task, which returns before querying anything when the
        // node is Dead, and HA reports success anyway — an action that says it
        // ran and sent nothing.
        candidates.push({ action: 'refreshValues', title: 'Refresh values (re-poll, non-mutating)', rationale: 'Re-reads the node’s current values without changing any route. Confirms the live state; it does not fix a marginal link.', basis: 'source', cost: 'safe', blocked: node?.status === NodeStatus.Dead ? 'node is Dead — zwave-js skips a value refresh on a Dead node, so this would send nothing' : gateExecutable(node, ctx) });
        // Rebuild is the anti-pattern here — offered only to say NOT to.
        candidates.push({ action: 'healNode', title: 'Rebuild routes — NOT recommended here', rationale: 'Rebuilding routes does not fix a physically marginal link and can regress a working route; it also deletes any manually-set priority routes. Only use it after devices were physically moved/added/removed.', basis: 'source', cost: 'disruptive', blocked: 'no topology change — won’t help' });
      }
      break;
    }

    case 'rate-fallback': {
      headline = 'Route regressed below 100k — repeater/placement on that path';
      if (lr) {
        candidates.push({ action: null, title: 'Physical placement (Long-Range has no route to change)', rationale: 'Rate fallback does not apply to Long-Range (100k-only, star topology). If seen, it is a data quirk — no route remediation exists.', basis: 'spec', cost: 'physical', blocked: null });
      } else {
        candidates.push(repeaterCandidate());
        candidates.push({ action: 'healNode', title: 'Rebuild routes (only if a device moved)', rationale: 'A rebuild re-discovers neighbours and may find a faster route IF the topology actually changed — but it deletes manual priority routes and won’t conjure a repeater that isn’t there.', basis: 'source', cost: 'disruptive', blocked: 'no topology change' });
      }
      break;
    }

    case 'route-churn': {
      headline = lr
        ? 'Long-Range — no routes to churn (treat as a data quirk)'
        : 'Route keeps changing — a marginal repeater or intermittent interference';
      if (lr) {
        candidates.push({ action: null, title: 'Physical placement (Long-Range has no mesh routes)', rationale: 'Long-Range nodes hold a single direct link to the controller — there are no routes to churn. If reported here, treat it as a data quirk, not a routing fault.', basis: 'spec', cost: 'physical', blocked: null });
      } else {
        candidates.push({ action: null, title: 'Firm up the marginal repeater on that path', rationale: 'Constant re-routing means the mesh cannot settle on a stable path — usually one intermediate repeater is marginal, or there is intermittent RF interference on the route. Improve or relocate the suspect repeater. A rebuild only re-shuffles the same unstable links and the churn resumes.', basis: 'lore', cost: 'physical', blocked: null });
        candidates.push({ action: 'healNode', title: 'Rebuild routes — NOT recommended (will re-churn)', rationale: 'Rebuilding discards the current routes and re-discovers neighbours, but if the underlying link is marginal the churn simply comes back. Fix the physical path first; it also deletes any manual priority routes.', basis: 'source', cost: 'disruptive', blocked: 'physical-link symptom — won’t settle it' });
      }
      break;
    }

    case 's2-desync': {
      headline = 'Secure link is losing nonce sync — an RF problem, not a security one';
      // Long-Range holds ONE direct link to the controller and has no mesh, so
      // "add a repeater on its path" is advice for a topology that cannot
      // exist there (same guard the route-churn card carries).
      const s2LR = isLR(node, symptom.nodeId); // shared helper: fails closed on a roster miss
      candidates.push(s2LR
        ? { action: null, title: 'Close the distance or clear the obstruction (Long-Range is a direct link)', short: 'Close the distance or clear the obstruction', rationale: 'S2 keeps a rolling nonce (SPAN) in step between controller and device. A storm of resyncs means frames are being lost faster than the sync recovers — the encryption is working, the radio link under it is not. This node is Long-Range: it holds a single direct link to the controller with no intermediate hop to strengthen, so the fix is distance, obstruction, or antenna placement at one end or the other.', basis: 'source', cost: 'physical', blocked: null }
        : { action: null, title: 'Improve the RF path (distance, obstruction, interference)', rationale: 'S2 keeps a rolling nonce (SPAN) in step between controller and device. Resynchronisation is normal after an occasional missed frame, but a storm of resyncs means frames are being lost faster than the sync can recover — the encryption is working as designed, the radio link underneath it is not. Move the device or add a mains repeater on its path.', basis: 'source', cost: 'physical', blocked: null });
      candidates.push({ action: null, title: 'Check whether the device is rebooting', rationale: 'A device that keeps power-cycling loses its nonce state on every boot and produces the same resync pattern. If its other telemetry also restarts (uptime, battery, config reverting), treat it as a power/hardware fault rather than an RF one.', basis: 'lore', cost: 'physical', blocked: null });
      candidates.push({ action: 'reInterview', title: 'Re-interview — NOT a fix for nonce desync', rationale: 'Re-interviewing re-reads capabilities over the SAME degraded link; it neither re-keys the device nor repairs SPAN sync, and on a marginal link it often fails part-way and leaves the node half-interviewed. Fix the RF path first.', basis: 'source', cost: 'caution', blocked: 'RF-link symptom — will not repair it' });
      break;
    }

    case 'dead-flap': {
      headline = 'Reachability runbook — a rebuild cannot repair an unreachable node';
      candidates.push({ action: 'ping', title: 'Ping the node (reachability request)', rationale: "Sends a ping request. HA does not return the result, so watch the node's status/last-seen right after: if it stays dead/unchanged the node is genuinely unreachable and the next steps are physical.", basis: 'source', cost: 'safe', blocked: gateExecutable(node, ctx, { probes: true }) });
      candidates.push({ action: null, title: 'Power-cycle the device, then exclude/re-include if it persists', rationale: 'A flapping/dead node’s first fix is a physical power cycle. A route rebuild’s first step is to query the node — which a dead node cannot answer — so rebuild cannot help here.', basis: 'lore', cost: 'physical', blocked: null });
      break;
    }

    case 'node-down': {
      if (isBatteryOrFlirs(node)) {
        // No ping row (v0.82.3): the gate withholds a probe from these
        // devices, so the card led with a step it did not allow, under a
        // headline that promised it would help.
        headline = 'Battery device is DOWN — the driver proved it, check it in person';
        candidates.push({ action: null, title: 'Check the battery, then trigger the device to make it report', rationale: 'Dead is a measured verdict: a transmission to this node failed and none has since succeeded. This device sleeps, or listens only in short intervals, to save its battery, so it is not pinged, and the useful checks are physical — a fresh battery, then a trigger (motion, a button, opening a door) that makes it transmit. A report from it returns it to Alive.', basis: 'lore', cost: 'physical', blocked: null });
        candidates.push({ action: null, title: 'Check its range if a fresh battery does not help', rationale: 'A device that was moved, or whose nearest repeater lost power, can stop reaching the controller. A report that arrives right after moving it closer is the answer.', basis: 'lore', cost: 'physical', blocked: null });
        candidates.push(goneCandidate());
        break;
      }
      headline = 'Node is DOWN — the driver proved it, a ping often revives it';
      candidates.push({ action: 'ping', title: 'Ping the node', rationale: 'Dead is set REACTIVELY: a transmission to this node failed and none has since succeeded. That is a measured verdict, not an inference from silence. A ping is the cheapest thing that can disprove it — a node whose radio is still present often answers and returns to Alive immediately. With auto-ping enabled this is attempted automatically after its dwell, up to its attempt cap; past that cap the engine says so and stops, and a manual ping is worth trying even then, because the cap expiring says nothing about whether the node is reachable NOW.', basis: 'source', cost: 'safe', blocked: gateExecutable(node, ctx, { probes: true }) });
      candidates.push({ action: null, title: 'Power-cycle the device, then exclude/re-include if it persists', rationale: 'If pings do not bring it back, the runbook is physical: power-cycle the device, and if it stays dead, exclude and re-include it. A route rebuild cannot repair a node that cannot be reached — the rebuild\u2019s first step is to query the node, which a dead node cannot answer.', basis: 'lore', cost: 'physical', blocked: null });
      candidates.push(goneCandidate());
      break;
    }

    case 'quiet-node': {
      // A shown quiet-node stays shown while node-down arms on a node that now
      // reads Dead (v0.82.0 review). The card then says what node-down's says:
      // the Dead mark is a measured verdict, not silence, so the ping is priced
      // as node-down prices it, with no warning that it could mark the node
      // Dead, and the "silence is often not a fault" check gives way to
      // node-down's physical step. HA's recommendation names the same step
      // before and after the hand-over. Dead as the symptom's tick read it, not
      // the live roster (refreshed apart from the tick), so the card agrees
      // with the narrative and evidence above it, both ways (review).
      if (symptom.nodeDead === true) {
        headline = 'Node is quiet and now marked Dead — the driver proved it, a ping often revives it';
        // 81 columns: REMEDY's head row holds 74 at 80 columns (v0.80.0 rule).
        headlineShort = 'Quiet and now marked Dead — a ping often revives it';
        candidates.push({ action: 'ping', title: 'Ping the node', rationale: 'The node hasn’t communicated in a while, and the driver now marks it Dead — a transmission to it failed and none has since succeeded. That is a measured verdict, not an inference from silence. A ping is the cheapest thing that can disprove it — a node whose radio is still present often answers and returns to Alive immediately.', basis: 'source', cost: 'safe', blocked: gateExecutable(node, ctx, { probes: true }) });
        candidates.push({ action: null, title: 'Power-cycle the device, then exclude/re-include if it persists', rationale: 'If pings do not bring it back, the runbook is physical: power-cycle the device, and if it stays dead, exclude and re-include it. A route rebuild cannot repair a node that cannot be reached — the rebuild\u2019s first step is to query the node, which a dead node cannot answer.', basis: 'lore', cost: 'physical', blocked: null });
        break;
      }
      headline = 'Node is quiet — confirm reachability before assuming a fault';
      candidates.push({ action: 'ping', title: 'Ping (consented reachability check)', rationale: 'The node hasn’t communicated in a while, yet it is not marked Dead — silence is not proof of failure. A single consented ping prompts it to respond; watch its status/last-seen for the result (the ping itself returns none). A ping is one ACK-only attempt on the stored routes, so on a marginal link it can itself mark the node Dead; with auto-ping’s liveness sweep on, every mains node is already asked on a cadence, by a routed read where the node has a switch/light value.', basis: 'source', cost: 'caution', blocked: gateExecutable(node, ctx, { probes: true }) });
      // Always-available guidance so a quiet node never renders as a single
      // blocked ping with no next step (esp. write-actions off): silence is often
      // benign, and the physical checks below need no software action.
      candidates.push({ action: null, title: 'Check it is powered and in range before assuming a fault', rationale: 'Silence is often not a fault: a battery or FLiRS device may simply be between wakeups, and a mains device may have lost power or been unplugged. Confirm power and placement before any intervention — a healthy sleeper can look identical to a dead node until it next reports.', basis: 'lore', cost: 'physical', blocked: null });
      break;
    }

    case 'repeated-frames': {
      headline = 'The node does not reliably hear the controller — fix the path first';
      const rfLR = isLR(node, symptom.nodeId);
      // Long-Range is a direct link: no repeater or route can help it (review).
      candidates.push(rfLR
        ? { action: null, title: 'Close the distance or clear the obstruction (Long-Range is a direct link)', short: 'Close the distance or clear the obstruction', rationale: 'The node keeps repeating its frames because the controller\'s acknowledgements do not reach it. A Long-Range node talks to the controller directly, so only distance, obstruction or the antenna placement can change that: move the device or the controller, or clear what sits between them.', basis: 'lore', cost: 'physical', blocked: null }
        : { action: null, title: 'Check what sits between it and the controller', rationale: 'The node keeps repeating its frames because the controller\'s acknowledgements do not reach it: the link works one way. A repeater on the way that is often switched off, a metal box, or distance does this. A mains device placed between this node and the controller strengthens the return path.', basis: 'lore', cost: 'physical', blocked: null });
      if (!rfLR) {
        // Offered only to say when it can help (RESEARCH §4.1): a rebuild does
        // not fix a physically bad link, and it deletes priority routes.
        candidates.push({ action: 'healNode', title: 'Rebuild routes — only after the path changed', rationale: 'A rebuild re-discovers neighbours and assigns new return routes, which is the path the acknowledgement travels, so it can help AFTER a repeater was added or a device moved. On an unchanged path the repeats come back, and it deletes any manual priority routes.', basis: 'source', cost: 'disruptive', blocked: 'no topology change — fix the path first' });
      }
      break;
    }

    case 'missed-replies': {
      // v0.82.0: requests acknowledged, replies missing. The counters cannot
      // say why, so the cheapest test that touches nothing comes first and the
      // path after it. No ping (an answered ping proves nothing about replies)
      // and no rebuild (nothing points at the route). THREE candidates: REMEDY
      // draws three, and the blocked re-interview is the one that prevents
      // harm (review: as a fourth it was never drawn). A value refresh stays
      // in the Actions menu; the power-cycle row names it in its FIRST
      // sentence, the one REMEDY draws under the top candidate (review: as the
      // third sentence it was never on screen).
      headline = 'Requests reach it, its replies go missing — start with the device';
      const mrLR = isLR(node, symptom.nodeId);
      // The Actions menu refuses a refresh on a read-only install, so the
      // drawn line says what it needs there (review).
      const mrRefresh = ctx.writeActions
        ? 'Then refresh its values (Actions menu) to see if replies come back.'
        : 'With write actions on, a value refresh shows if replies come back.';
      candidates.push({ action: null, title: 'Power-cycle the device, then see whether replies come back', short: 'Power-cycle the device', rationale: `${mrRefresh} Every one of these requests was acknowledged, so the device hears the controller; what goes missing is the reply it should send back. A device whose radio or firmware has wedged does this, and taking its power away for 30 seconds (on an in-wall switch, its air-gap tab or the breaker) is the cheapest test. The refresh changes nothing on the device: it is a run of requests that each need a reply, so it shows at once whether replies come back. This clears on its own once its misses average under 15 % per judged half-hour, its newest one included, or once three judged half-hours in a row are answered, the newest beginning 6 hours or more after the half-hour of the last missed reply.`, basis: 'lore', cost: 'physical', blocked: null });
      candidates.push(mrLR
        ? { action: null, title: 'Close the distance or clear the obstruction (Long-Range is a direct link)', short: 'Close the distance or clear the obstruction', rationale: 'If a power-cycle does not bring the replies back, the link may be dropping them. A Long-Range node talks to the controller directly, so only distance, obstruction or the antenna placement can change that: move the device or the controller, or clear what sits between them.', basis: 'lore', cost: 'physical', blocked: null }
        : { action: null, title: 'If replies stay missing, check what sits between it and the controller', short: 'Then check what sits between it and the controller', rationale: 'If a power-cycle does not bring the replies back, check the link: a repeater on the way that is switched off or failing, a metal box, or distance can make a link fail one way. A mains device placed between this node and the controller strengthens it.', basis: 'lore', cost: 'physical', blocked: null });
      candidates.push({ action: 'reInterview', title: 'Re-interview — not while replies go missing', rationale: 'An interview is a long run of requests that each need a reply. While replies go missing it stalls or ends with the device half-known, which is worse than now. Re-interview only after replies come back, and only if its values are wrong.', basis: 'source', cost: 'caution', blocked: REPLIES_LOST });
      break;
    }

    case 'missed-report': {
      headline = 'Sleeping device missed its declared report — check it in person';
      candidates.push({ action: null, title: 'Check the battery, then trigger the device to make it report', rationale: 'The device declared how often it reports and has now missed that by half an interval or more. A Wake Up device takes commands only when it wakes, and although a FLiRS device can be reached at any time, an answer to us is not the report it missed — so the useful checks are physical — a fresh battery, then a trigger (motion, a button, opening a door) that makes it transmit. If it reports, the watch clears on its own.', basis: 'lore', cost: 'physical', blocked: null });
      candidates.push({ action: null, title: 'Check its range if a fresh battery does not help', rationale: 'A device that was moved, or whose nearest repeater lost power, can stop reaching the controller. A report that arrives right after moving it closer is the answer.', basis: 'lore', cost: 'physical', blocked: null });
      break;
    }

    case 'chatty-device': {
      headline = 'Tune the device’s reporting — it is flooding the mesh';
      candidates.push({ action: null, title: 'Reduce its reporting (change-based, not timed) or re-include without S0', short: 'Reduce its reporting or re-include without S0', rationale: 'A device sending orders of magnitude more reports than the mesh median degrades everyone. Fix the cause: raise its reporting thresholds, prefer change-based over timed reports, and avoid S0 security on sensors (it triples the airtime). These are device-config changes, done in the Z-Wave JS UI.', basis: 'source', cost: 'physical', blocked: null });
      candidates.push({ action: 'reInterview', title: 'Re-interview (after changing its config)', rationale: 'Re-reads the device’s capabilities and config — useful after you change its reporting parameters, not a fix on its own.', basis: 'source', cost: 'caution', blocked: gateExecutable(node, ctx) ?? (ctx.repliesMissing === true ? REPLIES_LOST : null) });
      break;
    }

    case 'ghost-suspect': {
      headline = 'Possible ghost — verify before the destructive removal';
      candidates.push({ action: 'removeFailed', title: 'Remove failed node (DESTRUCTIVE — verify first)', rationale: 'Removing a failed node deletes it from the controller and only succeeds if the controller already considers it failed — a responding device cannot be removed this way. This is destructive and permanent: confirm the device is genuinely gone (excluded/factory-reset without exclusion) before running it. Never automated.', basis: 'source', cost: 'destructive', blocked: gateExecutable(node, ctx) });
      candidates.push({ action: null, title: 'First confirm the device is truly gone', rationale: 'If the device still exists, power-cycle it and check whether it rejoins before removing anything. A wrongly-removed real device must be re-included from scratch.', basis: 'lore', cost: 'physical', blocked: null });
      break;
    }

    case 'controller-degraded': {
      headline = 'Controller serial link is struggling — fix the stick side';
      candidates.push({ action: null, title: 'USB-2 port + a short passive extension, away from USB-3; relocate the stick', short: 'USB-2 port + a short extension, away from USB-3', rationale: 'Rising serial NAK/CAN/timeouts are a host↔stick problem, not a per-node RF fault. Z-Wave sticks are prone to USB-3 broadband interference — move it to a USB-2 port on a short passive extension cable, away from USB-3 ports and metal, ideally central.', basis: 'source', cost: 'physical', blocked: null });
      break;
    }

    case 'mesh-interference': {
      headline = symptom.basis === 'inferred'
        ? 'Correlated mesh degradation — likely RF interference (unconfirmed)'
        : 'Correlated mesh degradation — a flooding device is the likely cause';
      if (symptom.basis === 'inferred') {
        candidates.push({ action: null, title: 'Survey the RF environment (900 MHz interferers) — measurement needed to confirm', short: 'Survey the RF environment — measurement needed', rationale: 'Many nodes degraded together with no controller-serial or flooding cause points to an RF-environment event. Common 900 MHz interferers: a utility smart meter, older cordless phones/baby monitors, LoRa/Sidewalk. Confirming this needs a noise-floor reading; treat this as a lead, not a verdict.', basis: 'inference', cost: 'physical', blocked: null });
      } else {
        candidates.push({ action: null, title: 'Fix the flooding device first (see its chatty-device card)', rationale: 'The correlated degradation coincides with a device flooding the mesh — that traffic is the likely cause, not RF interference. Tune the offender’s reporting before looking further.', basis: 'source', cost: 'physical', blocked: null });
      }
      break;
    }

    case 'edge-cluster': {
      // nodeId is the SHARED upstream node (a repeater), not a member. Keep the
      // word "repeater" OUT of candidate TITLES — the invariant test loops every
      // kind through an LR node and forbids a repeater-titled candidate there
      // (an edge-cluster head is never LR, but the guard must hold regardless).
      const shared = nodeId != null ? `#${nodeId}${node ? ' ' + node.name : ''}` : 'the shared node';
      headline = 'Correlated cluster on a shared route — check the common relay, not each node';
      headlineShort = 'Correlated cluster on a shared route — check the common relay';
      candidates.push({
        action: null,
        title: `Inspect the shared upstream node (${shared})`,
        rationale: 'Several nodes that route through one common repeater are failing together — and that repeater itself is not marked degrading. The likely cause is the shared dependency: the repeater’s power, placement, or the RF link between it and its dependents. Check that one node before touching the downstream devices individually.',
        basis: 'inference', cost: 'physical', blocked: null,
      });
      candidates.push({
        action: 'ping',
        title: 'Ping the shared node (confirm it is reachable)',
        rationale: 'A quick reachability check of the common relay. If it is slow or unreachable, that confirms the shared node — not each dependent — is where to intervene. It changes no routes.',
        basis: 'source', cost: 'safe', blocked: gateExecutable(node, ctx, { probes: true }),
      });
      break;
    }

    default: {
      headline = 'No specific remediation — see the symptom detail';
      candidates.push({ action: null, title: 'Observe', rationale: 'This symptom has no specific recommended action yet.', basis: 'inference', cost: 'physical', blocked: null });
    }
  }

  // M5: attach learned efficacy to the executable candidates (physical guidance
  // isn't an action the ledger can score). Purely additive — the recommendation
  // ORDER is unchanged this milestone; efficacy is shown, not yet used to rank.
  if (ctx.efficacyFor) {
    for (const c of candidates) {
      if (c.action != null) c.efficacy = ctx.efficacyFor(symptom.kind, c.action);
    }
  }
  return { kind: symptom.kind, nodeId, headline, ...(headlineShort ? { headlineShort } : {}), candidates };
}

/** Build plans for a list of symptoms (skips ones subsumed under a mesh event —
 *  their recommendation is the mesh event's, per DESIGN §3.3). */
export function planAll(symptoms: Symptom[], nodeOf: (id: number) => NodeSnapshot | undefined, ctx: PlanContext): Plan[] {
  return symptoms.filter((s) => s.subsumedBy == null).map((s) => planFor(s, s.nodeId != null ? nodeOf(s.nodeId) : undefined, ctx));
}
