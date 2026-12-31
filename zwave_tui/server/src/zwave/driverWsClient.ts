/**
 * READ-ONLY zwave-js driver WebSocket client (v0.13 — DESIGN.md §2.1).
 *
 * Connects to the zwave-js-server the official Z-Wave JS add-on runs on the
 * HA internal network (default `ws://core-zwave-js:3000`) and consumes ONLY
 * passive telemetry: the `start_listening` state dump and its event stream.
 * This is the sole path to the diagnostics HA's WS strips (RESEARCH §3.2/§3.3):
 * per-channel background RSSI (the noise floor — real SNR + interference
 * measurement), node `lastSeen`, and the isListening/FLiRS capability flags.
 *
 * SECURITY POSTURE (non-negotiable, from the design review):
 *  - The socket is UNAUTHENTICATED — treat it as privileged. Nothing received
 *    here is ever proxied or re-exposed (not to the TUI transport, not to
 *    ingress, not verbatim to logs — log types/counts, never payloads).
 *  - CLOSED COMMAND ALLOWLIST, enforced in code: `set_api_schema`,
 *    `start_listening`, and the log-stream pair `start_listening_logs` /
 *    `stop_listening_logs` (v0.26) only. `send()` THROWS on anything else —
 *    no health checks, no pings, no route surgery, nothing that transmits RF.
 *    All mesh-mutating actions stay on the authenticated HA WS. The log pair
 *    is still read-only telemetry: it toggles THIS client's `receiveLogs`
 *    flag server-side and transmits nothing over RF.
 *
 * LOG LISTENING (v0.26 — the S2 SPAN-resync watch). S2 nonce desync surfaces
 * ONLY in driver log lines — no statistics counter moves — so after each state
 * dump we subscribe to the log stream (`start_listening_logs`, top-level since
 * schema 31 < our floor of 32) and match the S2 resync family locally.
 * Deliberately NO server-side `filter`: zwave-js-server's log forwarder is one
 * GLOBAL transport whose first subscriber's filter wins and is silently applied
 * to every other client — a narrow filter from us would corrupt the HA Z-Wave
 * log viewer for the operator. We take the full stream at the driver's current
 * level (the same lines the add-on log shows; the resync retry is `info`, the
 * terminal drop `warn`, so both arrive at the stock level) and drop
 * non-matching lines with one cheap substring test. A storm guard PAUSES our
 * subscription (nobody else's) if the stream runs hot and resumes it on its own
 * (v0.76.0); at verbose, a long silence re-subscribes once. Log payloads are
 * never re-logged or re-exposed — the matcher returns only a node id.
 *  - Dormant, never fatal: unreachable server / schema mismatch / homeId
 *    mismatch ⇒ the dependent telemetry stays null and detectors that need it
 *    stay dormant (collapse method, never measurement). The add-on never
 *    fails to start because of this client.
 *
 * Protocol (zwave-js-server): on connect the server pushes
 * `{type:'version', homeId, driverVersion, serverVersion, minSchemaVersion,
 * maxSchemaVersion}`. We negotiate `schemaVersion = min(serverMax, OUR_MAX)`,
 * refuse anything below OUR_MIN (=32 — the rebuild-routes command renames land
 * there, our tested floor), then `start_listening` returns the full state and
 * begins the event stream. Schema mismatch is PERMANENT dormancy (a server
 * doesn't change schema mid-life); connection loss is retried with capped
 * exponential backoff; liveness is a WS ping/pong probe (NOT application
 * traffic), so a genuinely idle-but-healthy socket — a 500-series controller
 * with no background-RSSI polling, or a sleeping all-battery mesh — is kept up
 * by pongs, while only a wedged peer that answers neither traffic nor pings is
 * terminated and reconnected.
 */

import WebSocket from 'ws';
import type { LogSink } from '../logger';
import { parseControllerStatus, type CtrlStatus } from './controllerStatus';
import { findDeclared, declaredFrom, type Declared, type DeclaredRef, type DumpValue } from './missedReport';

/** The ONLY commands this client may ever send. Frozen — see header. */
export const DRIVER_WS_ALLOWLIST: readonly string[] = Object.freeze([
  'set_api_schema',
  'start_listening',
  'start_listening_logs',
  'stop_listening_logs',
]);

/** Schema range this client's parsing is tested against. */
export const DRIVER_SCHEMA_MIN = 32;
export const DRIVER_SCHEMA_MAX = 41;

/** Per-channel background RSSI (dBm, driver-EMA `average`), null = unknown. */
export type BgRssiChannels = (number | null)[];

/** What the client hands on. A callback may stop the client, or stop and
 *  restart it (v0.79.6): the handshake it came with goes no further, and a
 *  state dump hands on no further node and does not make the link live. The
 *  other callbacks for the same node or the same event are still called.
 *  onDriverLogGap's 'ended' note is the exception: a teardown sends it, and
 *  that callback must do neither. A stop there runs the teardown again before
 *  the lane is reset, which sends the note again, so an unguarded stop there
 *  recurses until the stack overflows. A start inside stop() leaves the
 *  client stopped, with later start() calls doing nothing until a stop(). */
export interface DriverWsCallbacks {
  /** Controller background RSSI update (channels 0..3, nulls for absent). */
  onBgRssi?: (channels: BgRssiChannels, at: number) => void;
  /** The driver's status for its controller, from the state dump and then each
   *  change (v0.82.3): jammed, unresponsive or ready again. */
  onControllerStatus?: (status: CtrlStatus, at: number) => void;
  /** A node's driver-side lastSeen advanced (epoch ms). */
  onNodeLastSeen?: (nodeId: number, lastSeen: number) => void;
  /** Node capability flags from the state dump (listening / FLiRS). */
  onNodeFlags?: (nodeId: number, flags: { isListening: boolean | null; isFrequentListening: boolean | null }) => void;
  /** The server's homeId (from the version handshake) — caller cross-checks vs HA.
   *  `link.peerClosedAt` (v0.79.3): when a handshaken link last ended without
   *  this client ending it (the server or the network ended it), if one did
   *  since the last handshake, else null. zwave-js-server (checked at source,
   *  3.0.0 and master) ends this client's link only when it shuts down or
   *  rebuilds a failed driver (src/lib/server.ts: its 30 s sweep drops only
   *  sockets already closed, and it pings no client; it also closes a client
   *  whose message is not JSON, which this client never sends); Z-Wave JS UI, which
   *  embeds the same server class, destroys it only with its driver (checked
   *  in part). So the driver went away and came back between that moment and
   *  this handshake; a link a network fault ended is not told apart and reads
   *  the same. A stop() in between keeps it (v0.79.5), and so does a restart
   *  of the add-on that the previous run carried (`opts.peerClosedAt`). Null
   *  on this client's first connection otherwise, and after a link this client
   *  ended itself (a liveness or handshake timeout, a protocol error), which
   *  prove nothing about the driver. */
  onHomeId?: (homeId: number, link: { peerClosedAt: number | null }) => void;
  /** An S2 SPAN-resync log event was attributed to a node (v0.26). */
  onS2Resync?: (nodeId: number) => void;
  /** The driver dropped a node's S2 frame as a duplicate (v0.74.0). */
  onDuplicateDrop?: (nodeId: number) => void;
  /** A sleeping node's declared report interval, from the state dump and then
   *  from the value events for that one value (v0.73.0). */
  onNodeDeclared?: (nodeId: number, declared: Declared) => void;
  /** How many Gets a user value refresh of this node sends (v0.75.0), from the
   *  state dump; null while the node has no values yet. See refreshQueriesOf. */
  onNodeRefreshQueries?: (nodeId: number, queries: number | null) => void;
  /** Every driver `logging` event, for the durable log archive (v0.75.4),
   *  which redacts secrets before anything reaches disk. Not called while the
   *  storm guard has paused the stream. */
  onDriverLog?: (ev: Record<string, unknown>) => void;
  /** A gap or a change in the driver log stream, for an archive note (v0.76.0):
   *  the subscription and the driver's log level, a storm pause and its resume,
   *  a silence re-subscribe, a level change, a refusal, the end. Carries no
   *  server text except the safeTag'd error code. */
  onDriverLogGap?: (gap: LogGap) => void;
}

export interface DriverWsClientOptions {
  /** ws:// URL; empty/null ⇒ the client is permanently disabled. */
  url: string | null;
  callbacks: DriverWsCallbacks;
  /** Widened to LogSink (v0.53.0) for the handshake-timeout line only — every
   *  other site here is deliberately `info`, since the state machine already
   *  reports the link on screen. */
  log?: LogSink;
  /** Reconnect backoff base (ms); doubles per attempt, capped at 60×base. */
  reconnectBaseMs?: number;
  /** Terminate a socket silent for this long (ms). */
  livenessMs?: number;
  /** The storm guard's limits (v0.76.0); tests shrink them, the add-on uses LOG_GUARD. */
  logGuard?: Partial<LogGuardConfig>;
  /** A link the server ended that the previous run of the add-on saw no
   *  handshake after (v0.79.5, carried in evidence.json): the client starts as
   *  if it had seen that close, so its first handshake reports it. */
  peerClosedAt?: number | null;
}

export type DriverWsState =
  | 'disabled'
  | 'connecting'
  | 'handshake'
  | 'live'
  | 'backoff'
  | 'dormant' // permanent (schema mismatch) — no retry until restart
  | 'stopped'; // stop() called — start() can re-establish

/** WHY the S2 log lane is dark (v0.76.0: a storm now pauses the lane rather
 *  than stopping it, a lane can go silent, and below info the lines it counts
 *  are never written). */
export type S2LaneFault = 'refused' | 'storm-paused' | 'silent' | 'level';

/**
 * WHY the S2 log lane is dark — extracted so it can be tested without a socket.
 *
 * `s2LaneLive` collapses several causes into one boolean, and its callers
 * record `null` — so a mesh whose S2-desync detector had been switched off by
 * the storm guard looked identical to one with nothing to report, on screens
 * that went on rendering DRIVER LINK `live` (v0.62.0).
 *
 * The PENDING case (`logsMsgId != null && !logsAcked`) deliberately returns
 * null: that is a normal connect or reconnect in progress, and a fault row on
 * every reconnect is the always-on chip this codebase keeps refusing to add.
 */
export function s2Fault(
  o: { logsAcked: boolean; logsMsgId: string | null; stormPaused: boolean; silent: boolean; live: boolean; levelLow?: boolean },
): S2LaneFault | null {
  if (o.stormPaused) return 'storm-paused';
  if (!o.logsAcked && o.logsMsgId == null && o.live) return 'refused';
  if (o.levelLow && o.live) return 'level';
  if (o.silent && o.live) return 'silent';
  return null;
}

export interface DriverWsClient {
  /** Is the S2 log lane ACTUALLY listening right now? False when logs were
   *  never started, were refused, or the storm backstop stopped them. The
   *  consumer records an honest `null` rather than `0` when this is false —
   *  "lane switched off" must never read as "no resyncs happened" (v0.26
   *  review: it converted a switched-off measurement into a recovery). */
  s2LaneLive(): boolean;
  /** WHY the S2 log lane is dark, or null when it is live or merely pending. */
  s2LaneFault(): S2LaneFault | null;
  /** When a storm pause of the log lane ends, or null (v0.76.0). */
  s2LaneResumeAt(): number | null;
  /** The driver's log level as the server reports it (state dump, `log config
   *  updated`), or null (v0.76.0). The stream itself can run at another level:
   *  the forwarder keeps the level it started at. */
  driverLogLevel(): DriverLogLevel | null;
  /** The driver log's node filter, or null when every node is logged (v0.76.0).
   *  A node outside it logs nothing, so its log lanes read unknown, never 0. */
  logNodeFilter(): ReadonlySet<number> | null;
  /** When the S2 lane's current unbroken watch began, or null when it is dark
   *  (v0.76.0): `rfWatchSince`, moved on when the node filter changes — a
   *  window that spans the change counts nodes it did not log, or the reverse. */
  s2WatchSince(): number | null;
  /** The log lane at a glance, for the engine sensor (v0.76.1): the reported
   *  level, whether the S2 lane is watching, and whether the silence watchdog is
   *  armed — until v0.76.1 visible only on the login-gated ENGINE screen. */
  logWatch(): DriverLogWatch;
  start(): void;
  stop(): void;
  state(): DriverWsState;
  /** One-line status for logs/diagnostics (never includes payload data). */
  status(): string;
  /** The negotiated schema version (null until live). */
  schema(): number | null;
  /** The server's homeId from the handshake (null until known). */
  homeId(): number | null;
  /** When a link the server ended has had no handshake since, or null
   *  (v0.79.5): what the shutdown save carries to the next run. */
  peerClosedAt(): number | null;
  /** When the controller reported `Turning RF off` and has not yet reported
   *  `Turning RF on` (v0.65.0) — the nightly NVM backup takes the radio down
   *  for ~10 s. null once it is back, once the reading is older than
   *  `RF_OFF_MAX_MS`, and whenever the link is not live: a stale suppression
   *  must expire on its own. */
  controllerRfOffSince(): number | null;
  /** When the controller radio last came back on, or null (v0.73.0). */
  lastRfOnAt(): number | null;
  /** Since when the log stream has been watched without a break on this
   *  connection; null while it is dark (v0.73.0; a storm pause, a silence and
   *  a reported level below info are breaks, v0.76.0). */
  rfWatchSince(): number | null;
}

interface VersionMsg {
  type: 'version';
  homeId?: number;
  driverVersion?: string;
  serverVersion?: string;
  minSchemaVersion?: number;
  maxSchemaVersion?: number;
}

/** RSSI is a signed byte on the wire (zwave-js `parseRSSI` reads an int8):
 *  -128..124 dBm, with 125-127 its error sentinels (`RssiError`). */
const RSSI_SENTINEL_MIN = 125;
const RSSI_MIN_DBM = -128;

/** Redact userinfo (ws://user:pass@host) before logging a configured URL. */
export function redactUrl(url: string): string {
  return url.replace(/(\/\/)[^/@]*@/, '$1***@');
}

/** A short, control-char-free echo of a server-sent string — never log raw
 *  attacker-controlled payloads verbatim (log flooding / forged log lines). */
export function safeTag(v: unknown, max = 40): string {
  if (typeof v !== 'string') return typeof v === 'number' ? String(v) : '?';
  return v.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, max);
}

/** A plausible Z-Wave node id (positive integer in range) or null — a hostile
 *  or buggy server must not grow the driver maps with junk ids. */
export function saneNodeId(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 4000 ? v : null;
}

const squash = (s: string): string => s.replace(/\s+/g, '');
/** A driver `logging` event's message with every whitespace run removed
 *  (v0.76.0). zwave-js-server formats each line with zwave-js's
 *  formatLogMessage, which hard-cuts a line wider than 80 columns and joins the
 *  pieces with "\n" wherever the column falls (core/src/log/format.ts) — a
 *  production line read "Duplicate command (s" / "equence number 181))".
 *  Squashing makes every phrase match independent of the cut. Server-sent:
 *  matched, never logged or stored. */
export function logText(ev: Record<string, unknown>): string {
  const raw = ev.message;
  const t = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.filter((x) => typeof x === 'string').join('') : '';
  return squash(t);
}
const S2_SPAN = squash('SPAN extension');
const S2_SPAN_DROP = squash('re-transmission with SPAN extension');
const DUP_DROP = squash('Dropping message with invalid payload');
const DUP_REASON = squash('Duplicate command');
const RF_OFF = squash('Turning RF off');
const RF_ON = squash('Turning RF on');
/** The sane node id of a node-attributed controller line, or null. */
function nodeLineId(ev: Record<string, unknown>): number | null {
  if (ev.event !== 'logging') return null;
  const ctx = ev.context as Record<string, unknown> | undefined;
  if (!ctx || typeof ctx !== 'object' || ctx.type !== 'node') return null;
  return saneNodeId(ctx.nodeId);
}

/** S2 SPAN-resync matcher (v0.26): the node id a driver `logging` event
 *  attributes an S2 nonce-desync line to, or null for everything else.
 *
 *  Verified against node-zwave-js v15.26.0 sources — the S2 desync family is:
 *   outgoing (device could not decrypt us; controllerLog.logNode → node ctx):
 *    · "failed to decode the message, retrying with SPAN extension..."  (info)
 *    · "failed to decode the message after re-transmission with SPAN
 *       extension, dropping the message."                               (warn)
 *   incoming (we could not decrypt the device; also node-attributed):
 *    · "Message authentication failed|No SPAN is established yet, cannot
 *       decode command. …"                                           (verbose)
 *  ONLY THE OUTGOING RETRY COUNTS (v0.76.0). The incoming family streams only
 *  when the driver logs at `verbose` or finer — after every driver restart and
 *  for every inbound frame out of SPAN step — so counting it made the absolute
 *  S2_ABS threshold depend on a log setting: raising the level would have read
 *  as a new S2 fault. Those lines stay in the log archive for review. Node
 *  attribution is REQUIRED (context.type === 'node' with a sane nodeId) — the
 *  un-attributed driver-level "Dropping message with invalid payload" line is
 *  deliberately NOT matched, so a hostile/buggy server cannot charge resyncs to
 *  nobody. Phrases match whitespace-squashed text, so the 80-column cut cannot
 *  split them (logText). The message text is server-sent: it is matched, never
 *  logged or stored. */
export function s2ResyncNodeId(ev: Record<string, unknown>): number | null {
  const nodeId = nodeLineId(ev);
  if (nodeId == null) return null;
  const t = logText(ev);
  // ONE resync = ONE count. The outgoing family emits TWO lines for a single
  // failed transmission — the `retrying with SPAN extension...` attempt and,
  // if the retry also fails, `...after re-transmission with SPAN extension,
  // dropping the message.` Counting both double-scored every terminal failure
  // and silently halved the effective S2_ABS threshold, so match only the
  // ATTEMPT line and let the drop line fall through (it is always preceded by
  // its own retry line, so nothing is lost).
  if (t.includes(S2_SPAN_DROP)) return null;
  return t.includes(S2_SPAN) ? nodeId : null;
}

/** The node whose S2 frame the driver just dropped as a DUPLICATE, or null
 *  (v0.74.0). The driver logs it under the controller with a node context
 *  (zwave-js 15.29 Driver.ts: `Dropping message with invalid payload (Reason:
 *  Duplicate command (sequence number N))`). A node repeats a frame when it
 *  does not hear the controller's acknowledgement, so a burst of these is a
 *  link that works one way. Only the node id leaves this function. */
/** The actuator and sensor CCs zwave-js's USER value refresh queries
 *  (zwave-js core CommandClasses.ts actuatorCCs / sensorCCs; Node.ts
 *  refreshValues). Notification is left out: its refresh queries only a
 *  pull-mode node, so counting it would claim a refresh sends a Get it may not. */
export const REFRESH_QUERY_CCS: ReadonlySet<number> = new Set([
  0x66, 0x25, 0x33, 0x62, 0x26, 0x94, 0x79, 0x43, 0x40, 0x6a, // actuators
  0x9c, 0x80, 0x30, 0x90, 0x32, 0x31, 0x35, // sensors, Notification (0x71) excluded
]);

/** How many CC instances a user value refresh of this node queries (v0.75.0):
 *  the distinct (endpoint, CC) pairs among its values whose CC is in
 *  REFRESH_QUERY_CCS. The refresh trial needs a refresh that differs from the
 *  verification lane's one routed-read Get (DESIGN §3.5 revisit condition), so a
 *  node with one switch value and nothing else — the same single Get — is not
 *  eligible. null when the dump carries no values (not interviewed yet). */
export function refreshQueriesOf(values: readonly DumpValue[]): number | null {
  if (values.length === 0) return null;
  const seen = new Set<string>();
  for (const v of values) {
    if (v == null || typeof v !== 'object') continue;
    const cc = v.commandClass;
    if (typeof cc !== 'number' || !REFRESH_QUERY_CCS.has(cc)) continue;
    seen.add(`${typeof v.endpoint === 'number' ? v.endpoint : 0}:${cc}`);
  }
  return seen.size;
}

export function duplicateDropNodeId(ev: Record<string, unknown>): number | null {
  const nodeId = nodeLineId(ev);
  if (nodeId == null) return null;
  const t = logText(ev);
  return t.includes(DUP_DROP) && t.includes(DUP_REASON) ? nodeId : null;
}

/** How long a `Turning RF off` may stand without its `Turning RF on` (v0.65.0).
 *
 *  A suppression with no deadline is a switch the mesh can leave stuck: one
 *  dropped log line, one log-stream storm stop, one reconnect mid-backup, and
 *  auto-ping would be off until the add-on restarts. The observed blackout is
 *  ~10.3 s (nightly NVM backup + soft reset), so two minutes is generous and
 *  still bounded. */
export const RF_OFF_MAX_MS = 120_000;

/**
 * Is the receiver-off reading still usable (v0.65.0)?
 *
 * Pure so every conjunct can be pinned by a test rather than by waiting two
 * minutes. Three ways a set `rfOffSince` must still read null: the link is no
 * longer live (we would never see the `on`), the log subscription was never
 * acknowledged or was refused (same), and the deadline has passed. A write
 * lane held off by a reading nobody can refresh is exactly the stuck switch
 * this deadline exists to prevent.
 *
 * A storm PAUSE (v0.76.0) keeps a reading already taken until its own deadline
 * instead of dropping it: at verbose and finer the busiest minute is likeliest
 * inside the nightly NVM backup, the very blackout this gate exists for, and
 * the deadline still bounds it. A pause never creates a reading by itself.
 */
export function rfOffActive(
  rfOffSince: number | null,
  now: number,
  link: { live: boolean; logsAcked: boolean },
): number | null {
  if (rfOffSince == null) return null;
  if (!link.live || !link.logsAcked) return null;
  return now - rfOffSince < RF_OFF_MAX_MS ? rfOffSince : null;
}

/**
 * Is this driver `logging` event the controller turning its receiver off or on
 * (v0.65.0, from the 2026-09-15 live audit)?
 *
 * The nightly NVM backup takes the radio down: `Backing up NVM...` →
 * `Turning RF off...` → ~10 s of ExtendedNVMOperations → `Performing soft
 * reset...` → `Turning RF on...`. A probe in flight across that window cannot
 * be acknowledged, so it NoAcks, and one unacknowledged frame is enough for the
 * driver to mark a node Dead — a false death the add-on would then report and
 * remediate. auto-ping suppresses itself while this is on.
 *
 * Only the controller's OWN lines count (context type 'controller', zwave-js
 * core/src/log/Controller.ts print()), and only when they START with one of
 * the two phrases (v0.76.0). At verbose the driver logs every Serial API
 * message as a DRIVER dump whose CC tree can carry a device- or user-set
 * string (a node name), and at debug value lines carry them too; the v0.65.0
 * rule (anything but a node line, the phrase anywhere) let either flip the
 * write lane's gate. The text is server-sent: matched, never logged or stored.
 */
export function controllerRfEvent(ev: Record<string, unknown>): 'off' | 'on' | null {
  if (ev.event !== 'logging') return null;
  const ctx = ev.context as Record<string, unknown> | undefined;
  if (!ctx || typeof ctx !== 'object' || ctx.type !== 'controller') return null;
  const t = logText(ev);
  if (t.startsWith(RF_OFF)) return 'off';
  if (t.startsWith(RF_ON)) return 'on';
  return null;
}

/** Driver log levels, quietest first — winston's npm levels, which zwave-js
 *  uses (core bindings/log/node.ts). Nothing logs at `http`. */
export const DRIVER_LOG_LEVELS = ['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly'] as const;
export type DriverLogLevel = (typeof DRIVER_LOG_LEVELS)[number];
/** The driver's log level from a server-sent value, or null (v0.76.0). Only
 *  the seven names are kept: the value is logged. */
export function parseDriverLogLevel(v: unknown): DriverLogLevel | null {
  return typeof v === 'string' && (DRIVER_LOG_LEVELS as readonly string[]).includes(v) ? (v as DriverLogLevel) : null;
}
export function levelAtLeast(l: DriverLogLevel | null, min: DriverLogLevel): boolean {
  return l != null && DRIVER_LOG_LEVELS.indexOf(l) >= DRIVER_LOG_LEVELS.indexOf(min);
}
/** The driver log's node filter, or null when it logs every node (v0.76.0).
 *  zwave-js logs a node line only when the filter is absent or lists the node
 *  (core bindings/log/node.ts isNodeLoggingVisible), so a filter that is
 *  present but empty, or holds no sane id, logs no node at all: an empty set,
 *  never "every node". Only sane node ids are kept. */
export function parseNodeFilter(v: unknown): ReadonlySet<number> | null {
  if (!Array.isArray(v)) return null;
  return new Set(v.map(saneNodeId).filter((x): x is number => x != null));
}
function sameFilter(a: ReadonlySet<number> | null, b: ReadonlySet<number> | null): boolean {
  if (a == null || b == null) return a === b;
  return a.size === b.size && [...a].every((x) => b.has(x));
}

export interface LogGuardConfig { perMin: number; pauseBaseMs: number; pauseMaxMs: number; calmMs: number; silenceMs: number; verboseRecentMs: number }
/** The storm guard (v0.76.0): above `perMin` lines in a fixed 60 s window the
 *  subscription pauses for 5 min, doubling per consecutive pause to 60 min; a
 *  resumed stream that runs `calmMs` without tripping starts the ladder again.
 *  `silenceMs` without a line re-subscribes once, armed only while the last
 *  line came within `verboseRecentMs` of a verbose-or-finer one — about twice
 *  the controller's ≤30 s background-RSSI poll, so a drop to info disarms it
 *  on the first info line. */
export const LOG_GUARD: Readonly<LogGuardConfig> = Object.freeze({ perMin: 3000, pauseBaseMs: 5 * 60_000, pauseMaxMs: 60 * 60_000, calmMs: 60 * 60_000, silenceMs: 10 * 60_000, verboseRecentMs: 60_000 });
/** How long the storm guard pauses (v0.76.0): 5 → 10 → 20 → 40 → 60 min; a
 *  burst at debug or silly takes the cap at once. */
export function stormPauseMs(trip: number, level: DriverLogLevel | null, g: Pick<LogGuardConfig, 'pauseBaseMs' | 'pauseMaxMs'> = LOG_GUARD): number {
  if (levelAtLeast(level, 'debug')) return g.pauseMaxMs;
  const n = Math.max(1, Math.floor(trip));
  return Math.min(g.pauseBaseMs * 2 ** Math.min(n - 1, 10), g.pauseMaxMs);
}

/** The driver log lane at a glance (v0.76.1). */
export interface DriverLogWatch { level: DriverLogLevel | null; laneLive: boolean; watchdogArmed: boolean }

/** A gap or a change in the driver log stream (v0.76.0), for an archive note. */
export type LogGap =
  | { kind: 'subscribed'; at: number; level: DriverLogLevel | null; after: 'connect' | 'silence' }
  | { kind: 'paused'; at: number; count: number; windowMs: number; perMin: number; limit: number; resumeAt: number; trip: number; level: DriverLogLevel | null }
  | { kind: 'resumed'; at: number; pausedMs: number; dropped: number; trip: number }
  | { kind: 'silent'; at: number; silentMs: number; level: DriverLogLevel }
  | { kind: 'level'; at: number; from: DriverLogLevel | null; to: DriverLogLevel }
  | { kind: 'filter'; at: number; nodes: number | null }
  | { kind: 'refused'; at: number; code: string }
  | { kind: 'ended'; at: number; reason: string; level: DriverLogLevel | null };

/** "12s" / "5m00s" / "1h00m" — telnet/gauges' format, kept local so the driver
 *  client does not import the TUI layer. */
function durText(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m${String(sec % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

/** The archive's sentence for a gap (v0.76.0). The dropped count covers only
 *  lines that reached the add-on after the stop, plus the one that tripped it:
 *  lines the driver logged while unsubscribed were never sent, and are not
 *  estimated. */
export function logGapNote(g: LogGap): string {
  switch (g.kind) {
    case 'subscribed':
      return `driver log stream ${g.after === 'silence' ? 're-subscribed after silence' : 'subscribed'} — driver log level ${g.level ?? 'unknown'}`;
    case 'paused':
      return `driver log stream paused by the storm guard: ${g.count} lines in ${durText(g.windowMs)} (≈${g.perMin}/min, limit ${g.limit}/min, level ${g.level ?? 'unknown'}) — resumes in ${durText(g.resumeAt - g.at)} (pause ${g.trip})`;
    case 'resumed':
      return `driver log stream resumed after ${durText(g.pausedMs)} (pause ${g.trip}) — ${g.dropped} line(s) that arrived during the pause were dropped, and lines the driver logged while unsubscribed were never sent: none of them are in this file`;
    case 'silent':
      return `no driver log line for ${durText(g.silentMs)} after verbose lines — re-subscribing once (zwave-js-server's log forwarder may have been detached, e.g. by a Z-Wave JS UI debug capture, or the level lowered with no event)`;
    case 'level':
      return `driver log level ${g.from ?? 'unknown'} → ${g.to} (reported by the server; the stream follows it only when the change comes through driver.update_log_config or the forwarder restarts)`;
    case 'filter':
      return `driver log node filter → ${g.nodes == null ? 'every node' : `${g.nodes} node(s)`} — S2 counts start a new window`;
    case 'refused':
      return `driver log stream refused by the server (${g.code}) — nothing more is archived until the add-on reconnects`;
    case 'ended':
      return `driver log stream ended (${g.reason}) — loudest level received ${g.level ?? 'none'}; nothing is archived until it reconnects`;
  }
}

/** A finite dBm value inside the int8 range and not a sentinel, or null
 *  (v0.75.1: below -128 is not a reading a radio can report). */
function cleanDbm(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v >= RSSI_SENTINEL_MIN || v < RSSI_MIN_DBM) return null;
  return v;
}

/**
 * zwave-js-server serializes lastSeen as an ISO string (sometimes epoch).
 *
 * THE STRING CARRIES NO TIMEZONE, AND IT IS UTC. Measured live 2026-08-05: the
 * driver reported `"2026-08-06T04:25:48.921"` for a node heard 21 minutes
 * earlier at 21:25 MST — that is 04:25 UTC with the `Z` missing. ECMA-262
 * parses a date-TIME string without an offset as LOCAL time, so on a plant in
 * MST every naked timestamp landed SEVEN HOURS IN THE FUTURE. A future
 * lastSeen makes a node's computed silence negative, which quietly corrupts
 * every consumer of "how long since this node spoke" — the liveness probe's
 * due test, the displayed last-seen, the evidence samples.
 *
 * So: an ISO date-time with no explicit offset gets `Z` appended before
 * parsing. Strings that DO carry an offset (`Z` or ±hh:mm) are honoured as-is
 * — if a future driver starts emitting proper offsets, nothing changes.
 */
const ISO_NO_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
export function parseLastSeen(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string') {
    const t = Date.parse(ISO_NO_OFFSET.test(v) ? v + 'Z' : v);
    if (Number.isFinite(t) && t > 0) return t;
  }
  return null;
}

/** zwave-js `RssiError.NotAvailable`. */
const RSSI_NOT_AVAILABLE = 127;

/** Extract channels 0..3 (driver-EMA `average`) from a backgroundRSSI blob. */
export function parseBgRssi(bg: unknown): BgRssiChannels | null {
  if (!bg || typeof bg !== 'object') return null;
  const o = bg as Record<string, unknown>;
  const fields = (k: string): Record<string, unknown> | null => {
    const c = o[k];
    return c && typeof c === 'object' ? (c as Record<string, unknown>) : null;
  };
  // Prefer the driver's own EMA (`average`) — the canonical floor estimate;
  // fall back to `current` when average is absent.
  const chan = (cc: Record<string, unknown> | null): number | null =>
    cc ? cleanDbm(cc.average) ?? cleanDbm(cc.current) : null;
  // zwave-js's averageRSSI returns 0 for a first reading that is "not
  // available", so average 0 beside a current of NotAvailable is "no value
  // yet", not a 0 dBm floor (v0.75.1). A saturated receiver also averages as
  // 0 dBm, but its current is ReceiverSaturated (126): that channel keeps its
  // 0 for display. No floor takes a 0 as a reading (health.ts noiseReading); a
  // receiver saturating after real readings decays toward 0 without reaching
  // it, and reads as a very noisy floor.
  const noValueYet = (cc: Record<string, unknown> | null): boolean =>
    cc != null && cc.average === 0 && cc.current === RSSI_NOT_AVAILABLE;
  const raw = ['channel0', 'channel1', 'channel2', 'channel3'].map(fields);
  const channels: BgRssiChannels = raw.map(chan);
  // A TRAILING run of such channels is absent, like a long-range channel the
  // controller does not report. An interior one keeps its 0: a null would end
  // the leading run and drop the real channels after it (v0.75.1 review), and
  // every floor already ignores non-negative values.
  for (let i = channels.length - 1; i >= 0 && (channels[i] == null || noValueYet(raw[i])); i--) channels[i] = null;
  return channels.some((c) => c != null) ? channels : null;
}

export function createDriverWsClient(opts: DriverWsClientOptions): DriverWsClient {
  const url = (opts.url ?? '').trim() || null;
  const log: LogSink = opts.log ?? (() => {});
  const cb = opts.callbacks;
  const reconnectBaseMs = opts.reconnectBaseMs ?? 5_000;
  const reconnectMaxMs = reconnectBaseMs * 60; // ~5 min at the default base
  const livenessMs = opts.livenessMs ?? 5 * 60_000;
  const g: LogGuardConfig = { ...LOG_GUARD, ...opts.logGuard };

  let ws: WebSocket | null = null;
  let state: DriverWsState = url ? 'connecting' : 'disabled';
  let stopped = !url;
  let started = false;
  let attempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let livenessTimer: ReturnType<typeof setInterval> | null = null;
  let lastMsgAt = 0;
  let negotiatedSchema: number | null = null;
  let serverHomeId: number | null = null;
  /** The current socket completed the version handshake (v0.79.3). */
  let handshook = false;
  /** When a handshaken link ended without this client ending it, until the
   *  next handshake reports it (v0.79.3). Our own teardowns strip the close
   *  listener first, and a protocol error clears `handshook` before the close
   *  the ws library then sends itself, so only the peer's close (or the
   *  network's) can set it — or the previous run, through
   *  `opts.peerClosedAt` (v0.79.5). */
  let peerClosedAt: number | null = opts.peerClosedAt ?? null;
  let statusLine = url ? 'not started' : 'disabled (no driver_ws_url)';
  let msgId = 0;
  /** Log-stream state — all per-connection, reset in connect(). */
  let logsMsgId: string | null = null; // messageId of our start_listening_logs
  /** When the controller last reported its receiver OFF (v0.65.0), or null.
   *  Read through the deadline in `controllerRfOffSince()` — never raw. */
  let rfOffSince: number | null = null;
  /** When the controller last reported its receiver back ON (v0.73.0). Kept
   *  across reconnects: it is history, and the missed-report watch reads it
   *  together with `logsLiveSince`, which is not. */
  let lastRfOnAt: number | null = null;
  /** When this connection's log stream was acknowledged, or null (v0.73.0). */
  let logsLiveSince: number | null = null;
  /** Per sleeping node, the value that declares its report interval — so a
   *  later value event for exactly that value can be matched (v0.73.0). */
  const declaredRefs = new Map<number, DeclaredRef>();
  /** True only between a successful start_listening_logs ack and the next
   *  disconnect or re-subscribe — the S2 lane's liveness (see s2LaneLive). */
  let logsAcked = false;
  /** The storm guard (v0.76.0): a pause, its resume timer, what it dropped. */
  let stormPausedAt: number | null = null;
  let stormResumeAt: number | null = null;
  let stormTimer: ReturnType<typeof setTimeout> | null = null;
  let stormDropped = 0;
  let stormTrips = 0; // consecutive pauses on this connection (the ladder)
  let stormResumedAt: number | null = null;
  let stormLevel: DriverLogLevel | null = null; // the level the pause was judged at
  let pendingResume: { pausedAt: number; dropped: number; trip: number } | null = null;
  let logEvWindowStart = 0; // fixed 60 s window for the storm meter
  let logEvCount = 0;
  let logEvWindowTop: DriverLogLevel | null = null; // loudest `level` in the window
  /** The driver's log level as the server reports it, and the loudest level
   *  actually received on this subscription (v0.76.0): the forwarder keeps the
   *  level it started at, so the two can differ. `loudestReceived` spans the
   *  whole connection, for the 'ended' note; `seenLevel` is reset with the
   *  watchdog. */
  let driverLogLevel: DriverLogLevel | null = null;
  let seenLevel: DriverLogLevel | null = null;
  let loudestReceived: DriverLogLevel | null = null;
  /** When the reported level last rose back to info or finer, or null: a window
   *  that spans a stretch below info was not watched (v0.76.0). */
  let levelOkSince: number | null = null;
  let logNodeFilter: ReadonlySet<number> | null = null;
  /** When the node filter last changed on this connection, or null (v0.76.0). */
  let filterChangedAt: number | null = null;
  /** The silence watchdog (v0.76.0): one re-subscribe per silent stretch. */
  let lastLogEvAt: number | null = null;
  let lastVerboseAt: number | null = null;
  /** The watchdog state last written to the log (v0.76.1): one line per change. */
  let watchdogNoted = false;
  let silenceTried = false;
  let subscribeWhy: 'connect' | 'resume' | 'silence' = 'connect';
  /** The watchdog's state when the last lane ended, carried to the next
   *  subscription to the same network (v0.76.0). A detached forwarder stays
   *  detached across our reconnect while another client (HA, which keeps its
   *  log subscription after debug logging is turned off) holds it started, and
   *  a fresh subscription that never sees a verbose line would never arm. */
  let carried: { homeId: number; silent: boolean; armed: boolean; level: DriverLogLevel | null } | null = null;

  /** The allowlist gate — defense in depth; nothing else may ever be sent.
   *  `extra` is spread FIRST so the checked `command`/`messageId` always win —
   *  a colliding `extra.command` can never override the allowlisted value
   *  (v0.13 review: spread-order allowlist bypass). */
  function send(command: string, extra: Record<string, unknown> = {}): string | null {
    if (!DRIVER_WS_ALLOWLIST.includes(command)) {
      throw new Error(`driver-ws: command '${command}' is not on the read-only allowlist`);
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) return null;
    const messageId = `dw-${++msgId}`;
    ws.send(JSON.stringify({ ...extra, command, messageId }));
    return messageId;
  }

  function setState(s: DriverWsState, line: string): void {
    const changed = state !== s || statusLine !== line;
    state = s;
    statusLine = line;
    if (changed) log(`driver-ws: ${line}`);
  }

  function scheduleReconnect(reason: string): void {
    if (stopped || state === 'dormant') return;
    attempts += 1;
    const delay = Math.min(reconnectBaseMs * 2 ** Math.min(attempts - 1, 10), reconnectMaxMs);
    setState('backoff', `${reason} — retry in ${Math.round(delay / 1000)}s (attempt ${attempts})`);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, delay);
    reconnectTimer.unref?.();
  }

  function clearStormTimer(): void {
    if (stormTimer) {
      clearTimeout(stormTimer);
      stormTimer = null;
    }
  }

  /** The silence watchdog is armed while the last line came within
   *  `verboseRecentMs` of a verbose-or-finer one (v0.76.0). */
  function watchdogArmed(): boolean {
    return lastLogEvAt != null && lastVerboseAt != null && lastLogEvAt - lastVerboseAt <= g.verboseRecentMs;
  }
  /** One add-on log line when the watchdog arms or disarms (v0.76.1): arming
   *  writes nothing else, so whether it was armed could not be shown. */
  function noteWatchdog(why: string): void {
    const armed = watchdogArmed();
    if (armed === watchdogNoted) return;
    watchdogNoted = armed;
    log(`driver-ws: silence watchdog ${armed ? 'armed' : 'disarmed'} — ${why}`);
  }

  /** The log lane ends with the socket: the archive gets one 'ended' note if a
   *  subscription was active, paused or pending (v0.76.0). */
  function endLogLane(reason: string): void {
    clearStormTimer();
    if (logsAcked || stormPausedAt != null || logsMsgId != null) cb.onDriverLogGap?.({ kind: 'ended', at: Date.now(), reason, level: loudestReceived });
    if (logsAcked && serverHomeId != null && (silenceTried || watchdogArmed())) {
      carried = { homeId: serverHomeId, silent: silenceTried, armed: !silenceTried, level: seenLevel };
    } else if (logsAcked) carried = null;
    logsAcked = false;
    logsMsgId = null;
    stormPausedAt = null;
    stormResumeAt = null;
    silenceTried = false;
  }

  function teardownSocket(reason = 'connection closed'): void {
    endLogLane(reason);
    if (livenessTimer) {
      clearInterval(livenessTimer);
      livenessTimer = null;
    }
    if (ws) {
      ws.removeAllListeners();
      // The no-op error listener is NOT optional. `terminate()` on a socket
      // still in CONNECTING makes ws emit 'error' ("WebSocket was closed
      // before the connection was established") ASYNCHRONOUSLY — on a later
      // tick, via emitErrorAndClose — so the try/catch below never sees it,
      // and with the listeners stripped above the EventEmitter re-throws it
      // as an uncaught exception. That exact sequence crashed the add-on
      // mid-shutdown on 2026-08-05 21:25 (HA core restart → watchdog SIGTERM
      // while the driver socket was mid-reconnect → teardown → crash). The
      // store saves survived (they run synchronously before the event loop
      // turns), but the process died with a stack instead of exiting cleanly,
      // aborting the rest of shutdown (app.close, exit 0). Same defect class
      // as haWsClient.stop() (v0.29 fix); this is the second copy.
      ws.on('error', () => { /* teardown: outcome irrelevant */ });
      try {
        ws.terminate();
      } catch {
        /* already closed */
      }
      ws = null;
    }
  }

  function connect(): void {
    if (stopped || state === 'dormant' || !url) return;
    teardownSocket('reconnecting');
    handshook = false;
    logsMsgId = null;
    // A blackout observed on the OLD connection says nothing about the new one,
    // and a `Turning RF on` that lands while we are disconnected is lost — so
    // the suppression never survives a reconnect (v0.65.0).
    rfOffSince = null;
    logsLiveSince = null;
    logsAcked = false;
    stormDropped = 0;
    stormTrips = 0;
    stormResumedAt = null;
    stormLevel = null;
    pendingResume = null;
    logEvWindowStart = 0;
    logEvCount = 0;
    logEvWindowTop = null;
    driverLogLevel = null;
    seenLevel = null;
    loudestReceived = null;
    levelOkSince = null;
    logNodeFilter = null;
    filterChangedAt = null;
    lastLogEvAt = null;
    lastVerboseAt = null;
    watchdogNoted = false; // the lane's 'ended' note already says it stopped
    subscribeWhy = 'connect';
    setState('connecting', `connecting to ${redactUrl(url)}`);
    let sock: WebSocket;
    try {
      sock = new WebSocket(url, { maxPayload: 32 * 1024 * 1024, handshakeTimeout: 10_000 });
    } catch (e) {
      scheduleReconnect(`connect failed (${(e as Error).message})`);
      return;
    }
    ws = sock;
    sock.on('open', () => {
      lastMsgAt = Date.now();
      setState('handshake', 'connected — waiting for version handshake');
      // Liveness via WS PING/PONG, not application traffic. A quiet all-battery
      // mesh (or a 500-series controller with no GetBackgroundRSSI) legitimately
      // sends NO app messages for long stretches — killing that healthy socket
      // every livenessMs would churn reconnects all night (v0.13 review). So we
      // probe with a protocol ping at the half-interval and only terminate if
      // NEITHER an app message NOR a pong arrives within livenessMs.
      // Check at a quarter-interval so a probe ping (at half the timeout) and
      // its pong land WELL before the terminate threshold — otherwise the ping
      // and terminate ticks coincide and a healthy socket is a coin-flip.
      const checkMs = Math.max(250, Math.min(livenessMs / 4, 30_000));
      // THE HANDSHAKE HAS ITS OWN CLOCK (v0.53.0). The liveness probe above
      // measures `lastMsgAt`, which a PONG refreshes — so a peer that upgrades
      // and answers pings but never completes `start_listening` looked healthy
      // forever and sat in `handshake` for the life of the process, with no
      // evidence stream and no reconnect. Measure from OPEN, which nothing
      // refreshes, and test it FIRST so the operator gets the accurate reason.
      const openedAt = Date.now();
      const handshakeMs = Math.min(livenessMs, 30_000);
      livenessTimer = setInterval(() => {
        if (state !== 'live' && Date.now() - openedAt > handshakeMs) {
          (log.error ?? log)('driver-ws: handshake never completed — terminating socket for reconnect');
          teardownSocket('handshake timeout');
          scheduleReconnect('handshake timeout');
          return;
        }
        const idle = Date.now() - lastMsgAt;
        if (idle > livenessMs) {
          log('driver-ws: no pong/traffic — terminating wedged socket for reconnect');
          teardownSocket('no pong or traffic');
          scheduleReconnect('liveness timeout');
        } else if (idle >= livenessMs / 2 && ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.ping();
          } catch {
            /* ping on a closing socket — the close handler will reconnect */
          }
        }
        checkLogSilence(Date.now());
      }, checkMs);
      livenessTimer.unref?.();
    });
    sock.on('pong', () => {
      lastMsgAt = Date.now(); // a live-but-idle socket answers pings — healthy
    });
    sock.on('message', (raw: WebSocket.RawData) => {
      lastMsgAt = Date.now();
      try {
        onMessage(JSON.parse(String(raw)) as Record<string, unknown>);
      } catch {
        // Never log payloads — the socket is privileged. Count-only note.
        log('driver-ws: unparseable frame ignored');
      }
    });
    sock.on('error', (e: Error) => {
      // 'close' follows; reconnect scheduled there. A protocol error (a frame
      // too large or malformed) the ws library answers by closing the link
      // itself: that close is ours, not the driver going away (v0.79.3).
      if (String((e as NodeJS.ErrnoException).code ?? '').startsWith('WS_ERR_')) handshook = false;
      log(`driver-ws: socket error (${e.message})`);
    });
    sock.on('close', () => {
      if (handshook) peerClosedAt = Date.now();
      teardownSocket();
      if (state !== 'dormant' && !stopped) scheduleReconnect('connection closed');
    });
  }

  function onMessage(m: Record<string, unknown>): void {
    // The socket this message came on (v0.79.6). A callback can stop the
    // client (zwaveData's homeId cross-check does) or stop and restart it;
    // both replace `ws`, and what this message would do next belongs to a link
    // that is gone. Going on would write a state over 'stopped' with no socket
    // under it, or over the new link's.
    const sock = ws;
    switch (m.type) {
      case 'version': {
        const v = m as unknown as VersionMsg;
        const serverMin = typeof v.minSchemaVersion === 'number' ? v.minSchemaVersion : 0;
        const serverMax = typeof v.maxSchemaVersion === 'number' ? v.maxSchemaVersion : 0;
        handshook = true;
        if (typeof v.homeId === 'number') {
          serverHomeId = v.homeId;
          const link = { peerClosedAt };
          peerClosedAt = null;
          cb.onHomeId?.(v.homeId, link);
          if (ws !== sock) return;
        }
        if (serverMax <= 0) {
          // No usable schema range ⇒ not a zwave-js-server we understand (wrong
          // endpoint, or a malformed/garbage handshake). Dormant, not a crash.
          teardownSocket();
          setState('dormant', 'unrecognized handshake (no schema range) — driver telemetry dormant');
          return;
        }
        const negotiated = Math.min(serverMax, DRIVER_SCHEMA_MAX);
        if (negotiated < DRIVER_SCHEMA_MIN || serverMin > negotiated) {
          // Permanent: a server's schema range doesn't change mid-life. Refusing
          // outside the tested range beats parsing frames we don't understand.
          teardownSocket();
          setState('dormant', `schema mismatch (server ${serverMin}..${serverMax}, tested ${DRIVER_SCHEMA_MIN}..${DRIVER_SCHEMA_MAX}) — driver telemetry dormant`);
          return;
        }
        negotiatedSchema = negotiated;
        send('set_api_schema', { schemaVersion: negotiated });
        send('start_listening');
        setState('handshake', `negotiated schema ${negotiated} (driver ${safeTag(v.driverVersion)}, server ${safeTag(v.serverVersion)}) — starting listener`);
        return;
      }
      case 'result': {
        const success = m.success === true;
        const result = (m.result ?? null) as Record<string, unknown> | null;
        if (success && result && typeof result === 'object' && 'state' in result) {
          onStateDump((result as { state?: unknown }).state, sock);
          // Stopped from a dump callback, the client stays stopped: until
          // v0.79.6 the lines below declared the link live with no socket
          // under it, nothing reconnected, and the S2 lane read 'refused'.
          if (ws !== sock) return;
          attempts = 0;
          setState('live', `live (schema ${negotiatedSchema}, home ${serverHomeId ?? '?'})`);
          // Subscribe to the log stream only once the listener is LIVE — a
          // connection that dies during handshake never requests logs. The
          // subscription is per-connection (like start_listening) and is
          // re-established on every reconnect by landing here again.
          logsMsgId = send('start_listening_logs');
          return;
        }
        if (m.messageId === logsMsgId && logsMsgId != null) {
          // Log listening is OPTIONAL telemetry: a refusal degrades the S2
          // watch to dormant, it never touches the main listener.
          const now = Date.now();
          logsAcked = success;
          logsLiveSince = success ? now : null;
          // The last lane's watchdog, carried to a new connection to the same
          // network while the dump still reports verbose or finer (v0.76.0):
          // an unresolved silence keeps the lane 'silent' until a line arrives,
          // and an armed watchdog arms again from this ack. A reported level
          // below verbose (a server restarted at info) drops it.
          const c = carried;
          if (success && subscribeWhy === 'connect') carried = null;
          if (success && subscribeWhy === 'connect' && c && c.homeId === serverHomeId && levelAtLeast(driverLogLevel, 'verbose')) {
            if (c.silent) silenceTried = true;
            else {
              lastLogEvAt = now;
              lastVerboseAt = now;
              seenLevel = c.level;
              noteWatchdog('carried over the reconnect');
            }
          }
          if (success) {
            if (pendingResume) {
              stormResumedAt = now;
              const pausedMs = now - pendingResume.pausedAt;
              log(`driver-ws: log stream resumed after ${durText(pausedMs)} (pause ${pendingResume.trip}; ${pendingResume.dropped} line(s) received while paused were dropped)`);
              cb.onDriverLogGap?.({ kind: 'resumed', at: now, pausedMs, dropped: pendingResume.dropped, trip: pendingResume.trip });
            } else {
              log(`driver-ws: log stream ${subscribeWhy === 'silence' ? 're-subscribed after silence' : 'active'} (S2 SPAN-resync watch; driver log level ${driverLogLevel ?? 'unknown'})`);
              cb.onDriverLogGap?.({ kind: 'subscribed', at: now, level: driverLogLevel, after: subscribeWhy === 'silence' ? 'silence' : 'connect' });
            }
          } else {
            const code = safeTag(m.errorCode ?? 'refused');
            log(`driver-ws: log stream unavailable (${code}) — S2, duplicate-frame and RF-off watches dormant`);
            cb.onDriverLogGap?.({ kind: 'refused', at: now, code });
            logsMsgId = null;
          }
          pendingResume = null;
          return;
        }
        if (!success) {
          log(`driver-ws: command failed (${safeTag(m.errorCode ?? 'unknown')})`);
        }
        return;
      }
      case 'event': {
        onEvent((m.event ?? null) as Record<string, unknown> | null);
        return;
      }
      default:
        return; // unknown frame types are ignored, never logged verbatim
    }
  }

  /** One node's state — from the dump, or from its `ready` event (v0.73.1:
   *  a node still interviewing at dump time is dumped with no values, so its
   *  declaration arrives only when it becomes ready). */
  function onNodeState(n: unknown): boolean {
    if (!n || typeof n !== 'object') return false;
    const node = n as Record<string, unknown>;
    const nodeId = saneNodeId(node.nodeId);
    if (nodeId == null) return false;
    cb.onNodeFlags?.(nodeId, {
      isListening: typeof node.isListening === 'boolean' ? node.isListening : null,
      // At schema >= 3 the server sends the FLiRS wake-up period as a string
      // (`false | "250ms" | "1000ms"`), not a boolean (v0.73.4: every real
      // FLiRS node read as unknown).
      isFrequentListening: node.isFrequentListening === true || (typeof node.isFrequentListening === 'string' && node.isFrequentListening !== '')
        ? true : node.isFrequentListening === false ? false : null,
    });
    const stats = node.statistics as Record<string, unknown> | undefined;
    const seen = parseLastSeen(stats?.lastSeen);
    if (seen != null) cb.onNodeLastSeen?.(nodeId, seen);
    // Sleeping nodes only: the declaration is kept for them alone, so the
    // map is bounded by the mesh's battery devices (v0.73.0).
    if (node.isListening === false) {
      const found = findDeclared(Array.isArray(node.values) ? (node.values as DumpValue[]) : []);
      if ('ref' in found) {
        declaredRefs.set(nodeId, found.ref);
        cb.onNodeDeclared?.(nodeId, declaredFrom(found.ref, found.value));
      } else {
        declaredRefs.delete(nodeId);
        cb.onNodeDeclared?.(nodeId, { reason: found.reason });
      }
    } else declaredRefs.delete(nodeId);
    cb.onNodeRefreshQueries?.(nodeId, refreshQueriesOf(Array.isArray(node.values) ? (node.values as DumpValue[]) : []));
    return true;
  }

  /** `sock`: the socket the dump came on (v0.79.6, onMessage). */
  function onStateDump(stateBlob: unknown, sock: WebSocket | null): void {
    if (!stateBlob || typeof stateBlob !== 'object') return;
    const s = stateBlob as Record<string, unknown>;
    // The driver's log level and node filter as configured at connect time
    // (zwave-js-server dumpState → driver.logConfig, v0.76.0).
    const logCfg = (s.driver as Record<string, unknown> | undefined)?.logConfig as Record<string, unknown> | undefined;
    driverLogLevel = parseDriverLogLevel(logCfg?.level);
    logNodeFilter = parseNodeFilter(logCfg?.nodeFilter);
    // Controller: seed background RSSI if the driver already has a reading.
    const ctrl = s.controller as Record<string, unknown> | undefined;
    const ctrlStats = ctrl?.statistics as Record<string, unknown> | undefined;
    const bg = parseBgRssi(ctrlStats?.backgroundRSSI);
    if (bg) cb.onBgRssi?.(bg, Date.now());
    const status = parseControllerStatus(ctrl?.status);
    if (status != null) cb.onControllerStatus?.(status, Date.now());
    // Nodes: capability flags + initial lastSeen.
    const nodes = Array.isArray(s.nodes) ? s.nodes : [];
    let flagged = 0;
    // A callback that stopped or restarted the client ends the dump (v0.79.6):
    // no further node is handed on, and it is not logged as processed.
    for (const n of nodes) {
      if (ws !== sock) return;
      if (onNodeState(n)) flagged += 1;
    }
    if (ws !== sock) return;
    log(`driver-ws: state dump processed (${flagged} nodes, bgRSSI ${bg ? 'present' : 'absent'}, driver log level ${driverLogLevel ?? 'unknown'}${logNodeFilter ? `, log node filter ${logNodeFilter.size} node(s)` : ''})`);
  }

  /** One streamed driver log line. Storm-metered and matched here, then
   *  handed to the durable log archive when one is configured (v0.75.4,
   *  logArchive.ts — redacted before it reaches disk); never logged to the
   *  add-on's own log, proxied, or forwarded anywhere else (privileged socket). */
  function onLoggingEvent(ev: Record<string, unknown>): void {
    const now = Date.now();
    // A stop was sent: what is still in flight is counted, never matched or
    // archived (v0.76.0).
    if (stormPausedAt != null) { stormDropped += 1; return; }
    lastLogEvAt = now;
    // A silent lane's watch restarts at its first line, not at the re-subscribe
    // that brought nothing back: the stretch between them was not watched.
    if (silenceTried) logsLiveSince = now;
    silenceTried = false;
    if (now - logEvWindowStart >= 60_000) {
      logEvWindowStart = now;
      logEvCount = 0;
      logEvWindowTop = null;
    }
    logEvCount += 1;
    const lvl = parseDriverLogLevel(ev.level);
    if (lvl != null && !levelAtLeast(logEvWindowTop, lvl)) logEvWindowTop = lvl;
    if (lvl != null && !levelAtLeast(seenLevel, lvl)) seenLevel = lvl;
    if (lvl != null && !levelAtLeast(loudestReceived, lvl)) loudestReceived = lvl;
    if (levelAtLeast(lvl, 'verbose')) lastVerboseAt = now;
    noteWatchdog(levelAtLeast(lvl, 'verbose') ? 'verbose lines are arriving' : `no verbose line in the ${durText(g.verboseRecentMs)} before this one`);
    if (logEvCount > g.perMin) {
      pauseLogs(now);
      return;
    }
    // The radio going down is not a node event, and it gates a WRITE lane, so
    // it is matched before the S2 family and independently of it (v0.65.0).
    const rf = controllerRfEvent(ev);
    if (rf === 'off') rfOffSince = now;
    else if (rf === 'on') rfOffSince = null;
    if (rf === 'on') lastRfOnAt = now;
    cb.onDriverLog?.(ev);
    const nodeId = s2ResyncNodeId(ev);
    if (nodeId != null) cb.onS2Resync?.(nodeId);
    const dupNode = duplicateDropNodeId(ev);
    if (dupNode != null) cb.onDuplicateDrop?.(dupNode);
  }

  /** The storm guard trips (v0.76.0): OUR unsubscribe clears only this
   *  client's receiveLogs flag — other subscribers (the HA log viewer) are
   *  untouched — and a timer resumes it. */
  function pauseLogs(now: number): void {
    const windowMs = Math.max(1, now - logEvWindowStart);
    const count = logEvCount;
    if (stormResumedAt != null && now - stormResumedAt >= g.calmMs) stormTrips = 0;
    stormTrips += 1;
    // Judged on the lines received; the reported level only when they carry
    // none — the forwarder keeps the level it started at.
    const level = logEvWindowTop ?? driverLogLevel;
    const pauseMs = stormPauseMs(stormTrips, level, g);
    const perMin = Math.round((count * 60_000) / windowMs);
    stormPausedAt = now;
    stormResumeAt = now + pauseMs;
    stormLevel = level;
    stormDropped = 1; // the line that tripped it is not archived either
    send('stop_listening_logs');
    clearStormTimer();
    stormTimer = setTimeout(() => resumeLogs('resume'), pauseMs);
    stormTimer.unref?.();
    log(`driver-ws: log stream storm (${count} lines in ${durText(windowMs)}, ≈${perMin}/min, limit ${g.perMin}/min, level ${level ?? 'unknown'}) — paused ${durText(pauseMs)} (pause ${stormTrips}); S2, duplicate-frame and RF-off watches are dark until it resumes`);
    cb.onDriverLogGap?.({ kind: 'paused', at: now, count, windowMs, perMin, limit: g.perMin, resumeAt: now + pauseMs, trip: stormTrips, level });
  }

  /** Re-subscribe through the ordinary ack path: after a storm pause, or once
   *  after a silence (v0.76.0). A resumed stream is metered from zero. */
  function resumeLogs(why: 'resume' | 'silence'): void {
    clearStormTimer();
    // A reconnect subscribes afresh. A socket already closing would fail the
    // send and read as a refusal; the pause stands until the close lands.
    if (state !== 'live' || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (stormPausedAt != null) pendingResume = { pausedAt: stormPausedAt, dropped: stormDropped, trip: stormTrips };
    stormPausedAt = null;
    stormResumeAt = null;
    // A resumed stream is metered from zero, not from the window that tripped.
    logEvWindowStart = 0;
    logEvCount = 0;
    logEvWindowTop = null;
    seenLevel = null;
    lastVerboseAt = null;
    noteWatchdog(why === 'silence' ? 're-subscribed after the silence' : 'resumed after the storm pause');
    logsAcked = false;
    logsLiveSince = null;
    subscribeWhy = why;
    logsMsgId = send('start_listening_logs');
  }

  /** The silence watchdog (v0.76.0). A Z-Wave JS UI debug capture replaces the
   *  driver's log transports, which detaches zwave-js-server's forwarder while
   *  the server still counts it as started, and no event says so. While lines
   *  at verbose or finer are arriving, the controller's ≤30 s background-RSSI
   *  poll guarantees more; silenceMs without one re-subscribes once, and the
   *  lane reads 'silent' until a line arrives. At info a long silence is
   *  normal: the first info line more than verboseRecentMs after the last
   *  verbose one disarms it. A drop to info followed by no line at all cannot
   *  be told from a detach. */
  function checkLogSilence(now: number): void {
    if (state !== 'live' || !ws || ws.readyState !== WebSocket.OPEN || !logsAcked || stormPausedAt != null || silenceTried) return;
    if (!watchdogArmed()) return;
    const silentMs = now - lastLogEvAt!;
    if (silentMs < g.silenceMs) return;
    silenceTried = true;
    log(`driver-ws: no driver log line for ${durText(silentMs)} after verbose lines — re-subscribing once (a Z-Wave JS UI debug capture detaches zwave-js-server's log forwarder; a level lowered with no event looks the same)`);
    cb.onDriverLogGap?.({ kind: 'silent', at: now, silentMs, level: seenLevel ?? 'verbose' });
    send('stop_listening_logs');
    resumeLogs('silence');
  }

  function onEvent(ev: Record<string, unknown> | null): void {
    if (!ev) return;
    if (ev.event === 'logging') {
      onLoggingEvent(ev);
      return;
    }
    // The driver's log level changed through driver.update_log_config (HA's
    // Z-Wave JS Logs panel, HA debug logging) (v0.76.0). Z-Wave JS UI's own
    // settings save and its debug-capture restore send nothing.
    if (ev.source === 'driver' && ev.event === 'log config updated') {
      const cfg = ev.config;
      if (!cfg || typeof cfg !== 'object') return;
      const now = Date.now();
      // The event carries the whole log config, and JSON drops an unset filter:
      // an absent nodeFilter means every node is logged again.
      const filter = parseNodeFilter((cfg as Record<string, unknown>).nodeFilter);
      if (!sameFilter(filter, logNodeFilter)) {
        logNodeFilter = filter;
        filterChangedAt = now;
        log(`driver-ws: driver log node filter → ${filter == null ? 'every node' : `${filter.size} node(s)`}`);
        cb.onDriverLogGap?.({ kind: 'filter', at: now, nodes: filter?.size ?? null });
      }
      const lvl = parseDriverLogLevel((cfg as Record<string, unknown>).level);
      if (lvl == null || lvl === driverLogLevel) return;
      const from = driverLogLevel;
      driverLogLevel = lvl;
      if (!levelAtLeast(lvl, 'verbose')) { seenLevel = null; lastVerboseAt = null; noteWatchdog(`level ${lvl}`); } // the watchdog disarms below verbose
      // Back to info or finer from below it: what came before was not watched.
      if (from != null && !levelAtLeast(from, 'info') && levelAtLeast(lvl, 'info')) levelOkSince = now;
      log(`driver-ws: driver log level ${from ?? 'unknown'} → ${lvl}`);
      cb.onDriverLogGap?.({ kind: 'level', at: now, from, to: lvl });
      // A paused stream resumes early only into a QUIETER level: resuming into a
      // louder one cannot end the storm (HA debug logging raises it to debug).
      if (stormPausedAt != null) {
        const quieter = stormLevel == null ? !levelAtLeast(lvl, 'debug') : DRIVER_LOG_LEVELS.indexOf(lvl) < DRIVER_LOG_LEVELS.indexOf(stormLevel);
        if (quieter) resumeLogs('resume');
      }
      return;
    }
    if (ev.source === 'controller' && ev.event === 'statistics updated') {
      const stats = ev.statistics as Record<string, unknown> | undefined;
      const bg = parseBgRssi(stats?.backgroundRSSI);
      if (bg) cb.onBgRssi?.(bg, Date.now());
      return;
    }
    if (ev.source === 'controller' && ev.event === 'status changed') {
      const status = parseControllerStatus(ev.status);
      if (status != null) cb.onControllerStatus?.(status, Date.now());
      return;
    }
    if (ev.source === 'node' && ev.event === 'statistics updated') {
      const nodeId = saneNodeId(ev.nodeId);
      if (nodeId == null) return;
      const stats = ev.statistics as Record<string, unknown> | undefined;
      const seen = parseLastSeen(stats?.lastSeen);
      if (seen != null) cb.onNodeLastSeen?.(nodeId, seen);
      return;
    }
    if (ev.source === 'node' && ev.event === 'ready') {
      onNodeState(ev.nodeState);
      return;
    }
    // A new value for exactly the value that declares a sleeping node's report
    // interval (v0.73.0). Nothing else from a value event is read or kept.
    if (ev.source === 'node' && (ev.event === 'value updated' || ev.event === 'value added')) {
      const nodeId = saneNodeId(ev.nodeId);
      const ref = nodeId == null ? undefined : declaredRefs.get(nodeId);
      const a = ev.args as Record<string, unknown> | undefined;
      if (nodeId != null && ref && a && a.commandClass === ref.commandClass && (a.endpoint ?? 0) === ref.endpoint &&
        a.property === ref.property && (a.propertyKey ?? null) === ref.propertyKey) {
        cb.onNodeDeclared?.(nodeId, declaredFrom(ref, a.newValue));
      }
      return;
    }
    // Every other event type (notifications, inclusion …) is ignored:
    // HA's authenticated WS remains the source of truth for all of it.
  }

  // Every way the lane can be dark, in one predicate: never started, the server
  // refused it, the storm guard paused it, it went silent, or the socket is not
  // currently live. Callers record `null` (unknown) rather than 0 when false.
  // Below info the controller's and nodes' info lines are never written, so the
  // reported level darkens the lane too (v0.76.0).
  const levelLow = (): boolean => driverLogLevel != null && !levelAtLeast(driverLogLevel, 'info');
  const laneLive = (): boolean => logsAcked && stormPausedAt == null && !silenceTried && state === 'live' && !levelLow();
  const watchSince = (): number | null => (laneLive() && logsLiveSince != null ? Math.max(logsLiveSince, levelOkSince ?? logsLiveSince) : null);

  return {
    s2LaneLive: laneLive,
    s2LaneFault: (): S2LaneFault | null =>
      s2Fault({ logsAcked, logsMsgId, stormPaused: stormPausedAt != null, silent: silenceTried, live: state === 'live', levelLow: levelLow() }),
    s2LaneResumeAt: () => stormResumeAt,
    driverLogLevel: () => driverLogLevel,
    logNodeFilter: () => logNodeFilter,
    logWatch: (): DriverLogWatch => ({ level: driverLogLevel, laneLive: laneLive(), watchdogArmed: watchdogArmed() }),
    s2WatchSince: () => {
      const w = watchSince();
      return w == null ? null : Math.max(w, filterChangedAt ?? w);
    },
    lastRfOnAt: () => lastRfOnAt,
    rfWatchSince: watchSince,
    controllerRfOffSince(): number | null {
      return rfOffActive(rfOffSince, Date.now(), { live: state === 'live', logsAcked });
    },
    start(): void {
      if (!url) {
        setState('disabled', 'disabled (no driver_ws_url)');
        return;
      }
      if (started) return; // already running — idempotent
      started = true;
      stopped = false;
      // A dormant latch (schema mismatch) is per-server and permanent; a fresh
      // start() is a deliberate re-establish (e.g. after a home-id change), so
      // clear it and let the handshake re-decide.
      if (state === 'dormant') setState('connecting', `connecting to ${redactUrl(url)}`);
      connect();
    },
    stop(): void {
      stopped = true;
      started = false; // allow a later start() to re-establish (restart symmetry)
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      teardownSocket('stopped');
      // An open peer close survives a stop (v0.79.5). It is set only while no
      // handshaken link has followed it, so this stop ended no link the driver
      // answered on, and the next handshake — after start(), or in the next
      // run of the add-on when it loads the shutdown save's copy (same boot,
      // down no longer than DRIVER_DROP_CARRY_MS) — still shows the server
      // went away and came back. A live link this stop ends sets
      // nothing: teardownSocket strips the close listener first.
      setState(url ? 'stopped' : 'disabled', 'stopped');
    },
    state: () => state,
    status: () => statusLine,
    schema: () => negotiatedSchema,
    homeId: () => serverHomeId,
    peerClosedAt: () => peerClosedAt,
  };
}
