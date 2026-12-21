/**
 * ACTIVITY LOG — the live, scrollable stream of Z-Wave activity (v0.8).
 *
 * A real-time feed of everything the mesh does: device value changes (a light
 * toggles, a sensor reads, a lock changes), node status transitions
 * (alive/dead/asleep), route changes, zwave_js notifications, and operator
 * command outcomes. Newest at the top.
 *
 * Layout (exactly `view.rows` lines, each ≤ `view.cols`):
 *   ┌ header ─ title · N events · [date-range] [errors] ─ cursor pos ┐
 *   │ list   ─ scrollable, cursor-highlighted rows                    │
 *   ├ ─────  (separator, only when the terminal is tall enough)       │
 *   │ detail ─ the selected event's full details + associated device  │
 *   └ legend ─ j/k move · space/b page · ⏎ device · d date · o errors │
 *
 * Navigation lives in `../input` (`applyLogKey`) so the cursor and the visible
 * window are computed from the SAME `filteredEvents`/`logLayout` helpers — the
 * two can never disagree.
 */

import { c, center, clipWords, padEnd, truncate, visLen } from '../ansi';
import type { DataProvider, LogEvent, ScreenCtx } from '../../types';
import { LOG_RANGE_LABEL } from '../../types';
import { filteredEvents, logLayout, rangeBounds, syncLogCursor } from '../input';
import { frame } from '../chrome';
import { fmtElapsed } from '../gauges';
import { windowStart } from './overview';

/** Width of the node-reference column ("#7 Garage Sensor"). */
const NODE_W = 18;

export function renderLog(ctx: ScreenCtx): string[] {
  const { view, data } = ctx;
  const W = view.cols;
  const H = view.rows;

  const events = filteredEvents(data, view);
  syncLogCursor(view, events);
  // The span the COUNT above was observed over: what the in-memory ring can
  // still reach, clipped to the selected range. `data.events()` is newest-first.
  const now = Date.now();
  const ring = data.events();
  const ringOldest = ring.length ? ring[ring.length - 1].ts : null;
  const { lo, hi } = rangeBounds(view.logRange, now);
  const observedMs = ringOldest == null
    ? null
    : Math.max(0, Math.min(now, hi ?? now) - Math.max(ringOldest, lo ?? ringOldest));
  const { listRows, detailRows, showDetail } = logLayout(H);

  // ── list body (exactly listRows lines) ──────────────────────────────────
  const body: string[] = [];
  if (events.length === 0) {
    const msg =
      view.errorsOnly || view.logRange !== 'all'
        ? [
            c.grey('No events match the current filters.'),
            // D CYCLES, IT DOES NOT WIDEN (v0.55.0). `applyLogKey` steps MODULO
            // LOG_RANGE_ORDER, and measured against rangeBounds three of the six
            // steps do not widen:
            //   all -> hour        infinite -> 1h    NARROWER
            //   24h -> today       24h -> 12h        NARROWER (today is inside 24h)
            //   today -> yesterday DISJOINT — yesterday's `hi` is today's start,
            //                      so it is not a widening at all
            // O is a TOGGLE, so from errorsOnly it narrows too. "widen" sent the
            // operator to press a key that can REMOVE the evidence they came for.
            c.grey(filterSummary(view) + ' — press ') + c.cyanB('D') + c.grey('/') + c.cyanB('O') + c.grey(' to change'),
            // The ring is in-memory and session-scoped (LOG_MAX entries, no
            // disk). When it does not reach back to the range start (or the
            // range has none), an empty list can mean the evidence was evicted
            // or never survived a restart, not that the filter is too narrow
            // (v0.41; keyed on the ring's reach since v0.79.9, not a list of
            // wide ranges — an empty ring after a restart empties TODAY too).
            ...(ringOldest == null || lo == null || ringOldest > lo
              // TWO FORMS: the long one is 84 visible columns and `center()`
              // falls through to a blind truncate at the modal 80, so the
              // disclosure that the ring is VOLATILE was itself silently cut to
              // "...and is empty after a rest" (v0.55.0).
              ? [c.grey(pickFit(W - 4, [
                  'This ring is in memory only — it holds recent activity and is empty after a restart.',
                  'This ring is in memory only — it is empty after a restart.',
                  'In-memory ring — empty after a restart.',
                ]))]
              : []),
          ]
        : [c.grey('Waiting for activity — device, status and route changes appear here live.')];
    const top = Math.max(0, Math.floor((listRows - msg.length) / 2));
    for (let i = 0; i < listRows; i++) {
      const m = i - top;
      body.push(m >= 0 && m < msg.length ? center(msg[m], W) : '');
    }
  } else {
    const start = windowStart(view.logCursor, view.logScroll, events.length, listRows);
    view.logScroll = start; // persist for a proper sticky window next frame
    for (let i = 0; i < listRows; i++) {
      const idx = start + i;
      body.push(idx < events.length ? eventRow(events[idx], data, W, idx === view.logCursor) : '');
    }
  }

  // ── detail pane ──────────────────────────────────────────────────────────
  if (showDetail) {
    body.push(c.grey('─'.repeat(W)));
    for (const line of detailLines(events[view.logCursor], data, W, detailRows)) body.push(line);
  }

  return frame(view, data, {
    title: 'ACTIVITY LOG',
    rightStatus: rightStatus(view, events.length, observedMs),
    body,
    keys: [
      ['↑↓', 'MOVE'], ['␣/b', 'PAGE', 2], ['⏎', 'DEVICE', 1], ['M', 'ACK', 5], ['D', 'DATE', 4],
      ['O', 'ERRORS', 3], ['1-9', 'SCREENS'], ['Q', 'CLOSE'],
    ],
  });
}

/* ── title-rule status ─────────────────────────────────────────────────── */

function rightStatus(view: ScreenCtx['view'], total: number, observedMs: number | null): string {
  // A COUNT CARRIES ITS WINDOW (v0.51.0). The ring silently drops its tail at
  // LOG_MAX=2000 with no counter and no marker, so `247 EVENTS · LAST 7 DAYS`
  // was two independent claims the operator read as one: the label is the
  // filter asked for, the count is over whatever the ring still holds. On a
  // busy mesh those differ by days. The window here is ring coverage INTERSECTED
  // with the selected range, so it reduces to the ring's own span on ALL and
  // never over-claims reach the ring does not have.
  const chips: string[] = [c.white(String(total)) + c.grey(total === 1 ? ' EVENT' : ' EVENTS') +
    (observedMs != null ? c.grey('/' + fmtElapsed(observedMs)) : '')];
  chips.push(c.blue(`◷ ${LOG_RANGE_LABEL[view.logRange].toUpperCase()}`));
  if (view.errorsOnly) chips.push(c.yellowB('▲ ERRORS'));
  chips.push(c.grey(total > 0 ? `${view.logCursor + 1}/${total}` : '0/0'));
  return chips.join(c.grey(' · '));
}

function filterSummary(view: ScreenCtx['view']): string {
  const parts = [LOG_RANGE_LABEL[view.logRange]];
  if (view.errorsOnly) parts.push('errors only');
  return parts.join(', ');
}

/* ── one event row ─────────────────────────────────────────────────────── */

function eventRow(ev: LogEvent, data: DataProvider, W: number, selected: boolean): string {
  const cursor = selected ? c.cyanB('▶') : ' ';
  const time = c.grey(fmtTime(ev.ts));
  const tag = kindTag(ev);
  const node = padEnd(nodeRef(ev.nodeId, data), NODE_W);

  const prefix = `${cursor} ${time} ${tag} ${node} `;
  const textW = Math.max(0, W - visLen(prefix));
  // WHOLE WORDS (v0.51.0). `truncate` cut mid-character with no marker, so a
  // value change of `812 -> 1240` rendered as `812 -> 12` — a different number
  // that reads as complete — while the SAME frame's Detail row showed the true
  // one. A row that contradicts its own screen is worse than a short row.
  const text = sevColor(ev)(clipWords(ev.text, textW));
  return prefix + text;
}

/* ── cell formatters ───────────────────────────────────────────────────── */

/** A 3-letter, colour-coded category tag — scannable at a glance. */
function kindTag(ev: LogEvent): string {
  switch (ev.kind) {
    case 'value':
      return c.cyan('val');
    case 'status':
      return ev.severity === 'error' ? c.redB('sts') : c.white('sts');
    case 'route':
      return c.grey('rte');
    case 'notification':
      return c.yellow('ntf');
    case 'action':
      return c.cyanB('act');
    case 'symptom':
      return c.yellowB('sym');
    case 'system':
      return c.grey('sys');
  }
}

function sevColor(ev: LogEvent): (s: string) => string {
  if (ev.severity === 'error') return ev.acked ? c.red : c.redB;
  if (ev.severity === 'warn') return c.yellow;
  return c.white;
}

function nodeRef(nodeId: number | null, data: DataProvider): string {
  if (nodeId == null) return c.grey('— network');
  const n = data.nodeById(nodeId);
  const name = n?.name ?? data.nodeName?.(nodeId) ?? `node ${nodeId}`;
  return c.cyan(`#${nodeId}`) + ' ' + c.white(name);
}

/* ── detail pane ───────────────────────────────────────────────────────── */

function detailLines(ev: LogEvent | undefined, data: DataProvider, W: number, rows: number): string[] {
  const lines: string[] = [];
  if (!ev) {
    lines.push(c.grey('  (no event selected)'));
  } else {
    lines.push(field('Time', `${c.white(fmtDateTime(ev.ts))}  ${c.grey('· ' + relTime(ev.ts))}`, W));
    lines.push(
      field(
        'Type',
        `${kindWord(ev)} ${c.grey('·')} ${sevWord(ev.severity)} ${c.grey('·')} ${ev.source === 'you' ? c.cyan('operator') : ev.source === 'engine' ? c.yellow('engine (auto)') : c.grey('network')}`,
        W,
      ),
    );
    lines.push(field('Device', deviceLine(ev.nodeId, data), W));
    if (ev.entityId) {
      // Lead with the FRIENDLY name when the capture carried one (v0.35). It was
      // recorded on every value event and thrown away here, so a pane whose whole
      // job is "which thing did this?" answered `sensor.node_27_illuminance`
      // while the answer "Back Porch Motion" sat unread on the same object.
      //
      // …but only when the id still fits BESIDE it. field() truncates blindly
      // from the right, so at 80 columns a leading name pushed the id past the
      // cut — clipping `sensor.node_27_illumina…` into a different, plausible
      // id (v0.35 review). The id is the one part that must never be mangled
      // (it is what you type into HA), so when both cannot fit the id wins and
      // the name is dropped — exactly the pre-v0.35 row.
      const domainTag = ' (' + (ev.domain ?? '?') + ')';
      const nameFits = !!ev.entityName &&
        ev.entityName.length + 1 + ev.entityId.length + domainTag.length <= W - 10;
      const label = nameFits
        ? `${c.white(ev.entityName!)} ${c.grey(ev.entityId)}`
        : c.white(ev.entityId);
      lines.push(field('Entity', `${label}${c.grey(domainTag)}`, W));
    }
    if (ev.oldState != null || ev.newState != null) {
      lines.push(field('Change', `${c.grey(ev.oldState ?? '—')} ${c.cyan('→')} ${c.white(ev.newState ?? '—')}`, W));
    }
    // Detail is the LAST field, so every row the fixed fields did not use is
    // ours. This blind-truncated at W-10 while 3-5 of its 9 rows sat blank, and
    // the list row above clips harder still — so the tail of an action failure
    // ("...did not acknowledge the command") existed nowhere on screen and no
    // key could reach it. Wrap into the slack; disclose the rest with `+N`.
    const VALW = Math.max(8, W - 10);
    const room = Math.max(1, rows - lines.length);
    const parts = wrapDetail(ev.text, VALW);
    const shown = parts.slice(0, room);
    if (parts.length > room) {
      const more = ` +${parts.length - room}`;
      shown[room - 1] = truncate(shown[room - 1], Math.max(1, VALW - more.length)) + c.grey(more);
    }
    lines.push(field('Detail', sevColor(ev)(shown[0] ?? ''), W));
    for (const cont of shown.slice(1)) lines.push(truncate('          ' + sevColor(ev)(cont), W));
  }
  while (lines.length < rows) lines.push('');
  return lines.slice(0, rows);
}

/**
 * Greedy word-wrap for the Detail payload. `ev.text` carries no ANSI — the
 * colour is applied by the caller — so this works on plain characters.
 *
 * Unlike `chrome.wrapWords` this HARD-BREAKS an over-long token. That helper
 * feeds `shedLine`, whose tokens are node ids where a half-shed `#4` names a
 * different node, so it hands the clip back to its caller. Detail is a
 * sentence, and its worst case is an integration error carrying a space-free
 * JSON blob: emitting that as one over-wide row would hand it straight to
 * `field`'s blind truncate — the unmarked clip this function exists to stop.
 */
function wrapDetail(text: string, width: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    let w = word;
    while (w.length > width) {
      if (line) { out.push(line); line = ''; }
      out.push(w.slice(0, width));
      w = w.slice(width);
    }
    if (!line) line = w;
    else if (line.length + 1 + w.length <= width) line += ' ' + w;
    else { out.push(line); line = w; }
  }
  if (line) out.push(line);
  // A blank payload is a blank row, never the string "undefined".
  return out.length ? out : [''];
}

/** The longest form that fits the width, never a clipped one. */
function pickFit(width: number, forms: string[]): string {
  return forms.find((f) => f.length <= width) ?? forms[forms.length - 1];
}

function field(label: string, value: string, W: number): string {
  return truncate(`  ${c.grey(padEnd(label, 8))}${value}`, W);
}

function deviceLine(nodeId: number | null, data: DataProvider): string {
  if (nodeId == null) return c.grey('network-wide (no associated node)');
  const n = data.nodeById(nodeId);
  const name = n?.name ?? data.nodeName?.(nodeId) ?? `node ${nodeId}`;
  const area = n?.area ? c.grey(' · area ' + n.area) : '';
  const status = n ? c.grey(' · ' + n.statusLabel) : '';
  return c.cyan(`#${nodeId}`) + ' ' + c.white(name) + area + status;
}

function kindWord(ev: LogEvent): string {
  const map: Record<LogEvent['kind'], string> = {
    value: 'value change',
    status: 'node status',
    route: 'route change',
    notification: 'notification',
    // Not always the operator's (v0.41): auto-ping's autonomous probes carry
    // kind 'action' too, and calling every one of them an OPERATOR action is
    // the same fabricated provenance the source field just stopped making.
    action: ev.source === 'engine' ? 'engine action' : 'operator action',
    symptom: 'engine symptom',
    system: 'system',
  };
  return c.white(map[ev.kind]);
}

function sevWord(sev: LogEvent['severity']): string {
  if (sev === 'error') return c.red('error');
  if (sev === 'warn') return c.yellow('warning');
  return c.grey('info');
}

/* ── time helpers (app-runtime clock — allowed) ────────────────────────── */

function p2(x: number): string {
  return String(x).padStart(2, '0');
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

function fmtDateTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${fmtTime(ts)}`;
}

function relTime(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
