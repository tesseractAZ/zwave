/**
 * Runtime configuration for the Z-Wave TUI add-on.
 *
 * This object is the env-bridge: the s6 `run` script translates every HA
 * add-on option into a plain environment variable and exec's the Node server,
 * which reads them here. Nothing in this file talks to HA directly — it only
 * normalizes env into typed knobs the rest of the server consumes.
 *
 * Unlike ecoflow-panel there is NO `dotenv` import: under HA the environment
 * is already populated by the run script, and dotenv is deliberately not a
 * dependency of this add-on. For bare-metal dev, export the vars yourself.
 *
 * Bind hosts default to `::` so Fastify (and the telnet server) listen
 * dual-stack. Node does NOT set IPV6_V6ONLY, so one `::` socket accepts both
 * IPv4 and IPv6. Binding only `0.0.0.0` silently breaks clients that resolve
 * a hostname to its IPv6 address (macOS does this by default for `.local`) —
 * they reach the host's IPv6 stack with no listener and get a TCP RST.
 *
 * Boolean knobs follow the run script's NUMERIC convention: it exports `1` /
 * `0` (never the strings `true` / `false`), so the tests below compare
 * against `'1'` / `'0'` accordingly. Keep the two in lock-step — flipping one
 * without the other makes the knob dead.
 */

import { parseUsers } from './auth/loginPolicy';

const signalDisplay: 'margin' | 'dbm' =
  process.env.SIGNAL_DISPLAY === 'dbm' ? 'dbm' : 'margin';

/** An integer option's env value, clamped to the schema's range; a missing or
 *  non-numeric value is the default, never NaN (v0.75.4). */
export function intEnv(raw: string | undefined, dflt: number, min: number, max: number): number {
  const n = raw == null || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dflt;
}

export const config = {
  /** HA-Ingress HTTP + xterm.js /console port (matches config.yaml ingress_port). */
  port: Number(process.env.PORT ?? 8788),
  /** Dual-stack bind (see file header). Overridden to `::` by the run script. */
  host: process.env.HOST ?? '::',

  /**
   * HA Core WebSocket endpoint the data layer speaks to. The default names the
   * Supervisor, which is reached over its Unix socket where it offers one
   * (`supervisorSocket`, v0.80.4); any other address gets `supervisorToken`.
   *
   * ★ This used to suggest overriding it to `ws://core-zwave-js:3000` "to talk
   *   to the zwave-js driver server directly (phase 2)". That advice was both
   *   stale and broken: the driver socket arrived in v0.13 as a SEPARATE,
   *   strictly read-only client (`driverWsUrl` below), and pointing this URL at
   *   the driver cannot work — the data layer speaks HA's `zwave_js/*`
   *   commands, which zwave-js-server does not serve.
   */
  // `||`, not `??`. The `ha_ws_url` option's schema is `str?` — CLEARABLE in
  // the HA UI — and the run script exports a cleared value as the EMPTY STRING,
  // which `??` happily accepts. Clearing the field to "get the default back" instead
  // produced `haWsUrl: ''`, and the WS client then tried to connect to nothing.
  haWsUrl:
    process.env.HA_WS_URL ||
    (process.env.NODE_ENV !== 'production' ? process.env.DEV_HA_WS_URL : undefined) ||
    'ws://supervisor/core/websocket',
  /**
   * The Supervisor's Unix socket, set by a Supervisor that offers one (v0.80.4;
   * seen from 2026.11). It is the way to Home Assistant, for the WebSocket and
   * for the published states alike: the socket identifies the add-on, and no
   * token is sent on it. Null where there is none. Never a fallback pair: with
   * a socket set, a failing socket is an error to retry, not a reason to go
   * back to the token.
   */
  supervisorSocket: process.env.SUPERVISOR_SOCKET || null,
  /**
   * The Supervisor's TCP token. The add-on asks for none (`supervisor_api_tcp:
   * false` in config.yaml, v0.80.5); a Supervisor that does not know that key
   * issues it all the same. Used only where there is no `supervisorSocket`, and
   * for a `haWsUrl` that is not the Supervisor's. With no socket either (bare
   * dev), the WS client no-ops rather than crashing.
   */
  supervisorToken: process.env.SUPERVISOR_TOKEN,

  /**
   * Optional override of the zwave_js config-entry id. Empty/absent = the
   * data layer auto-discovers it via `config_entries/get` (domain zwave_js).
   */
  entryId: process.env.ZWAVE_ENTRY_ID || null,

  /** ms between live render refreshes / cheap network_status roster polls. */
  refreshMs: Number(process.env.REFRESH_INTERVAL_MS ?? 2000),
  /** ms between EXPENSIVE route / controller-statistics polls (off the 1Hz tick). */
  routePollMs: Number(process.env.ROUTE_POLL_INTERVAL_MS ?? 10000),

  /** Default signal unit: SNR-margin over the live noise floor vs raw dBm. */
  signalDisplay,

  /** Add-on log verbosity (bashio's ladder). Consumed by `createLogger`. */
  logLevel: process.env.LOG_LEVEL ?? 'info',
  /**
   * Persistent RSSI/RTT sparkline history (atomic JSON ring on /data). The run
   * script exports `HISTORY_PATH=/data/history.json`; absent (bare dev) → null,
   * i.e. in-memory only. `historyFlushMs` is the flush cadence (also flushed on
   * shutdown).
   */
  historyPath: process.env.HISTORY_PATH || null,
  // 30 s → 120 s in v0.26. THE DEFAULT LIVES HERE, not in zwaveData: index.ts
  // passes this value as `opts.historyFlushMs`, and zwaveData reads
  // `opts.historyFlushMs ?? env ?? default` — so opts ALWAYS wins and the
  // constructor's default is unreachable in production. Raising it there alone
  // would have left the SD-wear fix inert on the only host that matters.
  historyFlushMs: Number(process.env.HISTORY_FLUSH_MS ?? 120_000),
  /**
   * Persistent per-node EVIDENCE store (M2 — the symptom engine's time series;
   * atomic JSON ring on /data). The run script exports
   * `EVIDENCE_PATH=/data/evidence.json`; absent (bare dev) → null (in-memory).
   * Flush is dirty-flagged; 15 min bounds crash loss without grinding SD cards.
   */
  evidencePath: process.env.EVIDENCE_PATH || null,
  // 5 min → 15 min in v0.26 — same precedence trap as historyFlushMs above.
  evidenceFlushMs: Number(process.env.EVIDENCE_FLUSH_MS ?? 900_000),
  /**
   * READ-ONLY zwave-js driver WS (v0.13 — DESIGN §2.1): background RSSI,
   * lastSeen, capability flags. Empty/absent ⇒ disabled (bare dev runs
   * without it; the add-on exports it from the driver_ws_url option).
   */
  driverWsUrl: process.env.DRIVER_WS_URL || null,
  /** Persistent BASELINES store (M3 — the symptom engine's learned normals).
   *  Exported as BASELINES_PATH=/data/baselines.json; absent → in-memory. */
  baselinesPath: process.env.BASELINES_PATH || null,
  /** Persistent OUTCOMES ledger (M5 — learned action efficacy vs the no-action
   *  arm). Exported as OUTCOMES_PATH=/data/outcomes.json; absent → in-memory. */
  outcomesPath: process.env.OUTCOMES_PATH || null,
  /** The owner's pause on every autonomous write (v0.72.0). Exported as
   *  AUTONOMY_PATH=/data/autonomy.json; absent → a TUI pause lasts until restart. */
  autonomyPath: process.env.AUTONOMY_PATH || null,
  /** The refresh trial (v0.75.0, DESIGN §3.5): the owner's switch, and its
   *  store (TRIAL_PATH=/data/refresh_trial.json; absent → in-memory only, which
   *  the trial treats as nothing to lose). Off unless the run script exports 1. */
  refreshTrial: {
    enabled: process.env.REFRESH_TRIAL_ENABLED === '1',
    path: process.env.TRIAL_PATH || null,
  },
  /** The durable log archive (v0.75.4, logArchive.ts): the add-on's own log and
   *  the driver's log stream in daily files under LOG_ARCHIVE_DIR (the run
   *  script exports /config/logs). Absent dir or 0 days ⇒ off. */
  logArchive: {
    dir: process.env.LOG_ARCHIVE_DIR || null,
    days: intEnv(process.env.LOG_ARCHIVE_DAYS, 0, 0, 60),
    maxBytes: intEnv(process.env.LOG_ARCHIVE_MAX_MB, 200, 10, 2000) * 1024 * 1024,
    driver: process.env.LOG_ARCHIVE_DRIVER !== '0',
    /** The backup hold file (v0.76.0, logArchive.ts BACKUPS); absent = never held. */
    holdPath: process.env.LOG_ARCHIVE_HOLD || null,
  },
  /** Build stamp promoted from the Docker ARG (reported by /api/version). */
  version: process.env.BUILD_VERSION ?? '0.1.0',

  /**
   * SSH control-room TUI (:2324; telnet until v0.76.1). Same dual-stack `::`
   * rationale as the HTTP bind. Gated by `ssh_enabled`; the run script exports
   * `1` / `0`. The host key lives in /data so it survives updates.
   */
  ssh: {
    enabled: process.env.SSH_ENABLED !== '0',
    host: process.env.SSH_HOST ?? '::',
    port: Number(process.env.SSH_PORT ?? 2324),
    hostKeyPath: process.env.SSH_HOST_KEY ?? '/data/ssh_host_ed25519_key',
  },

  /**
   * Master gate for mutating actions (heal / rebuild / re-interview / remove).
   * Defaults OFF: v0.1 is a pure read-only monitor. Run script exports `1`/`0`.
   */
  writeActions: process.env.WRITE_ACTIONS_ENABLED === '1',
  autoPing: {
    enabled: process.env.AUTO_PING_ENABLED === '1',
    afterMs: Number(process.env.AUTO_PING_AFTER_MS ?? 10 * 60_000),
    maxAttempts: Number(process.env.AUTO_PING_MAX_ATTEMPTS ?? 3),
    staleMs: Number(process.env.AUTO_PING_STALE_MS ?? 120 * 60_000),
  },

  /**
   * TUI login gate. Direct LAN access (telnet :2324, or :8788 hit directly)
   * requires a configured user when `enabled`. Access via the HA sidebar is
   * already HA-authenticated, so it skips the gate unless `requireOnIngress`.
   * `users` arrives as a JSON array string the run script lifts from
   * /data/options.json. Passwords may be plaintext or `scrypt:<salt>:<hash>`.
   */
  auth: {
    enabled: process.env.AUTH_ENABLED === '1',
    requireOnIngress: process.env.AUTH_REQUIRE_ON_INGRESS === '1',
    users: parseUsers(process.env.ZWAVE_USERS),
    maxAttempts: Number(process.env.AUTH_MAX_ATTEMPTS ?? 3),
    idleLockMin: Number(process.env.AUTH_IDLE_LOCK_MIN ?? 0),
  },
};

export type Config = typeof config;
