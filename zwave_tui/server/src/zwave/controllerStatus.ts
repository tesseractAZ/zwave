/**
 * What the driver says about its own controller (v0.82.3): the radio channel
 * is jammed, or the controller does not respond.
 *
 * zwave-js sets the status and zwave-js-server sends each change as the
 * controller's `status changed` event (schema 31 and up) and the current one in
 * the state dump. While the channel is jammed the driver retries what it was
 * sending, and commands wait. A spell lasts a second or two as a rule, so
 * nothing on a screen can show it, and no line told afterwards that it had been.
 *
 * One line per spell, at its end, with its length. A spell that goes on for
 * CTRL_TELL_MS is told while it does, and its end as well. For
 * CTRL_LOG_SPACING_MS after a line no other spell of that kind is told: they
 * are counted and told together, so a noisy channel cannot fill the log.
 *
 * PURE: the caller supplies the clock.
 */

export type CtrlStatus = 'ready' | 'unresponsive' | 'jammed';
export type CtrlTrouble = Exclude<CtrlStatus, 'ready'>;
export interface CtrlLine { severity: 'warn' | 'info'; text: string }

/** A spell still going on after this long is told without waiting for its end. */
export const CTRL_TELL_MS = 10_000;
/** The shortest spacing of two lines about spells of one kind. */
export const CTRL_LOG_SPACING_MS = 10 * 60_000;

/** The driver's ControllerStatus (0 ready, 1 unresponsive, 2 jammed), or null
 *  for a value this module does not know. */
export function parseControllerStatus(v: unknown): CtrlStatus | null {
  return v === 0 ? 'ready' : v === 1 ? 'unresponsive' : v === 2 ? 'jammed' : null;
}

const ON: Record<CtrlTrouble, string> = { jammed: 'radio channel jammed', unresponsive: 'not responding' };
const OFF: Record<CtrlTrouble, string> = { jammed: 'radio channel no longer jammed', unresponsive: 'responding again' };
const clock = (t: number): string => `${new Date(t).toISOString().slice(11, 19)}Z`;
const span = (ms: number): string => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`);

export class ControllerStatusLog {
  private open: { kind: CtrlTrouble; at: number; told: boolean } | null = null;
  /** Per kind: when its last line was written, and the spells since. */
  private readonly spoken = new Map<CtrlTrouble, { at: number; held: { n: number; firstAt: number; longestMs: number } | null }>();

  /** The driver reported this status at `now`; returns the lines to write. */
  note(status: CtrlStatus, now: number): CtrlLine[] {
    if (this.open?.kind === status) return [];
    const lines = this.close(now);
    if (status !== 'ready') this.open = { kind: status, at: now, told: false };
    return lines;
  }

  /** Called on every evidence sample, and with `force` at shutdown. With the
   *  link to the driver down, the end of an open spell cannot be seen: it is
   *  dropped, and the state dump of the next link says whether it goes on. */
  tick(now: number, linkLive: boolean, force = false): CtrlLine[] {
    const lines: CtrlLine[] = [];
    if (this.open != null && !linkLive) {
      if (this.open.told) lines.push({ severity: 'info', text: `${ON[this.open.kind]} when the driver link ended, so its end was not seen` });
      this.open = null;
    }
    const o = this.open;
    if (o != null && !o.told && now - o.at >= CTRL_TELL_MS && !this.quiet(o.kind, now)) {
      o.told = true;
      this.speak(o.kind, now);
      lines.push({ severity: 'warn', text: `${ON[o.kind]} since ${clock(o.at)}, ${span(now - o.at)} so far` });
    }
    for (const [kind, e] of this.spoken) {
      if (!force && this.quiet(kind, now)) continue;
      if (e.held == null) { this.spoken.delete(kind); continue; }
      const { n, firstAt, longestMs } = e.held;
      this.spoken.set(kind, { at: now, held: null });
      lines.push({ severity: 'warn', text: `${ON[kind]} ${n} more time${n === 1 ? '' : 's'} from ${clock(firstAt)}, ${span(longestMs)} at the longest` });
    }
    return lines;
  }

  /** End the open spell, if there is one. */
  private close(now: number): CtrlLine[] {
    const o = this.open;
    if (o == null) return [];
    this.open = null;
    const ms = Math.max(0, now - o.at);
    if (o.told) return [{ severity: 'info', text: `${OFF[o.kind]} after ${span(ms)}` }];
    const e = this.spoken.get(o.kind);
    if (e != null && this.quiet(o.kind, now)) {
      e.held = { n: (e.held?.n ?? 0) + 1, firstAt: e.held?.firstAt ?? o.at, longestMs: Math.max(e.held?.longestMs ?? 0, ms) };
      return [];
    }
    this.speak(o.kind, now);
    return [{ severity: 'warn', text: `${ON[o.kind]} for ${span(ms)} from ${clock(o.at)}` }];
  }

  /** Is the spacing since the last line about `kind` still running? */
  private quiet(kind: CtrlTrouble, now: number): boolean {
    const e = this.spoken.get(kind);
    return e != null && now - e.at < CTRL_LOG_SPACING_MS;
  }

  /** A line about `kind` is written now; spells already counted stay counted. */
  private speak(kind: CtrlTrouble, now: number): void {
    this.spoken.set(kind, { at: now, held: this.spoken.get(kind)?.held ?? null });
  }
}
