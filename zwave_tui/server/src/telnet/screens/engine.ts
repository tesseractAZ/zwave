/**
 * ENGINE screen (v0.41) — key `9`. The learned-remediation engine's own state.
 *
 * A gap analysis of this TUI found its largest single class of defect here: the
 * engine had grown far past its screens. Auto-ping — the one thing this add-on
 * does WITHOUT a human pressing a key — had no accessor anywhere in the
 * codebase, so its suppression state, ladder position, miss streaks and probe
 * debt were reachable only by tailing the container log. The M5 ledger was
 * write-only from the operator's chair: episodes opened, ran and closed with
 * their verdicts going to stdout, so REMEDY could read "All clear" while an
 * experiment was mid-flight, and `baseRate` — the number that makes every
 * efficacy claim mean anything — had no render path at all.
 *
 * This screen is the answer to one question: what is the engine doing right
 * now, and what has it learned? It renders three blocks, ordered so that
 * truncation on a small terminal drops the least operational content last:
 *
 *   AUTO-PING   the autonomous write — live suppression, fleet counts, and one
 *               row per node the ladder is actually tracking.
 *   LEDGER LIVE the open episodes, with the confirmation window called out (a
 *               node being scored is recovering, not degraded).
 *   LEARNED     per kind: the control arm WITH its n, the action arms with
 *               their efficacy, and the unscoreable tallies apart from both.
 *
 * Honesty rules this screen keeps: every rate carries its n; a disabled feature
 * says so rather than rendering empty; and a counter that is zero because
 * nothing happened is never shown as if it were a measurement.
 *
 * Pure render: builds a body and hands it to `frame`, which owns the
 * exactly-`view.rows` contract and discloses anything it cannot fit.
 */

import { UNWATCHED_TEXT, type UnwatchedReason } from '../../zwave/missedReport';
import { ADMISSION_SUMMARY } from '../../zwave/admission';
import { PAUSE_ENTITY } from '../../zwave/autonomyPause';
import { c, clipWords, truncate, visLen } from '../ansi';
import { provenance, weight, unscoreableReason } from '../ledgerText';
import { REFUSAL_INDICTS } from '../../zwave/planner';
import { metricOf } from '../../zwave/outcomes';
import { frame } from '../chrome';
import type { ScreenCtx, SymptomKind, ActionKind } from '../../types';
import type { Unjudged } from '../../zwave/zwaveData';

/** Why nothing judges an open episode's node, as its row says it. */
const UNJUDGED_TEXT: Record<Unjudged, string> = {
  'off-roster': 'node off the roster',
  interview: 'interview unfinished',
  registry: 'node just interviewed',
  back: 'node back since the last tick',
};

/** Kinds worth a LEARNED row — the ledger only scores these. */
const SCORED_KINDS: SymptomKind[] = [
  'return-path-degraded', 'chronic-return-path', 'quiet-node', 'dead-flap',
  's2-desync', 'weak-signal', 'rtt-degraded', 'rate-fallback', 'route-churn',
];

/**
 * Kinds the ledger structurally CANNOT score — LEARNED must SAY so (v0.55.0).
 *
 * `SCORED_KINDS` omits these, and omission is a FOURTH way of saying nothing
 * beside the three empty states this screen already distinguishes. REMEDY has
 * disclosed the reason per-card since v0.44.0, but the screen whose stated job
 * is "what has it learned?" did not mention the mesh's most alarming kind at
 * all — so its absence read as "no episode has closed yet" rather than "this
 * arm was never fed and never will be".
 *
 * `node-down` opens no episode at all, so every counter that could bring a row
 * into existence is permanently zero: the row must be UNGATED or it does not
 * exist. Membership is the shared oracle's — a row is emitted only for a kind
 * `unscoreableReason` has a sentence for, bound in both directions by a test so
 * a future unscoreable kind cannot be silently omitted here.
 */
const UNSCORED_KINDS: SymptomKind[] = ['node-down', 'missed-report', 'repeated-frames', 'missed-replies'];

/** Kinds a driver refusal can indict that SCORED_KINDS omits (today
 *  ghost-suspect); LEARNED shows only their refusal tally (v0.79.9). Derived
 *  from the planner's own table, so a kind added there is listed here. */
const REFUSAL_ONLY_KINDS: SymptomKind[] = [...new Set(Object.values(REFUSAL_INDICTS).flatMap((s) => [...s]))]
  .filter((k) => !SCORED_KINDS.includes(k));

/**
 * Roll-up wording, longest first for `pick`.
 *
 * Deliberately NOT `unscoreableReason`'s own sentence: that one needs ~185
 * columns and wraps to three rows, which is right on a REMEDY card devoted to a
 * single symptom and wrong on a summary that must also carry the arms it CAN
 * measure. Every form is a whole true sentence, and the pointer to the card
 * that explains it survives all the way down — the note is useless if the
 * operator cannot find the long version. `by design` survives too: it is the
 * word separating "never will be" from "still learning".
 *
 * The wording indicts the MEASUREMENT, never the action — planner.ts still
 * recommends pinging a dead node, and these two lines sit two keypresses apart.
 */
const UNSCORED_NOTE_FORMS: string[] = [
  '○ not scored by design — an outage episode ends when the node returns, so there is no control arm. See its REMEDY card.',
  '○ not scored by design — no control arm is possible. See its REMEDY card.',
  '○ not scored by design — see its REMEDY card.',
  '○ not scored by design — see REMEDY.',
  '○ not scored — see REMEDY.',
];

/** Each unscored kind's own reason, longest first; the short forms are the
 *  shared generic ones (v0.74.1: missed-report and repeated-frames opened no
 *  episode and got no row, so their absence went unexplained). */
const UNSCORED_FORMS: Partial<Record<SymptomKind, string[]>> = {
  'node-down': UNSCORED_NOTE_FORMS,
  'missed-report': ['○ not scored by design — a sleeping device cannot be probed, so no episode opens. See its REMEDY card.', ...UNSCORED_NOTE_FORMS.slice(2)],
  'repeated-frames': ['○ not scored by design — a 24 h count of duplicate bursts, not a per-sample reading. See its REMEDY card.', ...UNSCORED_NOTE_FORMS.slice(2)],
  'missed-replies': ['○ not scored by design — a 24 h count of missed replies, not a per-sample reading. See its REMEDY card.', ...UNSCORED_NOTE_FORMS.slice(2)],
};

/** Actions the ledger can carry an arm for. */
const ARM_ACTIONS: ActionKind[] = ['ping', 'refreshValues', 'reInterview', 'healNode'];

/**
 * Join `bits` under a width budget WITHOUT splitting one (v0.41.0).
 *
 * Pre-release review caught the first cut clipping mid-number — a measured 41%
 * rendered as `4`, and a node's "GAVE UP — needs a human" vanished entirely at
 * the modal 80x24 because it sat last. A truncated label is a nuisance; a
 * truncated NUMBER is a false reading, and a dropped alarm is worse than both.
 * Bits are emitted whole, in priority order, and anything that does not fit is
 * DISCLOSED as a count rather than silently lost.
 */
function fitBits(prefix: string, bits: string[], width: number): string {
  const sep = ' · ';
  let out = prefix;
  let shown = 0;
  for (const b of bits) {
    const more = bits.length - shown - 1;
    // Reserve room for the overflow marker unless this is the last bit.
    const tail = more > 0 ? sep + `+${more}` : '';
    const candidate = out + (shown === 0 ? '' : sep) + b;
    if (visLen(candidate) + visLen(tail) > width) break;
    out = candidate;
    shown++;
  }
  const dropped = bits.length - shown;
  if (dropped > 0) out += (shown === 0 ? '' : sep) + c.grey(`+${dropped}`);
  return out;
}

/** Epoch ms → local MM-DD. */
function mmdd(t: number): string {
  const d = new Date(t);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Epoch ms → local HH:MM. */
function hhmm(t: number): string {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** ms → a compact age. Never fabricates precision it does not have. */
function age(ms: number | null): string {
  if (ms == null) return '—';
  const m = Math.round(ms / 60_000);
  if (m < 1) return '<1m';
  if (m < 90) return `${m}m`;
  return `${(m / 60).toFixed(1)}h`;
}

/** The longest form that fits, never a clipped one. */
const pick = (width: number, forms: string[]): string =>
  forms.find((f) => f.length <= width) ?? forms[forms.length - 1];

export function renderEngine(ctx: ScreenCtx): string[] {
  const { view, data } = ctx;
  const now = Date.now();
  const body: string[] = [];
  const push = (s: string): void => { body.push(truncate(s, view.cols)); };
  const wide = view.cols >= 100;

  /* ── AUTO-PING ─────────────────────────────────────────────────────────── */
  // The admission rule's verdict rides the header (v0.72.0): automatic
  // remediation is decided, not pending, and the operator should not have to
  // read DESIGN.md to learn that nothing else runs on its own.
  push(c.label('AUTO-PING') + c.grey(pick(view.cols - 'AUTO-PING'.length, [
    `  — the engine's autonomous probes · automatic remediation: ${ADMISSION_SUMMARY}`,
    "  — the engine's autonomous probes · auto-remediation: none admitted",
    "  — the engine's autonomous probes",
  ])));
  const ap = data.autoPingState() ?? null;
  // The pause is read DIRECTLY (v0.72.0 review), not from the last pass's
  // suppression: that lags by a tick after Z, and hides the pause behind any
  // higher-ranked suppressor or an auto-ping that is off.
  const pause = data.autonomyPause();
  // The exits, long and short (second review): at 80 columns the full entity
  // id did not fit and was clipped mid-name. A missing toggle has no exit in
  // Home Assistant: recreate it off, or resume here, which forgets it.
  const pauseHow = (p: NonNullable<typeof pause>, short = false): string => {
    // Controller 3 → A resumes a TUI pause AND forgets a missing toggle, so
    // with either it is named once (third review).
    const viaMenu = p.by.includes('tui') || p.haMissing === true;
    const tui = viaMenu
      ? (p.haMissing ? (short ? 'Controller 3 → A (HA toggle gone)' : 'Controller 3 → A (it also forgets the missing HA toggle, or recreate that toggle off)') : 'Controller 3 → A')
      : null;
    const ha = p.by.includes('ha') && !p.haMissing ? (short ? 'the HA toggle off' : `turn off ${PAUSE_ENTITY}`) : null;
    return [tui, ha].filter((x): x is string => x != null).join(short ? ' + ' : ', then ');
  };
  const pauseLines = (p: NonNullable<typeof pause>, lead: string): string[] => [
    `${lead} (${pauseWho(p)}) · resume: ${pauseHow(p)}`,
    `${lead} (${pauseWho(p)}) · resume: ${pauseHow(p, true)}`,
    `${lead} · resume: ${pauseHow(p, true)}`,
    `paused · resume: ${pauseHow(p, true)}`,
    // Always fits 38 columns (a 40-column terminal).
    `paused · resume: ${p.by.includes('ha') && !p.haMissing ? (p.by.includes('tui') ? '3 → A + HA toggle' : 'HA toggle off') : 'Controller 3 → A'}`,
  ];
  const pauseWho = (p: NonNullable<typeof pause>): string => `by ${p.by.join(' + ')} since ${hhmm(p.since)}, ${age(now - p.since)}`;
  if (!ap) {
    // TWO DIFFERENT FACTS, AND THE SCREEN HAS BOTH (v0.59.0). "auto-ping is
    // disabled, or write actions are off" made the operator go and check which,
    // when `ctx.actionsEnabled` already answers it — and the remedies are
    // opposite: one is a feature toggle, the other is the add-on's master
    // safety gate, which also silences every manual action on every screen.
    push('  ' + c.grey(ctx.actionsEnabled === false
      ? '◷ off — WRITE ACTIONS are off (the master gate). Auto-ping cannot act, and neither can you.'
      : '◷ off — auto-ping is disabled. Write actions are on, so manual actions still work.'));
    if (pause != null) push('  ' + c.grey(pick(view.cols - 2, [
      `automatic writes paused (${pauseWho(pause)}) — nothing to stop while auto-ping is off · resume: ${pauseHow(pause)}`,
      ...pauseLines(pause, 'paused, nothing to stop'),
    ])));
  } else if (ap.lastTickMs == null) {
    push('  ' + c.grey('◷ started, but has not completed a decision pass yet.'));
    // A persisted pause is in force from the first pass (second review).
    if (pause != null) push('  ' + c.yellow(pick(view.cols - 2, pauseLines(pause, 'automatic writes paused'))));
  } else {
    // The owner's pause names who and since when (v0.72.0): it has no expiry,
    // so its age is the fact that matters.
    const showsPause = pause != null && (ap.suppressed === 'paused' || ap.suppressed === 'none');
    const sup = showsPause
      ? c.yellow(`suppressed: paused (${pauseWho(pause!)})`)
      : ap.suppressed === 'none'
        ? c.green('running')
        : ap.suppressed === 'paused'
          ? c.yellow('resuming — auto-ping sends again at its next pass')
          : c.yellow(`suppressed: ${ap.suppressed}`);
    push('  ' + sup + c.grey(`  · last pass ${age(now - ap.lastTickMs)} ago`) +
      c.grey(`  · dwell ${Math.round(ap.config.afterMs / 60_000)}m, max ${ap.config.maxAttempts}/outage`) +
      (ap.config.staleMs > 0 ? c.grey(`, sweep ${Math.round(ap.config.staleMs / 60_000)}m`) : c.grey(', sweep off')));
    if (pause != null) {
      const how = pauseHow(pause);
      push('  ' + c.grey(pick(view.cols - 2, showsPause ? [
        `nothing autonomous is sent — sweep, verification, dead-node ladder, refresh trial · resume: ${how}`,
        `nothing autonomous is sent · resume: ${how}`,
        `nothing autonomous is sent · resume: ${pauseHow(pause, true)}`,
        `resume: ${pauseHow(pause, true)}`,
        ...pauseLines(pause, 'paused').slice(-1),
      ] : pauseLines(pause, 'also paused'))));
    }
    // `—` where the pass never computed a queue: a suppressed tick returns
    // before the sweep and verify queues are read, and printing 0 there would
    // assert an empty backlog the engine never looked at.
    const num = (v: number | null): string => (v == null ? c.grey('—') : c.white(String(v)));
    push('  ' + c.grey('candidates ') + c.white(String(ap.listening)) +
      c.grey('  dead ') + (ap.deadListening > 0 ? c.red(String(ap.deadListening)) : c.white('0')) +
      c.grey('  sweep-due ') + num(ap.staleDue) +
      (ap.staleDue != null && ap.stalestMs != null ? c.grey(` (stalest ${age(ap.stalestMs)})`) : '') +
      c.grey('  verify-owed ') + num(ap.verifyOwed));
    // Only nodes the ladder is actually tracking — a row per healthy node would
    // bury the two that matter.
    const tracked = ap.nodes.filter((n) =>
      n.deadSinceMs != null || n.attempts > 0 || n.missStreak > 0 ||
      n.launchFailures > 0 || n.gaveUp || n.launchGaveUp ||
      // v0.71.0: a node our own probe knocked Dead today, or one held from
      // measurement probes after such a death, is tracked too.
      (n.probeKills24h ?? 0) > 0 || (n.probeHeldUntilMs != null && n.probeHeldUntilMs > now));
    // Nodes the last pass counted Dead and holds no outage for (v0.82.0
    // review): it cleared the record of an id handed over as another device's
    // after it had read the roster, and times the outage from its next pass. No
    // row, under a `dead` count that names one, read as an all-clear.
    const cleared = ap.deadListening - ap.nodes.filter((n) => n.deadSinceMs != null && n.offRosterSinceMs == null).length;
    if (tracked.length === 0 && cleared === 0) {
      // NOT an all-clear when the population is empty by construction
      // (v0.52.0): with the driver-WS flag dump missing, every node's
      // `isListening` is unknown, so the candidate set is empty and this line
      // described an inspection that never happened.
      push('  ' + (ap.suppressed === 'no-capability-data'
        ? c.yellow('○ nothing could be inspected — node capability data is missing, so the') 
        : c.grey('○ no node is in a dead episode, a miss streak, or a launch failure.')));
      if (ap.suppressed === 'no-capability-data') {
        push('    ' + c.yellow(`ladder cannot arm. ${ap.capabilityUnknown} node(s) have unknown is-listening; the driver-WS`));
        push('    ' + c.yellow('flag dump is the only source. This is a MONITORING gap, not a healthy mesh.'));
      }
    } else {
      // ALARM RANK BEFORE THE CAP (v0.80.0). The snapshot lists nodes in id
      // order and the cap is a fixed 8, so on a bad day eight low-id nodes
      // holding a 24 h own-probe kill filled the list and a high-id GAVE UP row
      // fell into the "more tracked" count at every terminal size. The rows
      // that ask for a human come first, then a node Dead now, then a miss
      // streak, then the rest; node id breaks ties. `tracked` is a fresh array.
      const rank = (n: (typeof tracked)[number]): number =>
        n.gaveUp || n.launchGaveUp ? 0 : n.deadSinceMs != null ? 1 : n.missStreak > 0 ? 2 : 3;
      tracked.sort((a, b) => rank(a) - rank(b) || a.nodeId - b.nodeId);
      for (const n of tracked.slice(0, 8)) {
        // Off the roster, the name the data layer still holds (v0.82.0 review).
        const name = data.nodeById?.(n.nodeId)?.name ?? data.nodeName?.(n.nodeId) ?? `node ${n.nodeId}`;
        // ALARMS FIRST. These two are the only rows that ask for a human, so
        // they must survive a narrow terminal; everything after them is
        // context that can be dropped with a disclosed count.
        const bits: string[] = [];
        if (n.gaveUp) bits.push(c.red('GAVE UP — needs a human'));
        // Shorter for a node off the roster, whose next bit says why it has a row.
        if (n.launchGaveUp) bits.push(c.red(n.offRosterSinceMs != null ? 'CANNOT SEND — our fault' : 'CANNOT SEND — our fault, not the node\'s'));
        // A row kept for a node off the roster says so (v0.82.0 review): the
        // header's candidates and dead count the roster of auto-ping's last
        // pass, so without it `dead 0` sat over a DEAD row with nothing to say
        // why. A node back since that pass is on the roster, so its row says
        // when it was off. Before the stale-flag bit, which stays for the whole
        // outage and is of the roster the node is off: after it, the row of a
        // node heard just before it died hid this one at 80 columns.
        if (n.offRosterSinceMs != null) {
          bits.push(c.yellow(data.nodeById?.(n.nodeId) == null ? `off the roster ${age(now - n.offRosterSinceMs)}` : 'off the roster last pass'));
        }
        if (n.talkingWhileDead) bits.push(c.yellow('reads Dead but TALKING — stale flag'));
        if (n.deadSinceMs != null) bits.push(c.red(`DEAD ${age(now - n.deadSinceMs)}`));
        if (n.launchFailures > 0) bits.push(c.red(`${n.launchFailures} unsent`));
        if (n.attempts > 0) bits.push(c.yellow(`attempt ${n.attempts}/${ap.config.maxAttempts}`));
        if (n.missStreak > 0) bits.push(c.yellow(`${n.missStreak} miss${n.missStreak === 1 ? '' : 'es'}`));
        // Only meaningful while the ladder still intends to retry: a node it
        // has abandoned has no next attempt, whatever the backoff clock says.
        if (!n.gaveUp && n.nextEligibleMs != null && n.nextEligibleMs > now) {
          bits.push(c.grey(`next in ${age(n.nextEligibleMs - now)}`));
        }
        if ((n.probeKills24h ?? 0) > 0) bits.push(c.yellow(`${n.probeKills24h} own-probe kill${n.probeKills24h === 1 ? '' : 's'} 24h`));
        if (n.probeHeldUntilMs != null && n.probeHeldUntilMs > now) bits.push(c.grey(`probes held ${age(n.probeHeldUntilMs - now)}`));
        if (n.pending > 0) bits.push(c.grey(`${n.pending} awaiting`));
        push(fitBits('  ' + c.cyan(`#${n.nodeId} ${wide ? name : name.slice(0, 16)}`) + '  ', bits, view.cols));
      }
      if (tracked.length > 8) push('  ' + c.grey(`○ ${tracked.length - 8} more tracked node(s)`));
      if (cleared > 0) {
        push('  ' + c.grey(pick(view.cols - 2, cleared === 1 ? [
          '○ 1 node read Dead has no row: the last pass cleared what was held for it.',
          '○ 1 read Dead has no row: its record was cleared',
          '○ 1 read Dead, record cleared',
        ] : [
          `○ ${cleared} nodes read Dead have no row: the last pass cleared what was held for them.`,
          `○ ${cleared} read Dead have no row: their records were cleared`,
          `○ ${cleared} read Dead, records cleared`,
        ])));
      }
    }
  }

  /* ── REFRESH TRIAL ─────────────────────────────────────────────────────── */
  // The pre-registered experiment (v0.75.0, DESIGN §3.5). Counts, never rates
  // before the verdict: a rate on n = 4 is a guess with decimals.
  const tv = data.refreshTrial?.(now) ?? null;
  if (tv) {
    push(c.label('REFRESH TRIAL') + c.grey(pick(view.cols - 'REFRESH TRIAL'.length, [
      '  — pre-registered experiment (DESIGN §3.5) · running it admits nothing',
      '  — pre-registered experiment · admits nothing',
      '  — admits nothing',
    ])));
    // Each latch names its own way out (v0.75.0 review): an unreadable file is
    // not cleared by a restart, and must not be shown as if it were.
    const clearHow = (k: NonNullable<typeof tv.latch>['clear'], short: boolean): string =>
      k === 'restart-with-option-off' ? (short ? 'restart with the option off' : 'start the add-on with refresh_trial_enabled off')
        : k === 'move-file-aside' ? (short ? 'move the trial file aside' : 'move /data/refresh_trial.json aside (it is left untouched) and restart')
          : k === 'set-trial-path' ? (short ? 'TRIAL_PATH unset' : 'the run script must export TRIAL_PATH')
            : (short ? 'make /data writable' : 'make /data writable and restart');
    if (tv.latch && tv.enabled) {
      push('  ' + c.red(pick(view.cols - 2, [
        `LATCHED: ${tv.latch.reason} (${hhmm(tv.latch.at)}, ${age(now - tv.latch.at)}) · clear: ${clearHow(tv.latch.clear, false)}`,
        `LATCHED: ${tv.latch.reason} · clear: ${clearHow(tv.latch.clear, true)}`,
        `LATCHED · clear: ${clearHow(tv.latch.clear, true)}`,
      ])));
    } else if (!tv.enabled) {
      push('  ' + c.grey(tv.startedAt == null
        ? '◷ off — refresh_trial_enabled is off. Nothing is randomized or sent.'
        : '◷ off — refresh_trial_enabled is off; the record below is kept.'));
      if (tv.latch) push('  ' + c.grey(pick(view.cols - 2, [`latched while off: ${tv.latch.reason} · clear: ${clearHow(tv.latch.clear, false)}`, `latched: ${clearHow(tv.latch.clear, true)}`])));
    } else if (tv.phase !== 'running') {
      const v = tv.verdict;
      push('  ' + (tv.phase === 'passed' ? c.green('PASSED') : tv.phase === 'failed' ? c.yellow('FAILED') : c.grey('RETIRED — not measurable here')) +
        (v ? c.grey(pick(view.cols - 10, [`  · ${v.why} · nothing more is sent`, `  · ${v.why}`, ''])) : c.grey('  · nothing more is sent')));
    } else if (tv.open) {
      const o = tv.open;
      push('  ' + c.cyan(`#${o.nodeId}`) + ' ' + (o.arm === 'treated' ? c.yellow('treated') : c.white('held')) +
        c.grey(`  · decided ${age(now - o.decidedAt)} ago`) +
        (o.arm === 'treated' ? c.grey(`  · send ${o.send ?? '—'}`) : c.grey('  · nothing sent')) +
        c.grey('  · in flight'));
    } else {
      push('  ' + c.green('running') + c.grey(pick(view.cols - 9, [
        `  · waiting: ${tv.idle ?? 'decided this tick'}`,
        `  · ${tv.idle ?? 'decided'}`,
        '',
      ])));
    }
    // The revisit condition's second half, per node: a refresh that sends only
    // the probe's own Get is not a treatment (P5). On a mesh of plain switches
    // this line is why nothing is ever decided.
    if (tv.enabled && tv.profile && tv.profile.mains > 0) {
      const p = tv.profile;
      push('  ' + (p.differs === 0 ? c.yellow : c.grey)(pick(view.cols - 2, [
        `eligible nodes: ${p.differs} of ${p.mains} mains — a refresh must send more than the probe's one Get (P5)${p.unknown > 0 ? `, ${p.unknown} not known yet` : ''}`,
        `eligible nodes: ${p.differs} of ${p.mains} mains (refresh ≠ probe)`,
        `eligible ${p.differs}/${p.mains}`,
      ])));
    }
    if (tv.startedAt != null) {
      const arm = (name: string, t: typeof tv.treated): string =>
        `${name} ${t.n}/${tv.target} (${t.ok} improved${t.deaths > 0 ? ', ' + t.deaths + ' died' : ''})`;
      // Priority order: the arms, then any node a kill excluded (a safety
      // fact), then housekeeping that may drop with a disclosed count.
      const bits = [
        arm('treated', tv.treated),
        arm('held', tv.held),
        ...tv.exclusions.map((x) => c.yellow(`#${x.nodeId} excluded to ${mmdd(x.until)}`)),
        ...(tv.treated.over + tv.held.over > 0 ? [`past 30: ${tv.treated.over}+${tv.held.over}`] : []),
        `unscoreable ${tv.treated.unscoreable}+${tv.held.unscoreable}`,
        `lost ${tv.treated.lost}+${tv.held.lost}`,
        `${tv.decided24h} in 24h`,
        ...(tv.deadlineAt != null && tv.phase === 'running' ? [`deadline ${mmdd(tv.deadlineAt)}`] : []),
      ];
      push(fitBits('  ', bits, view.cols));
    }
  }

  /* ── DRIVER LINK ───────────────────────────────────────────────────────── */
  // The driver-WS socket is where bgRSSI, S2-resync detection and the REAL
  // lastSeen come from. Its status accessor existed from the day the client
  // shipped and nothing read it, so a dormant or schema-mismatched socket
  // degraded three signals silently (v0.43.0).
  const ws = data.driverWsStatus?.();
  if (ws) {
    // Classify on the STATE, never on the sentence (v0.43.0). A first cut
    // pattern-matched the human line and quietly rendered three unhealthy
    // states as benign: the initial 'not started', and every backoff line,
    // whose text is `${reason} — retry in Ns (attempt N)` and need contain
    // none of the words a regex looks for. 'live' is the only healthy state.
    const st = data.driverWsState?.() ?? 'disabled';
    const tone = st === 'live' ? c.grey : st === 'connecting' || st === 'handshake' ? c.grey : c.yellow;
    // THE S2 LANE IS A SEPARATE LIVENESS (v0.62.0). The socket can be `live`
    // while the log subscription that feeds S2-desync detection is dark — the
    // server refused it, the storm guard paused it (v0.76.0: it resumes on its
    // own), it went silent, or the driver logs below info — and the detector is then blind on a screen
    // still rendering DRIVER LINK `live`.
    // `s2LaneLive` collapsed four causes into one boolean whose callers record
    // `null`, so "nothing to report" and "cannot report" were the same value.
    const s2 = data.s2LaneFault?.() ?? null;
    // THE PROSE ON ITS OWN ROW WHEN THE LINK IS DOWN (v0.80.0). As the second
    // bit it was shed at 80 columns, so a link that went dormant mid-run read
    // `dormant · +1`: the cause ("schema mismatch …") and what it costs were on
    // no row an operator at the modal size could see. Live, connecting and
    // handshake keep the prose as a bit — it is status there, not a cause.
    const down = st !== 'live' && st !== 'connecting' && st !== 'handshake';
    push(fitBits(c.label('DRIVER LINK') + '  ',
      [tone(st), ...(down ? [] : [c.grey(ws)]), ...(s2 ? [c.yellowB(`S2 lane ${s2}`)] : [])], view.cols));
    if (down) {
      push('    ' + tone(clipWords(ws, view.cols - 4)));
      // What a link that is not live costs, for the states that had a URL to
      // reach. `disabled` has none, and its row above already says so.
      if (st === 'dormant' || st === 'backoff' || st === 'stopped') {
        push('    ' + c.grey(clipWords(pick(view.cols - 4, [
          'background RSSI, S2-desync and duplicate-frame watches are off',
          'bgRSSI, S2-desync and duplicate-frame watches off',
          'bgRSSI, S2 and dup-frame watches off',
        ]), view.cols - 4)));
      }
    }
    if (s2) {
      const resumeAt = data.s2LaneResumeAt?.() ?? null;
      push('    ' + c.yellow(s2 === 'storm-paused'
        ? `s2-desync and repeated-frames detection is OFF — the driver log stream ran over its limit and is paused; it resumes on its own${resumeAt != null ? ` at ${hhmm(resumeAt)}` : ''}.`
        : s2 === 'silent'
          ? 's2-desync and repeated-frames detection is OFF — no driver log line after verbose ones; re-subscribed once, back with the next line.'
          : s2 === 'level'
            ? 's2-desync and repeated-frames detection is OFF — the driver logs below info, which never writes the lines it counts; back at info.'
            : 's2-desync and repeated-frames detection is OFF — the driver refused the log subscription; it is asked for again on the next reconnect.'));
      // Two causes look the same from here, and neither sends an event; a
      // reconnect does not re-attach a forwarder another client holds started.
      if (s2 === 'silent') push('      ' + c.grey('The log forwarder may be detached (a Z-Wave JS UI debug capture), or the level was lowered with no event.'));
    }
    // THE CAUSE, ON ITS OWN ROW (v0.47.0). A homeId mismatch PURGES driver
    // telemetry, and the operator saw only the bare word `stopped` — the one
    // fact that explains it, and names the misconfiguration behind it, sat in a
    // field no screen read.
    //
    // Its own row rather than a bit: at 80 columns the label, the state and the
    // client's prose already fill the line, so as a bit the fault was the thing
    // shed. An alarm that disappears exactly when the line is busy is not an
    // alarm. There is ample vertical room here.
    const fault = data.driverLinkFault?.() ?? null;
    if (fault) push('  ' + c.yellow(`⚠ ${fault}`));
    // The missed-report watch (v0.73.0): how many sleeping devices it can
    // actually alarm on, and why each other one cannot.
    const sw = data.sleeperWatches();
    if (sw.length > 0) {
      const watched = sw.filter((w) => w.watched).length;
      push(fitBits(c.label('SLEEPERS') + '  ', [
        `${watched} of ${sw.length} watched for a missed report`,
        ...sw.filter((w) => !w.watched && w.reason != null).map((w) => c.grey(`#${w.nodeId} ${UNWATCHED_TEXT[w.reason as UnwatchedReason]}`)),
      ], view.cols));
    }
    push('');
  }

  /* ── LEDGER: LIVE ──────────────────────────────────────────────────────── */
  push('');
  push(c.label('LEDGER — LIVE') + c.grey('  — episodes the engine is measuring right now'));
  const open = data.openEpisodes() ?? null;
  if (open == null) {
    push('  ' + c.grey('◷ no outcome ledger — the learning loop is off.'));
  } else if (open.length === 0 && data.engineStatus().ran === false) {
    // Before the engine's first tick since start nothing has been judged, so
    // an empty ledger is not yet the healthy steady state (v0.82.0 review).
    push('  ' + c.grey(pick(view.cols - 2, [
      '○ no open episodes — the engine has not ticked since start, so nothing is judged yet.',
      '○ no open episodes — the engine has not ticked since start.',
      '○ no open episodes — no engine tick since start.',
      '○ no open episodes.',
    ])));
  } else if (open.length === 0 && (data.symptoms().length > 0 || (ap?.nodes ?? []).some((n) => n.gaveUp || n.launchGaveUp) || (data.unshownSymptoms?.() ?? []).length > 0)) {
    // Not the healthy steady state while a symptom is shown (v0.82.0 review):
    // node-down, missed-report, repeated-frames and missed-replies open no
    // episode, nor does any kind on a node no lane may probe. Nor while
    // auto-ping holds a summons, which it keeps for a node off the roster, no
    // symptom of which is shown; nor while the Log holds a symptom open that
    // is not shown.
    push('  ' + c.grey(pick(view.cols - 2, [
      ...(data.symptoms().length > 0 ? ['○ no open episodes — no live symptom has one; see REMEDY.'] : []),
      '○ no open episodes — see REMEDY.',
      '○ no open episodes.',
    ])));
  } else if (open.length === 0) {
    // Two forms (v0.52.0). At the modal 80 columns the long one came back as
    // `...(this is the healthy steady stat` — `push` blind-truncates, and a
    // sentence that stops mid-word is the defect v0.51.0 closed everywhere else.
    push('  ' + c.grey(pick(view.cols - 2, [
      '○ no open episodes. Nothing is being measured (this is the healthy steady state).',
      '○ no open episodes — nothing being measured (the healthy steady state).',
      '○ no open episodes — the healthy steady state.',
      '○ no open episodes.',
    ])));
  } else {
    // CONFIRMING FIRST (v0.80.0). The ledger lists episodes oldest first, so a
    // chronic kind's old episodes filled the six rows and the one in its
    // confirmation window — the episode an action now would confound — was
    // hidden behind a bare count. A stable sort keeps the age order inside
    // each group, and the overflow line says how many it hides are confirming.
    const ranked = [...open].sort((a, b) => (b.confirming ? 1 : 0) - (a.confirming ? 1 : 0));
    for (const ep of ranked.slice(0, 6)) {
      const who = ep.nodeId == null ? c.blue('MESH') : c.cyan(`#${ep.nodeId}`);
      // Ordered by what an operator loses least by having truncated: the
      // lifecycle state and the arm this episode will (or will not) feed come
      // FIRST, because a clipped "confounded" reads as a clean control point —
      // the v0.35 lesson about the basis glyph, applied to the ledger.
      //
      // A KIND WITH NO RECOVERY METRIC FEEDS NO ARM (v0.82.0 review). No
      // reading can score ghost-suspect, chatty-device, edge-cluster or a
      // mesh-scoped kind (metricOf 'none'): computeVerdict closes it
      // `refused-misdiagnosis` after a refused removal, `unverifiable`
      // otherwise, and neither verdict reaches an arm. Its row read `confirming
      // — symptom absent, scoring · no action — control arm`, two claims of
      // something that never happens. It now says `no arm`, `unscoreable` (or
      // the refusal that decides its verdict), and no `fresh=N`: that window is
      // evidence no score will read. Present facts, never the close: an
      // eviction, a device swap, a mesh-identity change or a restart discards
      // the episode with no verdict at all.
      const unscored = metricOf(ep.kind) === 'none';
      const arm = ep.confounded ? c.grey('confounded — neither arm')
        : ep.actionKind ? c.white(`action: ${ep.actionKind}${unscored ? ' — no arm' : ''}`)
          : c.grey(unscored ? 'no action — no arm' : 'no action — control arm');
      const rest = [c.grey(`open ${age(now - ep.onsetMs)}`), ...(ep.beforeFreshN != null && !unscored ? [c.grey(`fresh=${ep.beforeFreshN}`)] : [])];
      const head = '  ' + who + ' ' + c.white(ep.kind) + '  ';
      // THE LIFECYCLE FORM IS CHOSEN BY FIT (v0.80.0). The long form is 36
      // columns, so at 80 fitBits shed the ARM bit behind it — a confounded
      // episode and a clean control point both read `confirming — symptom
      // absent, scoring · +3`. The long form is used only where the arm bit
      // still fits after it; otherwise the one-word state carries the row.
      // Where even that sheds the arm — 60 columns, behind a long kind name —
      // the arm itself steps down through shorter words, so a confounded
      // episode, a control point and an action arm still read apart:
      // `confounded`, `control arm`, and `action: X` → `X` → `action`. The
      // first rung that survives is used; the last is shed like any bit.
      // An episode open only because nothing judges its symptom claims neither
      // (v0.82.0 review): `degraded — symptom live` stood for a node off the
      // roster, and for a healthy replacement through its whole interview.
      const life = ep.confirming ? c.green('confirming') : ep.unjudged != null ? c.cyan('not judged') : c.yellow('degraded');
      const scoring = !unscored ? 'scoring' : ep.actionRefused === true ? `${ep.actionKind} refused` : 'unscoreable';
      const lifeLong = ep.confirming ? c.green(`confirming — symptom absent, ${scoring}`)
        : ep.unjudged != null ? c.cyan(`not judged — ${UNJUDGED_TEXT[ep.unjudged]}`)
          : c.yellow('degraded — symptom live');
      const long = fitBits(head, [lifeLong, arm, ...rest], view.cols);
      const short = fitBits(head, [life, arm, ...rest], view.cols);
      const armShort = ep.confounded ? [c.grey('confounded')]
        : ep.actionKind && unscored ? [c.white(`action: ${ep.actionKind} — no arm`), c.white(`${ep.actionKind} — no arm`), c.white('no arm')]
          : ep.actionKind ? [c.white(`action: ${ep.actionKind}`), c.white(ep.actionKind), c.white('action')]
            : [c.grey(unscored ? 'no arm' : 'control arm')];
      const fitted = armShort.map((a) => fitBits(head, [life, a, ...rest], view.cols));
      const k = fitted.findIndex((r, i) => r.includes(armShort[i]));
      push(long.includes(arm) ? long
        : short.includes(arm) ? short
          : fitted[k < 0 ? fitted.length - 1 : k]);
    }
    if (open.length > 6) {
      const more = open.length - 6;
      const hiddenConfirming = ranked.slice(6).filter((e) => e.confirming).length;
      const k = hiddenConfirming > 0 ? ` (${hiddenConfirming} confirming)` : '';
      push('  ' + c.grey(pick(view.cols - 2, [`○ ${more} more open episode${more === 1 ? '' : 's'}${k}`, `○ ${more} more${k}`])));
    }
  }

  /* ── LEDGER: LEARNED ───────────────────────────────────────────────────── */
  push('');
  push(c.label('LEARNED') + c.grey('  — every rate with the n behind it'));
  const legendAt = body.length; // filled in below, only if a weight is printed
  let anyLearned = false;
  for (const kind of SCORED_KINDS) {
    const arm = data.controlArm(kind) ?? null;
    const unver = data.unverifiableCount?.(kind) ?? 0;
    const transient = data.unverifiableTransientCount?.(kind) ?? 0;
    const under = data.unverifiableUndersampledCount?.(kind) ?? 0;
    const unprobe = data.unverifiableUnprobeableCount?.(kind) ?? 0;
    const conf = data.confoundedCount?.(kind) ?? 0;
    const fp = data.falsePositives?.(kind) ?? 0;
    const arms = ARM_ACTIONS
      .map((a) => ({ a, e: data.efficacyFor(kind, a) }))
      .filter((x) => x.e != null && x.e.n > 0);
    // PER ACTOR (v0.72.0). `efficacyFor` reads the operator's arm; the ladder's
    // is shown on its own row and never claimed, and whatever the pooled arm
    // learned before actors were recorded is shown as exactly that.
    const actors = data.actorArms(kind);
    const ladder = actors.filter((x) => x.origin === 'engine' && x.n > 0);
    const yourDeaths = new Map(actors.filter((x) => x.origin === 'you' && x.killedAfter > 0).map((x) => [x.action, x.killedAfter]));
    // The pre-actor share is its own decayed snapshot (v0.72.0 review) — not
    // `pooled − Σ actors`, which cannot be subtracted under decay.
    const legacy = ARM_ACTIONS.map((a) => {
      const p = data.pooledArm(kind, a);
      return p != null && p.legacyN >= 0.5 ? { a, n: p.legacyN, nodes: p.legacyNodes } : null;
    }).filter((x): x is { a: ActionKind; n: number; nodes: number } => x != null);
    const live = data.liveSpan(kind);
    const nothing = (arm == null || arm.n === 0) && arms.length === 0 && ladder.length === 0 && legacy.length === 0 &&
      yourDeaths.size === 0 && unver + transient + under + unprobe + conf + fp === 0;
    if (nothing) continue;
    anyLearned = true;
    const parts: string[] = [];
    if (arm != null && arm.n > 0) {
      // The base rate ALWAYS with its n and its provenance: a self-heal rate
      // from one node is not a fact about the kind.
      // The control arm's OWN regressions too (v0.44.0): a kind that
      // self-heals 60% and self-worsens 30% is a different animal from one
      // that self-heals 60% and stalls 40%, and `controlArm().bad` was being
      // tallied, persisted and plumbed end-to-end while no screen showed it.
      const armHarm = arm.bad >= 0.5 ? `, ${weight(arm.bad)} worse` : '';
      // THE SAME READINESS RULE THE STORE APPLIES (v0.50.0). This printed
      // `ok / n` gated only on `n > 0`, while `outcomes.baseRate()` returns
      // NULL below `minEpisodes` — so one tally produced `self-heal 100%
      // (n≈1.0)` here and nothing at all for REMEDY and the planner. Live on
      // 2026-09-03: `route-churn self-heal 100% (n≈1.0, sources not recorded)`,
      // a rate from ONE episode with its provenance unknown.
      //
      // Showing `n` beside it was the old defence, and v0.43.1 settled that it
      // is not enough — which is exactly why the ACTION arm says
      // "still learning (n≈2.0 of 4)" rather than quoting a percentage.
      if (arm.n + 1e-9 < arm.minN) {
        parts.push(c.grey(`self-heal still learning (${weight(arm.n)} of ${arm.minN}${provenance(arm.nodes)})`));
      } else {
        parts.push(c.white(`self-heal ${Math.round((arm.ok / arm.n) * 100)}%`) +
          c.grey(` (${weight(arm.n)}${provenance(arm.nodes)}${armHarm})`));
      }
    } else {
      parts.push(c.grey('self-heal not yet measured'));
    }
    // BITS CARRY A PRIORITY (v0.44.0). fitBits drops whole bits from the right,
    // so at 80 columns the regression count — the longest bit and the one that
    // argues against acting — was the first thing to disappear, leaving the
    // benign arms on screen. Sorting the ARMS was not enough: the self-heal bit
    // and the earlier arms still consumed the width first. AUTO-PING already
    // orders alarm-first for exactly this reason; this now does too.
    //
    //   0 = a measured regression      1 = an arm's own verdict
    //   2 = the kind's background rate   3 = a bound
    //
    // The control arm sits BELOW the action arms deliberately: when a harm
    // finding and an efficacy both need the line, the kind's background
    // self-heal rate is the context, not the subject, and 80 columns cannot
    // hold all three.
    const pri: number[] = parts.map(() => 2);
    const bit = (text: string, p: number): void => { parts.push(text); pri.push(p); };
    for (const { a, e } of arms) {
      // The regression count is its OWN bit, not concatenated into the arm's
      // (v0.44.0): welded together they pushed the whole arm past 80 columns
      // and fitBits dropped ALL of it, so the modal terminal lost both the
      // efficacy and the harm. Separate bits degrade one at a time.
      if (e!.expectedEfficacy != null) {
        bit(c.green(`${a} ${Math.round(e!.expectedEfficacy * 100)}%`) +
          c.grey(` (${weight(e!.n)}${provenance(e!.nodes)})`), 1);
        // The bound ON A GRANTED CLAIM. The point estimate is the honest best
        // guess, but it is not what earned the claim — this is. `at 95%` is not
        // decoration: a naked second percentage beside a point estimate reads
        // as a range endpoint of unknown kind.
        if (e!.lowerBound != null) bit(c.grey(`${a} ≥${Math.round(e!.lowerBound * 100)}% at 95%`), 3);
      } else if (!e!.ready) {
        // THIRD STATE (v0.44.0). An arm below readiness was rendered with the
        // same words as one that was measured and found wanting — "not
        // distinguishable" reads as a learned verdict, and it was being applied
        // to arms nobody had tried often enough to judge. Its provenance rides
        // along: a below-readiness arm is exactly where "one node repeated
        // three times" is most likely.
        bit(c.grey(`${a} still learning (${weight(e!.n)} of ${e!.minN}${provenance(e!.nodes)})`), 1);
      } else if (e!.bar == null) {
        // FOURTH STATE (v0.44.0). "Not distinguishable" asserts a comparison
        // was made and came out level. With no control arm measured, no
        // comparison was performed at all — REMEDY has said so since v0.43.1
        // and this screen was still claiming the verdict.
        bit(c.grey(`${a} measured, no control arm yet (${weight(e!.n)}${provenance(e!.nodes)})`), 1);
      } else {
        // Provenance on the withheld arm too (v0.43.1): "one node repeated six
        // times" is exactly the shape that fails to distinguish itself.
        bit(c.grey(`${a} not distinguishable (${weight(e!.n)}${provenance(e!.nodes)})`), 1);
      }
      // Its own bit, and marked as the decayed weight it is — this screen's
      // legend says bare numbers are cumulative node counts.
      if (e!.harmed >= 0.5) bit(c.yellow(`${a}: ${weight(e!.harmed)} worse`), 0);
    }
    // A death soon after the operator's action (v0.72.0) is harm evidence, and
    // ranks with a measured regression.
    for (const [a, k] of yourDeaths) bit(c.yellow(`${a}: Dead ≤15m after ×${k}`), 0);
    push('  ' + c.white(kind));
    // Stable sort by priority: regressions survive a narrow terminal, bounds
    // are shed first. `map`+`sort` on indices keeps the within-priority order.
    const laid = parts.map((t, i) => ({ t, p: pri[i], i }))
      .sort((x, y) => x.p - y.p || x.i - y.i).map((b) => b.t);
    push(fitBits('    ', laid, view.cols));
    for (const x of ladder) {
      push(fitBits('    ', [
        c.grey(`ladder ${x.action} ${weight(x.n)}${provenance(x.nodes)}`),
        c.grey('shown, never claimed'),
        c.grey(x.lastAt == null ? 'never scored' : `last scored ${age(now - x.lastAt)} ago`),
        ...(x.killedAfter > 0 ? [c.yellow(`Dead ≤15m after ×${x.killedAfter}`)] : []),
      ], view.cols));
    }
    for (const x of legacy) {
      push(fitBits('    ', [
        c.grey(`(learned before v0.72.0, all origins: ${x.a} ${weight(x.n)}${provenance(x.nodes)} — not claimed)`),
      ], view.cols));
    }
    const tallies: string[] = [];
    if (unver > 0) tallies.push(`${unver} unscoreable (thin evidence)`);
    if (transient > 0) tallies.push(`${transient} transient blink${transient === 1 ? '' : 's'}`);
    if (under > 0) tallies.push(`${under} undersampled (node reports too rarely)`);
    if (unprobe > 0) tallies.push(`${unprobe} unprobeable`);
    if (conf > 0) tallies.push(`${conf} confounded`);
    if (fp > 0) tallies.push(`${fp} refused as misdiagnosis`);
    // HOW MANY EPISODES LIVE LONG ENOUGH TO ACT ON (v0.72.0), and how many of
    // those could be scored — over the last 30 days. Only these could ever be
    // evidence for an automatic action. They are episodes, not nodes: one
    // chronic node re-arming every half hour once made 8 of 12 new closures,
    // so the count names how many nodes it came from and the one with the most
    // (v0.75.1) — in the same bit, so it is never shown without them. Per-node
    // counts start with v0.75.1; until they cover every closure, the bit says
    // how many they do cover, and since when — to the minute, because every
    // closure after the first attributed one is attributed.
    let liveRow: string | null = null;
    if (live) {
      const a = live.scored[1] + live.scored[2] + live.scored[3];
      const b = a + live.unscored[1] + live.unscored[2] + live.unscored[3];
      const since = now - live.since < 30 * 86_400_000 ? `since ${mmdd(live.since)}` : 'in 30 d';
      if (b > 0) {
        const count = `live ≥10m: ${a}/${b} scored`;
        const top = live.byNode[0];
        if (top && live.byNodeN > 0) {
          // Its own row, longest form that fits (v0.75.1 review): one bit on
          // the tallies row was dropped whole at 80 columns, hiding the count.
          // Every form keeps "from k nodes" — the count is never unattributed —
          // and, when coverage is partial, how many of it the nodes account for.
          const k = live.byNode.length;
          const nodes = `from ${k} node${k === 1 ? '' : 's'}`;
          const named = nodes + (k === 1 ? ` (node ${top.nodeId})` : top.n >= 2 ? ` (node ${top.nodeId}: ${top.n})` : '');
          const full = live.byNodeN >= a;
          const at = live.byNodeSince == null ? null : `${mmdd(live.byNodeSince)} ${hhmm(live.byNodeSince)}`;
          const part = full ? '' : at ? `${live.byNodeN} since ${at} ` : `${live.byNodeN} of them `;
          const partShort = full ? '' : `${live.byNodeN} attributed, `;
          const partMin = full ? '' : `${live.byNodeN} `;
          const sep = full ? ' ' : ' · ';
          liveRow = pick(view.cols - 6, [
            `${count} ${since}${sep}${part}${named}`,
            `${count} ${since}${sep}${part}${nodes}`,
            `${count} ${since}${sep}${partShort}${nodes}`,
            `${count}${sep}${partMin}${nodes}`,
          ]);
        } else {
          // Before the first attributed closure: the count alone, still on its
          // own row, so the tallies before it cannot crowd it out.
          liveRow = pick(view.cols - 6, [`${count} ${since}`, count]);
        }
      }
    }
    // fitBits, NOT a raw join (v0.51.0). `push` blind-truncates, so at 80 cols
    // this row read "...· 2 undersampled (node r" and three tallies — including
    // `refused as misdiagnosis`, the ledger's own count of times it decided a
    // detector was WRONG — vanished with nothing disclosing the loss. The row
    // eight lines above already used fitBits; this one never did.
    // `push` stays: at cols 1-5 fitBits emits prefix + `+N` wider than the
    // frame, and only truncate enforces renderContract's `visLen <= cols`.
    if (tallies.length) push(fitBits('    ' + c.grey('○ '), tallies.map((t) => c.grey(t)), view.cols));
    if (liveRow) push('    ' + c.grey('○ ' + liveRow));
  }
  // REFUSALS OF A KIND NO ROW ABOVE LISTS (v0.79.9). `ghost-suspect` is the one
  // kind a driver refusal indicts, and SCORED_KINDS never held it, so its tally
  // reached REMEDY's card and no row here. Two rows, like every kind above, so
  // the tally survives 40 columns.
  for (const kind of REFUSAL_ONLY_KINDS) {
    const fp = data.falsePositives?.(kind) ?? 0;
    if (fp <= 0) continue;
    anyLearned = true;
    push('  ' + c.white(kind));
    push(fitBits('    ' + c.grey('○ '), [c.yellow(`${fp} refused as misdiagnosis`)], view.cols));
  }
  // POSSIBLE HARM, per action (v0.72.0): a route-kind symptom that opened soon
  // after an action on the same node. Not per kind — the new symptom is rarely
  // the kind the action was aimed at.
  const routeAfter = ARM_ACTIONS.flatMap((a) => (['you', 'engine'] as const).map((o) => ({ a, o, k: data.routeSymptomsAfter(a, o) })))
    .filter((x) => x.k > 0);
  if (routeAfter.length > 0) {
    anyLearned = true;
    push(fitBits('  ' + c.yellow('route symptoms opened ≤15m after: '), routeAfter.map((x) => c.yellow(`${x.a} (${x.o}) ×${x.k}`)), view.cols));
  }
  // UNGATED: no counter can ever bring these rows into existence, because the
  // kind opens no episode. They are the difference between "not yet" and "never".
  for (const kind of UNSCORED_KINDS) {
    if (unscoreableReason(kind) == null) continue;   // the oracle is the authority
    push('  ' + c.white(kind));
    push('    ' + c.grey(pick(view.cols - 4, UNSCORED_FORMS[kind] ?? UNSCORED_NOTE_FORMS)));
  }
  // WHETHER A WEIGHT IS SHOWN (v0.79.9), read from the LEARNED rows themselves:
  // weight() is the only source of `n≈` in them. anyLearned is not it: a
  // refusal-only or tallies-only kind sets it with no weight in its rows, and
  // a narrow row can shed the bits that carried one.
  const weightShown = body.slice(legendAt).some((l) => l.includes('n≈'));
  if (!anyLearned) {
    push('  ' + c.grey('○ nothing learned yet — no episode of any scored kind has closed.'));
  } else if (weightShown) {
    // The only place either screen says what these two numbers ARE (v0.43.1):
    // one is a decaying weight, the other a running total, printed side by side
    // in identical styling with nothing to tell them apart. Inserted rather
    // than pushed so it sits under the LEARNED label — and only when a weight
    // is actually on screen, since explaining an absent notation is noise.
    // The short form keeps the saturation figure, which is the part a
    // truncating terminal was cutting off. The shortest is whole at 40
    // columns (v0.79.9), where the short one read "nodes cumula".
    const legend = [
      '  n≈ is recent-weighted and saturates near 33; node counts are cumulative',
      '  n≈ decays, saturates ~33; nodes cumulative',
      '  n≈ decays, caps ~33; nodes cumulative',
    ];
    body.splice(legendAt, 0, c.grey(legend.find((f) => visLen(f) <= view.cols) ?? legend[legend.length - 1]));
  }

  return frame(view, data, {
    title: 'ENGINE',
    body,
    // [Z] pauses every autonomous write at once (v0.72.0) — no CONFIRM,
    // because it removes writes and sends nothing.
    keys: [['Z', 'PAUSE', 1], ['1-9', 'SCREENS'], ['Q', 'BACK']],
  });
}
