/**
 * Home Assistant Core WebSocket client.
 *
 * This is the single connection layer the whole add-on talks to Home Assistant
 * through. Unlike ecoflow-panel's REST `haService`, the Z-Wave TUI needs the
 * *WebSocket* API because `zwave_js/*` exposes live push subscriptions
 * (`subscribe_node_statistics`, `subscribe_controller_statistics`,
 * `subscribe_events`) that REST can't deliver.
 *
 * Two mechanisms, one persistent socket:
 *
 *   1. `send(cmd, timeoutMs)` — request/response. Auto-increments a message id,
 *      writes `{id, ...cmd}`, and resolves on the FIRST `{type:'result', id}`
 *      frame that matches. It CANNOT see `{type:'event'}` pushes.
 *
 *   2. A persistent message router (`handleMessage`) attached ONCE per
 *      connection that demultiplexes every inbound frame: `result` frames go to
 *      the pending-request map, `event` frames go to the handler registered in
 *      `eventHandlers` under that id — this is what makes `subscribe_*` pushes
 *      reachable. `subscribe()` wires the two together (allocate id → register
 *      handler → send the subscribe command under that id). A subscribe not
 *      answered in time is released on its socket (v0.79.7): Home Assistant
 *      still registers it when it gets to it.
 *
 * Auth handshake: on connect HA sends `{type:'auth_required'}`; we reply with
 * `{type:'auth', access_token}` and wait for `{type:'auth_ok'}`. Over the
 * Supervisor's Unix socket (v0.80.4) the message is still required and its token
 * is not read, so none is sent.
 *
 * Resilience: application-level heartbeat (WS ping/pong) terminates a wedged
 * session, and the socket auto-reconnects with capped exponential backoff. With
 * neither the Supervisor's socket nor a token (running the server locally for
 * dev without the token file) the client is a safe no-op: `start()` logs once,
 * `ready()` is false, and `send()`/`subscribe()` reject with a clear message.
 *
 * Production reads `process.env.HA_WS_URL` (default `ws://supervisor/core/websocket`).
 * That address is the Supervisor's, and where the Supervisor offers a Unix
 * socket it is reached over the socket (supervisorSocket.ts); otherwise, and for
 * any other address, with `process.env.SUPERVISOR_TOKEN`, which the add-on asks
 * the Supervisor not to issue (config.yaml, v0.80.5). For local
 * dev outside the container, set `DEV_HA_WS_URL` and `DEV_HA_TOKEN` (or
 * `DEV_HA_TOKEN_FILE`) to point at your own HA instance — nothing about a
 * specific machine is hard-coded.
 */

import WebSocket from 'ws';
import { readFileSync } from 'node:fs';
import type { LogSink } from '../logger';
import { supervisorWsAddress } from './supervisorSocket';

const DEFAULT_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 30_000;
const BASE_BACKOFF_MS = 1_000;
/** A connection must stay authenticated this long before it counts as a
 *  recovery and clears the backoff (v0.26). Comfortably longer than the
 *  connect→auth→drop cycle of a restarting Core. */
const STABLE_AFTER_MS = 60_000;
const MAX_BACKOFF_MS = 30_000;
/** How long a socket may take to open and authenticate before it is terminated. */
const AUTH_TIMEOUT_MS = 15_000;
/** What the auth message carries over the Supervisor's Unix socket, where the
 *  socket identifies the add-on and the token is not read (v0.80.4). */
const SOCKET_ACCESS_TOKEN = 'supervisor-socket';

/** Minimal shape of an inbound HA WebSocket frame. */
export interface HaMessage {
  id?: number;
  type: string;
  success?: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
  /** Present on `{type:'event'}` frames — the actual subscription payload. */
  event?: unknown;
  [key: string]: unknown;
}

/**
 * Handler for subscription push frames. Receives the FULL `{id, type:'event',
 * event}` message so callers can read `msg.event` (the zwave_js statistics /
 * state_changed payload).
 */
export type HaEventHandler = (msg: HaMessage) => void;

export type Logger = (msg: string) => void;

/** Separate bounds for the socket and the reply (v0.72.0). */
export interface SendTimeouts {
  readyMs: number;
  replyMs: number;
}

export interface HaWsClientOptions {
  /** Override the WS URL. Defaults to env `HA_WS_URL` then the supervisor/dev URL. */
  url?: string;
  /** Override the bearer token. Defaults to env `SUPERVISOR_TOKEN` then the dev token file. */
  token?: string | null;
  /** The Supervisor's Unix socket (v0.80.4), used in place of the token when
   *  the URL is the Supervisor's own. Null or absent ⇒ the URL is dialled. */
  socketPath?: string | null;
  /** Line logger (defaults to a no-op). */
  log?: LogSink;
  /** How long a socket may take to open and authenticate before it is
   *  terminated (v0.80.1: settable so a test need not wait). Defaults to
   *  15 s. */
  authTimeoutMs?: number;
}

export interface HaSubscription {
  /** The message id the subscription events arrive under. */
  subscriptionId: number;
  /** Best-effort unsubscribe (removes the local handler + tells HA to stop). */
  unsubscribe: () => Promise<void>;
}

export interface HaWsClient {
  /** Begin connecting (idempotent; no-op when unconfigured). */
  start(): void;
  /** Request/response. Resolves on the first matching `{type:'result', id}`. */
  /** A number bounds both the wait for the socket and the wait for the reply.
   *  `{ readyMs, replyMs }` bounds them apart (v0.72.0): a 20-minute route
   *  rebuild must not also wait 20 minutes for a socket, or a command confirmed
   *  during an outage would fire unattended when the connection returns. */
  send<T = unknown>(cmd: Record<string, unknown>, timeoutMs?: number | SendTimeouts): Promise<T>;
  /** Subscribe helper: registers an event handler then sends the subscribe command.
   *  One not answered within `timeoutMs` rejects (`HA WS timeout`) and is
   *  released on the socket it went out on, unless that socket is closing
   *  (v0.79.7, releaseUnanswered). */
  subscribe(cmd: Record<string, unknown>, onEvent: HaEventHandler, timeoutMs?: number): Promise<HaSubscription>;
  /** A command Home Assistant registers as a subscription while it runs, and
   *  keeps registered after it answers (v0.79.8): zwave_js `refresh_node_info`
   *  and `remove_failed_node`. Resolves and rejects as send() does, a reply
   *  timeout included (`HA WS timeout`); its id is then released on the
   *  socket it went out on, once any answer arrives or at the reply timeout,
   *  and not after a close. Its events reach no handler. */
  sendSubscription<T = unknown>(cmd: Record<string, unknown>, timeoutMs?: number | SendTimeouts): Promise<T>;
  /** Called after every successful (re)authentication — the re-subscribe hook. */
  onReady(cb: () => void): void;
  /** True once authenticated with HA Core. */
  ready(): boolean;
  /** Last connection/auth error, or null. */
  lastError(): string | null;
  /** Force a fresh connection (drops the current socket → clears its handlers +
   *  pending, then the normal backoff reconnect + onReady re-subscribe run). */
  reconnect(): void;
  /** Tear down: stop reconnecting, reject everything in flight, close the socket. */
  stop(): void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Runs when Home Assistant's answer arrives, success or error, before the
   *  caller hears it (v0.79.8, sendSubscription). */
  onAnswer?: () => void;
}

interface ReadyWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Why the socket wait gave up (v0.80.1), for the error its caller logs. The
 * error said `auth timeout` whatever the cause: on the reference install the
 * upgrade was refused with HTTP 502 through each Home Assistant Core restart,
 * and the log read `refresh failed: HA WS not ready (auth timeout)` — a
 * pointer at the token — while Core was down. It names the cause now:
 *  · a socket that is open has passed the upgrade and waits for `auth_ok`:
 *    `auth timeout`, or `last error: auth_invalid: …` when a token rejection
 *    is the last failure recorded (an older connect failure is stale);
 *  · otherwise the socket's last failure: an upgrade refused with a 5xx status
 *    (`Core unreachable: HTTP 502`, the refusal seen through each Core restart
 *    on the reference install) or another status (`upgrade refused: HTTP
 *    401`); the handshake timer fired on an open socket (`auth timeout`); any
 *    other failure (`last error: …`, `upgrade handshake timeout` among them
 *    when the timer fired before the upgrade was answered); or none (`not
 *    connected`).
 */
export function notReadyCause(lastErr: string | null, socketOpen: boolean): string {
  if (socketOpen) return lastErr?.startsWith('auth_invalid') ? `last error: ${lastErr}` : 'auth timeout';
  const http = lastErr == null ? null : /^Unexpected server response: (\d{3})$/.exec(lastErr);
  if (http != null) return http[1].startsWith('5') ? `Core unreachable: HTTP ${http[1]}` : `upgrade refused: HTTP ${http[1]}`;
  if (lastErr === 'auth handshake timeout') return 'auth timeout';
  if (lastErr != null) return `last error: ${lastErr}`;
  return 'not connected';
}

/**
 * Resolve the bearer token: explicit → SUPERVISOR_TOKEN (set by HA) → an
 * optional dev token (non-production only).
 *
 * For local development outside the container, set either `DEV_HA_TOKEN` (the
 * token itself) or `DEV_HA_TOKEN_FILE` (a path to read it from). Nothing about
 * a specific machine is hard-coded — in the add-on NODE_ENV=production, so this
 * dev branch never runs there.
 */
function resolveToken(explicit?: string | null): string | null {
  if (explicit != null && explicit !== '') return explicit;
  const env = process.env.SUPERVISOR_TOKEN;
  if (env && env.length > 0) return env;
  if (process.env.NODE_ENV !== 'production') {
    if (process.env.DEV_HA_TOKEN) return process.env.DEV_HA_TOKEN.trim();
    const file = process.env.DEV_HA_TOKEN_FILE;
    if (file) {
      try {
        const t = readFileSync(file, 'utf8').trim();
        if (t) return t;
      } catch {
        /* no readable dev token file — fall through to unconfigured no-op */
      }
    }
  }
  return null;
}

/**
 * Resolve the WS URL: explicit → HA_WS_URL → the Supervisor proxy. For local
 * dev, set HA_WS_URL (or DEV_HA_WS_URL) to your HA instance, e.g.
 * `ws://homeassistant.local:8123/api/websocket`.
 */
function resolveUrl(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.HA_WS_URL) return process.env.HA_WS_URL;
  if (process.env.NODE_ENV !== 'production' && process.env.DEV_HA_WS_URL) {
    return process.env.DEV_HA_WS_URL;
  }
  return 'ws://supervisor/core/websocket';
}

class HaWebSocketClient implements HaWsClient {
  private readonly url: string;
  /** The Supervisor's Unix socket, when that is how the URL is reached. */
  private readonly socketAddress: string | null;
  private readonly token: string | null;
  /** The Supervisor gave the add-on a socket, whether or not the URL is one it
   *  serves (v0.80.5). */
  private readonly socketOffered: boolean;
  private readonly log: LogSink;
  private readonly authTimeoutMs: number;

  private ws: WebSocket | null = null;
  private nextId = 1;
  private authenticated = false;
  private started = false;
  private stopped = false;
  private warnedNoToken = false;
  private lastErr: string | null = null;

  private reconnectAttempts = 0;
  /** Pending "this connection has lasted long enough to count as recovered"
   *  timer (v0.26). Cleared on every close, so a flapping Core never earns a
   *  backoff reset. */
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Guards a socket that opens but never completes the auth handshake. */
  private authTimer: ReturnType<typeof setTimeout> | null = null;

  private clearAuthTimer(): void {
    if (this.authTimer) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }
  }
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongReceived = true;

  private readonly pending = new Map<number, PendingRequest>();
  private readonly eventHandlers = new Map<number, HaEventHandler>();
  private readyWaiters = new Set<ReadyWaiter>();
  private readonly readyCallbacks = new Set<() => void>();

  constructor(opts: HaWsClientOptions = {}) {
    const url = resolveUrl(opts.url);
    this.socketAddress = supervisorWsAddress(url, opts.socketPath);
    this.url = this.socketAddress ?? url;
    this.socketOffered = Boolean(opts.socketPath);
    this.token = resolveToken(opts.token);
    this.log = opts.log ?? (() => {});
    this.authTimeoutMs = opts.authTimeoutMs ?? AUTH_TIMEOUT_MS;
  }

  /** Whether there is a way in: the Supervisor's socket, or a token. */
  private configured(): boolean {
    return this.socketAddress != null || this.token != null;
  }

  start(): void {
    if (!this.configured()) {
      if (!this.warnedNoToken) {
        this.warnedNoToken = true;
        if (this.socketOffered) {
          // Not dev: an installed add-on whose URL is not the Supervisor's, and
          // which will see nothing (v0.80.5).
          (this.log.warn ?? this.log)('ha_ws_url must name the host supervisor: this add-on has no token to send to any other — not connecting to Home Assistant (the default is ws://supervisor/core/websocket)');
        } else {
          this.log('no Supervisor socket or token — HA WS client is a no-op (dev mode)');
        }
      }
      return;
    }
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.connect();
  }

  send<T = unknown>(cmd: Record<string, unknown>, timeoutMs: number | SendTimeouts = DEFAULT_TIMEOUT_MS): Promise<T> {
    return this.command<T>(cmd, timeoutMs, false);
  }

  /**
   * A command that registers a subscription (v0.79.8). Home Assistant's
   * zwave_js `refresh_node_info` and `remove_failed_node` handlers set
   * `connection.subscriptions[msg id]` and attach their listeners (the
   * node's interview events; the controller's "node removed") before they
   * await the driver, and nothing removes the entry when they answer: an
   * error answer only drops the listeners (`async_handle_failed_command`).
   * Sent through send(), each left a subscription on the connection for its
   * life, and a re-interview's listeners forwarded every later interview of
   * the node. Released by `unsubscribe_events` on the socket it went out on,
   * which Home Assistant handles after the command (one connection's
   * commands in order): after the answer, or at the reply timeout while the
   * driver may still be working, when the release drops the listeners and
   * the command runs on (zwave-js-server-python's unsubscribe callables are
   * idempotent). A socket that closed needs none (`async_handle_close`).
   * Nothing waits for the release's answer, and the caller hears the answer
   * or the timeout exactly as from send().
   */
  sendSubscription<T = unknown>(cmd: Record<string, unknown>, timeoutMs: number | SendTimeouts = DEFAULT_TIMEOUT_MS): Promise<T> {
    return this.command<T>(cmd, timeoutMs, true);
  }

  /** send() and sendSubscription(): the socket wait, then the command under
   *  the next id; `registers` releases that id once it answers or times out. */
  private command<T>(cmd: Record<string, unknown>, timeoutMs: number | SendTimeouts, registers: boolean): Promise<T> {
    const readyMs = typeof timeoutMs === 'number' ? timeoutMs : timeoutMs.readyMs;
    const replyMs = typeof timeoutMs === 'number' ? timeoutMs : timeoutMs.replyMs;
    return this.waitReady(readyMs).then(() => {
      const id = this.nextId++;
      if (!registers) return this.dispatch<T>(id, cmd, replyMs);
      const release = (): void => this.releaseUnanswered(id);
      return this.dispatch<T>(id, cmd, replyMs, release, release);
    });
  }

  async subscribe(
    cmd: Record<string, unknown>,
    onEvent: HaEventHandler,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<HaSubscription> {
    await this.waitReady(timeoutMs);
    // Allocate the id and register the handler BEFORE sending so no early push
    // is dropped between the result and the first event.
    const id = this.nextId++;
    this.eventHandlers.set(id, onEvent);
    try {
      await this.dispatch(id, cmd, timeoutMs, () => this.releaseUnanswered(id));
    } catch (e) {
      this.eventHandlers.delete(id);
      throw e;
    }
    return {
      subscriptionId: id,
      unsubscribe: async () => {
        this.eventHandlers.delete(id);
        try {
          await this.send({ type: 'unsubscribe_events', subscription: id });
        } catch {
          /* best-effort; the handler is already gone locally */
        }
      },
    };
  }

  onReady(cb: () => void): void {
    this.readyCallbacks.add(cb);
    if (this.authenticated) {
      try {
        cb();
      } catch (e) {
        this.log(`onReady callback threw: ${errMsg(e)}`);
      }
    }
  }

  ready(): boolean {
    return this.authenticated;
  }

  lastError(): string | null {
    return this.lastErr;
  }

  reconnect(): void {
    // Terminate (not close) so 'close' fires promptly → handleClose clears the
    // eventHandlers + pending map, then scheduleReconnect + onReady re-subscribe.
    // This is how the data layer sheds stale subscriptions on a wedge or a
    // network-identity change without leaking handlers on a still-open socket.
    if (this.stopped) return;
    const ws = this.ws;
    if (!ws) return;
    this.log('forcing WS reconnect');
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  }

  stop(): void {
    this.clearStableTimer(); // else a pending reset fires after shutdown
    this.stopped = true;
    this.started = false;
    this.authenticated = false;
    this.clearAuthTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('HA WS client stopped'));
    }
    this.pending.clear();
    for (const w of this.readyWaiters) w.reject(new Error('HA WS client stopped'));
    this.readyWaiters.clear();
    this.eventHandlers.clear();
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        // `close()` on a socket still CONNECTING makes ws emit 'error'
        // ("WebSocket was closed before the connection was established"), and
        // removeAllListeners() has just stripped the handler for it. An 'error'
        // event with NO listener is re-thrown by EventEmitter as an UNCAUGHT
        // exception on a later tick — outside this try, which is why the
        // surrounding catch never saw it. Shutting down while a reconnect was
        // mid-handshake therefore crashed the process: exactly the flapping-Core
        // case this client exists to survive. Keep a no-op listener across the
        // close so the event is absorbed.
        this.ws.on('error', () => {});
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }

  /* ─── internals ─────────────────────────────────────────────────────── */

  private connect(): void {
    if (this.stopped) return;
    this.authenticated = false;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      this.lastErr = errMsg(e);
      this.log(`failed to open ${this.url}: ${this.lastErr}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    // If the socket opens but auth_ok never arrives (or it never opens at all),
    // don't wedge forever — force it closed so the normal reconnect kicks in.
    //
    // THE TIMEOUT IS THE CAUSE (v0.80.1). terminate() on a socket still
    // CONNECTING aborts the upgrade, and ws emits that abort as an 'error'
    // ("WebSocket was closed before the connection was established") on a
    // later tick, which overwrote the timeout as this socket's last failure.
    // The handler below leaves it alone once the timer has fired. An upgrade
    // that never answered is named apart from an auth that never finished:
    // it is the HTTP side (Core, or the Supervisor's proxy to it) that did
    // not answer, and calling it auth would point at the token.
    let timedOut = false;
    this.clearAuthTimer();
    this.authTimer = setTimeout(() => {
      if (!this.authenticated && this.ws === ws) {
        timedOut = true;
        this.lastErr = ws.readyState === WebSocket.CONNECTING ? 'upgrade handshake timeout' : 'auth handshake timeout';
        this.log(`${this.lastErr} — terminating socket`);
        try { ws.terminate(); } catch { /* ignore */ }
      }
    }, this.authTimeoutMs);
    ws.on('open', () => {
      this.log(`connected to ${this.url}; awaiting auth`);
    });
    ws.on('message', (data: WebSocket.RawData) => this.handleMessage(data));
    ws.on('pong', () => {
      this.pongReceived = true;
    });
    ws.on('error', (err: Error) => {
      if (!timedOut) this.lastErr = errMsg(err);
      this.log(`ws error: ${errMsg(err)}`);
      // A 'close' event follows; reconnect is scheduled there to avoid double-scheduling.
    });
    ws.on('close', (code: number) => this.handleClose(code));
  }

  /** THE persistent message router — attached once per socket. */
  private handleMessage(raw: WebSocket.RawData): void {
    let msg: HaMessage;
    try {
      msg = JSON.parse(raw.toString()) as HaMessage;
    } catch {
      return; // ignore non-JSON frames
    }
    switch (msg.type) {
      case 'auth_required':
        this.sendAuth();
        return;
      case 'auth_ok':
        this.handleAuthOk();
        return;
      case 'auth_invalid':
        this.handleAuthInvalid(msg);
        return;
      case 'result':
        this.handleResult(msg);
        return;
      case 'event':
        this.handleEvent(msg);
        return;
      case 'pong':
        // HA application-level pong; liveness uses WS-frame ping/pong instead.
        return;
      default:
        return;
    }
  }

  private sendAuth(): void {
    if (!this.ws || !this.configured()) return;
    try {
      const token = this.socketAddress != null ? SOCKET_ACCESS_TOKEN : this.token;
      this.ws.send(JSON.stringify({ type: 'auth', access_token: token }));
    } catch (e) {
      this.log(`failed to send auth: ${errMsg(e)}`);
    }
  }

  private handleAuthOk(): void {
    this.clearAuthTimer();
    this.authenticated = true;
    // BACKOFF RESET IS DEFERRED (v0.26, assessment fix). Resetting the attempt
    // counter here meant "we authenticated once" counted as recovery — so a
    // Core that accepts the socket and drops it seconds later (exactly what a
    // restarting / reloading HA does) was rejoined at ~1 s spacing forever,
    // each cycle costing two registry dumps, 39 stats subscriptions and a
    // 272-entity subscribe against a machine already struggling. The reset now
    // requires the connection to SURVIVE — see stableTimer below.
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      if (this.authenticated) this.reconnectAttempts = 0;
    }, STABLE_AFTER_MS);
    this.stableTimer.unref?.();
    this.lastErr = null;
    this.log('authenticated with HA Core WebSocket');
    this.startHeartbeat();
    // Release everyone waiting on the first authentication.
    const waiters = this.readyWaiters;
    this.readyWaiters = new Set();
    for (const w of waiters) w.resolve();
    // Notify re-subscribe hooks (subscriptions from a prior connection are dead).
    for (const cb of this.readyCallbacks) {
      try {
        cb();
      } catch (e) {
        this.log(`onReady callback threw: ${errMsg(e)}`);
      }
    }
  }

  private handleAuthInvalid(msg: HaMessage): void {
    this.lastErr = `auth_invalid: ${msg.message ? String(msg.message) : 'token rejected'}`;
    this.log(this.lastErr);
    // Let the socket close and back off; a rotated token may authenticate next time.
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  private handleResult(msg: HaMessage): void {
    if (typeof msg.id !== 'number') return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(msg.id);
    p.onAnswer?.();
    if (msg.success === false) {
      const err = msg.error;
      p.reject(new Error(`HA WS error (${err?.code ?? 'unknown'}): ${err?.message ?? JSON.stringify(msg.error)}`));
    } else {
      p.resolve(msg.result);
    }
  }

  private handleEvent(msg: HaMessage): void {
    if (typeof msg.id !== 'number') return;
    const cb = this.eventHandlers.get(msg.id);
    if (!cb) return;
    try {
      cb(msg);
    } catch (e) {
      this.log(`event handler for id ${msg.id} threw: ${errMsg(e)}`);
    }
  }

  private handleClose(code?: number): void {
    this.clearAuthTimer();
    // A close before STABLE_AFTER_MS means this connection never counted as a
    // recovery — the backoff keeps growing across the flap (v0.26).
    this.clearStableTimer();
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws = null;
    }
    this.authenticated = false;
    this.stopHeartbeat();
    // Fail everything in flight — the connection that owned those ids is gone.
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('HA WS connection closed'));
    }
    this.pending.clear();
    // Subscription ids are per-connection; drop the handlers. onReady() fires on
    // the next auth so callers can re-establish subscriptions (v0.2).
    this.eventHandlers.clear();
    if (this.stopped) return;
    this.log(`connection closed${code != null ? ` (code ${code})` : ''}; reconnecting`);
    this.scheduleReconnect();
  }

  private clearStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const base = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** this.reconnectAttempts);
    const jitter = base * 0.2 * (Math.random() * 2 - 1);
    const delay = Math.max(BASE_BACKOFF_MS, Math.round(base + jitter));
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pongReceived = true;
    this.heartbeatTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws) return;
      if (!this.pongReceived) {
        // No pong since the last tick — the session is wedged. Terminate hard
        // (skips the TCP close handshake) so 'close' fires and we reconnect.
        this.log('heartbeat timeout — terminating wedged socket');
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        return;
      }
      this.pongReceived = false;
      try {
        ws.ping();
      } catch {
        /* ignore */
      }
    }, HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /** Resolve once authenticated; rejects on timeout / unconfigured / stopped. */
  private waitReady(timeoutMs: number): Promise<void> {
    if (this.authenticated) return Promise.resolve();
    if (!this.configured()) {
      return Promise.reject(new Error(`HA WS client not configured (${this.socketOffered ? 'ha_ws_url does not name the host supervisor' : 'no Supervisor socket or token'})`));
    }
    if (this.stopped) return Promise.reject(new Error('HA WS client stopped'));
    if (!this.started) this.start();
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const entry: ReadyWaiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      timer = setTimeout(() => {
        this.readyWaiters.delete(entry);
        reject(new Error(`HA WS not ready (${notReadyCause(this.lastErr, this.ws?.readyState === WebSocket.OPEN)})`));
      }, timeoutMs);
      this.readyWaiters.add(entry);
    });
  }

  /**
   * Release a subscribe given up on at its reply timeout (v0.79.7), and a
   * command that registers a subscription once it answers or times out
   * (v0.79.8, sendSubscription). Home
   * Assistant handles one connection's commands in the order they arrive and
   * has no command to cancel one, and its subscribe handlers register the
   * subscription while they handle the command (websocket_api
   * `connection.async_handle`, which starts an `async_response` handler
   * eagerly; `handle_subscribe_events`; the zwave_js `subscribe_*` handlers
   * in `api.py`, which do not suspend before registering). A subscribe it
   * reaches after the timeout therefore still registers, under an id no
   * handle holds, for the life of the connection. The release goes on the
   * socket the subscribe went out on, which puts it after the subscribe:
   * Home Assistant answers `not_found` when that one failed. Events it sends
   * under the id before the release lands reach no handler, as subscribe()
   * drops the handler with the rejection. A socket that has closed or is
   * closing needs none: Home Assistant drops a closed connection's
   * subscriptions (`async_handle_close`). Nothing waits for the answer.
   *
   * The socket is the client's current one: a close rejects every command in
   * flight and clears its timer (handleClose, stop) before another socket is
   * opened, and dispatch() sends only on an open, authenticated socket, so
   * one closing when the timer runs gets nothing. dispatch() takes the next
   * id as it sends, so ids still leave in increasing order.
   */
  private releaseUnanswered(subscription: number): void {
    this.dispatch(this.nextId++, { type: 'unsubscribe_events', subscription }, DEFAULT_TIMEOUT_MS).catch(() => {});
  }

  /** `onReplyTimeout` runs when the reply bound passes, in the same turn as
   *  the rejection, so before its caller hears of it; only subscribe() and
   *  sendSubscription() pass one, so a command send() gives up on is followed
   *  by nothing. `onAnswer` runs as the answer arrives, before the caller
   *  hears it (sendSubscription, v0.79.8); a close runs neither. */
  private dispatch<T>(
    id: number,
    cmd: Record<string, unknown>,
    timeoutMs: number,
    onReplyTimeout?: () => void,
    onAnswer?: () => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN || !this.authenticated) {
        reject(new Error('HA WS not open'));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`HA WS timeout (id ${id}, ${String(cmd.type)})`));
        onReplyTimeout?.();
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v: unknown) => resolve(v as T),
        reject,
        timer,
        onAnswer,
      });
      try {
        ws.send(JSON.stringify({ id, ...cmd }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }
}

/** Construct an HA Core WebSocket client. Call `start()` before `send()`. */
export function createHaWsClient(opts: HaWsClientOptions = {}): HaWsClient {
  return new HaWebSocketClient(opts);
}
