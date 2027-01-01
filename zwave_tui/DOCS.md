# Z-Wave TUI — Complete System & Engine Reference

This is the definitive technical reference for the **Z-Wave TUI** Home Assistant add-on: an SSH/xterm control-room TUI plus a learned remediation engine for a Z-Wave JS mesh — advisory in all but two narrow, opt-in cases (auto-ping, §11.12, and the refresh trial, §11.14). It documents **every** feature and engine — what each does, its inputs, the exact algorithm and math it computes, how data traces through the pipeline to it and where its output goes, the screens and endpoints it produces, the configuration knobs that tune it, and its edge-case guards.

The add-on is a Node/TypeScript server (`server/`) that talks to Home Assistant's Z-Wave JS integration over the HA Core WebSocket (the node roster, live statistics, and — gated behind a typed CONFIRM — mutating actions: mesh maintenance plus, as of v0.23, operator device control + config writes) and, read-only, to the Z-Wave JS **driver** WebSocket (the real background-RSSI noise floor and capability flags that HA does not expose). It persists a per-node evidence time-series on `/data`, learns each node's "normal", detects mesh symptoms, turns them into grounded recommendations, and learns which of those actually help — surfaced across nine terminal screens over an SSH server (`:2324`; telnet until v0.76.1) and an xterm.js `/console` (HA ingress, `:8788`). **Every operator action that sends to the mesh, except the one-key ping shortcut (`p`), must be armed by typing CONFIRM**, whether it starts from the Actions Menu or a shortcut key (`Z` on ENGINE, which only pauses automatic writes and sends nothing, needs none). The engine itself sends without a key press in two cases only: **auto-ping** (§11.12), a liveness/remediation probe, and the **refresh trial** (§11.14), a pre-registered experiment that sends one `refresh values` to a randomly chosen half of eligible `rtt-degraded` episodes. Both are opt-in and off by default, both need `write_actions_enabled`, the trial decides only while auto-ping runs unsuppressed, and neither reads the planner. Everything else the engine produces is a recommendation a person must confirm.

> Every constant, threshold, formula, path, and config key below was written directly from the source. Where a value is a tunable default, that is noted. The engine's design rationale lives in `DESIGN.md` and its Z-Wave protocol research (with citations) in `RESEARCH.md`; for the install quick-start and option list, see `README.md` and the **Configuration, Deployment, Security & Operations** chapter.


## Table of Contents

1. [System Architecture & Data Flow](#1-system-architecture--data-flow)
2. [Z-Wave JS Integration & the Reliability Signal](#2-z-wave-js-integration--the-reliability-signal)
3. [The Control-Room TUI: Screens, Navigation & Rendering](#3-the-control-room-tui-screens-navigation--rendering)
4. [Node Health Scoring](#4-node-health-scoring)
5. [The Evidence Store (M2)](#5-the-evidence-store-m2)
6. [Read-Only Driver-WS Evidence Client (v0.13) & the S2 Resync Watch (v0.26)](#6-read-only-driver-ws-evidence-client-v013)
7. [Baselines & Symptom Detectors (M3)](#7-baselines--symptom-detectors-m3)
8. [The Remediation Planner (M4)](#8-the-remediation-planner-m4)
9. [The Outcome-Learning Loop (M5)](#9-the-outcome-learning-loop-m5)
10. [The Interference Watch (M6)](#10-the-interference-watch-m6)
11. [Write Actions, Type-CONFIRM Safety & Authentication](#11-write-actions-type-confirm-safety--authentication)
12. [Configuration, Deployment, Security & Operations](#12-configuration-deployment-security--operations)


---

## 1. System Architecture & Data Flow

The Z-Wave TUI add-on is a single Node/TypeScript process (`server/src/index.ts` →
`main()`) that turns Home Assistant's `zwave_js/*` WebSocket surface into a live,
keyboard-driven control-room dashboard — served two ways from one shared data
cache — with a learned remediation engine (advisory in all but two opt-in cases: auto-ping, §11.12, and the refresh trial, §11.14) bolted onto the same
evidence pipeline. This chapter traces every byte from the two upstream
WebSocket surfaces down to a rendered ANSI frame, and back up through the single
authenticated path that any mutating action must ride.

The whole shape, after the `index.ts` file header:

```
   HA Core WS client  ──▶  zwaveData (roster/discovery)  ──▶  TuiDataProvider
                                                              │
                         ┌────────────────────────────────────┤
                         ▼                                    ▼
                  SSH server (:2324)             xterm.js /console (:8788, ingress)
```

One `zwaveData` layer owns the upstream subscriptions and evidence; one shared
`TuiDataProvider` holds the render caches; **both** transports open their own
`TuiSession` over that single provider. Everything the render loop reads is a
cheap accessor over state already held — the expensive Z-Wave polling and
engine recompute happen on the data layer's own timers, never inside `draw()`.
Some accessors still fold held state inside the frame that asks, among them
the M6 `interference()` view (memoised for 10 s and until the next engine
tick: the first frame that asks for it once the memo is 10 s old, or once a tick
has run since it was built, recomputes it, folding every node's coarse buckets
inside that `draw()`), TOPOLOGY's route-stability panel (`routeStability()`
sums each end node's coarse buckets on every frame) and `engineStatus()`, which
reads every end node's learned normals and scans its fine ring on every frame
that asks: REMEDY's empty state, and, for whether a detector pass has run
(v0.82.0), ENGINE with an empty ledger, INTERFERENCE with no degradation and
CONTROLLER's mesh block with none.

### 1.1 The seven-stage bootstrap

`main()` wires the process in a fixed order, each stage depending on the one
before it (source: `main()` in `server/src/index.ts`). The durable log archive
(§12.9) is created earlier, at module load and ahead of the logger, so the boot
sequence is archived too:

| # | Stage | Constructor | What it establishes |
| --- | --- | --- | --- |
| 1 | HA Core WS client | `createHaWsClient` | The single authenticated WebSocket to HA Core, over the Supervisor's Unix socket (§12.3.2). `client.start()` begins connecting; a **no-op** in dev, unless the `DEV_HA_*` variables name a Home Assistant (§12.4). |
| 2 | Z-Wave data layer | `createZwaveData` | Entry-id auto-discovery, registry join, `network_status` roster poll, live statistics subscriptions, the evidence store, and the M3–M6 engine. `zwaveData.start()` kicks the timers. |
| 3 | Source bridge | `buildZwaveDataSource` (`telnet/dataProvider.ts`) | Adapts `ZwaveData` → the `ZwaveDataSource` interface the provider consumes (`snapshot`, `controller`, `events`, `history`, `symptoms`, `engineStatus`, `efficacyFor`, `interference`, …). Extracted from an object literal in `index.ts` in v0.34 so the one bridge production uses is covered by tests. |
| 4 | Shared data provider | `createTuiDataProvider` | The per-frame render cache both transports read; owns the fast `refreshMs` recompute timer. Returns `{ provider, stop }`. |
| 4b | Action runner | `createActionRunner` | The mutating-action chokepoint (mesh maintenance: ping / refresh / re-interview / heal / rebuild / remove; **plus v0.23 operator device control + config writes: `controlEntity` / `setConfigParam`**), gated by `config.writeActions`; maintenance outcomes fold into the M5 ledger via `onOutcome` — device-control/config ops run `learn=false` and never do. |
| 4c | Auto-ping | `startAutoPing` | The engine's autonomous probes (§11.12), started only when both `auto_ping_enabled` and `write_actions_enabled` are on (with only the first on, a warning is logged and nothing starts). The dead-node ladder rides the runner's learning `ping`; the liveness sweep and verification probes ride non-learning verbs (v0.38.1) — since v0.71.0 the routed read `routedRead(n, 'probe')` wherever the node has a switch/light value, with the NoOp `probe` as the fallback. It also reads two v0.65.0 driver-side readings: the controller receiver-off accessor (`controllerRfOffSince`), which suppresses every lane, and the driver-reconnect stamp (`driverReconnectedAt`), so a driver restart's mesh-wide ping is never credited to a node as self-proven. |
| 4d | Refresh trial | `createRefreshTrial` | The pre-registered experiment (§11.14), created even when off so its record shows on ENGINE. When enabled it is handed one guarded function, never the runner: `refreshValues(n, 'trial')`, refused while the HA socket is not authenticated, automatic writes are paused or the node is not Alive. `attachRefreshTrial` gives it to the data layer, whose evidence tick runs its decisions — only with `write_actions_enabled` on and auto-ping running unsuppressed. |
| 5 | Auth | `createAuth` + `createAuthPolicy` | CORS/ws-origin allow-list and the login gate (SSH logins, direct non-Ingress console connections and, with `auth_require_on_ingress` on, sidebar sessions). Ingress trust is then pinned to the Supervisor's real address (`pinSupervisorAddress`) before Fastify binds. |
| 6 | HTTP + ingress console | `Fastify` + `registerWsConsole` | The `/console` xterm.js page, `/console/ws` transport, `/`, `/api/version`, `/api/health`. `/api/health` returns 200 only when the HA socket is authenticated **and** the roster is loaded **and** the provider reports no error; its body carries `ok`, `ready`, `nodes`, `haReady`, `lastUpdated`, `lastStatsUpdated`, `error` (the roster's), and — from v0.35 — `haError`, the HA socket's **own** last failure. The two are distinct and the second was previously unreachable: an auth rejection or a refused connect leaves the data layer with nothing to report but "not ready", so the only line naming the actual cause was the one the endpoint did not print. From v0.57.0 the body also carries the engine's conclusions — `degraded`, `degradedReason` and an `engine` object mirroring every published entity (§12.11) — while the HTTP code still tracks `ok` alone. From v0.79.5 `conclusionsReady` says whether they are judged yet: until the first roster and the engine's first tick, while Home Assistant is sent nothing either, it is `false`, `degraded` is `null`, `degradedReason` reads `not judged yet — waiting for the first roster and engine tick` (`not judged yet — waiting for the engine's first tick` once the roster is in, v0.82.0) and `engine` is empty. |
| 7 | SSH transport | `startSshServer` | The SSH TUI on `:2324` (`ssh2` behind a `node:net` listener, §1.5), on by default; `ssh_enabled: false` turns it off (then `/console` only). |
| 7b | Home Assistant states | `startHaStates` | Publishes the engine's conclusions as six HA entities (`binary_sensor.zwave_tui_degraded` plus five sensors) every 30 s, after Fastify binds (§12.11); a no-op without the Supervisor's Unix socket (§12.3.2). |

Stages 1–4 are the data spine; 4b–7b are consumers of it. Note that stage 4
(`provider`) and stage 2 (`zwaveData`) have **independent lifecycles**: whoever
built the provider calls `stopProvider()`, but the underlying data layer is
stopped separately by its owner (`zwaveData.stop()`), which matters for the
shutdown ordering in §1.6.

### 1.2 The two WebSocket surfaces — and why there are two

The add-on talks to two distinct WebSocket servers with deliberately asymmetric
trust. This is the single most important architectural decision in the system.

```
   HA Core WS (zwave_js/*)                 driver WS (ws://core-zwave-js:3000)
   AUTHENTICATED, read + write             UNAUTHENTICATED, strictly read-only
            │                                        │
            └──────────────────┬──────────────────────┘
                          zwaveData.ts
```

**Surface A — HA Core WS** (`server/src/ha/haWsClient.ts`). The single persistent
socket the whole add-on reaches Home Assistant through (how it gets in: §12.3.2). It is used
because `zwave_js/*` exposes live push subscriptions (`subscribe_node_statistics`,
`subscribe_controller_statistics`, `subscribe_events`) that the REST API cannot
deliver. Two mechanisms share one socket:

- `send(cmd, timeoutMs)` — request/response. Auto-increments a message id, writes
  `{id, ...cmd}`, resolves on the first matching `{type:'result', id}` frame. It
  cannot see `{type:'event'}` pushes.
- `subscribe(cmd, onEvent)` — allocates an id, registers an event handler in
  `eventHandlers`, then sends the subscribe command under that id. The persistent
  router `handleMessage` demultiplexes every inbound frame: `result` → the pending
  map, `event` → the handler map. Handler registration happens **before** the send
  so no early push is dropped between the result and the first event.

**A subscribe answered after the reply timeout (v0.79.7).** Home Assistant
handles one connection's commands in the order they arrive and has no command to
cancel one, and every subscribe the add-on sends (`subscribe_events` and the
zwave_js `subscribe_*` commands) registers while Home Assistant handles it
(websocket_api `connection.async_handle` calls each command's handler as its
frame comes, and `decorators.async_response` starts an async one as an eager
task; zwave_js `api.py`, whose handlers register before they first suspend). A
subscribe the client has given up on at its 10 s bound therefore still
registers when Home Assistant reaches it. In the turn that bound passes, before
the caller hears of the timeout, the client sends `unsubscribe_events` for its
id on the same socket, which Home Assistant reaches after the subscribe and
answers `not_found` when the subscribe failed. Events sent under that id before
the release lands reach no handler, since the handler goes with the rejection.
A socket that has closed, or is closing when the bound passes, gets no release
and needs none: Home Assistant drops a closed connection's subscriptions.
Through v0.79.6 such a subscription stayed live for the life of the socket with
no handle anywhere: a node's statistics or status listener (in v0.79.6 beside
the one the 60 s retry then made, §2.5), a second controller feed beside the
next rebuild's, a `state_changed` feed of the whole house, or a
`zwave_js_notification` feed. A subscribe the client rejects now
ends on Home Assistant's side too, once the release lands. Only subscribes, and
the commands `sendSubscription()` sends (below), are released: a command `send()`
gives up on is followed by nothing, and the action runner reads its timeout as an
unknown outcome (§11.2).

**Commands that register a subscription (v0.79.8).** Two of the action runner's
commands are subscriptions on Home Assistant's side: zwave_js `refresh_node_info`
(a re-interview) and `remove_failed_node` set `connection.subscriptions[msg id]`
and attach their listeners (the node's interview events; the controller's `node
removed`) before they await the driver, and nothing removes the entry when they
answer: an error answer only drops the listeners (`async_handle_failed_command`,
Home Assistant 2026.11.2). Sent through `send()`, each left a subscription on the
connection for its life, and a re-interview's listeners forwarded every later
interview of the node under an id no handler holds. `sendSubscription(cmd,
timeouts)` sends them as `send()` does, with the same answer, error and `HA WS
timeout` rejection, and releases the id with `unsubscribe_events` on the socket it
went out on: once any answer arrives, or at the reply timeout while the driver may
still be working (zwave-js-server-python's listener removals are idempotent, so a
release after an error answer is safe). A socket that closes first needs none.

**The socket wait names its cause (v0.80.1).** A command or subscribe first
waits for an authenticated socket (`readyMs`, 10 s by default), and a wait that
runs out rejects with `HA WS not ready (<cause>)`, the line the roster refresh
logs as `refresh failed: …`. A socket that is open has passed the upgrade and
waits for `auth_ok`: the cause is `auth timeout`, or `last error: auth_invalid:
…` when a refused login is the last failure recorded; a refusal or connect
failure recorded before that socket opened is stale and is not named.
Otherwise the cause is the socket's last recorded failure: `Core unreachable:
HTTP 502` when the upgrade was refused with a 5xx status (on the reference
install, through each Home Assistant Core restart); `upgrade refused: HTTP
401` for any other status; `auth timeout` when the 15 s handshake timer fired
on an open socket; `last error: upgrade handshake timeout` when it fired
before the upgrade was answered, so Core or the Supervisor's proxy to it never
answered; `last error: <message>` for any other failure (a refused connection,
`auth_invalid: …`); and `not connected` when nothing is recorded. The abort
`ws` reports after the timer cuts off an unanswered upgrade (`WebSocket was
closed before the connection was established`) is logged and does not replace
the timeout as the cause. Until v0.80.1 every such rejection said `auth
timeout`, which pointed at the token while Core was down. Every form keeps the
`HA WS not ready` prefix the action runner reads as
"provably not sent" (`zwaveActions.NOT_SENT`).

This surface carries everything that is source-of-truth or state-changing: the
`network_status` roster, the device/entity registries, the live node & controller
statistics, the `state_changed` activity feed, **and every mutating action** (via
`zwaveActions` / the `ActionRunner`). All RF-transmitting or mesh-mutating commands
ride this authenticated socket, and only this one.

**Surface B — the read-only driver WS** (`server/src/zwave/driverWsClient.ts`,
shipped v0.13, DESIGN §2.1). Connects to the zwave-js-server the official Z-Wave JS
add-on runs on the HA internal network (`driver_ws_url`, default
`ws://core-zwave-js:3000`). It exists because HA's WS boundary **strips the
diagnostics the engine needs** (RESEARCH §3.2/§3.3): per-channel background RSSI
(the real noise floor — the only path to true SNR margin and interference
detection), node `lastSeen`, and the `isListening`/FLiRS capability flags. HA
alone makes interference monitoring impossible, so the driver WS is a strict
diagnostic superset — but it is unauthenticated, so it is treated as privileged
and locked down hard:

```
DRIVER_WS_ALLOWLIST = Object.freeze([
  'set_api_schema', 'start_listening',          // state dump
  'start_listening_logs', 'stop_listening_logs' // v0.26 log stream (read-only)
])
DRIVER_SCHEMA_MIN = 32   DRIVER_SCHEMA_MAX = 41
```

- **Closed command allowlist, enforced in code**: `send()` *throws* on anything
  outside the four-command frozen list. No health checks, no pings, no route
  surgery — nothing that transmits RF; the v0.26 log pair only toggles this
  client's own `receiveLogs` flag server-side. (The `extra` object is spread *first* so a
  colliding `extra.command` can never override the checked value — the v0.13
  spread-order bypass fix.)
- **Read-only telemetry only**: the `start_listening` state dump plus
  `statistics updated` events for `backgroundRSSI` and `lastSeen`, the
  controller's `status changed` (v0.82.3), plus driver
  `logging` events matched client-side for S2 resyncs (v0.26) and the
  controller's `Turning RF off` / `Turning RF on` (v0.65.0) and duplicate S2
  frames dropped from a node (v0.74.0) — and, with the durable log archive on
  (v0.75.4, §12.9), every logging event written, redacted, to the add-on's own
  config folder. Node flags come from the dump and from a node's `ready` event
  (v0.73.1). For sleeping nodes only, the one value that declares a node's
  report interval is read from the dump, the `ready` event and that value's
  `value added` / `value updated` events (v0.73.0). The driver's
  `log config updated` event is read too (v0.76.0): its log level and node
  filter, for the log lane's health, and a change to a quieter level resumes a
  storm-paused log stream early. Every other event type is ignored; HA's
  authenticated WS stays the source of truth for all of it.
- **Dormant, never fatal**: an unreachable server, a schema outside 32–41, or a
  homeId mismatch leaves the dependent telemetry `null` and the detectors that
  need it dormant — the add-on never fails to start because of this client
  (tenet 5: *collapse method, never measurement*).
- **Never proxied or re-exposed**: not to the TUI, not to ingress, not verbatim
  to the add-on's own log (log types/counts, never payloads; `redactUrl`/`safeTag`/`saneNodeId`
  sanitize everything). The one place driver log lines are kept is the durable
  log archive (v0.75.4, §12.9): a local file in the add-on's config folder,
  redacted before it is written, off with `log_archive_driver: false`; its
  finished days are included in the add-on's backups (v0.76.0).

| | HA Core WS (Surface A) | Driver WS (Surface B) |
| --- | --- | --- |
| Auth | the Supervisor's Unix socket (§12.3.2) | none (privileged, read-only) |
| Carries | roster, registries, node/ctrl stats, activity, **all actions** | background RSSI, `lastSeen`, `isListening`/FLiRS, and the driver log stream (S2 resyncs since v0.26; controller RF off/on since v0.65.0; duplicate S2 frames since v0.74.0) |
| Direction | read **and write** | read only (4-command allowlist) |
| Failure mode | reconnect w/ backoff; blocks readiness | dormant, dependent detectors go quiet |
| File | `ha/haWsClient.ts` | `zwave/driverWsClient.ts` |
| Liveness | WS ping/pong every 30 s | WS ping at ½·`livenessMs`, terminate at `livenessMs` (5 min) |
| Reconnect | `1s·2^n`, cap 30 s, ±20% jitter | `5s·2^n`, cap ~5 min |

**homeId cross-check.** Because a misconfigured `driver_ws_url` could point at a
*different* Z-Wave network, driver telemetry is admitted optimistically at startup
(the driver's fast state dump often lands before HA's first `network_status`), then
purged the instant a mismatch becomes provable. `driverHomeOk()` compares the
driver's handshake `homeId` against HA's `network_status` home id; on a proven
mismatch it latches `driverHomeMismatch`, clears `driverBgRssi`,
`driverLastSeen`, `driverListening`, the declared report intervals and the duplicate-frame record, and stops the client
(`zwaveData.ts`). This guard gates every node-keyed driver feed — `lastSeen`,
the FLiRS flags, the declared report intervals, the refresh queries, the S2
resync and duplicate-frame counts — and the noise floor and the M6 interference
view. It does not gate the controller's receiver-off state
(`controllerRfOffSince`, read from the client, which suppresses every auto-ping
lane), the reconnect stamp taken at each handshake, the driver-restart stamp
taken when a link the add-on did not end comes back, the driver log lines
written to the archive, or the log lane's own health readings. These follow
whichever server answered until a mismatch is proven and the client is stopped.

### 1.3 `zwaveData` — the roster / discovery / evidence hub

`server/src/zwave/zwaveData.ts` (the `ZwaveDataImpl` class) is the confluence of
both WS surfaces and the substrate for the entire engine. Its startup sequence
(class header + `start()` / `refresh()`):

1. **Resolve the config-entry id.** If the `zwave_entry_id` option was set it is *seeded*
   (`entrySeeded = true`) and never auto-cleared; otherwise `ensureEntryId()`
   auto-discovers it via `config_entries/get` filtered to `domain === 'zwave_js'`
   (preferring a `state === 'loaded'` entry), which survives an integration
   re-add.
2. **Join the registries.** `ensureRegistries()` fetches
   `config/device_registry/list` + `config/entity_registry/list`. Z-Wave JS device
   identifiers look like `['zwave_js','<home_id>-<node_id>', …]`, so the node id is
   the second number of that string, matched by `/^\d+-(\d+)(?:-|$)/` and kept
   only as an integer from 1 to 4000 (a SmartStart `provision_<DSK>` entry matches
   nothing and is skipped, v0.73.2); the controller is node 1. This builds the
   `node_id ↔ device_id ↔ entities` maps that `network_status` (numeric ids only)
   cannot provide, plus the ping-button, battery, and firmware-update entity
   indexes. Once per connect, really (v0.75.3): the boot tick and the on-ready
   callback both ask the moment the socket authenticates, so `ensureEntryId()`
   and `ensureRegistries()` share the request already in flight — a request
   parked before authentication goes out on the new connection, and one on a
   socket that closes is rejected, so the next call fetches again. Before
   v0.75.3 every connect discovered the entry and downloaded both registries
   twice. Since v0.79.5 more loads follow. The roster poll asks for one when
   what it reads can mean a node's device changed in Home Assistant, when the
   poll that binds the home id follows a load that admitted another home id's
   devices, and after a reconnect (a run's first connection is not counted),
   since the reconnect's own load can run before Home Assistant has set
   zwave_js up again, so a reconnect costs at most a second download. A
   re-arm for a dead statistics feed asks for one too. A load the roster asks
   for runs inside the same poll, except on a run's first successful poll and
   on a home-id change, where the next poll's load serves it (§2.3 **When the
   registry is loaded**).
3. **Poll `network_status`.** Every `refreshMs` (default 2000 ms), `refresh()`
   sends `zwave_js/network_status { entry_id }` — the cheapest complete mesh
   snapshot (roster + the 0..4 status enum, `is_routing`, `is_secure`, `ready`,
   security class, `is_rebuilding_routes`). Each raw node is joined against the
   registry maps into a `NodeSnapshot`; the controller becomes one
   `ControllerSnapshot`. **ANTI-FOOTGUN:** the parameter is `entry_id`, *not*
   `config_entry_id` (the latter rejects with `invalid_format`).

Live statistics arrive **push**, not polled: on every `onReady` (each
authentication) `subscribeStatistics()` re-establishes
`subscribe_controller_statistics` plus, per end node, `subscribe_node_statistics`
(counters) and `subscribe_node_status` (the event-driven flap source), then
`subscribe_events` for `state_changed` + `zwave_js_notification`; an activity
feed the rebuild could not make leaves the rest standing and is subscribed again
after the first roster poll that succeeds a minute on (v0.79.7, §2.5). Subscriptions
are per-connection and die with the socket, so `onReady` fires on every re-auth to
rebuild them — and they die just as surely when the `zwave_js` **config entry
reloads**, which leaves the socket up and fires no event at all (v0.65.0, §2.5); failed per-node subscriptions are retried on a 60 s timer rather
than fire-and-forgotten (a silent coverage hole is exactly what the ghost detector
must never inherit), and one node's two feeds are made again on their own when its
node object in Home Assistant may be new, or when it has none (v0.79.6, §2.5).

This is where the **load-bearing reliability signal** originates. `onNodeStats`
feeds `statsByNode`, whose `timeoutResponse` and `commandsTX` counters drive the
TUI's reliability metric **TMO = `timeoutResponse / commandsTX`**. Per RESEARCH
§0, `commandsDroppedTX` does **not** count RF ACK failures — those mark a node
**Dead** while the counter stays 0 — so the real RF-failure signals the pipeline
watches are (a) Alive↔Dead status *flaps*, counted into `flapAccum` against one
status per node that every observation moves: a `subscribe_node_status` event, or a
2 s roster reading, which counts a change no feed delivered and misses sub-2 s
flaps (`countedStatus`, v0.79.8, §2.6), and (b) `timeoutResponse`, a reply-expecting
command (a Get, a supervised Set, or a secure send's nonce Get) whose reply
never came while the node stays Alive.

**Resilience & self-heal in the roster loop** (`tick()` / `refresh()`):

- Failures back off `refreshMs · 2^min(errStreak,5)`, clamped to
  `[refreshMs, 30_000]` ms, so a dev instance without a token or an HA restart
  can't spin the socket.
- After **≥3** consecutive failures on an *auto-discovered* (non-seeded) entry — other than a `not_loaded` reload, and within one failure streak at most once per 5 minutes —
  the id is presumed stale (integration removed + re-added mints a new
  `entry_id`): `entryId` is nulled, registries + stats subscriptions are dropped,
  and `client.reconnect()` forces a clean re-subscribe. A seeded entry is left
  alone.
- **Network-identity guard**: the per-node caches (stats, sparkline history,
  evidence accumulators, baselines, the M5 ledger, the M6 memo) are all keyed by
  numeric node id. If the controller's `home_id` changes (stick swap / different
  NVM restore) those ids now refer to a *different* physical network, so *every*
  node-keyed cache is cleared and re-discovered — but **not** on a plain reconnect
  where `home_id` is stable (that stability is what lets sparkline/evidence
  persistence survive an HA-Core restart).
- **Departed-node eviction**: a node absent from the roster for **5 minutes** has
  left the network; its evidence and every node-keyed cache entry are evicted so a
  later node-id reuse can't merge two physical devices' histories. Its logged
  symptoms go too, without a `cleared` line (v0.82.0): none ended. The
  eviction is handed to auto-ping, which drops what it holds for the node at
  its next tick (v0.82.0, §11.12); a shorter gap keeps the node's attempts,
  give-up and summons.
  `replace_failed_node` takes the id off the roster too, from the failed
  node's removal to the new node's addition, a gap that for an S0 or S2
  replacement spans the security bootstrap (§2.3 **Device swap**). It comes
  through here only when that gap outlasts the 5 minutes, which an S2
  bootstrap can (up to 240 s for the grant and 240 s more for the PIN).
  Either way a replacement Home Assistant files under another device
  (another product) is caught at the registry load that shows it while the
  add-on keeps running, which the roster asks for when the new node becomes
  ready (v0.79.5), and one of the same product is not told apart.

### 1.4 The shared `TuiDataProvider` and the per-frame cached-accessor render model

`server/src/telnet/dataProvider.ts` (`createTuiDataProvider`) is the seam that
**decouples the 1 Hz render tick from the expensive recomputes**. It holds a bank
of `cached*` variables — `cachedNodes`, `cachedById`, `cachedController`,
`cachedEvents`, `cachedScores`, `cachedNoiseFloor`, `cachedHasNoise`,
`cachedLastUpdated`, `cachedReady`, `cachedError` — and refreshes them on a timer,
never inside a screen's `draw()`.

`recompute()` (the fast path) runs `zwaveData.snapshot()` / `.controller()` /
`.events()`, computes the representative noise floor once via
`computeNoiseFloor()` — `medianNoiseFloor` (`health.ts`), the **median** of the
channels that are readings (finite, negative, above −120 dBm; v0.75.2), falling
back to `DEFAULT_NOISE_FLOOR` when none is — then scores every node
once with `scoreNode(n, noise)`. A read that throws keeps the last-good caches
rather than clobbering them with garbage. `recompute()` is called once
immediately to prime the first frame, then on `setInterval(recompute, refreshMs)`.

The provider's cached accessors are trivial getters returning the last-cached
value — `nodes: () => cachedNodes`, `scoreFor: (id) => cachedScores.get(id) ?? UNKNOWN_SCORE`,
`noiseFloor: () => cachedNoiseFloor`, and so on. Only the roster (`nodes`,
`nodeById`), `controller`, `events`, the scores, the noise floor (`noiseFloor`,
`hasRealNoise`) and `lastUpdated` / `ready` / `lastError` are cached this way.
Every other accessor (`symptoms`, `engineStatus`, `efficacyFor`, `history`,
`historyLong`, `interference`, the baselines, …) forwards straight to the data
layer, which answers from state it already holds; the accessors that fold that
state on each call (among them `interference()`, memoised for 10 s and
until the next engine tick, `routeStability()` and `engineStatus()`) are
described at the top of this chapter. This is the **per-frame cached-accessor
render model**: a `TuiSession.draw()` fired at 1 Hz never recomputes a health
score, and recomputes a noise floor only when it refills the `interference()`
memo.

The render cadence is layered so a screen is always cheap to draw but never more
than ~1–2 s stale:

| Loop | Cadence | Owner | Work |
| --- | --- | --- | --- |
| Render tick | 1000 ms | each transport (`setInterval(draw, 1000)`) | read cached accessors, hash-diff, emit ANSI |
| Provider recompute | `refreshMs` = 2000 ms | `dataProvider` | re-snapshot roster, rescore nodes, recompute noise floor |
| Roster poll | `refreshMs` = 2000 ms | `zwaveData.tick()` | `network_status` request/response |
| Evidence sample + engine tick | `evidenceSampleMs` (default = `routePollMs` = 10 000 ms) | `zwaveData` | one evidence sample/node, symptom detection, baseline fold |
| Node/controller stats | event-driven push | HA Core WS subscriptions | update `statsByNode` / `ctrlStats` |

One nuance: the provider carries a generic self-scheduling `routePollMs` loop,
but it only arms when the source exposes a `pollRoutes()`
method. The `ZwaveDataSource` bridge (`buildZwaveDataSource` in `telnet/dataProvider.ts`) deliberately does **not**
expose one — `zwaveData` owns its own polling via `tick()`/`scheduleNext()` — so
that loop stays dormant here and the provider runs only the fast `refresh` timer.

Anti-flicker lives one level down, in `TuiSession` (`telnet/session.ts`): each
frame body is hashed (`lastFrameHash`); an identical body is *not* rewritten, and
frames are wrapped in `BEGIN_SYNC`/`END_SYNC` and serialized (`drawing` /
`drawPending`) so a resize can't interleave with the 1 Hz redraw.

### 1.5 The two transports over one session driver

Both transports construct the same `TuiSession` (`telnet/session.ts`), which knows
nothing about sockets — it takes a `write(data)` sink, the shared `data` provider,
and an initial size, and owns view-state, input dispatch (`applyKey`), rendering
(`renderScreen`), and the login gate. The transports differ only in byte framing
and trust:

- **SSH TUI, `:2324`** (`telnet/server.ts`; telnet until v0.76.1). The `ssh2`
  library inside the Node process, behind a plain `node:net` server that owns
  TCP: it applies the caps (`MAX_CONNS = 16`, 4 per source IP), TCP keepalive
  and the idle sweep (nothing received for 30 min), then hands each socket to
  ssh2 (`injectSocket`). ssh2 reports a connection only after the client's
  version line, so sockets are paired with connections by peer address and
  port. Logins are **password only**, checked against the login gate's users
  with its per-peer backoff (`auth_max_attempts`); with the gate off or no user
  configured, every login is refused and the add-on log says why once per
  connection; usernames and passwords are never logged. One terminal per
  connection: a pty request gives the size (80×24 without one) and
  `window-change` resizes it; exec and subsystems (sftp) are refused. The
  session opens with `preAuthenticated` (no in-band login prompt; SSH already
  checked). `parseInput()` turns the terminal's bytes into transport-agnostic
  `SessionEvent`s (arrows via CSI/SS3, CR/LF, Ctrl-C, Tab, Backspace/DEL,
  printable ASCII), holding back an incomplete trailing sequence. The ed25519
  host key is generated on first start at `/data/ssh_host_ed25519_key` (0600,
  written through a rename), reused afterwards and replaced with a warning if
  it does not parse; its SHA256 fingerprint is on the startup line. A
  generated key is parsed back before it is written, and another is drawn
  when it does not parse, up to 8 (v0.78.1): ssh2 before 2.0.0 dropped a
  leading zero byte of the public key, so 1 generated key in 256 did not. Both caps
  refuse through `refuseSocket()`, which ends the socket and **destroys it
  after `REFUSE_LINGER_MS = 1000`** unless the peer closes first: `end()` alone
  is a half-close, and a peer that never closes pinned one descriptor per
  refusal (v0.50.0). Accept and teardown are both logged, teardown carrying the
  session duration and the remaining active count. Controlled by `ssh_enabled`
  (default `true`; off makes the run script export `SSH_ENABLED=0`).
- **xterm.js `/console`, `:8788` (HA Ingress)** (`telnet/wsConsole.ts`). Registered
  on the Fastify app: `GET /console` serves a self-contained xterm.js page,
  `/console/xterm.js` + `/console/xterm.css` serve the vendored dist from
  `node_modules` (no CDN — offline ethos), and `/console/ws` is the WebSocket
  transport. `parseXtermData()` mirrors the SSH transport's key parser
  (xterm delivers decoded keys; resize arrives out-of-band as
  `{type:'resize',cols,rows}`). This is the add-on's HA sidebar view: reached
  through the Ingress token prefix, so `ingress_port: 8788` is **not** published
  on the LAN. Guard rails: `MAX_WS_SESSIONS = 16` (excess upgrades accepted then
  closed `1013` "Try Again Later"), `WS_IDLE_TIMEOUT_MS = 5 min` reset on every
  inbound frame, a 64 KiB `maxPayload`, and a cross-origin `Origin` rejection in
  `preValidation` (a *missing* Origin — same-origin fetch, the Ingress iframe,
  curl — still passes).

**Which addresses may open the terminal.** The home-network names of `auth.ts`
(`isAllowedOrigin`: private IPv4 ranges and `*.local`, ports 8123 and 8788), and
since v0.82.4 the address Home Assistant itself was reached at: its ingress puts
that one in `X-Forwarded-Host`, and `isForwardedOrigin` compares it with the
page's `Origin`, port included. So the sidebar terminal opens over a VPN, through
Nabu Casa and under a domain of one's own, with nothing to configure. The header
counts only on a request the Supervisor forwarded (below); a page of another site
has an Origin of its own and is refused. A reverse proxy in front of Home
Assistant has to keep the `Host` it was asked for, or to send `X-Forwarded-Host`.
A refusal is a 403: the page stays at `disconnected — reconnecting…`, and the
add-on log says why, once in `REFUSAL_LOG_MS` (10 min):

```
[zwave-tui] console: refused a browser (403) — its page was opened at an address that is neither on the home network nor the one Home Assistant was reached at
```

**Ingress trust.** A `/console/ws` upgrade is treated as pre-authenticated only
when it both carries an `X-Ingress-Path` header *and* originates from the
**pinned Supervisor address** (`isIngressTrusted` in `index.ts`, using `req.ip` —
the unspoofable socket peer, since `trustProxy: false`). Before v0.24.3 this was
the whole Supervisor *subnet*, which every sibling add-on shares. A trusted upgrade skips the
login gate unless the policy sets `requireOnIngress`. A direct (non-Ingress)
upgrade faces the in-band login gate only while `auth_enabled` is on, and is
denied when no user is configured. While the gate is off (the default) such a
connection opens the TUI with no login, whereas SSH then refuses every login.
Port 8788 is not published on the LAN, so a direct upgrade can only come from
Home Assistant's internal add-on network.

### 1.6 Startup sequence & graceful shutdown

**Startup** proceeds top-down through §1.1: the HA client starts connecting, the
data layer begins discovery + polling, the provider primes its caches
synchronously (so the very first frame has data, not nulls), then the SSH
server binds, then Fastify, and — last — the Home Assistant states publisher
starts (§12.11). `main().catch()` logs `FATAL:` and exits 1
on any bootstrap rejection.

**Shutdown** is the reverse, ordered so no consumer reads a half-torn producer
(`shutdown` in `index.ts`). A `closing` guard makes it idempotent across
`SIGTERM` / `SIGINT`:

```
sshTui.stop()      // stop accepting/serving SSH sessions
haStates.stop()    // clear the Home Assistant states publish timer
stopProvider()     // clear the fast refresh timer (+ dormant route timer)
zwaveData.stop()   // clear poll/flush/coarse/evidence timers, persist to /data
client.stop()      // reject in-flight requests, close the HA socket
Promise.allSettled([app.close(), archive.close()])   // drain Fastify + flush the log archive, then exit(0)
setTimeout(() => { archive.flushSync(); exit(0) }, 3000).unref()   // backstop: write what is buffered
```

`zwaveData.stop()` does the durable work: it folds the pending coarse interval,
then persists both sparkline tiers, the evidence store, the baselines, and the M5
outcomes ledger to `/data` — deliberately writing **no** final evidence sample
(a minutes-stale cache under a fresh timestamp would fabricate a healthy-looking
window). The data layer's interval timers are created with `.unref()` so they
never hold the event loop open at exit; the roster poll's self-rescheduling
`setTimeout` is not, and `stop()` clears it.

### 1.7 IPv6 dual-stack bind rationale

Both listeners default their bind host to `::` (`config.host` and
`config.ssh.host`), documented in the `config.ts` header. Node does **not** set
`IPV6_V6ONLY`, so one `::` socket accepts both IPv4 and IPv6. Binding only
`0.0.0.0` silently breaks clients that resolve a hostname to its IPv6 address —
macOS does this by default for `.local` names — because they reach the host's IPv6
stack, find no listener, and get a TCP RST. `::` avoids that whole class of "works
from one machine, RSTs from another" failures.

### 1.8 Where actions and the advisory engine sit

The M3–M6 engine is grafted onto the same evidence pipeline and is **advisory
by design** (DESIGN §1, tenet 1; RESEARCH §0). `zwaveData` runs the
detectors each evidence tick (`runEngine`), exposes ranked `symptoms()`, engine
readiness, learned `efficacyFor()`, and the M6 `interference()` view up through the
provider to the Remedy and Interference screens — and none of it executes its
own recommendations. The `executor.ts` /
`auto_remediation` / `auto_safe` tiers appear in the DESIGN §2 diagram marked
*DECIDED v0.72.0: none* — evaluated, and not built, because no verb passes the
admission rule (DESIGN §3.5). One autonomous write DOES ship outside that pipeline:
**auto-ping** (§11.12, v0.30) — opt-in, off by default, ping and routed read only — which reads
the same provider snapshots but never touches the planner or its
recommendations. A second ships since v0.75.0: the **refresh trial** (§11.14),
off by default, the pre-registered experiment that sends one `refresh values` to
a randomly chosen half of eligible `rtt-degraded` episodes. It runs only while
auto-ping does, and it admits nothing.

Every mutating action instead flows through the one authenticated path: the
Actions Menu or a shortcut key (behind a typed CONFIRM for everything but the `p` ping) → `createActionRunner` (`zwaveActions`) → HA Core
WS. `write_actions_enabled=false` (the default) hard-disables that runner exactly
as it disables the menu — one gate, two callers — and outcomes fold back into
the M5 ledger via `onOutcome` (§11.8): a success, and a driver refusal of
remove-failed (the node is not failed), which counts only against the detectors
whose plan offered that action; any other failure indicts nothing. Two
consequences worth stating plainly:
the driver WS (Surface B) is **never** used for anything that transmits RF or
mutates state, and a route **rebuild is never a runnable recommendation** — it
can't fix a physical link, it deletes manual priority routes, and it *throws* on
Long-Range nodes — so it exists in the catalog only as a manual, explicitly
confirmed operator action, never as engine advice.

## 2. Z-Wave JS Integration & the Reliability Signal

Everything the TUI knows about the mesh enters through one file — `server/src/zwave/zwaveData.ts` — which turns Home Assistant's `zwave_js/*` WebSocket surface into the cheap, cached `NodeSnapshot[]` / `ControllerSnapshot` that the render loop reads every frame. This chapter documents that boundary: how the add-on finds the Z-Wave integration, how it stitches numeric node ids to HA devices and entities, how it polls the roster and subscribes to live statistics, and — the load-bearing part — *which* of those statistics actually measures RF reliability and why the obvious one (`commandsDroppedTX`) is a trap.

The single public constructor is `createZwaveData(opts)` → `new ZwaveDataImpl(...)`, which calls `.start()` immediately. The consumer never touches HA directly; it calls `snapshot()`, `controller()`, `history()`, `evidence()`, `symptoms()`, and the action resolvers (`deviceIdOf`, `pingEntityOf`, `readEntityOf`).

### 2.1 Startup sequence

`start()` in zwaveData.ts registers an `onReady` handler on the HA WebSocket client and kicks the first `tick()`. The `onReady` handler is the spine of the whole integration's resilience: **every (re)authentication reloads the registry join and re-establishes the statistics subscriptions**, because those subscriptions are per-connection and die when the socket closes.

**A socket that stays up is not a feed that stays alive (v0.65.0).** The subscriptions also die when the `zwave_js` config entry reloads — Home Assistant binds each one to the `Node` objects of the driver that is loaded at subscribe time, and a reload replaces them, silently, with no error and no close on the subscriber's side. The socket never closes, so `onReady` never fires and nothing rebuilds the feeds. The 2026-09-15 live audit measured what that costs: a driver restart at 03:05 UTC left the engine blind for the remaining 22 h 48 m of a 23 h run, every detector starved, every episode closing `unverifiable`, while auto-ping — judged from the separate driver-WS `lastSeen` — kept logging healthy-looking verdicts. `tick()` therefore latches a `not_loaded` failure and rebuilds the feeds on the first roster poll that succeeds afterwards, and a watchdog rebuilds them anyway if no statistics event arrives **from the mesh — any node *or* the controller** — for `STATS_FEED_DEAD_MS` (10 min) while the socket is live (§2.5). Events that arrive within `STATS_REPLAY_GRACE_MS` (15 s) of a feed rebuild starting do not count as arrivals, for this watchdog or for `binary_sensor.zwave_tui_degraded`, which measures the same silence (v0.67.0): subscribing replays every node's and the controller's current snapshot, so without the window a re-arm that failed to revive the feed would zero the very clock that measures the silence, and sustained blindness would become a ten-minute sawtooth the sensor could never hold `on` through. The window is fixed and short, so a wedged rebuild cannot suppress the stamp indefinitely. It opens for the feed-set subscribe, meaning the first one and every re-arm. Only the feed set's own feeds stamp the clock (v0.79.6): a feed made by a node's own re-subscribe (§2.5) or by the retry timer never does, replay or live, so one node's feed made again alone cannot keep the clock fresh while the rest of the feed set, the controller's included, stays bound to node objects Home Assistant no longer holds. Any other statistics event after the window closes still marks the feed alive. The controller feed is the bounded-latency half of that signal: zwave-js polls background RSSI about every 30 s whenever the send queue is idle, so in health the stamp refreshes twice a minute however quiet the nodes are, which is what gives the ten minutes meaning. Node feeds alone could not: on the reference mesh a healthy node is legitimately silent for up to ~54 min. Both feeds are bound to the same driver, so a reload orphans them together — which is why one stamp is enough, and also why a *partial* feed death (one node's subscribe failing while the rest live) is NOT what this watchdog detects; that is covered per node by the subscription bookkeeping, the retry timer and a node's own re-subscribe (§2.5).

The re-arm releases the orphaned subscriptions first, keeps the cached counters, asks for a registry load when no entry reload was seen behind it (v0.79.5, §2.3 **When the registry is loaded**), and is throttled to one rebuild per window so a Core that is still recovering is not stormed. Two things the throttle deliberately does *not* do (v0.65.0 review): it does not spend the reload latch — a reload that arrives inside the window stays latched and rebuilds the moment the window expires, rather than being dropped and left to the watchdog — and it does not let a re-arm run beside a rebuild already in flight, which would clear the "a run owns this connection" flag under it and double every feed on a socket that never closed.

```
client.onReady(() => {
  this.registriesLoaded = false;     // an HA Core restart can rename/re-area devices
  this.statsSubscribed = false;      // subscriptions are per-connection — re-subscribe
  if (this.connEpoch > 0) this.reconnects += 1;  // a reconnect, not the first connection: a later poll asks for one more load (v0.79.5, §2.3)
  this.connEpoch += 1;
  void this.subscribeStatistics();
});
void this.tick();
```

The ordered pipeline, per `refresh()` in zwaveData.ts:

1. **`ensureEntryId()`** — resolve (or auto-discover) the `zwave_js` config-entry id.
2. **`ensureRegistries()`** — join the device + entity registries when they are not loaded (after each (re)authentication, the self-heal and a home-id change, and while a load asked for is still owed), building the `node_id ↔ device_id ↔ entities` maps. A load the roster asks for runs later in the same `refresh()`, after `network_status` (§2.3 **When the registry is loaded**, v0.79.5).
3. **`subscribeStatistics()`** — if not already live on this connection, open the controller + per-node statistics/status subscriptions.
4. **`zwave_js/network_status {entry_id}`** — the roster poll; build `NodeSnapshot[]` + `ControllerSnapshot`.

`tick()` reschedules itself on success at `refreshMs` and applies exponential backoff on failure (`refreshMs * 2**min(errStreak,5)`, capped at 30 s).

### 2.2 Config-entry auto-discovery

Most `zwave_js/*` commands need a config-entry id, and it is **not** stable across a re-add of the integration. `ensureEntryId()` in zwaveData.ts resolves it lazily:

```
if (this.entryId) return this.entryId;
const entries = await client.send({ type: 'config_entries/get' });
const zwave  = entries.filter(e => e.domain === 'zwave_js');
const chosen = zwave.find(e => e.state === 'loaded') ?? zwave[0];
this.entryId = chosen?.entry_id ?? null;
```

- The filter is on `domain === 'zwave_js'`; a **`state === 'loaded'`** entry is preferred, falling back to the first match.
- A **seeded** id (from the add-on's `zwave_entry_id` option, exported by the run script as `ZWAVE_ENTRY_ID` and read into `config.entryId`) sets `entrySeeded = true` and is used verbatim — never auto-discovered, never cleared.
- **Self-heal** (in `tick()`, zwaveData.ts): after `errStreak >= 3` consecutive failures on an *auto-discovered* entry — unless the failure is `not_loaded` (the entry exists and is reloading, as during a Z-Wave JS update; v0.26) — the id is assumed stale (integration removed + re-added → new `entry_id` + `device_id`s). The layer nulls `entryId`, forces a registry reload, clears the frozen `statsByNode`/`batteryByNode`/`firmwareByNode`, and calls `client.reconnect()` so the old socket's subscriptions are released before re-subscribing. A seeded entry is left untouched by this path. Sparkline history (`histByNode`/`histLongByNode`) is deliberately **not** cleared — it is keyed by Z-Wave node id, which is stable across a config-entry re-discovery. Within one continuous failure streak it fires again at most once every 5 minutes (`lastSelfHealAt`), so a multi-hour HA outage is not a cache wipe and forced reconnect on every tick; a new streak, after any successful poll, fires at its third failure however recently the last one fired.

### 2.3 The device + entity registry join

`network_status` speaks only in numeric node ids. The registry join (`ensureRegistries` → `buildRegistryMaps`, in zwaveData.ts) supplies everything else — names, areas, and the entity ids the TUI needs to ping, read battery, and log activity.

**Identifier → node id.** Z-Wave JS device identifiers are tuples shaped `['zwave_js', '<home_id>-<node_id>...']`. `nodeIdOfDevice()` in zwaveData.ts extracts the node id as:

```
for (const id of identifiers)                                  // first zwave_js match wins
  if (id[0] === 'zwave_js' && typeof id[1] === 'string') {
    const m = /^\d+-(\d+)(?:-|$)/.exec(id[1]);                 // '<home_id>-<node_id>[-…]'
    const n = m ? Number(m[1]) : NaN;
    if (Number.isInteger(n) && n >= 1 && n <= MAX_NODE_ID) return n;   // MAX_NODE_ID = 4000
  }
return null;
```

A SmartStart provisioning entry is also a `zwave_js` device, identified `provision_<DSK>`; splitting that on `-` read the DSK's second block as a node id until v0.73.2, and it now yields `null` and is skipped. The controller is **node 1** (`is_controller_node === true || nodeId === 1`; `buildNode()` in zwaveData.ts).

**Which devices are joined (v0.79.5).** Two filters run before the slot rule below. Only the devices of the `zwave_js` config entry the add-on reads are joined (`deviceInEntry()`: the entry is in the device's `config_entries`, or is its `config_entry_id`, the only entry field a child device lists, HA 2026.8+): another `zwave_js` entry is another network, whose `<home_id>-<node_id>` ids name its own nodes. A device that lists no entry is kept, and so is every device while the entry is not known. And once the network's home id is bound (the first roster, §2.4), only the devices whose identifier names that home id (`homeIdOfDevice()`) hold a node's slot or join an entity to a node. A `zwave_js` entry whose controller changed is an unknown controller to Home Assistant, whose setup then skips its orphan sweep, so the old network's devices stay listed under the entry, on ids the new network may reuse, until the `migrate_unique_id` repair is fixed; left out, they map nothing. Every device is admitted while the home id is not known (a run's first load comes before its first roster), and also while none of the bound home id's own devices is listed (nothing registered yet, or an identifier spelled otherwise). When a run's first load admitted another home id's devices, the poll that binds the home id asks for one more load (**When the registry is loaded**, below). Until v0.79.5 every device with a `zwave_js` node identifier was joined, whatever its entry or home id.

**The node's own device holds its slot (v0.79.5).** The pattern also matches an endpoint child device (`<home_id>-<node_id>-<endpoint>`, or `-g<group>`) and the orphan Home Assistant leaves when an interview reports other hardware ids (`<home_id>-<node_id>-<manufacturer>:<product type>:<product id>`): a replacement by another product, or a node whose interview misread its ids in poor RF, which HA's zwave_js `async_register_node_in_dev_reg` cannot tell apart. So more than one device can be filed under a node id. Every such device maps its entities to the node (`deviceIdToNodeId`, and through it the activity log, the routed-read target, battery, ping and firmware), but the node's slot in `deviceByNodeId` — its name and area, `deviceIdOf()` for the actions and the config fetch, and the per-node subscriptions — goes to the node's own device, the one identified exactly `<home_id>-<node_id>` (`isMainNodeDevice()`), whatever the list order. With none of those listed, the last device filed under the id takes the slot. The node's entity list (`entitiesByNodeId`: Detail's LIVE ENTITIES and `entityStates()`) is the slot device's entities and those of its endpoint children, the devices whose `parent_device_id` (HA 2026.9+) is the slot device: from HA 2026.11 the zwave_js integration files a labelled endpoint's entities on a child device of the node's own device. An orphan's entities, and a child of another device's, belong to other hardware and are left out of the list. Until v0.79.5 the last device listed always took the slot, so a child device listed after its parent stood for the node, and the entity list held that one device's entities.

The join builds these maps in one pass over the device + entity registries:

| Map | Key → Value | Used by |
| --- | --- | --- |
| `batteryEntityToNode` | `sensor.*battery*` → node id | `get_states` battery poll |
| `configByNode` | node id → `ConfigParamsResult` | Detail **CONFIG PARAMETERS** (lazy, v0.22) |
| `deviceByNodeId` | node id → `{id, main, home, hw, name, area, manufacturer, model}`: the node's own device when one is listed, with the home id and the hardware id its identifiers name (v0.79.5) | `deviceIdOf()`, node names, the per-node subscriptions, the swap check |
| `deviceIdToNodeId` | HA device_id → node id, for every joined device filed under the node | the entity join, route-repeater resolution |
| `entitiesByNodeId` | node id → `NodeEntity[]`: the slot device's and its endpoint children's (v0.79.5; device_id-keyed `entitiesByDeviceId` before) | Detail screen entity list, `entityStates()` |
| `entityIndex` | entity_id → `{nodeId, name, domain}` | activity-log `state_changed` mapping |
| `pingEntityByNode` | node id → `button.*_ping` entity_id | the **ping** action |
| `readEntityByNode` | node id → the switch/light entity_id a routed read targets | `readEntityOf()` — the routed read and the liveness sweep (v0.70.0) |
| `stateByEntityId` | entity_id → `{state, attrs}` | Detail **LIVE ENTITIES** state (v0.22) |
| `updateEntitiesByNode` / `updateEntityToNode` | node id ↔ `update.*` entity_ids | firmware-update status |

Only `platform === 'zwave_js'` entities that are **not** `disabled_by` and whose `device_id` resolves to a known node are indexed. Names come from `name_by_user || name` (device) and `original_name ?? name` (entity), and every externally-sourced string is run through `sanitizeLabel()` in zwaveData.ts, which strips C0/C1 control bytes (including ESC `0x1b`, so a crafted device name cannot inject ANSI into a TUI frame), folds wide/astral code points to `?`, and caps length at 48. The join is rebuilt fresh at every load (each (re)auth, and the loads the roster asks for) so a removed node leaves no stale mapping.

**Live entity state + config parameters (v0.22).** Two node-scoped caches feed the Detail dossier's new sections, both exposed on `DataProvider` as `entityStates(nodeId)`, `configParams(nodeId)`, and `requestConfigParams(nodeId)`:

- **`stateByEntityId`** — the current `{state, attrs}` of every tracked mesh entity, seeded in one `get_states` pass (`fetchEntityStates`, on the same slow cadence as the battery/firmware poll) and kept fresh by the existing `state_changed` subscription (`updateLiveState`, which updates on *every* change — including attribute-only ones like a dimmer level moving — independent of the throttled value-log). `attrs` is bounded to a display whitelist (`pickDisplayAttrs` — brightness, percentage, temps, position, unit, device_class, …) so the cache stays small. Both the state string and every string attribute pass through `sanitizeLabel()` at this boundary, exactly like device names — a device-reported state can never inject a newline/ESC into the exact-rows frame. `entityStates(nodeId)` joins the node's entity list (`entitiesByNodeId`, above; via `deviceIdOf` until v0.79.5) with this cache; the per-domain rendering lives in the pure `formatEntityState()` in `detail.ts`.
- **`configByNode`** — a *lazy* per-node config-parameter cache. The Detail screen calls `requestConfigParams(nodeId)`, which idempotently fires `zwave_js/get_config_parameters {device_id}` and flips the entry through `idle → loading → ready | error | unsupported`; `mapConfigParams()` sorts the raw response by parameter `property` and resolves each value's enum label from `metadata.states`. A failed fetch retries only after `CONFIG_RETRY_MS` (15 s) so a screen re-requesting every frame can't hammer HA; `ready`/`unsupported` are terminal (never re-fetched) — which is why cache eviction matters.

Both caches are **node-id / entity-id keyed and must not alias across devices**. They are cleared on a home-id change and on the self-heal re-discovery, and — the load-bearing case — `buildRegistryMaps` evicts `configByNode` for any node whose **backing `device_id` changed** (A→B when another device takes the slot: a `replace_failed_node` that Home Assistant files under another device; `null`→present when a node gains its HA device later; or present→absent), which subsumes the plain removed-node prune; `stateByEntityId` is pruned to the freshly-rebuilt `entityIndex`. A departed node (absent 5 min) also evicts both. A node included on a freed id inside that dwell is given back the device id Home Assistant deleted at the exclusion (**Device swap**, below), so its `device_id` does not change: `forgetSwappedDevice` evicts its cached parameters instead (v0.79.5). They also go with any change of the node's `ready` on the roster (v0.79.5): a replacement starting its interview is not offered the failed product's parameters before the load that shows the swap, and parameters fetched while a node was interviewing (only what was read so far) are asked again once it reads ready. And a fetch stores its answer (or its failure) only while its own `loading` entry is still the cache's (v0.79.5): a device change, a swap, a departure, a network reset or a write's `invalidateConfigParams` drops the entry, so an answer for the old device that lands afterwards — a load the roster asks for reconnects nothing, so a fetch can still be out when the node's device flips — is discarded, and the next request asks again.

**Device swap (v0.79.5).** `replace_failed_node` keeps the id, and takes it off the roster between the failed node's removal and the new node's addition. zwave-js emits `node removed` (reason `Replaced`) and deletes the failed node, creates the new one and marks it alive, assigns it SUC return routes (not a Long Range node) and runs the security bootstrap the replace asked for, and only then emits `node added` (`Controller.ts`, `replaceFailedNodeTask`); zwave-js-server-python drops the id from `controller.nodes` at the one event and adds it back at the other, and `network_status` lists `controller.nodes` (zwave_js `api.py`). Home Assistant keeps the failed node's device at a `Replaced` removal and removes its entities. Without security the gap can fall between two polls. An S0 bootstrap is a few exchanges of up to 10 s each. An S2 one waits up to 240 s for the security classes to be granted (`TAI1`) and, for an authenticated class whose DSK was not given ahead, up to 240 s more for the PIN (`TAI2`), so its gap can outlast the 5-minute eviction dwell (§2.4). A gap inside the dwell is a roster absence: the first poll that misses the id marks its feeds suspect (§2.5), auto-ping keeps what it holds for the node (§11.12), and neither the engine nor the Log judges the id. A gap past it is evicted as a departure, logged `node N left the network`; the evicted id back on the roster asks for a load, which records the device Home Assistant kept, so a replacement by another product is a swap once more at its ready, which drops what it built while interviewed and logs a second engine event. The swap check keeps, per node, its own device as of the last load that listed one (`ownByNode`): the device id, the hardware id (`<home_id>-<node_id>-<manufacturer>:<product type>:<product id>`, `hardwareIdOfDevice()`) when Home Assistant gave it one, and the home id its identifier names. At each load the node's own device is a change when its device id differs from the record's, or its hardware id does and both are known. That covers a replacement by another product, which Home Assistant files under a new device, stripping the old one to an orphan that never takes the slot while the new one is listed (above), and another product included on a freed id inside the eviction dwell: Home Assistant gives the node back the device it deleted at the exclusion (`device_registry` `async_get_or_create` restores a deleted device whose identifiers match), same device id, with the new hardware id. A device listed without a hardware id (a node included, before its interview: zwave_js `get_device_id_ext` gives none until the node's manufacturer and product ids are known) keeps the one its record holds; a replacement is listed meanwhile on the failed node's device, which keeps its hardware id. A change is a swap unless the own device carries a hardware id one of the node's own devices has carried since the node's eviction was last consumed at a load (`hwSeenByNode`, held in memory): that is the same hardware filed again. On a swap `forgetSwappedDevice` drops what belongs to the old device: its dwells (a raised node-down included), when each of its problems began and its parts in repeaters' faults (v0.82.2, §7.3.1), evidence, baselines, cached statistics, battery and firmware readings, sparklines, missed-report latch, duplicate-frame drops, open episodes, its owed verification probes (v0.82.0 review; none goes to the node on the id while it reads not ready, so the replacement is not sent the failed device's burst before this load, §9.7), the refresh trial's open decision and its cached configuration parameters (above). The swap is logged, in the container log (`node N's device changed in Home Assistant (a replacement, or a misread hardware id)`) and as an engine event on the Log screen; none of the old device's symptoms is logged as cleared, since none ended (v0.82.0): not on an engine tick inside the gap, since the Log keeps an off-roster node's logged symptoms, nor while the replacement is interviewed. zwave-js marks the replacement alive before it adds it, so it comes back reading Alive and not ready, and a node-down raised for the failed device ends at that reading. When a poll saw the id off the roster and it comes back not ready, the Log does not judge the symptoms it had logged for the id (`returnedUnready`, the device that left) until a registry load sent while the id reads ready has run, so its swap is acted on first. A replacement by the same product shows no swap at that load, and those symptoms are judged from then on: its revival is logged as cleared. A symptom the replacement raises after it came back is judged as usual, except one of a kind held for the failed device (a node-down the replacement raises itself): that continues the held entry, so no onset is logged for it and its end is logged only after that load. A held symptom whose hold runs out or that is handed to another kind meanwhile is logged so, as on any judged tick. One whose interview never ends keeps those symptoms unjudged until it reads ready or is evicted, and the mark is held in memory, so an add-on restart meanwhile drops it with the Log's own keys. A replacement whose gap falls between two polls (the `refresh_interval` option, 2 s by default: one without security, or a quick S0 bootstrap) shows no absence and is judged at once, so its Alive reading logs the failed device's node-down as cleared before the load at its ready shows the swap. What the roster, the driver link and the stamps of the probes already sent or planned hold for the id is kept: it describes the device on the id now. What auto-ping counted against the old device is not: the swap is handed to it (v0.82.0, `drainDepartedNodes`), and at its next tick it drops the node's episode, miss streak and kill and revival history, as a departure does, and its watched-alive mark unless that tick's roster reads the id `Alive` (§11.12). Auto-ping keeps them through a gap inside the eviction dwell (§11.12), since a gap may be a roster blink; a gap past it is an eviction, handed to auto-ping as one. Back from a gap a poll saw, the id is handed over at that poll when it reads not ready and either read ready before the gap or does not read Dead (v0.82.0 review): one that read ready before the gap is another node object then, whatever its product, so a replacement by the same product is not judged on a ladder ping the failed device was sent, nor refused routed reads for the failed device's revivals. (One that did not, and is back alive, may be the same node; that reading ends its outage anyway.) The outcome ledger's open episodes on the id are marked confounded at the same poll (§9.2): each began on one device and ends on another. A node back Dead and not ready that was not ready before the gap either may be the same one, never interviewed, and keeps its outage and its summons. Through 0.81.0 the gap dropped them whenever it spanned an auto-ping tick. A swap also marks the node's statistics and status feeds suspect, and the re-subscribe that runs after that poll makes them again by the device just loaded (v0.79.6, §2.5 **A node's own re-subscribe**): Home Assistant binds each feed to the node object it resolved at subscribe time, and a node replaced or included is another node object there, so through v0.79.5 the new device had no statistics or status feed until the next rebuild of the feed set (a Home Assistant reconnect, the self-heal or a re-arm, §2.1) while the id read subscribed: the roster's flap-count fallback (§2.6) stayed off for it, and the evidence coverage and Detail's EVIDENCE feed badges (§5.7) read its feeds live. A replacement the roster read while it was interviewed, or whose status its feed did not deliver, is re-subscribed at that poll already, and the swap makes its feeds once more; a node whose interview misread its hardware ids is the same node object, and is re-subscribed all the same. A swap that a reconnect's own load shows is subscribed by the rebuild that follows that load.

None of these is a swap. An id with no record of this network: the first load of a run, a device first seen (`null`→B), an id whose departed-node eviction the load consumes (the record and the hardware ids seen go with the departed device's state, so what is on the id now is recorded afresh), and a record made from a device of another home id (a controller changed under the same entry, above). A load that lists no device on the id (A→`null`), or only a child or an orphan: it judges nothing and leaves the record, so a later device is judged against A. A load in which more than max(2, half the mapped nodes) changed at once, returning hardware included: every device id new under the same entry is a registry re-created, not that many replacements, so one line is logged and nothing is dropped. An integration re-added and a home-id change are reset before that guard: the records belong to one config entry (`ownEntryId`) and start afresh under another, as when the self-heal re-discovery finds a different entry (one that finds the same entry keeps them), and a home-id change clears them (§2.4).

**Limits of the swap check.** A replacement by the same product is the same device to Home Assistant and is not told apart, and neither is a replacement by a unit of a product the id already carried since its eviction was last consumed: it keeps the interim device's state. A node whose interview misread its hardware ids in poor RF is filed under a new device, which looks like a replacement by another product (Home Assistant cannot tell them apart either), so it is taken for a swap once for each misread value while the add-on runs, none when the correct read comes before the next load; the correct read that files it back is not dropped again while the add-on runs, and an add-on restart between the misread and the correct read costs a second reset. An add-on restart before the load that shows a change leaves nothing to compare against: the new run's first load makes the records, the swap is not caught, the old device's evidence and baselines stay with the id, and a node-down carried for it is held until the new device reads Alive, Awake or Asleep (§7.2.4). When a replacement is not caught, `missed-replies` (v0.82.0) judges the new device on the old one's half-hours, and its card and Log line count the old device's missed replies as the new one's. One already raised stays shown on a same-product replacement; after an add-on restart it is raised again on the new device when the raise rule holds on the old half-hours. It clears as for a device whose replies come back (§7.2.4): 6 to 6.5 hours after the old device's last missed reply where the new one is read every 2 hours or more often, later where reads are rarer, sooner when the misses fall under the line, and it is not shown once they have left the 24-hour window. A replacement whose gap outlasts the 5-minute eviction inherits nothing.

**When the registry is loaded (v0.79.5).** At each (re)authentication of the Home Assistant socket (§2.1), which the self-heal re-discovery and a home-id change also force, and, since a swap shows only at a load, whenever the roster poll (`refresh()`) asks for one:

- an evicted id back on the roster, so its eviction is consumed against the device it came back on;
- a roster node with no own-device record of this network (a node first included since the last load, or one whose eviction a load consumed while it was away), or with one but no device as last loaded (v0.79.6 review: a node excluded and included again on its id inside the eviction dwell, a load run while it was away, which `rearmNodeFeeds()` skips until a load gives it its device), once per id while it stays on the roster;
- a node's `ready` going false→true, which includes an id back on the roster within the 5-minute eviction dwell once it reads ready (an id off the roster reads not ready until its eviction drops the mark; an evicted id asks through the two items above): Home Assistant files a node's interviewed hardware ids when it becomes ready (zwave_js `async_on_node_ready` registers the node);
- a poll that succeeds after failed ones with no load sent since them: `network_status` succeeds only once the entry is loaded, which is after the integration's setup has re-registered every node and swept orphans (zwave_js `async_setup_entry` awaits that setup before Home Assistant marks the entry loaded), as after an entry reload or a Core restart the polls saw fail;
- the first poll that succeeds after a reconnect (the first connection of a run is not counted as one), since the reconnect's own load can run before Home Assistant has set zwave_js up again: every reconnect costs at most one more registry load, since any load the roster asks for after it serves it;
- the poll that first binds the home id, when the run's first load admitted another home id's devices (above).

A re-arm of the statistics feeds for a dead feed with no entry reload seen (§2.1) asks for a load too, which lands in the re-arm or at the next poll, whichever comes first: it may follow a reload quicker than a poll. A reload a poll saw (`not_loaded`) asks nothing of the re-arm: it is loaded by the poll that succeeds after it, or at the first poll past the spacing (below). Every ask in one poll is one load, and an ask made while a fetch is already out is not served by that fetch (`askRegistryLoad`). The ready, failed-poll and reconnect asks are spaced `ROSTER_LOAD_SPACING_MS` (60 s) apart: one asked sooner waits for the first poll past it, so a node whose ready flaps, or a link that keeps failing, costs one such load a minute at most. The load runs in the poll that asked for it, after `network_status` and before the roster the engine reads is published, and the roster is rebuilt from it, so a swap is acted on before the replacement's first reading can log the failed device's node-down as cleared. On the first poll of a run that succeeds (the home id not yet bound) and on one that reads a home-id change, the next poll's load serves it. The limits of that timing:

- an ask held by the spacing (a ready change within a minute of another node's, or of a reconnect's catch-up load; two entry reloads inside a minute) lets the engine read the node before the load, so the failed device's node-down can be logged as cleared (not for an id a poll saw off the roster, whose logged symptoms the Log does not judge until that load, v0.82.0), and the swap lands at the first poll past the spacing;
- a replacement reads Alive while still interviewing, before its ready change (zwave-js marks a new node alive before it adds it, `Controller.ts`), so the engine reads it before Home Assistant lists its hardware ids and a node-down raised for the failed device ends then; the Log does not judge the failed device's logged symptoms meanwhile when a poll saw its id off the roster (**Device swap**, above), and one whose gap falls between two polls is judged at once, its failed device's node-down logged as cleared;
- a load sent after failed polls settles them, even one sent at the top of the poll that first succeeds, which can land before the integration's setup has finished: a change filed after it, with no reconnect, waits for a later load;
- a run whose first load came before Home Assistant had set zwave_js up, with no poll failing after it, waits for a later load too, since the first connection is not counted.

### 2.4 The `network_status` roster poll

The core poll (in `refresh()`, zwaveData.ts) is the cheapest complete mesh snapshot:

```
const net = await client.send({
  type: 'zwave_js/network_status',
  entry_id: entryId,          // ← entry_id, NOT config_entry_id
});
```

> **ANTI-FOOTGUN.** `zwave_js/network_status` takes **`entry_id`**, not `config_entry_id`. The latter rejects with `invalid_format`. (HA also accepts `device_id` here, but the TUI always uses the entry-scoped form to get the whole roster in one call. Per RESEARCH.md §3.1, this command *force-refreshes controller state each call* — a real live poll — so it is polled on a cadence, never hammered.)

Each raw node is mapped by `buildNode()` in zwaveData.ts into a `NodeSnapshot`. The status field is the Z-Wave JS `NodeStatus` enum (types.ts):

| value | `NodeStatus` | `statusLabel` |
| --- | --- | --- |
| 0 | `Unknown` | `unknown` |
| 1 | `Asleep` | `asleep` |
| 2 | `Awake` | `awake` |
| 3 | `Dead` | `dead` |
| 4 | `Alive` | `alive` |

`buildNode` reads `ready`, `is_routing`, `is_secure`, `highest_security_class` (mapped via `SECURITY_CLASS_LABEL`), and derives `isLongRange = nodeId >= 256`. Two fields are notably **not** in `network_status` and are filled from side channels: `isListening` (from the driver-WS state dump, else `null` — *not* "listening") and `stats` (from the live subscription cache, else `emptyStats()`).

`buildController()` in zwaveData.ts constructs the `ControllerSnapshot` from the `controller` object: `home_id`, `sdk_version`, `firmware_version`, `rf_region` (via `RF_REGION_LABEL` — region 9/11 are the Long-Range variants), `is_primary`, `is_suc`, and `is_sis_present` (note the lowercase `sis` in the raw key). It also latches the rebuild-routes clock: on the `is_rebuilding_routes` false→true edge it stamps `rebuildStartedAt = Date.now()` so the UI shows honest elapsed time (HA exposes only the boolean — no per-node progress — so the UI never fabricates a percentage).

**Roster hygiene guards** applied on every poll:

- **Empty/degenerate roster** (`nodes.length === 0` or missing controller) returns `false` (keeps the last-good view, surfaces `lastErr`) rather than wiping the display.
- **Status diff** vs `prevStatus` logs alive/dead/asleep transitions; each reading also moves the node's Dead-boundary count, except an Unknown reading of a node with a known status, a roster that shows another network, and a reading a status event heard since the poll was sent may be newer than (§2.6, v0.79.8).
- **Departed-node eviction** (`evictAfterMs`, in `refresh()`, zwaveData.ts): a node absent from the roster for **5+ minutes** is treated as removed (excluded, or removed as failed) and its evidence + all node-id-keyed caches are evicted, so node-id reuse can't merge two physical devices' histories. The default dwell is `ROSTER_DEPART_MS` (autoPing.ts). The eviction is handed to auto-ping (`drainDepartedNodes`, v0.82.0), which drops what it holds for the node at its next tick, and until then keeps it for a node off the roster however long the roster polls fail, since this layer evicts only at a poll that succeeds and holds the node's node-down until then (v0.82.0 review); a runner with no departures wired keeps it for the dwell, timed from its first tick without the node (§11.12). Its Dead-boundary count starts again with the next node on the id, and its deaths still queued for the auto-ping runner are dropped (v0.79.8): no revival of the departed node will clear them, and through v0.79.7 the revival of a node later included on the id handed them over as its own; a death its revival cleared stays for the runner's next drain. `replace_failed_node` takes the id off the roster from the failed node's removal to the new node's addition: zwave-js deletes the failed node and adds a new one, and `network_status` lists zwave-js-server-python's `controller.nodes`, which follows those two events. It comes through here only when that gap, which spans the security bootstrap, outlasts the dwell, as an S2 bootstrap can. Either way a replacement that Home Assistant files under another device is caught at the registry load that shows it while the add-on keeps running (after an eviction, at its ready); an add-on restart before that load leaves nothing to compare against (§2.3 **Device swap**, v0.79.5).
- **Registry loads the roster asks for** (v0.79.5, in `refresh()`): an evicted id back on the roster, a node with no own-device record of this network, a node's `ready` going false→true, a poll succeeding after failed ones, the first poll succeeding after a reconnect and the poll that binds the home id after a load that admitted another home id's devices each ask for a registry load, which runs in the same poll before the roster is published, except on a run's first successful poll and on a home-id change (§2.3 **When the registry is loaded**). Each roster id's `ready` is kept for the next poll (`prevReady`), an id off the roster reading false until its eviction drops it.
- **Network-identity guard** (in `refresh()`, zwaveData.ts): if the controller's `home_id` changes (stick swap / different NVM restore), *every* node-id-keyed cache — stats, sparklines, evidence accumulators, baselines, outcomes, driver telemetry — is dropped and a full reconnect + re-discovery is forced; the swap check's own-device records and the roster's ready and unrecorded-node marks go too (v0.79.5, §2.3). A plain reconnect keeps `home_id` stable, which is exactly what lets sparkline persistence survive an HA-Core restart.

### 2.5 Live statistics subscriptions

Polling gives the roster; the *statistics* arrive push-driven. `subscribeStatistics()` in zwaveData.ts is idempotent per connection (guarded by `statsSubscribed`) and opens three kinds of statistics/status subscription (below), then the two activity feeds, `subscribe_events` for `state_changed` and for `zwave_js_notification`, each a try of its own (v0.79.7, below). It **retains** every handle it creates (v0.65.0): a config-entry reload orphans the statistics and status feeds on Home Assistant's side (the activity feeds, on HA's core event bus, survive it), and `rearmStatsFeeds()` needs that same list to release all of them before rebuilding on the same socket — re-subscribing without releasing doubles every event on the socket. Subscribing delivers each node's **current** statistics immediately, so the roster fully populates within seconds without any pinging.

**An activity feed the rebuild could not make (v0.79.7).** Each activity feed is a try of its own, and one that fails leaves the rest of the rebuild standing, the controller and node feeds included. Home Assistant's `subscribe_events` registers a bus listener and answers in the same step, refusing only a user who is not an administrator an event type off its allowlist (websocket_api `handle_subscribe_events`), and the add-on's socket is an administrator's (the Supervisor's proxy connects as one, and the roster poll and the statistics subscribes need one: zwave_js `network_status`, `subscribe_controller_statistics` and `subscribe_node_statistics` are `require_admin`), so what fails it is an answer later than the client's 10 s timeout, or a connection down or closed under it. Failed, the rebuild would run again at every roster poll and make the controller's feed and every node's two again each time. The feed set owes the feed instead (`activityOwed`), and `retryActivityFeeds()` subscribes it after the first roster poll that succeeds `ACTIVITY_RETRY_MS` (60 s) after the last attempt, on the host's uptime: only the feeds owed, one attempt at a time, and again a minute after each that fails. Each handle it makes joins `ownedStatsSubs` as it is made, where a re-arm releases it, so a re-arm that begins while its second subscribe is out releases the first with the rest; a feed it made after another rebuild began, or while the feed set was down, is released and the feeds after it are not tried, and a failure that lands then leaves what that rebuild owes as it is. It stands aside while a rebuild runs or the feed set is down (a reconnect, the self-heal, a re-arm releasing it, a failed rebuild). A re-arm an entry reload latched does not hold it: a reload leaves the activity feeds as they are, and the re-arm's window can hold it off for 10 minutes. The attempt that makes the state feed reads the states again (`fetchEntityStates`). A subscribe the client gave up on is not heard (the client drops its handler), and the client releases it on the socket it went out on (§1.2), so the retry's feed is the only one Home Assistant holds. While the state feed is owed, the Log screen has no value rows and reads `activity feed down — its state_changed subscribe failed; retried after a minute` (`its state_changed and notification subscribes failed` when both did), then `activity feed live — watching N device entities` once it is made (with only the notification feed owed: `activity feed live — watching N device entities; notifications down, retried after a minute`); a retry that fails again adds no row, only an add-on log line (`activity subscribe failed (<feed>): …`). A failure on a connection that is down adds no row, and the feeds after it are not tried: the reconnect's rebuild makes them and adds the row (v0.79.7 review). Detail's LIVE ENTITIES and the device menu's `now:` show the last full state read (at the rebuild, every 10 minutes, and at the attempt that makes the feed), unmarked, as through a socket drop, and the owner's pause toggle (§11.12) is read at those reads only. Events between the failure and the retry are not replayed: the full read reconciles the states, not the value rows. Through v0.79.6 nothing made either feed before the next rebuild (a reconnect, the self-heal or a re-arm), a failed `state_changed` subscribe skipped the notification one, and a failed notification subscribe was dropped without a line, the log still naming it subscribed.

**Controller statistics** — one subscription, entry-scoped:

```
zwave_js/subscribe_controller_statistics { entry_id } → onControllerStats
```

`onControllerStats()` in zwaveData.ts reads the host↔stick serial-link counters. The raw keys are snake_case, and **one is misspelled by HA's dev source**: the response-timeout key arrives as `timout_response` (missing the second `e`). The handler accepts either spelling so an upstream fix can never silently zero the field:

```
const tRes = num(e.timout_response) ?? num(e.timeout_response);
```

The controller counters cached into `ctrlStats` (typed `ControllerSnapshot['statistics']`, types.ts): `messages_tx/rx`, `messages_dropped_tx/rx`, `nak`, `can`, `timeout_ack`, and `timout_response` → `messagesTX/RX`, `messagesDroppedTX/RX`, `NAK`, `CAN`, `timeoutACK`, `timeoutResponse`, plus `timeout_callback` → `timeoutCallback`, which is nullable (`null` when HA omits it, so the Controller screen marks its serial-fault total `(partial)` instead of counting a missing field as zero). Per RESEARCH.md §2.11 these are *host↔stick* counters, not per-node RF metrics — they measure the serial link, and the engine reads them only for serial-link health.

**Per-node statistics + status** — two subscriptions per end node (node 1 excluded, covered by the controller feed). `subscribeNode()` in zwaveData.ts is *per-feed idempotent* — a retry re-attempts only the feed that failed, because re-subscribing a live feed leaks a duplicate subscription and double-counts every subsequent event:

```
zwave_js/subscribe_node_statistics { device_id } → onNodeStats
zwave_js/subscribe_node_status     { device_id } → onNodeStatusEvent
```

Failed subscriptions queue in `pendingNodeSubs` and are retried every 60 s (`subRetryTimer`), by the node's device as last loaded (the one the failure queued may have gone since); a node the roster has shown gone leaves the queue, and is subscribed once it is back (below). A node with no device as last loaded leaves it too (v0.79.6 review), such as one queued by an old network's device that the boot load admitted before the home id was known; it is marked (below), so it is subscribed once a load gives it a device and the roster shows it, whether it has one feed made or none. A subscribe that failed at the client's 10 s reply timeout still registers when Home Assistant reaches it, and the client releases it on the same socket (v0.79.7, §1.2), so the feed the retry makes is the node's only one. Through v0.79.6 the late listener stayed bound for the life of the socket, unheard, and in v0.79.6 the retry made a second, heard one beside it. The retry stands aside while a rebuild of the feed set runs or the feed set is down, and while a node's own re-subscribe runs. Through v0.79.5 the retry made no subscription at all: it passed no list for the handles, and `owned?.push(await this.client.subscribe(…))` with no list skips the whole call, the subscribe included, so a feed that had failed was marked live and never made. A silent catch-and-forget hole in coverage is exactly what the symptom engine's ghost detector must never inherit, so which feeds are live is tracked (`statusSubbed`, `statsSubbedNodes`) and surfaced through `evidenceCoverage()`. Each node's handles are kept by node (`nodeFeedSubs`, v0.79.6), so a re-arm releases every one, the retried ones included, and a node's own re-subscribe releases its own alone; the controller and activity feeds' are in `ownedStatsSubs`.

**A node's own re-subscribe (v0.79.6).** Home Assistant binds each node feed to the node object it resolves at subscribe time (`api.py` attaches `node.on(...)` to `driver.controller.nodes[node_id]`, the id read from the device's identifier, which an orphan's `<home_id>-<node_id>-…` names too), and zwave-js-server-python hands each driver event to the object it holds for the id now: a node removed leaves `controller.nodes`, and a node added is a new object. A node replaced (`replace_failed_node`, by the same product or another) or included on a freed id is therefore heard by no feed made before it, and Home Assistant sends nothing on, and closes nothing for, those subscriptions. Through v0.79.5 such a node kept its id in `statusSubbed` and `statsSubbedNodes` until the next rebuild of the feed set: no statistics, its Dead/Alive crossings counted by neither the feed nor the roster fallback (§2.6), and its EVIDENCE badges reading live. Now each node's feeds carry an order mark of their send, and a node is marked suspect (`feedSuspect`) by:

- the poll that reads it not ready after it read ready (an interview started: a re-interview of the same object, or a node added on the id);
- the poll that shows a status change its status feed did not deliver. The roster's status is the python model's, which only an alive, dead, sleep or wake up event of the node object changes, and Home Assistant forwards each of those on the feeds bound to that object, on the same socket, before it answers a `network_status` that shows it (inferred from `api.py` and the python model). A node object added on the id starts at its own status with no such event: zwave-js marks a replacement alive before adding it. That covers the replacement of a failed node that read not ready, which shows no interview start (zwave-js reads a node restored from its cache ready only once it is known not dead). A status feed made after the previous poll was sent is not judged by the change: it may have missed one made before its listener was attached, as when a rebuild runs while a restarted driver marks the nodes alive. Nor is a feed that heard a status event after the poll was sent (v0.79.7, Limits below);
- the first poll it is off the roster;
- a device swap at a load (§2.3);
- the retry, when it drops the node from its queue for having no device as last loaded (v0.79.6 review).

After each roster poll that succeeds, `rearmNodeFeeds()` re-subscribes each roster node whose feeds were sent before its mark: it releases them, then makes both again by the node's device as last loaded. It also subscribes a roster node that has no feeds and none queued for the retry: a node included since the feed set was built, an evicted id back (its feeds are released at the eviction), or one that had no device then. The controller node gets none: the controller statistics feed covers it. Home Assistant's websocket does not tell a re-interview from a replacement, so both are re-subscribed: for the same object that is one release and one subscribe more. The marks are counts, not times, so a wall-clock step cannot reorder a send and a mark. A re-subscribe that fails queues for the retry and starts its timer.

It stands aside while a rebuild of the feed set runs or is owed (an entry reload latched, or the feed set torn down by a re-arm), and while another such run or the retry is out: the rebuild subscribes every node to the object Home Assistant holds then, which settles a mark made before it. Only the newest rebuild's end lets it run (v0.79.6 review): when a rebuild a reconnect superseded stands down while the new connection's is still building, it waits for that one, and so does the retry. Only the newest rebuild's failure marks the feed set down: one a reconnect superseded that fails on the new connection does not let a roster poll start a second rebuild beside the one that superseded it. A per-node subscribe that resolves after a re-arm began, or on another connection, is released and not kept. So a driver restart costs no per-node re-subscribe: its polls fail `not_loaded` while Home Assistant sets zwave_js up again, which latches the re-arm (§2.1); the poll that succeeds marks the nodes it reads not ready or with a changed status, and the re-arm runs after it, or, held by its window, keeps the latch while the nodes wait for it. A re-interview is re-subscribed once, at its start; a replacement once, or twice when the load at the end of its interview shows a swap. Once its old feeds are released and until its new ones answer, its id is out of `statusSubbed` and `statsSubbedNodes`: its EVIDENCE badges read its feeds down. The feeds are released in the order they were made, the statistics feed first unless the 60 s retry made it after the status feed, and the client drops the status feed's handler only as that feed's release starts, so an old status feed released second still delivers, and counts, while the statistics release is out. Every crossing counts against one status per node, whichever feed or poll observed it, and the re-subscribe keeps it (`countedStatus`, v0.79.8, §2.6): a crossing the old feed counted is not counted again by a poll that reads it before the new status feed answers, and one after it that no feed heard is counted by the first poll that reads it. Through v0.79.7 each status feed counted against a status of its own, seeded from the roster's last reading or, in some cases, a status carried past the release (`releaseHeard`, with `statusUncounted` marking what was not carried), and the roster counted only a node with no live status feed: depending on which feed heard what, a crossing was counted twice or not at all. Each roster poll's reading becomes the live feed's baseline for the missed-status mark unless the feed heard a status event after that poll was sent (v0.79.7; in v0.79.6, only the first poll sent after it answered): a new feed holds no status until then (v0.79.8; through v0.79.7 it was seeded), and a change made before its listener was attached reached no feed, so without the baseline a later replacement that reads as the last status heard would go unjudged. For a feed that heard every change the reading is the status it holds already (inferred, as for the missed-status mark). The feeds it makes, and the retry's, never stamp the fleet's liveness clock (§2.1): after an entry reload no poll saw, the rest of the feed set and the controller feed stay on the old objects, and the watchdog rebuilds them 10 minutes after they fall silent, as before v0.79.6, however many nodes were made again alone meanwhile.

Limits: a replacement by the same product of a failed node that read Alive and not ready, done between two polls (the `refresh_interval` option, 2 s by default) without a security bootstrap, shows no mark and is not seen; a node replaced again while it is still being interviewed, between two polls and without a security bootstrap, is not marked again unless its status changes or the load at the end shows a swap; a status change in the first poll gap after a node's status feed is made is not judged, so a replacement by the same product of a failed node that read not ready, landing between the node's two subscribes (one round trip), leaves its statistics feed on the removed node until the node is marked again or the feed set is next rebuilt; and an entry reload no poll saw costs a re-subscribe of each node it marks before the watchdog's rebuild. A status event Home Assistant sends right after a poll's answer can be handled before the poll acts on its reading: with permessage-deflate, which the client offers and Home Assistant's and the Supervisor's sockets accept by default, each frame is inflated asynchronously, one at a time, and the poll acts first, but `ws` hands each uncompressed frame of one read to its handler before the poll resumes (`statusOrderRealClient.test.ts` shows both orders with the real client; that those sockets compress every frame is inferred from the aiohttp sources). Through v0.79.6 the missed-status mark and the baseline took the event to come after the poll had acted, so such an event cost one re-subscribe more or, at a feed's first poll, gave way to the poll's older reading, which left a death queued when the node revived before the next poll. Since v0.79.7 each alive, dead, sleep or wake up event takes an order mark (`statusHeardAt`; a ready event sets no status and takes none), and a node whose status feed heard one after both a poll and the feed itself were sent (`statusSentAt`) is neither judged by that poll nor given its reading as a baseline. A replacement completed between such an event of the failed node and the poll's reading, inside one round trip, is therefore left to another mark or to the next status change of the new node that a poll reads, and so is its count. An event an earlier feed of the node delivered before the live one was sent (a node's own re-subscribe or a re-arm still releasing it) does not count as heard since: the poll's reading reflects it, and is the live feed's baseline. Each crossing counts against one status per node, whichever feed or poll observed it (§2.6, v0.79.8). Through v0.79.7 a status change made while the connection was down, while a node's own re-subscribe released its old feeds, or before a new feed's listener was attached, was lost once a new status feed answered; a crossing a live feed counted after the last reading was counted again when a reconnect's teardown, a re-arm or a failed status subscribe took the node out of `statusSubbed`; a status event read together with its own feed's subscribe answer, or heard by a feed a re-arm was still releasing, counted nothing; a replacement of a failed node was not counted for a node whose status feed was live, which left the failed node's death queued for the auto-ping runner, as did a Dead node a restarted driver read Unknown and then Alive (read Dead again, it had a second death queued); and a death queued for a node later evicted stayed queued. What still goes uncounted: a death and a revival (or a revival and a death) inside one poll gap that no live feed hears, as while the connection is down or before a new feed's listener is attached, since the readings on either side show the same status; a change no feed delivered that a roster reading shows, when a status event reversing it is heard after that poll was sent and before it acts, since the reading may be the older and is not counted, and the event finds the count at its own status; and a node's first observation, which only sets its count, so a node first read Dead (at boot, after its eviction or a home id change, or included and dead before any poll read it) queues no death; one first read Unknown and then Dead queues one. The count follows the id until the eviction: a death queued for a node that is replaced, or excluded with another node included on its id inside the eviction dwell, is cleared by the new node's first known status that is not Dead (Alive, or Asleep or Awake for a sleeping node), which counts one crossing for the id, and handed to the auto-ping runner as cleared then, as the roster does not tell the new node from the old one's revival.

`onNodeStats()` in zwaveData.ts maps the raw event into `NodeStats`. Two subtleties:

- **Node-id key drift.** `statsNodeId()` in zwaveData.ts accepts **both** `nodeId` (camelCase) and `node_id` (snake_case). Through HA 2026.8.3 the *initial* on-subscribe event carried `nodeId` while every *subsequent* live push carried `node_id`; from HA 2026.9.0 both use `node_id`. Accepting both spellings covers either: on the older releases, reading only `nodeId` would freeze every node's stats at their subscribe-time values, and on 2026.9.0 or later it would drop every event.
- **Counter validation.** `statsCounters()` in zwaveData.ts requires **all five** cumulative counters (`commands_tx`, `commands_rx`, `commands_dropped_tx`, `commands_dropped_rx`, `timeout_response`) to be finite numbers, else the event is rejected whole. Coercing a missing field to 0 would re-baseline the evidence deltas at zero, and the next real event's cumulative value would then land as one giant fabricated "valid" delta.

The `NodeStats` shape (types.ts):

```
interface NodeStats {
  rtt: number | null;                // ms round-trip
  rssi: number | null;               // last dBm (ACK RSSI, at the controller)
  lwr: RouteStat | null;             // last working route
  nlwr: RouteStat | null;            // next-to-last working route
  commandsTX: number;                // successful (OK) sends only
  commandsRX: number;
  commandsDroppedTX: number;         // ← NOT an RF-loss counter (see §2.7)
  commandsDroppedRX: number;
  timeoutResponse: number;           // ← the real reliability signal
  lastSeen: number | null;           // epoch ms: arrival of a stats event in which commandsTX/RX/DroppedRX moved; cached unmerged (see below)
}
```

**Which counters mean "heard" (v0.64.6).** Home Assistant's node statistics carry no `lastSeen`, so `onNodeStats` stamps the arrival of an event in which a counter moved. Only three counters qualify: `commandsTX`, `commandsRX` and `commandsDroppedRX` — the zwave-js increments that sit beside the driver's own `lastSeen` update (a send the node acknowledged, or a frame received from it, decodable or not). `timeoutResponse` moves when the node did NOT answer a command that expected a reply, once the report timeout (1 s by default) plus the command's round-trip time — and a nonce exchange's, when a secure send fetched one first — has passed since the acknowledgement that already moved `commandsTX`, in its own throttled statistics event. Through v0.64.5 a timeout moving alone stamped "heard" at the moment the node went silent — and auto-ping reads this stamp as a probe's answer (§11.12). `commandsDroppedTX` is excluded defensively: on zwave-js 15.27.1 a plain NoAck throws before its only increment, which runs only after a send cut short because the node's S0 nonce report or S2 SOS nonce report arrived before the ACK (RESEARCH §2.2), when the node was just heard. A replay with no movement carries the previous stamp; a first delivery stamps nothing. The evidence sampler reads this cached stamp unmerged (`isFreshSample`, §5.4). `NodeSnapshot.stats` — built by `buildNode()` through `mergedStats()`, and what the screens, health scoring, the symptom detectors and auto-ping read — carries the later of this stamp and the driver-WS `lastSeen`.

`onNodeStats` also latches `routeFailedBetween` into the evidence store, once per TX report with the exceptions below (v0.80.1): the pair is transient — the driver rewrites `lwr` from every TX report, and moves a failing route into `nlwr` when the node goes back to its stored route — so a failure is recorded when an event carries the pair on its `lwr`, that `lwr` differs from the previous event's (its route statistics were rewritten in this event), and no failure has been recorded at the node's TX count (`commandsTX + commandsDroppedTX`) yet. The TX count is the report's, not the event's: the statistics throttle can send the counter first with the old route and the new route 250 ms later with the counters unchanged, while the next report's leading half still carries the old failover route unchanged and records nothing. A failover only `nlwr` carries is recorded too: two TX reports inside one 250 ms throttle window, the failover and the return to the stored route, arrive as one event whose `lwr` is the stored route and whose `nlwr` is the failover. Its pair is recorded when that `nlwr` was rewritten in the event and is not the newest failover route the add-on saw in `lwr` or took from `nlwr`, so a failover parked after it was seen in `lwr` records nothing more, nor does the same parked route after its statistics blink out. A node whose Home Assistant device the add-on has not loaded yet (a node included or replaced since the last registry load) reads as node 0, so a parked route that names it, as a repeater or in the failed pair, is recorded again at the first event after a load names it; through v0.80.0 a failure was recorded again only when the failed pair named it, from `lwr` as well as from `nlwr`. Through v0.80.0 a pair was recorded only when it differed from the previous event's `lwr ?? nlwr` pair, so a second failover on the same hop after a return to the stored route matched the parked one and was not recorded: on the reference mesh 6 failovers on the add-on's own reads were logged in 66 h and 1 was recorded. Still read as one: a failover whose route statistics are identical to the previous failover's (the same readings to the dBm) with no other failover between them, two in a row or one the throttle folded into a return to the stored route. The first event after the node's statistics cache is empty (this add-on's first for the node, or the first after an eviction, a device swap, a home-id change or a re-discovered entry dropped the cache) is a replay of driver state, so its pair is not recorded, but what it carries is marked; a new driver (counters backwards) and every drop of the cache clear the marks. The handler also appends non-sentinel RSSI/RTT to the sparkline rings, and counts repeater-chain changes (both routes known, `isRouteChange`) into `routeChangeAccum` — except a change the add-on's own measurement routed read caused by failing over (the event carries that frame's own TX report with `routeFailedBetween` set; v0.71.0), which is recorded as a measurement re-route and not counted as route churn.

### 2.6 The status-flap subscription

`zwave_js/subscribe_node_status` is the **event-driven** flap source, and it is separate from the statistics feed for a reason: the 2-second roster poll only sees status transitions that survive a full poll interval, so a sub-2 s Alive→Dead→Alive flap is invisible to it by construction.

`onNodeStatusEvent()` in zwaveData.ts maps the event name to a status and counts every crossing of the Dead boundary:

```
name === 'dead'    → Dead      name === 'sleep'   → Asleep
name === 'alive'   → Alive     name === 'wake up' → Awake
// 'ready' and unknown events are NOT status transitions
const crossedDead = (prev === Dead) !== (next === Dead);
if (crossedDead) flapAccum[nodeId]++;
```

Every observation of a node's status moves one count per node (`countedStatus`, v0.79.8): a status event on any of the node's status feeds, and each roster poll's reading (in `refresh()`, zwaveData.ts) unless a status event heard after that poll was sent may be the newer. A crossing of the Dead boundary from the status the count stands at is counted into `flapAccum`, and a death is queued for the auto-ping runner (a revival clears it). Home Assistant sends one connection's answers and events in order and forwards a node object's events only on the feeds bound to it, so each observation is a status that object held, in order: a crossing a feed delivered is counted at the event, and the reading that reflects it counts nothing more, nor does the same event delivered by a second feed; a change no feed delivered (one made while the connection was down or before a new feed's listener was attached, a replacement of a failed node that reads Alive at once, a Dead node a restarted driver reads Alive) is counted by the first poll that reads it, which misses sub-2 s flaps. An Unknown reading never replaces a known status: a restarted driver reads a node it has not yet heard from Unknown, a Dead one included, and then Dead again or Alive, so the node's next known status counts against its last, and a node that dies and stays dead through a driver restart counts one crossing. Before the node has a known status an Unknown reading is its start, not Dead, so a node first read Unknown and then Dead counts its death, as through v0.79.7. The count survives a reconnect, a re-arm, a node's own re-subscribe (v0.79.6, §2.5 **A node's own re-subscribe**) and a failed status subscribe; it starts again for a node at its eviction and for every node at a home id change, and a roster poll that shows another network counts nothing, as its node ids name other devices (§2.5, Limits). Through v0.79.7 each event counted against its own feed's status, seeded from the roster on subscribe, and the roster diff counted only a node with no live status feed (`statusSubbed`), against the previous reading or a status carried past the node's own re-subscribe (`releaseHeard`); a Dead node a restarted driver read Unknown and then Dead had a second death queued. Through v0.79.5, after a replacement or an inclusion the id stayed in `statusSubbed` with its feed bound to the old object, and neither source counted the new device's crossings until the next rebuild of the feed set. `flapAccum` and `routeChangeAccum` are drained per evidence sample (§5.2) so that sub-window flaps are attributed to the correct window.

### 2.7 The load-bearing signal fact: TMO, not `commandsDroppedTX`

This is the correction that overturns the naïve reliability metric, documented at RESEARCH.md §0 and in the `health.ts` header comment.

**Why `commandsDroppedTX` is the wrong metric.** Reproduced against zwave-js@15.25.3: when a listening node stops ACKing, `SendData` returns `TransmitStatus.NoAck`; the driver retries `attempts.sendData` (default **3**) times, then marks the node **DEAD** (`NodeStatus 3`) and rejects the transaction. Through all of this **`commandsDroppedTX` stays 0** — the singlecast NoAck path *throws* the NOK rather than feeding it back through the message generator, so `onMessageSent` never sees it. NoAck, controller-cannot-send, and Get-timeout each incremented the counter in **none** of the reproduced cases. Worse, it *can* tick up on a premature-response abort that actually **succeeded** — on zwave-js 15.27.1 (source reading, not reproduced) only when the node's S0 nonce report or S2 SOS nonce report beats the MAC ACK; a Get's report or a Supervision Report beating it aborts the transaction before either send counter moves (RESEARCH §0, §2.2). So the counter is **near-silent for the RF failure it appears to name, and noisy otherwise** — folding it into a score would both miss real trouble and false-alarm on successes.

> **Consequence: `diurnal-degradation` is not built (decided 2026-09).** Its specification (DESIGN.md §3.3) scored night-versus-day asymmetry on `dDropTx`, the per-sample delta of `commandsDroppedTX`. Re-read at source on zwave-js 15.29.0, the counter's one increment site is still `handleSerialAPICommandResult`: a plain NoAck or a non-jammed Fail never reaches it, and an S0/S2 nonce-report race, which is a successful exchange, does. The detector would have been blind to the failures it is named for, and would have called good deliveries failures whenever it fired. The time-of-day *view* (M6's heatmap of the raw timeout rate) stays; a detector would need a different failure series, such as the flaps below.

**The two signals that are right:**

1. **Alive↔Dead status flaps** (`subscribe_node_status`, §2.6) — a listening node that fails all send retries goes DEAD. This is *the* hard link-failure event. Caveat: dead-marking happens only *when traffic is attempted* — a silent node never goes dead, so absence of dead events ≠ health. In `scoreNode` a currently-dead node is the `D` hard gate (score 0); the flap *rate* is a symptom-engine detector.
2. **`timeoutResponse`** — the node MAC-ACKed a reply-expecting command (a Get, a supervised Set, or a secure send's nonce Get), so the RF link up to the ACK demonstrably works, but the expected report never arrived; zwave-js increments this and the node **stays Alive**. It is a return-path / responsiveness problem, and it accrues only for that reply-expecting traffic. On zwave-js 15.27.1 a supervised Set travels inside a Supervision Get (`SupervisionCCGet` declares `@expectedCCResponse(SupervisionCCReport)`), so the SendData message's `expectsNodeUpdate` is true (`SendDataRequest`, or `SendDataBridgeRequest` on a controller that supports bridge sends, as on the reference mesh; the two share the method body), a missing report makes `waitForNodeUpdate` throw `Controller_NodeTimeout`, and Driver.ts `sendMessage` increments `timeoutResponse`. An unsupervised Set expects no reply of its own, so a plain one never accrues it. A secure send that holds no usable nonce (S0 with no free nonce, S2 with no usable SPAN) first sends a nonce Get, which expects a Nonce Report: if the node acknowledges it and never answers, the same timeout increments `timeoutResponse` and the command itself is never sent, supervised or not (source reading, not reproduced; every nonce Get in the reference mesh's saved driver logs was answered).

**The TMO metric.** The one shared definition lives in `responseTimeoutPct()` in health.ts:

```
export function responseTimeoutPct(stats: NodeStats): number | null {
  const tx = stats.commandsTX;
  if (tx <= 0) return null;                              // sent nothing yet
  const timeouts = Math.min(stats.timeoutResponse, tx); // clamp
  return Math.min(100, (timeouts / Math.max(tx, MIN_TX_FOR_RATE)) * 100); // denominator floored at 20 (v0.54.0)
}
```

This is **`timeoutResponse / max(commandsTX, MIN_TX_FOR_RATE)`** as a percentage. `MIN_TX_FOR_RATE = 20` floors the denominator (v0.54.0): the driver's counters reset on restart, and one timeout in two sends now reads 5 %, not 50 %. It is the single figure used by both the Overview `TMO` column and the Detail "Timeouts" row so a node never shows two numbers for the same thing. `commandsDroppedTX` is deliberately **excluded** from the score; the raw `commandsDroppedTX`/`commandsDroppedRX` counts are still rendered on the Detail TRAFFIC row as honest context, just never folded in.

Two caveats the code encodes honestly:

- **Denominator.** `commandsTX` increments *only on a successful (OK) send*, so this is timeouts-over-successes, not a true attempt-failure rate.
- **Reply-expecting numerator.** Because `timeoutResponse` accrues only for reply-expecting traffic (a Get, a supervised Set, or a secure send's nonce Get) while `commandsTX` counts all successful sends, TMO is a *conservative under-estimate* for a node whose traffic is mostly unsupervised Sets that need no nonce — an honest floor, never an over-statement.

`scoreNode()` (health.ts) consumes this as the **Response Reliability** lane (20% of the composite, 30% for Long-Range nodes where the Route weight is redistributed). It raises the `F` (flaky) flag above `TX_ERR_THRESHOLD = 0.15` and floors the lane to zero at `TX_ERR_FLOOR = 0.30`, both computed from `stats.timeoutResponse / max(stats.commandsTX, MIN_TX_FOR_RATE)` — never from the drop counter.

### 2.8 Actions: ping is a button, heal is `rebuild_node_routes`

The mutating surface lives in `zwaveActions.ts` (`createActionRunner`) and is gated by `write_actions_enabled`; every call logs its outcome into the event ring. The learned verbs also fire the M5 outcome hook; the measurement probe, the routed read, device control and config writes do not, and neither does an outcome reported as unknown. Two entries matter for this chapter's boundary:

- **Ping** is not a `zwave_js/*` WS command — it is a **button entity press**. `pingEntityOf(nodeId)` resolves the node's discovered `button.*_ping` entity, and the action calls `call_service { domain: 'button', service: 'press', service_data: { entity_id } }` (the `ping` verb in `createActionRunner()`, zwaveActions.ts). It is labelled `safe` in the catalog because it changes no data, but it is not harmless: the press is one ACK-only NoOp on the stored routes, and if it goes unanswered the driver marks the node Dead, even a working one, until something reaches it (§11.12). HA does not return the ping's result, so a success means the request was sent, not that the node answered. (The `zwave_js.ping` HA *service* is deprecated and returns nothing, which is why the button entity is the path.)
- **Heal / "rebuild routes"** is `zwave_js/rebuild_node_routes { device_id }` (the `healNode` verb, zwaveActions.ts), with the network-wide `begin_rebuilding_routes { entry_id }` / `stop_rebuilding_routes { entry_id }` variants.

Per RESEARCH.md §3.2, through today's HA-WS channel `rebuild_node_routes` and `begin_rebuilding_routes` are the *only* executable route remediations (active health checks, priority routes, neighbors, and background RSSI all require the driver-WS phase). Critically, **a route rebuild is never a runnable recommendation**: it cannot fix a physical link, it deletes manual priority routes, and it throws on Long-Range nodes — so the engine may *recommend* richly while its executable **remediation** actions stay limited to ping / refresh / re-interview / rebuild / remove-failed, all operator-launched through the Actions Menu or a shortcut key and armed by a typed CONFIRM — except ping, which the `p` key runs at once. Two opt-in engine paths also send without an operator: auto-ping (§11.12) sends pings and routed reads (`zwave_js.refresh_value`, one Get), and the refresh trial (§11.14) sends `refresh values` to a randomly chosen half of eligible `rtt-degraded` episodes. Operator device control + config writes (below) are a separate, non-remediation surface — also human-gated, never engine-initiated.

**Two menus, two blast radii (v0.24).** `buildMenu({scope})` builds either the **device** menu or the **network** menu, never a mix. A single combined menu was dishonest: its header read `target #8 Kitchen Lamp` and the rows beneath it included `Rebuild ALL routes`, an action that touches every node in the mesh. One menu, one scope, one blast radius — the device menu names its target, the network menu says `whole mesh`, and every catalog action is reachable from exactly one of them.

**Device control + config writes (v0.23).** Beyond the seven mesh-maintenance verbs, the same gated runner exposes two *operator* device actions — surfaced in the Actions Menu (§3.2), never by the engine:

- **`controlEntity(nodeId, entityId, verb)`** actuates an HA entity via `call_service`. The verb→service mapping is the pure `zwave/entityControl.ts` (`resolveService`): light/switch/fan/siren/input_boolean on/off/toggle → `homeassistant.turn_on|turn_off|toggle`; cover open/close/toggle → `cover.open_cover|close_cover|toggle`; lock/unlock → `lock.lock|lock.unlock`. `resolveService` returns `null` for any verb a domain doesn't offer, so a mismatched call (e.g. `turn_on` a lock) can never be formed. High-stakes verbs (unlock, open a garage) render a **DESTRUCTIVE** badge, but — like every menu action — all require the typed CONFIRM regardless.
- **`setConfigParam(nodeId, param, value)`** writes `zwave_js/set_config_parameter { device_id, property, [property_key], [endpoint], value }`. The `property`/`property_key`/`endpoint` come from the parameter's HA value-id (parsed by position in `mapConfigParams`, not by grabbing the key tail — which for a partial parameter is the `property_key`, not the `property`). The value is bounded before it is sent: enum parameters offer only their `states`; numeric ones are checked against the device `min`/`max`, with a signed-32-bit sanity floor when the device reports no bounds. A successful write fires `onConfigWritten`, which invalidates the node's config cache so the Detail dossier re-reads it.
- **`onNodeRemoved(nodeId)` (v0.35)** fires after a **successful** `removeFailed` and only then, calling `zwaveData.forgetNodeBaselines(nodeId)` → `BaselineStore.resetNode` (§7.1.7) and, since v0.82.0, `zwaveData.noteNodeRemoved(nodeId)`: the first roster poll that no longer lists the node hands it to auto-ping, whose summons for it goes at the next auto-ping tick instead of after the eviction (§11.12). When no poll misses the id, a device being included on it first, the first poll that reads the id anything but Dead hands it over (only a failed node can be removed), or the registry load that shows the swap (v0.82.0 review): the mark left standing made a departure of the new device's first roster blink. Once the node has left the mesh, a later re-include on the same node id is different physical hardware, and measuring it against the departed device's learned normals is how the engine manufactures symptoms out of a device swap. A **failed** removal fires nothing: the node and its history are both still present, and discarding a live node's baselines is the larger harm. The hook covers only removals issued from THIS TUI; the departed-node eviction sweep (§2.4's roster dwell — 5 minutes absent) calls the same `forgetNodeBaselines` for HA's own exclude and remove-failed (v0.35 review), and a device swap at a registry load while the add-on keeps running (§2.3, v0.79.5) calls it when the node's own device changed in Home Assistant: a `replace_failed_node` by another product, another product included on the id inside the eviction dwell, or an interview that misread the node's hardware ids. The three are idempotent. A replacement of the same product is the same device to Home Assistant and keeps the failed device's baselines, and so does one whose registry load that shows it comes after an add-on restart (§2.3): the add-on does not tell the two units apart.

Both are **operator** ops, not remediations: `run(..., learn=false)` skips the M5 outcome hook, so toggling a light or setting a parameter is never mis-attributed to an open symptom episode. `write_actions_enabled=false` hard-disables the whole runner — the menu still opens (read-only, to *read* each action's impact) but nothing executes.

### 2.9 Config knobs

**How the Configuration page is grouped — and why it is not nested (v0.27).** The options (twenty-one as of v0.81) are grouped visually by a prefix on each translation label (`Display · `, `Safety · `, `Logs · `, `Access · `, `Login gate · `, `Advanced · `). Home Assistant *does* render nested `schema:` objects as collapsible panels, so grouping the keys themselves would look tidier. It is unsafe, and the tidy version is the dangerous one.

An add-on has **no options-migration hook**, so nesting a key is a **rename** — and no merge strategy saves it, deep or shallow. The operator's value sits at the old path, which the new schema no longer declares; the new path has never been written, so it resolves to its default; and the orphaned old key is discarded as unknown. On a deployment carrying `auth_enabled: true`, `auth_require_on_ingress: true` and `write_actions_enabled: true`, regrouping those under an `access:`/`auth:` block would return the login gate to its `false` default **while write actions stayed on** — the HA sidebar and any direct console connection from Home Assistant's internal add-on network would open the TUI, lock/unlock and remove-failed-node included, with no login of the TUI's own, while the SSH listener refused every login — and do it invisibly, since `users` keeps its key so the form still shows populated rows and the "auth enabled but no users" warning never fires.

Shadow-key migration is worse, not better: `bashio::config.exists` cannot distinguish a value cleared to `""` from an absent one, and `users` is a structured list that cannot be shadowed at all, so a restrictive merge locks the operator out of SSH, the direct console and the sidebar simultaneously.

> **Never nest or rename an existing option key to tidy this form.** If a future release must regroup, it needs a major version, an explicit breaking note, and a documented manual re-entry step. `write_actions_enabled` is filed under `Safety · `, not `Display · ` — it is the master gate for mesh-mutating actions, not a display preference.

The integration boundary is tuned by these options. The run script exports each as an env var (seconds converted to ms); `config.ts` uses the code default only when the variable is absent (bare dev):

| Add-on option | Env | Internal key | Default | Effect |
| --- | --- | --- | --- | --- |
| `driver_ws_url` | `DRIVER_WS_URL` | `driverWsUrl` | `ws://core-zwave-js:3000` (empty disables; disabled in bare dev without the env var) | Read-only driver-WS client for real background RSSI, node `lastSeen`, and listening/FLiRS flags; guarded by a `home_id` cross-check (`driverHomeGuard`) that purges telemetry the moment a mismatch is proven |
| `zwave_entry_id` | `ZWAVE_ENTRY_ID` | `entryId` | empty → auto-discover | Seed the config-entry id; when set, disables self-heal re-discovery |
| `refresh_interval` (s, 1–30) | `REFRESH_INTERVAL_MS` | `refreshMs` | 2 s (2000 ms) | `network_status` roster poll cadence; also the flap-fallback resolution |
| `route_poll_interval` (s, 5–120) | `ROUTE_POLL_INTERVAL_MS` | `routePollMs` | 10 s (10000 ms) | Evidence sample cadence default (statistics themselves are push-driven, not polled) |

Statistics subscriptions are not polled. They are opened per connection and re-opened via `onReady` after any (re)auth, including the reconnect a self-heal re-discovery forces (§2.2); they are also rebuilt on the same socket after a config-entry reload or 10 minutes with no statistics event (§2.1), failed per-node feeds are retried every 60 s while any is pending (`subRetryTimer`, §2.5), and a node whose node object may be new, or that has no feeds, has its two feeds made again after the roster poll that shows it (v0.79.6, §2.5); an activity feed a rebuild could not make is subscribed after a roster poll a minute after each failed attempt (v0.79.7, §2.5), and the attempt that makes the state feed adds one `get_states` read. Apart from these, the only periodic HA WebSocket calls the data layer makes are the `refreshMs` roster poll and the slow `get_states` pass (`fetchEntityStates`), which reads battery levels and firmware-update status after each (re)subscribe and every 10 min (`ENTITY_REFRESH_MS`, v0.26) while the feeds are live. Since v0.79.5 the roster poll also asks for registry loads (`config/device_registry/list` + `config/entity_registry/list`, §2.3 **When the registry is loaded**): after each reconnect, on a node's `ready` going false→true and when a poll succeeds after failed ones, at most one of these a minute (measured on the wall clock, so a clock step can let one through sooner), so a node whose ready flaps or a link that keeps failing repeats them up to once a minute; once per roster node with no own-device record of this network while it stays on the roster; for an evicted id back on the roster; and when the poll that binds the home id follows a load that admitted another home id's devices. A re-arm for a dead statistics feed asks for one too (§2.1). Auto-ping, when enabled, adds its own probe calls (§11.12), and the refresh trial, when enabled, its `refresh values` (§11.14). Separately, the states publisher POSTs the engine's conclusions to HA's REST API every 30 s (§12.11).

## 3. The Control-Room TUI: Screens, Navigation & Rendering

The TUI is the human-facing half of the add-on: an instrument-panel–style console that renders over SSH or an xterm.js WebSocket, driven by one per-session state machine. This chapter documents the rendering substrate — the nine screens, the key map that moves between them, the shared frame contract every screen wears, the ANSI-aware layout primitives and terminal gauges they draw with, the width-responsive Overview table, and the anti-flicker draw loop that repaints once a second without smearing. Three of the nine screens — **Remedy**, **Interference** and **Engine** — are the front ends of the remediation engine and get their own chapters; here they appear only as members of the registry and targets of the key map.

Everything in this layer is **pure render over cached data**. The screen functions receive a `DataProvider` whose accessors return the last cached values (`server/src/types.ts`, the `DataProvider` interface) and must never recompute Z-Wave state inside `draw()`; some accessors still fold held state inside the frame that asks (among them `interference()`, memoised for 10 s and until the next engine tick, `routeStability()` and `engineStatus()`; §1). The single source of truth for "what nodes, in what order" is `visibleNodes()` in `server/src/telnet/input.ts`; the session computes it once per frame and hands the same array to every screen so a selection index means the same node everywhere.

### 3.1 The screen model & render dispatch

The set of screens is a closed union in `server/src/types.ts`:

```ts
export type ScreenView =
  | 'overview' | 'detail' | 'controller' | 'topology'
  | 'heatmap'  | 'log'    | 'remedy'     | 'interference'
  | 'engine';

export const SCREENS: ScreenView[] = [
  'overview', 'detail', 'controller', 'topology',
  'heatmap',  'log',    'remedy',     'interference',
  'engine',
];
```

`SCREENS` is ordered so its **array index + 1 is the number key** that jumps to it (see §3.2). `SCREEN_LABEL` in `server/src/telnet/screens/index.ts` maps each id to a human tab label (`overview → 'Overview'`, …).

`renderScreen(ctx: ScreenCtx)` (same file) is a thin dispatcher: a `switch` on `ctx.view.screen` calls the matching `render*` function and returns its `string[]` (one styled string per terminal row). The `default` arm assigns `ctx.view.screen` to a `const _never: never` — an **exhaustiveness guard**: adding a new `ScreenView` without wiring a case fails the typecheck rather than silently falling back.

| # / key | screen | renderer (file) | role |
|---|---|---|---|
| `1` | overview | `screens/overview.ts` | home: worst-health-first node table |
| `2` / `⏎` | detail | `screens/detail.ts` | per-node dossier overlay |
| `3` / `c` | controller | `screens/controller.ts` | controller + whole-mesh roll-up |
| `4` | topology | `screens/topology.ts` | hop-bucketed route tree + repeater load |
| `5` | heatmap | `screens/heatmap.ts` | SNR-margin heat strip by HA area |
| `6` / `e` | log | `screens/log.ts` | live activity stream |
| `7` / `y` | remedy | `screens/remedy.ts` | *(engine — Chapter on Symptoms/Remedy)* |
| `8` / `f` | interference | `screens/interference.ts` | *(engine — Interference chapter)* |
| `9` | engine | `screens/engine.ts` | *(engine — §4.15)* |

Overview is the **home**; the other eight render as full-frame overlays over it. The context object each renderer consumes is `ScreenCtx` (`types.ts`):

```ts
interface ScreenCtx {
  view: ViewState;              // per-session screen/selection/filter/sort/size
  data: DataProvider;           // cached accessors
  visibleNodes: NodeSnapshot[]; // the ONE sorted+filtered list
  filtering?: boolean;          // '/' capture mode is live (shows the cursor)
  actionsEnabled?: boolean;     // write_actions_enabled → offer the Actions row
}
```

### 3.2 Navigation: the key map

Both transports parse their wire bytes down to the **same** `InputEvent` union and feed them to one binding table, so keys live in exactly one place. The union (`types.ts`):

```ts
type InputEvent =
  | { type: 'char'; ch: string }
  | { type: 'arrow'; dir: 'up' | 'down' | 'left' | 'right' }
  | { type: 'enter' } | { type: 'tab' } | { type: 'escape' } | { type: 'ctrlc' };
```

The SSH transport's parser (`server.ts`, `parseInput`; it also stripped telnet IAC framing until v0.76.1) recognizes a **bare** CSI/SS3 `A/B/C/D` as an arrow (longer sequences — modified arrows, bracketed paste, mouse — are swallowed). The xterm parser (`wsConsole.ts`, `parseXtermData`) mirrors it; both transports deliver the window size out of band. Feeding both into `TuiSession.feed()` keeps navigation transport-agnostic.

**Dispatch order.** `TuiSession.feed()` (`session.ts`) gates keys through session-owned modes before the generic map ever sees them: `ctrlc` (universal disconnect) → `denied` → login gate → `/`-filter capture → `Z`/`z` on ENGINE (pause every autonomous write, v0.72.0; either case since v0.74.2) → action-in-flight (all keys swallowed but `Esc`, which detaches the action) → **config value-picker (v0.23)** → pending type-CONFIRM → dismiss action notice → Actions Menu → `a`/`A` open menu → mutating shortcut keys (only when `actions.enabled`) → finally `applyKey(view, ev, data, log)` in `input.ts`. The value-picker + type-CONFIRM sit *ahead* of the menu-open, so `a` can never re-open the menu while a confirm or a value entry is in flight. Inside `applyKey`, the **Log, Detail, Topology and Remedy screens get first refusal** via `applyLogKey` / `applyDetailKey` / `applyTopologyKey` / `applyRemedyKey` (each owns its own cursor/scroll and keys), returning `null` to fall through to the generic handler for anything it doesn't claim.

**The generic key map** (`applyKey`):

| Key(s) | Action |
|---|---|
| `1`–`9` | `view.screen = SCREENS[n-1]` when `n-1 < SCREENS.length`; `9` is ENGINE (v0.41.0) |
| `⏎` (Enter) | drill into **detail** for the selected node (no-op if the list is empty); resets the dossier scroll to the top |
| `/` | hand control to the session's filter-capture loop (`{filter:'start'}`). **Overview only, and only once the roster has loaded** (v0.24): the loading card has no prompt to echo into, so a capture there would swallow keys invisibly |
| `↑↓`/`j`/`k` on **Remedy** | move the symptom cursor (v0.24) — **this cursor is what `a`/`p` target on that screen** |
| `↑↓`/`j`/`k` on **Topology** | scroll the route tree (v0.24); `space`/`b` page, `g`/`G` top/end |
| `↑`/`k` | move selection cursor up · `↓`/`j` down (`moveSelection`, clamped to the visible list) — **on Detail these scroll the dossier instead**, see below |
| `←`/`→` | reserved (no-op) |
| `a`/`A` | open the Actions Menu (intercepted by the session, not `applyKey`). **Scoped by screen (v0.24):** on Overview / Detail / Remedy / Log it opens **DEVICE ACTIONS** for the node under the cursor (maintenance + DEVICE CONTROLS + CONFIGURATION); on Controller it opens **NETWORK ACTIONS** (mesh-wide). Anywhere else it names where the actions live rather than opening a mis-scoped menu |
| `c` | jump to **controller** · `e` → **log** · `y` → **remedy** · `f` → **interference** |
| `d`/`D` | cycle the log's date-range filter (Log screen only) |
| `Esc` | dismiss any overlay back to **overview**; on the overview home, **clear a committed filter** (v0.24) — no-op only when there is neither |
| `o`/`O` | toggle the log's `errorsOnly` filter — **Log screen only** (v0.24), and it resets the cursor/anchor to newest |
| `p` `i` `h` `R` `x` | mutating actions — **no-op with a hint** unless `write_actions_enabled` (see below) |
| `q`/`Q` | on an overlay → back to overview; on the overview home → **quit** (`{quit:true}`) |
| `s`/`S` | cycle sort key through `SORT_ORDER` and reset selection/scroll to top |
| `t`/`T` | toggle `signalDisplay` between `'margin'` and `'dbm'` |

`SORT_ORDER = ['health', 'id', 'name', 'rssi', 'seen', 'symptom']`. `visibleNodes()` applies the substring filter (over name / id / manufacturer / model / status label) first, then sorts: `health` worst-first by `data.scoreFor().score`, `rssi` weakest-first, `seen` most-stale-first, `symptom` (v0.58.0) crit-symptom nodes first, then nodes with any lesser symptom, then the rest, worst score first within each group — each with a `nodeId` tiebreak. RSSI sorting/scoring skips the driver sentinels `{127, 126, 125}` — `effectiveRssi()` maps a null or sentinel reading to `-999` so unknown-signal nodes surface at the "weakest" end rather than being treated as strong.

**Mutating keys are recognized but inert when write actions are off.** `applyKey`'s `p/i/h/R/x` case logs *"'x' is a mutating action — enable write_actions_enabled in the add-on config to unlock"* and returns no-redraw, so the muscle-memory is correct even though nothing actuates. When `write_actions_enabled` is set, the session intercepts these **before** `applyKey` and routes them through `beginAction()`: `i`/`h`/`x`/`R` arm the type-CONFIRM modal, while `p` (ping, the one `safe` action) runs at once with no CONFIRM box (§11.6). This is the engine's **advisory** posture in the UI layer (DESIGN §1): every operator-initiated mutating path except that ping ends at a human typing the confirm word. (The two non-UI exceptions, auto-ping and the refresh trial, are documented in §11.12 and §11.14.)

**The Actions Menu (v0.23) — mesh actions + device control + config.** Opening the menu (`a`) on a node builds a frozen snapshot (`openMenu`) of the **DEVICE ACTIONS** menu, in three labelled groups: **MAINTENANCE** (the mesh-maintenance catalog), **DEVICE CONTROLS** (one row per controllable entity × verb, from `buildEntityRows(data.entityStates(node))`), and **CONFIGURATION** (one row per *writeable* parameter, from `buildConfigRows(data.configParams(node).params)`). On the Controller screen the same key opens the **NETWORK ACTIONS** menu instead: a separate frozen snapshot holding only the **MESH-WIDE** group: rebuild-all or stop, exactly one of pause or resume automatic writes (v0.72.0; resume while a pause set from this TUI holds, or one whose Home Assistant toggle has gone missing), and the mesh-identity answers while a decision is pending. The two menus never mix (§2.8). Each `MenuItem` carries a `payload` (`catalog` | `entity` | `config`) that `selectMenuItem` dispatches on: a catalog/entity row arms the type-CONFIRM directly; a **config** row first opens the **value picker** (`ParamEdit`) — an enum parameter lists its `states` (↑↓ to choose, cursor starting on the current value); a numeric one accepts typed digits validated against `min`/`max` (with a signed-32-bit sanity floor when the device reports no bounds) — and only then arms the CONFIRM. The menu window-scrolls around the cursor so a long list (many entities + parameters) always keeps the highlight on screen. A degenerate enum (empty/non-numeric `states`) safely falls back to numeric entry rather than presenting an empty option list.

**Filter-capture mode** is session-owned (`this.filtering`, not in `ViewState`) so it survives independent of screen state. `handleFilterKey` appends printable chars (`' '..'~'`) to `view.filter`, Backspace/DEL deletes, Enter commits (and clamps the selection), Esc cancels and clears; every mutation resets `view.selected = 0`. While capturing, Overview's `rightStatus` renders a live `FILTER "…"▏` token with a steady bold-yellow cursor bar.

**The Log screen's private navigation** (`applyLogKey` in `input.ts`) runs a second cursor (`view.logCursor`) over the date/severity-filtered event list: `j/k` or arrows move one row, `space`/`b` page (page size = `logLayout(rows).listRows - 1`), `g` jumps to newest and resumes follow-tail, `G` to oldest, `Enter` opens the associated node's Detail, `o` toggles errors-only, `m`/`M` acknowledges the selected error (releases its bold-red latch for every session, v0.33 — §3.7), `d` cycles `LOG_RANGE_ORDER` (`all → hour → 24h → today → yesterday → 7d`). The cursor is anchored by the event's stable `seq` (`syncLogCursor`), so new events prepending to the newest-first ring never drift the highlight.

**The Detail screen's private navigation** (`applyDetailKey` in `input.ts`, v0.22) owns the dossier scroll (`view.detailScroll`, the first visible body row) because the per-node dossier is now taller than a terminal: `↑`/`↓`/`j`/`k` scroll one row, `space`/`b` page (≈ `rows − 4`), `g`/`G` jump to top/bottom. The command bar names `[␣/b] PAGE` and `[G] END` beside `[↑↓] SCROLL` (v0.80.0) — EVIDENCE is below the fold at 80x24 for every device shape, and the bar named only the one-row scroll; at 80 columns all caps fit, and narrower these two are the first shed, with `+2`. Because scrolling claims `j/k`, **node stepping moves to `<`/`>`** (with unshifted `,`/`.` aliases), which advances/retreats `view.selected` and resets `detailScroll` to `0` so a new node opens at its header. Every Detail entry path — `Enter`, the Log-screen jump, `<`/`>`, and the `2` screen key — resets `detailScroll` to `0`. The renderer clamps `detailScroll` to the real content height and **writes the clamped value back** into the view each frame (the same sticky-window pattern the Log screen uses for `logScroll`), so the input layer never needs to know how tall the dossier is; the current window rides as an `a–b/N` token in the title rule.

### 3.3 The shared frame() contract

Every content screen wears one frame, produced by `frame(view, data, opts)` in `server/src/telnet/chrome.ts`. Its guarantee is exact: **it returns EXACTLY `view.rows` lines, each ≤ `view.cols` visible columns.** The screen supplies only its body; the frame owns the chrome.

```ts
interface FrameOpts {
  title: string;         // section name in the title rule
  rightStatus?: string;  // far-right token on the rule (count/filter/rebuild)
  telemetry?: string;    // optional labelled strip under the rule
  body: string[];        // styled body lines (padded/clamped to fit)
  keys: ReadonlyArray<Keycap>;  // [key, label, dropPriority?]
  keysReserve?: number;         // columns held back for a token appended after the bar
}
```

Frame layout, top to bottom:

1. **Row 0 — masthead** (`masthead()`): product ident `ZWAVE·JS MESH DIAGNOSTICS` on the left. On the right: the link tag and, when one applies, a single alarm chip (`⚠ NO STATS Nm` once the statistics feed has been silent past `STATS_STALE_MS`, 10 min, v0.61.0; otherwise `⚠ AUTO-PING <SUPPRESSION>`, with the pause's age when paused). These two are never shed. They are followed by the log-correlatable timestamp `YYYY-MM-DD HH:MM:SS` and then `HOME <id>`, which are dropped whole from the end (HOME first) when the cluster does not fit. There is no fixed column gate. `lr()` stretches the gap so the right cluster is flush-right.
2. **Row 1 — title rule** (`titleRule()`): `── TITLE ─────…` with `rightStatus` pinned *outside* the cyan rule fill (`fill = cols − visLen(head) − rightW`) so a status token can never be buried by the dashes.
3. **Optional telemetry strip**: `truncate(opts.telemetry, cols)` — a row of `LABEL value` fields (`field()` = grey label + coloured value) joined by a 4-space gutter (`fieldStrip()`).
4. **Body**: padded/clamped into the remaining height. `bodyCap = max(0, rows − top − 1)`, where `top` is the number of chrome rows already pushed (2, or 3 with telemetry) and the `−1` reserves the command bar. Each body line is `truncate(body[i] ?? '', cols)`; short bodies are padded with empty strings. A body taller than `bodyCap` is disclosed rather than clipped: its last row becomes `↓ N more lines hidden — enlarge the terminal`.
5. **Last row — command bar** (`commandBar()`): `[K] LABEL` keycaps (cyan bracketed cap, grey label) fitted as whole caps. The gutter tightens 3 → 2 → 1 spaces; then caps with a `dropPriority` drop (highest first, then rightmost) behind a grey `+N`; then protected caps drop from the front so `[Q]` survives longest. A last-resort clip never leaves a dangling `[`.

A final `out.slice(0, view.rows)` is a belt-and-suspenders clamp. The **link state** shown in every masthead is derived once by `linkState(data)`: `offline` if `lastError() != null`, `stale` if `lastUpdated()` is null or older than **30 000 ms**, else `online`.

Screens whose bodies can overflow size their own body budget: Controller and Topology `bodyCap = max(1, H − 3)`, Heatmap `areaCap = max(1, H − 5)` (its telemetry strip and legend take two more rows), Log `logLayout(rows).listRows` (`max(1, rows − 3)`, less a separator and the 9-row detail pane on a frame 22 rows or taller), and Detail `max(1, H − 3)`, one row fewer while a verdict is pinned in the telemetry slot. Most emit a `…N more` marker or a scroll window rather than letting `frame()` silently clip real data; **Detail scrolls** its full-height dossier and pins the flag legend as the last body row (see §3.7).

### 3.4 ANSI-aware layout primitives

`server/src/telnet/ansi.ts` provides width-correct string ops: SGR colour escapes don't count toward layout width, and only single-cell BMP glyphs are used, so JS `.length` (after stripping escapes) equals on-screen columns.

- `visLen(s)` — visible width, stripping `/\x1b\[[0-9;]*m/g`.
- `truncate(s, width)` — cut to a visible width, **keeping escapes intact and appending `RESET` at the cut**. (This trailing RESET is why the selected Overview row can't embed styled cells — see §3.6.)
- `padEnd` / `padStart` / `center` / `lr(left, right, width)` — all measure with `visLen`, so colour never skews alignment. When the two sides can't both fit, `lr` keeps the right operand whole and shortens the left; it clips the right only when the right side alone is as wide as the frame.
- `clipWords(s, width)` — clips by dropping whole words and marks the loss with ` …` (two columns reserved; a single word too long to keep is cut with a flush `…`), closing any SGR span the clip orphaned (v0.56.0).

The colour palette is `c.*` — atomic SGR spans that **must not be nested** (an inner RESET would clear the outer):

| Helper | SGR | Semantic use |
|---|---|---|
| `c.blue` 94 / `c.cyan` 96 / `c.white` 97 / `c.grey` 90 | | LR / info-structure / value / chrome |
| `c.dim` 2 / `c.bold` 1 / `c.label` 96 | | — |
| `c.invert` | 7 | selected menu tab / node row |
| `c.red` 91 / `c.green` 92 / `c.yellow` 93 | | fault / ok / warn |
| `c.redB/greenB/yellowB/cyanB/whiteB` | `1,9x` | bold emphasis |

`BOX` supplies the double-line control-room border (`╔╗╚╝║═╠╣`) plus light internal rules (`─│`). The module also defines the terminal-lifecycle escapes the draw loop relies on: `ENTER_ALT_BUFFER`/`EXIT_ALT_BUFFER` (`?1049h/l` — redraws can't smear into scrollback), `BEGIN_SYNC`/`END_SYNC` (`?2026h/l` — synchronized atomic frames; no-ops on terminals that don't recognize them), and `HIDE_CURSOR`, `CURSOR_HOME`, `CLEAR_EOL`, `CLEAR_BELOW`.

### 3.5 Gauges & sparklines

`server/src/telnet/gauges.ts` returns strings of **known visible width** (colour excluded) so callers can place them in fixed columns without ever overflowing. All fractions pass through `clamp01(x)` = non-finite → 0, else clamped to `[0,1]`, which protects the width contract from a NaN input.

- `zoneColor(frac)` — traffic light: `≥0.66 green`, `≥0.33 yellow`, else `red`. The Overview's `bandFrac()` maps signal metrics onto this 0.66/0.33 split to set how many bars light; the Overview colours those bars with the label's own band (§3.6), not with `zoneColor`.
- `vblock(frac)` — one of `▁▂▃▄▅▆▇█` (U+2581..2588), `' '` at ≤0; the Overview score cell's at-a-glance level.
- `sparkline(values, width, {min,max,color})` — one block cell per resampled sample, last-value bucketed to `width`, auto-scaled to the data range. A **flat** (all-equal) series renders as a mid-height grey line (`BLOCKS[3]`) rather than a red row of lowest blocks; colour otherwise tracks the **last** value's position in range. Leading `·` dim dots fill while history is short.
- `brailleSparkline(...)` — 2 samples per cell (2×4 dot matrix, U+2800..), filled bottom-up so a low value is a short mark at the cell bottom (matching the block sparkline, not inverted).
- `signalBars(frac, bars=4, colorOverride?)` — WiFi-style ascending glyphs (`▁▃▅▇` at 4 bars); lit fraction coloured, remainder grey.
- `meter(frac, width, {color, dir})` — horizontal fill bar; `dir:'lowGood'` inverts the colour mapping (used for drop%/error-rate where empty is good).
- `gauge(frac, barWidth, label, opts)` — `[██████░░] label`; total width `barWidth + 3 + label.length`.
- `heatCell(frac, {none, color})` — a single shade block `░▒▓█` whose density tracks the fraction and colour is caller-supplied or `zoneColor`; `none:true` → grey `·` (no reading).
- `chartRows(values, width, height, {min,max,color,colorFor})` — **v0.28**: the same series a `sparkline` compresses into one row, drawn across `height` rows at sub-cell resolution (each row is 8 levels, so a column is measured in eighths and split into full cells plus one partial cap). Scaling follows the `sparkline` rule — auto-scale over what is **drawn**, never over samples that have scrolled off, or a long-past extreme flattens the visible trend against an invisible one. `values` accepts `null`: a null is **not** zero but "not measured", it holds its position so columns stay aligned with any axis or strip beside the chart, and it is marked with a `·` on the **baseline only** (a full column of dots would itself read as data). `colorFor(v)` colours each column by its own band, which a chart drawn above a banded strip must do or the two contradict each other for the same number.
- `spinner(nowMs)` — braille spinner advancing at ~120 ms/frame; `fmtElapsed(ms)` → `45s` / `3m12s` / `1h05m`.

**Column composition (v0.27).** `chrome.ts` adds `hstack(cols, gap)` and `splitCols(total, n, gap, min)`. `hstack` returns a block whose height is the **tallest** column with the rest blank-filled, and every row exactly `Σw + gap × (n−1)` visible columns: each cell is truncated to its **own** width and padded back up, so a long line can never shove its neighbour rightwards, and the padding is ANSI-aware so a cut cell cannot leak an unterminated colour across a boundary. `splitCols` returns nothing rather than dividing a frame below a usable pane width — the caller's signal to fall back to fewer panes, because density bought by truncating values is not density.

> **Use it on lists, not on blocks.** Content must be **built at the column width**, never rendered at the frame width and cut afterwards: `hstack`'s trim is left-anchored and takes whatever a row right-aligned. Detail's entity and parameter lists are the right case (short rows, one per line, wasting width). Controller and Interference are not — v0.28 tried it, measured it, and reverted it: their blocks are gauges, bar rows and field strips *designed* to use width, so narrowing costs information. The check that settles it is **ink**: layout alone cannot change the number of characters drawn, so a drop means characters were destroyed and a rise means information was added.

### 3.6 Width-responsive Overview

`renderOverview` (`screens/overview.ts`) is the densest screen and the one that most exploits the width contract. It builds a responsive column set with `layout(W, mode)`, where each `ColSpec` carries `{key, w, align, header}`:

```
add('cursor',1,l) ('id',4,r) ('status',2,l) ('name',16,l→FLEX) ('score',4,r) ('signal',12,r)
MID (W ≥ 104):        + ('rtt',6,r) ('tmo',5,r)
add('hop',4,r)
WIDE (W ≥ 140):       + ('route',16,l)
W ≥ 75 (not NARROW):  + ('rate',5,r) ('seen',5,r) ('batt',4,r)
add('flags',10,l)       // 9 FLAG_ORDER glyphs + 1 symptom mark — never clipped
MID:                  + ('trend', wide?16:8, l)
```

The breakpoints are `NARROW_COLS = 75` (below it RATE · SEEN · BATT drop so the triage columns and FLAGS always fit), `MID_COLS = 104` (unlocks RTT · TMO · TREND) and `WIDE_COLS = 140` (adds ROUTE plus a wider name/trend). The **NODE column then flexes** to absorb all remaining width: `name.w = clamp(W − fixed, 14, 64)` (cap raised 40 → 64 in v0.27, below), where `fixed` is the sum of every other column plus one space per separator — so the table fills the terminal instead of stranding the right half. Columns join with single-space separators (`joinCells`), right- or left-padded by `padStart`/`padEnd` per the `align` flag.

**The selected-row plain/coloured duality.** A normal row renders each cell with `c.*` colour. The selected row is drawn in inverse video (`c.invert`), and **no embedded SGR/RESET can survive inside the invert** — so every graphic cell is built in two forms of identical visible width: a `colored` string and a `plain` string (ANSI stripped). The selected branch hard-slices each plain cell to its column width *before* `joinCells` so the join can only pad (never call `truncate`, which would inject a RESET that breaks the inverse bar mid-row). This is why the score cell is `vblock + padStart(round(score),3)` (a fractional score is rounded to hold the 4-cell width) and the signal cell caps its dB label at 7 chars.

**Graphic cells sit on top of already-correct data.** The signal column is `signalBars(4) + ' ' + right-aligned dB` where bars and text reflect the *same* quantity: SNR margin (`rssi − noise`) in `margin` mode, RSSI in `dbm` mode, toggled by `t`. `bandFrac(v, yellow, green)` maps a metric onto the 0.66/0.33 breakpoints to set how many bars light (`rssi` band `−88/−70`; `margin` band `WEAK_MARGIN_DB`/17, i.e. `7/17`, the same 7 dB at which the `W` flag fires). The bars take the label's own band colour (`rssiColor`, or `marginColor` with its four bands), grey on a routed node, rather than `signalBars`' internal `zoneColor`, so glyph and number always match. A right-hand RSSI micro-sparkline (`sparkCell`) only appears on mid+ terminals and is coloured by the last sample's **absolute** band (`rssiColor`) rather than the relative-window default, so a healthy-but-flat node doesn't read red. Missing readings (`rssi` null or sentinel) render blank bars + `—`.

**Column semantics worth noting:** the **TMO** column is `responseTimeoutPct(stats)` = `timeoutResponse / max(commandsTX, MIN_TX_FOR_RATE)` — the real RF-reliability signal — **not** `commandsDroppedTX`, which stays near-zero on RF ACK loss (a lost link marks a node *dead* while the drop counter never moves; RESEARCH.md §0). `RATE` maps `protocolDataRate` via `{1:'9.6k', 2:'40k', 3:'100k', 4:'LR'}`. `ROUTE`/`HOP` read the LWR repeater chain; Long-Range nodes show `·LR` / `direct·LR`.

**Summary telemetry strip** (`telemetryStrip`): `NODES / ONLINE / DEAD / ASLEEP / FLAKY` counts, a red `CRIT` count right after `DEAD` while any symptom is critical (v0.80.0 — the count REMEDY's summary line calls `N critical`, mesh-wide symptoms included; the roster's `!` mark is per row, so with the default health sort a crit on an A-scored node sat below the fold at 80x24 and 120x40 with nothing else on the frame naming it, and `fieldStrip` sheds from the end, so an appended field was the one dropped at 80 columns; absent at zero, so a healthy strip is unchanged), an `UNKNOWN` count when any node's status is Unknown, a `NOISE` field (`-95 dBm assumed` in grey when `hasRealNoise()` is false — the assumed floor is named, not hidden), a `FAILING` count when any node not already counted as dead, flaky or unknown grades F (v0.52.0), and a `MESH ████░░ NN%` meter where `meshFrac = (total − dead − flaky − unknown − failing) / total`. **Right-status** (`rightStatus`) prioritizes: a live `/` filter capture → link-lost/roster-stale warning → an animated `⠋ REBUILDING ROUTES 3m12s` token (a braille spinner, plus the elapsed time when the rebuild's start is known) while `controller.isRebuildingRoutes` → a committed filter token → empty.

**Scrolling.** `windowStart(selected, scroll, total, cap)` (exported and reused by the Log screen) computes the first visible index so the cursor stays in view: it clamps `scroll`, pulls the window up if `selected < start`, pushes it down if `selected ≥ start + cap`, and bounds it to `max(0, total − cap)`. Overview's body cap is `max(1, H − 5)` (4 chrome rows + command bar); a `(first–last/total)` position counter (e.g. `(12–28/39)`) is appended after the command bar only while the roster overflows; the bar reserves its columns, dropping whole keycaps to make room, and the row is re-truncated to width. Empty/loading states route to `centeredNotice()`, a framed `BOX` card that also backs the other screens' notices.

**Mesh roll-up (v0.27).** Below the roster the Overview draws a compact roll-up — member count and alive/dead/asleep/unknown tallies, an A–F grade distribution, and a worst-nodes work queue — funded **strictly by surplus**: it is drawn only when every visible node already has a row *and* rows remain, so it can never push the roster into scrolling. Membership matches the Controller screen's NETWORK HEALTH exactly (node 1 excluded — this is the mesh the controller serves, not the controller itself), because two screens reporting different mesh totals would be a worse defect than the blank rows this replaced. Its grade colours come from the roster's own `scoreColor` via each grade's real band floor (`gradeFor`: A≥90, B≥80, C≥70, D≥55, else F) rather than a second letter→colour table. The `NODE` column's cap rose 40 → 64 in the same release: the fixed columns and separators total 107, so the old cap froze content at 147 columns and left 53 dead columns on every body row at 200 wide.

### 3.7 The other screens at a glance

Each overlay reuses `frame()`, `centeredNotice()`, the `c.*` palette and the gauges, and each guards its own height so real data survives a short terminal.

- **Detail** (`detail.ts`) — a **scrollable eight-section per-node dossier** (IDENTITY / LIVE LINK / **LIVE ENTITIES** / **CONFIG PARAMETERS** / ROUTES / TRAFFIC / **EVIDENCE** + a pinned flag legend, which reads `RF health nominal` for an unflagged node only when its score is 80 or more — below that, `no flag threshold crossed — the score is lost in sub-threshold lanes (see RTT/Margin/Timeouts/LWR)` or a shorter whole form, since no flag means no lane crossed its own threshold, not that nothing is wrong, and an unflagged 66/D read *nominal* under `SCORE 66 (D)`; the route lane's hop count and data rate are on the LWR row; v0.80.0). As of v0.22 the dossier is taller than a terminal, so the body scrolls (`view.detailScroll`, §3.2) instead of shedding graphics: the health/battery gauges, SNR meter, and RSSI/RTT/coarse trend sparklines are all kept as scrollable rows (a graphic still returns `null` and is skipped when it can't fit its *columns*). **LIVE ENTITIES** joins the HA entities in the node's entity list (§2.3: not every device filed under the node id contributes to it) with their current state via `data.entityStates(nodeId)`, formatted per-domain by the pure `formatEntityState()` — a light's `on · 72%`, a sensor's value + unit, a `binary_sensor` read through its `device_class` (motion → *detected*, door → *open*), climate mode + setpoint/current temp, cover open/closed + position, lock state, firmware-update availability, and a button/event's last-fired age. **CONFIG PARAMETERS** lazily fetches the device's Z-Wave configuration via `data.requestConfigParams(nodeId)` / `data.configParams(nodeId)` (see §2.3) and lists each parameter's label · value + unit · enum meaning, marking read-only params `(ro)`; it shows an honest *loading / unavailable / none* line while resolving. **EVIDENCE** (v0.35) is the section about the *engine* rather than the node: everything above it is what the device reported, and this is whether anyone was listening. It reads `DataProvider.evidenceCoverage(nodeId)` (§5.7) for the cumulative sample count, the **fresh** share, and a live/down badge per feed; `evidenceCoarse(nodeId)` for the persisted history span; and `rssiNormal(nodeId)` for the engine's own learned yardstick. Since v0.71.0 the sweep's **Probes** row is followed by a **Frame** row — `all NoOp pings: reached = on a stored route`, `all routed reads: reached = by any route, reply or not`, or the lifetime tally split `read k/a (p%, any route) · ping k/a (q%, stored routes)` with each rate toned on its own, the longest whole form that fits — and, above zero, a **Rerouted** row counting sweep reads that failed over from a stored route (§11.12). Three honesty rules govern it. (1) A node whose status **and** stats feeds are both down is named a **MONITORING HOLE** in red — silence from an unwatched node is not health, and every quiet verdict elsewhere on the dossier silently depends on the opposite. (2) The fresh share is labelled **lifetime** and toned by band (≥80 % green, ≥40 % yellow, below that red) — the counters are cumulative since first sight, so this is a *chronic* share that cannot move fast; a node that went stale yesterday still shows last month's green here, and the label says so rather than implying a now-reading (v0.35 review). Zero samples renders a dash, never a confident `0 %`. Since v0.80.0 the Probes row carries its window on the value — `84/98 reached (86%, lifetime) · 31 self-proven` — because the counters are cumulative and the only word that said so was the pre-v0.40.2 caveat three rows below, which retires for a node first seen after the epoch; it takes the longest whole form that fits (`84/98 (86%, lifetime)` at 40 columns) and sheds the self-proven count with `+1`. Since v0.74.1 the Probes, Samples and Frame rows print shares through `honestPct`: `100%` only when every one counted, `0%` only when none did, and a share that merely rounds to either end reads `>99%` or `<1%` (474 of 475 used to print `100%`). (3) An **un-graduated** baseline says `still learning · Nd so far — not yet a yardstick` rather than quoting a median (for RTT, since v0.79.0, `— held to the 300 ms ceiling meanwhile` where the ceiling judges the node, followed by the coarse tier's count of route changes; `no normal yet — held to the 300 ms ceiling meanwhile` for a node the store has never folded; a capped learned line ends `· line capped at 300 ms`): quoting one is indistinguishable on screen from a learned band and is actionable exactly when it must not be. A graduated band is suffixed `· this time-of-day band` — the store keeps a separate normal per 4-hour band and the row answers for the band containing *now*, so the same node legitimately shows a different yardstick at 3 am and 3 pm; unlabelled, that read as the baseline contradicting itself. The `History` figure is labelled a **span** (first persisted bucket to now), not coverage — an observation gap lives inside it. And the feed badges mean *subscription AND socket*: the idempotency sets survive a disconnect, so unguarded they would glow green through the largest monitoring hole there is — an HA-socket outage — which is exactly when the MONITORING HOLE line must be able to fire. IDENTITY additionally carries the **HA device id** (v0.35) — the string a `device_id:` automation target needs, omitted rather than blanked when the registry join failed. TMO here is the same `responseTimeoutPct`; the raw `commandsDroppedTX/RX` counters live honestly in TRAFFIC. Long-Range nodes show `direct to controller (Long-Range star)` instead of a mesh route. The Detail screen itself is **read-only** — it surfaces state + configuration but changes nothing; *acting* on a device (turning it on/off, unlocking a lock, writing a config parameter) is done from the **Actions Menu** (`a`), behind the write-actions + type-CONFIRM gate (v0.23, §2.8).
- **Controller** (`controller.ts`) — node 1 plus a mesh roll-up: IDENTITY (home id in hex+dec, RF region, fw/SDK, primary/SUC/SIS roles), a **rebuild-routes banner present only while rebuilding** (honest elapsed time + an indeterminate sweep bar — HA exposes only the boolean, never a fake %), a **CONTROLLER FRAMES (host↔stick)** counter grid whose reliability gauge fills with the SUCCESS rate (v0.24 — it previously filled with the error fraction, so a flawless link drained the bar to empty) and counts only true serial faults (dropped TX/RX, NAK, CAN, timeout ACK, timeout callback); `timeoutResponse` is a NODE reply timeout and is shown separately rather than charged to the serial link, matching interference.ts's serial band. BACKGROUND RSSI (an empty per-channel row reads `not reported by HA` with the driver link's state beside it as one whole token, shed with `+1` where the row has no room: `driver-WS client not configured`, `driver link retrying (see ENGINE)`, `homeId mismatch (see ENGINE)`, or `driver link live (see INTERFERENCE)` — a live link is only named there, because that row is also empty when a reading lacks channel 0; the head's whole short form `per-channel floor: not from HA` is taken where only it carries the token, or where the long one leaves no room for the `+1`, as at 40 columns; v0.79.9), and a NETWORK HEALTH A–F grade histogram with alive/dead/asleep and direct/routed/LR tallies. The rebuild block being conditional keeps the frame hash static (no flicker) when idle. **v0.28** adds two surplus-funded blocks drawn only when rows are genuinely spare: **RECENT RATES (per hour)** reads `interference().serial` — which this screen never touched — because the counter grid above is *lifetime* and "63 reply timeouts" cannot distinguish a link failing now from a month of healthy operation that accumulated them; a rate the window is too short to divide renders `—`, never `0`. **ACTIVE MESH EVENTS** lists the engine's **network-scoped** symptoms (`nodeId === null`) only — per-node findings belong on REMEDY, and duplicating them would put one finding in two places with two row budgets — each carrying its `basis`, so an *inferred* correlation never reads as a measurement. A healthy mesh gets one honest line, not an empty panel. The surplus baseline counts the **conditional** rebuild block, so an addition can never evict the NETWORK HEALTH tallies during a route rebuild.
- **Topology** (`topology.ts`) — end nodes grouped by exact LWR hop count (Direct to controller, 1 hop, 2 hops, 3 hops, …, plus Long-Range and route-pending groups), an optional hop-distribution histogram whose last bar folds 3 or more hops into `3+` (shown only when `bodyCap ≥ 15 && W ≥ 64`), per-node route `signalBars` (only when `W ≥ 72`), and a pinned **Repeater-load panel** where a *full* bar is *bad* (a repeater carrying many nodes is a single point of failure, coloured by load not fill). The route tree **scrolls** (v0.24 — `↑↓`/`j`/`k`, `space`/`b`, `g`/`G`) with a footer reading `▴N ▾M more · ↑↓ scroll · X–Y/Z`; the repeater panel is always kept. A second, **leftover-funded Route-stability panel** (v0.34) reports what the routing has actually DONE over days: `DataProvider.routeStability(nodeId)` sums the same `dRouteChanges` accumulator the `route-churn` detector reads (§7.2.4) across the persisted coarse tier, and carries the measured span so the claim cannot outrun its window. Its purpose is epistemic as much as visual — route-churn has never fired on the reference mesh, and this panel is what separates *the mesh is stable* from *the detector cannot see*. **Zero is a finding, not an empty state:** it renders as one line (`every path held — N node(s), Xd measured, zero re-routes`) rather than N rows each restating `0`; when paths HAVE moved it ranks them worst-first BY that per-**day** rate — the same number each row shows — since stores of different ages are not comparable by raw count and the detector's own threshold is a rate. The reported span is the SHORTEST node window, never the longest: it sits beside a count of ALL nodes, so it must be the window every one of them actually has. An **empty** measurement (`hours: 0`) renders nothing at all — a confident zero over no data is precisely the fabrication the collapse-method discipline forbids. It spends only rows the tree would have left blank, so a scrolling tree never loses a row to it. It previously windowed from index 0 under a `…N more (taller terminal shows all)` note that was false: the tree is ordered shallowest-first, so overflow always cut the deep-hop, Long-Range and route-pending groups — the anomalies the screen exists to show — and 39 nodes need roughly 45 lines. A third **Route-failures panel** (v0.35) draws the persisted `routeFailedBetween` history (§5.7) — the one quantity on this screen that names a **link** rather than a node. It tallies by the **pair, not the reporter**: one marginal hop that six nodes all witnessed is one row reading `n12 ⇢ n44   Hall Dimmer → Shed Lock   6 failures · last 4m12s ago`, not six rows each reading `1`. The panel is empty and costs nothing on a healthy mesh. Since v0.43.0 it is **guaranteed**, not leftover-funded: when a link has failed it takes up to `FAIL_GUARANTEE` (4) rows from the tree, or half the spare pad (floor 3) when more is free, and it is drawn when the tree scrolls too. Under strict leftover funding it never rendered on the 39-node reference mesh, whose tree fills the body. Stability keeps the leftover-only rule (drawn with ≥ 3 spare rows, its unshown rows counted in its own `+N more`); when it has something to say but no room, the title rule carries `RS⇕` (v0.60.0).
### Per-hop route readings, and why the gutter was the target (v0.29)

Topology's empty space was measured before anything was drawn into it, and the
measurement changed the plan. The screen saturates at 55 rows — beyond that,
added height produces only blank rows — which reads like a vertical problem. It
is not the dominant one. `lr(left, right, cols)` pins a ~32-column left block and
a ~16-column right block to opposite edges, so at 200 columns **every node row
carries a ~152-column gutter**, and ink sits at 30% even at a height where zero
rows are blank. Counted another way: the seven full-width rules were
contributing more characters than the data between them.

So the fix is horizontal, and it spends the gutter on `RouteStat.repeaterRSSI[]`
— the reading taken AT each repeater. The screen already held it. Detail already
drew it. Topology, the screen whose entire subject is routes, read `lwr.rssi`
and nothing else, and `lwr.rssi` is the LAST hop's reading, which is why
`nodeLine` deliberately greys it on a routed node: it describes the repeater's
link, not the device's. The per-hop array is the quantity that comment says is
missing.

**Detail's idiom is not portable here unchanged.** Detail has no unit toggle;
this screen does, and its own rule is that every number on a row shares one band
and one unit. A raw `-93` beside a `+11dB est` cell is two units on one row, so
`hopReading` follows `signalDisplay` exactly as `signalCell` does.

**The chain sizes itself.** It cannot be left to `lr()` to trim: lr truncates the
LEFT, the chain lives on the left, and a blind cut returned `⚠n153↮n1` — half a
failed pair, which names one node and implies the other. Every degradation step
drops a WHOLE token instead:

```
n31(-93)→n23(-84)→n12(-62) ⚠n31↮n23   full
n31→n23→n12 ⚠n31↮n23                  readings dropped
n31→…→n12 ⚠n31↮n23                    middle elided (… says so)
3 hops ⚠n31↮n23                       chain collapsed to its length
n31→n23→n12 ⚠                         pair unnameable → warn WITHOUT naming
3 hops                                nothing fits but the shape
```

The marker degrades on its own axis because naming one end is never an option.
It weakens only after the chain has collapsed to its length beside the named
pair, and the chain search then restarts beside the bare `⚠`, widest first: the
full chain can return there, and `n31→…→n12 ⚠` and `3 hops ⚠` follow as the
width shrinks.

### Observed route churn (v0.29)

Signal strength is an inference about fragility; a reroute is an observation of
it. `zwaveData` already emits a `kind:'route'` event on every LWR chain change,
so counting them per node separates a node that is weak-but-settled from one
whose mesh keeps re-deciding how to reach it — two nodes at the same margin,
very different stories, and the screen previously could not tell them apart.

The honesty rule is the whole feature. The event ring is bounded and
**session-scoped**: it resets when the add-on restarts. An unqualified
"0 reroutes" would read as "this mesh is stable" when it may only mean "this
add-on started four minutes ago". So the count is never shown without the window
it was observed over — `23 REROUTES/6h12m` — the window comes from the oldest
event of ANY kind (that is how far back the ring can see at all), and it is
never divided into a rate, because the denominator is just "time since boot".

For the same reason both tokens sit behind ONE width gate. Gating the per-row
`↻7` separately from the header span would render bare counts on 72–99 column
frames with nothing on screen to qualify them — precisely the reading the design
exists to prevent. A node with no reroutes gets no token at all, never `↻0`.

The count is deliberately drawn in a neutral colour rather than a band. A mesh
that reroutes is a mesh doing its job; dressing the count as a warning would
assert a severity the number does not carry.

### Surplus accounting includes the disclosure itself (v0.29)

The repeater panel's cap was a flat five while its header reported the true
total, so repeaters stayed hidden even when blank pad rows sat directly beneath
them. It is surplus-funded now, sized in two passes because panel height and
tree capacity define each other: pass one sizes the panel at its floor to learn
how many rows the tree leaves over, pass two spends exactly those rows.

The subtlety is that **the "+N more" line is itself an addition and has to be
paid for**. A first cut added it unconditionally, and at 80×24 — where there is
no surplus — the panel grew by one line and the tree lost a node row to fund it.
That is the exact trade the surplus rule exists to forbid. The explicit
disclosure now appears only when surplus covers it; with no surplus the panel is
byte-identical to before, and the header's own count carries the disclosure, as
it always did.

It reports the worst inbound hop reading across a repeater's live dependents,
written as `worst -84 n5/8` — the sample size beside the population, because
"worst -84" over one reading and over nine are different claims and the value
alone cannot distinguish them. The `/8` reconciles it with the `carries 8 nodes`
on the same row, which counts every dependent including the dead ones the
aggregate deliberately excludes.

It reports **no failure rate**, and that absence is deliberate.
`Σ timeoutResponse / Σ commandsTX` over the dependents looks like per-repeater
reliability and is not: those are per-node LIFETIME totals spanning every route
the node has ever used, so a node routed through two repeaters charges all of
its failures to BOTH, and a repeater that joined the route a minute ago inherits
everything from before it was involved — the same history the `↻` token on that
row attributes to a different route. The driver exposes no per-link counter, so
the honest output is no rate rather than a confident wrong one.

Measured, same fixture, non-space characters:

| frame  | before | after |
|--------|--------|-------|
| 80×24  | 991    | **991** (byte-identical) |
| 120×40 | 1830   | **1967** |
| 200×60 | 3269   | **3551** |

The residual gutter on a *direct* node's row is not waste — a direct route has
no intermediate hop to report, so there is nothing honest to put there.

- **Heatmap** (`heatmap.ts`) — nodes grouped by HA area, each drawn as `heatCell`s shaded by SNR margin against `MARGIN_FULL = 25 dB`, areas stacked worst-first. Cell marks (v0.24): a graded shade for a **direct** reading, grey `▒` for a node reached **via a repeater** (its `stats.rssi` is that repeater's last-hop ACK, so it is drawn but never grades the node or the area), grey `○` for **unknown** (never contacted — distinct from dead, and the fallback whenever HA omits a status), red `✕` for **dead**, and grey `·` for asleep / sentinel RSSI. Cells rank worst-state-first so the `✕`/`○` marks survive an overflow truncation rather than being the first discarded. Areas are sorted with **all-unreachable first** (≥1 confirmed-dead node and nothing DIRECTLY GRADED (a repeater-only area is not hoisted)) — a purely-unknown area is *not* hoisted, since never-contacted nodes are not evidence of failure. The count reads `4/12n` when only some nodes contributed a direct reading, so the grade's denominator is visible. Each row also carries a mean-margin meter, the worst node, and that count, with widgets dropped outermost-first while ≥ `MIN_CELLS = 3` of heat strip survives. The legend fits itself to the terminal by dropping **whole keys** and shrinking the ramp, preferring to keep every key; its ramp is coloured by the same `marginColor` bands as the cells it explains.
- **Log** (`log.ts`) — the live activity stream. `logLayout(rows)` splits the frame into a list and an optional detail pane: the detail pane (`LOG_DETAIL_ROWS = 9`) appears only when `rows ≥ LOG_MIN_ROWS_FOR_DETAIL = 22`. Rows are `cursor · time · 3-letter kind tag · #node name · text`, coloured by severity. At 80 columns a row keeps about 46 columns of text, cut on a whole word with ` …`, so an episode closure puts its qualifier right after the verdict word (`rtt-degraded closed unverifiable: transient (no action)`, `route-churn closed improved (confounded) after ping (you)`; v0.80.0, §9.3) and the row keeps it wherever the kind and verdict leave room; the detail pane prints the whole line. An answered manual ping is a line of its own (`node 7 was heard from after your ping (lastSeen advanced)`, v0.80.0, worded so since v0.82.1, §11.12). Errors latch **bold-red until acknowledged**: `M` (v0.33) releases the selected error's latch to plain red via `DataProvider.ackEvent(seq)` — keyed by `seq` so the head-inserting ring cannot drift the target, error-only and once-only by refusal, and SHARED (the ring is one control-room log, so an ack means *a human has seen it*, not *this terminal has*). Not a mesh write, so it sits outside the `write_actions_enabled` gate. The list window uses the shared `windowStart`, and navigation/window math live together in `input.ts` so cursor and viewport can never disagree. The detail pane's **Entity** row leads with the entity's friendly `name` and keeps the `entity_id` as the secondary (v0.35) — but only when the id still fits beside it. `field()` truncates blindly from the right, so on an 80-column frame a leading name pushed the id past the cut, clipping `sensor.node_27_illumina…` into a different, plausible id (v0.35 review). The id is the one part that must never be mangled — it is what you type into HA — so when both cannot fit, the id wins and the name is dropped, which is exactly the pre-v0.35 row. The name itself was captured on every value event by `mapStateChanged` and discarded at the render, so a pane whose entire job is *which thing did this?* answered with a slug while `Back Porch Motion` sat unread on the same object.

### 3.8 The anti-flicker 1 Hz draw loop

Both transports drive the same cadence: `setInterval(() => session.draw(), 1000)` (SSH `startSshServer()` in `server.ts`; xterm `registerWsConsole()` in `wsConsole.ts`). Input events call `session.draw()` immediately on `redraw`; the 1 s tick catches live data changes (clocks, spinners, roster refreshes). `TuiSession.draw()` (`session.ts`) makes that repaint flicker-free through four mechanisms:

1. **Frame-hash skip.** `draw()` builds the full frame body once (`HIDE_CURSOR + CURSOR_HOME`, then each line + `CLEAR_EOL`, then a trailing `CLEAR_BELOW`), hashes it with a stable 32-bit **FNV-1a** (`offset 2166136261`, `prime 16777619`, `>>> 0`, `.toString(36)`), and if the hash equals `lastFrameHash` **writes nothing at all** — no terminal work, no flicker. FNV-1a is chosen over `node:crypto` to stay off the hot path for a ~2–4 KB string.
2. **Synchronized atomic frames.** When a write does happen, the body is wrapped in `BEGIN_SYNC … END_SYNC` (mode 2026) so supporting terminals buffer and flip the whole frame atomically; the per-line `CLEAR_EOL` + trailing `CLEAR_BELOW` cover every transition without a blank-and-repaint, and `CURSOR_HOME` avoids scrolling.
3. **Draw serialization.** A `drawing` flag prevents overlapping writes (e.g. an SSH window-change or an xterm resize message firing mid-frame on top of the periodic redraw). If `draw()` is re-entered while a frame is in flight it sets `drawPending` and bails; the finishing frame honors the pending redraw on the next tick via `setImmediate` (so rapid keypress + interval coincidence doesn't grow the call stack). Input still feels instant.
4. **Forced repaints.** Mode/state transitions that must repaint even if the visible body looks similar set `lastFrameHash = ''` to defeat the skip — a successful login, an action going in-flight, an action outcome card, and the idle re-lock.

`renderLines()` selects what to draw before dispatch: login/denied gate → config value picker (`paramEdit`, v0.23) → type-CONFIRM modal → working card → outcome card → Actions Menu → otherwise `renderScreen(ctx)`. It also defensively clamps `view.selected` into the current `visibleNodes` length, since the roster can shrink between frames.

**Resize handling.** `resize(w, h)` clamps to the supported range — **cols `[60, 200]`, rows `[16, 80]`** (the same clamps applied to the initial size in the constructor) — and returns whether the size actually changed so the transport only redraws on a real change. Because every screen respects `view.cols`/`view.rows` through the `frame()` contract and the width-aware primitives, a resize is just a re-render at new dimensions; the responsive Overview layout re-crosses its `MID_COLS`/`WIDE_COLS` breakpoints automatically.

## 4. Node Health Scoring

Every node in the mesh carries a single letter grade — A through F — that answers one question at a glance: *is this node's RF link healthy right now?* That grade, plus a 0–100 score, a discrete `state`, and a set of single-character `flags`, is produced by one pure function, `scoreNode(node, noiseFloor)`, in `server/src/zwave/health.ts`. The shared data provider runs it for every node on each refresh tick (the `refresh_interval` option, 2 s by default) and caches the result; the render loop reads that cache every frame through `DataProvider.scoreFor(nodeId)`. The function is written to be *total*: it never throws and degrades gracefully on null or partial statistics rather than crashing the TUI (the provider still catches a throw and caches `UNKNOWN_SCORE` for that node).

This chapter documents the exact rubric — the hard gates, the five weighted lanes, the routed-node signal neutrality rule, the TMO reliability metric, the flag glyphs, and the advisory flags that deliberately never touch the score — with every constant quoted from source and every default marked as tunable.

### 4.1 What it produces: `HealthResult`

`scoreNode` maps one `NodeSnapshot` (Chapter 2, §2.4) to a `HealthResult` (`server/src/types.ts`):

```ts
interface HealthResult {
  score: number;   // 0..100
  grade: string;   // A..F
  state: 'ok' | 'weak' | 'flaky' | 'asleep' | 'dead' | 'unknown';
  flags: string[]; // e.g. ['W','F'] — single-char flags, in documented render order
  assumedPct?: number;     // % of the score's WEIGHT credited from a neutral default (v0.61.0)
  assumedLanes?: string[]; // which lanes: 'signal' and/or 'route'
}
```

- **`score`** — the weighted composite, `clamp`ed to 0–100 and `Math.round`ed to an integer.
- **`grade`** — the A–F band from `gradeFor(score)` (§4.9).
- **`state`** — a one-word status descriptor, chosen first-match-wins (§4.10).
- **`flags`** — glyphs ordered by `orderFlags()` into the canonical `FLAG_ORDER` and de-duplicated (§4.7).
- **`assumedPct` / `assumedLanes`** (v0.61.0) — Signal and Route fall back to a neutral 0.7 when there is nothing to measure (no usable RSSI, or a routed node; no `lwr`). Each such lane's weight is recorded, so up to 45 % of a grade (Signal 25 % + Route 20 %) is recorded as assumption; Response Reliability (20 %) is also credited at a default before anything is sent to the node, which is not counted here, so up to 65 % of a grade can stand on defaults. DETAIL prints `⚠ N% of this grade is assumed — signal + route not measured; credited at neutral` under the grade.

The inputs are the node's `NodeSnapshot` (its `status`, `ready`, `isLongRange`, `isController`, `battery`, `firmware`, and its `stats: NodeStats`) and a scalar `noiseFloor` (dBm) supplied by the caller from `DataProvider.noiseFloor()`.

### 4.2 Pipeline shape: hard gates first, then weighted lanes

`scoreNode` runs in two phases:

1. **Hard gates** — evaluated *before* any lane math. A gate that matches returns immediately (DEAD, then controller, then never-measured) or clamps the final score (UNKNOWN). These handle the cases where lane math would be meaningless or misleading.
2. **Weighted RF lanes** — five lanes, each earning a fraction in `[0,1]` of its weight; the weights sum to 100. The composite is `100 × Σ(laneFrac × laneWeight)`.

Two pieces of state are computed once at the top and appended to *every* return path because they are lane-independent advisories, never score inputs:

```ts
const batteryLow =
  node.battery != null &&
  (node.battery.level <= BATTERY_LOW_PCT || node.battery.isLow === true); // → 'B'
const updateAvail = node.firmware?.updateAvailable === true;               // → 'U'
```

### 4.3 Hard gates

| Gate | Condition | Result |
|------|-----------|--------|
| **1 · Dead** | `status === Dead` | `score 0`, `grade F`, `state 'dead'`, flag `D` (+`B`/`U` if applicable). Nothing else is meaningful once the node is unreachable. |
| **Controller** | `node.isController && (status Alive \|\| Awake)` | `score 100`, `grade A`, `state 'ok'` (+`B`/`U`). Node 1 has no upstream link/route to score; its health lives on the Controller screen. Evaluated before 2a: node 1 is excluded from per-node statistics subscriptions, so it always carries `emptyStats()`. |
| **2a · Never measured** | no `lastSeen`, `commandsTX === 0`, `commandsRX === 0`, and no `rssi`/`rtt`/`lwr` — the `emptyStats()` fingerprint (v0.26; a bare `!stats` test was unreachable) | `score 10` (≤ `UNKNOWN_SCORE_CAP` by construction), `state 'unknown'`. Flags: `I` if `!node.ready`, plus `B`/`U`. `grade F`. |
| **2b · Unknown** | `status === Unknown` | Lane math runs, then `score = Math.min(score, UNKNOWN_SCORE_CAP)` (15). `state` forced to `'unknown'`. |

Two important design choices sit inside these gates:

- **DEAD is the RF-failure gate.** Per the load-bearing fact from `RESEARCH.md §0`, a listening node that stops acknowledging RF is retried by the driver and then marked **Dead** — `commandsDroppedTX` stays 0. So the hard RF-link failure is captured *here*, by the `D` gate, not by any reliability counter. (Alive↔Dead *flapping* over time is a separate signal owned by the symptom engine's `dead-flap` detector, §7.2.4.)
- **ASLEEP is not a fault.** A sleeping FLiRS / battery node is *supposed* to be unreachable, so its Reachability lane is credited in full (§4.4) rather than penalised. `isAsleep = status === Asleep`.

### 4.4 The five weighted lanes

Every lane returns a fraction in `[0,1]`; the composite multiplies each by its weight. The default (non-LR) weights and their Long-Range redistribution:

```ts
const w = isLR
  ? { reach: 0.30, signal: 0.35, route: 0.00, tx: 0.30, interview: 0.05 }
  : { reach: 0.30, signal: 0.25, route: 0.20, tx: 0.20, interview: 0.05 };
```

`isLR = node.isLongRange || node.nodeId >= LR_NODE_ID` (`LR_NODE_ID = 256`). Long-Range nodes talk *directly* to the controller in a star topology — mesh routing is meaningless — so the 20% Route weight is redistributed evenly into Signal (25→35%) and Response Reliability (20→30%). Both weight sets sum to exactly 1.00.

#### Lane 1 — Reachability (30%)

Credits how confidently the node can be taken to be reachable *now*:

```ts
const aliveNow = status === Alive || status === Awake;
if (isAsleep || aliveNow)      reachFrac = 1;      // authoritative alive-poll → full credit
else if (stats.lastSeen == null) reachFrac = 0.5;  // no evidence either way
else {
  const age = Math.max(0, Date.now() - stats.lastSeen);
  reachFrac = age <= REACH_FRESH_MS ? 1
            : clamp((REACH_STALE_MS - age) / (REACH_STALE_MS - REACH_FRESH_MS), 0, 1);
  if (age > STALE_FLAG_MS) flags.add('S');
}
```

The controller's alive-poll (`network_status`) is **authoritative**: an Alive or Awake node earns full reachability credit *regardless of how stale its detailed statistics are*. Detailed `NodeStats` push only on node activity, so a quiet-but-alive mains node must not decay into a false `S` (stale) flag. The `lastSeen`-age decay and the `S` flag are therefore reserved for a node that is **not** confirmed alive — in practice an `Unknown`-status node (Dead is gated, controller and alive/awake are credited). The freshness ramp: full credit up to `REACH_FRESH_MS` (30 min), linearly to zero by `REACH_STALE_MS` (6 h); the `S` flag fires past `STALE_FLAG_MS` (2 h).

#### Lane 2 — Signal (25%, or 35% for LR)

SNR margin of the node's RSSI over the live noise floor:

```ts
const nf = (Number.isFinite(noiseFloor) && noiseFloor < 0 && noiseFloor > -120)
  ? noiseFloor : DEFAULT_NOISE_FLOOR;                 // -95 fallback
const routed = !isLR && (stats.lwr?.repeaters?.length ?? 0) > 0;
const rssi = validRssi(stats.rssi) ?? validRssi(stats.lwr?.rssi ?? null);
if (rssi == null || routed) signalFrac = 0.7;        // neutral, NO W flag
else {
  const margin = rssi - nf;
  signalFrac = linstep(margin, SIGNAL_MARGIN_LO, SIGNAL_MARGIN_HI); // linstep(margin, 0, 14)
  if (margin < WEAK_MARGIN_DB) flags.add('W');       // margin < 7 dB
}
```

The margin window `[0, 14]` dB maps onto `[0, 1]`; the `W` (weak) threshold of 7 dB lands exactly at the midpoint (`signalFrac = 0.5`). The noise floor is validated by `noiseReading` (`< 0` and `> NOISE_FLOOR_MIN_DBM = -120`) — the same rule every floor in the add-on is computed by (v0.75.2, below); anything else falls back to `DEFAULT_NOISE_FLOOR = -95` (a tunable, exported so `dataProvider`, the scorer and the detectors agree on one value). See §4.5 for the routed-node neutrality rule and §4.11 for sentinel handling.

#### Lane 3 — Route (20%, folded to 0% for LR)

Combines hop count, data rate, and round-trip time, hard-docked when a route reported a failure:

```ts
if (!isLR) {
  const lwr = stats.lwr;
  if (!lwr) routeFrac = 0.7;                          // no route info yet: neutral
  else {
    const hops = Array.isArray(lwr.repeaters) ? lwr.repeaters.length : 0;
    const hopFrac  = clamp(1 - hops * 0.2, 0.2, 1);   // direct → 1, each hop −0.2, floor 0.2
    const rate = lwr.protocolDataRate;
    const rateFrac = rate === 3 || rate === 4 ? 1 : rate === 2 ? 0.6 : rate === 1 ? 0.3 : 0.7;
    const rttFrac  = stats.rtt == null ? 0.7 : 1 - linstep(stats.rtt, RTT_LO_MS, RTT_HI_MS);
    let base = mean([hopFrac, rateFrac, rttFrac]);
    const failed = lwr.routeFailedBetween != null || stats.nlwr?.routeFailedBetween != null;
    if (failed) { base *= 0.4; flags.add('R'); }
    routeFrac = base;
  }
}
```

- **Hop penalty:** each repeater subtracts 0.2 from a base of 1.0, floored at 0.2 (`hopFrac`). A direct route scores 1.0.
- **Data rate** (`protocolDataRate`, from `RouteStat`: `1=9.6k 2=40k 3=100k 4=LR`): 100k/LR → 1.0, 40k → 0.6, 9.6k → 0.3, unknown/null → 0.7 neutral.
- **RTT:** `1 − linstep(rtt, 100, 1000)` — full credit at ≤100 ms, zero by ≥1000 ms; `null` → 0.7 neutral.
- The three sub-fractions are averaged with `mean()`. If **either** the LWR or NLWR route reports a `routeFailedBetween` pair, the averaged base is multiplied by **0.4** and the `R` flag fires.

The Route lane is skipped entirely for LR nodes (`routeFrac` stays 0 but its weight is 0, so it contributes nothing).

**Latency advisory (`L`)** — computed just after the route lane, independent of LR: a sustained round-trip worth surfacing even when the weighted route lane alone can't drop the grade:

```ts
if (stats.rtt != null && stats.rtt > RTT_HI_MS) flags.add('L'); // rtt > 1000 ms
```

#### Lane 4 — Response Reliability (20%, or 30% for LR) — the TMO lane

This is the lane the whole design hinges on. It measures **response timeouts over commands sent** — `timeoutResponse / max(commandsTX, MIN_TX_FOR_RATE)` — and **nothing else**:

```ts
if (stats.commandsTX <= 0) txFrac = 0.85;             // nothing sent yet: benefit of the doubt, no flag
else {
  const errRate = stats.timeoutResponse / Math.max(stats.commandsTX, MIN_TX_FOR_RATE); // MIN_TX_FOR_RATE = 20 (v0.54.0)
  txFrac = 1 - linstep(errRate, 0, TX_ERR_FLOOR);     // linstep(errRate, 0, 0.3)
  if (errRate > TX_ERR_THRESHOLD) { flags.add('F'); flaky = true; } // errRate > 0.15
}
```

The reliability curve: `txFrac` is 1.0 at zero timeouts, ramps linearly to 0.0 by `TX_ERR_FLOOR = 0.3` (a 30% timeout rate zeroes the lane). The `F` (flaky) flag fires above `TX_ERR_THRESHOLD = 0.15` (15%), and also latches `flaky = true`, which promotes the node's `state` to `'flaky'` (§4.10). Flooring the denominator rather than ignoring thin nodes keeps the rate monotone in evidence: 1 of 2 reads 5 %, 19 of 19 still reads 95 %.

**Why `timeoutResponse`, not `commandsDroppedTX`** (`RESEARCH.md §0`, load-bearing): `commandsDroppedTX` does **not** track RF ACK failures. When a listening node stops acknowledging, the driver retries and marks it Dead (the `D` gate handles that) while the drop counter stays 0 — it was near-silent for `NoAck`, controller-cannot-send, and Get-timeout against zwave-js@15.25.3. It ticks only on a NOK transmit report and can even false-positive on a premature-response abort that actually succeeded (on zwave-js 15.27.1, only one triggered by the node's S0 nonce report or S2 SOS nonce report — RESEARCH §2.2). So it is silent for the failure it names and noisy otherwise. `timeoutResponse` is the honest, node-stays-Alive signal: the node MAC-ACKed a reply-expecting command (a Get, a supervised Set, or a secure send's nonce Get), so the RF link up to the ACK works, but the expected report never arrived — a return-path / responsiveness problem. The raw `commandsDroppedTX` / `commandsDroppedRX` counters are still displayed on the Detail TRAFFIC row as honest context, but never folded into the score.

#### Lane 5 — Interview (5%)

```ts
const interviewFrac = node.ready ? 1 : 0;
if (!node.ready) flags.add('I');
```

A binary lane: 1.0 if the node has completed its Z-Wave interview (`node.ready`), 0.0 otherwise, with the `I` flag.

### 4.5 Routed nodes: RSSI is the last hop, not the device

The most important correctness rule in the Signal lane. `NodeStatistics.rssi` is fed *exclusively* from the RSSI of the node's ACK **as measured at the controller**. For a routed node, that ACK's final hop is repeater→controller — so the value describes the **last hop**, not the end device's link. Scoring the device's "signal" from it, or raising a `W` flag on it, would be confidently wrong.

The guard: `routed = !isLR && (stats.lwr?.repeaters?.length ?? 0) > 0`. When a non-LR node has one or more repeaters in its last working route, the Signal lane returns the **neutral 0.7** and never raises `W`, exactly as when no usable RSSI exists at all. Only **direct** nodes (no repeaters) and LR nodes — whose controller-measured RSSI genuinely *is* the device link — get scored on the SNR margin. This is the source of the "RSSI is neutral for routed nodes" behavior surfaced throughout the TUI.

### 4.6 The shared TMO metric: `responseTimeoutPct()`

The same `timeoutResponse / max(commandsTX, MIN_TX_FOR_RATE)` ratio is exposed to the UI through one exported function so the Overview **TMO** column and the Detail **Timeouts** row can never show two different figures for one node:

```ts
export function responseTimeoutPct(stats: NodeStats): number | null {
  const tx = stats.commandsTX;
  if (tx <= 0) return null;                               // nothing sent yet
  const timeouts = Math.min(stats.timeoutResponse, tx);   // clamp: can't exceed sends
  return Math.min(100, (timeouts / Math.max(tx, MIN_TX_FOR_RATE)) * 100); // floored denominator, capped at 100
}
```

Three guards worth noting: it divides by the same floored denominator the lane uses (v0.54.0), so the displayed and the graded rate are identical whenever `timeoutResponse ≤ commandsTX`; it clamps `timeoutResponse` to `commandsTX` before dividing, a defensive cap the *lane* math in §4.4 doesn't apply, so inconsistent counters (`timeoutResponse > commandsTX`) read lower on screen than the lane grades them: from `MIN_TX_FOR_RATE` sends up both rates are at or above 100% and `linstep`'s own `[0,1]` clamp gives the same outcome, but below it the two can differ (3 sends with 4 timeouts shows TMO `15%` while the lane grades 4/20 = 20% and raises `F`); and it returns `null` — not 0 — when nothing has been sent, so the UI can distinguish "clean" from "no data." A documented caveat: `timeoutResponse` accrues only for reply-expecting traffic (a Get, a supervised Set, or a secure send's nonce Get) while `commandsTX` counts *all* successful sends, so for a node whose traffic is mostly unsupervised Sets that need no nonce the rate is a conservative *under*-estimate of the true response-failure rate — an honest floor, never an over-statement.

### 4.7 Flag glyphs and render order

Flags are collected into a `Set<string>` during scoring and emitted through `orderFlags()`, which walks the canonical order and drops duplicates:

```ts
const FLAG_ORDER = ['D', 'S', 'W', 'F', 'R', 'L', 'I', 'B', 'U'] as const;
```

| Glyph | Name | Fires when | Lane / source | Affects score? |
|-------|------|-----------|---------------|:--------------:|
| **B** | battery low | `level <= 25` or `isLow === true` | advisory | **No** |
| **D** | dead | `status === Dead` | Gate 1 | Yes → score 0 |
| **F** | flaky | timeout `errRate > TX_ERR_THRESHOLD` (0.15) | Response Reliability | Yes |
| **I** | interview incomplete | `!node.ready` | Interview | Yes → lane 0 |
| **L** | latency | `rtt > RTT_HI_MS` (1000 ms) | advisory (post-route) | No (surfacing only) |
| **R** | route failed | LWR or NLWR reports a `routeFailedBetween` pair | Route | Yes (base × 0.4) |
| **S** | stale | reachability `age > STALE_FLAG_MS` (2 h) on a not-alive node | Reachability | Yes (via reach decay) |
| **U** | firmware update | `firmware.updateAvailable === true` | advisory | **No** |
| **W** | weak signal | SNR `margin < WEAK_MARGIN_DB` (7 dB), direct/LR nodes only | Signal | Yes |

`D`, `S`, `W`, `F`, `R`, and `I` are the six lane flags that reflect the score. `L` is a pure advisory: high latency already pulls `rttFrac` down inside the route lane, so `L` exists only to surface a multi-second round-trip that the weighted lane alone might not drag below a grade boundary — it adds no additional penalty. `B` and `U` are the two truly score-independent advisories (§4.8).

### 4.8 Advisory flags that never affect the score: `B` and `U`

Battery and firmware are deliberately **separate, advisory lanes**. They append to *every* return path — including the DEAD, no-stats, and controller gates — but are never folded into the RF score:

- **`B` (battery low):** `node.battery != null && (level <= BATTERY_LOW_PCT || isLow === true)`, with `BATTERY_LOW_PCT = 25`. The rationale from the source header: *a healthy radio on a dying cell is still a healthy radio, and conflating the two hides both problems.* A node with a strong link and a 10%-battery reads grade A with a `B` flag — the operator sees both facts independently. `battery == null` means mains-powered.
- **`U` (firmware update available):** `node.firmware?.updateAvailable === true`. This flags maintenance, never a fault, so like `B` it appends without changing the score. (`node.firmware == null` = no update entity / unknown.)

Because both are computed before Gate 1, even a Dead node correctly shows `D B` or `D U` when applicable.

### 4.9 Grade bands

```ts
function gradeFor(score: number): string {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 55) return 'D';
  return 'F';
}
```

| Grade | Score range |
|:-----:|-------------|
| A | 90–100 |
| B | 80–89 |
| C | 70–79 |
| D | 55–69 |
| F | 0–54 |

Note the non-standard boundary: the `D` band is unusually wide (55–69) and `F` begins at 54, not 59 — an intentional choice so that a node has to be genuinely broken (roughly, more than one lane failing) before it reads `F`.

> **`rating` removed in v0.35.** `HealthResult` used to also carry
> `rating: clamp(Math.round(score / 10), 0, 10)`. It was computed in five
> places and read in none — and being a total function of `score`, it could
> never disagree with the grade until someone edited one of them. The score
> and the grade are now the only published health scalars.

### 4.10 State classification

`state` is a one-word descriptor chosen first-match-wins, *after* the composite is computed:

```ts
const weak = flags.has('W');
if (node.status === NodeStatus.Unknown) state = 'unknown';
else if (flaky) state = 'flaky';
else if (isAsleep) state = 'asleep';
else if (weak) state = 'weak';
else state = 'ok';
```

The precedence is deliberate: an actual problem (`flaky`) outranks the benign `asleep` descriptor, but `asleep` outranks a merely-weak *last-known* signal (a sleeping node's stale RSSI shouldn't read as an active problem). `dead` and (from the gates) `unknown` are set on their own return paths. Note `weak` keys off the `W` flag, so it inherits the routed-node neutrality — a routed node never reads `state: 'weak'`.

### 4.11 The composite formula and numeric helpers

```ts
let score = Math.round(
  100 * ( reachFrac    * w.reach
        + signalFrac   * w.signal
        + routeFrac    * w.route
        + txFrac       * w.tx
        + interviewFrac * w.interview )
);
score = clamp(score, 0, 100);
if (node.status === NodeStatus.Unknown) score = Math.min(score, UNKNOWN_SCORE_CAP); // 15
```

Supporting helpers, all in `health.ts`:

- **`clamp(x, lo, hi)`** — bounds `x` to `[lo, hi]`.
- **`linstep(x, lo, hi)`** — linear ramp, `lo → 0`, `hi → 1`, clamped to `[0,1]`; robust to `lo === hi` (returns `x >= hi ? 1 : 0`).
- **`mean(xs)`** — arithmetic mean, returns 0 on empty (used for the three route sub-fractions).
- **`validRssi(v)`** — returns a finite **negative** dBm value, else `null` (absent, non-finite, zero or positive).

**RSSI sentinels.** Real RSSI on this radio is always negative, so the exclusion is the rule `v < 0` (`rssiReading`), not a list. The documented sentinels 127 (not-available), 126 (saturated) and 125 (no-signal) fail it, and so does the plain `0` a live probe found on repeater hops, which an enumerated list let through as +100 dB of margin. `RSSI_SENTINELS` is kept in `health.ts` as documentation only; the Signal lane then falls back to the LWR route RSSI, and failing that to the neutral 0.7.

**Worked example** — a healthy direct mains node: `rssi = -60`, `nf = -95` → `margin = 35` → `signalFrac = 1`; direct route (`hopFrac = 1`), 100k (`rateFrac = 1`), `rtt = 150` (`rttFrac = 1 − 50/900 = 0.944`) → `routeFrac = mean([1, 1, 0.944]) = 0.981`; zero timeouts → `txFrac = 1`; `ready` → `interviewFrac = 1`; alive → `reachFrac = 1`.

```
score = 100 × (1×0.30 + 1×0.25 + 0.981×0.20 + 1×0.20 + 1×0.05)
      = 100 × (0.30 + 0.25 + 0.196 + 0.20 + 0.05)  ≈  99.6  →  round 100  →  grade A
```

### 4.12 Constants and tunables

The named thresholds are module-level `const`s in `health.ts`, all but `NOISE_FLOOR_MIN_DBM` in its Tunables block at the top. The grade bands (90/80/70/55, §4.9), the lane weights and the lane credits (the neutral 0.7, the 0.85 benefit of the doubt, 0.5 for a null `lastSeen`, 0.2 per hop, the 0.6/0.3 rate fractions, the 0.4 route-failure dock) are inline literals in `gradeFor` and `scoreNode`. Those marked *tunable default* are policy knobs a maintainer can adjust; the rest are structural.

| Constant | Value | Meaning |
|----------|-------|---------|
| `BATTERY_LOW_PCT` | `25` | Battery % at/under which `B` fires — *tunable default* |
| `DEFAULT_NOISE_FLOOR` | `-95` dBm | Fallback noise floor (exported, shared with `dataProvider`) — *tunable default* |
| `FLAG_ORDER` | `[D,S,W,F,R,L,I,B,U]` | Canonical flag render order |
| `LR_NODE_ID` | `256` | Long-Range node-id threshold (structural) |
| `MIN_TX_FOR_RATE` | `20` | Floor on the response-reliability denominator, shared by the lane and `responseTimeoutPct` (v0.54.0) — *tunable default* |
| `NOISE_FLOOR_MIN_DBM` | `-120` dBm | Exclusive lower bound of a background-noise reading: `noiseReading` keeps a finite negative value only above it, which excludes the driver's `-128` "no signal detected" stand-in (exported, v0.75.2) |
| `REACH_FRESH_MS` | `1,800,000` (30 min) | Full reachability credit up to this age — *tunable default* |
| `REACH_STALE_MS` | `21,600,000` (6 h) | Reachability decays to 0 by this age — *tunable default* |
| `RSSI_SENTINELS` | `{125, 126, 127}` | Named driver sentinels, documentation only; the exclusion itself is the finite-negative rule (`rssiReading`) |
| `RTT_LO_MS` / `_HI_MS` | `100` / `1000` | RTT window; `L` fires above `_HI` — *tunable default* |
| `SIGNAL_MARGIN_LO` / `_HI` | `0` / `14` | Margin window mapped to `[0,1]` (W at midpoint) — *tunable default* |
| `STALE_FLAG_MS` | `7,200,000` (2 h) | Age past which `S` fires — *tunable default* |
| `TX_ERR_FLOOR` | `0.30` | Timeout fraction that zeroes the reliability lane — *tunable default* |
| `TX_ERR_THRESHOLD` | `0.15` | Timeout fraction above which `F` fires — *tunable default* |
| `UNKNOWN_SCORE_CAP` | `15` | Score ceiling for UNKNOWN status |
| `WEAK_MARGIN_DB` | `7` | SNR margin below which `W` fires — *tunable default* |

These are module-level `const`s, not runtime config options — tuning them is a code change, not an add-on setting.

### 4.13 Edge-case guards and robustness

`scoreNode` is a pure, total function; the render loop depends on it never throwing. The defensive guards, top to bottom:

- **Never measured** (the `emptyStats()` fingerprint) → Gate 2a returns `state 'unknown'`, `score 10` (proven ≤ cap), never touches lane math.
- **Null `lastSeen`** → reachability defaults to 0.5 (no evidence), no `S` flag.
- **Negative clock skew** → `age = Math.max(0, Date.now() - stats.lastSeen)` prevents a future timestamp from producing a negative age.
- **Sentinel / non-finite RSSI** → excluded via `validRssi`; lane falls back to LWR RSSI then to neutral 0.7.
- **Implausible noise floor** → validated to `< 0 && > -120`; else `DEFAULT_NOISE_FLOOR`.
- **Missing / partial route** → `!lwr` yields neutral 0.7; `null` data rate → 0.7; `null` rtt → 0.7.
- **`commandsTX <= 0`** → reliability lane gives benefit of the doubt (0.85), no `F`.
- **`timeoutResponse > commandsTX`** → `responseTimeoutPct` clamps; the lane's `linstep` clamps to `[0,1]`.
- **Non-array `repeaters`** → `Array.isArray(lwr.repeaters) ? … : 0` guards hop counting.
- **`linstep` with `lo === hi`** → returns a clean 0/1 step instead of dividing by zero.
- **Final score** → `clamp(score, 0, 100)` before the UNKNOWN cap.

### 4.14 Data flow: where inputs come from and where the score goes

**In:** `zwave/zwaveData.ts` produces `NodeSnapshot[]` (status, ready, firmware, battery) and populates each node's `stats: NodeStats` from `subscribe_node_statistics` — `rssi`, `lwr`/`nlwr` `RouteStat`s, `commandsTX`, `timeoutResponse`, etc.; `lastSeen` is not a field of those events but the later of the add-on's own arrival stamp (set when the node's TX, RX or dropped-RX counter moved) and the driver-WS `lastSeen` (§2.5). The `noiseFloor` argument comes from `DataProvider.noiseFloor()`, derived from the controller's per-channel `backgroundRSSI` (Chapter 6), with `DataProvider.hasRealNoise()` distinguishing a live reading from the `-95` fallback.

**Out:** the render loop calls `DataProvider.scoreFor(nodeId)` — which caches `scoreNode()` — every frame. The resulting `HealthResult` drives the Overview table (score cell, flags, `state` colour, the MESH meter and the grade roll-up), the Detail screen's health gauge and its assumed-grade warning, the Controller's NETWORK HEALTH grade histogram, and the `health`/`symptom` sort keys. It does **not** feed the engine: the detectors and baselines (Chapter 7) read the evidence store (Chapter 5), never the score. Because scoring is a pure function of the cached snapshot, the render path never recomputes it inside `draw()`.

The route rebuild worth restating from the engine's constraints: none of these score signals ever triggers an automatic action. A low grade, an `R` flag, or a `W` flag is surfaced to the operator; any remediation flows through the Actions Menu and its typed CONFIRM (Chapter 11). In particular a route rebuild is never offered as a fix for a poor Route-lane score — it cannot repair a physical link, it deletes manual priority routes, and it throws on Long-Range nodes.

### 4.15 ENGINE — the engine's own runtime (v0.41)

The learned-remediation engine grew faster than its screens. A gap analysis of
this TUI found 83 verified gaps between what the engine computes and what an
operator can see, and the largest class was structural: **auto-ping had no
accessor anywhere in the codebase.** Its suppression state, per-node dwell and
backoff position, miss streaks, launch-failure budget and verification debt were
all computed every tick and reachable only by tailing the container log. The M5
ledger was in the same position from the other direction — open episodes, the
control arm's `n`, and the node provenance behind it were tracked, persisted and
restored with no path to any screen, so REMEDY could honestly print "All clear"
while an experiment was mid-flight.

ENGINE (key `9`) is the answer to one question: what is the engine doing right
now, and what has it learned? It renders AUTO-PING, then REFRESH TRIAL
(v0.75.0, when the trial reports a view), DRIVER LINK with its SLEEPERS row
(v0.43.0 and v0.73.0, when the driver-WS client reports a status),
LEDGER — LIVE and LEARNED, ordered so that truncation on a small terminal drops
the least operational content last, and `frame` owns the exactly-`view.rows`
contract as on every other screen.

Three rules the screen keeps, each one a gap-analysis class it closes:

- **Every rate carries its n.** A self-heal rate of 82% means nothing without
  `n≈6.2` and the node count behind it — one pathological device can saturate a
  marginal arm, and the ledger's own docs say so.
- **A disabled feature says it is disabled.** Auto-ping off renders as "off",
  never as an empty block. Silence reading as health is the failure mode this
  screen exists to end.
- **An idle ledger is not an absent one.** "No open episodes" and "no outcome
  ledger" are different facts and print differently. Nor is it a healthy mesh
  while a symptom is shown (v0.82.0 review): `node-down`, `missed-report`,
  `repeated-frames` and `missed-replies` open no episode, so the row reads `○ no
  open episodes — no live symptom has one; see REMEDY.`, and the healthy steady
  state is named only while no symptom is shown, the Log holds none open that is
  not shown (§8.8), and auto-ping has given up on no node (one it keeps through
  a roster gap has no symptom shown): in the last two cases the row reads `○ no
  open episodes — see REMEDY.`.

The data comes from `AutoPingSnapshot` (the runner's read-only view of its own
state), `openEpisodeDetails()` and `controlArm()`. The confirmation-window flag
is joined on in `zwaveData`, not the ledger, because `pendingResolve` lives
there — without it a recovering node reads as currently degraded. All three
members are pinned across the production bridge in `driverWsClient.test.ts`: a
screen reading an optional provider member the bridge forgot to wire renders a
silent blank, which is the v0.33 dead-`M`-key defect in a new costume.

**Ordered by urgency, whole at 80 columns (v0.80.0).** Three blocks held rows
the engine had computed behind ones that matter less:

- **AUTO-PING's tracked rows** are ranked before the 8-row cap: a give-up
  (`GAVE UP` or `CANNOT SEND`) first, then a node Dead now, then a miss streak,
  then the rest (a 24 h own-probe kill, a probe hold), with node id breaking
  ties. The snapshot is in node-id order, and six low-id nodes holding a probe
  kill plus two Dead ones filled the list, so a high-id `GAVE UP — needs a
  human` row fell into `○ 1 more tracked node(s)` at every terminal size.
  A row kept for a node off the roster says `off the roster Nm` right after its
  alarm (`CANNOT SEND — our fault`, shortened on such a row so that both fit 80
  columns), before any `reads Dead but TALKING — stale flag`, and names the node
  by its own registry device, or as the roster last did when Home Assistant no
  longer lists one (v0.82.0 review): the header's `candidates` and `dead` count
  the roster of auto-ping's last pass, so `dead 0` sat over a `#7 node 7  GAVE
  UP` row with nothing to say why. For a node back on the roster since that
  pass it says `off the roster last pass`. The other way round, a pass that
  cleared the record of an id handed over (§11.12) counts it Dead and holds no
  outage for it until its next: under the rows, or in place of `no node is in a
  dead episode`, `○ 1 node read Dead has no row: the last pass cleared what was
  held for it.`
- **DRIVER LINK** keeps the client's prose as a bit only while the link is
  `live`, `connecting` or `handshake`. In any other state the prose has a row of
  its own under the label (clipped to whole words), and for `dormant`, `backoff`
  and `stopped` a second row says what that costs — `background RSSI,
  S2-desync and duplicate-frame watches are off`. As the second bit the prose was
  shed at 80 columns, so a link that went dormant mid-run read `dormant · +1`.
- **LEDGER — LIVE** lists episodes in their confirmation window first (a stable
  sort, ledger order inside each group), and the overflow line counts how many
  of the hidden episodes are confirming (`○ 2 more open episodes (1 confirming)`).
  The lifecycle bit's long form (`confirming — symptom absent, scoring`, 36
  columns) is used only where the arm bit still fits after it; otherwise the
  one-word `confirming` or `degraded` carries the row, so `confounded — neither
  arm`, `action: X` and `no action — control arm` survive 80 columns. Where
  even that sheds the arm — from 60 to about 71 columns, behind a long node id
  and kind name — the arm steps down through shorter words: `confounded`, `control arm`, and for an action
  `action: X`, then the action's name alone, then `action`. The rows still read
  apart: `#12 return-path-degraded  degraded · confounded · +2`, `#14
  chronic-return-path  confirming · control arm · +2`, `#41
  return-path-degraded  confirming · healNode · +2`. Only where no rung fits —
  narrower than the session allows — is the arm shed with the count.

**A kind no reading can score feeds no arm (v0.82.0).** No reading can score
an episode of a kind whose recovery metric is `none` — `ghost-suspect`,
`chatty-device`, `edge-cluster`, and the mesh-scoped `mesh-interference` and
`controller-degraded`. It closes `unverifiable`, or `refused-misdiagnosis` when
the driver refused a removal sent while its symptom was live, unless its
node's eviction, a device swap, a mesh-identity change or a restart discards it
first with no verdict (§9.6); either way it reaches neither arm. Its LEDGER —
LIVE row states that in present facts and names no close. The arm bit reads
`no action — no arm` or `action: X — no arm` (`confounded — neither arm` as for
any kind). Where even the one-word lifecycle sheds it (from 60 to about 70
columns, behind a long node id, kind and action name), it steps down to `X —
no arm`, then `no arm`, never to `control arm` or `action`. The lifecycle bit's
long form reads `confirming — symptom absent, unscoreable`, or `confirming —
symptom absent, removeFailed refused` once the driver has refused that removal
(the stamp that decides the `refused-misdiagnosis` verdict), under the same fit
rule. `fresh=N` is left off: no score reads that window. Through 0.81.0 the row
read `confirming — symptom absent, scoring · no action — control arm`.

A symptom held under a larger event — an edge cluster under a mesh event, a mesh
event under a controller event — or an edge cluster held with its head off the
roster (§7.3) is still checked on every tick but not shown; its episode stays
open and out of its confirmation window, so its row reads `degraded — symptom
live`. The row of an episode whose symptom is not judged while the Log keeps it
(§8.8) reads `not judged — node off the roster`, and once the id is back `not
judged — node back on the roster` until the next engine tick; where it came back
not ready, first `not judged — interview unfinished` while its interview is not
finished (§2.3), then `node just interviewed` until the registry load sent at
its ready has run. The reason is read at the frame, and its short form is `not
judged`. One held by its own detector at the last tick, on a node that tick
judged (§8.8), reads `degraded — symptom live` until the next, though its node
has left since. A symptom still
shown on the id is live, and its row says so: the device on the id shows it, or
its detector still reads what the failed device left on the id until a swap is
seen (§2.3): its samples until they leave the window, an `rtt-degraded` breach
held on its last slow round trip (§7.2.4), or a `rate-fallback` run, which has
no window, until a new reading ends it. Through 0.81.0 an episode not judged entered its confirmation window,
and a roster blink read `confirming — symptom absent`. An eviction or a device
swap discards it; one whose symptom had ended before the node left runs its
window on. An episode can also enter its confirmation window though no tick
judged its symptom ended: when a held symptom's hold runs out (withdrawn
unjudged, §8.8; a `mesh-interference` withdrawn this way closes `unverifiable`
after the window), when a shown `quiet-node` is handed to `node-down` (§7.2.4),
and when the 10-minute window of a `return-path-degraded` or
`chronic-return-path` falls under 20 sends, which neither detector can judge.

REMEDY's open-episode line, under the all-clear, partial-coverage, not-judged,
needs-a-human, not-seen-to-end and controller-only headings, keeps the same
rule: when any open episode is of such a kind it reads `◷ The ledger has 3 open
episodes (3 in the confirmation window); none can be scored — see ENGINE.`, or
`N cannot be scored` beside scored ones (`N unscoreable` in its shorter forms),
where it read `The ledger is still scoring 3 episodes`. An episode whose ENGINE
row reads `not judged` is counted by that word, and the line does not say the
ledger is scoring: `◷ The ledger has 2 open episodes (1 confirming, 1 not
judged) — see ENGINE.` One its own detector held at the last engine tick, on
a node that tick judged, an `s2-desync` through a dark lane (§8.8), is live to
the ledger, so it is counted with the scored ones, though REMEDY's row for it
reads `(cannot be judged now)`, or where its node stands if it has left since.
One whose node that tick found off the roster, or back with its interview or
registry load still to come, is `not judged`, held or not.

**Provenance (v0.41).** `LogEvent.source` gained a third value, `engine`.
Auto-ping logged through `logAction` — the OPERATOR's sink — so the Log screen
rendered every autonomous probe and every "STILL DEAD" give-up as `operator`,
telling the operator they had done what the engine did. Engine-initiated writes
now go through `logEngineAction`, render as `engine (auto)`, and the kind word
(which hardcoded "operator action" one layer above the source field) follows.

## 5. The Evidence Store (M2)

The evidence store is the trustworthy time-series substrate the entire remediation engine reads from. Everything downstream — the baseline learner (M3, `baselines.ts`), the symptom detectors (`symptoms.ts`), the interference watch (`interference.ts`), and the outcome verifier (`outcomes.ts`) — reads its time series from this store, alongside the live roster, the controller snapshot and driver-link state. Its single job is to convert the noisy, cumulative, restart-scarred counters that `zwave-js` emits into a bounded, per-node, on-disk series in which **a number is either true or absent** — never fabricated, never silently zeroed. The implementation lives in `server/src/zwave/evidenceStore.ts`; `DESIGN.md §3.1` is its contract. The header comment states the discipline plainly: `null` means *"cannot know this window" — absence of evidence, never evidence of health.*

The store is created by `createEvidenceStore(opts)` (a closure-based factory, not a class) and wired into the poller by the constructor in `zwave/zwaveData.ts`:

```ts
this.evidenceStore = evPath
  ? createEvidenceStore({ path: evPath, cadenceMs: this.evidenceSampleMs, log: this.log })
  : null;   // no path: no store at all
```

When `EVIDENCE_PATH` is unset (bare dev), there is no store at all and the engine stays dormant.

### 5.1 Two tiers, both first-class

The store keeps two independent time horizons per node, and — critically — **staleness is per-tier**:

| Tier | Structure | Horizon | Cap constant | Feeds |
| --- | --- | --- | --- | --- |
| **Coarse tier** | 30-min `CoarseBucket`s per node | 14 days | `DEFAULT_COARSE_HORIZON_MS = 14·24·60·60·1000` | the INTERFERENCE diurnal heatmap, measured route stability, DETAIL's EVIDENCE section and, since v0.82.0, one detector, `missed-replies`, which judges its last 24 h (baselines fold fine samples directly) |
| **Fine ring** | one `EvidenceSample` per node per sample tick | ~40 min | `DEFAULT_MAX_SAMPLES = 240` (at the 10 s cadence) | recent-window detectors, the baseline fold (each engine tick folds the sample it just recorded) + the outcome after-window verifier |

The two are held in separate maps: `const fine: EvidenceMap = new Map()` and `const coarse = new Map<number, CoarseBucket[]>()`. The fine ring has a **1 h staleness gate** (`DEFAULT_MAX_AGE_MS = 60·60·1000`) that applies *only* to it on load; coarse buckets are pruned individually to the 14-day horizon. A 3-day-old coarse bucket is valid history, not stale state. The load-time reasoning: a daily power blip must not wipe two weeks of coarse history. `COARSE_BUCKET_MS = 30·60·1000` is exported because measured route stability (`routeStability`) needs the bucket width to state the span it covers.

### 5.2 The per-sample shape

Each fine-ring row is an `EvidenceSample`:

```ts
interface EvidenceSample {
  t: number;                       // capture time (epoch ms)
  dTx:      number | null;         // Δ commandsTX      over the window
  dTimeout: number | null;         // Δ timeoutResponse over the window  ← primary RF signal
  dDropTx:  number | null;         // Δ commandsDroppedTX
  dRx:      number | null;         // Δ commandsRX
  dFlaps:        number;           // Alive↔Dead transitions (event-accumulated, always concrete)
  dRouteChanges: number;           // LWR route changes     (event-accumulated, always concrete)
  dS2Resync:     number | null;    // S2 SPAN resyncs (event-accumulated, v0.26); null when the S2 log lane is not listening (§6.11)
  fresh: boolean;                  // did a stats event actually arrive this window?
  rtt:      number | null;         // driver EMA, rounded to 0.1; meaningful ONLY when fresh
  rssi:     number | null;         // driver EMA; anything but a finite negative → null; meaningful ONLY when fresh
  rateKbps: number | null;         // LWR protocolDataRate mapped to kbps
  routeKey: string | null;         // 'direct' | 'r5-8-...' — the repeater path
  status: NodeStatus;              // roster level at capture — dwell context, NEVER diffed for flaps
  lastSeen:  number | null;        // driver-WS (v0.13) real last-communication time
  isListening:          boolean | null; // driver-WS (v0.13)
  isFrequentListening:  boolean | null; // driver-WS (v0.13) — FLiRS/beaming vs sleeping-battery
}
```

Two field families carry the design's hardest-won lessons:

- **`dTimeout` is the primary reliability signal, not `dDropTx`.** Per `RESEARCH.md §0`, `commandsDroppedTX` does **not** count RF ACK failures — an RF failure marks the node **DEAD** while that counter stays 0. The real RF-failure signals are (a) `dFlaps` (Alive↔Dead status transitions) and (b) `dTimeout` (a reply-expecting command — a Get, a supervised Set, or a secure send's nonce Get — whose reply never arrived, with the node staying Alive). The TUI's reliability metric is therefore `timeoutResponse/commandsTX` (shown as **TMO**), and `dDropTx` is captured only for completeness.

- **`dFlaps` / `dRouteChanges` are event-accumulated, never level-sampled.** The `status` column is *dwell context only.* Sub-window Alive↔Dead flaps are invisible to level-sampling by construction, so the caller accumulates them from `zwave_js/subscribe_node_status` events (`flapAccum` in `zwaveData.ts`) and from the route-change diff (`routeChangeAccum`, gated by `isRouteChange` — both endpoints known), then **drains** them into each sample. The header calls this "the design review's core catch." Because they are drains, `dFlaps` and `dRouteChanges` are always concrete integers, even when the counter deltas are `null`.

`rssi`/`rtt` are re-sampled driver EMAs and carry information **only when `fresh`** — otherwise they are pseudo-replicated identical readings that would collapse downstream MAD (median absolute deviation) to 0. `rssi` is passed through `cleanRssi()`, which keeps only a finite negative reading (the shared `rssiReading` rule in `health.ts`), so the driver sentinels 125/126/127, a plain `0`, and any non-finite value all become `null`. `rateKbps` maps `lwr.protocolDataRate` through `RATE_KBPS = { 1: 9.6, 2: 40, 3: 100, 4: 100 }` (4 = Long-Range 100k). `routeKey` comes from the shared `routeKeyOfLwr` (v0.32.0 — the ONE definition of route identity): **`null` when the driver reported no `lwr` at all** (lost visibility is a fact about what the add-on can see, not about the mesh), `'direct'` for an empty repeater chain, else `'r' + repeaters.join('-')`. Route-change counting (`isRouteChange`) requires BOTH endpoints known — a route that cannot be seen has not moved.

### 5.3 Counter discipline (cumulative → delta, four guards)

The `zwave-js` counters are **cumulative since driver start**. `guardedDeltas(prev, cur)` turns two snapshots into a windowed delta and enforces four guards, in order. Any guard tripping returns all four deltas as `null` and flags the window `invalid: true`:

```ts
function guardedDeltas(prev, cur) {
  if (!prev) return { …null, invalid: true };                 // 1. no baseline yet
  const windowMs = cur.t - prev.t;
  if (windowMs <= 0 || windowMs > maxWindowMs)                 // 2. MAX-WINDOW bound
    return { …null, invalid: true };
  if (cur.tx < prev.tx || cur.timeout < prev.timeout ||        // 3. WHOLE-WINDOW invalidation
      cur.dropTx < prev.dropTx || cur.rx < prev.rx)
    return { …null, invalid: true };
  const dTx = cur.tx - prev.tx; /* …etc */
  const cap = (windowMs / 1000) * maxDeltaPerSec;              // 4. PLAUSIBILITY bound
  if (dTx > cap || dTimeout > cap || dDropTx > cap || dRx > cap)
    return { …null, invalid: true };  // logged once via implausibleLogged
  return { dTx, dTimeout, dDropTx, dRx, invalid: false };
}
```

| Guard | Rule | Constant | Rationale |
| --- | --- | --- | --- |
| **Max-window bound** | a gap `> 3× cadence` (or `≤ 0`) nulls all deltas and re-baselines | `MAX_WINDOW_CADENCES = 3` → `maxWindowMs = cadenceMs·3` (30 s at 10 s cadence) | Long gaps are not time-attributable. |
| **No baseline** | the first sample after start/reset has no `prev` → null + invalid | — | Nothing to difference against. |
| **Plausibility cap** | a delta exceeding `(windowMs/1000)·maxDeltaPerSec` is nulled + logged once | `DEFAULT_MAX_DELTA_PER_SEC = 40` msg/s | Z-Wave's shared bandwidth is ~10–20 msg/s mesh-wide, so 40/s per node is safely impossible. This is the backstop against a fabricated full-lifetime delta. |
| **Whole-window invalidation** | if **any** of the four counters moved backward, **all** deltas for that sample are null | — | One driver, one restart, one shared lifetime. Per-field nulling let a cross-lifetime delta on one field masquerade as valid. |

There is a fifth guard **upstream, at the source.** `onNodeStats` (`zwaveData.ts`) runs `statsCounters(e)` and, if any counter field is missing or non-finite, **rejects the whole event** rather than coercing it to 0 — the previous cached stats stay authoritative. The comment names the exact failure this prevents: a coerced-0 snapshot re-baselines the deltas at zero, and the next real cumulative value then lands as "one giant fabricated 'valid' delta." The store's plausibility cap is the second line of defense should such a value ever reach `record()`.

`implausibleLogged` is a process-lifetime latch so the implausibility warning is emitted at most once, not on every poll.

### 5.4 The `fresh` flag (pseudo-replication guard)

`fresh` answers "did a real stats event arrive since the previous sample?" It is computed by the caller in `isFreshSample(prev, stats)` (`zwaveData.ts`) and requires **both** conjuncts:

```ts
function isFreshSample(prev, stats) {
  if (prev == null) return false;                    // first-ever sample is NOT fresh
  const seenAdvanced  = (stats.lastSeen ?? 0) > 0 && stats.lastSeen !== prev.seen;
  const countersMoved = stats.commandsTX !== prev.tx || stats.commandsRX !== prev.rx ||
                        stats.timeoutResponse !== prev.to || stats.commandsDroppedTX !== prev.dr;
  return seenAdvanced && countersMoved;
}
```

For a **(re)subscribe** replay the counter conjunct is defence in depth. Since v0.26 a replay with no counter movement carries the previous arrival stamp, and a first delivery stamps nothing (§2.5), so `seenAdvanced` alone keeps it out; the counter conjunct would still stop it if that stamping rule regressed. Treating a replay as an observation is the pseudo-replication leak that would drive downstream MAD to 0 and manufacture false confidence. Inside the store, `fresh` gates every re-sampled EMA aggregate — the coarse fold only counts `rssi`/`rtt`/`rate` into a bucket `if (s.fresh && …)`, and `NodeCoverage.freshSamples` counts only genuine observations.

Since v0.64.6 `seenAdvanced` reads an arrival stamp that moves only on the three hearing counters (§2.5), so an interval whose only movement was a response timeout or a dropped send is not fresh: it no longer counts as an RTT/RSSI observation or toward an after-window's liveness floor (`freshN`, §9). The counter conjunct is load-bearing for one case: an interval whose only movement was a dropped RX advances the stamp, but the sample signature does not carry that counter, so that interval is not fresh either.

### 5.5 The coarse fold

Every recorded sample is immediately folded into its node's current 30-min bucket by `foldCoarse(nodeId, s, invalid)`. The bucket start is `t0 = Math.floor(s.t / COARSE_BUCKET_MS) * COARSE_BUCKET_MS`. A `CoarseBucket` sums **only valid deltas** and aggregates **only fresh** EMA observations:

```ts
interface CoarseBucket {
  t0: number;                              // aligned bucket start
  n: number; freshN: number; invalidW: number;   // sample / fresh / invalid-window counts
  dTx; dTimeout; dDropTx; dRx;             // Σ of VALID deltas only
  flaps; routeChanges;                     // Σ of the event drains
  s2; s2N;                                 // Σ of S2 resyncs over the s2N samples with a
                                           // known reading (s2N null in a pre-v0.76.1 bucket)
  rssiN; rssiSum; rssiMin; rssiMax;        // over FRESH rssi only
  rttN; rttSum;                            // over FRESH rtt only
  rateMin;                                 // worst (lowest) negotiated rate seen
}
```

The fold has a **backward-clock-step guard**: if a sample's `t0` lands in an *earlier* bucket than the ring's last (an NTP step-back), it never appends an out-of-order or duplicate `t0`. It searches back up to 4 buckets for an exact `t0` match to fold into; if none is nearby it **drops the fold** (the fine tier has already nulled that sample's deltas anyway). Pruning to the horizon happens cheaply, only when a new bucket is born: `while (ring[0].t0 < s.t - coarseHorizonMs) ring.shift()`.

An all-quiet bucket — no fresh observations, no events, no traffic — older than a day is **omitted from disk** by `bucketWorthPersisting(b)`. A missing bucket contributes exactly what it should to every sum read from the tier: nothing. Every bucket of the last day is kept, all-quiet ones included (v0.82.0, `SAMPLED_KEEP_MS` = 24 h): missed-replies counts the half-hours of the day the node was sampled in (§7.2.4), and that count reads a bucket's existence, not its sums, so an omitted one read as a half-hour not recorded after every restart. On load, `normalizeCoarseRing()` re-sorts by `t0` and **merges duplicate-`t0` buckets**, repairing any ring written by the pre-fix fold after a clock step.

### 5.6 The controller ring (+ reserved background channels)

There is **one** controller ring (`ctrlRing`, capped at `CTRL_MAX_SAMPLES = 240`), not one per node. `recordController(stats, fresh, at, bg)` runs the controller's serial-link counters (`messagesTX`, `messagesDroppedTX`, `NAK`, `CAN`, `timeoutACK`, `timeoutResponse`) through the **same** delta discipline, producing a `ControllerSample`. The plausibility cap is looser here — `ctrlCap = (windowMs/1000) · maxDeltaPerSec · 10` — because the host↔stick serial link carries far more than any single node's RF; a lifetime-sized jump is still orders of magnitude beyond it. Backward-counter and window guards are identical.

The `bg0..bg3` fields hold the **per-channel background RSSI** (the mesh noise floor). They were reserved at M2 and are populated by the v0.13 read-only driver-WS client: the caller only passes `bg` when the reading is fresh (`≤ 90 s` old) and the driver's homeId matches HA's (`driverHomeOk()`); a stale reading is recorded as `null`, not re-used. The interference watch (M6) reads these channels.

**The controller noise-floor coarse tier.** The 240-sample fine ring spans only ~40 min. Alongside it, `recordController` folds each sample's **median floor** (`medianNoiseFloor` in `health.ts`, the one rule `interference.ts medianFloor` also calls: the median of the noise readings — finite, negative and above `NOISE_FLOOR_MIN_DBM`, `-120` dBm — in the leading channel run, so the two never disagree; since v0.75.2 `load()` drops a bucket folded under the older rule with the driver's `-128` stand-in in it, because a sum cannot be un-folded) into a single 30-min `CtrlCoarseBucket` ring — the long-horizon tier. Each bucket keeps `floorN`, `floorSum` (→ mean), `floorMin`, `floorMax`; the fold mirrors the node coarse tier exactly (same `COARSE_BUCKET_MS`, same backward-clock discipline, prune-to-horizon on bucket birth). It is persisted as an *optional* `controllerCoarse` key (schema stays **v2** — a pre-tier file reads it empty) and is **age-judgment-free** on load: like the node coarse tier it survives boot-grace and staleness, because a multi-day noise-floor history is history, not current state. `controllerCoarse()` exposes it; the interference view reduces it to `noise.trendCoarse` (§10.3) so the screen's noise trend spans days and survives restarts.

### 5.7 Route-failure ring, coverage metadata

`recordRouteFailure(nodeId, between, at)` latches a `routeFailedBetween` event as it arrives — this datum is transient (the driver rewrites the route statistics on every TX report), so it must be captured event-driven, never by polling. `onNodeStats` calls it once per TX report, with the exceptions §2.5 lists: for the pair on an event's own `lwr`, or on its `nlwr` when the throttle folded the failover into the next report (v0.80.1, §2.5); through v0.80.0 a repeat failure on the same hop after a return to the stored route was not recorded. Each node keeps a small ring capped at `ROUTE_FAIL_RING = 20`; `between` is the `[last-functional, first-non-functional]` node-id pair. **Read path (v0.35):** `zwaveData.routeFailures(nodeId)` → `DataProvider.routeFailures` → TOPOLOGY's Route-failures panel (§3.7), and (v0.68.0) `routeFailureTally` in `haStates.ts` → `sensor.zwave_tui_route_failures`, the seven-day count ranked by link (§12.11). Between v0.13 and v0.35 this ring was written and never read — the add-on knew precisely which hop each transmission had died on and told the operator only that a node was unhappy.

**Rate run (v0.64.6).** `foldRateRun(prev, sample)` folds every recorded sample into a per-node `RateRun { routeKey, sawHundred, belowTx, firstBelowTxAt, lastBelowTxAt, rateKbps, steadySince?, left? }`, read by rate-fallback and edge-cluster (§7) through `rateRun(nodeId)`. It exists because the ~40-minute fine window cannot hold a sweep-only node's previous transmission, and its rules follow where zwave-js sets the rate (Node.ts `updateRouteStatistics`: `protocolDataRate: txReport.routeSpeed`, called only under Driver.ts `if (hasTXReport(result))`): only an acknowledged transmission is a reading; a 100k reading proves its route and clears the count; a below-100k reading counts once, unless it lands < 30 s (`RATE_FALLBACK_MIN_GAP_MS`) after the previous counted one; a reading on a different route starts a new run that remembers nothing of the old route (a 100k reading proves the new route at once, a below-100k one leaves it without capability), except on the route the node left last (below); a tick with no route visibility or no reading leaves the run as it was. `firstBelowTxAt` is when the slow stretch began: its first slow reading (v0.82.2). A 100k reading clears the count at once, and `rate-fallback` with it; it ends the stretch only when it comes at least `RATE_STEADY_MS` (5 min) after the first of an unbroken row of readings at 100k. Time alone ends nothing: after one reading at 100k, however long the silence, a slow one goes on with the old start. A failing link still carries a frame at 100k now and then, and dated anew by each one a device no longer counted as having gone slow with its neighbours (§7.3.1). The run is saved with the snapshot (`rateRuns`, optional; `firstBelowTxAt` as `fb`) and restored on `load()` whatever the fine tier's fate — it exists for evidence older than the ring; a file written without it re-folds from the restored ring, and a run saved without `fb` keeps an unknown start until the route has read 100k and then slow again. `steadySince`, since when every reading was at 100k, is not saved: a run saved with its newest reading at 100k is over at the next reading at 100k after the load, and goes on with its old start if that reading is slow. `evictNode` and `reset()` drop it.

**The route left last (v0.82.2).** The driver rewrites `lwr` from every transmit report, so one send that fails over puts a node on another route and the next may put it back. `left` keeps the run of the route used just before this one and the time of the first reading off it. A reading on that route again within `RATE_RETURN_MS` (150 min) goes on with its run: a slow one is the next slow reading of the same run, a 100k one clears its count. That is the default sweep cadence (120 min) plus the 30 min a late read is allowed, so a node only the sweep reads is back in time when its next read is. One route is kept, without what it had left itself, and in memory only: a restart forgets it. Through v0.82.1 any other route erased the run. On the reference mesh a node left, for one minute, a route that had just carried 100k; back on it, it read 40k, still did ten hours later, and raised nothing. Its log of six days holds 35 such returns within the 150 minutes. By the speeds it gives at each route change, going on with the run would have raised `rate-fallback` once more in them: that time. It gives no speed between changes, so it cannot rule out more.

`NodeCoverage` is the metadata that **survives ring eviction and restarts** so that "no evidence rows" is distinguishable from "node never communicated" — the ghost detector depends on this distinction:

```ts
interface NodeCoverage {
  firstSeenAt: number; samples: number; freshSamples: number;
  probesAsked: number; probesAnswered: number;                 // liveness sweep (v0.37; sweep lane only since v0.40.2)
  probesSelfProven: number;                                    // persisted since v0.37; one arm of the four-way ProbeClass judgment
  probesEchoOnly: number; probesAttribUnknown: number;         // the other three arms, persisted since v0.49.0
  probesUnheard: number;
  probesReadAsked: number; probesReadAnswered: number;         // the sweep probes sent as a routed read (v0.71.0), a subset of the two above
  probeReroutes: number;                                       // sweep reads that failed over from a stored route (v0.71.0)
  laneEpoch?: number | null; creditEpoch?: number | null;      // store-level disclosure stamps (v0.63.1, v0.64.4)
}
```

`registerNode(nodeId)` (called for **every** roster node each tick, even before its first stats event) is idempotent and seeds `firstSeenAt`. Store-level `recordingSince()` records when collection first began. `samples`/`freshSamples` are cumulative and *not* ring-bounded. **Read path (v0.35):** `zwaveData.evidenceCoverage(nodeId)` joins this record with live subscription state (`statusFeedLive` / `statsFeedLive`, from the `statusSubbed` / `statsSubbedNodes` sets) and surfaces it in NODE DETAIL's EVIDENCE section (§3.7). Subscription state is part of coverage by DESIGN §3.1: "no evidence" from a node whose feeds are DOWN is a monitoring hole, not node silence, and the two must not render identically. `evictNode(nodeId)` wipes **all** state for a node that left the network, or whose own Home Assistant device changed (a replacement by another product, or a misread hardware id, caught at a registry load while the add-on keeps running; §2.3, v0.79.5) — a reused node-id must start from a clean slate, or inherited history would merge two physical devices and pre-satisfy the ghost detector's coverage precondition. A replacement of the same product is not told apart and keeps its evidence.

### 5.8 homeId binding + reset-through-to-disk

The persisted envelope carries the controller `homeId`. `bindHomeId(id)` is called on the first poll that reveals the live home id (in `refresh()`, `zwaveData.ts`). On a mismatch with the loaded/live id it calls `reset()`:

```ts
bindHomeId(id) {
  if (homeId === id) return;
  const conflict = (loadedHomeId != null && loadedHomeId !== id) || (homeId != null && homeId !== id);
  homeId = id; loadedHomeId = id;
  if (conflict) { log('controller home id changed — discarding …'); this.reset(); }
}
```

`reset()` clears every in-memory structure, nulls `since`, and — the key durability guarantee — sets `dirty = true` and **immediately calls `save()`**. A stick swap while the add-on was stopped, followed by a crash before the next scheduled flush, must not resurrect another network's rings under this network's node ids. `load()` performs the same cross-check: a persisted `homeId ≠ live homeId` starts fresh.

### 5.9 Persistence: atomic, columnar, dirty-flagged

The on-disk format (`interface Persisted`, `SCHEMA_V = 2`) is genuinely **columnar** — parallel arrays per field per node (`FineCols`, `CoarseCols`, `CtrlCols`) rather than an array of objects, which keeps the file small and cheap to parse. `save()`:

- is a **no-op when nothing was recorded since the last write, the symptom engine's carry matches the one last written or restored** (v0.79.3) **and the carry holds no open driver drop** (v0.79.5: one is written at every save, so after a clean stop the file's save time is the stop) — avoids SD-card write amplification;
- **prunes again at save time** (`saveCutoff = now() - coarseHorizonMs`) so the file never keeps a beyond-horizon bucket, and drops all-quiet buckets older than `SAMPLED_KEEP_MS` (24 h) via `bucketWorthPersisting` (v0.82.0: those of the last day are kept, §5.5). Memory is pruned only when a node's new bucket is born (§5.5), so a node that stopped sampling serves its old buckets from memory until a restart reloads the file;
- writes **atomically**: `writeFileSync(tmp, …)` then `renameSync(tmp, path)`, where `tmp = ${path}.tmp` — a crash mid-write leaves the old good file intact;
- **never throws** — a failed write is logged and swallowed.

Flushes are driven on a **~15-minute cadence** (`EVIDENCE_FLUSH_MS`, default `900_000` since v0.26; was 5 min), by the symptom engine's prompt save (a change to what a crash must not lose, at most once a minute, v0.79.3, apart from the first tick's write-out of a restored carry, v0.79.5, §7.2.4) and by an explicit save on shutdown — not a fixed full-file rewrite every tick.

### 5.10 Load path + host-boot grace

`load()` reconstructs state with a careful ordering the review flagged as "a data-destroyer" if gotten wrong. The pivotal variable is **boot grace**:

```ts
const grace = bootGraceMs > 0 && uptimeMs() < bootGraceMs && !clockCarried;   // DEFAULT_BOOT_GRACE_MS = 180_000
```

`uptimeMs()` is host uptime (`os.uptime()·1000`). `clockCarried` (v0.40) is `ageMs > uptimeMs() + 60_000` — an age only a clock that kept running while the host was down can show — and lifts grace for such a clock (§7.1.7). On a no-RTC host, the clock restores *behind* the last flush's `savedAt` after a power blip, so `ageMs = now() - savedAt < 0` is the **normal** post-blip state — it means the clock is bogus *now*, not that the file is bad. Grace is evaluated first, so:

- `savedAt <= 0` (bogus at *save* time) → start fresh unconditionally;
- `!grace && ageMs < 0` (future-dated with a *trusted* clock) → start fresh;
- `fineTooOld = grace || (maxAgeMs > 0 && ageMs > maxAgeMs) || ageMs < 0`.

Under grace or when the fine ring is too old, the store **still loads the coarse tier, coverage metadata, controller ring, controller noise-floor coarse tier (`controllerCoarse`), route-failure rings, and (v0.64.6) the per-node rate runs (`rateRuns`)** — dropping *only* the recency-dependent fine ring. Coarse pruning is even skipped under grace (`if (!grace && t0 < cutoff) continue`) because the clock can't be trusted to judge "old." The fine tier is loaded only when `!grace && !fineTooOld`. Rate runs are re-folded from the fine ring inside that fine-only block; the persisted `rateRuns` are applied afterwards and override the re-fold, so a file written without `rateRuns` (before v0.64.6) rebuilds its runs only when the fine ring itself loads, and under grace or a stale ring starts with none. The controller ring restore was added by the review after it was found to be write-only and silently dropped on every restart. Each loaded field is validated (finite `t`, integer node id > 0, `status` clamped to `0..4` else `NodeStatus.Unknown`), the fine ring is re-bounded to `maxSamples`, and a top-level `try/catch` starts fresh on any parse failure.

**Driver lifetimes (v0.77.3).** The snapshot also carries, per node, the counters of its newest sample and its RTT seed (`lives`, optional: `tx`/`to`/`dr`/`rx`, plus `k0`/`a0` when the node has a seed; §7.2 `rtt-degraded`). `load()` restores them only when the driver can still be the one the file describes: `!fineTooOld` (no boot grace, the save under an hour old, the clock not behind it) **and** the host is still on the boot that wrote the file, since a host restart restarts a driver on it. The boot is told by when it began: the save writes `bootAt = now() − uptimeMs()`, and the load needs its own within a minute of it. Comparing the file's age with uptime instead would pass a reboot on a host whose clock came back behind the save (a 100 s age against 200 s of uptime); the boot start does not move with the clock's error. Each node's first sample after the load has no previous counters, so it is held against its saved ones by the `guardedDeltas` rule: none lower, and the node takes up its saved seed; any lower, and the driver restarted while the add-on was down. One driver keeps every node's counters, so that one node ends the carry for all — every seed already taken up from the file is dropped (compared by identity, so a seed re-taken since is kept) and no node yet to sample takes one up; a restart seen live does the same. Counting on the whole fleet matters: a node that had barely transmitted before the save can out-count its saved counters in the new lifetime before the add-on is back, but the mesh's busier nodes cannot. A node that has not sampled since the load keeps its carried entry through the next save; `evictNode` drops a node's entry (a device re-included on that id starts at zero and would otherwise read as a new driver), and `reset()` and `load()` clear them all. A seed that is not carried is re-taken from the node's next fresh reading, as in v0.77.1, when seeds were kept in memory only. `lastTx(nodeId)` reports the `commandsTX` recorded with the node's newest sample, the count the baseline fold judges that sample at (§7.1.7).

**The symptom engine's carry (v0.79.3).** The snapshot also carries the `node-down` dwells (`nodeDown`, optional: per node `s`, its since, and `l: 1` once raised), the newest driver restart seen over the driver link (`driverStart`, optional: `f`/`t`, the span it started within) and, since v0.79.5, a driver link the server ended that no handshake has followed (`driverDrop`, optional: when it ended). Each `nodeDown` entry also carries `st: 1` once judged a start death. Since v0.82.2 it carries as well which nodes have a part in which repeater's fault (`shared`, optional: one `[node, repeater, began, at]` for each, §7.3.1). They come from the engine at each save (`carry`), stamped with the engine's network. Once the engine has taken the restored carry, a save while the add-on runs (the 15-minute flush, the prompt save) writes only the raised node-downs and the start deaths, and the shutdown save also writes the dwells still waiting (v0.79.5: the engine's `carry` reads `stopped`, which `stop()` sets before it saves). Until the engine has taken the restored carry (`takeCarry()`, at its first tick) a save writes back what was restored, so a second restart before that tick loses nothing; the driver link's part is this run's (v0.79.5): a driver restart it saw, else the restored one, and the drop as its driver client holds it, so a drop the client's first handshake ended is written as the span it closed, not as open. A carry stamped with another network than the store's is not written: a change of network while running resets the store before the engine has wiped its own state. `load()` reads `nodeDown` at any age and under boot grace, since the engine reads each dwell again at its next tick before it counts (a node read Alive, Awake or Asleep there drops it; Unknown is no reading), keeping the boot verdict the dwell carries (v0.79.5). On the boot that wrote the file (the `bootAt` test above) it reads every entry and `driverStart`, and `driverDrop` when the file is at most `DRIVER_DROP_CARRY_MS` (10 min) old; on another boot only the raised entries (`l: 1`) and neither of the other two, since a host restart is a newer driver start of its own. `carriedDriverDrop()` returns the restored drop without taking the carry, for the driver client the data layer builds before the engine's first tick. An inverted span and malformed entries are skipped, and a reset for another network drops the carry. The dirty flag alone does not gate a save of it: a carry that differs from the one last written or restored is saved even when no sample was recorded (HA's roster can go stale through a Z-Wave JS restart, just when a driver restart is seen), and a carry with an open drop is written at every save, so the file's `savedAt` is the last save of a run that stopped with the link down. The comparison is by content, sorted by node, so the same dwells in another order write nothing. `shared` is not compared: its `at` moves on every tick a cluster is shown, and a node's problem comes with a sample that marks the store dirty, so every save writes it but none is made for it. It is read on any boot, an entry that is not four positive numbers skipped; the engine takes the parts whose node and repeater are on the roster, and its first tick drops those that have run out. §7.2.4 has what the engine does with it.

### 5.11 Config knobs

| Env / option | Default | Effect |
| --- | --- | --- |
| `bootGraceMs` | `DEFAULT_BOOT_GRACE_MS = 180_000` | distrust recency while host uptime is below this; `0` = off |
| `coarseHorizonMs` | `DEFAULT_COARSE_HORIZON_MS = 14 d` | coarse prune horizon |
| `EVIDENCE_FLUSH_MS` → `evidenceFlushMs` | `900_000` (15 min, v0.26) | dirty-flush interval |
| `EVIDENCE_PATH` → `path` | unset: no store, engine dormant (bare dev only; the add-on's run script sets `/data/evidence.json`) | on-disk location |
| `EVIDENCE_SAMPLE_MS` → `cadenceMs` | `routePollMs` (`ROUTE_POLL_INTERVAL_MS`, from `route_poll_interval`, default 10 s) | sample cadence; **drives `maxWindowMs = cadenceMs·3`** |
| `maxAgeMs` | `DEFAULT_MAX_AGE_MS = 3_600_000` | **fine-tier-only** staleness; `0` = never |
| `maxDeltaPerSec` | `DEFAULT_MAX_DELTA_PER_SEC = 40` | plausibility cap (msg/s) |
| `maxSamples` | `DEFAULT_MAX_SAMPLES = 240`, floored at `ceil(MAX_DETECTOR_WINDOW_MS / cadenceMs) + 1` (`MAX_DETECTOR_WINDOW_MS` = 30 min, v0.63.0) | fine-ring cap per node; the floor keeps the ring spanning the longest detector lookback at a fast cadence and applies to the default only — an explicit value is honoured exactly |

Note that `DEFAULT_CADENCE_MS = 10_000` inside the store is the fallback if the caller supplies nothing; in production the caller passes `cadenceMs = evidenceSampleMs`, which resolves to `routePollMs`.

### 5.12 Size budget

The bounds are enforced by test, not asserted. Worst case per node: fine `240 × 10 s` + coarse `672 × 30 min` (14 days), every column at maximal width, serialized ≤ **80 KB/node**. That is ≈ 3 MB for the live 39-node mesh and scales linearly (a 232-node mesh ≈ 19 MB on `/data`). Typical real files run far smaller because all-quiet buckets are omitted and real values are narrower than the worst case. A unit test enforces the per-node worst case.

### 5.13 Data flow: how one tick becomes evidence

The producer is `zwaveData.sampleEvidence()` (`zwaveData.ts`), fired on `evidenceSampleTimer` every `evidenceSampleMs`:

1. **Wedge guard first.** `if (lastOkAt == null || now - lastOkAt > max(2·refreshMs, 10_000)) return;` — if the roster/stats feed is itself stale, the whole tick is skipped. A gap in the ring is honest; a fabricated healthy window is not.
2. For each roster node: `registerNode(nodeId, now)` (coverage), then look up cached `statsByNode`. **A node with no cached stats is skipped** — fabricating zero counters would poison the delta guards; its flap/route events stay accumulated and drain into its first real sample. **A node whose latest statistics event is younger than `STATS_SETTLE_MS` (300 ms) is sampled on the next tick instead, at most one tick in a row (v0.64.6):** zwave-js throttles statistics to one event per 250 ms, emitting the first change at once, and it increments `commandsTX` before it rewrites the route statistics the transmission produced — so a sample between the two events would read the previous frame's rate as this transmission's reading. Counter deltas carry into the deferred sample.
3. Compute `fresh = isFreshSample(prev, stats)`; update the freshness signature; drain and delete `flapAccum` / `routeChangeAccum` / `s2Accum`. Flaps are also copied into `flapsThisTick` for the §9 confound guard.
4. Attach `s2Resyncs` (the drained `s2Accum` count, stored as `dS2Resync`; `null`, never 0, unless the S2 log lane has watched this sample's whole window without a break and the driver log's node filter includes the node — §6.11), then the driver-WS telemetry (`lastSeen`, `isListening`, `isFrequentListening`) or `null`.
5. `record(...)` → `guardedDeltas` → push to fine ring (bounded) → `foldCoarse` → bump coverage → `dirty = true`.
6. Controller: `ctrlFresh = ctrlStats !== prevCtrlStatsRef`; attach `bg` RSSI only if `≤ 90 s` fresh and `driverHomeOk()`; `recordController(...)`.
7. `runEngine(now)` — the just-recorded samples are read straight back out via `forNode` / `controllerSamples` / `coverage` / `rateRun` / `recordingSince` by `detectSymptoms(...)`, then folded into baselines (quarantining symptomatic nodes so the baseline never chases the pathology). The route-failure ring (`routeFailures`) is not a detector input: its readers are TOPOLOGY's Route-failures panel (§5.7, §3.7) and, since v0.68.0, `sensor.zwave_tui_route_failures` (§12.11).

On shutdown (`stop()` in `zwaveData.ts`) the store is flushed once more. The reader side — `baselines.ts`, `symptoms.ts`, `interference.ts`, `outcomes.ts` — never mutates the store; it only queries the accessor methods, which return the live in-memory arrays (`forNode` returns `fine.get(nodeId) ?? []`).

## 6. Read-Only Driver-WS Evidence Client (v0.13)

The engine's single most valuable diagnostic — the real RF **noise floor** — is one that Home Assistant's WebSocket API refuses to hand over. `driverWsClient.ts` (shipped in v0.13, specified in DESIGN.md §2.1) is the strictly read-only side-channel that recovers it, alongside two other driver-only signals HA drops (per-node `lastSeen` and the `isListening`/FLiRS capability flags). It is the one place in the add-on that talks to a second WebSocket — `ws://core-zwave-js:3000`, the zwave-js-server the official Z-Wave JS add-on hosts on the HA internal network — and it does so under a set of hard, non-negotiable safety constraints because that socket is **unauthenticated and privileged**.

The whole client is a single factory, `createDriverWsClient(opts)`, returning a `DriverWsClient` handle (`start`/`stop`/`state`/`status`/`schema`/`homeId`/`peerClosedAt`, the last since v0.79.5, plus the log-lane and RF-off accessors of §6.7 and §6.11). It never mutates the mesh, never transmits RF, and can never cause the add-on to fail to start. Every failure mode — unreachable server, wrong schema, wrong network — collapses to **dormancy**: the dependent telemetry stays `null`, the detectors that need it stay dormant and say so, and auto-ping and the liveness sweep cannot run without the capability flags only this client supplies (§6.10). The add-on still monitors through Home Assistant. This is the design's "collapse method, never measurement" tenet applied to an entire data source.

### 6.1 Why HA WS cannot provide the noise floor

The reason this client exists at all is a specific, verified gap in HA's Z-Wave integration, documented in RESEARCH.md §1.5 and §3.2.

The Z-Wave JS driver *does* measure background RSSI. `ControllerStatistics.backgroundRSSI` holds a per-channel `{average, current}` for channels 0/1 (mandatory) and 2/3 (optional), auto-polled whenever the send queue is idle ≥ 5 s, at most every 30 s, as an EMA with α = 0.9 (RESEARCH §1.5). The Python client library parses it. But HA's `zwave_js` integration (`api.py`) subscribes to controller statistics and **forwards only** `messages_tx/rx`, `dropped_tx/rx`, `nak`, `can`, `timeout_ack`, `timeout_response`, and `timeout_callback`. As RESEARCH §1.5 records it:

> `background_rssi` is silently dropped at HA's WS boundary, even though the python lib parses it. Noise-floor / SNR analysis is impossible through HA today.

RESEARCH §3.2 confirms the same absence for the whole active-diagnostic toolkit (`check_lifeline_health`, `background_rssi`, `get_node_neighbors`, priority routes, etc.): the library implements them, but HA Core never wired them to WS commands. The consequence stated there is decisive — "priority routes, neighbors, and background RSSI require the driver-WS phase." Interference monitoring, a top user priority, is therefore *impossible* through HA alone. The noise floor is not an EMA HA is late in sending; it is a field HA structurally strips. The only way to read it is to connect to the driver's own WebSocket, which is precisely what this client does — and nothing more.

### 6.2 Security posture and the closed command allowlist

Because `ws://core-zwave-js:3000` has **no authentication** (the official add-on declares `ports: 3000/tcp: null`, reachable only by internal DNS — RESEARCH §3.3), anything reachable on it is reachable *unconditionally*, including full route surgery, health checks that flash lights, and destructive node removal. The client's governing rule is therefore that it may issue only passive commands, enforced in code rather than by convention.

The allowlist is a frozen constant:

```ts
export const DRIVER_WS_ALLOWLIST: readonly string[] = Object.freeze([
  'set_api_schema',
  'start_listening',
  'start_listening_logs',
  'stop_listening_logs',
]);
```

Every outbound frame goes through one `send(command, extra)` chokepoint that throws on anything else:

```ts
function send(command: string, extra: Record<string, unknown> = {}): void {
  if (!DRIVER_WS_ALLOWLIST.includes(command)) {
    throw new Error(`driver-ws: command '${command}' is not on the read-only allowlist`);
  }
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ ...extra, command, messageId: `dw-${++msgId}` }));
}
```

Two subtleties are load-bearing:

- **`set_api_schema`, `start_listening` and the log-stream pair only.** No `ping`, no health check, no route command — nothing that transmits RF. `start_listening` returns the full state dump and then streams passive statistics events; `set_api_schema` merely pins the wire format; `start_listening_logs` / `stop_listening_logs` (v0.26, §6.11) toggle this client's own log subscription server-side. All mesh-mutating actions stay on the *authenticated* HA WS through the existing `ActionRunner` chokepoint (DESIGN §2). The driver WS is never used for anything that changes state.
- **Spread order defends the allowlist.** `extra` is spread *first* so the checked `command` and the generated `messageId` always win. A caller (or a future bug) that passed `extra.command = 'remove_failed_node'` alongside an allowlisted `command` cannot smuggle it through — the object literal's own `command` key overwrites the spread. The v0.13 review flagged this precise spread-order bypass; the fix is the field ordering in the `JSON.stringify` payload.

The header comment states the re-exposure rule flatly: nothing received here is ever proxied or re-exposed — not to the TUI transport, not to ingress, not verbatim to logs. Logs carry types and counts, never payloads (§6.6). The one exception is the durable log archive (§12.9, v0.75.4): by default it keeps the driver log stream on disk, redacted before it is written.

### 6.3 Schema negotiation: 32–41, dormant-not-fatal

zwave-js-server pushes a `version` frame on connect: `{type:'version', homeId, driverVersion, serverVersion, minSchemaVersion, maxSchemaVersion}`. The client negotiates a schema version it knows how to parse, within a tested band:

```ts
export const DRIVER_SCHEMA_MIN = 32;
export const DRIVER_SCHEMA_MAX = 41;
```

The floor of 32 is not arbitrary: the driver renamed commands at schema 32 (`heal_node` → `rebuild_node_routes`, RESEARCH §3.3), which is the tested floor for the surrounding engine's vocabulary. The ceiling of 41 is simply the highest schema this client's parsing has been validated against — both are tunable constants, bumped as the parser is re-tested against newer servers.

The `version`-frame handler in `onMessage` computes:

```ts
const negotiated = Math.min(serverMax, DRIVER_SCHEMA_MAX);
if (negotiated < DRIVER_SCHEMA_MIN || serverMin > negotiated) {
  // permanent dormancy — a server's schema range doesn't change mid-life
  teardownSocket();
  setState('dormant', `schema mismatch (server ${serverMin}..${serverMax}, tested ${DRIVER_SCHEMA_MIN}..${DRIVER_SCHEMA_MAX}) — driver telemetry dormant`);
  return;
}
negotiatedSchema = negotiated;
send('set_api_schema', { schemaVersion: negotiated });
send('start_listening');
```

Handshake outcomes:

| condition | result | rationale |
| --- | --- | --- |
| `min(serverMax, 41) < 32` | `dormant` | server too old — the renamed commands land at 32, the client's floor |
| otherwise | `set_api_schema` + `start_listening`, then `live` | negotiate `min(serverMax, 41)`, refuse below 32 |
| `serverMax <= 0` (no usable range / garbage handshake) | `dormant`, socket torn down | wrong endpoint or malformed peer — not a zwave-js-server the client can parse |
| `serverMin > negotiated` | `dormant` | server refuses everything ≤ the client's ceiling — outside the tested band |

Crucially, schema mismatch is **permanent dormancy, not a retried failure**: a running server does not change its schema range mid-life, so retrying would only churn. The `'dormant'` state is a latch — `scheduleReconnect` and `connect` both early-return on it — so a mismatched server is left alone until an explicit fresh `start()` (which clears the latch, e.g. after a config fix + restart). Connection *loss*, by contrast, is transient and *is* retried (§6.5). Dormancy is never fatal to the add-on: the negotiated schema is logged, the dependent telemetry stays `null`, and the interference/quiet-node/capability-dependent detectors report their own dormancy honestly.

### 6.4 Ping/pong liveness — keeping a healthy-but-idle socket alive

A naive "no bytes in N seconds ⇒ reconnect" liveness check would be actively wrong for this data source. A quiet all-battery mesh, or a 500-series controller that never runs `GetBackgroundRSSI`, legitimately sends *no application messages* for long stretches. Killing that healthy socket every `livenessMs` would churn reconnects all night. So liveness is a **WS protocol ping/pong probe**, not application traffic.

`lastMsgAt` is bumped on `open`, on every `message`, and on every `pong`. An interval timer (installed in the `open` handler) runs at a quarter of the timeout, capped at 30 s (every 30 s at the 5-min default). It first checks the handshake (v0.53.0), then enforces a two-stage idle rule:

```ts
const livenessMs = opts.livenessMs ?? 5 * 60_000;               // default 5 min
const checkMs = Math.max(250, Math.min(livenessMs / 4, 30_000)); // tick cadence
const openedAt = Date.now();                                    // set in the open handler
const handshakeMs = Math.min(livenessMs, 30_000);               // the handshake's own clock (v0.53.0)
livenessTimer = setInterval(() => {
  if (state !== 'live' && Date.now() - openedAt > handshakeMs) {
    teardownSocket('handshake timeout');         // logged at error; a pong never moves openedAt
    scheduleReconnect('handshake timeout');
    return;
  }
  const idle = Date.now() - lastMsgAt;
  if (idle > livenessMs) {                       // neither app-msg NOR pong for a full window
    teardownSocket();
    scheduleReconnect('liveness timeout');       // truly wedged → reconnect
  } else if (idle >= livenessMs / 2 && ws?.readyState === WebSocket.OPEN) {
    ws.ping();                                    // half-interval nudge; the pong resets idle
  }
}, checkMs);
```

The `sock.on('pong', …)` handler resets `lastMsgAt`, so a live-but-idle socket answers the half-interval ping and is kept up. Once the link is live, only a peer that answers *neither* application traffic *nor* pings within the full `livenessMs` is terminated and reconnected. Before that, the handshake has its own clock (v0.53.0), measured from `open`, which a pong does not refresh: a socket not `live` within `min(livenessMs, 30 s)` of `open` is terminated and reconnected even if it answers pings, logged at error as `handshake never completed`. Until v0.53.0 a peer that answered pings but never completed `start_listening` sat in `handshake` for the life of the process. The quarter-interval `checkMs` is deliberate: it guarantees the probe ping (at half the timeout) and its pong land *well* before the terminate threshold. If the check ran at the half-interval, the ping tick and the terminate tick would coincide and a healthy socket's survival would be a coin-flip — the v0.13 review caught exactly this. Every timer is `.unref()`'d so it never holds the event loop open at shutdown.

### 6.5 Connection lifecycle and reconnect backoff

`connect()` tears down any prior socket, opens a new `WebSocket(url, { maxPayload: 32 MiB, handshakeTimeout: 10_000 })`, and wires the `open`/`pong`/`message`/`error`/`close` handlers. The state machine surfaced by `state()`:

```
disabled → (no url; permanently off)
connecting → handshake → live       (happy path)
              │            │
              └── dormant  └── backoff → connecting …   (transient loss, retried)
stopped   (stop() called; a later start() re-establishes)
```

Reconnect uses capped exponential backoff, computed in `scheduleReconnect`:

```ts
const reconnectBaseMs = opts.reconnectBaseMs ?? 5_000;
const reconnectMaxMs = reconnectBaseMs * 60;                // ~5 min at the default base
const delay = Math.min(reconnectBaseMs * 2 ** Math.min(attempts - 1, 10), reconnectMaxMs);
```

Both `reconnectBaseMs` (default 5 s) and `livenessMs` (default 5 min) are constructor-tunable; the add-on constructs the client with their defaults (`createZwaveData` passes `livenessMs` only from its test option `driverWsLivenessMs`, which the add-on does not set). A third input, `peerClosedAt` (v0.79.5), seeds a link the server ended that the previous run of the add-on carried (§6.7). `scheduleReconnect` early-returns when `stopped` or `dormant`, so a stopped or schema-dead client never spins. `attempts` is reset to 0 the moment the state dump processes successfully (the `result` handler that transitions to `live`), so a healthy reconnection starts backoff fresh. The handler goes no further when a callback the dump called stopped the client, or stopped and restarted it (v0.79.6): the homeId cross-check of §6.8 stops it from there. Until v0.79.6 the handler then declared the link `live` with no socket under it: nothing reconnected it, DRIVER LINK read `live`, and the S2 lane read `refused` (`s2_lane` too), until the next network change or restart of the add-on. `error` is logged (message only) but does not itself schedule a retry — `close` always follows and owns the reconnect, avoiding a double-schedule.

`start()` is idempotent (guards on `started`), clears a `dormant` latch on a deliberate re-establish, and no-ops when `url` is empty. `stop()` sets `stopped`, clears `started` (so a later `start()` can re-establish — restart symmetry), cancels the reconnect timer, tears down the socket, and moves to `stopped` (or `disabled` if there was never a URL). It keeps an open peer close (v0.79.5; until then `stop()` cleared it), which `peerClosedAt()` reads: one is set only while no handshaken link has followed it, so the stop ended no link the driver answered on, and the next handshake still reports it — after a later `start()` (the network-change cycle of §6.8), or in the next run of the add-on, which loads the shutdown save's copy on the same boot within 10 minutes (§5.10). A live link the stop ends sets none: the teardown strips the close listener first.

### 6.6 Payload-safe parsing and logging

The socket is privileged and unauthenticated, so a hostile or buggy server must not be able to flood the logs, forge log lines, or poison the driver maps. Four exported sanitizers (`parseLastSeen`, `redactUrl`, `safeTag`, `saneNodeId`) enforce this, plus one internal cleaner (`cleanDbm`):

| helper | guards against | behavior |
| --- | --- | --- |
| `cleanDbm(v)` (internal) | RSSI sentinels | rejects non-finite values and anything `≥ RSSI_SENTINEL_MIN (125)` → `null` (the "no reading" sentinel) |
| `parseLastSeen(v)` | mixed serializations | accepts a positive epoch number, or an ISO string through `Date.parse()`; one with no offset is read as UTC (`Z` is appended: the driver sends UTC without it); else `null` |
| `redactUrl(url)` | leaking `ws://user:pass@host` credentials to logs | regex-replaces userinfo with `***@` before any URL is logged |
| `safeTag(v, max=40)` | log flooding / forged log lines via attacker-controlled strings | strips control chars `\x00-\x1f` and `\x7f-\x9f` (C0, DEL, C1), truncates to 40; non-strings render as a number or `?` |
| `saneNodeId(v)` | a buggy/hostile server growing the driver maps with junk ids | accepts only an integer in `[1, 4000]`, else `null` — the callback is skipped |

The connection's `message` handler wraps `JSON.parse` in a try/catch that logs only `'driver-ws: unparseable frame ignored'` — never the payload. Unknown frame types fall through the `onMessage` switch's `default` and are silently ignored, never logged verbatim. `driverVersion`/`serverVersion` reach the log only through `safeTag`. This is the "log types/counts, never payloads" rule made literal.

### 6.7 What it feeds: the callbacks

`start_listening` returns a `result` frame carrying the full `state` dump (parsed by `onStateDump`), after which `event` frames stream in (parsed by `onEvent`). Both funnel into typed callbacks. A callback may stop the client, or stop and restart it (v0.79.6): the handshake it came with goes no further, and a state dump hands on no further node, is not logged as processed and does not make the link live. The other callbacks for the same node or the same event are still called; the data layer's seven data callbacks return at once while its homeId latch is set (§6.8). `onDriverLogGap`'s `ended` note is the exception: a teardown sends it, so that callback must do neither: a stop there runs the teardown again before the lane is reset, which sends the note again, so an unguarded stop there recurses until the stack overflows; a start inside `stop()` leaves the client stopped, with later `start()` calls doing nothing until a `stop()`. `onS2Resync` (v0.26) and `onDuplicateDrop` (v0.74.0) are fed by the driver log stream of §6.11, and so are `onDriverLog` (v0.75.4, every logging event, for the durable archive) and `onDriverLogGap` (v0.76.0, a typed note for each gap or change in that stream). `onNodeDeclared` (v0.73.0) is fed by the state dump, a node's `ready` event and that one value's `value added`/`value updated` events. The controller RF-off reading (v0.65.0), matched on that same log stream, is not a callback but a pull accessor, `controllerRfOffSince()`, read by auto-ping (§11.12); so are `s2LaneResumeAt()`, `driverLogLevel()` and `logNodeFilter()` (v0.76.0, §6.11). The callbacks:

```ts
interface DriverWsCallbacks {
  onBgRssi?: (channels: BgRssiChannels, at: number) => void;              // controller background RSSI (ch 0..3)
  onControllerStatus?: (status: CtrlStatus, at: number) => void;         // v0.82.3: ready, unresponsive or jammed (dump, then each change)
  onNodeLastSeen?: (nodeId: number, lastSeen: number) => void;           // driver-side last communication (epoch ms)
  onNodeFlags?: (nodeId, { isListening, isFrequentListening }) => void;  // capability flags (listening / FLiRS)
  onHomeId?: (homeId: number, link: { peerClosedAt: number | null }) => void; // cross-check + driver-start detection (v0.79.3)
  onS2Resync?: (nodeId: number) => void;                                 // v0.26: an S2 SPAN-resync log event attributed to a node (§6.11)
  onDuplicateDrop?: (nodeId: number) => void;                            // v0.74.0: the driver dropped a node's S2 frame as a duplicate (repeated-frames)
  onNodeDeclared?: (nodeId: number, declared: Declared) => void;         // v0.73.0: a sleeping node's declared report interval (missed-report)
  onNodeRefreshQueries?: (nodeId: number, queries: number | null) => void; // v0.75.0: the Gets a user refresh would send (refresh trial)
  onDriverLog?: (ev: Record<string, unknown>) => void;                   // v0.75.4: every driver logging event, for the archive (§12.9)
  onDriverLogGap?: (gap: LogGap) => void;                                // v0.76.0: a gap or change in that stream, for an archive note
}
```

**Background RSSI — the real noise floor.** `parseBgRssi(bg)` extracts channels 0–3 from the controller's `statistics.backgroundRSSI` blob. Per channel it prefers the driver's own EMA (`average`) — the canonical floor estimate — and falls back to `current` when `average` is absent; both pass through `cleanDbm`, which keeps the int8 range a radio can report (`-128 ≤ v < 125`) and maps the sentinels `≥125` and anything below `-128` to `null` (v0.75.1). An `average` of **exactly 0** beside a `current` of NotAvailable (127) is zwave-js's "no value yet" seed — `averageRSSI` returns 0 when its first reading is "not available" — not a 0 dBm floor (v0.75.1). A **trailing** run of such channels is absent, like a long-range channel the controller does not report, so it shows `—` instead of a red 0 dBm; an **interior** one keeps its 0, because a `null` would end the leading run of channels and drop the real readings after it, and no floor takes a non-negative value as a reading (`noiseReading`). A saturated receiver also averages as 0 dBm, but its `current` is ReceiverSaturated (126): that channel keeps its 0 and shows it. No floor takes a 0 as a reading (`noiseReading`, v0.75.2); a receiver that saturates after real readings decays toward 0 without reaching it, and reads as a very noisy floor. **Known limitation:** when the first poll after a driver start is "not available", the driver's EMA (α = 0.9) decays from that 0 seed — about −10, −19, −27 dBm … toward a true −100 — and after twenty polls the seed still carries 12 % of the weight (−88 dBm); those readings are negative and reach the floor. It has not been seen on the reference controller: over 14 days its 30-minute tier's highest bucket was −95.4 dBm, during a rise of the floor that began on 2026-11-12 and held (median −104.3 dBm before, −99.6 after), not a decay from 0. It returns `null` unless at least one channel has a finite value, so an all-empty blob never fires the callback. It is seeded once from the state dump (`onStateDump` reads `controller.statistics.backgroundRSSI`) and thereafter refreshed from `controller` `"statistics updated"` events (`onEvent`). The result type `BgRssiChannels = (number | null)[]` deliberately preserves channel *position* — channels 0/1 are mandatory and 2/3 optional-and-trailing (RESEARCH §1.5), so a null gap must not be compacted.

**Controller status: a jam on the record (v0.82.3).** The driver marks its controller *jammed* when a transmission finds the radio channel busy, and *unresponsive* when the controller does not answer it; commands wait meanwhile. A jam is over in a second or two as a rule, so no screen can show it. `ControllerStatusLog` (`controllerStatus.ts`, pure) turns each spell into one line in the add-on log and on the Log screen, at its end, with its length:

```
[zwave-tui] controller: radio channel jammed for 1.2 s from 14:05:06Z
[zwave-tui] controller: radio channel jammed 3 more times from 14:07:10Z, 4.1 s at the longest
```

One that goes on for `CTRL_TELL_MS` (10 s) is told while it does (`… jammed since 14:05:06Z, 10.0 s so far`), and its end as well (`… no longer jammed after 2 min`). For `CTRL_LOG_SPACING_MS` (10 min) after a line, the spells of that kind are counted and told together, or at shutdown. With the driver link down the end of a spell cannot be seen: an open one is dropped, and the state dump of the next link says whether it goes on.

**Node `lastSeen`.** `parseLastSeen(node.statistics.lastSeen)` yields the *real* last-communication epoch — a datum HA's `network_status` does not forward (RESEARCH §3.7 notes `last_seen` "is not forwarded by api.py"). Seeded from each node in the state dump, then advanced by node `"statistics updated"` events. This is what the quiet-node detector needs to distinguish "silent because sleeping" from "silent because gone."

**Capability flags — `isListening` / FLiRS.** From each state-dump node, and from a node's `ready` event (v0.73.1): `isListening` is read as a strict boolean (anything else → `null`, i.e. "unknown", never a defaulted "listening"). `isFrequentListening` arrives at the negotiated schema as the FLiRS wake-up period (`false`, `"250ms"` or `"1000ms"`), so `true` or any non-empty string reads as FLiRS, `false` as not, and anything else as `null` (v0.73.4; before it, no FLiRS device was recognised). HA's `network_status` omits `is_listening` entirely; before v0.13 the add-on could only infer it from CC info. These flags gate the battery/FLiRS guards and the quiet-node detector (a mains listening node silent far past the liveness sweep's cadence is a symptom; a FLiRS or sleeping node is never a quiet-node candidate).

**`homeId`.** Captured from the `version` handshake and passed straight out for the cross-check below. The same callback stamps the connection time for auto-ping's burst refusal (v0.65.0), and its `link.peerClosedAt` (v0.79.3) says when the previous handshaken link ended without this client ending it, which the data layer records as a known driver start for node-down (§7.2.4; what ends a link is there too). A `stop()` in between keeps it, and a restart of the add-on on the same boot carries it, through `evidence.json` (`driverDrop`, §5.10) and the client's `peerClosedAt` option (v0.79.5), when a save wrote it at most 10 minutes (`DRIVER_DROP_CARRY_MS`) before the next run loads the file, so that run's first handshake reports it as well.

### 6.8 The homeId cross-check: purge-and-stop on a wrong-network mismatch

`driver_ws_url` is operator-configurable, so it can point at the *wrong* Z-Wave network's server (e.g. a Z-Wave JS UI user with two controllers). If it did, that foreign network's `lastSeen`/`isListening`/noise would be aliased under *this* network's node ids for the life of the process — a silent, corrupting error. The consumer in `zwaveData.ts` guards every driver datum with a cross-check against HA's authoritative `homeId`.

The decision is a pure function, `driverHomeGuard(driverHomeId, haHomeId, latched)`:

```ts
if (latched) return { ok: false, newlyMismatched: false };
if (driverHomeId == null || haHomeId == null) return { ok: true, newlyMismatched: false }; // OPTIMISTIC while unknown
if (driverHomeId === haHomeId)               return { ok: true, newlyMismatched: false };
return { ok: false, newlyMismatched: true };                                               // PROVEN mismatch
```

The policy is **optimistic while either id is unknown** — the driver's fast state dump routinely lands before HA's first `network_status` poll, and dropping that early data would waste it. But because data is admitted during that optimistic window, the moment a mismatch becomes *provable* (both ids known and different) the consumer must scrub everything it let in. `driverHomeOk()` does exactly that on the `newlyMismatched` transition, exactly once:

```ts
this.driverHomeMismatch = true;   // latch — cleared only when HA's own home_id changes
this.driverBgRssi = null;
this.driverLastSeen.clear();
this.driverListening.clear();
this.driverDeclared.clear();      // declared report intervals (missed-report)
this.driverRefreshQueries.clear(); // refresh-trial Get counts (v0.75.0)
this.sleeperLatch.clear();
this.dupDrops.clear();            // duplicate-S2 drop times (repeated-frames)
this.driverWs?.stop();            // quiesce — stop parsing the foreign event stream entirely
this.log(`driver-ws: server homeId … ≠ HA homeId … — telemetry PURGED + client stopped (check driver_ws_url)`);
```

Two properties matter. First, the eight data callbacks (`onBgRssi`, `onControllerStatus`, `onNodeLastSeen`, `onNodeFlags`, `onDuplicateDrop`, `onNodeDeclared`, `onNodeRefreshQueries`, `onS2Resync`) each begin `if (!this.driverHomeOk()) return;`, so no *further* foreign datum is admitted after the latch. `onHomeId` and the archive feeds `onDriverLog` / `onDriverLogGap` are not guarded: stopping the client ends the archive feeds, and driver log lines archived before the mismatch was provable stay in the archive. Second, the client is not merely ignored but **stopped**, so it stops parsing the foreign network's stream altogether — belt and suspenders. The stop comes from inside the client's own callbacks when Home Assistant's home id is known before the driver's state dump lands, as it always is after the network-change cycle below. The dump's first callback then proves the mismatch, unless a read of the cross-check lands between the handshake and the dump and proves it first; either way the client stays `stopped` (v0.79.6; before, a proof inside the dump left the stopped client reported `live`). On a genuine network change (HA's own `home_id` changes), the consumer resets its caches, forgets the previous server's home id and cycles `driverWs.stop(); driverWs.start()`, letting the fresh handshake re-decide against the new id. Until v0.79.6 it kept that id, so a read of the cross-check before the new handshake (the sleeper watch reads it on every call) compared it with the new one, and after a stick swap, which moves the driver server too, proved a mismatch that was not there: the telemetry was purged and the client stopped for the rest of the run. A driver link back on the new network before Home Assistant reports the new home id (the server restarted on the new stick while Home Assistant's `zwave_js` entry is still reloading) is still compared with Home Assistant's previous id: the mismatch latches, the telemetry is purged and the client stopped until the roster poll that reads the new id runs the network-change path. The mismatch latch (`driverHomeMismatch`) holds for the rest of the run unless that network-change path runs: it clears the latch before cycling the client, and a URL still pointing at another network latches again at the new handshake. Otherwise a misconfigured URL fails safe until the operator fixes it and restarts.

### 6.9 Downstream: staleness gating and the interference surface

The consumer never trusts a driver reading indefinitely. Wherever the noise floor is used, it is **staleness-gated at 90 s** (the driver polls ~every 30 s on idle) and re-checked against `driverHomeOk()`:

- The evidence sampler records the controller's per-channel `bgRssi` only when `now - driverBgRssi.at <= 90_000 && driverHomeOk()`; otherwise it records `null` — an honest unknown, never a re-used stale floor (`recordController(..., bg)`).
- The controller snapshot's `backgroundRSSI` field applies the same 90 s gate and passes the channels through `leadingRun()` (the leading contiguous run of present channels, preserving true channel indices) — a stale or absent reading reverts to `[]`, which the screens render as the assumed −95 dBm fallback (`-95 dBm assumed` on Overview and Heatmap; `not reported by HA`, or `not from HA` in the row's short form, and `(assumed fallback)` on Controller).
- **One rule for what a reading is (v0.75.2).** `health.ts` `noiseReading` — finite, negative, and above `NOISE_FLOOR_MIN_DBM = -120` — and `medianNoiseFloor`, the median of the readings in the leading run, compute every floor: the screens' (`computeNoiseFloor`, and their "measured" tag `hasRealNoise()`, which now means the floor came from a reading), the health score's, the detectors' (`symptoms.ts` `representativeFloor`, which also says whether it was measured), Interference's and the persisted trend's. 0 is the driver's "no value yet" seed and its stand-in for saturation; −128 is its stand-in for "no signal detected", which its EMA mixes into neighbouring readings, while a real floor sits far above −120 (the reference controller reads −105 to −94). Before v0.75.2 the screens, Interference and the trend kept −128 while the detectors dropped it per channel; the health score took the screens' floor and fell back to −95 only when that floor itself was at or below −120; and the detectors' "measured" flag only asked whether a driver sample existed. So with every channel at "no signal detected" the screens read `-128 dBm (measured)`, the health score used −95, and weak-signal labelled its −95 fallback `measured`; with channels `[-128, -104, -101, -93]` the screens used −102.5 and the detectors −101. Coarse trend buckets folded under the old rule with a stand-in in them are dropped on load.

The M6 INTERFERENCE screen (`8`/`f`) is the human-facing terminus. `computeInterference` medians the present channels (`medianFloor`, matching the masthead) and classifies the floor with fixed absolute thresholds in `interference.ts`:

```ts
function noiseBand(floor, real) {
  if (!real || floor == null) return 'unknown';
  if (floor <= -98) return 'clean';       // near-radio ideal ≈ -110 dBm
  if (floor <= -88) return 'elevated';
  return 'noisy';
}
```

When no fresh reading from this network reached the view, the screen names the driver link's state (`driverWsState()`, v0.79.9) rather than one cause for all of them. `driver_ws_url` ships set, and the client reports `disabled` only when the option is empty, so only then does it read *"◷ unavailable — the read-only driver-WS client is not configured. (HA strips backgroundRSSI; set driver_ws_url to enable this.)"*. A live link with no reading reads *"◷ unavailable — no background-RSSI reading from the driver in 90 s."*; any other state is named, *"◷ unavailable — the driver link is still connecting / is still starting up / failed and is retrying / is dormant / is stopped (see ENGINE)."*, with *"(check driver_ws_url.)"* below a link that is retrying or stopped, where a wrong URL can be the cause. A homeId mismatch (`driverLinkFault()`) is named on a row of its own, `⚠ homeId mismatch — driver telemetry PURGED (check driver_ws_url)`, its advice moved to a row of its own where the fault does not fit, and the rest wrapped at its ` — ` onto rows at the advice's indent where it still does not, as at 40 columns. Every other line has shorter whole forms for 60 and 40 columns. Through v0.79.8 every state printed "not connected … set driver_ws_url". When it is connected but no channel is a reading (every value one of the driver's stand-ins), the channels are shown with `median — no reading` and `◷ no floor yet  ≤ −120 = "no signal detected" · 0 = "no value yet" or saturated` (v0.75.2) — never "not connected". This closes the loop back to §6.1 — the one signal HA structurally cannot provide is the one this screen is built around, and its absence is rendered as an honest null.

### 6.10 Configuration

One config knob controls the entire client:

```yaml
# zwave_tui/config.yaml
options:
  driver_ws_url: ws://core-zwave-js:3000
schema:
  driver_ws_url: "str?"     # NOT url? — voluptuous rejects an empty url? default on Save
```

`str?` (not `url?`) is intentional and commented as such in `config.yaml`: HA's voluptuous `url?` validator rejects an empty default at Save time, and empty is a supported, meaningful value here. The run script (`rootfs/etc/services.d/zwave-tui/run`) exports it verbatim:

```sh
export DRIVER_WS_URL="$(opt 'driver_ws_url')"
```

which `config.ts` reads as `driverWsUrl: process.env.DRIVER_WS_URL || null`. The default `ws://core-zwave-js:3000` matches the official Z-Wave JS add-on's internal DNS name and port; Z-Wave JS UI users point it at their own server's WS port. **Empty disables the client entirely** — none is constructed (`driverWs` is `null`), `driverWsState()` reports `'disabled'`, and every driver-fed field stays `null`. The add-on still monitors through Home Assistant, but without the capability flags and the driver log stream this connection supplies, auto-ping and the liveness sweep cannot run (with auto-ping on, it reports `no-capability-data`, which raises `binary_sensor.zwave_tui_degraded`), and the quiet-node, missed-report, missed-replies, s2-desync and repeated-frames detectors stay silent. The same holds while the URL has been unreachable since the add-on started, on an untested schema or on another network; a link lost mid-run keeps the capability flags it already read, so auto-ping keeps running on them. The translation copy (`translations/en.yaml`) says the same and ends: "This connection is never used to control the mesh." That clause is the whole security contract of the module: read-only, optional, and inert with respect to the mesh.

### 6.11 The S2 SPAN-resync watch: driver log-event listening (v0.26)

Section 6.1 explained that HA's WS boundary strips the noise floor. There is a
second, subtler gap on the same boundary, and it hides an entire class of RF
fault: **S2 nonce desynchronisation leaves no trace in any statistics counter.**

Z-Wave S2 keeps a rolling nonce — the SPAN (Singlecast Pre-Agreed Nonce) —
in step between controller and device. When a frame is lost, the two sides
disagree about the nonce, and the protocol recovers by resynchronising: the
receiver requests a fresh nonce and the sender re-transmits with a SPAN
extension. That recovery is *correct behaviour*, and an occasional resync is
completely normal on a healthy secure link.

The diagnostic problem is what a **storm** of them means, and where it shows up.
A node whose link is marginal loses frames faster than the resync can absorb,
so it resyncs repeatedly — but from the counters' point of view nothing is
wrong: the command eventually succeeds, so `commandsTX` increments, no reply
times out, and `commandsDroppedTX` stays where §2 says it stays (near-silent
for RF loss). Every metric the Overview shows can read healthy while a secure
node is quietly burning airtime on retries. The failure is visible **only** in
the driver's log stream.

Node 17 on the reference mesh demonstrated exactly this on 2026-07-31:
twenty `failed to decode the message, retrying with SPAN extension` /
`Dropping message with invalid payload` events over three hours, self-resolving,
with no statistics anomaly of any kind and nothing on any screen.

#### What the driver actually emits

Verified against node-zwave-js v15.26.0 sources, the S2 desync family splits by
direction, and — decisively — by **log level**:

| Direction | Message | Level | Node-attributed | Counted as |
|---|---|---|---|---|
| Incoming (the controller could not decrypt the device's frame) | `Message authentication failed` / `No SPAN is established yet`, `…cannot decode command. Requesting a nonce...` | **`verbose`** | yes | not counted (v0.76.0); kept in the archive |
| Outgoing (the device could not decrypt the controller's frame) | `failed to decode the message, retrying with SPAN extension...` | `info` | yes | **`dS2Resync`** (`s2-desync`) |
| Outgoing, terminal | `failed to decode the message after re-transmission with SPAN extension, dropping the message.` | `warn` | yes | not counted (always preceded by its retry) |

**The detector counts the outgoing retry alone, at `info` and finer (v0.76.0).**
Below `info` the retry is never written, so the lane reads unknown there.
Before v0.76.0 it also counted the incoming family, which streams only when the
Z-Wave JS add-on logs at `verbose` or finer — up to once per secure node that
speaks first after every driver restart, and once for every inbound frame that
arrives out of SPAN step. Counting it made the absolute `S2_ABS` threshold
depend on a log setting changed for unrelated reasons: raising the level would
have read as a new S2 fault. The incoming lines are kept in the durable archive
(§12.9) for review; a detector on them would need its own threshold, calibrated
on verbose data and gated on proven verbose coverage.
The un-attributed driver-level line (`Dropping message with invalid payload`,
logged via `driverLog` with no `nodeId`) is deliberately **not** matched: it
carries no node attribution, and charging resyncs to nobody is worse than not
counting them.

#### Subscribing: `start_listening_logs`

zwave-js-server exposes the log stream through a top-level command pair,
`start_listening_logs` / `stop_listening_logs` (schema 31+; the older
driver-scoped `driver.start_listening_logs` dates to schema 4). Both are inside
the negotiated 32–41 range from §6.3, so the client uses the top-level form. It
is added to the frozen allowlist of §6.2 alongside `start_listening` — it is a
subscription, not a mutation, and it remains true that this client can never
alter the mesh.

Log events arrive as
`{type:'event', event:{source:'driver', event:'logging', formattedMessage, message, level, context, …}}`,
where a node-scoped controller line carries `context = {source:'controller',
type:'node', nodeId, direction}`, the controller's own lines carry
`{source:'controller', type:'controller'}`, value lines (`debug`) carry type
`'value'`, DRIVER dumps (`verbose`) carry `{source:'driver', direction}` with
no type, and SERIAL lines (`debug`) carry `{source:'serial'}`. The S2 and
duplicate matchers require `context.type === 'node'` and a sane `nodeId`
before they look at the text at all. The RF-off watch (v0.65.0) accepts only
the controller's own lines, and only when they START with `Turning RF off` /
`Turning RF on` (v0.76.0): DRIVER dumps and value lines can carry a device- or
user-set string, such as a node name, and the earlier rule (anything but a node
line, the phrase anywhere) let either flip the write lane's gate. No miscount
was possible at the stock `info` level, where neither kind of line streams.

**Matching ignores the 80-column wrap (v0.76.0).** zwave-js-server formats
every forwarded line with zwave-js's `formatLogMessage`, so `message` is
hard-cut at 80 columns and joined with `\n` wherever the column falls — a
production line read `Duplicate command (s` / `equence number 181))`. Every
matcher compares whitespace-squashed text (`logText`), so a cut cannot split a
phrase. Before v0.76.0 the S2 drop line was kept out by where the cut happened
to fall, not by its guard.

#### Three properties of the server the client must defend against

Reading the zwave-js-server source turned up three behaviours that make naïve
log listening unsafe, all handled here:

1. **The forwarder is global and shared.** `configureLoggingEventForwarder`
   starts one transport for *all* subscribed clients, so the **first**
   subscriber's `filter` wins and later clients' filters are silently ignored;
   worse, the internal `restartIfNeeded()` re-attaches with **no filter at all**
   after any log-level change. Server-side filtering therefore can never be
   load-bearing. This client filters **client-side**, treating whatever arrives
   as untrusted, and passes no filter at all rather than depending on one.
2. **There is no throttling of any kind** — one WebSocket message per log line
   per subscribed client, synchronously in the driver's logging pipeline. At
   `debug`/`silly` levels that is every serial frame. The client therefore
   carries its own **storm guard** (`LOG_GUARD`): above 3000 logging EVENTS
   (one per driver entry, however many lines it prints) in a fixed 60 s window it sends `stop_listening_logs` and **pauses** this
   client's subscription (v0.76.0; before, it stopped until the next
   reconnect, which could be days). The pause lasts 5 min, doubling per
   consecutive pause to a 60 min cap; a stream that runs 60 min after a resume
   without tripping starts the ladder again, and a reconnect starts afresh. A
   pause is judged on the loudest `level` the window's lines carried, and on
   the reported level only when they carry none: a window that carried `debug`
   or `silly` lines takes the full hour at once. A `log config updated` event to a
   QUIETER level than the burst's resumes at once; a louder one never does
   (HA's debug logging raises the driver to `debug`). Resuming re-sends
   `start_listening_logs` through the ordinary acknowledgement, so nothing new
   is on the wire, and the resumed stream is metered from zero. Lines that
   arrive after the stop are counted, never matched or archived. While paused,
   S2 samples read `null`, ENGINE shows `S2 lane storm-paused` with the time it
   resumes, and the archive marks the gap (§12.9). A resume that meets a socket
   already closing leaves the pause in place until the close lands, rather than
   reading as a refused subscription. A diagnostic that can drown
   the Pi it is diagnosing is not a diagnostic. Measured at `verbose`
   (2026-10-15): the busiest window was the nightly NVM backup, 1,335 events
   (5,271 lines) in 60 s, 44.5 % of the limit. A Z-Wave JS restart, a
   re-interview, a heal, an inclusion and a reconnect have never been measured
   at `verbose` against it.
3. **The stream runs at the level its forwarder started at**, not at whatever
   the driver reports now. zwave-js-server creates the forwarder's transport at
   the driver's level when the first client subscribes, and refreshes it only
   when a change comes through `driver.update_log_config` (HA's Z-Wave JS Logs
   panel, HA's debug logging) or the forwarder restarts (every subscriber
   leaves, the server restarts, or this add-on reconnects as the only
   subscriber). Z-Wave JS UI's own settings save and its debug-capture restore
   change the driver's level with no event. Volume is therefore not under this
   add-on's control, which is the second reason the storm guard exists.

#### Knowing the driver's log level (v0.76.0)

The level is read from the `start_listening` state dump
(`state.driver.logConfig.level`) at every connect, and from zwave-js-server's
`log config updated` event, which is sent only for changes made through
`driver.update_log_config`. Only the seven zwave-js level names are kept. It is
recorded on the `state dump processed` line, in the archive's `subscribed`
note, and on each change. Because of property 3 the client also tracks the
levels it actually RECEIVES: a storm is judged on the loudest `level` in the
tripping 60 s window (the reported level only when those lines carry none),
the silence watchdog arms while `verbose`-or-finer lines are arriving, and
the connection's loudest level goes into the archive's `ended` note. No new
command is needed: `driver.get_log_config` was considered and rejected.

The driver log's node filter (`logConfig.nodeFilter`) is read from the dump and
from every `log config updated` event, which carries the whole log config (an
absent filter means every node is logged again). A node outside the filter
logs nothing, so its S2 samples read `null`, never 0; a filter that is present
but empty, or holds no valid node id, logs no node at all (zwave-js
`isNodeLoggingVisible`). A change starts a new S2 window (`s2WatchSince`): the
window that spans it counted lines under the old filter. The RF watch is not a
node line and is not moved.

**Below `info`** (`warn`, `error`) the outgoing retry and the controller's RF
lines are never written: the lane is dark, ENGINE shows `S2 lane level`, every
S2 sample reads `null`, and the missed-report watch treats the stretch as
unwatched. A return to `info` or finer starts the watch again, so the window
that spans it reads `null` too. A level or a filter that Z-Wave JS UI's
settings save changes sends no event (`driver.updateOptions`) and stays
invisible until the next connect.

#### What `verbose` costs on this host (v0.76.1)

The Z-Wave JS app hard-codes `forceConsole`, so every driver entry at the
level also goes to the host journal (Docker's journald log driver). The journal
is capped at 500 MB and rotates a file at about 85,300 data objects, so its
reach is that capacity divided by everything every app writes. A 6.35 h trial
on 2026-10-15 measured `verbose` adding about 5,600 data objects an hour
(about 628 driver entries an hour against 3.4 at `info`; 84 % of them queue
busy/idle and background-RSSI lines). At that rate a permanent `verbose`
settles about 4 h above a 36 h journal floor on a typical day and at or below
it on a day the camera stack logs heavily, so `info` stays the permanent
level and `verbose` is for bounded investigations: set it at runtime through
Home Assistant's `zwave_js/update_log_config` (no restart; it reverts at the
next driver restart), start only with enough journal reach, and keep it off
across the nightly NVM backup. The TUI follows the change within a second,
records it in the archive, and keeps the S2 watch unbroken.

#### A detached forwarder (v0.76.0)

A Z-Wave JS UI debug capture replaces the driver's log transports
(`updateLogConfig({transports:[debug], level:'debug'})`, then
`{transports: []}` and a level restore). That detaches zwave-js-server's
forwarder while the server still counts it as started, and no event is sent.
While lines at `verbose` or finer are arriving (the last line came within
60 s, `verboseRecentMs`, of a verbose one), the controller's ≤30 s
background-RSSI poll guarantees more, so 10 min without any line re-subscribes
ONCE per silent stretch (`stop_listening_logs` then `start_listening_logs`).
Arming and disarming each write one add-on log line (v0.76.1), and the engine
sensor's `silence_watchdog` attribute shows the state. The lane reads `silent`
(unknown) until a line arrives, and its watch, the S2
window and the RF watch with it, starts again at that line: the stretch
between the re-subscribe and the line was not watched.

The verdict survives a reconnect to the same network (same home id) while the
dump still reports `verbose` or finer: a silence still unresolved keeps the new
lane `silent` until a line arrives, and an armed watchdog arms the new
subscription from its acknowledgement. HA keeps its log subscription after its
debug logging is turned off (zwave-js-server-python never sends
`stop_listening_logs`), so a forwarder a capture detached stays started, and
detached, across this add-on's reconnect. A dump below `verbose` (a server
restarted at `info`) or another home id drops it.

Limits: a drop to `info` disarms it on the first `info` line more than 60 s
after the last verbose one, and a level event below `verbose` disarms it at
once; a drop to `info` with no event followed by 10 min with no line at all
cannot be told apart from a detach, and costs one re-subscribe and a `silent`
lane until the next line (34 lines in about 3 h at `info` on the reference
mesh). The re-subscribe cannot re-attach while another client holds a log
subscription (HA's Logs panel open, HA debug logging, on or once turned on); a
500-series controller with no background-RSSI poll on a very quiet mesh could
read silent spuriously; a silence check that meets a socket already closing
waits for the close; and after a capture the driver returns to Z-Wave JS UI's
gateway log level (default `info`), not to the level it had before.

Failure to start the log stream is, like everything else in §6, **degradation
not fatality**: the S2 lane goes quiet, `dS2Resync` is recorded as `null`
(unknown, never 0) for every sample, the `s2-desync` and `repeated-frames` detectors never fire, and
the controller RF-off reading (v0.65.0) reads `null` too: a refused, never
acknowledged or dropped lane delivers neither `Turning RF off` nor its
`Turning RF on`, and a reading already set is dropped rather than held, so the
Controller RF off gate (§11.12) never holds auto-ping off through the nightly
NVM backup. A storm PAUSE (v0.76.0) is different: the subscription stays
acknowledged, so a reading taken before the pause keeps its own 2-minute
deadline, and a pause never creates a hold by itself. At `verbose` and finer
the busiest minute is likeliest inside the NVM backup, the very blackout the
gate exists for. The missed-report watch also gives a sleeper one more interval when the stream was not watched throughout its silence (§11.12). Every other signal is unaffected.

#### Into the evidence store

A matched event increments a per-node accumulator, `s2Accum`, which drains into
the next evidence sample exactly as `flapAccum` does (§5) — the same
event-accumulator discipline, for the same reason: level-sampling a rate this
bursty would miss sub-window storms by construction. The sample field is
`dS2Resync`, folded into the coarse tier as `s2` (a `null` adds nothing), and
since v0.76.1 each coarse bucket also counts its known samples as `s2N`, so a
bucket's 0 resyncs over 0 known samples reads blind rather than clean (`s2N` is
`null` in a bucket saved before v0.76.1, whose count was never recorded). It is
`null` unless the lane was watched without a break since before the sample's
window began (v0.76.0, `s2WindowKnown` on `s2WatchSince`): a node's first
sample, and the first after any connect, storm resume, silence (whose watch
restarts at its first line), node-filter change or return to `info`, read
`null` rather than a partial count; so does every sample while the reported
level is below `info`, and every sample of a node outside the driver log's
node filter. Both
are optional on disk: from a pre-v0.26 snapshot the fine `dS2Resync` revives as
`null` (unknown) and the coarse `s2` as `0`, so the schema version does not
change and an upgrade loses no history.

The matcher **never stores or logs** the message text — it only matches it. It
is server-sent data, and §6.6's payload-safety rule applies unchanged. The one
place driver log lines are kept is the durable log archive (§12.9), redacted
before they are written.

---

## 7. Baselines & Symptom Detectors (M3)

M3 is the layer that turns the raw evidence stream (Chapter 5, `evidenceStore.ts`) into *meaning*. It has two halves, each a self-contained module:

- **`server/src/zwave/baselines.ts`** — the learned "normal" for every node. It persists per-node × per-time-of-day statistics so that a relative detector can ask *"is this node worse than its own history?"* rather than guessing at absolute thresholds.
- **`server/src/zwave/symptoms.ts`** — a set of pure detector functions that read live evidence + baselines and emit a ranked list of provenance-carrying `Symptom` rows. It is **advisory**: it *describes* what it sees and never acts. Every operator action that sends to the mesh passes through the Actions Menu or a shortcut key, behind a typed CONFIRM for everything but the `p` ping (Chapter 11; `Z` on ENGINE pauses automatic writes without one and sends nothing), informed by the planner's recommendations (Chapter 8/M4). The autonomous writes, auto-ping (§11.12) and the refresh trial (§11.14), are separate modules: both are opt-in and off by default, both need `write_actions_enabled`, and neither reads the planner or the symptom list itself. Detector output reaches them only through the engine: auto-ping's verification queue carries the outcome ledger's bursts (§9.7) and, since v0.78.0, `rtt-degraded`'s one-probe confirmations (§7.2.4), and the trial acts only on an open `rtt-degraded` episode whose symptom is live this tick.

The two modules are joined by a feedback loop: symptoms decide which nodes are *quarantined*, and baselines refuse to learn from a quarantined node (so the "normal" never chases the pathology). This chapter documents both halves, the exact statistics, every threshold, and the correlation ladder that collapses N per-node faults into one mesh event.

```
EvidenceSample ──▶ baselines.observe()      (learn the normal, unless quarantined)
       │                    │
       │                    ▼
       │            timeoutNormal / rssiNormal / rttNormal
       │                    │
       ▼                    ▼
symptoms.detectSymptoms(evidence, baselines) ──▶ Symptom[]  ──▶ Remedy screen / planner (M4)
       │                                              │
       └───── armingNodes() / symptomaticNodes() ─────┘  (quarantine set feeds back to observe())
```

---

### 7.1 `baselines.ts` — the learned normal

#### 7.1.1 The load-bearing lesson: one statistic does not fit all series

The module header states the design-review rule verbatim: **ONE statistic does not fit all series.** The store keeps *three* kinds of statistic, one per series class, because applying the wrong one manufactures false anomalies:

| Series class | Signals | Statistic kept | Why not the others |
| --- | --- | --- | --- |
| **Continuous** | `rssi`, `rtt` | Median + MAD from a decayed histogram, with a MAD **floor** tied to instrument precision | A degenerate low-dispersion band would otherwise produce an unbounded z-score |
| **Counting** | `timeoutResponse` rate (`dTimeout`/`dTx`) | Decayed Poisson rate λ = Σevents / Σtrials | A mostly-zero series has MAD = 0 by construction; median/MAD would make *any* nonzero reading look infinitely anomalous |
| **Discrete** | `routeKey`, `rateKbps` | *Not stored here* — handled categorically by the detectors (change/dwell) | Location/scale is meaningless on a category |

Note the counting series measures `timeoutResponse`, not `commandsDroppedTX`. Per RESEARCH §0, `commandsDroppedTX` does **not** count RF ACK failures (those mark a node Dead while the counter stays 0); the real return-path signal is `timeoutResponse` — a reply-expecting command (a Get, a supervised Set, or a secure send's nonce Get) whose reply never came while the node stays Alive. The TUI's reliability metric is `timeoutResponse/commandsTX`.

#### 7.1.2 Time-of-day bands

Interference is diurnal (a baby monitor at night must not poison the daytime baseline), so every statistic is stratified into **6 bands of 4 hours each** (`N_BANDS = 6`):

```ts
export const N_BANDS = 6;
export function bandOf(t: number): number {
  const hour = new Date(t).getHours();               // local wall clock
  return Math.min(N_BANDS - 1, Math.floor(hour / (24 / N_BANDS)));  // 24/6 = 4h per band
}
```

Bands 0–5 map to local hours 0–3, 4–7, 8–11, 12–15, 16–19, 20–23. A pre-NTP boot can misband a few samples; the decay + multi-day graduation absorb that.

#### 7.1.3 The persisted data shapes

Everything is held in a `Map<number, NodeBaseline>` and serialized under a schema-versioned envelope (`SCHEMA_V = 1`):

```ts
interface RateBaseline {   // one per band, for the counting series
  events: number;          // decayed Σ timeouts
  trials: number;          // decayed Σ commandsTX (the confidence denominator)
  obs:    number;          // decayed independent-observation count
  days:   number[];        // distinct calendar-day indices seen (bounded)
}
interface HistBaseline {   // one per band, for each continuous series
  bins:   number[];        // decayed bin counts
  obs:    number;
  days:   number[];
}
interface NodeBaseline {
  timeout: RateBaseline[]; // [band]
  rssi:    HistBaseline[]; // [band]
  rtt:     HistBaseline[]; // [band]
  routeKey: string | null; // the route rssi/rtt were learned under; a change resets them
}
```

**RSSI histogram** — 2 dB bins from −120 to −20 dBm ⇒ `RSSI_NBINS = 50`. `rssiBin()` returns −1 (ignored) for out-of-range readings; `rssiCenter(i) = −120 + i·2 + 1`.

**RTT histogram** — a hand-built log-ish edge set, fine near zero and coarser out to 2 s, plus an `Infinity` overflow bin:

```
edges: 0,10,20,…,100        (step 10)
       125,150,…,500        (step 25)
       600,700,…,2000       (step 100)
       Infinity
```

`rttBin(ms)` finds the first edge the value falls below; `rttCenter(i)` is the bin midpoint (the `Infinity` bin is treated as `edges[i]`..`edges[i] + 100`, so its center is `edges[i] + 50`, 2050 ms).

#### 7.1.4 Counting series — the decayed Poisson rate

`foldRate` decays the accumulators by one observation-step (`DECAY = 0.01`, so effective memory ≈ 1/α = **100 observations**) and adds the new window:

```ts
r.events = r.events * (1 - DECAY) + events;   // events = s.dTimeout
r.trials = r.trials * (1 - DECAY) + trials;   // trials = s.dTx
r.obs    = r.obs    * (1 - DECAY) + 1;
noteDay(r.days, dayIndex(at));
```

Folded only from windows **with traffic** — `observe()` guards `s.dTx != null && s.dTx > 0 && s.dTimeout != null`; a null/zero-tx window carries no rate information. The learned normal is read back via `timeoutNormal()`:

```ts
rate  = trials > 0 ? events / trials : 0;
ready = obs >= MIN_OBS (20) && days.length >= MIN_DAYS (3) && trials > 0;
```

The Poisson *upper-tail* anomaly test is not applied here — it lives in `symptoms.ts` (`rateAnomalous`). The baseline only supplies the reference rate λ and a confidence denominator (`trials`).

#### 7.1.5 Continuous series — weighted median + MAD with a precision floor

`foldHist` decays every bin then increments the observed one:

```ts
for (let i = 0; i < h.bins.length; i++) h.bins[i] *= (1 - DECAY);
h.bins[bin] += 1;
h.obs = h.obs * (1 - DECAY) + 1;
```

Ingestion is **fresh-only**: `observe()` folds rssi/rtt only when `s.fresh` is true (and `s.rtt >= 0`). A re-sampled driver EMA carries no new information — pseudo-replication would collapse the dispersion. `histStats()` then extracts the normal:

```
median = weighted median of bin centers
MAD    = weighted median of |center − median|
scale  = max(1.4826 · MAD, madFloor)      // 1.4826·MAD ≈ σ for a normal
```

The **MAD floors** are tied to instrument precision (RESEARCH §1.11) so a degenerate low-dispersion band cannot manufacture an unbounded z-score:

```ts
export const RSSI_MAD_FLOOR = 3;  // dB
export const RTT_MAD_FLOOR  = 8;  // ms (~1 EMA step at typical RTTs)
```

`ready = obs >= MIN_OBS && days.length >= MIN_DAYS`. Note `histStats` still returns a `{median, scale}` even when `ready` is false (with `scale = madFloor` on an empty histogram); the *caller* is responsible for checking `norm.ready` before trusting it — which every detector does.

#### 7.1.6 Graduation — honest learning units

A band **graduates** (its detectors may fire) only after it has seen enough *independent* observations across enough *distinct calendar days*:

```ts
const MIN_OBS  = 20;   // decayed independent-observation count
const MIN_DAYS = 3;    // distinct calendar days
const DAYS_RING = 10;  // distinct-day list is capped at 10 (graduation only needs ≥ MIN_DAYS)
```

Days are tracked by `dayIndex(t) = floor(t / 86_400_000)` and de-duplicated by `noteDay`. This is the "honest learning units" rule: 10-second snapshots are ~99% autocorrelated, so a band that has technically accumulated 20 snapshots in one afternoon is **not** graduated — it needs ≥3 distinct days. A dormant band renders on DETAIL as `still learning · Nd so far — not yet a yardstick` (on the RTT row, `still learning · Nd so far — held to the 300 ms ceiling meanwhile` while that ceiling judges the node), never as a fabricated prior.

#### 7.1.7 Baseline lifecycle — quarantine, decay, reset, boot-grace

Five lifecycle rules protect the learned normal:

1. **Quarantine.** `observe(nodeId, s, quarantined)` folds nothing if `quarantined` is true — neither the timeout rate nor the rssi/rtt histograms — though a route change still resets the bands first once the new route has carried two transmissions in a row, each on its own sample (rule 2, v0.80.1); a quarantined sample for a node with no entry makes none. The caller passes the union of `armingNodes()` ∪ `symptomaticNodes()` (§7.4). Windows *inside* an active symptom's dwell — including the pre-emission **arming window** — are excluded so the baseline never ratchets toward the pathology. Since v0.78.0 the union also takes every node whose RTT average is over the `rtt-degraded` line, started or not (§7.2.4, §7.4): until then the average alone armed the dwell, and one slow round trip no longer does. Since v0.77.1 the caller also drops a sample's RTT (and only its RTT, on a copy; the stored sample is untouched) while a driver restart can still move it by more than the RTT MAD floor: `rttFoldResidue(k, rtt, bandNormal, rttSeed) > RTT_MAD_FLOOR`. Against a band that has learned anything (a median, at least the first bin's 5 ms centre) it is `rttRestartResidue(k, bandMedian, rttSeed)`, which is also the bound `rtt-degraded` subtracts once the band has graduated (before that the detector measures the seed against the average since it, v0.79.0; the detector takes `k` from the roster, at most a poll behind, which differs only on the tick a seed is taken). An empty band reports a median of 0, and a route change empties all of a node's bands; until v0.77.3 that counted a re-routed node's whole round trip as restart and held normal readings for as long as `0.75^(k − k0) × a0` stayed over 8 ms. It now measures the seed against what the driver averaged since it: with `r = 0.75^(k − k0)` the average is `r × a0 + (1 − r) × mean`, so `mean = (rtt − r × a0) / (1 − r)` holds nothing measured up to `k0`, and the seed's share of the reading is `rtt − mean` — about zero for a node whose seed was normal, the decaying excess for one whose was not. The seed reading itself, and a node with no seed, have nothing to measure against and are judged against 0. An empty band is never ready, so this only moves learning. Like the bound, it takes a sample's count and average to come from one statistics event: a sample that caught `commandsTX` moved ahead of the average (the settle rule keeps most out) reads the seed as the node's own average, and lets that one reading into an empty band. A node whose first reading after a restart was normal resumes within a few transmissions; one with a 1 s seed is held for about 17. `rtt-degraded` no longer arms on those readings, so quarantine no longer keeps them out. Since v0.77.3 a tick folds only the sample it recorded (`s.t === now`): a node the settle rule deferred, or one with no statistics yet, recorded none, and its newest sample — folded when it was taken — was folded again. The sample is judged at the `commandsTX` it was recorded with (`evidenceStore.lastTx`), not the roster's copy, which is polled apart from the statistics feed and can trail it; at the trailing count a seed taken that tick looked like one from a later count, and the 2 s ceiling held the reading. DETAIL shows the hold under the RTT normal (*RTT learning is PAUSED — the driver restarted N tx ago*), from `rttSeedHold()`: the verdict on the node's newest RTT reading, set or cleared only when a fresh sample with an RTT is judged, and kept with the seed it was judged against — a new driver, an evicted node or a store reset drops that seed, and the verdict lapses with it rather than standing until the next reading. Until v0.77.3 it was the bound as of the last tick, reading or not, so after every add-on restart it showed on each node within ~21 transmissions of a driver restart before any reading had been held.
2. **Route-change reset.** When both the sample's and the stored `routeKey` are known and differ, all rssi/rtt histograms across **every** band are wiped and `routeKey` is re-stamped (a new route legitimately shifts both signals). It is honoured while the node is quarantined too (v0.80.1), once the new route has carried two transmissions in a row, each on its own sample: it ran after the quarantine return, and quarantine holds every node whose RTT average is over the `rtt-degraded` line, so the first slow reading on a new route was quarantined on its own tick and the wipe never ran. The node was then judged against its old route's normal for as long as every reading on the new route stayed over that line: on the reference mesh a node that left a direct route (25±8 ms, line 57) for one hop at about 61 ms was held to the old line, and `sensor.zwave_tui_recommendation` named it for a repeater. While quarantined, a fresh sample with a transmission on a route other than the stored one records it as pending, a second such sample on the same route wipes and re-stamps, one on a third route replaces the pending one, and a sample back on the stored route drops it; a non-fresh sample, or a fresh one with no transmission known, neither records nor confirms. The node's own report after a failover is such a sample: it still reads the failover route, since the driver rewrites `lwr` only from TX reports. The pending route is held in memory only, so a restart forgets it, and a node reset, a store reset and a reload drop it. So a one-sample excursion, such as the add-on's own read failing over once on a suspect node, keeps the normal and any breach against it, with one rare exception: the statistics throttle can send a transmission's `commandsTX` up to 250 ms before the route it produced, and the sampler defers a node whose statistics arrived in the last 300 ms only one tick in a row, so when the node's previous tick was deferred too, or the route arrives more than 300 ms after the count, a sample can catch the next transmission's count alone (the return's, or one on a third route), read the pending route with a transmission and confirm it; the excursion then costs what a confirmed failover costs (below). Unquarantined, the first sample on a new route wipes the bands, fresh or not, as before. After the wipe the node has no learned RTT normal until the new route's bands graduate: `rtt-degraded` judges a node a confirmation probe can reach by the 300 ms ceiling (§7.2.4), so a breach whose average is under it lets go and one over it stays, and a FLiRS or sleeping node is not judged on RTT at all until then. The cost: a failover that carries two transmissions in a row, each on its own sample, during a breach empties the bands all the same, which releases a breach under the ceiling and any breach of a FLiRS or sleeping node, and the slow readings that follow may then be learned as the normal of whichever route the node is on, the stored route's included once the node returns to it (its first unquarantined sample there re-stamps it and empties its bands). A sample with an unknown route (statistics with no `lwr`) leaves the stored key and every band alone, and a node's first known route is adopted without a wipe (v0.47.0). The timeout-rate baseline is *not* reset by a route change. The cost: a node that re-routes more often than a band can fill (about 23 fresh readings, ~12 days at sweep cadence) never graduates an RTT normal — 23 of 38 nodes on the reference mesh on 2026-11-13 — so `rtt-degraded` holds such a node to a fixed ceiling instead (v0.79.0, §7.2.4).
3. **Decay.** The `DECAY = 0.01` per-observation factor lets genuine improvements be absorbed slowly rather than never.
4. **Forced resets.** `resetNode(id)` drops one node; `reset()` drops everything in memory and saves at once unless saves are latched off. On a controller home-id change the store parks first: memory is wiped, saves are latched off and the file is kept until the operator answers Keep / Resume / Start fresh (§11.13), so the network-change branch's later `reset()` writes nothing. Until v0.35 `resetNode` had **no caller** — the documented triggers above were aspirational. It is now wired to three paths, each calling `zwaveData.forgetNodeBaselines(nodeId)`, and they are idempotent: a **successful `removeFailed`** via the `onNodeRemoved` hook on the ActionRunner (§11.2); the departed-node eviction (absent from the roster 5 minutes, §2.4), which covers HA's own exclude and remove-failed; and, since v0.79.5, a device swap at a registry load while the add-on keeps running (§2.3), which covers a `replace_failed_node` by another product and another product included on the id inside the eviction dwell, and also fires for an interview that misread the node's hardware ids (once for each misread value while the add-on runs, §2.3). A replacement of the same product keeps the failed device's baselines. The reasoning is narrow and checkable — once the node has left the mesh, a later re-include on the same node id is *different hardware*, and comparing it against the departed device's normals is how the engine manufactures symptoms out of a swap. A **failed** removal fires nothing: the node and its history are both still there, and discarding a live node's learned baselines is the larger harm.
5. **A permanently-symptomatic node freezes.** Because quarantine blocks learning, a node that never recovers keeps its **last-healthy** normal forever — on its current route: a node whose route change is honoured while it is symptomatic does not keep the previous route's normal (rule 2, v0.80.1). This is accepted (v0.14 review): a genuinely-broken node that stays on its route stays flagged against its own healthy history instead of normalizing the fault; one that re-routes is judged as rule 2 says, and once a breach is released its slow readings may be learned as the normal of whichever route it is on, the stored route's included once it returns there. DESIGN's bounded-quarantine / forced re-baseline-after-K-weeks is a documented future refinement, not required for correctness.

**Boot-grace is deliberately a no-op for dropping baselines.** Unlike the fine ring's 1 h staleness cap, baselines are age-judgment-free learned state — a daily power blip must not wipe weeks of learning. `load()` keeps the `bootGraceMs` option (default 180 s) only to *skip the max-age check* when `uptimeMs() < bootGraceMs` (the wall clock is untrusted that early):

> **Boot-grace trusts only a clock that PROVABLY CARRIED through the outage (v0.40).** The guard's premise — "no battery RTC, the clock may be hours stale pre-NTP" — is falsified on this hardware: through the 59-minute 08-25 power cut the Pi 5's RTC held time to within 0.2 s, and the uptime-only guard discarded the fine evidence ring and sparkline history ~20 s AFTER NTP had confirmed the clock. The proof of carrying, in both `historyStore` and `evidenceStore`, is an age reading **strictly greater than this boot's uptime plus a minute of slack** — something only a clock that kept running while the host was down can show. The first draft trusted any at-or-past clock, and the pre-release review caught why that fails open: an RTC-less host restores its boot clock from a shutdown-time file, so its ages read ≈ uptime (never negative), and `historyStore`'s bare `number[]` rings carry no per-point timestamps — a wrongly-admitted outage-old sparkline could never self-heal after the NTP step and would render as the live trend for up to its ring lifetime. Under the carried proof both RTC-less signatures (near-epoch and file-restored) start fresh exactly as before v0.40, an RTC host with a sub-minute outage falls back to the old conservative behavior, and the residual is an unclean cut landing more than one dirty-save cadence after the last flush — bounded by the save cadence, not by the outage. Baselines were never dropped by grace and still are not.

```ts
const grace = bootGraceMs > 0 && uptimeMs() < bootGraceMs;
if (!grace && maxAgeMs > 0 && savedAt > 0 && now() - savedAt > maxAgeMs) { /* discard */ }
```

`DEFAULT_MAX_AGE_MS` is 30 days (baselines are long-lived; a whole file older than that is discarded). Persistence is an atomic `writeFileSync(tmp)` + `renameSync(tmp, path)`, gated on a `dirty` flag. `load()` sanitizes every restored structure through `coerceNode`/`coerceHist`/`num` (which clamps to finite, ≥ 0), and refuses any file whose `v !== SCHEMA_V`.

**Config knobs (`BaselineStoreOptions`).** `path`, `maxAgeMs` (0 = never expire), `bootGraceMs`, and injectable `now`/`uptimeMs`/`log` for testing. The statistical constants (`N_BANDS`, `MIN_OBS`, `MIN_DAYS`, `DECAY`, `DAYS_RING`, the histogram edges, and the MAD floors) are compile-time constants, not runtime options — the shareability rule keeps them as documented defaults in source.

---

### 7.2 `symptoms.ts` — the detectors

#### 7.2.1 The Symptom shape

Every detector is a pure computation that appends `Symptom` rows to an output list and mutates a caller-owned dwell map. A symptom carries its own provenance so the UI never renders an inference in the same voice as a measurement:

```ts
interface Symptom {
  kind: SymptomKind;
  nodeId: number | null;              // null = mesh/controller-scoped
  severity: 'watch' | 'warn' | 'crit';
  sinceMs: number;                    // dwell start (epoch ms)
  basis: 'measured' | 'inferred';     // observed, or diagnosis-of-exclusion
  evidence: EvidenceRef[];            // {label, value} provenance rows
  narrative: string;                  // one-line technician-grade explanation
  subsumedBy?: string;                // id of the mesh event demoting this row
  members?: number[];                 // edge-cluster only: the degrading downstream node ids
  held?: true;                        // v0.79.1: from a held rtt-degraded reading; keeps an open episode alive, opens none
  heldUnder?: string;                 // v0.82.0 review: a member's card under an edge cluster held with its head off the roster — that cluster's key; keeps an open episode alive, opens none
  problemSinceMs?: number;            // v0.82.0 review: a node-down a shown quiet-node was handed to — the earlier of that quiet-node's start and its own; in memory only
  nodeDead?: true;                    // v0.82.0 review: a quiet-node judged on a tick its node read Dead; its card and the recommendation read this, not the live roster
}
```

Two design invariants govern the whole module:

- **Every per-node detector always computes.** Its dwell accumulates continuously and is *never* reset, paused, or suppressed by another symptom (detection ≠ advice). The mesh-scale kinds are the exception: while `controller-degraded` is matured, a `mesh-interference` still arming is held at reset (§7.2.5), and while a mesh or controller event is active no `edge-cluster` starts or matures and an arming one's dwell key is cleared. A `mesh-interference` or `edge-cluster` already SHOWN when the larger event matures is held instead (v0.82.0 review): live but not shown, still judged on its own breadth or members, its episode open, and not logged cleared (§7.3, §7.3.1). An `edge-cluster` whose head leaves the roster is treated the same way, with or without an event: an arming one's key is cleared, a shown one is held (§7.3.1).
- **Presentation demotes, never deletes.** Under an active mesh event, per-node symptoms are annotated `subsumedBy` rather than removed.

#### 7.2.2 The dwell model

A breach must *persist* before it surfaces. Dwell state is a `Map<string, DwellEntry>` keyed `"<nodeId|mesh>:<kind>"`; beside it `problems` keeps, under the same keys and in memory only, when each problem of a node began and was last seen, which a lull does not end as it ends a dwell, and `shared`, keyed `"<nodeId>:<repeater>"` and saved with the evidence (§5.10), each node's part in a repeater's fault: when it `began` and when the node last counted, `at` (v0.82.2, both §7.3.1):

```ts
interface DwellEntry {
  since: number; lastSeen: number; hits: number;
  held?: true;                                           // s2-desync: matured, held through a dark lane (v0.76.0); missed-replies: raised, held up to 24 h while its window cannot be judged (v0.82.0); a shown edge-cluster under a mesh or controller event, or with its head off the roster, and a shown mesh-interference under controller-degraded: held while the breach (the cluster's quorum, the mesh breadth), still checked every tick, goes on (v0.82.0)
  raised?: true;                                         // missed-replies: matured once; the hold rule judges it from then on, whatever the clock does (v0.82.0)
  rtt?: { avg: number; judged: number; residue: number; t: number; raw: number[] };  // rtt-degraded: the kept reading of a matured breach (v0.79.1)
  rttDoubt?: { t: number; kind: 'normal' | 'reroute' };  // rtt-degraded: a round trip awaiting its confirmation probe (v0.79.2)
  latched?: true;                                        // node-down: already raised (v0.79.2)
  start?: true;                                          // node-down: judged a start death (v0.79.3); the boot is judged at the first Dead reading only (v0.79.5)
  handedSince?: number;                                  // node-down: the earlier of its own start and that of the shown quiet-node handed to it (v0.82.0)
  onHead?: Map<number, number>;                          // edge-cluster: when each member's route last ran through the head (v0.82.1, §7.3.1)
}
const DWELL_MS = 5 * 60_000;   // 5 min of continuous breach before emission
```

`dwell(state, key, breaching, now, dwellMs = DWELL_MS)` returns the dwell-start once `now - since >= dwellMs`, else `null` (still arming); only node-down passes a longer one (v0.79.2). When `breaching` is false it deletes the entry. Critically, `hits` counts **evaluable breaching observations, not wall-clock ticks** — so a "chronic" verdict means the badness was actually *seen* repeatedly, never "first seen N days ago with an unknown quiet middle" (v0.14 review).

The detectors share these helpers; `latestFresh` is the one that keeps dwell stable against the freshness flag:

- `latestFresh(samples, now, pick, window)` — scans newest-first, skips non-fresh samples, and returns the first usable value. This is why `rtt-degraded` and `weak-signal` gate on the newest *fresh* reading instead of `last`, so a non-fresh tick doesn't reset the dwell (v0.14 review: those detectors almost never matured before this fix).
- `rawRttFrames(samples)` (evidenceStore.ts, v0.78.0) — the raw round trips the ring carries, oldest first: one per fresh sample whose transmissions moved the RTT average. `rtt-degraded` needs its two newest within the window to start a breach (§7.2.4).
- `windowTimeoutRate`, `windowFlaps`, `windowRxRate`, `windowS2` — windowed aggregations over the recent fine ring (default `WINDOW_MS = 10 min`; `S2_WINDOW_MS = 30 min`).
- `hadRecent(samples, now, recentMs, pick)` — the **recency conjunct** (v0.26).

**The recency conjunct, and why dwell alone was not persistence.** A windowed
detector combined two horizons that did not agree: the *lookback* (10–30 min)
and the *dwell* (5 min). Because the lookback is the longer of the two, a
single transient burst kept the windowed count above threshold for the whole
lookback — so the breach stayed asserted long after the mesh had gone quiet,
and the dwell matured on evidence that had already stopped. The dwell was being
armed by the calendar rather than by the mesh, which is the precise opposite of
what "persisted 5 minutes" claims to the operator.

Every burst-prone detector now conjoins its windowed threshold with
`hadRecent(...)` — evidence of the *same* signal inside the dwell horizon:

```ts
const b = flaps >= FLAPS_WINDOW && hadRecent(samples, now, DWELL_MS, (s) => s.dFlaps);
```

`dead-flap` (flaps), `return-path-degraded` (timeouts), `s2-desync`
(resyncs) and `route-churn` (re-routes) carry it. `rtt-degraded` deliberately does not: RTT is a
level, not an event count, and a conjunct would stop a node that reports less often than every
5 minutes from ever maturing it; its staleness bound is `latestFresh`'s own 10-minute window. A storm that ends
therefore de-asserts and clears its dwell entry, and only a condition that is
*still happening* can mature. `symptoms.test.ts` pins both directions — a stale
burst must not fire, an active one must.

#### 7.2.3 The 18 `SymptomKind`s

The `SymptomKind` union declares **18** kinds, and **all eighteen have live detector bodies** in `detectSymptoms` (`missed-report` since v0.73.0, `repeated-frames` since v0.74.0, `missed-replies` since v0.82.0). `quiet-node` was the last reserved name — declared since the DESIGN table and unemitted for eleven minor versions, the final instance of the declared-but-unreachable class this cycle cleared:

| # | kind | scope | severity | basis | implemented? |
| --- | --- | --- | --- | --- | --- |
| 1 | `return-path-degraded` | node | watch/warn | measured | yes |
| 2 | `chronic-return-path` | node | warn | measured | yes |
| 3 | `dead-flap` | node | crit | measured | yes |
| 3b | `node-down` | node | crit | measured | yes (v0.37) |
| 4 | `quiet-node` | node | warn | measured | yes (v0.38) |
| 5 | `rate-fallback` | node | watch/warn | measured | yes |
| 6 | `route-churn` | node | warn | measured | yes (v0.30.0) |
| 7 | `rtt-degraded` | node | watch | measured | yes |
| 8 | `weak-signal` | node | watch | measured/inferred | yes |
| 9 | `chatty-device` | node | watch | measured | yes |
| 10 | `ghost-suspect` | node | warn | inferred | yes |
| 11 | `controller-degraded` | mesh | warn/crit | measured | yes |
| 12 | `edge-cluster` | cluster (shared repeater; carries `members[]`) | warn | measured | yes |
| 13 | `mesh-interference` | mesh | warn | measured/inferred | yes |
| 14 | `s2-desync` | node | watch/warn | measured | yes (v0.26) |
| 15 | `missed-report` | node | watch/warn | measured | yes (v0.73.0) |
| 16 | `repeated-frames` | node | watch | measured | yes (v0.74.0) |
| 17 | `missed-replies` | node | warn | measured | yes (v0.82.0) |

`edge-cluster` is the only **cluster-scoped** kind: its `nodeId` is the shared upstream repeater (the actionable node), and a new optional `Symptom.members[]` carries the affected downstream node ids. It sits between the per-node detectors and the mesh-wide event.

#### 7.2.4 Per-node detectors — exact firing conditions

**`dead-flap` — the hard RF-failure event (crit, measured).**
`windowFlaps` sums the event-driven `dFlaps` counter (Alive↔Dead transitions) over the window; fires at `flaps >= FLAPS_WINDOW (3)`. This is the *only* correct way to detect a hard link failure — never by diffing the status column, and never from `commandsDroppedTX` (which stays 0 on RF ACK loss). It calls `markDegrading(id, b)` on the *raw* condition (pre-dwell), feeding the correlation gate.

**`node-down` — the ordinary outage (crit, measured, v0.37).**
`b = node.status === Dead`, dwell-gated like every other kind. `dead-flap` needs three transitions and so fires only on an oscillating node; a node that dies and stays dead produces one. The driver sets Dead only on a failed transmission, so this is a measured verdict, not an inference from silence. It does **not** call `markDegrading` — a dead node contributes no RF readings, and one dead device must not read as environmental degradation — and it opens no M5 episode (§9.7a). Raised, it is a critical card and counts in `sensor.zwave_tui_symptoms`' `critical`, while `binary_sensor.zwave_tui_degraded` can hold it back while auto-ping's first revive attempt for the node is pending (v0.80.1; §12.11 says when): at the default `auto_ping_after_min` (10 minutes) the 5-minute dwell ends before auto-ping's own, except after a death on the add-on's own sweep or verification probe, which skips auto-ping's dwell. **A death at a known driver start dwells longer on a node auto-ping does not probe (v0.79.2; known starts only since v0.79.3).** A node that is not known to be listening (`isListening !== true`: FLiRS, sleeping, or capability not yet known) and whose first Dead reading (in this run, or, for a dwell carried across a restart of the add-on, in the run that first read it, below) falls inside a known driver start, or within `NODE_DOWN_START_WINDOW_MS = 10 min` after it, must read Dead for `NODE_DOWN_START_DWELL_MS = 90 min`. The known starts (`driverStarts()`, each a span the driver started within) are the host's boot (now − uptime, taken afresh on every tick, marked `boot` and judged only at a death's first Dead reading, v0.79.5: there the onset is now, so the window is the host's uptime whatever the wall clock reads, and the verdict, taken with the capability flags read there, then stays both ways, so a later wall-clock step changes neither; v0.79.3 and v0.79.4 judged a death not yet a start death against the boot again on every tick, so a forward step during its 5-minute dwell could make a real outage a 90-minute start death), a driver-WS link this add-on did not end itself (the server or the network ended it) followed by a new handshake (the span runs from the end of the link to the handshake), and such a restart carried from the previous run on the same boot. zwave-js-server (checked at source, 3.0.0 and master) ends a client's link only when it shuts down or rebuilds a failed driver, and closes a client whose message is not JSON, which this client never sends (master also refuses a new connection while its driver is not ready, closing it before the handshake, which this client does not read as a link end): its 30-second sweep drops only sockets already closed, and it pings no client; Z-Wave JS UI, which embeds the same server class, destroys it only with its driver (checked in part). So a link the server ended and a later handshake are a driver start, and one a network fault ended is not told apart and reads as one too. A link end the server made survives a `stop()` of the client (v0.79.5): it is set only while no handshaken link has followed it, so the stop ended none, and the next handshake still reads as a start. A deploy, update or restart of the add-on while that link is down carries it (`driverDrop`, below), and the next run's first handshake closes it into a driver start, so a death on a node auto-ping does not probe is judged against the span from the link's end to that handshake; until v0.79.5 that handshake was the add-on's own first and no start, so a FLiRS node a Z-Wave JS restart across a deploy left Dead was raised 5 minutes in, not 90. This add-on's own first handshake is otherwise not one, nor a link the add-on ended itself (a liveness or handshake timeout, or a protocol error: a frame too large or malformed makes the `ws` library close the link itself, and a `WS_ERR_*` error clears the handshake mark before that close); v0.79.2 took the newest handshake or entry reload, so a deploy read as a driver start. A Z-Wave JS restart the add-on did not see is not known, and a death then keeps the 5-minute dwell. Among them: one that ran entirely while the add-on was down; one whose link end the add-on saw but the next run does not take, because the next run loaded the file more than 10 minutes (`DRIVER_DROP_CARRY_MS`) after the last save that wrote it (after a clean stop, the add-on was down that long; after a crash, the file can already be up to 15 minutes old, the flush interval), or because the add-on crashed before any save wrote it (v0.79.5); and one that never dropped the link, such as an in-place driver re-initialisation that keeps it (inferred: an NVM restore). A death once judged a start death stays one (`DwellEntry.start`, v0.79.3): the driver-restart spans are read again on every tick, since a re-handshake can come after a death's first reading, and without this a later restart, or a deploy that carried only the newest, put the onset before every known span and cut the 90 minutes to 5; a start death at the host's boot keeps its 90 minutes by this flag alone, while the node is still not known to be listening, since the boot is not judged again (v0.79.5). Any other death keeps the 5-minute dwell. A node-down already raised stays raised (`DwellEntry.latched`), so a change of capability flags cannot withdraw it, and it is raised at once while the node reads Dead, whatever dwell its flags ask for. **Unknown is no reading (v0.79.3).** A driver restart reads its nodes Unknown for seconds (on the reference mesh 6 to 26 s at two Z-Wave JS restarts), and an Unknown reading neither ends a node-down dwell nor advances it; a raised one stays raised through it, its evidence reading `Unknown now; Dead for Nm before` (Dead time only, to the last Dead reading) and its narrative saying the status is Unknown. Alive, Awake and Asleep end it. **Node-down dwells outlive the add-on (v0.79.3).** Each is carried in `evidence.json` (`nodeDown`: since, whether raised, whether a start death; one still on its 5-minute dwell only when the shutdown save writes it, v0.79.5, below), with the newest driver restart seen (`driverStart`), and seeded at the next run's first engine tick, after the home id is bound, so another network's carry is already gone, and only for nodes still on the roster. A link the server ended that no handshake has followed (`driverDrop`, v0.79.5) is carried too. It is read back only on the same boot and only when the file is at most 10 minutes old (`DRIVER_DROP_CARRY_MS`, as long as the start window: a longer absence could put the driver's start further back than the window allows). The next run's driver client takes it when it is built, before the engine's first tick, so its first handshake reports it. It is written at every save while it is open — the 15-minute flush and the shutdown save write it whether or not anything else changed, so after a clean stop the file's save time is the stop — but it is no reason for a prompt save, so after a crash restart during a Z-Wave JS outage it is carried only when a save wrote it within the 10 minutes before the new run loads the file. On the boot that saved them every dwell written and the driver restart are read back: a raised node-down is raised again on the first tick, dated from the outage, a start death still waiting at a deploy keeps its onset and its 90 minutes, and a node-down still on its 5-minute dwell at a deploy keeps its onset. A carried dwell keeps the boot verdict taken at its first Dead reading, in whichever run first read it, and is not judged against the boot again, so a clock step across a deploy cannot make a waiting dwell a start death through the boot (v0.79.5; a dwell v0.79.3 or v0.79.4 wrote carries the verdict that version last took). On another boot only the raised node-downs are read back, and no driver restart or open link end: a dwell still waiting began before that boot's own driver start, and the next Dead reading starts it again inside the boot's window. The cost: a FLiRS node's real outage under 5 minutes old at a host reboot is raised 90 minutes after that boot's first Dead reading, as a start death would be. A `since` ahead of the clock (a host without a clock battery boots behind its last save) is taken as now, so such an outage is dated from the restart; this needs the add-on to start inside the evidence store's 180-second boot grace, since a later load discards a snapshot dated ahead of the clock, the carry with it (§5). What a crash restart or a power cut must not lose — the raised node-downs, the start deaths, the newest driver restart seen — is saved within a minute of a change rather than at the next 15-minute flush, at most once a minute so a flapping node does not rewrite the store every tick; the first tick's write-out of what the previous run carried does not start that minute (v0.79.5), so a raise right after a deploy is saved at once. The minute is measured on the host's uptime, which a wall-clock step does not move (v0.79.5; inferred: `os.uptime()` reads `/proc/uptime` on Linux); on the wall clock a step back of X right after a save held the next one off for X + 60 s. Once the engine has taken the carry, a node-down still on its 5-minute dwell is written by the shutdown save only (v0.79.5), since a copy written while the add-on runs goes stale within the dwell: a deploy, update or restart of the add-on keeps its onset, while after a crash restart it starts again at the next Dead reading and is judged there, so it is raised up to 5 minutes, plus the time the add-on was down, later than it would have been, and on a node auto-ping does not probe, read Dead again within 10 minutes after a known driver start, it is a start death and waits 90 minutes. Until v0.79.5 the 15-minute flush wrote it too, and after a crash restart on the same boot one that had ended after a flush came back with its old onset and, if the node read Dead again, was raised at once. The key it compares starts from the restored carry, so a carried node-down that ends on the first tick is written out at once, and a dwell still waiting that the shutdown save wrote leaves the disk at that tick (it stays in memory), so a crash after the first tick cannot bring it back. A node that leaves the network takes its dwells with it, after 5 minutes off the roster, so a device that later reuses the id is not raised while it is interviewed and reads Unknown. `replace_failed_node` keeps the id and takes it off the roster only from the failed node's removal to the new node's addition (§2.3 **Device swap**); a gap past the 5 minutes is a departure, as above. Inside them a node-down raised for the failed device keeps its dwell through the gap (not shown: a node off the roster has no symptoms) and ends when the new one reads Alive, Awake or Asleep, which it does from its addition on (zwave-js marks a new node alive before it adds it, `Controller.ts`), unless Home Assistant files the new one under another device (another product) and a registry load shows it before the add-on next restarts: that load drops it with the old device's evidence, baselines and open episodes (v0.79.5, §2.3). The roster asks for that load when the new node becomes ready, which is after its interview, so the engine reads the replacement Alive first and the node-down's dwell ends then. The Log does not log it as cleared before that load when a poll saw the id off the roster (v0.82.0, §2.3); it is logged as cleared when the gap fell between two polls, or when Home Assistant files the change after a load that ran before its zwave_js setup had finished, which waits for a later load (§2.3 **When the registry is loaded**). A node still read Dead is raised again after a fresh dwell judged at its next Dead reading (5 minutes, or 90 when that reading, on a node auto-ping does not probe, falls within 10 minutes after a known driver start). A replacement of the same product is the same device to Home Assistant and keeps them, and so does one whose registry load that shows it comes after an add-on restart. The update from v0.79.2 carries nothing, since v0.79.2 wrote no carry: a node-down raised at the update is raised again 5 minutes after it, and a FLiRS start death still waiting at the update is not known as one and is raised 5 minutes after it too, unless the update falls within 10 minutes of the host's boot. The update from v0.79.4 carries no `driverDrop`, since v0.79.4 wrote none. Home Assistant is sent nothing after a restart until the engine's first tick (`EngineStatus.ran`), so `binary_sensor.zwave_tui_degraded` is not sent off before a carried node-down is raised again; `/api/health` asks the same gate and reports `conclusionsReady: false` and `degraded: null` until then (v0.79.5, §12.11). After a driver start the driver marks some FLiRS nodes Dead and they read Alive again later: on the reference mesh one FLiRS motion sensor read Dead after each of four driver restarts in eight days and was back 13, 38, 46 and 48 minutes later, another once for 9 minutes, and each time node-down raised a critical card and `binary_sensor.zwave_tui_degraded`. The cost: a real outage of such a node right at a driver start is raised after 90 minutes instead of 5, while Home Assistant's own zwave_js status and the TUI's node list show it Dead meanwhile; one still Dead past 90 minutes is raised then.

**`quiet-node` — silence on a mains node the driver has not marked Dead (warn, measured, v0.38).**

```ts
quietMs = max(QUIET_MS (6 h), sweepMs * QUIET_SWEEPS (3))   // sweepMs = the configured liveness-sweep cadence (v0.63.0); undefined, so the 6 h floor, when the sweep is off
b = node.isListening === true && !downRaised && (status !== Dead || shown) && lastSeen != null && now - lastSeen >= quietMs   // shown: its dwell had matured by the previous tick; downRaised: a node-down raised on the node
```

With the sweep running (auto-ping on, §11.12), it asks every listening node once per cadence and an answered probe refreshes `lastSeen`, so silence this long means the probes are not landing, while the driver, which marks Dead only on a transmission it attempted, has not marked the node Dead. With auto-ping or write actions off, or `auto_ping_stale_min: 0`, no sweep runs and the 6 h floor is measured against the node's own traffic alone. Battery/FLiRS nodes are excluded (silent between wakeups by design), a Dead node belongs to `node-down`, and a node with no `lastSeen` at all fails closed. No `markDegrading`. The narrative names the sweep's cadence only when a sweep runs, and says the driver has not marked the node Dead rather than that it reports it Alive — eligibility admits an Unknown node too (v0.79.9). The planner's ping card grounds itself on the same test: *"The node hasn’t communicated in a while, yet it is not marked Dead — silence is not proof of failure."* (it read "no traffic was attempted" through v0.79.8, on an install whose sweep asks every mains node once a cadence). On a quiet-node judged on a tick its node read Dead (`nodeDead`) the card is node-down's (§8).

**A shown quiet-node is handed to node-down, not cleared (v0.82.0 review).** A node whose quiet-node is already shown may then read Dead. The quiet-node stays shown while node-down's dwell runs: its narrative opens `<name> is now marked Dead by the driver — a transmission to it failed.`, its evidence adds `driver status: Dead`, and it carries `nodeDead`. REMEDY's card and `sensor.zwave_tui_recommendation` take node-down's form from that flag, not from the live roster, which is refreshed apart from the engine tick, so the card's headline and steps, its narrative and evidence, and the sensor's turn to node-down's step all take the Dead reading from the same tick: the card never reads `Node is quiet and now marked Dead` under a narrative saying the driver has not marked the node Dead, nor `yet it is not marked Dead` under `driver status: Dead`. As for `node-down` itself, the ping's gate is read when the card is drawn, and which of node-down's steps the sensor names, the ping or the physical one, follows auto-ping's ladder and that gate as they stand when it is published. On the tick node-down is raised, the quiet-node's dwell is dropped and the detector reports the key through `handedOver`: the Log reads `quiet-node handed to node-down — the problem did not end`, not `quiet-node cleared`, and `sensor.zwave_tui_symptoms` does not drop by one for node-down's dwell. node-down carries the earlier of its own dwell start and the quiet-node's as `problemSinceMs`, in memory only, so a node-down carried across a restart is dated from its own start. Its own is the earlier when a Dead reading armed it before an Unknown spell the quiet-node matured in: Unknown neither ends nor advances node-down's dwell, and quiet-node stays eligible through it. A quiet-node still arming at the first Dead reading is dropped, as before, since node-down owns the node; so is one whose node first reads Dead on the tick it would have matured: it was never shown, and nothing is handed over. While a node-down on the node is raised, including one raised through an Unknown reading after the hand-over, no quiet-node is judged on the node, so a later Unknown spell followed by Dead neither shows the two together nor logs a second hand-over. Through 0.81.0 the quiet-node ended at the first Dead reading: the Log read `quiet-node cleared`, the symptom count dropped by one for node-down's dwell, and `sensor.zwave_tui_recommendation` read `none` until node-down had lasted an hour of its own.

**`return-path-degraded` — relative timeout breach (watch/warn, measured).**
`windowTimeoutRate` computes Σ`dTimeout`/Σ`dTx` over the window, returning `null` when traffic is below `MIN_WINDOW_TX (20)`. Such a window is **unmeasured, not clear**: this detector and `chronic-return-path` skip it, and `missed-replies` judges such a node over 24 h from the coarse tier instead (v0.82.0). `engineStatus()` counts a node as `timeoutWindowBlind` only when `missed-replies` cannot rate it either — too few sends or half-hours with a send over 24 h, no half-hour of them that gave a verdict (sends that owe no reply, such as a sweep's NoOp pings), the node sleeping, FLiRS or Dead, its listening flag unknown (no driver link), a clock stepped back behind its newest bucket, or no fresh data (§8.8) (v0.82.0) — published as `detectors_unmeasured` beside `detectors_ready` (v0.67.0; `weak-signal` corroborates on a failed delivery instead, v0.69.0). On a measured window the detector compares against the node's own graduated `timeoutNormal`:

```ts
relBreach = (norm.ready ? rateAnomalous(w.rate, norm.rate, TIMEOUT_RATE_MULT) : false)
          && hadRecent(samples, now, DWELL_MS, (s) => s.dTimeout ?? 0)   // recency conjunct (§7.2.2)
```

`rateAnomalous` is the Poisson-tail proxy — a multiplicative test with **both** an absolute floor and a minimum additive margin so a near-zero baseline can't manufacture anomalies:

```ts
function rateAnomalous(windowRate, baseRate, mult /* =3 */) {
  return windowRate >= Math.max(baseRate * mult, TIMEOUT_RATE_ABS * 0.5)  // ≥ max(3×base, 0.075)
      && windowRate > baseRate + 0.02;                                    // AND ≥ 2pp over base
}
```

Severity is `warn` if `w.rate >= TIMEOUT_RATE_ABS (0.15)`, else `watch`. `markDegrading` is set on `relBreach || w.rate >= 0.15` (so an absolute-high rate feeds the gate even before its own baseline has graduated).

**`chronic-return-path` — absolute, baseline-independent (warn, measured).**
Nested in the same evaluable-window block, this bridges the gap a compare-to-own-baseline engine cannot see: a node bad *since inclusion*. It fires only when all three hold:

```
w.rate >= TIMEOUT_RATE_ABS (0.15)                    // chronicBreach
AND (now - cSince) >= CHRONIC_DAYS_MS (2 days)        // sustained
AND cHits >= CHRONIC_MIN_HITS (400)                   // actually observed bad 400× of evaluable windows
```

Because its dwell is advanced only inside the `if (w)` (evaluable-window) block, `hits` accrue only when the rate could actually be measured — so a node quiet for two days then briefly bad is **not** called "chronic since setup".

**An unmeasured window ages a return-path dwell out (v0.80.2).** On a window under `MIN_WINDOW_TX` neither detector calls `dwell()`, so neither can advance or clear its entry. Until v0.80.2 nothing else did either: an entry armed before the node's traffic fell kept the node in `armingNodes` (§7.4), its baselines held out and DETAIL reading `arming`, until its next measured window, with nothing published. The `else` branch of that block now drops a `return-path-degraded` entry once no tick has judged it breaching for longer than the dwell (`now - lastSeen > DWELL_MS`). A dip under the floor shorter than that keeps the entry, so a node hovering about 20 sends still matures; an entry carried across a longer gap can no longer mature on the first measured breach after it, dated from before the gap, the case for which `s2-desync` drops an armed entry on a dark lane. The `chronic-return-path` entry is kept, `since` and `hits` unchanged, because its verdict is built from measured bursts across days; `armingNodes` leaves it out of the quarantine on the same `lastSeen` test. The cost: the node's samples in the gap are folded into its baselines, including the few timeouts a sweep sees on a return path that is still bad.

**`rate-fallback` — same-route regression below 100k (watch/warn, measured).**
Fires only on a `!node.isLongRange` node whose rate run (`evidenceStore.rateRun`, §5.7) is on the node's **current** `routeKey`, has seen that route carry an acknowledged transmission at ≥ 100 kbps, and has counted at least `RATE_FALLBACK_MIN_TX` (2) separate below-100k readings since that route's newest 100k reading (v0.64.6):

```ts
const rateRegressed = (run: RateRun): boolean => run.sawHundred && run.belowTx >= RATE_FALLBACK_MIN_TX;
const b = !node.isLongRange && run != null && last?.routeKey === run.routeKey && rateRegressed(run);
```

This is DESIGN §3.3's "persistently below 100k", with the single-exchange retry it names as a confound rejected. zwave-js rewrites a node's cached route rate only when a transmit report arrives, and `record()` copies that value onto every sample, so a sample is a *reading* only on a tick where an acknowledged transmission landed (`fresh && dTx > 0`); a send cut short because the node's S0 nonce report or S2 SOS nonce report arrived before the ACK reports NoAck yet still rewrites the rate without moving `commandsTX` (RESEARCH §2.2), so it is not a reading either; a plain NoAck, or any other premature response, never reaches the route statistics. A below-100k reading less than `RATE_FALLBACK_MIN_GAP_MS` (30 s) after the previous *counted* below-100k reading is the same exchange and is not counted. The gap is measured from that counted reading, not from the reading just before, so below-100k readings at 0 s, 20 s and 40 s count twice, and a reading exactly 30 s after the counted one counts. The newest reading decides: one 100k reading clears the count, anchor included, on that tick (the start of the stretch is kept, §5.7). The card reports the run's newest reading, not the newest sample's rate. The run is saved with the evidence. A node whose latest statistics event is under `STATS_SETTLE_MS` (300 ms) old — inside zwave-js's statistics throttle window, where a sample could read the previous frame's rate — is sampled one tick later instead (§5.13), but at most one tick in a row: a node that talks continuously is sampled on the next tick even if it is still inside the window, the one case in which a sample can still read the previous frame's rate. Through v0.64.5 the detector scanned ~30 min of samples (`WINDOW_MS * 3`) for any sub-100k value — the store's copies of ONE retried frame matured the symptom by themselves and held it ~30 min after the link was back at 100k; every onset on the reference mesh was one liveness-sweep ping going out at 40 kbit/s with 3 routing attempts. A route change starts over with no remembered capability, where the old scan remembered it for 30 minutes; a node back on the route it left last within `RATE_RETURN_MS` (150 min) goes on where it was (v0.82.2, §5.7). The trade: a sustained fallback on a node that only transmits for the two-hourly sweep surfaces at its second slow transmission plus the dwell (up to ~2 h), and then stays until the link recovers, where the scan cleared it after ~25 minutes and never raised it again.

This is the fail-closed rule (DESIGN §3.3, RESEARCH §2.2): a device or route whose ceiling is 40k/9.6k is *capability*, not a fault, and must not fire. Severity is `warn` at 9.6k, else `watch`. Labels come from `RATE_LABEL = {1:'9.6k', 2:'40k', 3:'100k', 4:'LR-100k'}`.

**`rtt-degraded` — route-stratified z-score, or a fixed ceiling (watch, measured).**
Uses the route-stratified `rttNormal` and the newest *fresh* RTT in the window:

```ts
confirmable = auto-ping runner exists && isPingCandidate(node)
yard  = rttYardstick(norm, confirmable)                    // v0.79.0: { line, basis } or null
        // learned: norm.median + RTT_Z * norm.scale       (RTT_Z = 4)
        // capped:  that line was over RTT_CEILING_MS (300) on a confirmable node → 300
        // ceiling: no graduated band, confirmable node    → 300
        // null:    no graduated band, no probe can reach the node → not judged
residue = rttFoldResidue(node.stats.commandsTX, rtt, norm?.ready ? norm : null, rttSeed(id))  // v0.77.1; v0.79.0 measure
b = yard != null && rtt != null && rtt - residue > yard.line
// v0.78.0: the average breaching is necessary, not sufficient
line        = yard.line                                    // the same line, no residue
frames      = rawRttFrames(samples) within WINDOW_MS       // raw round trips, oldest first
slow        = newest frame > line
pair        = slow && second-newest frame > line
armed       = a dwell is already running for this node
if (b) hold the node out of the baselines                  // started or not
if (b && !armed && slow && !pair && confirmable) owe one confirmation probe
dwell(b && (armed || pair || (slow && !confirmable)))
```

Against a learned line that is a 4-σ upper breach over the median (with `scale` already floored at 8 ms), tested after taking out what a driver restart can still be adding (v0.77.1). For a graduated band `rttFoldResidue` is exactly `rttRestartResidue(commandsTX, norm.median, seed)`; for an ungraduated one, even one holding a few readings, it measures the seed against what the driver averaged after it (the baseline fold, §7.1.7, keeps using the median of a band with data). zwave-js keeps the average in memory only, so every restart seeds it with one measurement from the restart's own burst, and each later acknowledged transmission keeps 0.75 of it. Two bounds on what the restart can still add are computed, and the smaller is subtracted:

- **The fixed ceiling.** With `commandsTX` measurements in the average the seed still weighs `0.75^(commandsTX − 1)`, so a seed of at most `RTT_SEED_MAX_MS = 2000` adds at most `0.75^(commandsTX − 1) × max(0, 2000 − median)`.
- **The reading the store saw.** The evidence store keeps the first fresh reading of each driver lifetime, the average `a0` at `k0` transmissions (`rttSeed`, dropped when any counter goes backwards, and carried over an add-on restart while the driver keeps running, v0.77.3, §5.10). Everything measured up to it adds exactly `0.75^(commandsTX − k0) × max(0, a0 − median)`, so subtracting it leaves only what was measured since.

Most nodes' first reading after a restart is already within their normal threshold (27–33 of 38 per restart on the reference mesh), so their allowance is gone within a few transmissions. The few with a large seed (about 0.7–1.4 s on nodes that sit at 20–60 ms; node 63 after the 10-24 restart read about 1390 → 1046 → 798 → 612 → … → 65 ms by its 17th reading) keep one that decays along that curve, and a slowdown measured after the seed still fires. Before v0.77.1 each fresh stats event from such a quiet node re-tripped the detector for hours: nine 5–8 min blips in the 5 h after that restart. The ceiling is under 1 ms by the 30th transmission. A seed the store cannot carry over an add-on restart (a host restart, a save over an hour old, a new driver, or a file from before v0.77.3) is re-taken from the first fresh reading after it: `a0` is then that reading, so its excess over the median is allowed for at that reading, up to the ceiling. Once the driver has made about 20 transmissions to the node the ceiling is under 8 ms and caps it; before that it does not, and a slowdown first measured on that reading fires from a later one (about one liveness sweep, ~2 h, on a sweep-only node). On a quiet mesh that window lasts hours: the morning after a host restart the re-taken seed was the smaller bound on 37 of 38 reference-mesh nodes. v0.77.1 kept seeds in memory only, so a deploy inside such a window re-took them all. A seed above 2 s that the store did not see is only partly allowed for; the part above 2 s can still re-trip the detector for the first few transmissions, as every seed did before v0.77.1. No transmission yet in the lifetime (`commandsTX` 0, also what a node with no statistics reads) gets no allowance, because there is no measurement for a seed to be in. A symptom raised while an allowance is in force carries a `restart allowance` evidence row. Notably this detector does **not** call `markDegrading` — an RTT blip alone is deliberately not part of the mesh-interference substrate.

**Two slow round trips (v0.78.0).** The driver's average keeps 0.75 of itself per acknowledged transmission, so one frame more than 16 scales above the median lifts it over the line (median + 4 scales) on its own, and a larger one keeps it there: a 700 ms frame on a 25±8 ms node keeps the average over the line for six readings, its own and five more. On the reference mesh 14 of the 30 `rtt-degraded` episodes in the 13-day archive were one such frame, and their verification bursts spent 140 probes measuring a normal node. A breach therefore starts only when the average is over the line **and** the two newest raw round trips in the 10-minute lookback are over the same line. Once started, the average alone holds it, as before, so a near-line slowdown is not re-proven on every frame and the reading that started the dwell ages out exactly when the outcome ledger expects it to (§9.2).

- **Raw round trips** come from `rawRttFrames(samples)` (evidenceStore.ts): one reading per fresh sample whose transmissions moved the average, `(avg − 0.75^k · prev) / (1 − 0.75^k)` with `k = dTx`, read against the previous sample's average — the recovery the ledger has scored since v0.74.3 (§9.1). A sample carrying several transmissions is **one** reading, their mean, so a slow frame inside a burst never corroborates itself. Not readings: a sample whose transmissions are unknown (`dTx` null — a driver restart's counter reset, the first sample after a load; the chain restarts at that sample's own average, so a restart seed is never read against the old lifetime's average), a receive-only statistics event (`dTx` 0), a non-fresh re-read, a sample whose transmit count moved before its average did (zwave-js counts the transmission and updates the average in two separate statistics updates), and a negative estimate.
- **One confirmation probe.** When the average breaches on one slow round trip with nothing behind it, the node is owed **one** verification-lane probe (§11.12). One slow round trip buys at most one: after a probe, no other goes to the node until the round trip it was asked about is 10 minutes old (inclusive, as the lookback is), so a probe the runner takes late cannot hold back the next slow round trip, which is always newer. The cooldown is stamped when the runner takes the probe, so one it never takes (refused, withdrawn, absorbed by a burst or cleared by the pause) leaves none behind; one it takes and then drops (its node Dead at its slot, §11.12) still counts. One owed to a node that reads Dead, is off the roster, is not an auto-ping candidate or is not ready when the tick is decided is not taken: it stays owed, held (§9.7, v0.82.0 review). It normally ends when the detector stops asking for it (below); one still asked for `VERIFY_HELD_MS` (10 min) after the hold began is withdrawn unsent on the record, and leaves no cooldown. The cooldown is not saved and the evidence ring is, so a round trip restored from before an add-on restart is never asked about again (it may already have had its probe). The rule above holds within one run: after a restart a newer lone slow round trip is asked about as usual, even inside a restored one's lookback. Until the driver-WS capability dump arrives after a start, no node is a ping candidate, so a lone slow round trip (one restored from before the restart included) starts the breach on its own, as on a node no probe can reach. A slow answer starts the dwell on the next engine tick; a normal one ends the question. A node already owed any verification probe is not asked again, and an owed confirmation the detector stops asking for (the node's own traffic answered, the frame aged out) is withdrawn before it is sent.
- **Where no probe can reach the node** — not a ping candidate (FLiRS, sleeping battery, unknown capability), or an install whose auto-ping runner does not exist (`auto_ping_enabled` and `write_actions_enabled` are both off by default) — the newest round trip alone starts the breach, as in v0.77.3, but never after a normal one, never on a restart seed and never on receive-only freshness.
- **An average over the line is quarantined, started or not.** The detector reports every node whose average breaches (`rttOverLine`), and the caller holds it out of the baselines exactly as an arming node is (§7.1.7, §7.4): v0.77.3 held these because the average alone armed the dwell. That covers the suspect reading, the tail a normal answer leaves (300 then 27 ms keeps a 30 ms node's average at 79.9 over a line of 62, and a reporting sensor offers it every few seconds), and an average whose round trips have left the window. DETAIL reads *the RTT average is over its line with no breach started* (`baselineHold` = `rtt-over-line`), or `arming` once it has. The hold ends only when transmissions to the node (its automations, polls or a liveness sweep) bring the average under the line: a confirmation is one probe, and a receive-only statistics event does not move the average. On a node nothing else addresses that is one to several liveness sweeps (2 h each by default) after a single 300 ms frame; v0.77.3's false episode cleared the same tail in minutes with its 10 probes.
- **The symptom card** gains a `newest round trips` row, newest first, after the baseline and any restart allowance: REMEDY cuts the evidence row at the screen's width, and the yardstick is what must not fall off.
- **Costs.** Slow frames that never land in consecutive pairs are never corroborated; strict alternation is the extreme case (v0.77.3 fired at 5 minutes). On a sparse node a near-line slowdown whose confirmation lands under the line waits until a slow round trip and the one after it both land over it, at least one more liveness sweep (~2 h) on a sweep-only node. Confirmability is structural (a ping candidate, a runner): while a probe cannot actually go out to such a node — the autonomy pause, its post-kill hold (15 min, longer than the lookback), a runner suppression, or bursts filling every verification slot (`VERIFY_MAX_PER_TICK`) for the round trip's whole 10 minutes — it starts the breach only from two slow round trips of its own inside 10 minutes, so a node addressed less than twice in 10 minutes reports nothing until then. A round trip within 0.2 ms of the driver's rounded average leaves the average unmoved and is not a reading; an answer that lands there counts as unanswered, and the node's next transmission decides. An add-on restart drops a running breach (its episode was never persisted), and the start rule, not the average alone, raises it again.
- **Replay** (13.1-day archive, the confirmation's answer proxied by the frames the node produced next): restart-seed episodes 0 of 9 fire; one-frame episodes 0 of 14 fire, with 11–12 confirmations; real slowdowns 5–6 of 7 fire, 30–40 s later than v0.77.3 (the two that may not sat at 50–58 ms against a 57–58 ms line; one was caught 33 minutes later at 9.6k).

**A fixed ceiling where the current band has not graduated (v0.79.0).** The RTT normal is learned per route: a route change empties all six of a node's RTT bands (§7.1), while the node is quarantined too once the new route has carried two transmissions in a row, each on its own sample (v0.80.1; until then a node that re-routed during a breach kept the old route's line), and a band graduates after about 23 fresh readings, about 12 days for a node that only the 2-hourly liveness sweep talks to. A node that re-routes even once a week therefore never graduates, and the routed nodes, the ones most likely to degrade, re-route the most. On the reference mesh (2026-11-13) 23 of 38 nodes had no graduated RTT band, 17 of the 20 routed ones among them; one node's round trips ran at 378–525 ms on six consecutive sweeps after 19 re-routes in 14 days and was never judged. Between 2026-11-13 and 2026-11-15 more mains nodes with no graduated band ran 370–880 ms round trips, one of them 880 and then 837 ms on consecutive readings, with no verdict.

- **Where a confirmation probe can reach the node**, `rttYardstick` returns `RTT_CEILING_MS = 300` as the line when the current time-of-day band has not graduated (`ceiling`), and caps a graduated line above it (`capped`). A FLiRS or sleeping node keeps the learned-only rule: its round trips can include its wake-up, and the two-round-trip start rule needs the probe to pair them.
- **The start rule is unchanged.** The average must be over 300 and the two newest raw round trips too; a lone slow one owes one confirmation probe. From a 30 ms average that takes two round trips at 880 and 837 ms, three at 525 ms or five at 400 ms. One frame over about 1.1 s lifts the average over on its own, but it cannot start a breach: the confirmation probe's answer must be slow too.
- **Why 300 ms.** Every graduated line on the reference mesh was 57–124 ms. Over 14 days of its coarse tier none of the nine nodes that held one direct route and a graduated normal throughout had two consecutive round trips over 250 ms. Replayed under the rule above, the ceiling starts 37 breaches on 10 mains nodes in those 14 days. That replay charged each breach one 5-probe burst and put the cost at about 17 probes a day; it was wrong (corrected in v0.79.1). Live, the first 47 hours of v0.79.0 spent 211 probes on 5 ceiling breaches, about 109 a day and a quarter of the sweep's probes: every episode sends two bursts, and a breach on a sweep-only node re-opened an episode about every 27 minutes until the hold below.
- **The restart allowance** for a node whose band has not graduated is measured against what the driver averaged after its seed (`rttFoldResidue` given no normal), even when the band holds a few readings. Against an empty band's median of 0, or a few-reading median, a slow node's own slow seed would be allowed for in full or nearly so, and the ceiling would sleep for hours after every driver restart; a seed decaying over a healthy link stays under it either way.
- **Learning is held over the ceiling.** A node whose average is over 300 ms is reported through `rttOverLine` like any other over-line node, so its baselines are held while it is (DETAIL shows learning paused). Per-route stratification and the route-change reset are unchanged.
- **Not covered:** a slowdown under 300 ms on a node with no normal. The engine counts these nodes apart (`rttCeiling`, §8.8): REMEDY's coverage line reads `ceiling-only N`, DETAIL's `Norm RTT` row says the node is *held to the 300 ms ceiling meanwhile* and how many route changes the coarse tier holds for it, and `sensor.zwave_tui_engine` publishes `rtt_ceiling_only`.
- **Moving onto a slower route raises nothing under 300 ms.** A route change resets two yardsticks at once: `rate-fallback` needs the current route to have carried a 100k transmission (a new route never has; one the node is back on may have, v0.82.2, §5.7), and the RTT bands are emptied, leaving the ceiling. So a node that moves onto a 40k or 9.6k route and answers under 300 ms is flagged by neither. In the 12-01→12-04 archive `rate-fallback` fired on 5 of the 5 sub-100k spells that began without a route change and on none of the 12 that began with one; seven such spells ran about 119 node-hours with no episode. They are not fixed, by design. Those nodes had no timeouts and no failed sends, and their round trips ran mostly at 70–120 ms. Carrying the 100k capability across a route change would have opened about 14 more episodes (about 140 probes) in those 74 hours, none of them actionable, and kept one node, last at 100k on 11-27 and at 9.6k on every route since (8 route changes by 12-04), in a permanent episode. Judging the new route against the old route's normal is what v0.80.1 removed (§7.1). The nodes on the ceiling alone are counted in `rtt_ceiling_only`.
- **Lag after a route change.** The breach test reads the driver's average, which keeps 0.75 of itself per transmission, so right after a route change it still carries the old route's history while the line is already the ceiling. On the reference mesh one node's first two round trips on a new route, 374 and 371 ms, read as averages of 110 and 175 ms, and nothing was flagged for about two hours, until a 1,091 ms frame lifted the average to 404. At a steady 372 ms the average crosses 300 on the fourth more reading, about 8 hours on a node only the 2-hourly sweep talks to. Not changed here.
- **The symptom card** names the line crossed: `ceiling 300ms · no normal for this band yet`, or the baseline followed by `· capped at 300ms`.

**A matured breach is held through silence (v0.79.1).** RTT is read only when something talks to the node, and the breach was judged on its newest reading in the 10-minute lookback. On a node only the liveness sweep talks to, that reading left the window long before the next one came (2 h by default), and the symptom cleared as if the node had recovered. Its episode's confirmation burst (§9.7) then found the node still slow, the pair rule started a new breach a minute or two later, and one slowdown became an episode about every 27 minutes, 10 probes each. In the first 47 hours of v0.79.0 on the reference mesh 15 of the 22 `rtt-degraded` episodes were re-opened this way; one 4.75-hour slowdown on one node became 10 episodes and 113 probes, and `sensor.zwave_tui_symptoms` read 0 for 43 % of it.

- **Held.** A matured breach with no fresh reading left in the window stands on its last **slow round trip** (`DwellEntry.rtt`: the average, what was judged after the restart allowance, the round trip's time and the newest round trips, kept on the dwell entry because the fine ring holds only 40 minutes). It is judged against the yardstick of now, so a band boundary or a graduation that puts the line above it lets it go. A newer slow round trip continues the same breach (same onset, same episode, live again) and refreshes the kept reading.
- **Confirmed both ways (v0.79.2).** A breach starts on two slow round trips, and the hold ends on two normal ones. A live tick refreshes the kept reading only on a slow raw round trip that was not read across a route change, and only once it is `ROUTE_READ_SPAN_MS` (15 s) old, because its route change can land on the next sample. A route change is one the sample (or the next) reports, or the add-on's own routed read failing over within the same span (`ownRerouteAt`, which the store books apart from the driver's route changes). Where a hold can still matter — the sweep on, the kept reading inside its deadline and over the line of now — one normal round trip, or one slow one read across a route change, owes **one** confirmation probe (`rttSuspect`, the v0.78.0 path, with its cooldown and its deference to an owed burst) and is marked as a doubt (`DwellEntry.rttDoubt`). A **normal** doubt keeps the breach from being held, so a confirmation that never comes lets it go at the window's end, as v0.79.1 did on the first normal round trip. A **re-route** doubt does not refresh the kept reading, which holds to its own deadline meanwhile. A slow clean answer clears the doubt and the hold goes on; a second normal round trip, or a normal answer to a re-route doubt, drops the kept reading. Where no hold can matter the v0.79.1 rule stands: a normal round trip drops the reading and nothing is asked. In v0.79.1's first 21 h two normal reads ended holds on nodes still slow (one measured, 178 ms against a closing median of 493; one inferred near 20:10Z) and split their slowdowns, and a 1194 ms read taken as a node re-routed to 100 kbps carried a hold for two more hours, whether or not the node was still slow (the evidence cannot tell). The driver's average keeps 0.75 of itself per transmission, so a recovered sweep-only node still reads over the line for several sweeps on the average alone (a 25 ms read takes a 640 ms average to about 490); that is why only round trips, never the average, carry a hold. A tick with no round trip in the window (a receive-only report carrying the cached average) leaves the kept reading as it was, so the age and the deadline run from the round trip, not from the report; the one exception is the add-on's own probe answered with no transmission counted (v0.80.3, **Deadline** below), which moves the deadline once and refreshes nothing. The breach still ends at once when the **average** itself falls to the line on a live tick; on the reference mesh that split one slowdown in 21 h.
- **Deadline.** The configured sweep cadence (`auto_ping_stale_min`) plus `RTT_HOLD_MARGIN_MS = 30 min` after that round trip, or, once, after an unmeasured answer to the add-on's own probe (below); past it the breach lets go as before. A read that comes later — a pause, a probe hold, a long sweep queue — finds it let go, and the pair rule starts it again. Nothing is held with the sweep off, on a node no confirmation probe can reach, or on a Dead node (node-down owns that, and the sweep does not read a Dead node). A breach still arming keeps no reading and clears on silence, so a start still needs its pair.
  - **Answered, not measured (v0.80.3).** A sweep or verification probe the node answers can count no transmission: the sample carries `dTx` 0 and `dRx` ≥ 1, the average does not move, and there is no round trip to read (on the reference mesh one node's S2 sequence numbers advanced on such answers, so a new frame was answered; the likely path is a report arriving before the send's callback, §2.7, unproven at `info`). In the 12-01→12-04 archive 2.9 % of answered sweeps were such answers (38 of 1,297): 2.1 % at 100k, 11.5 % at 40k and 8.1 % at 9.6k, so they hit the slow nodes the hold exists for. One that came during a hold left the deadline running from the round trip before it, so the hold could lapse and the episode close while the node was still answering (30 minutes after that sweep when it came a full cadence after the round trip): 4 of 24 closures in that archive. In 3 of them the closing burst (§9.7) found the node still slow, and the pair rule re-opened the slowdown as a new episode within minutes.
  - Now, when the window holds no round trip and the newest fresh sample is such an answer to the add-on's own probe (`unmeasuredProbeAnswer`), the deadline runs from that answer instead, **once per kept reading** (`DwellEntry.rtt.answeredAt`), and one confirmation probe is asked for it (`rttSuspect` with no round trip, its cooldown counted from the answer), so the node is measured rather than assumed. It is the add-on's answer only when the probe was sent after the kept round trip, the sample lands no later than the probe settle span after the send (`probeSettleSpanMs`: 30 s, or two evidence samples when the cadence is slower), it is fresh, its transmission count is known and zero, something came back, and the node did not go Dead between the probe and that sample (no `dFlaps` on the samples since the probe). Outside that span the node's own receive-only report (the same `dTx` 0, `dRx` ≥ 1 shape) moves nothing: the probe stamp (`lastProbeAt`, kept after the probe's report is matched) is what tells the two apart. Inside the span the stamp cannot, and either one shows the node answering; after a probe the node went Dead on, though, nothing is taken as the answer: what revived the node may have been its own report, and the post-kill hold (§11.12) would keep the confirmation from being sent.
  - A second unmeasured answer to the same kept reading changes nothing. The hold therefore lasts at most the sweep cadence plus the margin past the first such answer, and that answer counts only up to the first deadline: at most two sweep cadences plus twice the margin past the last round trip (5 h at the defaults; 4.5 h when the sweep answers on time). A measured slow round trip replaces the kept reading and its deadline as before, and the next unmeasured answer may move that one once. The average is never used: it does not move on such an answer, and a hold kept on it showed a recovered node as degraded for hours (above).
  - The same gap reaches burst probes, and is not changed here: 8 of 24 after-windows in that archive counted only 4 transmissions, so their timeout rate scored `–` under the 5-transmission floor.
- **Shown, marked held.** The symptom stays on the TUI's card, with its round trip's age in the `RTT` row (`378ms · 40m ago`) and a sentence in the narrative (*No round trip has been measured for N min; the breach is held on the last slow one.*), and in Home Assistant's symptom count and kinds (`sensor.zwave_tui_symptoms`), which carry no age. It carries `held: true`, which keeps an open episode alive and can open none (`planEpisodeLifecycle`), the rule s2-desync's dark-lane hold uses (v0.76.0); unlike that hold, it is emitted, because the last reading is still the best estimate of a level. The refresh trial (§11.14) does not take a held episode as a candidate: it decides on live evidence only. Nothing new reaches the episode's before-window while it is held: there is no new reading.
- **Cost.** A slowdown the sweep reads within the hold, with no breach-ending reading in it, spends its opening burst, its closing burst and any confirmations: 10 probes plus confirmations. Each doubt costs at most one confirmation per round trip asked about (`RTT_CONFIRM_COOLDOWN_MS`), on a node whose own traffic keeps producing lone normal round trips up to about 6 an hour. Live in v0.79.1's first 21 h, two slowdowns cost 23 and 31 probes over 2 and 3 episodes, because two normal reads ended holds and the average dipped to the line once; burst probes per breach-hour still fell from 22.3 to 4.6, and probes the ceiling caused from about 109 to 66 a day.

**`weak-signal` — direct nodes only, timeout-corroborated (watch, measured/inferred).**
A routed node's RSSI is its *last hop*, not the device, so this fires only on direct, non-LR nodes. `representativeFloor` picks the controller's measured background RSSI (median of finite values in (−120, 0), a channel 2 that copies channel 1 counted once, §10.3) or falls back to **−95 dBm**. The condition:

```ts
routed        = latestFresh(routeKey, lookback) !== 'direct'   // null (no lwr) is unknown, not direct (v0.54.0)
margin        = rssi - floor
lookback      = w != null ? WINDOW_MS : WEAK_EVENT_LOOKBACK_MS (30 min)
failures      = Σ (dFlaps + dTimeout) over the last 30 min
timeoutCorrob = w != null ? w.rate >= WEAK_TIMEOUT_RATE (0.05)          // a measured window decides on its rate
                          : failures > 0 && status !== Dead             // unmeasured: a failed delivery corroborates
b = !routed && !isLongRange && margin < WEAK_MARGIN_DB (7) && timeoutCorrob
```

Corroboration is required by design: a thin margin that isn't costing deliveries is not yet a problem. **Until v0.69.0 it could never be met on a quiet mesh.** It needed a timeout *rate*, which needs 20 sends to one node in ten minutes, and the reference mesh's whole traffic is about 6 sends per ten minutes combined — so every node was unmeasured, always, and this detector could not start its dwell. Unmeasured is not "not suffering": on an unmeasured window, one failed delivery in the last 30 minutes corroborates — a send that exhausted its retries (a Dead transition, `dFlaps`) or an acknowledged reply-expecting send that went unanswered (`dTimeout`). The RSSI and route inputs read the same lookback, so the breach does not clear ten minutes after the single fresh sample a sparse node produces. On an unmeasured window a node that is Dead *now* is excluded — `node-down` owns it; a measured window decides on its rate alone. The margin bar is unchanged. **Basis is honest about its floor** — `measured` only when the floor came from a reading (`representativeFloor` → `medianNoiseFloor`, the one rule, v0.75.2; until then it asked only whether a driver sample existed); against the −95 fallback the row is `inferred` and the evidence value reads `"… (vs assumed −95 floor)"`. `markDegrading(id, true)` fires only once the symptom matures.

**`ghost-suspect` — coverage-proven, zero comms (warn, inferred).**
Deliberately the most conservative detector, because its eventual remediation (`remove_failed_node`) is destructive. It keys on *cumulative* coverage:

```ts
dead   = node.status === Dead
noComms = cov != null && cov.freshSamples === 0         // NEVER communicated; false with no coverage record
b = dead && noComms && observedMs >= GHOST_MIN_COVERAGE_MS (3 days)
```

Because it requires `freshSamples === 0`, it flags only *never*-communicated dead nodes — a device that once worked then died surfaces as `dead-flap`/plain-dead instead. `observedMs` is measured from the node's `firstSeenAt`. A node with no coverage record is never a ghost suspect (`noComms` needs one), so the store's `recordingSince`, the fallback for `observedMs` there, cannot reach a verdict. A young or wiped store yields no ghost verdict.

**`chatty-device` — flood vs the mesh median (watch, measured).**
Evaluated in a second pass because it needs the fleet median. `windowRxRate` (reports/min over ≥ 1 min of span) is computed for every non-controller node; the median is taken over the nodes with a positive rate only (`rxRates[rxRates.length >> 1]` after dropping null and zero rates, the upper middle on an even count), so a node with no reports in the window, or under 1 min of span, does not pull it down. A node fires when:

```ts
b = rr >= rxMedian * RX_FLOOD_MULT (20) && rr >= 6   // ≥6 reports/min AND ≫ median
```

The offending node id is captured as `floodNode` for the correlation ladder. `chatty-device` is a *cause hypothesis* and is exempt from `subsumedBy` demotion (§7.5).

**`route-churn`** — warn, measured, **v0.30.0**.

```
NOT node.isLongRange
  AND windowRouteChanges(samples, now, WINDOW_MS (10 min)) >= ROUTE_CHURN_WINDOW (4)
  AND hadRecent(samples, now, DWELL_MS, s => s.dRouteChanges)
```

Fed by `dRouteChanges`, an event-accumulator drain filled in `zwaveData` when a
node's statistics arrive with a **different last-working-route repeater chain**
than the previous event.

**Burst-scoped.** Four counted changes in 10 minutes, held for 5, is a
short-timescale test. A node only the 2-hourly liveness sweep talks to changes
route at most once per frame, so it can reach four only inside a verification
burst; in the 12-01→12-04 archive it stayed silent through 73 route changes.
Route instability on the hours scale is visible in
`sensor.zwave_tui_route_failures` (§12.11), in the rtt-degraded and
rate-fallback episodes, and, since v0.80.3, in the container log, which carries
a `route: node N …` line per change, or per burst of changes, at most one per
node every 10 minutes (below). A slower count would add little: at four changes
in 24 hours it would have named three nodes, each also named by the
route-failures sensor or by an rtt-degraded episode, and it would also count the
route changes that follow the controller reset a scheduled NVM backup performs
(nightly on the reference installation, where 17 of the 73 changes fell on the
first sweep after it).

**The log line (v0.80.3).** Route changes are written to the container log and
the archive (§12.9), not only to the Log screen's in-memory ring, at most one
line per node every 10 minutes, so a past spell can be tied to the route it ran
on (the coarse tier keeps no route):

```
[zwave-tui] route: node 13 via 7 at 9.6k (was direct at 100k)
[zwave-tui] route: node 13 direct at 100k since 18:52:41Z — the newest of 3 changes from 18:44:10Z held back by the one-line-per-10-min spacing
```

The first change logs at once. Changes inside `ROUTE_LOG_SPACING_MS` (10 min)
of a node's last line are held back and counted, and the newest is logged once
the spacing has passed (checked on every evidence sample and before a new change
is logged), or at shutdown if that comes first, so a burst's last line is the
route the node settled on. A change needs two known routes. The last one known
before a restart of Z-Wave JS is one, so the first route a node reports after it
writes a line when it is another, for many nodes at once if need be. After the
add-on itself starts none is known yet, and a node's first route writes no line.
The rate is the one read at the change; a rate that changes on the same route writes no line. A failover on the
add-on's own read that changes the route is logged here too, beside its
`auto-ping:` line unless the spacing holds it back; one delivered on the route
the node already had writes neither.

Long-Range nodes are excluded: they hold a single direct link to the controller
and have no mesh route to churn, so a reported change there is a data quirk. The
planner card carries the same guard, and firing here would make the screen argue
with itself.

**Route identity — `routeKeyOfLwr` (v0.32.0).** A route change is only counted
when **both** endpoints are known. `routeKeyOfLwr` returns `null` for statistics
that carry no `lwr` at all, `'direct'` for an empty repeater chain, and
`'r<a>-<b>'` otherwise — and `isRouteChange(before, after)` requires two non-null
keys that differ. The distinction is load-bearing: a second copy of this function
in `zwaveData` used to collapse *no route data* and *direct link* to the same
key, so a node whose `lwr` blinked scored **two** route changes — one when the
data vanished, one when it returned — with the mesh having re-routed nothing.
This detector fires at four, so two driver hiccups could light up every routed
node at once with a fabricated symptom. `'direct'` is a fact about the mesh;
`null` is a fact about the add-on's knowledge of it.

**`s2-desync`** — watch (warn at ≥3×), measured, **v0.26**.

```
windowS2(samples, 30 min) >= S2_ABS (12)
  AND hadRecent(samples, now, S2_RECENT_MS (5 min = DWELL_MS), s => s.dS2Resync)
```

Fed by the driver log-event lane of §6.11, not by any counter — S2 nonce
desync moves no statistic, so without that lane this detector's input is
structurally zero.

The threshold is **absolute, not baseline-relative**, for the same reason
`chronic-return-path` is: resyncs are rare-normal, so a per-node baseline would
learn a chronically bad secure link as "its normal" and then never fire on it.
The window is 30 min rather than the usual 10 because the signal is sparser than
counter traffic.

The remedy card (§8) is deliberately blunt about direction: this is an **RF**
fault surfaced through the security layer, not a security fault. Re-interviewing
re-reads capabilities over the same degraded link, does not re-key the device or
repair SPAN sync, and on a marginal link often fails part-way leaving the node
half-interviewed — so it is offered only as a *blocked* candidate with that
rationale. The actionable candidates are physical (improve the path; check
whether the device is power-cycling, which loses nonce state on every boot).

**Counted identically at `info` and finer (v0.76.0):** the detector counts the
outgoing SPAN retry alone, so raising the driver to `verbose` neither raises
the count nor changes what `S2_ABS` means. The incoming family (§6.11) streams
only at `verbose` and finer and stays in the archive for review. Below `info`
the retry is never written: every sample reads `null` and ENGINE shows
`S2 lane level`.

**A stretch the lane could not see holds the symptom (v0.76.0).** A lane goes
dark one sample at a time (a storm pause, a silent or refused lane, a level
below `info`) while the known samples age out of the 30-min window, so the
recent 5-min slice turns unseen long before the whole window does. When that
slice is partly unseen and shows no resync, or the whole window is unseen, a
MATURED `s2-desync` is held as it stands — neither cleared (a fresh dwell and a
new episode on resume) nor emitted, since there is nothing to show — and lets
go once nothing has breached for a whole window: holds need deadlines (the Log
calls that withdrawn unjudged, not cleared, since v0.82.0). An
ARMED one is dropped: maturing on resume from its pre-dark start would be a
dwell nobody watched. While held, its episode stays open with no confirmation
burst, the activity log does not call it cleared (`heldSymptoms`), and the
node stays out of baseline folding (`armingNodes`). After the hold, while the
window still holds an unseen sample, its known sum covers only part of it, and
a storm that never stopped would read under `S2_ABS`: the held key is judged
on recency alone — kept while the recent slice shows a resync, cleared by a
fully seen recent slice with none — and its evidence reads `N in 30m (part of
it unseen)`. Once the window is fully seen, `S2_ABS` judges again. The outcome
floors already refuse to score a dark window as a recovery (§9, `s2Known`).

**`missed-report`** (watch/warn, measured, v0.73.0) and **`repeated-frames`** (watch, measured, v0.74.0) are documented with their evidence in §11.12. In brief: a watched sleeping node silent past `MISSED_WATCH_MULT` (1.5×) or `MISSED_WARN_MULT` (2.5×) of the report interval it declares (`missedReport.ts`), held through a driver restart and, while its node reads Dead, until `node-down` takes it over (v0.82.3); and a non-Dead node with 2 bursts in `DUP_LOOKBACK_MS` (24 h), or one of `DUP_BIG_BURST` (15) or more, where a burst is `DUP_BURST_MIN` (5) duplicate-S2 drops within `DUP_BURST_WINDOW_MS` (1 min) (`repeatedFrames.ts`). Neither calls `markDegrading`, and neither opens a ledger episode: `repeated-frames` is skipped by kind, and a `missed-report` node is a sleeping device that fails `isPingCandidate` (§9.2).

**`missed-replies` — requests acknowledged, replies missing, over a day (warn, measured, v0.82.0).** The return-path detectors read a 10-minute window that needs `MIN_WINDOW_TX` (20) sends; a quiet node never has them, so a device that answered none of its reads for a day was never judged. This detector reads the coarse tier instead: the node's last 24 h of 30-minute buckets (`MISSED_REPLY_WINDOW_MS`, a bucket in the window when `now − t0 < 24 h`). A bucket is *missed* when it booked a reply timeout, the open bucket included. It is *answered* when it booked none, at least one acknowledged send and at least one received command, and it has closed with its settle span past (the engine's probe settle span, `PROBE_ANSWER_SPAN_MS` when absent); otherwise it gives no verdict, so a Set-only half-hour and a half-hour of paddle presses neither clear nor extend a streak. The counters cannot tell a reply from a report: a Set the device answers with its own status report (Z-Wave JS then skips its verification read), or a report the device supervises (S2 devices may), books a send and a received command, so such a half-hour reads as answered. So does one that holds a NoOp ping of the add-on's own sweep, which owes no reply, and a report the device sent by itself: the sweep pings a listening node that has no switch or light value to read (§11.12), so on such a node that reports on its own a sweep can complete the evidence clear below about 6 hours after the last miss, or keep the missed streak from forming, though none of its reads was answered. A device switched that way in nearly every gap between reads, around the clock, can keep the missed streak from forming; where only a 6-hour sweep reads it, Sets reported back in every other half-hour bring the hold under the line. The raise's share counts every acknowledged send, those that expect no reply included, so heavy traffic of that kind delays a raise or prevents it; the hold counts half-hours, not sends (below), so such traffic dilutes it only by the half-hours it fills, or where it falls in the same half-hours as the reads. The raise's average counts half-hours too: after a day of answered half-hours, a device with no heavy pair, one that misses under half the sends of each half-hour, raises only once its misses average 15 % per judged half-hour, which can take most of a day: in simulation, up to 19 to 22 hours after its first miss with reads every 1 to 4 hours, as many as 10 reads after its per-send share reached 25 % with hourly reads, 6 at a 2-hour sweep and 3 to 4 at a 3- or 4-hour sweep. A device whose every read misses waits for the average too when the day holds a miss before its newest run of misses: up to 4 reads later with hourly reads, 2 to 3 at a 2- to 4-hour sweep. To raise, the window must hold at least 4 sends or misses, the larger, in at least 3 half-hours with a send or a miss (`missedReplyWindow`; a timeout booked in the half-hour after its send makes a missed half-hour with no send, so the gate counts what the raise counts); a raised one is judged on any window with an acknowledged send and a half-hour that gave a verdict (`missedReplyScan`), so a node read four times a day does not drop out each time its oldest read leaves the day. A window whose every half-hour gave none, only Sets or a sweep's NoOp pings, judges nothing, raised or not (v0.82.0 review: it rated the node, and logged a raised one `cleared` though no reply had come back). No window is read while a bucket is dated after now (a clock stepped back). The card's counts state the span they cover (`recordedBuckets`, the half-hours in the window with a bucket, which the store makes for each half-hour it sampled the node in): "in the last 24 hours" and "(24h)" only when all 47 closed half-hours of the day have one (the open one gets its bucket at the node's first sample in it, which the settle rule of §5.13 can put off by a tick); on a younger store (a fresh install, a reset store, add-on downtime) "in the N recorded half-hours of the last 24 hours" and "(N recorded half-hours)" (v0.82.0 review: the card stated a day's total for the hours it held). Its share of sends missed is rounded half up from the exact ratio (multiplied before dividing: 23 of 40 is 58 %), and never rounded into a claim: a share with a miss reads `<1%` where it rounds to 0, one with an answered send `>99%` where it rounds to 100 (the card's own end rule: `honestPct`, v0.74.1, which DETAIL's shares use, tests the exact ratio instead, so 1 of 150 reads `1%` on the card where `honestPct` gives `<1%`; plain rounding would print `1 of 286 acknowledged sends (0%)` and `199 of 200 … (100%)`). The store keeps every half-hour it sampled in the last day across a restart, empty ones included (`SAMPLED_KEEP_MS`, at least `MISSED_REPLY_WINDOW_MS`); it saved only the half-hours that held traffic before, so a restart turned a day sampled throughout into "18 recorded half-hours", and a store written by v0.81.0 or earlier still reads that way for a day after the upgrade. The count is of half-hours the node was sampled in, not a promise that every send in them was counted: the traffic of a window the store could not attribute (a sampling gap longer than the delta window, a counter reset; the bucket's `invalidW`) is in none of the counts, and its half-hour still counts as recorded. The unmeasured count reads the verdicts the detector reached on the tick whose symptoms are shown (`missedReplyRated`), not ones recomputed against a roster polled since, so a node the symptom is shown for is never also counted as not rated.

```ts
eligible = node.isListening === true && status !== Dead         // no `ready` gate: a failed interview on the faulty node must not blind it
raise    = timeouts >= MISSED_REPLY_MIN_TIMEOUTS (4)
        && timeouts >= MISSED_REPLY_MIN_RATE (0.25) × tx
        && missedBuckets >= MISSED_REPLY_MIN_BUCKETS (3)
        && the newest MISSED_REPLY_IN_A_ROW (2) judged half-hours all missed
        && now − newestMissAt < max(MISSED_REPLY_RECENT_MS (3 h), sweepMs + MISSED_REPLY_RECENT_MARGIN_MS (1 h))
        && (Σ share(b) over judged half-hours >= TIMEOUT_RATE_ABS (0.15) × judgedBuckets
            || (the newest MISSED_REPLY_IN_A_ROW (2) closed judged half-hours each share(b) >= MISSED_REPLY_HEAVY_SHARE (0.5)
                && every missed half-hour of the window is in the newest run of misses))
        && hold                                                   // on the same window
share(b) = b missed ? min(1, b.timeouts ÷ max(1, b.sends)) : 0     // per judged half-hour; an answered one counts once, as 0
                                                                  // Σ share is held to the line with a 1e-9 tolerance (SHARE_SUM_TOLERANCE): a sum exactly on it, such as twenty shares of 3/20, is not lost to float rounding (v0.82.0 review)
hold     = (Σ share(b) over judged half-hours >= TIMEOUT_RATE_ABS (0.15) × judgedBuckets   // at least one is judged
            || share(newest judged half-hour) >= TIMEOUT_RATE_ABS)
        && !(answeredInARow >= MISSED_REPLY_CLEAR_IN_A_ROW (3)
             && newestAnsweredAt − newestMissAt >= MISSED_REPLY_CLEAR_AFTER_MS (6 h))
```

A fresh entry needs the raise rule on every tick of `DWELL_MS` that can judge the window; a tick that cannot judge it neither resets nor extends the dwell. Its last terms keep a raise from resting on one lightly missed half-hour: with the per-send share alone, one dense burst of lost replies lifted a busy node's day over 25 %, and each routine missed pair raised it until the next answered half-hour cleared it, up to a dozen times in that day. The average alone, though, made a node whose every read misses wait for a day of answered half-hours to leave the window, two read intervals at a 3-hour sweep. The heavy pair stands in for the average on a device that answered and has stopped: the newest two closed judged half-hours each missing at least half their sends, with every missed half-hour of the day in the newest run of misses. The rest of the rule still sets the time, the third missed half-hour, the fourth timeout and 25 % of the day's sends, so after an answered day a sweep's one-Get reads still wait for the per-send share. The open half-hour is not one of the pair, since one lost send in it reads 100 %. Without the run condition, on a 15- to 30-minute poll, where one lost poll is half or all of a half-hour's sends, each routine missed pair was a heavy pair: in a day lifted over 25 % by a burst it raised and cleared once per routine pair, 1 to 4 times, and a value refresh that never answers, straddling two half-hours every 6 hours, did so 4 times a day. The run condition cannot tell a device that has stopped from the only episode in an otherwise clean day: such an episode raises on the pair, and the share clears it once its misses stop. With one lost poll in each half-hour next to a burst, on a 15- to 30-minute poll, it raises once and the next answered half-hour clears it once it has closed and settled, 28 to 55 minutes later in simulation depending on where in the half-hour the polls fall, so such an episode every day raises once a day. A half-hour inside the episode that misses under 15 % of 7 or more sends can clear it, and the next two heavy half-hours raise it again (twice in one episode in simulation); each half-hour after the episode that still misses 15 % or more keeps it shown about 30 minutes longer. With the hold rule on the same window, the hold does not clear a raise on the window it raised on; a later tick can, whenever the window changes: an old half-hour leaves the day, or the open half-hour closes or books another send, a lost one included (a lightly missed open half-hour joins the average as the newest judged one). Once matured it is marked `raised`, and from then on the hold rule judges it, with no recency rule, since the next sweep may be hours off. It clears in one of two ways. By the share: when, averaged over the half-hours that gave a verdict, under 15 % of each one's sends missed, and its newest judged half-hour missed under 15 % of its own. Each judged half-hour counts once, an answered one as 0 however many sends it holds and a missed one by the share of its own sends that missed: a half-hour of Sets gives no verdict and does not dilute, and a half-hour of Sets the device reported back is one answered half-hour however many it holds, so such traffic dilutes the hold only by the half-hours it fills; a busy node that misses one reply in twenty clears though every half-hour books a miss; and old misses leaving the day do not clear a node whose newest half-hour still misses at 15 % or more. Or by evidence: once the newest three judged half-hours were answered and the newest of them began at least 6 h after the half-hour of its newest miss (`MISSED_REPLY_CLEAR_AFTER_MS`). Raising again needs the whole raise rule, two fresh misses in a row included. Both conditions of the evidence clear are evidence, not elapsed time. Two answered half-hours let a node that loses its replies in pairs clear and re-raise up to a dozen times a day, each pair an onset and a clear in the Activity Log and a new `sinceMs`; and a clear on "the newest miss is 6 h old" let a node that only the 2-hour sweep reads clear on the clock just before its next read missed again. With no answered traffic between its reads, a node that loses replies in pairs never shows three answered in a row, at any read cadence, so the evidence clear never comes, and only answered traffic in its read half-hours can bring the share under 15 %; answered half-hours between its reads can clear it either way, by completing three answered in a row or by diluting the share; one that loses about half its replies at random can still clear and raise again when every read over 6 h or more, three at least, happens to be answered. A device whose replies come back clears at the latest once the first half-hour that completes three answered in a row, and began 6 h or more after its newest miss's half-hour, has closed and its settle span has passed (30 s, or twice `route_poll_interval` when that is longer, so up to 4 min), at the next engine tick: 6 to 6.5 h after the last missed reply, plus that span and up to one `route_poll_interval` for the tick, where reads come every 30 min, 1 h, 1.5 h or 2 h; after three answered reads (three read intervals and up to half an hour) where they are more than 2 h apart; up to one read interval more at other cadences, or when a timeout was booked in the half-hour after its send; the share can clear it sooner, once the misses that carried the average leave the day. A busy node raised by an outage of several hours that still loses a reply in most half-hours afterwards stays raised until the outage leaves the day: its half-hours average over the line, and the evidence clear needs three clean half-hours spanning 6 h. Simulated on the real detector over 14 days, a node losing its replies in pairs raised once and stayed raised read every half-hour, 2 h, 3 h or 4 h; random loss of 30–50 % with reads every 1 to 3 h averaged 0.2 to 0.66 onsets a day over 30 runs of 14 days at each point, 1 a day in the worst run, and under 0.3 a day at 10 % or 70 % loss or with reads every 30 min; a node polled every 2 to 30 minutes that loses 12.5–15 % of its replies, near the hold line, averaged up to 2.7 onsets (6 in the worst run), and up to 1.4 at 10 % loss, in a day that also held a burst of 20–80 lost replies, and a fixed lost pair every 4 to 6 hours on a 15- or 30-minute poll (12.5–17 %) with such a burst gave 4 to 6, and a fixed pattern that holds the average just under the line can raise and clear each time a half-hour loses its first poll (7 times in one episode in simulation); a node whose every read missed was shown on every tick at every cadence up to 6 h. Recency is measured from the newest miss bucket's start, so at the default 2-hour sweep the allowance is 2.5–3 h of real time; a slower sweep delays the first raise, and since a raise needs 4 timeouts in 3 half-hours of one day, a node that only a sweep of 8 h or slower reads, one timeout per read, is never raised. When the window cannot be judged (sleeping or FLiRS, Dead, listening flag unknown, clock behind; no half-hour in 24 h that gave a verdict; to raise, too few sends or half-hours with a send), an arming entry goes after the dwell and a raised one is held — not shown, still live, as a dark lane holds `s2-desync`; with no other symptom shown REMEDY lists it as not seen to end (§8.8) — for 24 h after it was last judged, then goes, and the Log calls it withdrawn rather than cleared (`heldExpired`, v0.82.0 review): nothing saw it end; judged again with the hold rule true, it is shown with its original `sinceMs`. `raised` is a flag, not read from `lastSeen − since`, so a clock stepped back neither sends a raised one through the dwell again nor withdraws it. A held entry no tick has judged for longer than the dwell, or last judged after now (a clock stepped back), leaves the baseline quarantine (`armingNodes`), as `chronic-return-path`'s does after the dwell. Every one of the counted requests was acknowledged, so it reached the device; the narrative says the counters cannot tell whether a reply was never sent, was lost on the way back, or came too late, and says how many commands from the node reached the controller in the same 24 h. A timeout whose send has left the day (booked in the half-hour after it) is counted as sent, so the evidence never reads more misses than sends. No `markDegrading` (a 24 h verdict says nothing about the mesh in the last ten minutes), no ledger episode (§9.2), and no part in a summons; a mesh event or an edge cluster folds it under itself, as it does `return-path-degraded`. It and the return-path kinds may show together; neither suppresses the other. While its card is shown, a re-interview is blocked on every card of the node (`replies lost — an interview needs them`), a `chatty-device` card's included. The coarse tier is persisted and loads under boot grace, so the first tick after a restart judges the full 24 h. The dwell state is in memory only, so after a restart a symptom comes back only when the raise rule holds again, then after the dwell, dated from the restart: one in the hold band (at least 15 % per judged half-hour, under 25 % of all sends), one whose newest judged half-hour was answered, or one whose newest miss is older than the recency allowance stays away until the raise rule holds. Over 14 days of the reference mesh's coarse tier, no node but the faulty one had a 24 h window at 25 % or more; the worst other window was 9 % (3 timeouts in 35 sends; 1 in 11 counting closed half-hours only). Replayed over that history at 10-minute steps, the rule raised on the faulty node 3.7 h (the open bucket counted whole) or 4.2 h (closed buckets only) after the start of the half-hour of its first missed reply (about 3.6 or 4.1 h after the miss itself), and on no other node, with the sweep at 2 h or 4 h.

#### 7.2.5 `controller-degraded` — the serial-link event (warn/crit, measured)

Evaluated first, from `controllerSamples()` (fresh, in-window). It sums the serial-link counters and compares to an absolute threshold:

```ts
total = Σ dNak + Σ dCan + Σ dTimeoutAck
breaching = any && total >= CTRL_DEGRADED_ABS (5)
severity  = total >= CTRL_DEGRADED_ABS * 3 (15) ? 'crit' : 'warn'
```

This is deterministic host↔stick evidence (not per-node RF), and its narrative points at the stick (USB-2 port, passive extension cable away from USB-3). When it matures it sets `controllerEvent = 'ctrl'`, which becomes the top rung of the correlation ladder — it both *suppresses* a mesh-interference still arming (one already shown is held, §7.3) and becomes the `subsumedBy` id for per-node symptoms.

---

### 7.3 The correlation gate — mesh event or N faults?

The gate answers *"is this a mesh-wide RF event, or a coincidental pile of independent faults?"* It runs on a **raw, pre-dwell substrate** (`degradingNow`) so it has its *own* dwell decoupled from per-node dwell — the design-review point that "the gate must not wait two stacked dwells to fire". `degradingNow` is populated by `markDegrading` from `dead-flap`, `return-path-degraded` (relative or absolute), `rate-fallback`, `s2-desync`, matured `weak-signal`, and (v0.32.0) `route-churn` — deliberately *not* `rtt-degraded`, `node-down`, `quiet-node`, `ghost-suspect`, `chatty-device`, `missed-report`, `repeated-frames`, or `missed-replies` (v0.82.0: a 24 h verdict says nothing about the mesh in the last ten minutes).

**Breadth over active nodes, with hard floors and hysteresis:**

```ts
activeNodes    = non-controller nodes with a recent sample where dTx > 0 in-window
degradedActive = activeNodes ∩ degradingNow
frac           = degradedActive / activeNodes.length

threshold = wasMeshActive ? MESH_RELEASE_FRACTION (0.20) : MESH_ACTIVE_FRACTION (0.35)   // hysteresis
meshBreach = activeNodes.length >= MESH_MIN_ACTIVE (8)
          && degradedActive   >= MESH_MIN_DEGRADED (3)
          && frac >= threshold
meshShown = meshKey's dwell had matured by the previous tick (lastSeen - since >= DWELL_MS)
if (controllerEvent && meshBreach && meshShown)                hold: dwell kept, flagged held, not emitted   // ladder rung 1 wins
else if (!controllerEvent && held && meshBreach && frac < MESH_ACTIVE_FRACTION)
                                                               drop, reported through heldExpired          // judged afresh at the raise line
else meshSince = dwell(meshKey, meshBreach && !controllerEvent, now)                                       // ladder rung 1 wins
```

- **Hard floors** (`≥ 8 active`, `≥ 3 degraded`) stop a coincidental pair on a quiet mesh from ever being called "mesh-wide" (v0.14 review: the K=2 dichotomy trap).
- **Hysteresis** — fire at 35% breadth, hold until it dips below 20% — stops a momentary breadth dip from dropping the event and regressing the Remedy screen back to N independent faults. A duty-cycled interferer therefore produces *one* sustained mesh event, not a flapping series.
- **The ladder** — an active controller-degraded event blocks a mesh-interference still arming (its dwell is fed `meshBreach && !controllerEvent`) and HOLDS one already shown (v0.82.0 review) (evidence strength: deterministic serial counters outrank inferred breadth). While held, its dwell is kept and flagged `held` and it is not emitted; its episode stays open, the Log does not call it cleared (`heldSymptoms` names the `mesh:` key), and INTERFERENCE's CORRELATED DEGRADATION reads it held, not clear (§10.6). Its breach is checked on every tick against the release line and the hard floors, as an unheld event's is: breadth under the release line, fewer than 8 active nodes or fewer than 3 degraded ends it, and it is logged cleared. On the tick the controller event ends it is judged afresh at the raise line, as a new event would be: at or above 35 % it is shown again from its first `since`, one episode throughout; between the release and raise lines it is withdrawn with no verdict, neither raised nor ended (the Log reads `mesh-interference withdrawn unjudged — its hold ran out with no verdict`, and its episode closes through the ledger's ordinary confirmation window); under the release line or a floor it has ended, and it is logged cleared. Through 0.81.0 the dwell was reset: the Log read `mesh-interference cleared` while the breadth went on, and a fresh onset came five minutes after the controller event ended.

**Mesh-level disambiguation** (once `meshSince` matures, `meshEventId = 'mesh'`):

- If a `floodNode` is present → `mesh-interference` with `basis: 'measured'`, narrative blaming that chatty device ("fix the chatty device first").
- Otherwise → `mesh-interference` with `basis: 'inferred'`, `severity: 'warn'`, narrative explicitly stating no noise-floor confirmation ("treat as a lead, not a verdict").

#### 7.3.1 The edge-cluster detector (middle scale)

Between a single node's fault and a mesh-wide event lies a common real pattern: a **small group of nodes that all route through one repeater** fails together. The `edge-cluster` detector (runs after the per-node loop and the mesh gate; **under a mesh/controller event it starts and matures nothing**, and judges only a cluster already shown when the event matured, v0.82.0 review) surfaces it.

- **Grouping.** For every genuinely-degrading non-controller node (in the same `degradingNow` set the mesh gate reads), it collects the `repeaters` of that node's `lwr`, the route it uses now (already resolved to node ids), and builds `repeater → {degrading dependents}`. A node whose `lwr` is unknown counts toward no repeater (a shown cluster it was in excepted, below). The previous route (`nlwr`) is not read (v0.82.1). Through v0.82.0 it counted as well, so a node that had left a repeater still made its quorum: the card said the members all route through it, and their own cards were folded under it. In a 10-day log of the reference mesh all three clusters raised (17 hours shown) had reached two members that way. A cluster needs that quorum on every tick of its dwell, so nodes that keep changing route rarely form one and show their own cards. Once shown, held or not, it also counts a member still degrading whose route last ran through the head less than 5 minutes ago (`onHead`): the driver rewrites `lwr` from every transmit report, so without that one send that failed over would end a two-member cluster (logged `edge-cluster cleared` with both still breaching), open an episode for each member, and raise the cluster again a dwell later. Until then such a member counts for its own cluster alone, not for the repeater its route visits, whose cluster could otherwise claim it there; a cluster on a repeater it has moved to for good starts its dwell when the 5 minutes are up. (A visiting route that also runs through the head is a route through the head, so there the larger cluster still takes the node.) The card says how many members were not seen on the route on the last tick (`2 nodes (1 not seen on it now) that route through …`). Each tick back on the head starts the 5 minutes again, so members that keep switching between two repeaters keep a cluster already shown. A slow run belongs to the route it was read on (§5.7), so off the head a member is judged on the run it left there, not on the route it visits: through v0.82.1 the visit erased that run, and a member that was only slow was dropped at once (v0.82.2). That is the run of the route left last (§5.7): a reading on a second other route within the 5 minutes forgets it, and a member that was only slow is dropped then. A member that moves to another route through the same head counts by the run it left for those 5 minutes as well, and after them by what it reads on the new one. A member that recovers stops counting at once, one that stays off the head after those 5 minutes, and the cluster ends when fewer than two are left.
- **Together is measured (v0.82.2).** A repeater's degrading nodes make a cluster only when problems they have now began together. When a problem began is, for `rate-fallback`, the first slow reading of the stretch (`firstBelowTxAt`, §5.7), and for every other kind that marks a node degrading the first tick it was breached on, in `problems` (§7.2.2): back within `spanMs` it has not ended, since a loss rate about its limit crosses it many times an hour, and dated anew each time it began with nothing. A node joins when one of its problems on this tick began within `spanMs` of one that any other node on that repeater has. Members can so be linked through one another, and none takes another's place. `spanMs` is the configured sweep cadence plus `RTT_HOLD_MARGIN_MS`: 2.5 h at the defaults, and with the sweep off. It is that long because a node only the sweep reads is first seen to share a fault up to one sweep after its neighbour. How long ago a slow route was last read does not matter. A sleeping sensor speaks when it is used, so its silence ends no problem; and a neighbour that only the sweep reads is marked at its second slow reading, by when the sensor's newest one can be more than four hours old. Through v0.82.1 a node counted for as long as it was marked degrading, whenever its problem had begun, and a slow run lasts until its route is next read. On the reference mesh a door sensor that wakes every twelve hours was slow at two wakes; hours after the second it made a quorum with a device that had just gone slow, and later with another. Both cards said the two were degrading together, though their problems had begun more than 16 and 22 hours apart, while another device worked at full speed through that repeater each time.
- **A part in the fault lasts a day (v0.82.2).** A node that counts in a cluster shown or held has a part in that repeater's fault until `SHARED_FAULT_MS` (24 h) after it last counted, kept in `shared` (§7.2.2). It counts there with any problem it has, no start near another's needed. A failing repeater still lets frames through at 100k: two sweeps of those end a slow stretch, and the next one is dated hours after its neighbours'. The part keeps the start of the problem that first linked the node, for the card (Emission, below). It holds no cluster by itself: one that loses its quorum ends, and one its members make again starts a new dwell. It is one repeater's, and counts for no other. It is forgotten when the day is over, with the node or the repeater (evicted, §2.4, or its device swapped, §2.3), and on a change of network. A restart of the add-on or of the host keeps it, since neither ends a repeater's fault. The other side: unrelated problems of two devices that had a part in the same fault make a cluster again until a day has gone by without one of them, and each such cluster starts the day anew.
- **What is not seen as together.** Nodes whose first slow readings are further apart than `spanMs` make no cluster by them, however long they stay slow. With the sweep off, and for a battery device on any install, nothing reads a device until it is used, so theirs can be. It can happen to devices the sweep reads as well: a chance slow reading some hours before the fault, with only one reading at 100k after it, dates the stretch from there (§5.7), and a first read in the fault that came through at 100k dates it a sweep late. Each device then shows its own card, where its problem has one. How often depends on how many devices the fault reaches. In simulated faults of three days that still let one frame in five through at 100k, a repeater with two devices the sweep reads was never shown as shared in about one of five, one with a sleeping sensor for one of the two in six of ten, one with three devices in 2 of 100, and none with four. A slow run whose start is not known (saved by an older version) counts toward no cluster until a new one begins. `problems` starts afresh when the add-on does, so a problem of any kind but `rate-fallback` is dated no earlier than that, and two that began hours apart before a restart count as begun together after it. So do two that are still there after a gap in the data longer than `spanMs`.
- **The sharp gate — a healthy head.** A candidate repeater must itself be **non-degrading** (`!degradingNow.get(rep)`). A repeater that is failing already shows its own per-node card; the interesting, non-obvious signal is the *silent* shared dependency — dependents all failing through a relay that reports fine, pointing at that relay's link, power, or placement. The head can still show a card of a kind that does not mark a node degrading (`missed-replies` among them); the narrative then names that card instead of saying the repeater is not flagged (v0.82.0). Every edge-cluster plan says the repeater is not marked degrading, not that it looks fine, since the plan does not see the head's cards (v0.82.0). A cluster held under a mesh or controller event is judged on its members alone, so its head degrading too does not end it; on the tick the event ends the gate applies again, and a head still degrading ends the cluster then (logged `edge-cluster cleared`) (v0.82.0 review).
- **Disjoint assignment.** Candidates whose set holds ≥ `EDGE_MIN_MEMBERS` (2) nodes are taken largest-first (tie: one already shown, v0.82.2, then repeater id) with greedy claiming, what earlier claims leave of one judged again on its own starts (v0.82.2), so a node routed through two shared repeaters is credited to exactly one cluster — never double-carded or double-subsumed. Each surviving cluster is dwell-gated (5 min) on the key `${rep}:edge-cluster`; stale keys that lose quorum are cleared so a re-formed cluster can't mature off a stale `since`. Under a mesh or controller event (v0.82.0 review) an arming cluster is dropped and none starts. A cluster already shown when the event matured is kept while its members make a quorum, flagged `held`: live but not shown, its episode open, the Log silent. It ends, logged cleared, when they fall below the quorum. On the tick the event ends, a held cluster still at quorum with its head not marked degrading is shown again from its first `since`, one episode throughout. Through 0.81.0 every cluster's key was cleared when the event matured: the Log read `edge-cluster cleared`, and a fresh onset came five minutes after the event ended. A head off the roster cannot be gated, but its members are on the roster and judged (v0.82.0 review). A cluster shown before its head left is held, as under an event, with or without one: it is ranked among the candidates on its members alone and claims them in the same order, so a repeater that would lose to it with the head present forms no cluster over them meanwhile, and a larger one still wins and ends it. It is never shown, and it is kept, flagged `held`, while it claims at least `EDGE_MIN_MEMBERS` members: its episode stays open and the Log is silent. The own cards of the members it claims are shown, since no card for the cluster can be, each marked `heldUnder` the cluster (a flooding member's `chatty-device` card excepted, as from subsumption): one opens no episode, and one already open stays open (§9.2). The card of a node it does not claim, one a larger repeater takes from it among them, opens its own episode, as with the head present. A cluster still arming when its head leaves is dropped, as under an event: none arms or matures over ticks its head was not judged, and the head's return starts a new dwell. So a roster blink of the head, or the gap of a `replace_failed_node` Home Assistant files under the same device (a replacement by the same product), shorter than the departed-node eviction dwell (5 minutes, §2.4), neither ends a shown cluster nor re-arms its dwell: on the tick the head is back the gate applies again, and a cluster still at quorum is shown from its first `since`, one episode throughout. Members that fall below the quorum meanwhile end it, logged `edge-cluster cleared` on that tick, as they would with the head present (a cluster re-formed before the head is back starts a new dwell when it is). A replacement Home Assistant files under another device (another product, or a misread hardware id) drops the key at the registry load that shows it, with the old device's other dwells and open episodes (`forgetSwappedDevice`, §2.3), with no `edge-cluster` line on the Log screen (the add-on log reads `dropped`, §8.8): a cluster its members still make is raised again after a new dwell, from a new `since`, with a new episode. A head off the roster past the eviction dwell (5 minutes) is evicted, whether it returns later or not: the eviction drops the key and abandons the cluster's episode, again with no `edge-cluster` line on the Log screen, the members' own cards are no longer held under it, and a cluster the head leads again on its return is raised after a new dwell, from a new `since`. Through v0.81.0 the key was cleared, so the Log read `edge-cluster cleared` and a fresh onset five minutes after the head came back. A member off the roster is not counted: a cluster is judged on the members on the roster, so a member's absence that drops it below quorum ends it, and its return starts a new dwell. One gone for the eviction dwell has lost its part in the fault too, and has to join again (v0.82.2).
- **Emission.** One `edge-cluster` symptom per matured cluster: `nodeId` = the shared repeater (the actionable node), `members[]` = the degrading dependents, `basis: 'measured'`, `severity: 'warn'`. `sinceMs`, the age on the card, is since when that repeater has had a quorum, not since when its present members have been in it. Its evidence is how far apart the members' problems were first seen (`first seen ≤12 min apart`, rounded up, in hours from ten on) and, when other nodes use the repeater, how they do. The first figure is the smaller of two spreads: of the problems that link the members now (the first one of a member that counts by its part alone), and of those their parts in the fault began with. Neither is right alone. A repeater that lets frames through ends its members' slow stretches at different times, so the present ones drift apart while one fault goes on; and when a fault comes back with another device in it, the remembered ones still tell of the fault before. Two devices with a part that are slow again for unrelated reasons are still given the earlier fault's. After a restart of the add-on a problem of any kind but `rate-fallback` is dated from it (above), so a card whose members are linked by such problems reads a minute or so from then on, whatever it read before. `others on it 4 of 5 not degrading` is of those heard within `spanMs`, without any that was on this card within it: with some frames getting through, a device comes and goes, and spoke for the repeater each time it was off. One that is Dead, marked degrading or showing a card of its own is not doing well; a `chatty-device` card does not count, since a flooding node's link is fine, nor does an `edge-cluster` one, which says its head is not degrading (v0.82.2). The second is there to be weighed and decides nothing, since a repeater can serve five devices and be the wrong one for two. Neither the card nor the plan says how the rest of the mesh does, which the detector does not read; through v0.82.1 both said it was healthy. It then sets `subsumedBy = '${rep}:edge-cluster'` on those members' own per-node symptoms of every kind (chatty-device exempt), collapsing N cards into one — exactly mirroring the mesh subsumption below.

---

### 7.4 `subsumedBy` demotion and quarantine feedback

**Demotion (presentation layer).** Once any mesh event id is active (`'ctrl'` or `'mesh'`), every per-node symptom is annotated — never deleted:

```ts
if (meshEventId) for (const s of out)
  if (s.nodeId != null && s.kind !== 'chatty-device') s.subsumedBy = meshEventId;
```

`chatty-device` is exempt (it is the cause hypothesis, not a victim). The operator sees one mesh event with N demoted contributors instead of N loud independent faults. An `edge-cluster` applies the *same* demotion at a smaller scale — its members' per-node symptoms are stamped `subsumedBy = '${rep}:edge-cluster'` (§7.3.1). The two are mutually exclusive: no edge-cluster is shown while a mesh event is active (one shown before it is held, §7.3.1), so a symptom is never demoted under both.

**Ranking.** The output is sorted `crit > warn > watch`, then mesh/controller-scoped rows first, then by dwell age (`sinceMs`).

**Quarantine (feedback to baselines).** Two exported helpers and one detector callback define which nodes must not be learned from:

- `symptomaticNodes(symptoms)` — node ids with a *surfaced* symptom.
- `armingNodes(state, now)` — node ids with *any* dwell entry, arming, matured or held, except a `chronic-return-path` entry no tick has judged breaching for longer than `DWELL_MS` (v0.80.2), and a `missed-replies` entry no tick has judged for longer than `DWELL_MS` or last judged after now (v0.82.0): each is kept across windows too thin to judge for its verdict (§7.2.4; `missed-replies` for up to a day), not because the node is breaching now.
- `rttOverLine(id)` (v0.78.0) — told for every node whose RTT average is over the `rtt-degraded` line, whether or not its dwell has started. Until v0.78.0 that average alone armed the dwell, so `armingNodes` held it; one slow round trip no longer arms, and `baselineHold` names this hold `rtt-over-line` where no dwell is running.

`armingNodes` is the load-bearing set (v0.14 review): the DESIGN invariant is that windows *inside* a symptom's dwell are excluded from the baseline, and the 5-minute **arming window** (breach before emission) is exactly "inside the dwell". Folding those bad samples would ratchet the baseline toward the pathology and desensitize the very detector meant to catch it. The caller passes the union of these sets as the `quarantined` flag into `baselines.observe()` — closing the M3 loop. The union is the one v0.77.3 folded with.

---

### 7.5 Tunables reference

All `symptoms.ts` thresholds ship as documented compile-time constants (shareability rule — no runtime knobs):

| Constant | Value | Governs |
| --- | --- | --- |
| `CHRONIC_DAYS_MS` | 2 days | Sustained duration → chronic |
| `CHRONIC_MIN_HITS` | 400 | Evaluable-bad observations before "chronic" |
| `CTRL_DEGRADED_ABS` | 5 | Serial NAK+CAN+timeoutACK per window (×3 = crit) |
| `DWELL_MS` | 5 min | Continuous breach required before a symptom surfaces |
| `EDGE_MIN_MEMBERS` | 2 | Degrading dependents a shared repeater needs before an edge-cluster forms |
| `FLAPS_WINDOW` | 3 | Alive↔Dead transitions/window → dead-flap |
| `GHOST_MIN_COVERAGE_MS` | 3 days | Observed-with-zero-comms before ghost-suspect |
| `MESH_ACTIVE_FRACTION` | 0.35 | Mesh gate FIRE fraction |
| `MESH_MIN_ACTIVE` | 8 | Hard floor on active nodes for a mesh event |
| `MESH_MIN_DEGRADED` | 3 | Hard floor on degraded nodes for a mesh event |
| `MESH_RELEASE_FRACTION` | 0.20 | Mesh gate RELEASE fraction (hysteresis) |
| `MIN_WINDOW_TX` | 20 | Minimum sends for a timeout rate to be meaningful |
| `MISSED_REPLY_CLEAR_AFTER_MS` | 6 h | How long after the half-hour of a raised `missed-replies`' newest miss the newest answered half-hour must have begun to clear it (v0.82.0) |
| `MISSED_REPLY_CLEAR_IN_A_ROW` | 3 | Judged half-hours in a row, all answered, that clear a raised `missed-replies` when the newest began 6 h or more after the half-hour of the newest miss began (half-hours with no verdict are skipped; v0.82.0) |
| `MISSED_REPLY_HEAVY_SHARE` | 0.5 | Share of a closed judged half-hour's sends that must miss for it to count in the heavy pair, which raises `missed-replies` below the per-half-hour average when every miss of the day is in the newest run of misses (v0.82.0) |
| `MISSED_REPLY_IN_A_ROW` | 2 | Newest judged half-hours that must all be misses to raise `missed-replies`; also the closed judged half-hours in the heavy pair (v0.82.0) |
| `MISSED_REPLY_MIN_BUCKETS` | 3 | Half-hours with a miss needed to raise `missed-replies`; also the half-hours with a send or a miss its window needs to raise (v0.82.0) |
| `MISSED_REPLY_MIN_RATE` | 0.25 | Share of acknowledged sends whose reply went missing, to raise `missed-replies` (v0.82.0) |
| `MISSED_REPLY_MIN_TIMEOUTS` | 4 | Missed replies needed to raise `missed-replies`; also the sends or misses, the larger, its window needs to raise (v0.82.0) |
| `MISSED_REPLY_RECENT_MARGIN_MS` | 1 h | Added to the sweep cadence for the raise's recency allowance (v0.82.0) |
| `MISSED_REPLY_RECENT_MS` | 3 h | Floor of the raise's recency allowance: the half-hour of the newest miss must have begun less than this ago, or less than the sweep cadence plus 1 h if that is longer (v0.82.0) |
| `MISSED_REPLY_WINDOW_MS` | 24 h | The coarse window `missed-replies` judges, and how long a raised one it cannot judge is held (v0.82.0) |
| `NODE_DOWN_START_DWELL_MS` | 90 min | How long a node auto-ping does not probe (FLiRS, sleeping, or capability unknown) must read Dead before `node-down` when its first Dead reading, in whichever run first read it (§7.2.4), fell inside a known driver start or within `NODE_DOWN_START_WINDOW_MS` after it (v0.79.2; known starts only since v0.79.3; the host's boot judged at that reading only since v0.79.5) |
| `NODE_DOWN_START_WINDOW_MS` | 10 min | How long after a known driver start (the end of its span) a death first seen counts as a start death (v0.79.2) |
| `PROBE_ANSWER_SPAN_MS` | 30 s | How long after the add-on's probe is sent a sample can still be its answer, when the caller passes no span; the engine passes its probe settle span (30 s, or two evidence samples at a slower cadence) (v0.80.3) |
| `QUIET_MS` | 6 h | Floor on the silence after which a mains node is `quiet-node` (effective threshold = max(`QUIET_MS`, sweep cadence × `QUIET_SWEEPS`)) |
| `QUIET_SWEEPS` | 3 | Multiple of the configured liveness-sweep cadence that sets the quiet-node silence above the `QUIET_MS` floor (v0.63.0) |
| `RATE_FALLBACK_MIN_TX` | 2 | Separate below-100k readings on the node's current route, counted since that route's newest 100k reading, before rate-fallback arms (v0.64.6) |
| `ROUTE_CHURN_WINDOW` | 4 | LWR route changes within `WINDOW_MS` (with one inside the dwell) → route-churn |
| `ROUTE_READ_SPAN_MS` | 15 s | Span within which a reported route change, or the add-on's own routed read failing over, marks a round trip as read across a re-route; also the age a slow round trip must reach before it refreshes the kept reading of a matured `rtt-degraded` breach (v0.79.2) |
| `RTT_CEILING_MS` | 300 ms | `rtt-degraded` line for a confirmable node with no graduated band in the current time-of-day band; caps a learned line above it (v0.79.0) |
| `RTT_HOLD_MARGIN_MS` | 30 min | How far past the configured sweep cadence a matured `rtt-degraded` breach is held on its last slow round trip (or, once, past an unmeasured answer to the add-on's own probe, v0.80.3) when no reading is left in the window (v0.79.1); also the margin in the edge-cluster's span (§7.3.1, v0.82.2) |
| `RTT_SEED_MAX_MS` | 2000 ms | Cap on the restart-seed allowance (v0.77.1) |
| `RTT_Z` | 4 | z-score over route-stratified RTT baseline |
| `RX_FLOOD_MULT` | 20 | dRx rate over the mesh median → chatty |
| `S2_ABS` | 12 | Resyncs in the window → `s2-desync` (absolute; see below) |
| `S2_RECENT_MS` | 5 min (= `DWELL_MS`) | Recency conjunct for `s2-desync` |
| `S2_WARN_MULT` | 3 | ×`S2_ABS` escalates watch → warn |
| `S2_WINDOW_MS` | 30 min | S2 SPAN-resync lookback (sparser than counter signals) |
| `SHARED_FAULT_MS` | 24 h | How long after it last counted in a repeater's shown edge-cluster a node keeps its part in that fault (§7.3.1, v0.82.2) |
| `SWEEP_DEFAULT_MS` | 120 min | The sweep cadence the edge-cluster's span is taken from while the sweep is off (§7.3.1, v0.82.2) |
| `TIMEOUT_RATE_ABS` | 0.15 | Chronic / absolute timeout-rate threshold; also the `missed-replies` per-judged-half-hour average line, for the raise and the hold, and the newest judged half-hour's own share for the hold (v0.82.0) |
| `TIMEOUT_RATE_MULT` | 3 | Relative multiplier over own baseline |
| `WEAK_EVENT_LOOKBACK_MS` | 30 min | How recent a failed delivery must be to corroborate `weak-signal` on an unmeasured window (v0.69.0) |
| `WEAK_MARGIN_DB` | 7 | Direct-node weak-signal SNR margin |
| `WEAK_TIMEOUT_RATE` | 0.05 | Timeout rate that corroborates `weak-signal` on a measured window |
| `WINDOW_MS` | 10 min | Windowed-rate / flap lookback |

Four thresholds the table does not list are inline literals rather than named constants (§7.2.4): `chatty-device`'s floor of 6 reports/min, the 1 min of span `windowRxRate` needs before it gives a rate, and `rateAnomalous`'s floor of `TIMEOUT_RATE_ABS × 0.5` and its 0.02 margin over the baseline.

Rate-fallback's four companion constants live where they act (§7.2.4): `RATE_FALLBACK_MIN_GAP_MS = 30 s` (`evidenceStore.ts`; a below-100k reading closer than this to the previous counted one is the same exchange), `RATE_RETURN_MS = 150 min` (`evidenceStore.ts`; how long the run of the route left last waits for the node's return, v0.82.2), `RATE_STEADY_MS = 5 min` (`evidenceStore.ts`; how far apart the first and the last of an unbroken row of readings at 100k have to be to end a slow stretch, v0.82.2) and `STATS_SETTLE_MS = 300 ms` (`zwaveData.ts`; a node whose latest statistics event is younger is sampled one tick later, at most one tick in a row).

The missed-report and repeated-frames constants live in `missedReport.ts` (`MISSED_WATCH_MULT = 1.5`, `MISSED_WARN_MULT = 2.5`) and `repeatedFrames.ts` (`DUP_BURST_WINDOW_MS = 60 s`, `DUP_BURST_MIN = 5`, `DUP_BIG_BURST = 15`, `DUP_LOOKBACK_MS = 24 h`).

Baseline constants (`baselines.ts`): `N_BANDS = 6`, `MIN_OBS = 20`, `MIN_DAYS = 3`, `DECAY = 0.01`, `DAYS_RING = 10`, `RSSI_MAD_FLOOR = 3 dB`, `RTT_MAD_FLOOR = 8 ms`, RSSI bins 2 dB over [−120, −20] (50 bins), the RTT edge set of §7.1.3, `SCHEMA_V = 1`, `DEFAULT_MAX_AGE_MS = 30 days`, `DEFAULT_BOOT_GRACE_MS = 180 s`.

> **Advisory-only, by design.** Nothing in M3 executes. `detectSymptoms` returns a ranked, provenance-carrying description. The executor tiers (`auto_remediation`, `auto_safe`) were evaluated and not built: DECIDED v0.72.0, no verb passes the admission rule (DESIGN §3.5; §1.8). Every operator action that sends to the mesh passes through the Actions Menu or a shortcut key, behind a typed CONFIRM for everything but the `p` ping; `Z` on ENGINE pauses every automatic write at once with no CONFIRM, since it sends nothing (resuming takes the typed CONFIRM). Auto-ping (§11.12) and the refresh trial (§11.14) are the only writes the engine sends without a key press: both are opt-in and off by default, both need `write_actions_enabled` (the trial also needs auto-ping running), and neither reads the planner. Auto-ping's verification queue carries the outcome ledger's bursts (§9.7), since v0.78.0 `rtt-degraded`'s one-probe confirmations (§7.2.4), and the trial's measurement burst 20 minutes after each decision; the trial acts only on an open `rtt-degraded` episode whose symptom is live this tick. In particular, a route rebuild is never a runnable recommendation here — it cannot fix a physical link, it deletes manual priority routes, and it throws on Long-Range nodes.

## 8. The Remediation Planner (M4)

The planner is the engine's *reasoning* layer: given one detected symptom it produces a ranked, grounded list of candidate fixes. It is the M4 milestone (shipped as v0.14's advisory surface), lives in a single pure module `server/src/zwave/planner.ts`, and its output reaches two consumers, neither of which executes anything: the REMEDY screen renders it (`server/src/telnet/screens/remedy.ts`, reachable with key `7` / `y`), and `buildRecommendation` (`server/src/zwave/recommendation.ts`, v0.72.0) publishes one symptom's first unblocked, non-destructive candidate (a physical one for a summons, or for a `node-down` the dead-node ladder is still working) as `sensor.zwave_tui_recommendation` (§12.11). The design of record is DESIGN.md §3.4.

The planner's whole personality is captured by one deliberate design choice: **a candidate's `action` is `ActionKind | null`, and `null` — meaning "there is no software verb for this; here is the physical thing a human must do" — is the common case, not the exception.** Most correct Z-Wave remediations are physical (add a repeater, relocate the controller, power-cycle a device). The planner treats physical guidance as a first-class candidate and treats the executable verbs (`ping`, `refreshValues`, `reInterview`, `healNode`, `removeFailed`) as the minority, each hedged with cost, basis, and gate reasons.

Everything in this chapter is **advisory-only**. `planFor` recommends; nothing here executes. A candidate that carries an `ActionKind` can be run *by the human* through the existing type-CONFIRM Actions Menu (`a`); the executor / `auto_remediation` / `auto_safe` tiers are designed (DESIGN §3.5) but **not built** — no verb passes the admission rule (DESIGN §3.5; `admission.ts`), so the automatic set is empty.

### 8.1 Contract: a pure `Symptom → Plan` function

The public surface is three pure functions, one table and five types: `planFor` and `planAll` (below); `refusalScope` and its table `REFUSAL_INDICTS` (v0.43.1), with which `zwaveData.ts` scopes a driver refusal to the kinds whose plan offers the refused action (§9.3); the `Plan`, `PlanCandidate` and `PlanContext` interfaces (§8.2); and the `Basis` and `Cost` types (§8.3). Purity is a stated design property (DESIGN §3.4): the M4 planner has *no history dependency*, so it "can't regress on a cold ledger" and is trivially testable.

```ts
// planner.ts
export function planFor(
  symptom: Symptom,
  node: NodeSnapshot | undefined,   // the symptom's node, or undefined on a roster miss
  ctx: PlanContext,
): Plan;

export function planAll(
  symptoms: Symptom[],
  nodeOf: (id: number) => NodeSnapshot | undefined,
  ctx: PlanContext,
): Plan[];
```

`planFor` is a single `switch (symptom.kind)` over the eighteen `SymptomKind`s (§8.4). It never reads a clock, a store, or the network — its only inputs are the symptom, the node snapshot (which may be `undefined`), and the `PlanContext` (the write-actions gate and an optional M5 efficacy lookup). `planAll` is the batch form for a whole symptom list; it drops subsumed symptoms (§8.7) before mapping.

Data trace into the planner:

```
detectors (symptoms.ts) ──► DataProvider.symptoms() ─┬─► renderRemedy (remedy.ts)
                                                     │       │  per non-subsumed symptom:
                                                     │       └─► planFor(sym, nodeOf(sym.nodeId), {writeActions, efficacyFor})
                                                     │               │
                                                     │               └─► Plan { headline, candidates[] }  ──► rendered rows
                                                     │
                                                     └─► buildRecommendation (recommendation.ts, called from haStates.ts)
                                                             │  a summons, or the most severe, oldest non-subsumed symptom of 60 min or more:
                                                             └─► planFor(sym, nodeOf(sym.nodeId), {writeActions, efficacyFor})
                                                                     │
                                                                     └─► first unblocked, non-destructive candidate  ──► sensor.zwave_tui_recommendation
```

Note neither consumer goes through `planAll`: the REMEDY screen calls `planFor` **per symptom inside the render loop** (`symptomBlock`), and `buildRecommendation` calls it for the one symptom it names; each applies the subsumption filter inline (a summons, a `node-down` auto-ping gave up on, is named whatever its `subsumedBy`). Both lead a `node-down` whose ladder gave up (`gaveUp` or `launchGaveUp`) with `summonsHeadline` — "Node is DOWN — auto-ping gave up after N unanswered attempts", or that its pings could not be sent, "so the node itself was not tested" only where `attempts` is 0 and "after N unanswered attempts" otherwise (v0.79.9) — instead of the planner's "a ping often revives it", which is true before the ladder runs and not once it has spent its attempts (REMEDY since v0.79.9). Where the headline does not fit its row, REMEDY takes a shorter whole form of it. At 40 columns that is `DOWN — auto-ping gave up (N tries)` (`(1 try)`; `DOWN — auto-ping gave up` where the count does not fit), `DOWN — N unanswered, then unsent` once a ping went unanswered before the launches ran out, and `DOWN — auto-ping pings not sent` only where none left. `planAll` has no production caller; only `test/planner.test.ts` uses it.

### 8.2 Data shapes: `Plan`, `PlanCandidate`, `PlanContext`

```ts
export interface Plan {
  kind: SymptomKind;
  nodeId: number | null;      // copied from the symptom (null = mesh/controller-scoped)
  headline: string;           // one-line lead recommendation
  candidates: PlanCandidate[]; // ranked best-first
}

export interface PlanCandidate {
  action: ActionKind | null;  // executable verb, or null = PHYSICAL guidance
  title: string;              // short recommendation label
  rationale: string;          // grounded prose — NO numeric dB claims (RESEARCH §1.7)
  basis: Basis;               // evidence grade of the recommendation
  cost: Cost;                 // blast radius / reversibility tier
  blocked: string | null;     // terse reason it can't run now (gate/protocol/precondition)
  efficacy?: Efficacy | null; // M5: learned effect vs the no-action arm; null when unknown
}

export interface PlanContext {
  writeActions: boolean;                                       // the write-actions master gate
  efficacyFor?: (kind: SymptomKind, action: ActionKind) => Efficacy | null; // M5 lookup, optional
}
```

`ActionKind` is the same mutating-verb union the Actions Menu and the runner use (`types.ts`): the seven mesh-maintenance verbs `'ping' | 'refreshValues' | 'reInterview' | 'healNode' | 'rebuildAll' | 'stopRebuild' | 'removeFailed'`, the v0.23 operator verbs `'controlEntity' | 'setConfigParam'`, and the engine-only `'routedRead'` (v0.70.0). The planner emits only `ping`, `refreshValues`, `reInterview`, `healNode` and `removeFailed`. A candidate reuses those verbs so that "run it" means the identical human-confirmed path already audited elsewhere — the planner never invents a new execution surface.

The `rationale` templates are hand-authored constant prose. A hard rule from RESEARCH §1.7 governs them: **no numeric dB claims in any rationale** (enforced by `test/planner.test.ts`, which checks every candidate's title and rationale for a dB or dBm figure, for every kind, on a Long-Range and a non-LR node, under both symptom bases). This is why, for example, the repeater rationale talks about "an RF-hostile wall (metal, foil, stucco-over-lath)" rather than quoting a margin in dB — a stored template can't know the live margin, and a fabricated number would read as a measurement.

### 8.3 The two honesty axes: `basis` and `cost`

Every candidate is tagged on two orthogonal axes so the REMEDY row can tell the operator *how much to trust the advice* and *how much damage running it could do*.

**`basis` — evidence grade of the recommendation** (`type Basis = 'spec' | 'source' | 'empirical' | 'lore' | 'inference' | 'learned'`). This exists specifically so "a lore-grade heuristic never reads like a measurement" (module header).

| basis | meaning | example use in the table |
| --- | --- | --- |
| `empirical` | measured from this mesh | (reserved; not emitted by the M4 table) |
| `inference` | reasoned by exclusion, unconfirmed | the RF-survey lead for `mesh-interference` when no flooding cause exists |
| `learned` | from the outcome ledger | (reserved for M5+ reweighting; M4 emits none) |
| `lore` | community construction-class heuristic | repeater placement; "firm up the marginal repeater"; power-cycle-first |
| `source` | documented driver / Z-Wave JS behavior | `refreshValues` re-polls without touching routes; `healNode` deletes manual priority routes |
| `spec` | Z-Wave protocol fact | LR-node physical-only advice ("LR talks directly to the controller, no routes") |

DESIGN §3.4 records the chaining rule as **worst-of when chained** (the "DR" note): if a recommendation's justification depends on several links, its `basis` is the weakest of them. In the as-built M4 table each candidate is a single grounded statement, so its `basis` is set literally at the call site.

**`cost` — blast radius / reversibility** (`type Cost = 'physical' | 'safe' | 'caution' | 'disruptive' | 'destructive'`). This is the escalation ladder the REMEDY screen colors:

| cost | meaning | render color (`costTag`) |
| --- | --- | --- |
| `caution` | a probe with a real side-effect risk (e.g. `ping` can mark a marginal node dead; `reInterview`) | `yellow` |
| `destructive` | permanent, unrecoverable (`removeFailed`) | `redB` (bold red) |
| `disruptive` | rewrites mesh state (a route rebuild / `healNode`) | `yellow` |
| `physical` | a human hands-on action, no software mutation | `blue` |
| `safe` | non-mutating software probe (e.g. `refreshValues`) | `green` |

The two axes are independent: physical guidance is always `cost: physical`, while its `basis` varies — `lore` for the placement, power-cycle, battery and path heuristics, `spec` for the RF-path family's Long-Range placement cards, `source` for the documented S2-path, reporting, stick and flooding-device advice, and `inference` for the RF-survey, shared-node and default leads; the "rebuild — NOT recommended" anti-pattern candidate is `basis: source` (the driver behavior is documented) / `cost: disruptive` and is additionally `blocked`.

### 8.4 The causal table (per `SymptomKind`)

`planFor` maps each symptom kind to an ordered candidate list. The ordering follows the spec-backed remediation ORDER from RESEARCH §4.3 (controller/interference → ghost cleanup → traffic hygiene → repeater/placement → targeted rebuild → mesh-wide rebuild as last resort). Two shared constants back the recurring first-line fix:

- `REPEATER_RATIONALE` — the canonical prose for "add/relocate a repeater": *"A device far from the controller or behind an RF-hostile wall … is an RF edge node. A mains-powered repeater on an interior path — or relocating the controller — is the physically correct fix. A route rebuild cannot repair a marginal link and can make it worse by discarding a working route."*
- `repeaterCandidate()` — returns `{ action: null, title: 'Add/relocate a repeater on an interior path', basis: 'lore', cost: 'physical', blocked: null }` using that rationale.

The full as-built table (LR variants noted separately in §8.5):

| symptom kind | headline gist | candidate 1 | candidate 2 | candidate 3 |
| --- | --- | --- | --- | --- |
| *default (unmapped kind)* | "No specific remediation — see the symptom detail" | `action: null` "Observe" — inference / physical | — | — |
| `chatty-device` | "Tune the device's reporting — it is flooding the mesh" | `action: null` "Reduce its reporting … or re-include without S0" — source / physical | `reInterview` "Re-interview (after changing its config)" — source / **caution**, gated, and blocked `replies lost — an interview needs them` while a `missed-replies` card is shown on the node (v0.82.0 review) | — |
| `controller-degraded` | "Controller serial link is struggling — fix the stick side" | `action: null` "USB-2 port + short passive extension, away from USB-3; relocate the stick" — source / physical | — | — |
| `dead-flap` | "Reachability runbook — a rebuild cannot repair an unreachable node" | `ping` "Ping the node (reachability request)" — source / **safe**, gated w/ probes | `action: null` "Power-cycle the device, then exclude/re-include if it persists" — lore / physical | — |
| `edge-cluster` | "Correlated cluster on a shared route — check the common relay, not each node" | `action: null` "Inspect the shared upstream node (#R Name)" — inference / physical | `ping` "Ping the shared node (confirm it is reachable)" — source / **safe**, gated w/ probes | — |
| `ghost-suspect` | "Possible ghost — verify before the destructive removal" | `removeFailed` "Remove failed node (**DESTRUCTIVE — verify first**)" — source / **destructive**, gated | `action: null` "First confirm the device is truly gone" — lore / physical | — |
| `mesh-interference` (`basis: 'inferred'`) | "Correlated mesh degradation — likely RF interference (unconfirmed)" | `action: null` "Survey the RF environment (900 MHz interferers) — measurement needed to confirm" — **inference** / physical | — | — |
| `mesh-interference` (not inferred) | "Correlated mesh degradation — a flooding device is the likely cause" | `action: null` "Fix the flooding device first (see its chatty-device card)" — source / physical | — | — |
| `missed-replies` (v0.82.0) | "Requests reach it, its replies go missing — start with the device" | `action: null` "Power-cycle the device, then see whether replies come back" — lore / **physical**; its rationale opens with a value refresh in the Actions menu, the sentence REMEDY draws under it (on a read-only install: "With write actions on, a value refresh shows if replies come back.") | `action: null` "If replies stay missing, check what sits between it and the controller" — lore / physical (Long-Range: "Close the distance or clear the obstruction (Long-Range is a direct link)") | `reInterview` "Re-interview — not while replies go missing" — source / caution, **blocked** `replies lost — an interview needs them`. Three candidates, because REMEDY draws three and this is the row that prevents harm: the Actions menu offers a re-interview with only its generic caution note, nothing about missed replies |
| `missed-report` (v0.73.0) | "Sleeping device missed its declared report — check it in person" | `action: null` "Check the battery, then trigger the device to make it report" — lore / **physical** | `action: null` "Check its range if a fresh battery does not help" — lore / **physical** | — |
| `node-down` | "Node is DOWN — the driver proved it, a ping often revives it" | `ping` "Ping the node" — source / **safe**, gated w/ probes | `action: null` "Power-cycle the device, then exclude/re-include if it persists" — lore / physical | `action: null` "No longer installed? Remove it from the network" — source / **destructive** (v0.82.3) |
| `node-down` on a battery or FLiRS device (v0.82.3) | "Battery device is DOWN — the driver proved it, check it in person" | `action: null` "Check the battery, then trigger the device to make it report" — lore / **physical** | `action: null` "Check its range if a fresh battery does not help" — lore / physical | `action: null` "No longer installed? Remove it from the network" — source / **destructive** |
| `quiet-node` | "Node is quiet — confirm reachability before assuming a fault" | `ping` "Ping (consented reachability check)" — source / **caution**, gated w/ probes | `action: null` "Check it is powered and in range before assuming a fault" — lore / physical | — |
| `quiet-node` judged on a Dead reading (`nodeDead`, v0.82.0 review) | "Node is quiet and now marked Dead — the driver proved it, a ping often revives it" (`headlineShort` "Quiet and now marked Dead — a ping often revives it") | `ping` "Ping the node" — source / **safe**, gated w/ probes | `action: null` "Power-cycle the device, then exclude/re-include if it persists" — lore / physical | — |
| `rate-fallback` | "Route regressed below 100k — repeater/placement" | `repeaterCandidate()` | `healNode` "Rebuild routes (only if a device moved)" — source / disruptive, **blocked** `no topology change` | — |
| `repeated-frames` (v0.74.0) | "The node does not reliably hear the controller — fix the path first" | `action: null` "Check what sits between it and the controller" — lore / **physical** (Long-Range: "Close the distance or clear the obstruction (Long-Range is a direct link)" — lore / physical, and no rebuild candidate) | `healNode` "Rebuild routes — only after the path changed" — source / disruptive, **blocked** `no topology change — fix the path first` | — |
| `return-path-degraded`, `chronic-return-path`, `weak-signal`, `rtt-degraded` *(shared arm)* | "Improve the RF path — a repeater or relocation, not a rebuild" | `repeaterCandidate()` — lore / physical | `refreshValues` "Refresh values (re-poll, non-mutating)" — source / **safe**, gated; blocked on a Dead node | `healNode` "Rebuild routes — **NOT recommended here**" — source / disruptive, **blocked** `no topology change — won't help` |
| `route-churn` | "Route keeps changing — marginal repeater or intermittent interference" | `action: null` "Firm up the marginal repeater on that path" — lore / physical | `healNode` "Rebuild routes — **NOT recommended (will re-churn)**" — source / disruptive, **blocked** `physical-link symptom — won't settle it` | — |
| `s2-desync` | "Secure link is losing nonce sync — an RF problem, not a security one" | `action: null` "Improve the RF path (distance, obstruction, interference)" — source / physical (Long-Range: "Close the distance or clear the obstruction (Long-Range is a direct link)" — source / physical) | `action: null` "Check whether the device is rebooting" — lore / physical | `reInterview` "Re-interview — NOT a fix for nonce desync" — source / **caution**, **blocked** `RF-link symptom — will not repair it` |

Several load-bearing details of this table honor the RESEARCH ground truth:

- **`return-path-degraded` never recommends a rebuild.** A degraded return path is a *physical* link fault (the node ACKs the request but its report is lost — a `timeoutResponse`, the TMO signal). The rebuild candidate exists **only to say "NOT recommended here"**: it is emitted `blocked` with reason `no topology change — won't help`, so the anti-pattern is visible and argued against rather than silently omitted.
- **`mesh-interference` branches on `symptom.basis`.** The detector emits `basis: 'measured'` and names a flooding node when a chatty offender coincides with the correlated degradation, and `basis: 'inferred'` when no flooding cause can be blamed. The planner reads `symptom.basis === 'inferred'` to choose between "survey the RF environment" (an `inference`-grade lead, explicitly "a lead, not a verdict") and "fix the flooding device first" (a `source`-grade pointer to that device's own `chatty-device` card). This and the `quiet-node` card's `nodeDead` (v0.82.0 review, below) are the only places the planner reads a symptom field other than `kind`/`nodeId`.
- **`quiet-node` always carries a physical next step.** Because its only executable candidate (`ping`) is gated (and blocked entirely when write-actions are off, §8.5), the planner always appends an ungated `action: null` "check it is powered and in range" candidate so a quiet node never renders as a lone blocked ping with no actionable advice. Silence is not proof of failure — "a healthy sleeper can look identical to a dead node until it next reports." On a quiet-node judged on a tick its node read Dead (`nodeDead`: a shown quiet-node held while node-down arms, §7.2.4) the card is node-down's (v0.82.0 review), whatever the live roster reads until the next tick: the Dead mark is a measured verdict, so the ping is `safe`, its rationale reads `The node hasn’t communicated in a while, and the driver now marks it Dead — a transmission to it failed and none has since succeeded. That is a measured verdict, not an inference from silence. …`, and the physical step is node-down's power-cycle.
- **`ghost-suspect` leads with the destructive verb but never automates it.** `removeFailed` is `cost: 'destructive'`; its rationale states the removal "only succeeds if the controller already considers it failed — a responding device cannot be removed this way," and asks that the device be confirmed genuinely gone (excluded, or factory-reset without exclusion) before it is run; the physical candidate after it says to power-cycle a device that may still exist and check whether it rejoins. The candidate is always gated (§8.5) and, per its rationale, "Never automated."

### 8.5 Hard gates

Three predicates enforce the safety invariants. They run *before* the plan is returned and can either remove candidates entirely (LR) or stamp them `blocked` (executable gates).

**`isLR(node, nodeId)` — Long-Range protocol gate.** Long-Range nodes have *no mesh routing*: route, repeater, and priority-route remediations are invalid, and a route rebuild (`healNode`) actually **throws** on an LR node. So for the RF-path family (`return-path-degraded` and siblings, `rate-fallback`, `route-churn`), when `isLR` is true the planner emits a **physical/antenna-only** candidate (`basis: 'spec'`) and *never* offers a repeater, refresh, or rebuild candidate at all. `s2-desync` and `repeated-frames` (v0.74.0) use the same test to swap their first candidate for a direct-link card, and `repeated-frames` then omits its rebuild candidate; `missed-replies` (v0.82.0) swaps its path card, the second, for one.

The LR test is deliberately conservative about a missing snapshot:

```ts
function isLR(node: NodeSnapshot | undefined, nodeId?: number | null): boolean {
  if (node) return node.isLongRange || node.nodeId >= 256;
  return nodeId != null && nodeId >= 256;   // recover LR from the symptom's own nodeId
}
```

Node ids `>= 256` are Long-Range by protocol, so the symptom's own `nodeId` is an authoritative fallback: even on a roster miss (no `NodeSnapshot`) the planner recovers the LR fact and **never fails open into offering a route/repeater/rebuild candidate for an LR node**. This is the reason a rebuild-throws-on-LR situation can't be reached through the planner — the offending candidates are gone before they could be recommended.

**`isBatteryOrFlirs(node)` — probe-safety predicate.** Battery and FLiRS (non-listening) nodes must not receive test-frame-heavy actions (RESEARCH §4.6):

```ts
function isBatteryOrFlirs(node: NodeSnapshot | undefined): boolean {
  return !!node && (node.battery != null || node.isListening === false);
}
```

**`gateExecutable(node, ctx, {probes})` — the executable gate, FAIL-CLOSED.** Every rebuild (`healNode`) candidate and the `s2-desync` and `missed-replies` (v0.82.0) re-interviews carry a fixed reason of their own; every other executable candidate (each `ping`, `removeFailed`, the `chatty-device` re-interview, and `refreshValues` on a node that is not Dead) takes its `blocked` field from this function, the `chatty-device` re-interview then from a `missed-replies` card on the same node:

```ts
function gateExecutable(node, ctx, opts = {}): string | null {
  if (!ctx.writeActions) return 'write actions off';
  if (opts.probes) {
    if (node === undefined) return 'node not in roster — probe withheld';
    if (isBatteryOrFlirs(node)) return 'battery/FLiRS — probe skipped';
  }
  return null;
}
```

Three properties matter here:

1. **The write-actions master gate blocks everything executable.** If `ctx.writeActions` is false, every action candidate is blocked regardless of node type: a gated one reads `write actions off`, and the rest keep their own reason (a fixed anti-pattern reason, or `refreshValues`' Dead-node reason). (This is why `quiet-node`/`dead-flap` need their ungated physical fallback — otherwise, with write-actions off, they'd render an all-blocked plan.)
2. **`{probes: true}` is applied to the ping candidates only** — `ping` on `dead-flap`, `node-down`, `quiet-node` and `edge-cluster`. For those, an absent snapshot yields `'node not in roster — probe withheld'` and a battery/FLiRS node yields `'battery/FLiRS — probe skipped'`. `refreshValues` and the `chatty-device` re-interview also transmit to the node, but they are gated without it, so neither is withheld from a battery or FLiRS node.
3. **The probe gate FAILS CLOSED on a missing node.** When the snapshot is `undefined` — a roster miss where "the symptom outlived the node in the roster" — the planner cannot *prove* the probe is safe, so it withholds it rather than assuming a mains, always-listening node. The gated non-probe candidates — `refreshValues`, `removeFailed` and the `chatty-device` re-interview — call `gateExecutable` without `probes`, so only the write-actions master switch gates them (the `s2-desync` and `missed-replies` re-interviews carry their fixed reasons instead). `refreshValues` adds one precondition (v0.70.0): on a node whose status is Dead it is blocked `node is Dead — zwave-js skips a value refresh on a Dead node, so this would send nothing`, whatever the gate says, because the driver's refresh task returns without querying a Dead node while Home Assistant still reports success.

**Rebuild is only ever a blocked "NOT recommended" candidate.** There is no code path in `planFor` where `healNode` is emitted with `blocked: null`. In every arm that mentions it, the rebuild candidate is either (a) suppressed entirely because the node is LR, or (b) present solely as a caveated anti-pattern with a `blocked` reason — `no topology change — won't help` (return-path), `no topology change` (rate-fallback), `physical-link symptom — won't settle it` (route-churn), or `no topology change — fix the path first` (repeated-frames). This matches RESEARCH §4.1/§4.2: a rebuild only helps on a genuine topology change (evidence HA's WS cannot provide), it can regress a working route, and it deletes manually-set priority routes.

### 8.6 M5 efficacy hook (present, additive, ranking-neutral)

After the `switch`, `planFor` optionally decorates the *executable* candidates with learned efficacy:

```ts
if (ctx.efficacyFor) {
  for (const c of candidates) {
    if (c.action != null) c.efficacy = ctx.efficacyFor(symptom.kind, c.action);
  }
}
```

`Efficacy` (`types.ts`) carries `{ expectedEfficacy, n, baseRate, nodes, ready }` from the outcome ledger, plus the Wilson `lowerBound` and the `bar` it must clear (v0.43.1), `minN`, the control arm's `baseN`/`baseNodes`, and the regression counts `harmed`/`baseHarmed` (v0.44.0) (§9.5). Physical guidance (`action: null`) is intentionally left un-scored — the ledger can only measure a verb it ran. Two guardrails apply: the loop only touches candidates with a non-null `action`, and the enrichment is **purely additive — the recommendation ORDER is unchanged this milestone**; efficacy is *shown*, not yet used to re-rank. When `ctx.efficacyFor` is absent (advisory reads exactly as M4), candidates carry no efficacy note.

### 8.7 Subsumption and `planAll`

Per DESIGN §3.3, a per-node symptom demoted under an active mesh or controller event, or under an edge cluster it is a member of (§7.3.1), carries `subsumedBy` (`'mesh'`, `'ctrl'` or `'${rep}:edge-cluster'`) and its recommendation *is* that event's or cluster's — planning it independently would double-advise. `planAll` filters these out before mapping:

```ts
export function planAll(symptoms, nodeOf, ctx): Plan[] {
  return symptoms
    .filter((s) => s.subsumedBy == null)
    .map((s) => planFor(s, s.nodeId != null ? nodeOf(s.nodeId) : undefined, ctx));
}
```

The REMEDY render enforces the same rule inline (§8.8): a subsumed symptom's row is still shown (tagged "· under mesh event", or "· under edge cluster" for a cluster member; `subsumptionLabel` in `ledgerText.ts`) but **carries no plan block**.

### 8.8 The REMEDY render (`remedy.ts`)

`renderRemedy(ctx)` turns `data.symptoms()` into the advisory screen. It is where the plan meets the operator, and it is engineered so the single most important fact — a critical symptom and its honesty tags — can never be pushed off a non-scrolling terminal.

**Severity sort.** Symptoms are sorted by `bySeverity`: plan-owners first — a subsumed symptom renders without a plan, so it never displaces the event that owns its remedy (v0.24.0) — then worst-first by `SEV_RANK = { crit: 0, warn: 1, watch: 2 }`, with newest-breaching (`b.sinceMs - a.sinceMs`) as the tiebreak. This guarantees "a low-severity watch can never bury a critical off the bottom." The right-hand status and a `summaryLine` (`N critical · N warning · N watch  —  the engine only recommends; you run the actions`, or with an auto-ping runner `…  —  the engine can also write on its own; see ENGINE`, v0.79.9; either tail shed whole where the row is narrow) head the body.

**Per-symptom block (`symptomBlock`).** Each symptom renders as: a header line (`SEV_TAG` + a compact basis **glyph** + kind + who + dwell age), an evidence line (leading with the full `measured`/`inferred` word, then one `label value` token per measurement, composed by `shedLine` since v0.80.0 so a measurement that does not fit is dropped whole with `+N` — at 80 columns the old join was cut mid-value: weak-signal's `failed deliveries 13 …` lost its window, rtt-degraded's restart allowance stopped at `restart al` — and carried to continuation rows only where not even the first fits beside the basis word; the tokens are set apart by `  ·  `, wider than the ` · ` some values carry inside themselves, as in `baseline 38±6ms · capped at 300ms`), the ledger's tally lines (each the longest whole form that fits, clipWords as the floor, never wrapped — the screen does not scroll, and five tallies already take most of an 80x24 card; v0.80.0), one wrapped narrative line, then the plan. The basis glyph — `◆` green for `measured`, `◇` yellow for `inferred` — is placed immediately after the severity tag precisely so it survives truncation even on the narrowest terminal (the session clamps width to 60 columns, §11.10); it is "the only measured-vs-inferred guardrail and must never be clipped off the row."

**The plan rows.** Only for a non-subsumed symptom (`sym.subsumedBy == null`), `symptomBlock` calls `planFor` and renders the headline plus up to **three** candidates (`plan.candidates.slice(0, 3)`), each on one line:

- A **marker** encodes runnability: `runnable = cand.action != null && cand.blocked == null`. A runnable executable gets a green `▸`; a blocked executable gets a grey `▸`; physical guidance (`action: null`) gets a grey `·`.
- A `[cost · basis]` tag is appended via `costTag` (§8.3) + the raw basis word. A title too long to keep its tag has a `short` form on the candidate (v0.80.0: the RF survey, the USB-2 stick, the Long-Range distance and the chatty re-include titles, 70–80 columns before an 8-column indent); the row takes the title with its tag, then the short title with its tag, then either with `+1`, and at the floor the short title clipped to whole words with `+1`. Before, an overflowing head was clipped by `shedLine` and the `+1` disclosing the shed tag went with it. The plan headline takes its own words, then a `headlineShort` where the planner gives one (edge-cluster's, and the Dead quiet-node's since the v0.82.0 review), with clipWords as the floor.
- When `cand.blocked` is set, the reason is appended inline as ` ⊘ <reason>` in grey.
- **The top candidate (`i === 0`) carries a rationale line**, its first words clipped with a trailing "…" signalling more detail exists — so a screenful of symptoms stays scannable. A rationale sentence naming an irreversible side effect or a known failure mode (`CAVEAT`: deletes, discards, priority route, half-interviewed, comes back, re-churn) renders at any rank, and is the line the top candidate shows when it has one (v0.45.0). Since v0.80.0 it is chosen by **sentence**, not by wrapped line (`caveatText`): the sentence that names priority routes first, then any other `CAVEAT` sentence; one wider than its row gives way to the clause inside it that carries the caveat, marked `… `, and clipWords at `W − 8` is the floor, so the marker always fits. A wrap had split *priority* from *routes* (`…deletes any manually-set priority …` at 80), and the 8-space indent ate the ` …` at 120.
- The M5 efficacy note is rendered on **every candidate with an action** — blocked or not (v0.35; before that, runnable only). Below readiness it is not silent (v0.44.0): with a measured control arm it renders grey `≈ still learning this action (n≈… of 4) — Y% self-heal`, or `≈ never tried here — this kind self-heals Y%` for an arm never run; with no measured control arm an arm with attempts renders `≈ still learning this action (n≈… of 4) — self-heal not yet measured`, harm warning included (v0.80.0 — the early return on an unmeasured self-heal rate ran before the attempt count and the warning, so an arm whose 2.9 attempts all made it worse read the same silence as one never tried), and nothing only when the arm has no attempts and no self-heal rate is measured. Where the hedged warning does not fit, `— ⚠ every try made it WORSE` keeps its place beside the readiness fraction; where that does not fit either, `≈ still learning — ⚠ every try made it WORSE` comes before the fraction alone (60 columns), and below the fraction `≈ ⚠ every try made it WORSE` (40 columns) — a partial harm sheds the same way, as `⚠ n≈1.5 made it worse`. Once `e.ready` it picks its **voice** from whether the candidate is blocked:

  | | runnable | blocked |
  |---|---|---|
  | beat the control arm | green `✓ helped X% (n≈… · N nodes) vs Y% self-heal` | yellow `⚠ ledger measured X% here (n≈… · N nodes) … — the block above still applies` |
  | ready, not distinguishable | grey `≈ n≈… · N nodes: not distinguishable from self-healing` | grey `≈ n≈… · N nodes: measured — not distinguishable from self-healing` |
  | still learning | grey `≈ still learning this action (n≈… of 4) — Y% self-heal`, with a `⚠ … made it worse` clause when attempts so far regressed; grey `≈ never tried here — this kind self-heals Y%` at n = 0; grey `≈ still learning this action (n≈… of 4) — self-heal not yet measured` with no measured control rate (v0.80.0); *(nothing)* with neither | same as runnable |

  The blocked voice deliberately does NOT characterize the block. `blocked` is
  one string carrying three different kinds of gate — a planner-authored
  advisory ("physical-link symptom"), the write-actions master gate, and a
  hard safety gate (battery/FLiRS probe skip) — and an earlier draft that said
  "the block above is lore" was true only of the first kind: it told the
  operator a SAFETY gate was unfounded folklore contradicted by measurement
  (v0.35 review). The note states the measurement and that the block still
  applies, which is true for all three, and endorses nothing.

  **Why this changed.** The runnable-only rule was written as a correctness guard — a green "✓ helped" must never sit under advice saying NOT recommended — and it *is* right about that risk. But it suppressed the measurement rather than reframing it, and `route-churn`'s only executable candidate is hardcoded `blocked` (§8.4), so the ledger's measurement of that action could **never reach the screen at all**. The block is a prior the planner wrote (the candidate itself is graded `source`), not a measurement; the ledger's figure is measured. A learning loop that silences measurement whenever it contradicts a prior is not a learning loop — overturning priors is what it is for. The blocked voice keeps the original guard intact: a blocked candidate reports what was measured while stating that the block still applies — never an endorsement of an action the screen just told you not to run, and never a judgment of the block itself.

**Honest overflow footer.** The screen scrolls by its symptom cursor (`↑↓`/`j`/`k`, `g`/`G`): `renderRemedy` computes `bodyCap = max(0, view.rows - 3)` (frame reserves masthead + title-rule + command-bar), takes the smallest window start that both fits and contains the cursor, and appends symptom blocks from there until the next block would overflow, reserving one line for a footer whenever blocks remain unshown. If any symptom is not shown, it emits a yellow footer — `▾ N more symptom(s) not shown — actionable first, then worst; ↑↓ to reach them`, reading `▴N ▾M more …` once cards have scrolled off the top, and `▴N more …` when none is left below (never a count of zero; v0.82.0). On a narrow terminal it drops ` — actionable first, then worst`, then `; ↑↓ to reach them`, whole, so it is never cut mid-word (v0.82.0: it was cut off with no ellipsis, often mid-word, wherever it was wider than the screen — on almost any terminal under 78 columns, and on wider ones once its counts were long enough; at 80, once the two counts together had three digits, to `…to reach the` or shorter) — and, in the degenerate case where one oversized block already filled the screen, it *trims the body* (`body.length = max(0, bodyCap - 1)`) so the footer is guaranteed to be the last visible line. The design principle: an honest "N more" footer beats silently dropping a critical off the bottom.

**Nothing clips into a plausible lie (v0.45.0).** `shedLine` in `src/telnet/chrome.ts` is the shared composer for rows made of a protected head plus individually load-bearing tail tokens. Overflow drops **whole** tokens right-to-left with a dim `+N`, never a character clip — the rule `detail.ts`'s `pushRoute` already followed and `chrome.ts` already stated (*"an undisclosed drop is a smaller lie than a clipped `NOISE -9`, which reads as a plausible, wrong measurement"*). `fieldStrip` cannot serve the same role: it measures against `view.cols` with no indent budget and no protected head, and returns one row. Where the tail is the entire point of the row — a blocked-reason chip — `wrapTail` carries it to a continuation row instead of dropping it.

**Cluster members (v0.45.0).** The edge-cluster detector populates `Symptom.members`; before v0.45.0 no screen read it, and the ids survived only inside an evidence string that `truncate` cuts mid-list — so `#4, #17, #23` rendered as `#4, #17, #2`, naming a node that is not degraded. REMEDY now renders a `downstream` row of atomic id tokens, and no evidence value holds a member's id; the count leads the narrative (v0.82.1). A half-shed id is a different device.

**The Log carries a symptom's whole life (v0.45.0).** `diffSymptomLog` (exported from `zwaveData.ts`, pure, because the tick that owned the loop is unreachable from tests) diffs the live symptom set against what the log has already said and returns three transitions: **onset** (severity crit→error, warn→warn, watch→info), **escalation** (upward only), and **clearance** (always `info`, never the symptom's old severity — a red line saying a problem ENDED reads as a fault). A de-escalation updates the stored severity silently: "it got less bad" is not news, and logging it would double the volume on a flapping node. A mesh-identity change clears the map without emitting clearances — the old network's symptoms did not end; the add-on stopped being able to see them. For the same reason a matured HELD symptom whose hold ends with no verdict, neither seen to end nor shown again, is logged `<kind> withdrawn unjudged — its hold ran out with no verdict`, not cleared (v0.82.0): `missed-replies` a day with no tick able to judge it, `s2-desync` a whole window through a dark lane, and a `mesh-interference` held under `controller-degraded` whose breadth lies between the release and raise lines on the tick that event ends (§7.3). The detector reports the key through `heldExpired`, and `diffSymptomLog` takes those keys as its fourth argument. A symptom handed to another kind is logged `<kind> handed to <to> — the problem did not end`, not cleared (v0.82.0 review). That is a shown `quiet-node`, or since v0.82.3 a shown `missed-report`, whose node now has a raised `node-down` (§7.2.4); the detector reports it through `handedOver`, and `diffSymptomLog` takes those keys as its fifth argument. `heldSymptoms` names held `edge-cluster` and `mesh:` keys, so neither is logged cleared while held. A node off the roster is not judged at all, so the tick passes its logged keys with the held ones (`runEngine`'s `unjudged` set; a mesh-level key, with no node, is not among them): an excluded or removed node, a roster blink and the gap of a `replace_failed_node` each log nothing (an edge cluster the node heads excepted: it is judged on its members, so the Log follows the detector, keeping the key while the detector holds the cluster, which `heldSymptoms` names, and logging `edge-cluster cleared` on the tick the members fall below the quorum, §7.3.1), and its eviction drops them without a line on that screen, as `forgetSwappedDevice` does, beside `node N left the network` (v0.82.0; through v0.81.0 each was logged `<kind> cleared`, and a blink then logged a fresh onset with the old since). The same holds for the keys logged for an id before it came back on the roster reading not ready after a poll saw it off (`returnedUnready`, v0.82.0), until a registry load sent while it reads ready has run: a replacement reads Alive while it is interviewed, before that load can show it a swap (§2.3 **Device swap**). A key the replacement raises is judged unless the id already had it logged when it came back; that one continues the held entry, with no onset of its own (§2.3 **Device swap**). A held key whose hold runs out or that is handed over is logged so, as on any judged tick. A node that reads not ready without leaving the roster, or comes back ready, is judged as before.

**The add-on log carries it too (v0.82.1).** The Log screen's ring is in memory and keeps the newest events only, so once a card was gone nothing told when it had been up. Each event above now has one line on stdout as well, at `info`, and so in the archive (§12.9):

```
[zwave-tui] symptom 3:edge-cluster raised (warn) since=2026-12-22T03:56:50Z members=68,69
[zwave-tui] symptom 68:return-path-degraded raised (watch, under 3:edge-cluster) since=2026-12-22T03:56:50Z
[zwave-tui] symptom 68:return-path-degraded escalated watch → warn since=2026-12-22T03:56:50Z
[zwave-tui] symptom 3:edge-cluster cleared since=2026-12-22T03:56:50Z members=5,68,69
```

The key is the episode key (§9.2), `mesh:` for one with no node, and `under` names the symptom it is folded beneath by the same key; `since` is the start of the dwell it was raised on, in UTC, the same on every line of one symptom; `members` at the end names every member the cluster had while it was shown. The other ends read `withdrawn unjudged` and `handed to <kind>`. A symptom the data layer forgets without its ending, which the Log screen says nothing of, reads `dropped (its node left the network)`, `dropped (its device changed)` or `dropped (another network)`. The line carries node ids and no device name, so it can be pasted into an issue as it is. An add-on restart writes no end: a symptom still there is raised again by the new run.

**Nine distinct empty states (v0.46.0; v0.82.0).** When `symptoms.length === 0`, the screen never renders a generic "all clear." It reads `data.engineStatus()` and distinguishes: **engine disabled** (`● Engine disabled` — no baselines store configured, nothing is being diagnosed), **no nodes yet** (`◷ No nodes yet` — `data.ready()` false: no roster has loaded yet, so nothing has been measured, diagnosed or cleared; HA's last error follows when there is one, since a roster poll that keeps failing holds this state; v0.82.0: it said the engine was running and that the state was normal for the first seconds, though the engine has not ticked before a roster), **controller only** (v0.82.0 review: `○ No devices besides the controller.` — a roster has loaded and holds no node besides the controller, so no other device is measured or diagnosed, and the controller's serial link is shown on INTERFERENCE; title `controller only`. The ledger's open episodes follow, as in the not-judged, summons, not-seen-to-end, partial and all-clear states: a `controller-degraded` episode confirms its end there with no live symptom. It read `No nodes yet` under the title `no roster`, though the engine samples the controller and judges `controller-degraded` on every tick, and an install with no device included stays in this state), **not judged yet** (v0.82.0: `◷ Not judged yet — the symptom engine has not run since start.`, then that the roster holds N nodes besides the controller that the engine has not judged since the add-on started, so nothing here is diagnosed or cleared — not even a node-down raised before the restart; the state between the first roster and the engine's first tick since start, `engineStatus().ran === false`, where an absent `ran` reads as true), **a summons no card shows** (v0.82.0 review: `✗ 1 node needs a human — no card shows it:`, then for each node auto-ping gave up on whose node-down is not among the symptoms a row `#7 <name> — off the roster 2m; the engine does not judge it there`, or, for one the roster lists Dead or Unknown, `— no node-down at the engine's last tick`, and under it the spent ladder's own words, as its node-down card says them; title token `needs a human`; the heading reads `✗ No symptoms, but 1 node …` only when the Log holds no symptom open, that node's own `node-down` included, and a detector's yardstick is learned in the band, for the reason the learning state gives below; auto-ping keeps such a node through a roster blink and the engine does not judge a node off the roster, so this state read `✓ All clear` beside Home Assistant's summons for the node; it outranks the not-seen-to-end state, the three coverage states and the controller-only state; beside other symptoms the rows of the first two such nodes sit under the summary line, with `✗ N more need a human — see ENGINE` for the rest, and where they would leave the cursor's card no room to be drawn whole, `✗ N nodes need a human — see ENGINE` alone. A given-up node the roster reads Alive, Awake or Asleep is not one of them: that reading ends its node-down at the engine's tick and its summons at auto-ping's next, up to a tick later, and in between the coverage states, and the next one, carry `(auto-ping's summons of #7 is from its last pass; it reads alive now.)`), **a symptom not seen to end** (v0.82.0 review: `◷ No symptom is shown, but 1 has not been seen to end:`, title token `not seen to end`, then a row for each symptom the Log holds open, an onset and no end, that the last engine tick did not show: `#10 <name> — edge-cluster (off the roster)`, or `(interview unfinished)`, `(just interviewed)` (ready, its registry load not run), `(back, not judged yet)` for one whose node was off the roster at the last engine tick, or on it waiting for an interview or a registry load, and is back (an edge cluster held with its head off the roster included), any interview and registry load it waited for done, and which no tick has read since (the next one reads it, and shows the symptom, ends it or holds it), or `(cannot be judged now)` for any other the detector held at the last engine tick with its node on the roster, the node still there or gone and back since in the same way, such as a `missed-replies` on a node that reads Dead; where the node stands is read at the frame, a hold is the last tick's; at most eight rows, then `… and N more`. Then that no end has been logged, so it is not an all-clear, the per-series counts, and the notes and the ledger's line as below. The list is `unshownSymptoms()`, the Log's own open keys less the shown ones, so an eviction or a device swap takes a node's rows at once. A coverage state read `✓ All clear … no symptom is firing` there, beside an onset with no end in the Log and ENGINE's `degraded — symptom live` or `not judged`. It outranks the three coverage states and the controller-only state. Under a needs-a-human heading the same rows follow `Not shown, and not seen to end:`, less the `node-down` that heading's own rows stand for. A `node-down` whose node reads Alive again stays listed until a tick judges it: the next one, or, for a node interviewed after its return, the first after the registry load that follows its interview. The symptoms sensor still counts only shown symptoms), **still learning** (`◷ Learning — no detector has a learned yardstick yet for the 12:00–16:00 band:` followed by per-series counts — deliberately silent about symptoms, because with no learned detector able to fire "no symptoms" would describe the instrument; where the fixed RTT ceiling judges any node, it says so and that only the learned detectors wait), **partial coverage** (`◑ No symptoms — partial detector coverage`, naming the series with no learned yardstick and the node count each lacks it on), and **genuinely healthy** (`✓ All clear — N nodes learned, no symptoms detected`, then that every node has a graduated timeout and rtt baseline for the band *"and no symptom is firing"* — what the branch checked; it read "none is currently anomalous" through v0.79.8, a judgment no detector makes on a node whose 10-minute window is too thin — and, when `timeoutWindowBlind > 0`, a count with no verdict word beside the ✓: `(N of T: not rated on timeouts — too quiet, asleep or Dead.)`, `(N of T: too little traffic in 10 min to rate timeouts.)` through v0.81.0; `— no fresh data in 10 min` in place of the causes while `engineStatus().stale`, below; v0.79.9). Rendering these identically would let "learning" masquerade as "healthy," so they are kept separate. Since v0.80.0 the counts carry `unmeasured N` beside `timeouts N/T` while any node is not rated on timeouts, and the learning and partial states say what it means, on a line after their paragraph — `timeout: N not rated — too quiet, asleep or Dead; no timeout detector judges them.` (v0.82.0: a node counts only when its 10-minute window is too thin AND `missed-replies` gives it no 24 h verdict (§8.8, "What 'learned' is scoped to"); with no statistics or no engine tick for over 10 minutes the line reads `timeout: N not rated — no fresh data in the last 10 min.`; it read `too quiet in 10 min to rate — the return-path detectors skip them` through v0.81.0) — in the longest whole form that fits: `timeouts 33/39` alone read as 33 nodes judged, and the screen was byte-identical for 0 and 39 such nodes. Before the engine's first tick none of the three coverage states is drawn (v0.82.0 review): the symptom list is empty then only because the engine has not run, so `✓ All clear` and `◑ No symptoms` judged a mesh nothing had judged, and a node-down carried over the restart appeared a tick later; and the unmeasured count, which since v0.82.0 reads the missed-replies verdicts of the tick whose symptoms are shown, would count every quiet listening node until that tick. Home Assistant and `/api/health` wait for the same tick (`conclusionsReady`). Each empty state's paragraph is kept line for line where every line fits and re-flowed to whole words where it does not, so at 40 columns none is cut blind (v0.80.0). The ceiling note's two lines are one such paragraph, and the ✓ headline sheds to `✓ All clear — N learned, no symptoms.` and then `✓ All clear — no symptoms.`, with clipWords as the floor. Since v0.79.0 the counts carry `ceiling-only N` beside `rtt N/T` when any node is judged against the fixed RTT ceiling alone (§7.2.4), and both the learning and the partial state say how many: such a node is neither blind nor learned, so the partial text reads *a degradation on those nodes may go unflagged* where it read *would not be flagged*.

**An unseen route is not a moved route (v0.47.0).** `baselines.observe()` compared route keys with a bare `!==` over a nullable value, and the driver reports statistics with no `lwr` at all (`routeKeyOfLwr` returns null for those). A node routed via `r4` whose next sample omitted the route saw `null !== 'r4'` and had **all six rssi and rtt bands wiped**, obs and days rings included — then wiped again on reappearance. Two full resets for zero re-routing. This is the same hazard `isRouteChange()` was written and tested to prevent for the route-churn detector (*"a route we cannot see has not moved; we have merely stopped watching it"*), applied there and not to the far more destructive consumer here. Measured attribution: the wipe explains 13 of 13 blocked nodes in a busy band and 13 of 21 in a quiet one, the remainder being genuine fresh-sample starvation. A wipe victim is blocked in EVERY band at once (a shared per-node day-clock); a starved node has 6-10 distinct days and fails only where traffic is thin.

**The coarse tier reaches a screen (v0.49.0).** 14 of the 18 persisted `CoarseBucket` fields had zero consumers. DETAIL renders the RF ENVELOPE (worst…best dBm, mean, worst negotiated rate) rather than a mean that hides an hour-long collapse; the `invalidW` share when any window's counter arithmetic was void; and the coarse RTT trend, whose RSSI twin has rendered since v0.41. INTERFERENCE carries each 30-minute bucket's noise PEAK alongside its mean — a five-minute burst diluted across 25 quiet minutes drew a flat line — falling back to that bucket's mean, never 0 dBm, where no max was recorded.

**The sweep's judgment is four-way (v0.49.0).** `ProbeClass` is `self-proven | echo-only | attribution-unknown | unheard`. Only the first was ever persisted; the rest were computed, described in a log line and discarded every tick, so "never speaks except to answer us" and "genuinely silent" — opposite readings of the same answered/asked ratio — were indistinguishable. One value now derives both the counter and the log string, so they cannot disagree, and the four partition the asked total exactly. A pre-v0.49.0 evidence file loads the new counters at zero rather than being rejected.

**The diurnal denominator (v0.49.0).** At `MIN_HOUR_TX` = 20 a single timeout is a 5% rate — exactly the screen's `HEAT_MAX` — so one dropped frame in a dead hour won "worst hour" over a genuinely bad busy one. The winner is chosen from hours with at least median traffic, prints its `tx`, and is flagged when thin. `MIN_HOUR_TX` is exported so the screen can see the floor it renders against.

**All three yardsticks reach the dossier (v0.48.0).** `rssiNormal` was bridged and `rttNormal`/`timeoutNormal` were not — backwards, since those two are the only baselines any detector reads. DETAIL renders all three with the band qualifier the store's semantics require. A node whose learning is PAUSED (a symptom live or arming, or since v0.78.0 an RTT average over its line, quarantines the baseline so it cannot chase the pathology) says so, naming which hold applies, answered as of the last engine tick. Since v0.82.0 a node quarantined only for a held symptom (`heldOnlyNodes`: entries flagged held, matured and live) is named `held` rather than arming: it is one of the nodes `armingNodes` holds, and only the name of the hold differs. The head of a held edge cluster is among them, so it does not learn while the larger event lasts (through 0.81.0 it did). A carried `s2-desync` can be shown while still flagged held, so a shown symptom reads `symptomatic` first. A routed node's RSSI normal is labelled `last-hop, not the device` and loses its health colouring — `stats.rssi` is the signal from the relaying repeater, a link the device is not on either end of.

**The EVIDENCE verdict is pinned (v0.48.0).** That block is last in a dossier that does not fit 80x24 for any device shape, so its verdict was unreachable without scrolling. It renders in `frame()`'s telemetry slot, outside the scroll window. `frame()` spends an extra row for that slot while `detail.ts` sizes its own body, so the body budget subtracts one to match. A subscribed-but-silent statistics feed is reported there too: the feed badges prove a subscription, and `lastStatsUpdated` is the only number that proves data is arriving.

**Only two series arm a detector (v0.47.0).** `symptoms.ts` reads exactly two baselines, `baselines.timeoutNormal` and `baselines.rttNormal` (`grep -n 'baselines\.' src/zwave/symptoms.ts` lists those two calls and one comment naming `baselines.ts`). `rssiNormal` has **zero** detector consumers — `weak-signal` compares against an absolute `WEAK_MARGIN_DB` over the measured noise floor, never the learned baseline; its only readers are the DETAIL dossier row and the readiness counter. So the green all-clear is gated on timeout and rtt, and an ungraduated rssi baseline is reported (in both the partial and all-clear states) as the dossier yardstick it is, never counted as a detector blind spot.

**Why partial coverage needs its own state (v0.46.0).** The green all-clear requires timeout and rtt graduated fleet-wide in the current band (all three series at v0.46.0), and on a mesh with routed nodes that is unreachable: `baselines.observe()` resets rssi/rtt across all six bands on any route change, and both fold only on FRESH samples — measured here at ~410-922 of 363,586 lifetime (~1.5-3.3 per band per day) against `MIN_OBS` 20, so a repeater-routed node must hold one route ~2 weeks to graduate a single band. Measured 2026-08-31 the ceiling is 23 of 38 — the direct-routed subset. Rendering that as "Learning" forever implied a convergence that never arrives. The open-episode disclosure (v0.43.1) sat only in the green branch and was therefore structurally unreachable in production; it now belongs to every no-symptom state except engine disabled, no nodes yet and learning, which draw none, and that is the actual unblocking — without it the fourth state would merely relocate the trap.

**What "learned" is scoped to (v0.43.1).** `engineStatus()` returns `{enabled, ready, total, timeoutReady, timeoutWindowBlind, rttReady, rttCeiling, rssiReady, band, bands, ran, stale}`. `rttCeiling` (v0.79.0) counts the nodes with no graduated RTT band in this band that `rtt-degraded` still judges against its fixed ceiling — `rttYardstick` returns `ceiling` for them, the detector's own rule — and is published as `rtt_ceiling_only`; `total − rttReady − rttCeiling` are not judged on RTT at all. `timeoutWindowBlind` (v0.67.0) is not band-scoped: it counts nodes no timeout detector rates — a 10-minute window with fewer than `MIN_WINDOW_TX` sends and, since v0.82.0, no 24 h `missed-replies` verdict either (too few sends or half-hours with a send over 24 h, no half-hour of them that gave a verdict, the node sleeping, FLiRS or Dead, its listening flag unknown, a clock stepped back, or `stale`: no statistics event, from a node or the controller, or no engine tick, for over 10 minutes, when a verdict reached before that says nothing of now and only the nodes `missed-replies` is shown for are rated) — unmeasured, not clear; REMEDY's short label names the common causes, "too quiet, asleep or Dead" — and is published as `detectors_unmeasured`, counted under REMEDY's all-clear (v0.79.9), and in the learning and partial states' counts and on a line of its own in each (v0.80.0). The counts are **per series** and **per time-of-day band**: `bandOf()` divides the day into `N_BANDS = 6` four-hour bands, and a graduation count is only true for the band containing now. Before v0.43.1 the whole predicate was one line — nodes whose *timeout* baseline had graduated in the current band — and REMEDY rendered it as "Every node has a graduated baseline." A fleet with a full timeout baseline and an empty RSSI baseline read as fully learned, and the same fleet could read learned at 03:00 and unlearned at 15:00 with nothing having changed. Timeout and rtt, the two series that arm a detector, must be graduated fleet-wide in the named band before the green all-clear renders (all three until v0.47.0; a short rssi baseline is now noted beneath it without blocking it), `total === 0` gets its own state rather than passing every `0 < 0` comparison, and both the learning and all-clear branches name the band. On a narrow terminal the band is kept in a compact form (`12–16h`) rather than truncated away, and the counts go through `fieldStrip` so one is **dropped whole** rather than clipped to a plausible wrong number (`rssi 1` where the truth was `12/39`).

**Harm is as hard to claim as help (v0.44.0).** `scoreRecovery` distinguishes `worse` from `no-change` at seven sites, one per metric it scores — a rising timeout rate, new flaps, fresh S2 resyncs, more route changes, lost margin, slower RTT, a dropped negotiated rate — and until v0.44.0 the tally discarded that distinction, so an action that harmed and one that did nothing rendered identically. Both arms now carry a decayed regression count. The warning is gated the same way the benefit claim is: the Wilson lower bound on the action's regression rate must clear the **control arm's own** regression rate by the effect size, across at least two distinct nodes. Comparing against the control's *improvement* rate would compare two different quantities; requiring only a point ratio let one regression on one node accuse a remedy, with the outcome depending on where in the sequence that regression fell. A harm finding is **appended** to a granted efficacy claim, never substituted for it — an action can genuinely help most of the time and hurt some of the time, and returning early on harm hid a claim ENGINE was rendering in green from the same ledger row.

**What a confounded episode counts toward: nothing (v0.44.0).** A node that died or was remediated mid-episode is not a clean observation of *either* arm. The rule existed from v0.40 but was applied only to the control arm while the action arm kept being fed — which matters more now regressions are tracked, because a death generates re-routes and S2 resyncs by construction and `worse` for those metrics is literally `after > before`.

**The two numbers beside every learned rate.** `n` is a decayed weight, not a tally: `bump()` is `n = n·0.97 + 1`, so it is an exponentially-weighted effective sample size saturating near 33. The node count beside it *is* a cumulative tally. Rounding the first produced `n=6 · 7 nodes` on an ordinary run — seven closures on seven nodes give Σ0.97ⁱ = 6.4005 — so both screens now write `n≈6.4`, and `src/telnet/ledgerText.ts` holds the shared wording. `nodes === 0` means UNKNOWN (a ledger written before provenance was tracked), and renders as `sources not recorded` on **both** screens; REMEDY used to fall silent while ENGINE disclosed it. ENGINE's legend for the pair (`n≈ is recent-weighted and saturates near 33; node counts are cumulative`, with shorter whole forms down to 40 columns) renders only where a LEARNED row shows a weight: since v0.79.9 a block of refusal or unscoreable tallies alone shows none.

The whole surface reiterates the engine's contract in its own chrome: with no auto-ping runner the summary line ends "the engine only recommends; you run the actions" — shed to "the engine only recommends", then dropped whole, where the row is too narrow (v0.79.9) — and the all-clear's last line reads "New symptoms will surface here — advisory-first, nothing is acted on.", shortened whole to "New symptoms surface here; nothing is acted on." and "Advisory-first: nothing is acted on." where the row is too narrow (v0.79.9). With a runner (auto-ping and write actions both on; it is the one condition under which `autoPingState()` is non-null) the summary line ends "the engine can also write on its own; see ENGINE" — shed to "the engine can also write on its own", then dropped whole, where the row is too narrow — and the all-clear's reads "New symptoms surface here; the engine can also write on its own (ENGINE)." (v0.79.9). Both state a capability, so they hold while auto-ping is paused or suppressed: the ladder, the sweep, the verification probes and the refresh trial are writes no keypress starts. The key bar offers `↑↓` SYMPTOM, `A` ACTIONS, `1-9` SCREENS and `Q` BACK — no key selects or runs a plan's candidate as such. The symptom cursor picks the node the device action keys target: `A` opens the Actions Menu for it, where executable candidates run through type-CONFIRM; with write actions enabled, the `i`/`h`/`x` shortcuts arm the same type-CONFIRM box and `p` pings it immediately, the one device action with no CONFIRM box.

## 9. The Outcome-Learning Loop (M5)

The remediation engine's fourth stage (evidence → baselines → symptoms → **outcomes**) is a ledger that watches what actually happens to a symptom over time and slowly learns which operator actions earn their keep. It is implemented as a single pure store, `server/src/zwave/outcomes.ts` (`createOutcomeStore`), driven from `runEngine`'s per-tick symptom loop in `server/src/zwave/zwaveData.ts` (`updateEpisodes` / `nodeWindow` / `recordActionOutcome`). The design of record is DESIGN.md §3.6.

Two properties define this milestone and everything below follows from them:

1. **Advisory — as of M5, and still advisory for every action but one.** By design there is no `executor.ts` and no `auto_remediation` tier (DESIGN §3.5; `admission.ts`), so the planner recommends and a person acts. **As shipped this is no longer the whole story, and the difference shows up right here in the ledger.** v0.30's opt-in auto-ping added one autonomous remediation lane, and it runs through the same `ActionRunner` with `learn: true` and `origin: 'engine'` (`zwaveActions.ts`) — so the action arm is populated by operator type-CONFIRM actions **and** by engine auto-pings, not by the operator alone as this milestone originally described. The distinction that *is* still exact is per-lane, not per-actor: the **remediation** ping teaches the ledger, while the **measurement** probes — the sweep and the verification lanes — deliberately pass `learn: false` (v0.38.1) so instrumentation never scores itself. The learned numbers flow *back into* the planner as advice; they never trigger anything beyond that one gated lane. The refresh trial (v0.75.0, §11.14) is apart from all of this: its send carries origin `trial`, its episodes file into no arm of this ledger, and it scores them itself — by the ledger's own rule, at a fixed horizon — with undecayed counts.
2. **The unit is an episode, not an action.** The ledger records **every** symptom episode whether or not an action was taken. Episodes that resolve untouched are the **control arm** — the spontaneous-recovery base rate the mesh self-heals at. *Untouched now has teeth (v0.40):* an episode whose node went **Dead** mid-episode, or came back from a roster gap as another node object, or possibly one (v0.82.0 review, §2.3 **Device swap**), or on which a successful remediation ran unattributed (the confirmation-window skip), is **confounded** — counted apart (`confounded(kind)`, its own REMEDY row, a closure-line tag) and credited to NEITHER arm, the non-improvements excluded from the control *n* as well. The audited exemplar: an rtt-degraded symptom cleared, the dead-remediation ping revived the node during the confirmation window, and the ledger booked "improved (no action)" — a spontaneous recovery that was nothing of the sort. The Dead transition is marked by the data layer (`markConfounded`), which owns node status; the skip path marks itself inside `recordAction`. A death that opens and closes **between two level samples** is invisible to a status read but not to the event-driven flap counter, which is drained into the evidence tier every tick — so the guard consults that counter too (v0.40.2), on the same argument the evidence tier already makes for flaps generally. **Never `dead-flap`** (pre-release review, critical): Dead status is that symptom's own *definition* — its node is Dead by construction while the episode is open, so status-marking it would structurally starve the dead-flap control arm forever, the exact v0.36 inert-learning-loop disease reintroduced by the guard built to protect the arms. A confound is a death *external* to the measured signal; the action-skip path still applies to every kind, dead-flap included. Without that control arm you cannot honestly say an action "helped," because a Z-Wave Plus mesh self-heals via explorer frames on its own (RESEARCH §5; on the reference mesh, light switches that healed unaided are the canonical example, and the "regression-to-the-mean trap" the guards below defend against).

### 9.1 Data shapes

```ts
// One symptom's lifecycle on one node (or mesh-scoped).
interface Episode {
  kind: SymptomKind;
  nodeId: number | null;
  onsetMs: number;
  dwellStartMs?: number;        // dwell start — the first breaching reading (v0.64.6); absent = read as onsetMs − DWELL_MS
  before: WindowMetrics | null; // degraded window captured at onset
  action: { kind: ActionKind; atMs: number; refused: boolean; origin?: 'you' | 'engine' | 'trial'; aliveAtAction?: boolean } | null;  // atMs = the LAUNCH; origin/aliveAtAction since v0.72.0, 'trial' since v0.75.0
  trial?: 'treated' | 'held';   // decided by the refresh trial (v0.75.0): before-window frozen at the decision, files into no arm
  killedAfter?: boolean;          // node went Dead ≤ KILLED_AFTER_MS after an action it was alive for (v0.72.0)
  resolvedMs: number | null;
  after: WindowMetrics | null;  // settled window captured at resolution
  verdict: Verdict | null;
  unprobeable?: boolean;        // node could not be probed at all (sleeping/FLiRS) — unverifiable is structural (v0.38)
  transient?: boolean;          // starved before-window, after met its floor, live span < DWELL_MS + UNDERSAMPLED_AFTER_MS (v0.39; live span since v0.64.6)
  undersampled?: boolean;       // starved before-window though live long enough, or any starved quiet-node closure (v0.41.2; live span and quiet-node rule since v0.64.6)
  confounded?: boolean;         // node died, may have been replaced, or an unattributed remediation ran, mid-episode — credited to neither arm (v0.40)
}

// Every recovery signal over a window of EvidenceSamples, computed kind-agnostically.
interface WindowMetrics {
  samples: number;              // total samples folded
  freshN: number;              // samples that carried a NEW stats event (rssi/rtt/flap denominator)
  // ── timeout family (return-path-degraded, chronic-return-path, quiet-node) ──
  tx: number;                   // Σ dTx (successful commands sent to the node)
  rx: number;                   // Σ dRx
  timeouts: number;             // Σ dTimeout (replies to reply-expecting commands that never came — the reliability signal)
  rate: number | null;          // timeouts / tx, or null when tx < minTx (never a fabricated 0/0)
  // ── other recovery signals ──
  flaps: number;                // Σ dFlaps (Alive↔Dead transitions) — dead-flap recovery
  s2: number;                   // Σ dS2Resync over samples where the log lane WAS listening (v0.26)
  s2Known: number;              // COUNT of those samples — the s2 verdict's own evidence floor
  routeChanges: number;         // Σ dRouteChanges (LWR re-routes) — route-churn recovery
  routeKnown: number;           // COUNT of samples whose route was VISIBLE — the route verdict's evidence floor
  rssiMedian: number | null;    // median of FRESH rssi readings — weak-signal recovery
  rssiN: number;                // COUNT of fresh rssi readings behind rssiMedian (its evidence floor)
  rttMedian: number | null;     // median of RAW round trips recovered from the driver's average (v0.74.3) — rtt-degraded recovery
  rttN: number;                 // COUNT of raw estimates behind rttMedian (its evidence floor)
  rateKbpsMin: number | null;   // worst negotiated PHY rate over FRESH samples — rate-fallback recovery (null = no fresh sample carried a rate)
}

// A DECAYED tally — the learned memory (not raw counts).
interface Tally {
  n: number;                    // decayed episode count
  ok: number;                   // decayed count that resolved `improved`
  bad: number;                  // decayed count that resolved `worse` (v0.44.0)
  lastAt?: number;              // resolve time of the last bump (v0.72.0); absent in older files
}

type Verdict = 'improved' | 'no-change' | 'worse' | 'refused-misdiagnosis' | 'unverifiable';
```

> **rtt is scored on raw round trips (v0.74.3).** zwave-js keeps `rtt` as a running average, updated once per acknowledged transmission (the same event that counts `commandsTX`) as `0.75 × rtt + 0.25 × new`. A window of those averages "recovers" faster the more commands follow a slow one, so a verdict built on them rewarded traffic, and an action that sends many reads would have looked effective for its traffic alone. The ledger now recovers, per sample, the mean raw round trip of the `k = dTx` transmissions since the previous sample: `(rtt − 0.75^k × rtt_prev) / (1 − 0.75^k)`, with `rtt_prev` the average just before the window for its first sample. A sample with no new transmission adds nothing, and an estimate the counters contradict (negative) is dropped. rtt-degraded tallies learned before v0.74.3 were scored on the average and decay out of the control arm with use. `rawRttOf` lives in evidenceStore.ts since v0.78.0 (outcomes.ts re-exports it): the detector reads per-sample readings through `rawRttFrames`, whose chain restarts at a counter reset and skips an unmoved average, while the ledger keeps its v0.74.3 carry rule.

A window carries **every** recovery signal, because a symptom's recovery shows up in a *different* signal depending on its kind (§9.4). The timeout family's signal is **timeouts/tx**, consistent with the load-bearing fact that `commandsDroppedTX` does *not* count RF ACK failures — `timeoutResponse` (a reply-expecting command — a Get, a supervised Set, or a secure send's nonce Get — whose reply never arrived, node stays Alive) is the measurable per-command degradation `WindowMetrics.rate` is computed from. RSSI, RTT, and the negotiated PHY rate are all re-sampled from the driver's cached stats, so they are folded **only from `fresh` samples** — a re-read of the same cached value between stats events is not a new observation. The PHY rate needs one more caveat: zwave-js rewrites it only when a transmit report arrives (§5.7), so a fresh tick with no acknowledged transmission (`dTx` 0 — say, one where only `commandsRX` moved) carries a copied rate, or the rewrite from a send cut short by the node's S0 nonce report or S2 SOS nonce report (RESEARCH §2.2). Unlike the rate run behind the detector (§7.2.4), this recovery metric does not exclude those. Crucially, a *fresh* sample can still carry a **null** rssi/rtt (the no-signal sentinels 125/126/127, or a null rtt), so `freshN` (fresh-sample count) is **not** the count of usable readings; `rssiN`/`rttN` carry the true per-signal observation counts, which is what §9.4's evidence floors gate on. `flaps` is an event-drain count, folded over **all** samples (a flap is concrete whether or not a stats event landed).

`windowMetrics(samples, minTx = 5)` sums `dTx/dRx/dTimeout`, `dFlaps` and `dRouteChanges`, counts the samples whose measurement lane was live (`s2Known`, `routeKnown`), and — under the `fresh` gate — medians `rssi`/`rtt` (tracking `rssiN`/`rttN`) and mins `rateKbps`. Below five commands a per-command timeout rate is not meaningful, so `rate` stays `null` rather than manufacturing a value — a `null` rate downstream forces an `unverifiable` verdict, never a false claim. The same fail-closed rule applies to every other metric: a window with no fresh sample carrying a rate has `rateKbpsMin == null`, and a median backed by fewer than `MIN_OBS` readings is rejected — both → `unverifiable`, never a verdict fabricated from stale or single-sample data.

### 9.2 The episode lifecycle

Episodes are opened and resolved off the same M3 symptom signal, once per engine tick, by `updateEpisodes(symptoms, now)` (zwaveData.ts). The decision logic is extracted into the pure, unit-testable `planEpisodeLifecycle(symptoms, openEpisodes, pending, now, confirmMs)` so the confirmation-window arithmetic can be tested without the driver.

```
updateEpisodes(symptoms, now):
  CONFIRM_MS = 10 * 60_000                        // 10 minutes
  { toOpen, toResolve } = planEpisodeLifecycle(symptoms, oc.openEpisodes(),
                                               this.pendingResolve, now, CONFIRM_MS)
  for s in toOpen:    oc.open(s.nodeId, s.kind, now, degradedWindow(s.nodeId, s.sinceMs, now),
                              { dwellStartMs: s.sinceMs })                            // capture BEFORE
  for r in toResolve: oc.resolve(r.nodeId, r.kind, now, nodeWindow(r.nodeId, now),
                                 { unprobeable, absentSinceMs: r.absentSinceMs })      // capture AFTER
```

Episode key is `${nodeId ?? 'mesh'}:${kind}` — one open episode per key, mirroring the detector lifecycle (`open()` is idempotent: a second `open` on a live key is a no-op).

**Open rule — non-subsumed onset only.** In `planEpisodeLifecycle`, a symptom becomes a `toOpen` candidate only when `s.subsumedBy == null` and no episode is already open for its key. A **subsumed** symptom (one folded under a mesh-wide event) opens *no* episode of its own — its fate belongs to the mesh event, and counting it would pollute the base rate with events that were really one shared cause. A held symptom is live but opens none either: a held `rtt-degraded` reading (`held`, v0.79.1), each key `heldSymptoms` names, and a member's card under an edge cluster held with its head off the roster (`heldUnder`, v0.82.0 review), whose fate belongs to that cluster's episode, held open, as a subsumed card's does (§7.3.1); `updateEpisodes` passes the last two as held. `updateEpisodes` then skips four groups of `toOpen` candidates before calling `oc.open`. `node-down` is skipped (§9.7a). `repeated-frames` is skipped (v0.74.0): it is a 24 h burst count that no per-sample metric can score, and an episode would queue verification reads to the node whose link is failing. `missed-replies` is skipped (v0.82.0): a 24 h count of missed replies that no per-sample metric can score, and an episode would send verification reads to a node whose replies to them go missing. Any node that fails `isPingCandidate` (not known to be listening: a sleeping or FLiRS device, or one whose flags are unknown) is skipped (v0.38.1): no lane may probe it, so its windows can never be filled. Mesh-scoped symptoms still open.

**Resolve rule — the 10-minute confirmation window.** Absence does not resolve an episode immediately; a blink of improvement is not a recovery. The function maintains a mutable `pending: Map<key, firstAbsentMs>`:

```
live = { epKey(s) for every s in symptoms }        // present = live, INCLUDING subsumed
for s in symptoms: pending.delete(epKey(s))         // present again → cancel any pending timer
for ep in openEpisodes:
  if ep.key in live: continue                        // still symptomatic → not resolving
  since = pending.get(ep.key) ?? now
  pending.set(ep.key, since)
  if now - since >= confirmMs and ep.key in arming: continue   // its breach is back, in its dwell → the close waits
  if now - since >= confirmMs:  toResolve += { ...ep, absentSinceMs: since };  pending.delete(ep.key)
```

Five subtleties are load-bearing:

- **`live` includes subsumed symptoms.** A symptom that is present but merely *subsumed* is still `live` and must NOT resolve. Subsumption demotes the recommendation; it is not recovery. Only genuine absence starts the resolution timer.
- **A symptom not judged has not ended (v0.82.0 review).** An open episode whose node is off the roster, or back on it with its interview not finished or its registry load not yet run (§2.3), is passed as held under the rule by which the Log keeps its symptom (§8.8, one predicate in `runEngine`), so a roster blink or the gap of a `replace_failed_node` starts no confirmation window. An edge cluster's is not: its members are judged. One already confirming ended on a judged tick, and its window runs on. The first tick nothing judged it is kept (`unjudgedSince`) until the symptom is live again or the episode closes: a symptom that is absent once it is judged was last seen before the span, so the span counts neither as live time (**The confirmation window is not live time**, below) nor for an action sent during it (§9.3). An id back from a gap as another node object, or possibly one (§2.3 **Device swap**), has its open episodes marked confounded, as a death does, one in its confirmation window included: each began on one device and ends on another, so its end is neither an action's doing nor a self-heal. So is one that opens later on a breach that began before the id was back, or within 30 minutes of it (`noteOtherDevice`, `WEAK_EVENT_LOOKBACK_MS`: the longest window of samples a scored detector reads), since the samples that raised it may be the failed device's; an eviction, a device swap or a home-id change drops those samples and ends that. Three limits: a `rate-fallback` run has no window, so one that begins later than that on the failed device's 100 kbps reading is not marked; when the id became another device's is held in memory only, so an add-on restart ends the rule while the failed device's saved samples are still read, and an episode opened after it is not marked; and the 30 minutes are read on the wall clock, so a clock stepped back after the id came back lengthens them by up to the step, and an episode opened in that time is credited to neither arm (each detector window over the node's samples then also reads those dated after now, the failed device's among them, and so holds them up to the step longer, unless the ring drops them first; `missed-replies` reads half-hours and judges nothing while one is dated after now, §7.2.4). An id the operator removed from the TUI is treated the same from the poll that serves the removal (§2.8 `onNodeRemoved`), though no poll saw it off the roster.
- **A breach already back holds the close (v0.82.1).** A symptom is absent until its breach has lasted the dwell, so a breach that returned in the last minutes of the window was invisible here: the episode closed over it, `improved (no action)` at a reading the detector was already counting, and the raise that followed opened a second episode with a verification burst of its own (up to ten more reads). A close that falls due while the same key is breaching and still in its dwell now waits. Shown, the symptom cancels the timer and the same episode goes on; ended first, the episode closes on that tick, or once a probe still in flight has settled (§9.7). `armingKeys(symptomState, now)` names the keys: begun, not held, not yet seen to last `DWELL_MS`, and judged breaching within the last `DWELL_MS`. A judged tick without the breach deletes its entry and so ends the wait; a tick that could not judge it (under 20 sends in the window, the node off the roster) does not, since the detector keeps the entry over such a tick and matures it from its first `since`. So one breach holds a close for at most 5 minutes while it can be judged, up to 10 where it cannot, and for no longer where the kind's own dwell is (`chronic-return-path`, two days). The window is not started again, and a breach that begins and ends inside it changes nothing. A close that waited is scored as one that waited for a probe is: the after-window keeps its start at five minutes before the nominal close and extends its end (`heldAfterWindow`, §9.7), so what the breach did is in it.
- **The dwell doubles as a settle window.** Waiting 10 minutes of continuous absence means the after-window (`nodeWindow`, last 5 min) is sampled well past the recovery transition, so the "after" metrics reflect the settled state, not the moment of change.
- **The confirmation window is not live time (v0.64.6).** The first-absent tick travels out in each `toResolve` entry as `absentSinceMs`, because `pending` loses it on the resolve tick (an unjudged span the absence ended moves it to the span's first tick, v0.82.0 review), and each episode keeps the symptom's dwell start as `dwellStartMs`. The transient/undersampled split of starved `unverifiable` closures (§11.12) measures the symptom's LIVE span from `dwellStartMs` to `absentSinceMs`. Through v0.64.5 it measured open-to-resolve, which always included these ten minutes.

**The before/after windows.** The after-window comes from `nodeWindow(nodeId, now)`: the last 5 minutes (`WINDOW_MS = 5 * 60_000`) of evidence samples for that node, aggregated through `windowMetrics`. The before-window comes from `degradedWindow(nodeId, sinceMs, now)` (`degradedSpan`, §9.7): from one 5-minute window before the dwell start through to the open tick. A mesh-scoped symptom (`nodeId == null`) has no per-node evidence and yields `null` for both, so the episode can only ever read `unverifiable`, never a fabricated improvement.

### 9.3 The two arms

The ledger keeps two decayed tallies per symptom kind, plus a false-positive counter:

| Structure | Key | Meaning |
|---|---|---|
| `action: Map<string, Tally>` | `${kind}\|${act}` (`aKey`) | Action arm — episodes attributed to a given `(kind, action)` |
| `control: Map<SymptomKind, Tally>` | `kind` | Spontaneous-recovery arm — episodes that resolved with **no** action |
| `fp: Map<SymptomKind, number>` | `kind` | `refused-misdiagnosis` count (detector false positives) — **read by REMEDY from v0.35** via `OutcomeStore.falsePositives(kind)` → `zwaveData.falsePositives` → `DataProvider.falsePositives`; before that it was tallied and shown nowhere, which is a strange gap for an advisory engine, since it is the one number that argues *against* the card it belongs to. Rendered only above zero (`⚠ this detector has been refused as a misdiagnosis N× — weigh the evidence above before acting`): a clean detector says nothing rather than boasting, and a zero on every card trains the operator to stop reading the line. ENGINE's LEARNED shows it as a tally, and since v0.79.9 also for a kind `SCORED_KINDS` omits — today `ghost-suspect`, the one kind `REFUSAL_INDICTS` names — on two rows of its own (`ghost-suspect` / `○ N refused as misdiagnosis`). |

**Populating the action arm.** Every mutating verb flows through the ActionRunner, so the action arm is fed by its structured `onOutcome` hook — operator actions from the type-CONFIRM menu, and (since v0.30) auto-ping's remediation probes, which reuse the same ping verb (§11.12); the sweep and verification probes ride the non-learning `probe` verb (v0.38.1). The wiring is: `createActionRunner.run()` fires `o.onOutcome?.(kind, nodeId, true, undefined, origin, sentAt, aliveAtLaunch)` on success and `o.onOutcome?.(kind, nodeId, false, refusal, origin, sentAt)` on failure (a launch stamp on both since v0.72.0), both only for an action that feeds the ledger (`learn`; the engine's sweep and verification probes, device control and config writes do not) (in `run()`, zwaveActions.ts) → `main()` in `index.ts` routes it to `zwaveData.recordActionOutcome(kind, nodeId, ok, refusal, origin, sentAt, aliveAtLaunch)` → `outcomes.recordAction(...)`. `recordActionOutcome` applies conservative filters *before* the ledger sees it:

- **Mesh-wide actions dropped.** `nodeId == null` (rebuildAll / stopRebuild) is not attributed — it cannot be credited to any one node's episode without confounding.
- **A failure that is not a driver refusal is dropped.** `if (refusal !== 'refused') return;` A transport or WS failure was not "taken", and it indicts nothing.
- **A driver refusal is recorded, scoped to the detectors that asked for the action (v0.43.1).** `run()` classifies each failure while the driver's error is still in hand: only a `removeFailed` whose error `isNotFailedRefusal` recognises as "the node is not failed" is `'refused'`; every other failure is `'transport'`. A refusal goes to `recordAction` with `refused = true` and the kinds `refusalScope(actionKind)` returns — the symptom kinds whose own plan offers that action (`REFUSAL_INDICTS` in planner.ts; today a refused `removeFailed` reaches `ghost-suspect` only). An empty scope records nothing. This is what makes the `refused-misdiagnosis` verdict and the `fp` counter reachable (§9.4). A refusal replaces an earlier unrefused stamp on the episode (v0.79.9): through v0.79.8 first-action-wins dropped it whenever a ping came first: the operator's, or the ladder's, which starts again with the add-on and pings a Dead mains ghost after its dwell. The exact production wording of a refusal has not been observed, so a `removeFailed` failure with a ZW0360 reason the classifier does not recognise is flagged in the log.

Inside `recordAction`, a success is attributed node-scoped, not symptom-scoped — the operator picks an action for a *node*, and any of its active symptoms could be the one it addresses. A refusal passes its scope as `onlyKinds` and reaches only those kinds:

```ts
const prefix = `${nodeId ?? 'mesh'}:`;
for (const [k, ep] of open) {
  if (!k.startsWith(prefix)) continue;                  // every open episode on this node
  if (onlyKinds && !onlyKinds.has(ep.kind)) continue;   // a refusal: only the kinds that asked for the action
  if (skip?.(k)) { ep.confounded = true; continue; }    // …except ones already recovering on their own (confounded, v0.40)
  if (ep.action == null || (refused && !ep.action.refused))               // first action wins; a refusal
    ep.action = { kind: actionKind, atMs, refused };                       // replaces an unrefused stamp (v0.79.9)
}
```

The `skip` predicate is `(key) => absentSince(key) <= sentAt` (v0.72.0; `pendingResolve.has(key)` before) — an episode whose symptom had already gone absent when the action was **launched** (it is in its confirmation window, recovering unaided) is **excluded** from attribution; one that went absent while the action ran may be the action's doing, and is attributed. So is excluded one whose symptom nothing judged when the action was launched, unless it was live again before the action settled (`unjudgedSince`, v0.82.0 review): what ended it was not seen, and the device on the id may be a replacement. An action launched and settled inside the unjudged span confounds the episode even if the symptom is live once judged; one launched before the span is attributed as usual. This is the critical anti-theft guard: an action taken *after* the symptom already cleared must not steal credit for a spontaneous recovery, or the action arm would inflate itself with self-heals. "First action per episode wins" (`ep.action == null`) because a later action cannot be cleanly credited. A refusal claims no credit, so it replaces an unrefused stamp; it reaches only its scope (`ghost-suspect`, whose metric is `none`), so the stamp it replaces scored nothing, and a second refusal keeps the first.

**Folding a resolved episode into an arm** happens in `resolve()`, after `computeVerdict`:

```
verdict = computeVerdict(ep)
if ep.trial != null:                     (nothing; the trial scores it, §11.14)          // NEITHER arm, no tally (v0.75.0)
elif verdict == 'refused-misdiagnosis':  fp[kind] += 1                                   // detector FP, NEITHER arm
elif verdict == 'unverifiable':          unver | unverUnprobe | unverTransient | unverUndersampled [kind] += 1   // NEITHER arm
elif ep.confounded:                      confounded[kind] += 1                           // NEITHER arm (v0.40, widened v0.44.0)
elif ep.action == null:                  control[kind]            = bump(control[kind], verdict)
else:                                    action[kind|act]         = bump(action[kind|act], verdict)
                                         actorArms[kind|act|origin] = bump(actorArms[...], verdict)   // v0.72.0
```

#### Who acted, when an arm last learned, and what died after (v0.72.0)

The action arm was never operator-only: the dead-node ladder's pings feed it too, and a ladder ping is selection, not treatment — it acts only after a dwell, on nodes it chose for being Dead. v0.72.0 records the actor and reads claims from the operator alone:

- **Actor arms.** `recordAction` takes `meta: { origin, aliveAtAction }`, stored on the episode's action (first action wins, as before; a refusal replaces an unrefused stamp, v0.79.9). `resolve()` bumps the pooled `action` map exactly as v0.71.0 did — so a rollback reads the same numbers — and also `actorArms[kind|act|origin]` (`'you'` when no origin is given, so legacy callers keep meaning what they meant), with `actorNodes` for provenance. **`efficacyFor` reads the `|you` arm**; the ladder's is shown on ENGINE (`ladder ping n≈… · shown, never claimed`) and never claimed. Whatever the pooled arm learned before actors were recorded is a separate decayed snapshot (`legacyArms`, with the node count it had then, `legacyNodes`), taken when a pre-v0.72.0 ledger loads and decayed with the pooled arm's own updates; while its weight is ≥ ½ it is shown as its own unclaimed row, `(learned before v0.72.0, all origins: ping n≈…, N nodes — not claimed)`.
- **`lastAt`.** Every bump stamps the tally with the resolve time; ENGINE's ladder rows show it (`last scored 72.0h ago`), so a ladder arm frozen for weeks no longer reads like a live one. Absent in older files. (The operator and control bits do not render it yet.)
- **Dated from the launch.** `atMs` is the action's `sentAt`, success and refusal alike, and an episode whose **breach began after the action was sent** (`dwellStartMs`, not the open tick) is confounded, not credited — otherwise a heal would be credited for repairing a route episode its own route deletion caused.
- **Neither arm when the outcome is unclear (v0.72.0 second review).** The runner's settle carries an effect: `ok`, `none` (the call never left, or the driver refused it) or `maybe` (it reached the driver without reporting success — a heal that returned false, an outcome unknown, a failure after the send). A `maybe` confounds every open episode on the node — and, for an outcome unknown, every episode that opens on it until the reply bound has passed — so a heal that "may have partly changed routes" cannot let its episode close as a spontaneous recovery. And two learned actions whose runs overlapped on one node credit neither: when one replies while another launched on the node ran at any point during it, the node's episodes are confounded rather than handed to whichever replied first — after `Esc`, a quick ping could otherwise take a long heal's credit.
- **Deaths after an action.** `noteDeadAfterAction(node, kind, at)` — called by the data layer wherever it marks a Dead or flapped node's episode confounded — counts, once per episode and at once (so an abandoned episode keeps it), a death within `KILLED_AFTER_MS` (15 min) of an action the node was alive for (`aliveAtAction`, read before the await). Never for `dead-flap`, whose definition is the death; never for the ladder, whose pings target Dead nodes; and never for a death on one of this add-on's own measurement probes (a probe still unanswered inside `ANSWER_GRACE_MS` when the node died). ENGINE shows it as `healNode: Dead ≤15m after ×2`, ranked with a measured regression.
- **Route symptoms after an action.** A route-kind episode (`ROUTE_EFFECT_KINDS`) whose breach began while an action on the same node was running, or within `KILLED_AFTER_MS` after it settled, is counted against that action and actor as possible harm — never credit (`route symptoms opened ≤15m after: healNode (you) ×1`). Judged from the breach start (`dwellStartMs`), not dwell maturity, and only for a node that was Alive at launch: the route churn of the ladder reviving a Dead node is not the ping's harm.
- **Windows open at the launch (v0.72.0 review).** The runner reports every learned verb's launch before the await (`onLaunch`) and its settle after (`onSettled`; an *outcome unknown* settles at its reply bound). The ledger keeps one record per launch per node, opening at the launch and closing `KILLED_AFTER_MS` after the settle; a death or a breach is judged against an action the node was Alive for whose window covers it — one still RUNNING at that moment first (the earliest-launched of those), otherwise the latest-launched — so a death during a twenty-minute heal is the heal's even if a quick ping ran and settled meanwhile, and a later ladder ping to the now-Dead node does not erase the heal's window. A launch that never left the add-on (the settle's effect is `none`: no device, socket not open) opens no window, holds nothing and cannot overlap. While an action runs on a node — or the controller reports a mesh-wide route rebuild — that node's episodes are held open (`planEpisodeLifecycle`'s `holdUntil`), and their confirmation window restarts at the settle: the after-window that scores them is a settled one, not the action's own last minutes, and an after-window check burst sent before an action settled — however quick the action — is sent again in it. A mesh-wide rebuild also confounds every open episode. A symptom is treated as already recovering only if it went absent before the action was sent.
- **Live span.** Every closure is bucketed by how long its symptom was live — from `dwellStartMs` to the first tick it was seen absent, the clock the transient split uses — into `[0,10) [10,30) [30,60) [60,∞)` minutes, split scored (improved / no-change / worse, not confounded) from unscored, in a 30-day ring of daily slots. ENGINE's `live ≥10m: a/b scored since MM-DD` bit is the revisit condition of DESIGN §3.5: only episodes live that long could ever be evidence for an automatic action. It counts episodes, not nodes: one chronically degraded node whose episode re-arms every half hour adds a closure each time — on the reference mesh one node once supplied 8 of 12 new closures; since v0.79.1 an `rtt-degraded` breach on a sweep-only node is held instead (§7.2.4) — which is why the refresh trial (§11.14) caps each node at one trial decision a day in either arm. Since v0.75.1 the ring also keeps the scored ≥ 10 min closures **per node**, and the count moves to its own row — before the first attributed closure too, so the tallies before it cannot crowd it out — that names them in the same breath, in the longest of four forms that fits the width (every form keeps `from k nodes`, so the count is never shown unattributed, and down to the narrowest session width of 60 columns): `live ≥10m: 37/45 scored since 09-12 from 4 nodes (node 23: 22)` — how many nodes, and which: the only one (`from 1 node (node 23)`), or, with several, the one with the most closures when it has two or more. Per-node counts begin with v0.75.1, so until they cover every closure in the window the bit says how many they do cover, and since when — to the minute, from the first closure it attributed (`nodesSince`, persisted per kind), because every counted closure after that one is attributed and a day boundary would not be exact: `… · 5 since 10-12 14:03 from 2 nodes (node 23: 4)`. With no recorded start none is guessed (`… · 5 of them from 2 nodes`). A day from an older ledger file loads without them. Trial closures still count here.

The closure line names the actor and the live span (`improved after healNode (you) live=12m`), prints the confounded tag on an attributed closure too, and adds `(node went Dead ≤15m after the action)` when that was counted. The LOG ring's closure event (kind `symptom`, source `engine`, `worse` at warn; v0.44.0) is `<kind> closed <verdict><qualifier> after <action> (<origin>)` or `… (no action)`, then `(went Dead ≤15m after it)` where counted. Since v0.80.0 the qualifier sits right after the verdict word: an `unverifiable` verdict names its subtype — `: unprobeable`, `: transient` or `: undersampled`, in the ledger's own precedence — and a scored verdict credited to neither arm reads ` (confounded)`. Before, the ring line carried no subtype — it reached the container's stdout line only — so a by-design blink and a fixable evidence gap both read `closed unverifiable (no action)`; and the confounded tag sat at the end of the line, where the 80-column list row cut it. All new ledger fields are optional in `/data/outcomes.json`, which stays `v: 1`; a `reset()` (identity *start fresh*) and `loadJSON` clear every one of them.

### 9.4 The verdict and the statistical-honesty guards

`computeVerdict(ep)` is where the ledger refuses to lie. After the refusal short-circuit and a before/after presence check, it dispatches to the recovery metric that **this symptom's kind actually moves** — because a `weak-signal` fix shows up in RSSI, not in the timeout rate, and scoring every kind by timeouts (the original M5 behaviour, v0.16) meant non-timeout kinds could never register an improvement:

```ts
if (ep.action?.refused) return 'refused-misdiagnosis';
if (!ep.before || !ep.after) return 'unverifiable';
return scoreRecovery(metricOf(ep.kind), ep.before, ep.after, cfg.releaseRate, cfg.minEffect);
```

`metricOf(kind)` maps each kind to the one signal its recovery registers in:

| Metric | Kinds | Recovery signal |
|---|---|---|
| `flap` | `dead-flap` | Alive↔Dead transitions stop |
| `none` | `chatty-device`, `ghost-suspect`, `mesh-interference`, `node-down`, … | mesh-scoped kinds (`mesh-interference`, `controller-degraded`, `edge-cluster`) have no per-node window; `chatty-device` and `ghost-suspect` are per-node, but no signal's movement means recovery; `node-down` for a structural reason (§9.7a) → always `unverifiable`; an episode of such a kind books no verification burst (§9.7, v0.82.0) |
| `rate` | `rate-fallback` | negotiated PHY rate climbs back to ≥ 100k |
| `route` | `route-churn` | LWR re-routes subside, **and a route stayed visible** (`routeKnown`) |
| `rssi` | `weak-signal` | signal strength rises ≥ 4 dB |
| `rtt` | `rtt-degraded` | round-trip time drops ≥ 25% AND ≥ 20 ms |
| `s2` | `s2-desync` | SPAN resyncs subside, **and the log lane was listening** (`s2Known`) |
| `timeout` | `return-path-degraded`, `chronic-return-path`, `quiet-node` | reply-timeout rate falls |

Two of these carry a **second** floor beyond "did the count fall", because for both the measurement itself can switch off. `s2Known` counts samples where the driver-WS log lane was actually listening; `routeKnown` counts samples where a route was actually on record. Without them, a lane that stopped listening or a node whose `lwr` went dark produces a clean run of zeros and scores as a cure the remedy never earned. Absence of evidence is not evidence of recovery — the same rule that makes `dS2Resync` nullable rather than zero.

`scoreRecovery` holds one branch per metric, and **every branch keeps the same honesty contract**: an evidence-poor or incomparable before/after pair is `unverifiable` (never a fabricated win), a genuine regression is `worse`, and "improvement" always requires a threshold crossing plus a minimum effect size — never a raw count nudging in the right direction.

The tuning constants (all defaults; overridable via `OutcomeStoreOptions`, but the add-on wires only `path` + `log`, so in production these are effectively fixed):

```ts
const DEFAULTS = { releaseRate: 0.075, minEffect: 0.05, minEpisodes: 4, decay: 0.03 };
const MIN_WINDOW_TX = 5;   // timeout metric: both windows must carry ≥5 commands
const TRAFFIC_FACTOR = 3;  // timeout metric: before/after tx must be within 3× of each other
const WORSE_FACTOR = 1.5;  // timeout & rtt: a value that grew past 1.5× the before is a regression
const MIN_OBS = 3;         // rssi/rtt: both medians need ≥3 fresh READINGS (rssiN/rttN), not just fresh samples
const MIN_LIVE = 3;        // flap: the AFTER window needs ≥3 fresh samples proving the node is alive & talking
const RSSI_MIN_GAIN = 4;   // dB gain (or drop) that counts as an rssi improvement (or regression)
const RTT_DROP_FRAC = 0.25; const RTT_MIN_DROP_MS = 20; // rtt improvement needs BOTH
```

Each guard corresponds to a specific way a naïve counter would fool itself:

- **"Success" needs a threshold crossing AND a minimum effect size** — per metric. On the timeout metric, `improved` requires both `after.rate <= releaseRate` (0.075 — mirroring the symptom detectors' release threshold so "resolved" means the same thing here as to the symptom engine) **and** an absolute rate drop `before.rate − after.rate >= minEffect` (0.05). The rtt metric mirrors this with a *fractional* ≥25% drop **and** an absolute ≥20 ms drop (so a 12 ms→9 ms window is not a "win"); the rssi metric needs a ≥4 dB gain; the rate metric needs an actual climb back across the 100k line. A signal merely nudging in the right direction without clearing the bar is `no-change`, not success.

- **Evidence, or it's unverifiable — and each metric gates on evidence of ITS OWN signal.** This is the load-bearing subtlety: `freshN` (fresh-sample count) is **not** a valid evidence floor for rssi/rtt, because a fresh sample routinely carries a null rssi/rtt (the no-signal sentinels), so a median built from a single reading could pass a `freshN ≥ 3` gate. Each branch therefore gates on its own denominator:
    - **timeout** — `comparable(a, b)` gates on TX only: both windows carry ≥ `MIN_WINDOW_TX` (5) commands and are within `TRAFFIC_FACTOR` (3×) of each other. A mesh that went quiet can fake improvement in either direction, because the denominator of a per-command rate collapsing is not a recovery. RX is deliberately **not** gated (a SET-only node legitimately has near-zero unsolicited RX).
    - **rssi / rtt** — both windows need ≥ `MIN_OBS` (3) actual **readings** (`rssiN`/`rttN`), not merely 3 fresh samples. A median backed by fewer readings is `unverifiable`.
    - **rate** — `rateKbpsMin` is folded from **fresh** samples only, so a fully quiet after-window (all stale carry-forwards) is `null` → `unverifiable`. A non-null value is not necessarily a *reading* in the §5.7/§7.2.4 sense, though: a fresh sample with no acknowledged transmission (`dTx` 0) still carries the driver's cached route rate, so an after-window whose fresh samples are all RX-only is scored on the last transmitted — possibly pre-fix — rate, and the rewrite from a send cut short by the node's S0 nonce report or S2 SOS nonce report (RESEARCH §2.2) can score `improved`. This metric does not apply the rate run's reading rule (`fresh && dTx > 0`).
    - **flap** — flaps are concrete event drains (fresh-independent), so the *before* window needs only prior flapping (`flaps ≥ 1`), **not** a fresh-sample floor a mostly-Dead flapping node rarely meets. The *after* window must instead prove liveness (≥ `MIN_LIVE` fresh samples), so a node that simply went hard-dead — `after.flaps === 0` only because it stopped transitioning — is `unverifiable`, not a fabricated recovery.

- **Regression detection is per-metric too.** Timeout: after-rate past `WORSE_FACTOR` (1.5×) the before *and* still above release → `worse`. RTT: after-median ≥ 1.5× the before → `worse`. RSSI: a ≥4 dB *drop* → `worse`. Flap: *more* flaps after than before → `worse`. Rate: any drop below the before-rate → `worse`. The action (or the interval) made things worse, not neutral.

- **`refused-misdiagnosis` is keyed to the symptom, and auto-detected since v0.43.1.** A driver refusal (e.g. `remove_failed_node` on a node that actually responds) refutes the *diagnosis*, so it bumps that detector's false-positive tally (`fp`) and NEVER counts as action efficacy. Until v0.43.1 it was present in the model but never detected, for two reasons that are now both handled (§9.3): the operator-action hook could not distinguish a genuine driver refusal from a transient WS/connectivity error — `run()` now classifies the failure on the driver's own error, and only `removeFailed` can be refused — and a node-scoped stamp would wrongly mark non-ghost symptoms — the refusal now reaches only the kinds `refusalScope(action)` returns.

- **Per-episode exponential decay.** `bump` discounts all prior history by `keep = 1 − decay = 0.97` on every new episode before adding the new one:

  ```ts
  bump(t, verdict, at) = { n: t.n * 0.97 + 1, ok: t.ok * 0.97 + (verdict === 'improved' ? 1 : 0), bad: t.bad * 0.97 + (verdict === 'worse' ? 1 : 0), lastAt: at }
  ```

  Old episodes fade (effective memory ≈ 1/decay ≈ 33 episodes), so a mesh that changed physically eventually forgets stale efficacy. `n`, `ok` and `bad` are floating decayed counts, which is why `Tally` is not an integer pair.

`unverifiable` episodes contribute to **neither** arm — an explicit, honest "we couldn't tell," not a silent zero.

### 9.5 What the planner asks, and what Remedy renders

The learned numbers surface through `efficacyFor(kind, action)`, which returns the `Efficacy` shape (types.ts):

```ts
interface Efficacy {
  expectedEfficacy: number | null; // P(improved | action), but NULL until it beats the control arm
  n: number;                       // decayed episode count backing the estimate
  baseRate: number | null;         // the kind's spontaneous-recovery rate (control arm), for context
  nodes: number;                   // DISTINCT nodes that fed this arm (0 = unknown)
  ready: boolean;                  // n ≥ minEpisodes — "learning" vs "learned: not distinguishable"
  lowerBound: number | null;       // Wilson 95% lower bound on ok/n — what must clear the bar (v0.43.1)
  bar: number | null;              // baseRate + minEffect; null until ready or with no measured control arm (v0.43.1)
  minN: number;                    // the readiness threshold, carried on the value (v0.44.0)
  harmed: number;                  // decayed count this action left measurably worse (v0.44.0)
  baseHarmed: number;              // the control arm's own worse count (v0.44.0)
  baseN: number;                   // the control arm's decayed n
  baseNodes: number;               // distinct nodes behind the control arm
}
```

> **Provenance (v0.36.5).** The arms are marginal by design (§9.8), so a single
> pathological device can saturate one — observed within hours of the ledger
> first working: one flapping node produced six `no-change` episodes and pushed
> the fleet-wide `(rtt-degraded, ping)` arm past `minEpisodes` on its own. The
> statistics were honest and the provenance was invisible: `n=6` reads as six
> nodes agreeing when it was one node repeating. `nodes` is the count of
> distinct node ids that fed the arm — cumulative and deliberately **not**
> decayed, because it answers "how broad is this evidence", which does not
> narrow with age the way a rate does. REMEDY rendered it inline
> (`n=6 · 1 node`), and a ledger written before this was tracked reported `0`,
> which rendered as **nothing** rather than as a fabricated "0 nodes". Since
> v0.43.1 REMEDY writes the weight with one decimal (`n≈5.6 · 1 node` for
> those six closures) and renders `0` as `· sources not recorded`, as ENGINE
> does (§8.8). Mesh-scoped episodes contribute no node — enforced by the
> type system, since the guard narrows `nodeId` from `number | null` for the
> set insert.

> **`beatsSelfHealing` removed in v0.35.** The shape used to carry a boolean
> alongside `expectedEfficacy`. It was `expectedEfficacy != null` **by
> construction** — the producer set both from the same `beats` expression — so
> it was two fields encoding one fact, read by nothing but its own tests, and
> one refactor away from disagreeing with itself about whether an action works.
> `expectedEfficacy != null` is now the single source of truth.

The computation encodes two more honesty rules:

```ts
efficacyFor(kind, act):
  base = baseRate(kind)                 // control ok/n, or null if control.n < minEpisodes (4)
  t = actorArms[kind|act|you];  n = t?.n ?? 0;  ok = t?.ok ?? 0   // the OPERATOR's arm since v0.72.0
  if (n < minEpisodes) return { expectedEfficacy: null, n, baseRate: base, ready: false }
  rate  = ok / n
  beats = base != null && wilsonLower(ok, n) >= base + minEffect   // the Wilson lower bound, not the point estimate (v0.26); cannot beat an UNMEASURED base rate
  return { expectedEfficacy: beats ? rate : null, n, baseRate: base, ready: true }
```

- **A control arm above ~0.847 makes its action arm permanently uncreditable — documented, not silently absorbed (v0.40.2).** `bump` decays as `n = n·(1−decay) + 1`, so `n` has a fixed point at `1/decay` = 33.3 and is *capped*. `wilsonLower(n, n)` at that cap is 0.8967, while the gate demands `>= base + minEffect`. So for a PERFECT action arm at any n, credit is impossible once the control base exceeds 0.8967 − 0.05 ≈ **0.847**. This is the same structural argument the code already makes for `node-down` (§9.7a), generalized: a kind that mostly self-heals can never have an action credited, however well the action works. Every control closure observed to date is `improved`, so this is a live constraint, not a hypothetical. It is recorded here rather than papered over — changing the gate is a statistics decision, not a bug fix.
- **`baseRate(kind)` returns `null` until the control arm itself has n ≥ `minEpisodes` (4).** You cannot out-perform a base rate you have not measured, so `beats` requires `base != null`. An action with plenty of attempts but no measured control arm is `ready: true` yet `expectedEfficacy: null` — the planner then says exactly "not distinguishable," never "helped."
- **`expectedEfficacy` stays null until the action beats the control arm** by the minimum effect size (`wilsonLower(ok, n) >= base + 0.05` — the bound, not the point estimate `rate`), not merely until minimum-attempts. Note `minEffect` (0.05) does double duty: an *absolute per-command-rate drop* in `computeVerdict`, and a *proportion-of-episodes margin* in `efficacyFor` — different quantities, same conservative constant.

**Planner integration** (`planner.ts`, `planFor`): efficacy is attached only to *executable* candidates — `if (c.action != null) c.efficacy = ctx.efficacyFor(symptom.kind, c.action)`. Physical guidance (no action) gets nothing to score. Critically, this is **purely additive this milestone — recommendation ORDER is unchanged**; efficacy is *shown, not yet used to rank*. A route-rebuild candidate is never a runnable recommendation regardless (it cannot fix a physical link, deletes manual priority routes, and throws on Long-Range nodes), so its note (from v0.35) always renders in the blocked voice — a disagreement or a confirmation, never a green "helped".

**Remedy screen** (`telnet/screens/remedy.ts`, `efficacyNote`) renders the note on **every candidate with an action**, blocked or not (v0.35; before that, runnable only) — a blocked or anti-pattern row reports the measurement in the blocked voice (§8.8) and never carries a green "✓ helped…" that contradicts the advice. The runnable voice:

```
!e                         → (nothing)
!e.ready                   → grey  "≈ still learning this action (n≈2.0 of 4) — 40% self-heal"   // "— self-heal not yet measured" with no control rate (v0.80.0); (nothing) only at n = 0 with none
e.expectedEfficacy != null → green "✓ helped 82% (n≈6.4 · 7 nodes) vs 40% self-heal"         // yellow when blocked ("⚠ ledger measured 82% here …") or a harm finding is appended
harm gate cleared (ready)  → yellow "⚠ made it WORSE in 60% of n≈6.4 · 3 nodes — leaving it alone: 10% worse"
otherwise (ready)          → grey  "≈ n≈8.0 · 3 nodes: not distinguishable from self-healing"
```

The `vs Y% self-heal` clause is appended only when `baseRate != null`, and `n` is printed right after the headline percent so the trust signal survives truncation at the 60-column floor.

The full read path each frame: Remedy `symptomBlock` → `planFor(sym, node, { writeActions, efficacyFor })` → `ctx.efficacyFor` → `DataProvider.efficacyFor` → `zwaveData.efficacyFor` (returns `null` when the ledger is off) → `outcomes.efficacyFor` → `Efficacy` → `efficacyNote`.

### 9.6 Persistence, reset, and edge guards

**Persistence.** The store persists to `OUTCOMES_PATH` (`outcomesPath` in config.ts, exported as `/data/outcomes.json`; absent → in-memory only). `save()` is atomic (write `${path}.tmp`, then `renameSync`); `load()` is a no-op if the path is unset/missing and swallows corrupt JSON ("starting fresh"). It is loaded once at startup (`this.outcomes?.load()`), flushed by a 5-minute `setInterval` (`.unref()`'d so it never holds the event loop open), and flushed again on shutdown. The store is only constructed when baselines exist (`this.baselines ? createOutcomeStore(...) : null`) — no baselines, no outcome learning.

`toJSON` writes `{ v: 1, homeId, control, action, fp, unver, unverUnprobe, splitRule, unverTransient, unverUndersampled, confounded, armNodes, controlNodes, actorArms, actorNodes, killedAfter, routeAfter, liveSpan, legacyArms, legacyNodes }` (the last seven since v0.72.0; `loadJSON` parses them last and entry by entry, so one malformed entry drops only itself). Every key is written on every save (`homeId` as `null` when no controller id is bound or loaded; see the Mesh Identity chapter, v0.64.0). Everything but `v`, `control`, `action` and `fp` was added later at the same `v: 1`, and on load every key after `v` is optional: an older file without one starts that structure empty. **Open episodes are deliberately NOT persisted** — an episode spanning a restart lost its before-window's continuity and cannot yield an honest verdict, so it re-opens fresh when the symptom is re-detected. `loadJSON` refuses any payload whose `v !== 1`, runs every `control`/`action` tally through `validTally` (finite, `n >= 0`, `ok >= 0`, `ok <= n + 1e-9`, and — when present — `0 <= bad <= n` with `ok + bad <= n`) before admitting it, and admits only finite, non-negative values into the count maps.

**The split marker (v0.64.6).** `splitRule` is always written as `'live-span'` (optional on load; `v` stays 1). `loadJSON` restores `unverTransient`/`unverUndersampled` only from a ledger carrying it. An older ledger split them on open-to-resolve time, which filed every brief episode as `undersampled`, and closed episodes are not kept to re-split them, so both restart at 0. When a non-zero tally was discarded, the store also logs the discarded totals, marks itself dirty so the marker reaches disk, and hands a one-shot notice (`takeLoadNotice()`) that `zwaveData` pushes into the Log ring as an `engine` event — after the start-up load, and after an identity keep or resume, which reload the ledger. An older ledger with nothing to discard loads silently, and its marker is written by the next save something else triggers. Both tallies are display-only; no arm, planner or alarm reads them.

**Network-identity change.** The learned arms belong to one physical mesh. Since v0.64.0, a controller `home_id` that differs from the ledger's tag, or a returning stick that has an archive, makes `bindHomeId` park the store. Memory (open episodes and both arms) is wiped. Saves are latched off, so the file on disk is left untouched. Nothing is archived or deleted until the operator answers Keep / Resume / Start fresh (§11.13). The identity-change branch in `zwaveData` still calls `reset(); save()` and clears `pendingResolve`, but that `save()` is a no-op while the store is parked. It also drops every verification probe owed (v0.82.0 review): each burst served one of the old network's episodes or its refresh-trial decision, both discarded there, and each confirmation asked about one of its round trips. Through 0.81.0 only the confirmations went: a burst still owed was sent to the new network's node on the same id, or, with no node on that id, stayed counted in ENGINE's verify-owed until the runner handed it out unsent. Answering **Start fresh** discards the episodes opened while the question waited, and once the ledger has reset them their `pendingResolve` timers and every burst still owed go too, whether or not the baselines and the history store accept the answer; an owed rtt-degraded confirmation, which serves no episode, stays. Through 0.81.0 all of it was kept: an open burst under way was sent in full, an episode confirming its end when the answer came was still sent its confirmation burst, and its timer stayed. Keep and Resume leave those episodes open, and so does a Start fresh the ledger refuses (its archive cannot be written, §11.13), so what they are owed stays.

**Node departure.** When a node leaves the roster, or its own device changes in Home Assistant at a registry load (§2.3, v0.79.5), any open episodes for it are `abandon()`ed (dropped without a verdict) and their `pendingResolve` timers deleted — the after-window would be empty or another device's, and a node-id reuse must start clean. The verification probes it still owes go with them (v0.82.0 review): through 0.81.0 the burst outlived the eviction, so `verifyOwedFor` still read 5 after `node N left the network` and the probes went to whatever device next used the id.

**Option hygiene.** `clean()` strips `undefined` keys (and `log`) from the options before the `{ ...DEFAULTS, ...clean(opts) }` spread, so an explicitly-passed `undefined` can never clobber a default with `undefined`.

### 9.7a Why auto-ping's own efficacy is NOT measured (v0.37)

> Since v0.72.0 the ladder's pings are booked to their own actor arm (§9.3) and shown, never claimed; the only path by which any verb could be admitted to run automatically is the pre-registered randomized protocol in DESIGN §3.5.

`node-down` (§7.2.3) surfaces the ordinary outage — a node the driver has marked
Dead past a dwell — which until v0.37 produced **no symptom at all**: `dead-flap`
needs three Alive↔Dead transitions, and a node that dies, gets probed and comes
back produces one or two. Outages were invisible on REMEDY entirely.

It deliberately **opens no M5 episode**, and the reason is worth recording
because the obvious design fails in two independent ways.

The first is arithmetic. An episode closes only when its symptom goes absent,
and `node-down` is absent exactly when the node stops being Dead — so every
closure is a recovery. Both arms saturate at `ok === n`, `baseRate` pins at
**1.0**, and the Wilson gate requires `wilsonLower(ok, n) >= base + minEffect`
= **1.05**, which `wilsonLower(n, n)` approaches from below and never reaches at
any n (0.839 at n=20, 0.996 at n=1000). An arm that cannot credit the action at
any sample size is not a measurement.

The second survives fixing the first. Auto-ping is applied **non-randomly**: it
probes only outages that already survived its dwell. A control arm would fill
with fast self-heals and the action arm with the hard cases, so any difference
between them would measure selection, not efficacy.

So the honest position is that this ledger cannot measure auto-ping's
remediation efficacy, and `metricOf('node-down')` returns `none` rather than
manufacturing a statistic that reads like evidence. The **liveness sweep**
(§11.12) measures the thing that *is* soundly measurable — of the nodes the
sweep asked, how many answered — because there the question is descriptive
and the sample is uniform.

### 9.7 Evidence starvation, and the verification probes (v0.36)

The ledger's floors are sound and the detector's are sound, and between them lay a gap that made the whole loop inert on a real mesh. A 39-hour post-deploy audit of v0.35 found **16 of 16 closed episodes scored `unverifiable`**, feeding neither arm, with the persisted ledger holding one control kind and zero action arms after months of operation.

The cause is an asymmetry, not a bad constant:

| | evidence required |
|---|---|
| **Detector** (`symptoms.ts`, `latestFresh`) | **one** fresh reading (rtt-degraded: two raw round trips since v0.78.0, or one where no confirmation can reach the node) |
| **Verifier** (`outcomes.ts`, `MIN_OBS`) | **three** fresh readings in *each* of two 5-minute windows |

A detector is allowed to fire on evidence the verifier is forbidden to accept. On a quiet node the only traffic is the add-on's own liveness probe at `staleMs` (120 min by default), so the arithmetic is roughly 72× short and the verdict is settled before the episode opens — the system's own probe cadence guarantees the evidence poverty its verifier then fails closed on.

**Three changes close it, none of which lowers a floor.**

1. **The before-window spans the breach** (`degradedSpan`). A symptom surfaces at dwell maturity and the dwell equals the lookback, so a trailing window opened at emission began exactly where the firing observation ended — the reading that proved the node degraded was excluded from the evidence for its own episode. The window now runs from one lookback *before* the breach through to emission. Every sample in that span belongs to the same live symptom, so this adds no other state.
2. **Verification probes** at the two moments a verdict depends on: when an episode opens (while the symptom is live, filling the degraded window) and — timed by `confirmBurstDue` — once the confirmation window has aged to `CONFIRM_MS - WINDOW_MS`, which is the moment the after-window opens. That timing is load-bearing and was got wrong first: v0.36.0 probed the instant the symptom cleared, so all three readings were ~8 minutes old when `resolve` cut a trailing 5-minute after-window and every one had aged out of the window it existed to fill. Node 55 closed `unverifiable` with four answered probes sitting just outside the frame (fixed v0.36.3). Widening the after-window instead would have been the wrong repair: the confirm dwell exists so that window settles past the recovery transition, and stretching it back would re-admit exactly the unsettled readings the dwell excludes. `VERIFY_BURST` is 5 at a **60 s** effective spacing (`VERIFY_SPACING_MS` 30 s, below the tick, so the tick is the limiter), and up to `VERIFY_MAX_PER_TICK` = 4 nodes are released per tick. Two arithmetic facts govern all three numbers, and both were missed on the first two attempts:

> **A burst must SPAN less than the window it fills.** 5 probes at the original 120 s effective spacing (70 s requested, rounding up to the next 60 s tick) span 480 s against a 300 s window, so probes 1–2 age out before 4–5 arrive and the window never holds more than two or three readings — adding probes lengthened the stream without ever filling the window. At 60 s the same burst spans 240 s and fits, with two readings spare over the floor of 3. The count was checked against `MIN_OBS` twice; the span against `WINDOW_MS` neither time.

> **The window is not cut before its last probe settles (v0.75.3).** A confirmation burst's fifth read can go out about a second before the window ends: its TX is ACKed into the evidence at once, but a missing reply — a timeout — reaches the counters seconds later and the evidence only at the next sample. Resolving on time alone scored that timed-out read as 0 of 5 (node 57, 10-11: `tmo=0.0%` while the read timed out 0.58 s after the verdict). `planEpisodeLifecycle` takes a `settleAt` per node — the latest measurement probe's send plus `PROBE_SETTLE_MS` (30 s, or two evidence samples if slower) — and closes an episode only once it has passed, waiting at most `EPISODE_SETTLE_CAP_MS` (2 min) beyond the window, or beyond the last tick a breach already back held the close (§9.2, v0.82.1), so a node probed without pause cannot hold its episode open. A close that waited keeps the after-window's **start** at five minutes before the nominal close and extends only its end (`heldAfterWindow`); a trailing five minutes from the later close dropped the burst's first read at slow evidence cadences (a 60 s `route_poll_interval` holds the close about two minutes), leaving four sends under the five-send floor. A close that did not wait is scored on the trailing window as before.

> **A burst must also START promptly.** Releasing one node per tick is FIFO, so each burst stays contiguous — but node B's burst does not begin until node A's five probes finish, five minutes later. A confirmation burst is timed to land in one specific window; starting it late puts every probe past the edge. Tight but late is exactly as useless as spread out.

The verifier's floor of 3 **plus margin** (v0.37.2; it was exactly 3, and production showed that choosing exactly the floor leaves no room for the ordinary: three readings must all land, be sampled, and carry a non-null RTT inside one 300 s window, from a burst already spanning ~240 s at the tick-rounded spacing, so one lost probe — ~2 % of NoOp probes in that sample — fails the verdict closed) — spaced at the 60 s effective spacing stated above so each is a separate observation rather than three packets carrying one reading's worth of information. Requests **top up**, never stack: a symptom that flaps ten times still owes one burst. They are drained through `drainVerifyRequests` — which returns `{ id, first }` (and `confirm: true` for an rtt-degraded confirmation, v0.78.0; bursts are handed out ahead of confirmations within `VERIFY_MAX_PER_TICK`, because a burst's probes are timed to land inside a window, while a confirmation can wait out the rest of its round trip's 10-minute lookback), `first` read off the queue's own budget bookkeeping so the log's `burst start` label is ground truth rather than a clock heuristic (v0.38.2; two generations of time threshold each mislabeled a boundary in an audit: a per-node gap conflated inter-burst pauses with stretched bursts, then a 4-minute cutoff stamped `+180s` on a genuine boundary whenever a symptom cleared mid-burst and shortened the open→confirm pause below it) — and cleared by `decideAutoPings`, so they pass the **same** gate ladder as every other autonomous write — master switch, boot window, rebuild, controller RF off (v0.65.0), missing capability data, storm, an operator's one-node rebuild or removal (`operator-action`, v0.72.0) and the autonomy pause (`paused`, v0.72.0; `requestVerification` refuses new requests while paused, and books nothing when no auto-ping runner exists — v0.79.9: only the runner drains the queue, so with auto-ping or write actions off a burst booked at every episode open would never be sent, and REMEDY and DETAIL would call it owed); a node inside its post-kill hold has its burst left owed (v0.71.0) — and a Dead node is never verification-probed, because the remediation path owns it with its own dwell, backoff and attempt budget. **Its probes are held, not spent (v0.82.0 review).** `decideAutoPings` hands the queue `notProbed`, its reason for not probing a node at all on that tick (`it reads Dead`, `it is off the roster`, `it is not an auto-ping candidate`, `it is not ready`), and `drainVerifyRequests` leaves that node's probes owed, as it leaves a held node's. Through v0.81.0 a Dead node's probes were handed out one a tick and dropped by the candidate filter, so a burst booked while its node read Dead (both bursts of a `dead-flap` on a node that stayed Dead) was gone in five ticks with no probe sent, while REMEDY's `○ N verification probes still owed — the score is pending, not absent` counted down with none sent; and a one-tick roster blink cost a burst one of its five, handed out at the tick its node was missing. A node that reads not ready is not verification-probed either. The node a `replace_failed_node` adds on the failed node's id is a new node object, not ready until its interview completes (zwave-js `mixins/20_Status.ts`), and the registry load that drops the failed device's owed probes runs at its ready reading (§2.3), so through v0.81.0 the replacement was sent what remained of the failed device's burst while it was interviewed; any node that reads not ready waits the same way, whatever the cause. A node that can be probed again is sent what it still owes, at the tick cadence, labelled from where the burst stopped; an open burst held while its symptom was live goes in full even if the symptom has gone absent meanwhile, as an Alive node's open burst runs on past its symptom's absence. Held probes not sent are withdrawn unsent at whichever comes first. One is the close of the node's last open episode (`updateEpisodes`): nothing the burst was booked for can use it then. A burst the refresh trial's open decision on the node may still measure is kept then (the span below bounds it), as is one not held at the close (no drain has found the node unprobeable since it was booked or last found it probeable: one being sent finishes as before); a held confirmation is left to the detector (below). The other is the first drain at least `VERIFY_HELD_MS` (10 min) after the span began. The span counts from the first drain in a row that found the node unprobeable; a drain that finds it probeable, whether or not a probe goes, and a fresh booking each start it again. A gated tick reads no queue, so held probes outlast a gate, and go if the node can be probed when it opens. Ten minutes is the confirmation window, and outlasts the window a confirmation burst is booked for: it is booked five minutes into the confirmation window, and its episode closes at that window's end, or up to `EPISODE_SETTLE_CAP_MS` later while a probe settles; a close that a breach already back holds (§9.2, v0.82.1) can fall past the span. An open burst's degraded window stays open while the symptom is live, but an episode whose node reads Dead is confounded (§9.3), except a `dead-flap` episode, whose before-window is its flaps, which no probe adds to. Each withdrawal is one info line to the event ring and the add-on log: `auto-ping: node N burst withdrawn unsent — K verification probes owed, none sent in Mm; <reason>`, where the reason is `its last open episode closed` or the node's state at the drain that found the span out (nothing about earlier in the span), and M is the minutes since the first held drain, rounded to the nearest. The verb comes before the counts so the Log list row keeps it at 80 columns. A held rtt-degraded confirmation normally ends first, silently, when the detector stops asking for it (§7.2.4): a node that sends no newer frame has its round trip leave the 10-minute lookback no later than the span ends. One still asked for then is withdrawn with `auto-ping: node N confirmation withdrawn unsent — rtt-degraded probe not sent in Mm; <reason>`, and leaves no cooldown. A held probe is never planned or stamped (`noteMeasurementPlanned`, `noteMeasurementProbe`), so the settle guard does not wait for it. Until it goes, a held burst counts in ENGINE's `verify-owed` (nodes owed, of any kind; like that whole row, as of auto-ping's last pass, so one withdrawn or dropped since is still counted until the next; a gated pass reads no queue, and the row then shows `—` for it and for `sweep-due`), and DETAIL and REMEDY call its probes held rather than the score pending: REMEDY reads `○ N verification probes held, not sent — the verification lane is not probing this node`, `… — the lane is not probing this node` at 80 columns and `○ N verification probes held, not sent` at 60, and DETAIL `N verification probes held, not sent`, with the reason where it fits whole. A held confirmation is counted by ENGINE alone, as an owed one is. The post-kill hold alone is not bounded by the span (it ends 15 minutes after the revival), and its probes are not called held. An eviction, a device swap or a home-id change drops the node's owed probes at once, held or not, with no withdrawal line; a home-id change drops every node's, bursts too (through v0.81.0 only confirmations, so a burst could reach the new network's node on the id). A roster blink shorter than the departure dwell keeps them. Neither burst is booked for an episode of a kind whose recovery metric is `none` (`ghost-suspect`, `chatty-device`, `edge-cluster`; v0.82.0, `requestEpisodeBurst`): no reading can score such an episode (it closes `unverifiable`, or `refused-misdiagnosis` after a refused removal, §9.4), so its probes could score nothing. They went to the head repeater an edge cluster's members degrade through, or to a node already flooding the mesh; a `ghost-suspect`'s open burst, booked while its node was Dead, was handed out and never sent. Through v0.81.0, with auto-ping running, each such episode on a listening node booked five probes at its open and five more once its symptom went absent. Nor does such an episode's open change what its node already owes: through v0.81.0 it topped a scored burst under way back up to five, so that burst's next probe was logged `burst start` again, and it turned an owed rtt-degraded confirmation into a five-probe burst. The episode itself still opens and closes, so a refused removal of a `ghost-suspect` is still recorded against it as `refused-misdiagnosis` (§9.4) and its closure still reaches the unscored tally below.
3. **`refineBefore`** folds the newly-probed evidence into the open episode's before-window each tick *while the symptom is still live*. Only a window with strictly more fresh samples replaces it — gated on `freshN`, not on the `rssiN`/`rttN` readings, so the replacement can carry fewer usable readings — and never on a scored episode or a refresh-trial episode (its before-window is frozen at the trial's decision, §11.14). The live-ness gate is load-bearing: an episode inside its confirmation window has already recovered, and folding those readings into `before` would quietly compare the node against itself healthy.

**A third request type: the rtt-degraded confirmation (v0.78.0).** Besides the open burst and the confirmation burst, the detector can ask for **one** probe to a node whose RTT average breaches on a single slow round trip (§7.2.4). It is the same queue: `requestVerification(id, 1)` writes an owed entry with `left: 1` and a `confirm` flag. A burst asked for while it is owed rewrites the entry to a full burst without the flag, so the burst absorbs it; a confirmation is never written over an owed burst. It is withdrawn unsent once the detector stops asking, and its cooldown is stamped only when it is handed out, with the time of the round trip it was asked about, so one withdrawn, absorbed or cleared unsent leaves none behind and one handed out late does not outlast that round trip. It opens no episode and drains after any burst owed on the same tick: a burst's probes are timed to the window they fill, while a confirmation can wait out the rest of its round trip's 10-minute lookback (bursts filling every slot for all of it withdraw it unsent). It is excluded from `verifyOwedFor` — DETAIL and REMEDY never call it episode evidence owed — while `verifyOwedCount`, the fleet number in the probe line, counts it.

**And the silence is now legible.** `OutcomeStore.unverifiable(kind)` counts the closures the ledger could not score that are not filed as unprobeable, transient or undersampled — those three have their own counters (`unverifiableUnprobeable`, `unverifiableTransient`, `unverifiableUndersampled`) and their own REMEDY rows, and a refresh-trial closure is in none of them — and REMEDY renders it per card (`○ N past episodes of this kind could not be scored — too few readings to judge recovery`). A kind whose recovery metric is `none` lands in that counter whatever its readings, since its evidence floor is never met, so its card names the cause instead: `○ N past episodes of this kind closed unscored — the kind has no recovery metric; by design, not a gap` (v0.82.0). With no auto-ping runner a card of a kind with a recovery metric says so instead of naming probes owed (v0.79.9): `○ auto-ping is off — no verification probes are sent; any score must come from the node’s other traffic` (shorter whole forms at 60 and 40 columns). Each kind's evidence floor counts readings of its own signal from any traffic, not only probe replies, so an episode of a kind with a recovery metric can still be scored; the card says no probe is sent, not that no score can come. A card of a kind whose metric is `none` (`ghost-suspect`, `chatty-device`, `edge-cluster`) gets no such line: no traffic scores its recovery. With a runner, such a card names no owed probes either, and nor does a card of a kind the ledger never scores (`node-down`, `missed-report`, `repeated-frames`, `missed-replies`; v0.82.0): the line `○ N verification probes still owed — the score is pending, not absent` would promise a score that never comes, since the probes the node owes belong to another episode: a kind the ledger never scores opens no episode, and an episode of a kind whose metric is `none` books no burst (v0.82.0, above). An empty efficacy table reads exactly like a patient one; this is the number that tells an inert ledger from a patient one, and it is suppressed at zero.

### 9.8 Known scoping limitations (as-built)

Two deliberate departures a maintainer must know:

- **Per-kind recovery metrics** (`metricOf` → rssi / rtt / rate / flaps / timeout) replaced the original timeout-rate-only scoring; each gates on observations of *its own* signal, because a fresh sample routinely carries a null rssi/rtt and a shared "fresh sample" count would let a median-of-one pass as robust. What remains as-built is that a kind whose recovery shows up in no collected signal still reads `unverifiable` — honest, and now **counted** (§9.7) rather than silent.

- **Marginal (un-banded) arms — a documented diurnal confound.** Episodes carry no time-of-day band (the unused `Episode.band` field was dropped in v0.44.0), and the arm keys are **marginal**: control by `kind`, action by `${kind}|${act}` — band is *not* in either key. DESIGN §3.6's bullet describing the action arm as keyed by `(kind, action, time-of-day band)` is superseded by this as-built decision: per-band keying would need n ≥ `minEpisodes` across 6 bands to learn anything, and comparing a band-summed action rate against an un-banded base rate is a Simpson's-paradox confound. Both arms are kept marginal on purpose, with the diurnal limitation documented rather than papered over.

## 10. The Interference Watch (M6)

The INTERFERENCE screen is the mesh's RF-environment console: one page that answers "is the 900 MHz band around this controller quiet, is the serial link to the stick healthy, and is anything degrading many nodes at once?" It shipped in **M6 (v0.17)** and is reached with key **`8`** or **`f`** (`i` is already the re-interview action, so interference borrows `f` for "inter**F**erence").

Like every M6 surface it is strictly **read-only and advisory**. Nothing on this screen detects, decides, or acts — it *assembles* what the evidence store, the driver-WS client, and the symptom detectors already measured into one render-ready view. The screen file (`server/src/telnet/screens/interference.ts`) is a **pure renderer**; all the arithmetic lives in a single pure function, `computeInterference()` in `server/src/zwave/interference.ts`, and the heavy part of that computation is memoized one layer below (§10.2).

The whole screen exists because of a load-bearing measurement fact: Home Assistant's WebSocket API **strips `backgroundRSSI`** off controller statistics, so through HA alone there is *no* path to a real noise-floor number. The read-only driver-WS client added in v0.13 reconnects that path. Everything in the top panel of this screen is therefore gated on that client being connected and reporting for the right network.

### 10.1 Anatomy of the screen

`renderInterference(ctx)` reads the pre-computed view once — `const iv = data.interference()` — and emits four labelled panels — top to bottom NOISE FLOOR, CONTROLLER SERIAL LINK, DIURNAL TIMEOUT-RATE HEATMAP, CORRELATED DEGRADATION (the table below is alphabetical):

| Panel | Source field | One-line meaning |
| --- | --- | --- |
| **CONTROLLER SERIAL LINK** | `iv.serial` | host↔stick NAK/CAN/timeout rates, shown *apart* because a serial fault mimics mesh-wide RF trouble |
| **CORRELATED DEGRADATION** | `iv.correlated` | the current mesh-interference state from the detector (inferred-by-exclusion), one held under `controller-degraded` included |
| **DIURNAL TIMEOUT-RATE HEATMAP** | `iv.diurnal`, `iv.coverageDays` | hour-of-day mesh-wide **raw** timeout rate — deliberately not baseline-relative |
| **NOISE FLOOR** | `iv.noise` | per-channel 900 MHz background RSSI + a fixed-scale trend spark of the newest 24 controller-ring readings (~4 min at the 10 s default) **and** a multi-day `days` spark (persisted coarse tier; driver-measured; lower = quieter) |

**Charts on a tall frame (v0.28).** Two of those series are multi-day and were each drawn as a **single** sparkline row — collected, persisted across restarts, and then shown at a resolution that cannot answer the question they are collected for. Where rows are genuinely spare the screen now draws them with `chartRows` (§3.5):

- the **coarse noise floor** becomes a multi-row chart that also widens to represent more of the retained series rather than only its newest 24 buckets, keeping the fixed `−110…−80` scale it shares with the fine trend so the two stay directly comparable, and labelling only the two scale ends (an axis tick per row would imply precision the 8-level glyph does not have);
- the **diurnal profile** gains a chart above the existing heat strip on the same 24-hour axis — the strip answers *which* hour is hot, the chart answers *by how much*.

The diurnal chart is bound by the same two honesty rules as the strip beneath it, and for the same reason. It uses the **absolute** `HEAT_MAX` scale with per-hour `heatColorFor`, never normalised-to-peak: a normalised scale is baseline-relative, which is precisely what this heatmap exists to avoid, and an early version of this chart drew every hour of a uniformly *healthy* mesh as a solid warning block sitting directly above an all-clear strip. And an **unrated** hour (`rate === null`, too little traffic to rate) is passed through as `null` so it draws the no-data dot, rather than being substituted with `0` and drawn as a measured floor value one row above the dot that says otherwise.

Both charts are surplus-funded and absent below their row thresholds, so a compact frame renders exactly as it did before.

The body is built into a `string[]` and handed to `frame(view, data, {...})` with `title: 'INTERFERENCE'`, a `rightStatus`, and the key legend `[['1-9','SCREENS'],['Q','BACK']]`. Because the correlated-degradation panel is the *last* body section and can be clipped on a short terminal, an active event is also mirrored into the never-clipped title rule:

```
right = iv.correlated.active
  ? c.yellowB('⚠ correlated') + c.grey(' · ') + noiseStr   // noiseStr = "clean · -101 dBm" or "noise n/a"
  : noiseStr;
```

### 10.2 Data flow and the memoization boundary

```
driver-WS client ─┐
                  ├─► ZwaveData.interference()  ──►  computeInterference()  ──►  InterferenceView
evidenceStore ────┤    (memoized 10 s or until the        (pure, interference.ts)         │
symptom detector ─┘     next engine tick, zwaveData.ts)                                      ▼
                              DataProvider.interference()  ◄── createTuiDataProvider() / buildZwaveDataSource(), dataProvider.ts
                                          │
                                          ▼
                              renderInterference(ctx)  (pure render, ≤ view.cols per line)
```

The expensive step is the diurnal fold: it walks **every non-controller node's coarse-bucket ring** (30-minute buckets over a 14-day horizon — up to ~672 buckets/node, ≈26k buckets across a 39-node mesh). The TUI redraws at ~1 Hz, so folding that per frame would be wasteful. The fold is therefore memoized in `ZwaveData.interference()` for a fixed **10 seconds** (a constant, not the `route_poll_interval` sample cadence), and only while the engine's symptom list is the one it was built from:

```ts
// zwaveData.ts
interference(): InterferenceView {
  const now = Date.now();
  if (this.lastInterference && this.lastInterference.symptoms === this.lastSymptoms && now - this.lastInterference.at < 10_000) return this.lastInterference.view;
  const bgChannels =
    this.driverBgRssi && now - this.driverBgRssi.at <= 90_000 && this.driverHomeOk()
      ? this.driverBgRssi.channels
      : null;                                          // ← 90 s driver freshness + homeId guard
  const coarseByNode = new Map<number, CoarseBucket[]>();
  if (this.evidenceStore) {
    for (const n of this.lastNodes) {
      if (n.isController) continue;
      const cb = this.evidenceStore.coarseForNode(n.nodeId);
      if (cb.length) coarseByNode.set(n.nodeId, cb);
    }
  }
  const controllerSamples = this.evidenceStore ? this.evidenceStore.controllerSamples() : [];
  const controllerCoarse = this.evidenceStore ? this.evidenceStore.controllerCoarse() : [];
  // The tick's held keys, as its symptoms: both are set by the same pass.
  const heldMesh = heldSymptoms(this.symptomState).some((h) => h.nodeId == null && h.kind === 'mesh-interference');
  const view = computeInterference({ now, bgChannels, controllerSamples, controllerCoarse, coarseByNode, symptoms: this.lastSymptoms, heldMesh });
  this.lastInterference = { at: now, symptoms: this.lastSymptoms, view };
  return view;
}
```

Each engine tick assigns a new `lastSymptoms` list, so the first frame after a tick rebuilds the view (v0.82.0 review): the CORRELATED DEGRADATION panel always reads the last tick's symptoms and held keys, beside the live `engineStatus().ran` it also reads. Keyed on age alone, a view built just before a tick was served for up to 10 s after it, so `✓ No correlated mesh degradation.` stood beside a `node-down` or a `mesh-interference` that tick had raised. The rest of the view is at most 10 s stale, and the fold runs at most once per 10 s plus once per engine tick, regardless of frame rate. The memo is dropped wholesale on a controller `home_id` change (`this.lastInterference = null` in the identity-change branch of `zwaveData.ts`). Separately, the driver-WS `homeId` mismatch purge in `driverHomeOk()` nulls `driverBgRssi` and makes `bgChannels` null, so a foreign network's background RSSI stops reaching this view at the next recompute, at most 10 s later.

`computeInterference()` takes exactly this shape and returns the render-ready `InterferenceView`:

```ts
interface InterferenceInput {
  now: number;
  bgChannels: (number | null)[] | null;      // current ch0..3 background RSSI, or null when no live reading
  controllerSamples: ControllerSample[];      // the ~40-min controller ring (bg trend + serial rates)
  controllerCoarse: CtrlCoarseBucket[];        // 30-min noise-floor buckets → the multi-day trend
  coarseByNode: Map<number, CoarseBucket[]>;  // per-node 30-min × 14-day buckets → the diurnal heatmap
  symptoms: Symptom[];                         // live symptoms → correlated-degradation state
}
```

```ts
interface InterferenceView {
  noise:  { channels: (number|null)[]; floor: number|null; real: boolean; trend: number[];
            trendCoarse: number[]; trendCoarseDays: number;  // multi-day floor (30-min buckets) + its span
            trendCoarseMax: number[]; trendCoarseMin: number[];  // per-bucket noisiest / quietest (v0.49.0 / v0.62.0), index-aligned with trendCoarse
            band: 'clean' | 'elevated' | 'noisy' | 'unknown' };
  serial: { nakPerH: number|null; canPerH: number|null; tmoAckPerH: number|null; tmoRespPerH: number|null;
            band: 'healthy' | 'strained' | 'unknown'; spanH: number };
  diurnal: { hour: number; rate: number|null; tx: number }[];   // length 24
  coverageDays: number;
  correlated: { active: boolean; degradedNodes: number; narrative: string };
}
```

Module-level constants in `interference.ts`:

```ts
const HOURS = 24;
const MIN_HOUR_TX = 20;        // below this many TX in an hour, its rate is not meaningful → null
const MIN_SERIAL_SAMPLES = 2;  // need ≥2 controller samples to form any per-hour rate
```

### 10.3 The noise floor — masthead-identical median

**The number.** The representative floor is a **median**, and it is the same function the masthead's `computeNoiseFloor`, the health score, the detectors and the persisted trend use (v0.75.2), so no two of them can disagree. `medianFloor(channels)` in interference.ts is `medianNoiseFloor` from `health.ts`: it walks the **leading contiguous run** of channels — the driver's own convention, where a `null` channel *ends* the run — and medians the values that are readings:

```ts
export function noiseReading(v) {           // health.ts
  return typeof v === 'number' && Number.isFinite(v) && v < 0 && v > NOISE_FLOOR_MIN_DBM /* -120 */ ? v : null;
}
export function medianNoiseFloor(channels) {
  const v = [];
  for (let i = 0; i < channels.length; i++) {
    const ch = channels[i];
    if (ch == null) break;
    if (i === 2 && ch === channels[1]) continue;     // a copy of channel 1 (v0.80.3)
    const r = noiseReading(ch); if (r != null) v.push(r);
  }
  if (v.length === 0) return null;
  v.sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;   // even → mean of the two middles
}
```

**A channel 2 that copies channel 1 is counted once (v0.80.3).** The reference controller reports channel 2 identical to channel 1 on every sample (all 240 controller samples of 12-04 02:01–02:41Z, and the review before). Counted twice, that one reading held the median of four, so a rise on one other channel was half-hidden: channel 0 at −90, channels 1 and 2 at −102 and channel 3 at −94 read −98, `clean`, where the three channels read −94, `elevated`. 100 of those 240 samples read `clean` only because of the copy. Only that pair is merged; two other channels reading the same dBm are two readings. The change reaches every floor that takes the rule (the masthead, the health score, the detectors' margins, Interference and the trend). On a controller that copies channel 2 the floor moves away from channel 1's reading at the upgrade: where channel 1 is the quietest channel, as on the reference controller, the trend steps up and Interference reads `elevated` more often; where it is the loudest the floor steps down; where it lies between the others the floor does not move. The Interference and Controller screens draw the copy as `ch2 =ch1`, so the readings shown are the ones the floor beside them is the median of.

The channels that count are readings by `noiseReading` (`health.ts`, v0.75.2): finite, negative and above −120 dBm. The raw sentinels (125 no-signal, 126 saturated, 127 not-available) never reach here — `parseBgRssi` maps them to `null` — but the driver's average stands values in for them: 0 for "no value yet" or saturation, −128 for "no signal detected". The `< 0` predicate alone let −128 through as a measured floor. If no channel is a reading, the floor is `null`.

**Inputs and freshness.** `channels` comes from `input.bgChannels`, which the data layer sets only when the driver-WS reading is **≤ 90 s old AND `driverHomeOk()` passes** — the driver's `homeId` matches HA's, or one of the two is not known yet (an optimistic startup window, §10.8); otherwise it is `null`, and `computeInterference` substitutes `[null,null,null,null]`. So `real = floor != null` — a live reading, from this network once both ids are known — and when it is false the screen prints an unavailable message naming the driver link's state instead of a fabricated dBm (or, when the client is connected but no channel is a reading, the channels with `median — no reading`). At 80 columns (v0.79.9; §6.9 lists every state):

```
◷ unavailable — the read-only driver-WS client is not configured.      (disabled: driver_ws_url empty)
    (HA strips backgroundRSSI; set driver_ws_url to enable this.)
◷ unavailable — no background-RSSI reading from the driver in 90 s.    (live)
◷ unavailable — the driver link failed and is retrying (see ENGINE).   (backoff; stopped is alike)
    (check driver_ws_url.)
◷ unavailable — the driver link is stopped (see ENGINE).               (a homeId mismatch)
  ⚠ homeId mismatch — driver telemetry PURGED (check driver_ws_url)
```

**The band.** `noiseBand(floor, real)` classifies the floor with fixed thresholds tuned for 800-series 900 MHz Z-Wave:

| Condition | Band | Colour |
| --- | --- | --- |
| `-98 < floor <= -88` | `elevated` | yellow |
| `!real \|\| floor == null` | `unknown` | grey |
| `floor <= -98` | `clean` | green |
| `floor > -88` | `noisy` | red (bold) |

The interpretive rule-of-thumb (documented in the file header): near **−100 dBm is quiet**, and **≈ −110 dBm is the near-radio ideal**. On the reference mesh this reads clean — the measured noise floor logged at **−102 dBm (RF clean)** once the driver-WS path came up in v0.13.

**The trend spark.** The trend is the same per-sample median taken across the controller ring — every `ControllerSample` in `input.controllerSamples` whose `bg0..3` produce a non-null median contributes one point (note: the trend does **not** require `fresh`, unlike the serial rates in §10.4):

```ts
for (const s of input.controllerSamples) {
  const m = medianFloor([s.bg0, s.bg1, s.bg2, s.bg3]);
  if (m != null) trend.push(m);
}
```

The controller ring (`CTRL_MAX_SAMPLES = 240` in evidenceStore.ts, one sample per evidence tick, which `route_poll_interval` sets) spans 240 ticks: roughly **40 minutes** at the 10 s default, 20 minutes to 8 hours across the option's 5–120 s range — this is the recent controller ring, deliberately **not** the 14-day coarse tier. The spark draws only the newest 24 of its points (~4 minutes at 10 s), on a **fixed −110..−80 dBm scale**, never auto-scaled:

```ts
const spark = iv.noise.trend.length >= 2
  ? sparkline(iv.noise.trend, Math.min(24, iv.noise.trend.length), { min: -110, max: -80, color: c.cyan })
  : c.grey('· building trend');
```

The fixed window is a correctness choice, not a cosmetic one: an auto-scaled spark over a flat quiet floor would amplify ±1 dB jitter into fake spikes. With the fixed scale a quiet floor reads flat and low, and only a real rise visibly climbs. On this screen a flat floor draws as a level cyan row at its height on the fixed scale; `sparkline`'s mid-height grey line for an all-equal series applies only when it auto-scales, which this screen never asks for. With fewer than two points it shows `· building trend`.

**The multi-day floor (`trendCoarse`).** Directly under the `trend` spark, a second **`days`** spark renders the persisted controller noise-floor coarse tier (§5.6): `noise.trendCoarse` is one **mean floor per 30-min bucket** (oldest first, buckets with no reading skipped), reduced by `computeInterference` from `input.controllerCoarse`. Because a fixed-width sparkline tail-slices to its width, the screen first **downsamples** the whole `trendCoarse` into the 24 drawn cells (`downsampleMean`) so the graphic genuinely spans the labeled window — never collapsing to just the most-recent 24 buckets while the label claims days (a review fix). It is drawn on the **same** fixed −110..−80 dBm scale as the fine trend, so the two are directly comparable — the fine one shows the newest 24 ring samples (~4 min at the default `route_poll_interval`), the coarse one the whole persisted span (an honest `Nd`/`Nh` label from `noise.trendCoarseDays`, the first-to-last bucket span). Because the tier is persisted and age-judgment-free, this trend survives restarts and the daily power blip; before two buckets exist it shows `· building multi-day history`. Note the edge-cluster head (a *healthy* shared repeater, §7.3.1) is excluded from §10.6's correlated degraded-node count — it is a suspect, not a degraded node.

### 10.4 Controller serial-link health

A fault on the **host↔stick serial link** (USB contention, a bad extension cable, a flaky port) produces symptoms that look exactly like mesh-wide RF trouble — timeouts and retries across the board. This panel is shown *apart* precisely so an operator doesn't chase RF ghosts when the real problem is the USB stick.

Only **fresh** controller samples are used, and only if there are at least `MIN_SERIAL_SAMPLES` (2) of them. The per-hour rates are computed with an explicit fencepost:

```ts
const cs = input.controllerSamples.filter(s => s.fresh);
let nak=0, can=0, tmoAck=0, tmoResp=0, spanMs=0;
if (cs.length >= MIN_SERIAL_SAMPLES) {
  spanMs = Math.max(0, cs[cs.length-1].t - cs[0].t);
  for (let i = 1; i < cs.length; i++) {                 // sum deltas from the SECOND sample on
    nak += cs[i].dNak ?? 0;  can += cs[i].dCan ?? 0;
    tmoAck += cs[i].dTimeoutAck ?? 0;  tmoResp += cs[i].dTimeoutResponse ?? 0;
  }
}
const spanH = spanMs / 3_600_000;
const perH = x => (spanH > 0 ? x / spanH : null);
```

The fencepost matters: `cs[0]`'s own delta covers the window *before* the span begins (up to `cs[0].t`) and must not be attributed to `[cs[0].t, last]`. Each of `cs[1..last]`'s deltas covers a sub-window strictly inside the span, so summing those and dividing by `spanH` gives an honest per-hour rate. `spanH` (rounded to 0.1 h) is printed so the operator knows how much history backs the numbers.

**What sets "strained."** Only the three genuine serial-fault counters vote:

```ts
let serialBand = 'unknown';
if (spanH > 0) {
  const worst = Math.max(nakPerH ?? 0, canPerH ?? 0, tmoAckPerH ?? 0);   // NAK, CAN, timeout-ACK
  serialBand = worst >= 5 ? 'strained' : 'healthy';                       // ≥ 5 events/hour on any one
}
```

`timeoutResponse` (surfaced as **`reply-tmo`**) is displayed but **deliberately excluded from the band**. This is a direct consequence of the project's load-bearing counter semantics: a `timeoutResponse` is a *per-node* reply timeout — a reply-expecting command (a Get, a supervised Set, or a secure send's nonce Get) whose answer never came while the node stayed Alive — not a host↔stick serial fault. It is the TUI's genuine RF-reliability signal, so it belongs to the node, not to the serial link. (Correspondingly, `commandsDroppedTX` is not on this panel at all: it does not count RF ACK failures, so it would be noise here.)

The row renders NAK / CAN / tmo-ACK / reply-tmo as white `N/h` integers followed by a `● <band>` badge, coloured green for `healthy` and bold yellow for `strained`, with a `… shown apart · N.Nh window` line beneath. With fewer than two fresh samples the band is `unknown` and the panel prints `◷ not enough controller-sample history yet.`

> Note the two independent serial thresholds in the codebase: this screen's `worst >= 5/h` band is *separate* from the `controller-degraded` symptom detector's own absolute thresholds in `symptoms.ts`. This panel is a live gauge; the detector is what actually raises a symptom and drives the correlated-degradation logic in §10.6.

### 10.5 The diurnal timeout-rate heatmap

This is the conceptual centrepiece of M6, and its design is a deliberate rejection of the engine's own baselining. The detectors use **time-of-day-banded baselines**, which are *blind by construction* to recurring diurnal interference — a smart meter that transmits every night at 02:00, or a baby monitor that runs overnight, gets folded into the band's notion of "normal for 02:00" and never trips. This heatmap is the human's window onto exactly that blind spot: the **raw, absolute** mesh-wide timeout rate by hour of day, showing what the bands quietly absorbed.

**The fold.** For every node's coarse bucket, the bucket's timeout and TX deltas are summed into a 24-slot array keyed by the **local** hour of the bucket's start time:

```ts
const toByHour = new Array(24).fill(0), txByHour = new Array(24).fill(0);
let minT0 = Infinity, maxT0 = -Infinity;
for (const buckets of input.coarseByNode.values())
  for (const b of buckets) {
    const h = new Date(b.t0).getHours();               // LOCAL hour-of-day
    if (h < 0 || h >= HOURS) continue;
    toByHour[h] += b.dTimeout;  txByHour[h] += b.dTx;
    if (b.t0 < minT0) minT0 = b.t0;  if (b.t0 > maxT0) maxT0 = b.t0;
  }
const diurnal = toByHour.map((to, hour) => ({
  hour, tx: txByHour[hour],
  rate: txByHour[hour] >= MIN_HOUR_TX ? to / txByHour[hour] : null,   // null when the hour is too quiet
}));
const coverageDays = Number.isFinite(minT0) ? Math.max(0, (maxT0 - minT0) / 86_400_000) : 0;
```

Each hour's `rate` is `timeouts / TX` over all buckets that ever landed in that hour, across the whole 14-day coarse horizon. An hour with fewer than `MIN_HOUR_TX = 20` commands is reported as a **null cell** rather than a noisy fraction over a tiny denominator.

**Absolute scale (the whole point).** The render maps rate onto a fixed **0 → 5 %** ramp, never normalized to the row's own max:

```ts
const HEAT_MAX = 0.05;                                 // 5% per-command timeout; a healthy mesh sits ~2%
function heatFor(rate) {
  if (rate == null) return heatCell(0, { none: true }); // grey '·' for a no-traffic hour
  return heatCell(rate / HEAT_MAX, { color: heatColorFor(rate) });
}
```

A normalized-to-max scale would be, itself, baseline-relative — the exact thing this heatmap exists to avoid. On the absolute scale a genuinely quiet mesh renders uniformly cool, and a persistently hot hour stands out as an *absolute* fact.

`heatCell(frac, {color})` picks a shade block from `['░','▒','▓','█']` by density (`SHADES[min(3, floor(frac*4))]`) and paints it with an explicitly-passed colour. That colour override is load-bearing: `heatCell`'s default `zoneColor` is built for SNR margin (high = good = green), but a timeout *rate* is the opposite polarity (high = bad = red). `heatColorFor` inverts it:

```ts
function heatColorFor(rate) {
  const f = rate / HEAT_MAX;
  if (f >= 0.75) return c.redB;      // ≥ 3.75%
  if (f >= 0.50) return c.yellowB;   // ≥ 2.5%
  if (f >= 0.25) return c.yellow;    // ≥ 1.25%
  return c.green;                     // < 1.25%
}
```

The strip is 24 cells wide, drawn under a fixed hour axis with markers at 0/6/12/18/23 (`hourAxis()`), followed by a **worst-hour** callout (v0.49.0). It takes the highest-rated hour among hours whose `tx` is at least the median of rated hours, falling back to all rated hours when fewer than three qualify. The hour is labelled `HH:00`, with its percentage in the matching heat colour and `of N tx`, and is flagged `— thin hour, one timeout moves this a lot` when `tx < 4 × MIN_HOUR_TX`. A plain-language coda follows — *"a persistently hot hour = recurring interference."*

**Honest coverage states.** The panel refuses to show a heatmap until the coarse tier actually spans the day. `coverageDays` is the wall-clock span between the earliest and latest bucket. If it is `< 0.5` days the whole strip is replaced with `◷ building — needs coarse history across the day (a few days).`; only above that does the strip render. The `n days` label pluralizes at `>= 1.5`. Hours that never cleared `MIN_HOUR_TX` stay as grey `·` cells, so partial coverage is visible rather than papered over.

### 10.6 Correlated degradation — the detector owns the ratio, and the scope line

The bottom panel reports whether the mesh is currently in a **correlated-degradation event**, as judged by the `mesh-interference` symptom detector. `computeInterference` does **not** re-derive the "degraded X of Y active" ratio — a critical piece of discipline, because a separately-computed numerator and denominator can be incoherent (X > Y, or "X of 0"). Instead it reads the detector's own coherent narrative verbatim and only counts distinct nodes for the honest *inactive* label:

```ts
const mesh = input.symptoms.find(s => s.kind === 'mesh-interference');
const degradedNodes = new Set(
  input.symptoms.filter(s => s.nodeId != null && s.kind !== 'controller-degraded' && s.kind !== 'edge-cluster').map(s => s.nodeId)
).size;
const held = mesh == null && input.heldMesh === true;                // shown, then HELD under controller-degraded
const correlated = {
  active: mesh != null,
  held,
  degradedNodes,
  narrative: mesh
    ? mesh.narrative                                                   // detector's own narrative (a fixed sentence, no counts)
    : held
      ? 'Many nodes are still degraded together, but controller-degraded is raised and outranks a mesh event, …'
      : degradedNodes > 0
        ? `${degradedNodes} node${degradedNodes === 1 ? '' : 's'} degraded, but not correlated into a mesh event.`
        : 'No correlated mesh degradation.',
};
```

When a mesh event is active (shown), the screen renders the detector's narrative — a fixed sentence with no counts, e.g. *"Many nodes degraded together with no controller-serial or flooding cause — likely an RF-environment event…"*, or, when a node is flooding, one that names it — under a bold-yellow `⚠ correlated mesh degradation` header, word-wrapped in full (not capped, v0.51.0). The coherent ratio the detector computed under hysteresis (fire-high/release-low over active nodes) is in the symptom's `active nodes degraded` evidence (`X/Y`), which this screen does not render. Note this state is **inferred by exclusion**: the detector's own text is honest that no noise-floor measurement confirms it yet ("treat as a lead, not a verdict"). When no event is active, the panel shows a grey `·` with the plain count of distinct symptomatic nodes if there are any (v0.52.0 — not correlated is not the same as nothing wrong), and a green `✓` with "No correlated mesh degradation." only when there are none — never an invented denominator. A `mesh-interference` already shown and then HELD under `controller-degraded` (§7.3) is live but not emitted, so it is not in the symptom list; `heldMesh` carries it, read from `heldSymptoms` on the same tick (v0.82.0 review). The panel then draws a yellow `◷ correlated mesh degradation held` header over the narrative *"Many nodes are still degraded together, but controller-degraded is raised and outranks a mesh event, so the mesh event is held — live, but not among the shown symptoms."*, word-wrapped in full, and, when any node carries a per-node symptom, the companion count below it; neither the `✓` nor the `·` "not correlated" line is drawn. The narrative states the ladder's rank and names no cause: the held event may be the flooding variant, whose own narrative names that traffic as the likely cause. Read from the symptom list alone, the panel drew the green `✓` (or, with per-node symptoms, the grey `·` "not correlated" line) while ENGINE's LEDGER — LIVE listed `MESH mesh-interference  degraded — symptom live`. Only an active event is mirrored into the title rule. Before the engine's first tick since start the list is empty because nothing has been judged, so the panel reads `◷ Not judged yet — no engine tick since start.` in place of the `✓` (v0.82.0 review; CONTROLLER's ACTIVE MESH EVENTS reads `◷ not judged yet — no engine tick since start` and ENGINE's LEDGER — LIVE `○ no open episodes — the engine has not ticked since start.` in place of their all-clear lines, as REMEDY does, §8).

**The companion count (v0.35, reworded on review).** `degradedNodes` was computed for every view since M6 and only ever reached the screen through the *inactive* narrative above — that is, it went dark at exactly the moment it mattered. During an ACTIVE event the panel now adds `meanwhile · 7 nodes symptomatic across ALL detectors — not necessarily this event`, as it does under a held one (v0.82.0 review). At 84–86 columns the row is word-wrapped like the narrative (v0.82.0 review); cut to the screen width, it lost the end of its hedge at 80 columns and most or all of it at 60 (with one node, `— not necessarily this e` and `— no`). Two labelling decisions are load-bearing. First, it is **not called the event's scope**: the count includes nodes whose faults have no relationship to the event (a dead-flap, an S2 storm), so presenting it as the event's reach over-claimed what the detector correlated — the v0.35 review caught exactly that in the first draft. Second, it is not presented as the detector's ratio (the symptom's `active nodes degraded` evidence, which this screen does not show), because the two count different populations: that ratio is a share of the nodes that were *transmitting* in the window, while this is every node carrying any symptom at all. What the row buys is the difference between "an RF event, and otherwise healthy" and "an RF event on top of three unrelated fires". Suppressed at zero; the inactive case is untouched — the narrative already states the count there.

### 10.7 Tunables and constants

Every number the Interference Watch uses is a **fixed, tuned constant** — there is no per-screen config surface; two add-on options change what this screen can show: `driver_ws_url` (empty disables the noise panel entirely) and `route_poll_interval`, whose evidence tick records one controller sample, so the 240-sample controller ring behind the serial rates spans 240 × that interval (~40 min at the 10 s default, 20 min to 8 h across its 5–120 s range), and the newest 24 that the trend spark draws span 24 × it (~4 min at the default). A maintainer changing behaviour edits these directly:

| Constant | Value | File | Governs |
| --- | --- | --- | --- |
| building threshold | `coverageDays < 0.5` | screens/interference.ts | "building" vs. render heatmap |
| `COARSE_BUCKET_MS` / horizon | `30 min` / `14 days` | evidenceStore.ts | heatmap bucket size + history depth |
| `CTRL_MAX_SAMPLES` | `240` (~40 min @ 10 s) | evidenceStore.ts | controller ring depth (trend + serial) |
| driver-WS freshness | `<= 90_000` ms | zwaveData.ts | bg reading counts as live |
| `HEAT_MAX` | `0.05` (5 %) | screens/interference.ts | absolute heat-scale ceiling |
| `heatColorFor` bands | 0.25 / 0.5 / 0.75 of HEAT_MAX | screens/interference.ts | green→yellow→yellowB→redB |
| `HOURS` | `24` | interference.ts | heatmap width |
| `MIN_HOUR_TX` | `20` | interference.ts | min TX before an hour gets a rate (else null cell) |
| `MIN_SERIAL_SAMPLES` | `2` | interference.ts | min fresh controller samples for any serial rate |
| `noiseBand` clean threshold | `floor <= -98` dBm | interference.ts | green "clean" cutoff |
| `noiseBand` elevated threshold | `-98 < floor <= -88` | interference.ts | yellow "elevated" band |
| serial `strained` threshold | `worst >= 5` /h | interference.ts | NAK/CAN/tmo-ACK band cutoff |
| spark scale | fixed `min -110`, `max -80` dBm | screens/interference.ts | trend spark axis (anti-jitter) |
| view memo TTL | `< 10_000` ms | zwaveData.ts | fold cadence |

### 10.8 Edge-case guards — summary

- **No driver-WS / stale / wrong network** → `bgChannels = null` → `real = false`, `band = unknown`; noise panel prints "unavailable" with the driver link's state, never a fabricated dBm: the `driver_ws_url` hint only when the option is empty, `check driver_ws_url` for a link that is retrying or stopped, and the homeId-mismatch fault by name (v0.79.9). The 90 s freshness bound keeps a stale reading off the screen. The `homeId` guard blocks a cross-network reading once both home ids are known; while either is still unknown at startup it admits driver data optimistically, and the first provable mismatch purges the live reading and stops the client. Samples already recorded into the controller ring in that window are not purged, so the trend can still show them.
- **RSSI sentinels** (125/126/127) never reach `medianFloor`: `parseBgRssi` maps them to `null`, which ends the leading channel run rather than being skipped. `noiseReading` (finite, < 0, > −120 dBm) drops the driver's 0 and −128 stand-ins, so neither a sentinel nor a stand-in can skew the median.
- **Thin trend** (< 2 points) → `· building trend` instead of a one-bar spark; a flat floor draws as a level cyan row at its height on the fixed −110..−80 dBm scale (`sparkline`'s grey mid-height line is only for an auto-scaled spark, which this screen does not use).
- **Serial link, < 2 fresh samples** → band `unknown`, `◷ not enough controller-sample history yet.` The fencepost drops `cs[0]`'s pre-span delta so rates aren't inflated.
- **`reply-tmo` never sets the serial band** — it's a per-node RF signal (`timeoutResponse`), shown for context only; only NAK/CAN/tmo-ACK vote "strained."
- **Heatmap, thin coverage** (`< 0.5` days) → `◷ building…`; **quiet hours** (`< 20` TX) → grey `·` null cells, never a fraction over a tiny denominator.
- **Absolute scale, explicit inverted colour** — the heatmap is never normalized-to-max (that would reintroduce the baseline-relativity M6 exists to escape), and `heatColorFor` inverts `heatCell`'s SNR-oriented default so a hot hour reads red, not green.
- **Ratio coherence** — the correlated panel reuses the detector's own narrative rather than recomputing a numerator/denominator that could be incoherent; the inactive label falls back to a plain distinct-node count.
- **Cost containment** — the ~26k-bucket fold is memoized 10 s, rebuilt after each engine tick and invalidated on network-identity change, so a 1 Hz redraw re-folds at most once every 10 s plus once per tick, and a stranger's telemetry can't survive a `homeId` mismatch.

## 11. Write Actions, Type-CONFIRM Safety & Authentication

Every other chapter of this reference describes how the TUI *reads* the mesh. This one describes the only surface that *writes* to it — the nine mutating verbs the operator can request, and the two independent gauntlets each request must clear before a single byte reaches the Z-Wave JS driver:

1. a **master gate** (`write_actions_enabled`) that must be flipped on at all, and
2. a **deliberate, per-action, type-`CONFIRM` modal** that no timer, engine, or streaming event can bypass — for every request except the `p` ping shortcut, which runs at once (§11.6).

This is the concrete expression of the add-on's founding constraint: **the remediation engine is advisory by design.** The M2–M6 engine detects symptoms, learns action efficacy, and (M4) *ranks candidate remedies* — and the act of executing a *recommendation* always routes through the human-driven Actions Menu described here. The `executor` / `auto_remediation` / `auto_safe` tiers were evaluated in v0.72.0 and not built: no verb passes the admission rule (DESIGN §3.5; `server/src/zwave/admission.ts`), so the automatic set is empty and is pinned empty by the type checker.

One deliberate exception exists since v0.30: **auto-ping** (§11.12) is a code path from a detector (Dead-past-dwell, the fixed-cadence liveness sweep, an outcome-ledger verification request, or since v0.78.0 one `rtt-degraded` confirmation: a single routed read per lone slow round trip) to a WS `button.press` ping or (v0.70.0 ladder, v0.71.0 sweep and verification) one `zwave_js.refresh_value` routed read, with no human in the loop. It is off by default, double-gated behind `write_actions_enabled`, and restricted to two frames that command no device and leave nothing to undo. Every other mutating verb — every action this chapter catalogues — fires only when a person types `CONFIRM` and presses Enter, with two exceptions: the `p` shortcut runs a ping at once (§11.6), while a ping chosen from the menu takes the typed `CONFIRM` like everything else; and the opt-in refresh trial (§11.14) sends `refreshValues` with no one at the keyboard. (`Z` on ENGINE also takes no `CONFIRM`, but it only pauses the autonomous writes and sends nothing.)

**The safety model, stated completely (v0.72.0; the trial v0.75.0).** What runs with no one present is auto-ping's three lanes — the dead-node ladder, the liveness sweep and the verification probes (bursts and the rtt-degraded confirmation) — and, when its own switch is on, the refresh trial (§11.14), and nothing else. Those frames never command a device, but they have three effects an operator accepts by enabling auto-ping:

1. **An answer can change Home Assistant state.** If HA held a device's state wrong, the Report corrects it, and every automation triggered by that state reacts to the corrected value as if the device had changed.
2. **A read can move a route.** A routed read that fails over leaves the controller using the route that worked (§11.12's reroute accounting).
3. **A missed frame drops queued commands.** A listening device that does not acknowledge is marked Dead, and the driver rejects every transaction queued to it at that moment — an automation's command included — until the device is heard again.

Everything that can change a device, delete a route, wipe an interview or remove a node — `healNode`, `rebuildAll`, `stopRebuild`, `removeFailed`, `reInterview`, `controlEntity`, `setConfigParam` — is in `NEVER_AUTO` and can run only behind the typed `CONFIRM`; no option, ledger reading or efficacy claim can move a verb out of that set (*evidence qualifies efficacy, never safety*). One switch stops every autonomous frame at once: **`Z` on ENGINE**, or `input_boolean.zwave_tui_pause_autonomy` in Home Assistant (§11.12). While paused, a mains device that fails when nothing tries to talk to it is not noticed: `quiet-node` fires only after max(6 h, 3 sweep intervals) of silence plus its dwell, and then for every idle mains node, failed or not. A pause older than 24 hours raises `binary_sensor.zwave_tui_degraded` while auto-ping is running for it to stop.

The chapter closes with the **authentication** layer that decides who is allowed to sit at that keyboard in the first place.

### 11.1 Two-layer architecture

The mutating surface is split across five pure-ish modules plus the session state machine, so that *what an action is*, *how dangerous it is*, *how it's confirmed*, and *how it's executed* are each independently testable:

| Concern | File | Owns |
|---|---|---|
| Catalog + impact classification + menu model | `server/src/telnet/actionsCatalog.ts` | `ACTION_CATALOG`, `buildMenu`, `CONFIRM_WORD` |
| Confirm/menu **state machine** | `server/src/telnet/session.ts` | `TuiSession` — `beginAction`, `openMenu`, `handleTypeConfirmKey`, `executeAction` |
| HTTP/ws origin allow-list + Supervisor pin | `server/src/auth.ts` | `createAuth` → origin allow-list / CORS callback; `pinSupervisorAddress`, `isSupervisorSource` (ingress trust, composed in `index.ts`) |
| Login gate (who may connect) | `server/src/auth/loginPolicy.ts` | `createAuthPolicy` → the `AuthPolicy` |
| Rendering (menu overlay + confirm modal) | `server/src/telnet/screens/actionsMenu.ts` | `renderActionsMenu`, `renderTypeConfirm` |
| Verb execution (WS command shapes) | `server/src/zwave/zwaveActions.ts` | `createActionRunner` → the `ActionRunner` |

`actionsCatalog.ts` is deliberately a **pure module (no I/O, no session state)** — the menu contents, impact tiers, and context-gating are all unit-testable in isolation. The session owns the transient cursor and the type-`CONFIRM` buffer; the renderer only draws descriptors; the runner only executes a `kind`.

### 11.2 The ActionRunner — verbs & WS command shapes

`createActionRunner(o: ActionRunnerOptions)` (in `zwaveActions.ts`) returns an object implementing the `ActionRunner` interface (`server/src/types.ts`). Eleven verbs — the seven mesh-maintenance verbs tabled below; `probe` (v0.38.1: the same `button.press` as `ping`, run with `learn=false`; since v0.71.0 only the FALLBACK frame of auto-ping's sweep and verification lanes, for a node with no switch/light value, §11.12); `routedRead` (v0.70.0: one `zwave_js.refresh_value` on the node's own switch/light value, run with `learn=false` — the dead-node ladder's follow-up read, and since v0.71.0, with `purpose: 'probe'`, the sweep and verification frame, logged as `probe node N (routed read)`, §11.12); and the v0.23 operator verbs `controlEntity` / `setConfigParam`, whose command shapes are in §2.8, not in the table below — each returning `Promise<ActionResult>` where `ActionResult = { ok: boolean; message: string; unknown?: boolean }` (`unknown` since v0.72.0 — see *Reading the reply* below). The exact WS command shapes were **probed against the live driver** and are documented in the file header; they fall into three families:

```
verb            impact       WS command (via HaWsClient.send; reInterview and removeFailed via sendSubscription, v0.79.8)
────────────────────────────────────────────────────────────────────────────
ping            safe         call_service button.press { entity_id }   (one ACK-only NoOp; unanswered ⇒ the driver marks the node Dead)
refreshValues   caution      zwave_js/refresh_node_values { device_id }   (sends nothing to a Dead node)
routedRead      safe         call_service zwave_js.refresh_value { entity_id, refresh_all_values: false } (one Get, read-only; engine-only: ladder read, and the sweep/verification probe since v0.71.0)
reInterview     caution      zwave_js/refresh_node_info   { device_id } (heavy)
healNode        caution      zwave_js/rebuild_node_routes { device_id } (mutating)
rebuildAll      destructive  zwave_js/begin_rebuilding_routes { entry_id } (disruptive)
stopRebuild     caution      zwave_js/stop_rebuilding_routes { entry_id }
removeFailed    destructive  zwave_js/remove_failed_node  { device_id } (destructive)
```

Three helpers build the command envelope and encode the runner's *resolution* responsibilities:

- **`deviceCmd(type, nodeId, replyMs?)`** resolves `nodeId → HA device_id` via the injected `deviceIdOf`. Throws `node ${nodeId} has no device` if unknown. Used by `refreshValues`, `reInterview`, `healNode`, `removeFailed`. Since v0.72.0 it **returns** Home Assistant's reply instead of discarding it, and `replyMs` sets a long reply bound while the wait for the socket stays 10 s (`send(cmd, { readyMs, replyMs })`). Since v0.79.8 `reInterview` and `removeFailed` pass the `subscription` kind, which sends through `sendSubscription` (§1.2): Home Assistant registers both commands as subscriptions on the connection and keeps them after they answer, and through v0.79.7 each re-interview or removal left one for the life of the socket. The answer and a reply timeout read exactly as from `send()`, so a timeout is still an unknown outcome.
- **`entryCmd(type)`** resolves the current `zwave_js` config-entry id via `entryId()`. Throws `no zwave_js entry` if not yet discovered. Used by `rebuildAll`, `stopRebuild`. Returns the reply (v0.72.0).
- **`ping`** is the odd one out: it does *not* use a `zwave_js/*` command. It resolves `nodeId → button.*_ping entity_id` via `pingEntityOf` and fires a generic `call_service` on `domain: 'button', service: 'press'`. Throws `node ${n} has no ping button` if the node exposes no ping entity.

These callbacks are wired in `index.ts` (step 4b) against the data layer: `entryId: () => zwaveData.getEntryId()`, `deviceIdOf`, `pingEntityOf`, `readEntityOf`, `statusOf` and `listeningOf`, plus the hooks `log` and `onOutcome` (§11.8), `onLaunch` and `onSettled` (the ledger's harm windows, §9.3), `onConfigWritten` and `onNodeRemoved`.

#### The `run()` wrapper — gate, log, execute, learn

Every verb is a thin call into a shared `run(kind, nodeId, verb, fn, learn, origin, opts)` closure that enforces a fixed lifecycle (`createActionRunner()` in `zwaveActions.ts`):

```
if (!o.enabled) return { ok:false, message:'write actions are disabled' };   // ← master gate (defence in depth)
log('info', node, `${verb} …`);                                             // start line → event ring
sentAt = now(); aliveAtLaunch = statusOf(node) === Alive;                   // both read BEFORE the await (v0.64.5, v0.72.0)
if (opts.busy) inFlight.set(seq, { kind, node, since: sentAt });            // one-node rebuild/removal, one entry per launch (v0.72.0)
if (learn) onLaunch?.(kind, node, origin, sentAt, aliveAtLaunch);           // the ledger's harm windows open here
try {
  reply = await fn();
  v = opts.interpret ? opts.interpret(reply) : { ok:true };                 // read the reply (v0.72.0)
  if (!v.ok) { log('error', …); if (learn) onOutcome?.(kind, node, false, 'transport', origin); return { ok:false, … }; }
  log('info', node, `${verb} → ok[ — note]`);
  if (learn) onOutcome?.(kind, node, true, undefined, origin, sentAt, aliveAtLaunch);
  return { ok:true, message:`${verb}: ok[ — note]` };
} catch (e) {
  if (opts.unknownAfterMs && (HA WS timeout | connection closed)) {         // v0.72.0
    log('warn', node, `${verb} → outcome unknown — …`); return { ok:false, unknown:true, … };   // never learned
  }
  log('error', node, `${verb} → failed: ${msg}`);
  if (learn) onOutcome?.(kind, node, false, refusal, origin, sentAt);       // failure; refusal classified (v0.43.1), dated at launch (v0.72.0)
  return { ok:false, message: msg };
} finally {
  if (unknown) inFlight.get(seq).until = sentAt + unknownAfterMs; else inFlight.delete(seq);   // an unknown keeps auto-ping down to its reply bound
  if (learn) onSettled?.(kind, node, origin, sentAt, settledAt, effect);   // effect: ok | none | maybe (§9.3)
}
```

#### Reading the reply (v0.72.0)

Until v0.72.0 every verb reported `ok` when Home Assistant replied at all, and the reply itself was thrown away. Four verbs return a value that says whether the driver did it:

| Verb | Reply | Reported |
|---|---|---|
| `healNode` | `false` | ✗ `did not complete — the driver returned false (the node did not answer, or neighbour discovery or route deletion failed); its routes may be partly changed` |
| `healNode` | `true` | ✓ with the note `driver reports success; a failed return-route assignment is not reported` (zwave-js does not retry, or fail on, the SUC-return-route step) |
| `rebuildAll` | `false` | ✗ `not started — a route rebuild is already running` |
| `stopRebuild` | `false` | ✗ `nothing to stop — no route rebuild was running` |
| `setConfigParam` | `status: 'accepted'` | ✓ |
| `setConfigParam` | `status: 'queued'`, sleeping device | ✓ `queued — the device applies it at its next wake-up` |
| `setConfigParam` | `status: 'queued'`, listening or unknown device | ✗ `not confirmed — the device was or went offline while Home Assistant waited; the value may not be set; re-read it` |
| `setConfigParam` | no status | ✓ `Home Assistant returned no status` |

A reply that says "did not" is booked as `'transport'` — it indicts no detector and is not learned. **Two verbs wait long for their reply:** `healNode` (`HEAL_TIMEOUT_MS`, 20 min: up to five neighbour-discovery attempts of about 123 s each, plus the route steps) and `removeFailed` (`REMOVE_FAILED_TIMEOUT_MS`, 3 min: the driver pings the node up to three times first). Every other verb keeps the client's 10 s default, and every verb still waits at most 10 s for the socket itself, so a command confirmed while Home Assistant is unreachable fails at once rather than firing unattended when the connection returns. On those two verbs a reply timeout or a dropped socket is reported as a warning — `outcome unknown — …; the driver may still be working` — with `unknown: true`; it is never learned, and an unknown removal never forgets the node's baselines.

While `healNode` or `removeFailed` runs, `operatorActionInFlight()` returns it, and auto-ping stands down with the suppression `operator-action` (§11.12): a probe sent while the driver deletes and reassigns a node's routes measures the rebuild. Every learned verb takes an `origin` (`'you'` by default, v0.72.0), and `onOutcome` carries `aliveAtLaunch` — whether the node's status was Alive when the action was sent (Unknown and Asleep are not), read before the await — for the ledger's actor arms and its deaths-after count (§9.3).

Two consequences worth stating explicitly:

- The `!o.enabled` check inside `run()` is a **second** guard — the session already refuses to construct actions when disabled, but the runner will not execute even if called directly. Defence in depth.
- Every outcome (start, ok, failed) is written to the **event ring under the caller's origin** — `'you'` for an operator action, `'engine'` for auto-ping's ladder and probes (v0.41.0), so the Log screen *closes the loop* on a manual action just as it does for engine/system events. Failures carry the underlying error message **sanitized** — `errMsg` only unwraps `Error.message`; `run()`'s catch passes every thrown message through `sanitizeEventText` before logging or returning it, and `executeAction` in `session.ts` does the same for a throw that escapes the runner, because that text comes from Home Assistant, the driver or the device and lands directly on the action-result card.

### 11.3 The master gate: `write_actions_enabled`

The runner's `enabled` field is a hard on/off master switch, **defaulting OFF** — v0.1 was a pure read-only monitor.

Trace of the gate:

```
config.yaml       write_actions_enabled: false        (option, bool)
   ↓ s6 run script (flag) — NUMERIC convention
env               WRITE_ACTIONS_ENABLED = "1" | "0"
   ↓ config.ts
config.writeActions = process.env.WRITE_ACTIONS_ENABLED === '1'
   ↓ index.ts (createActionRunner … enabled: config.writeActions)
ActionRunner.enabled
```

The env bridge follows the run script's **numeric** boolean convention (`1`/`0`, never the strings `true`/`false`); `config.ts` compares against `'1'`. Flipping one side without the other silently makes the knob dead — a documented footgun.

At the session level, `enabled` drives three behaviours:

- **Shortcut keys** (`p`/`i`/`h`/`x`/`R`) are only routed when `this.actions?.enabled` (`feed()` in `session.ts`). In read-only mode they fall through to normal navigation.
- **The Actions Menu (`a`)** opens regardless of `enabled` — it's informational in read-only mode (you can read every impact) — but selecting a mesh-action row when locked yields an explanatory notice rather than arming anything (`selectMenuItem`, §11.6). The identity answers and *Pause*/*Resume automatic writes* (`isLocalDecisionKind`) act on the add-on's own state, not the mesh, so they still arm the typed `CONFIRM` on a read-only install, and the footer reads `⏎ select` over them.
- The menu header renders a `READ-ONLY` (yellow) vs `ARMED` (green) badge from the `locked = !this.actions?.enabled` flag.

`index.ts` logs the posture at boot: `write actions ENABLED (each requires a typed CONFIRM) …` or `write actions disabled (read-only) — set write_actions_enabled to unlock`.

### 11.4 The action catalog & the SAFE / CAUTION / DESTRUCTIVE tiers

`ACTION_CATALOG` (`actionsCatalog.ts`) is the single source of truth. It lists twelve descriptors: the seven maintenance verbs, the three mesh-identity answers `identityKeep` / `identityResume` / `identityFresh` (v0.64.0; see the Mesh Identity chapter), and the autonomy pair `autonomyPause` / `autonomyResume` (v0.72.0; §11.12) **in menu order — device actions first (least→most dangerous), then system-wide.** Each `ActionDescriptor` carries a `kind`, a `label`, a `scope` (`'device' | 'system'`), an `impact`, a `desc` ("what it does"), an `impactNote` ("what to expect", shown in the confirm box), and `needsNode`.

The three **impact tiers** drive both the UI colour/badge and the confirm posture:

| Tier | Colour | Meaning | Members |
|---|---|---|---|
| `caution` | yellow | mutating but recoverable | `refreshValues`, `reInterview`, `healNode`, `identityKeep`, `identityResume`, `identityFresh`, `autonomyResume`, `stopRebuild` |
| `destructive` | red | disruptive or irreversible | `removeFailed`, `rebuildAll` |
| `safe` | green | harmless / idempotent | `ping`, `autonomyPause` |

The `impactNote` strings are load-bearing operator guidance, quoted from the catalog:

- **`reInterview`** — *"Heavy: minutes on a mains node; a battery/FLiRS node resumes on its next wake and can take hours. Shows incomplete data until it finishes. Not destructive."*
- **`removeFailed`** — *"IRREVERSIBLE. Only works on a node the controller has marked failed. You must re-pair the device to add it back."*
- **`rebuildAll`** — *"DISRUPTIVE: the whole mesh recomputes routes and is degraded for many minutes. Battery nodes update on their next wake. It also DISCARDS every manually-set priority route in the mesh."*

> **Relationship to the M4 planner.** These route-rebuild verbs (`healNode`, `rebuildAll`) exist as *manual* Actions Menu entries, tiered and gated behind type-`CONFIRM`. That is a different thing from a **runnable engine recommendation.** The advisory planner never emits a route rebuild as a runnable candidate — a rebuild cannot fix a physically bad link, it deletes manually-assigned priority routes, and `rebuild_node_routes` *throws* on Long-Range nodes. The catalog offers the verb to a human who has decided to run it; the engine never proposes it as a fix.

`describeAction(kind)` looks a descriptor up by kind: it returns the catalog descriptor for each of the twelve catalog kinds, and `undefined` for `controlEntity`, `setConfigParam` and `routedRead`, which have none (the device-control and config rows carry synthetic descriptors, and `routedRead` is engine-only).

#### Context-gated menu construction

`buildMenu(ctx: MenuContext)` produces the ordered, context-aware `MenuItem[]`. `MenuContext` is `{ scope, hasNode, identityResumable, identityPending, cursorScreen?, rebuilding, autonomyPausedByTui }`. `scope` selects either the device menu or the mesh-wide NETWORK menu, never a mix, and the identity rows appear only while a decision is pending (RESUME only when this controller has an archive):

- **`rebuildAll` and `stopRebuild` are mutually exclusive**: the menu shows `Rebuild ALL routes` while idle and `Stop route rebuild` while a rebuild runs (driven by the controller's `isRebuildingRoutes` flag). This mirrors real controller state so the menu never offers an action that would no-op.
- **`autonomyPause` and `autonomyResume` are mutually exclusive**: the NETWORK menu offers Pause while the TUI source is off and Resume while it is on, or while a Home Assistant toggle last seen pausing has gone missing (§11.12).
- **Device actions always appear** (so their descriptions stay readable) but are `disabled` when `!hasNode` — rather than vanishing — with `reason: 'select a node first (Overview/Detail)'`, or on Log and Remedy (`cursorScreen`) `'the item under the cursor is not tied to a single node'`.

`clampMenuIndex(index, len)` keeps the cursor in range (empty menu → 0).

### 11.5 The Actions Menu overlay & the type-CONFIRM modal (rendering)

`screens/actionsMenu.ts` holds two modal renderers, both honouring the width/height contract (exactly `view.rows` lines, each `≤ view.cols`).

**`renderActionsMenu`** draws the full-frame menu: a header naming the current target (`· target #16 Kitchen`) with a right-aligned `READ-ONLY`/`ARMED` badge (the badge width is reserved *first* so a long target can never truncate the mode flag off a narrow terminal), then rows grouped under `MAINTENANCE` / `DEVICE CONTROLS` / `CONFIGURATION` headings in the `DEVICE ACTIONS` menu (the last two only when a node is selected), or under a single `MESH-WIDE` heading in the `NETWORK ACTIONS` menu, whose header reads `· whole mesh` in place of a target. Each row is `▶ <label,28> [BADGE,13] <what it does>` (`▶` on the cursor row only; a disabled row's reason renders as `— <reason>`). `LABEL_W = MENU_LABEL_W = 28`; the badge occupies a fixed 13-cell field (`[DESTRUCTIVE]`) so the description column aligns. A disabled row's `reason` replaces its `desc`. Dimmed styling (`c.grey`) applies when a row is `disabled` **or** the whole menu is `locked`. The footer shows `↑↓ move · ⏎ locked|select · Esc close` and, on the right, either the action count or `enable write_actions_enabled to unlock`.

**`renderTypeConfirm`** draws the deliberate confirm box via `centeredNotice`. It restates the label (impact colour), the target, the wrapped `desc` (grey) and the wrapped `impactNote` (impact colour), then the arming prompt. The title is `⚠  CONFIRM` (destructive) or `CONFIRM`, coloured green/yellow/red by tier. The input field shows the typed buffer plus a cyan block caret `▉`; the instant the buffer **exactly equals** `CONFIRM` it flips to a green `CONFIRM` and the prompt becomes `▶ press Enter to execute`. `Esc = cancel` is always shown.

`CONFIRM_WORD = 'CONFIRM'` (`actionsCatalog.ts`) is the exact string the operator must type. It is exported so the session, the renderer, and tests all agree on it.

### 11.6 The confirm state machine (`TuiSession`)

The session drives a strict linear modal flow. State fields (`session.ts`):

```
pendingAction : PendingAction | null   // an action awaiting the typed CONFIRM
confirmBuffer : string                 // what's typed toward CONFIRM
confirmFromMenu : boolean              // reopen the menu on cancel?
actionInFlight : boolean               // a WS call is running
actionNotice : string | null           // "✓ …" / "✗ …" outcome card
menuOpen, menuIndex, menuSnapshot, menuTarget   // frozen menu (§11.7)
```

`feed()` dispatches keys through a **priority ladder** (order matters):
`resize` → `ctrlc` (universal disconnect) → `denied` (any key quits) → `login` gate → `/`-filter capture → **`Z` on ENGINE (pause every autonomous write, v0.72.0 — taken ahead of every card; acknowledged on the WORKING card and carried onto the next result when an action or CONFIRM box is up)** → **`actionInFlight` (swallow all keys but `Esc`, which detaches the action)** → `paramEdit` → **`pendingAction` (type-CONFIRM capture)** → **`actionNotice` (any key dismisses)** → **`menuOpen` (menu navigation)** → `a` (open menu) → shortcut keys → normal navigation.

#### Entry points → `beginAction`

`beginAction(kind, immediate, node?)` is the **single entry point for both the menu and the shortcut keys** (`session.ts`):

- It looks up the descriptor; for device-scoped actions it resolves the target — the **explicit `node`** when the menu supplies its frozen target, otherwise `actionTargetNode()` (the live selection). With no target it refuses with an on-screen `✗  <label>: no target node` card and a screen-specific reason, and returns `true` (the key is consumed, so the card is drawn on that keypress); it returns `false` only when the kind has no descriptor or no runner is present.
- `actionTargetNode()` resolves the target from **the screen's own cursor** (v0.24): the **Log** targets the *highlighted event's* node (matching what Enter would do), **Remedy** targets the *symptom under its cursor* — on that screen the cursor IS the action target — and **Overview**/**Detail** target the selected row. The aggregate screens (Topology, Heatmap, Controller, Interference) have **no node cursor** and return `undefined`, so a node action is REFUSED there with an on-screen reason instead of silently acting on whatever the invisible Overview cursor happened to hold. `p` is the one action that executes with no CONFIRM box, which is what made that fall-through a safety defect rather than a cosmetic one.
- **Only a `safe` action fired as `immediate` executes at once.** Everything else — and *everything launched from the menu* — sets `pendingAction` and clears `confirmBuffer`, arming the modal.

Shortcut mapping (`handleActionKey`, only when `enabled`):

| Key | Action | Path |
|---|---|---|
| `h` | `healNode` | arms type-CONFIRM |
| `i` | `reInterview` | arms type-CONFIRM |
| `p` | `ping` | `immediate=true` → **runs immediately** (safe) |
| `R` | `rebuildAll` | arms type-CONFIRM |
| `x` | `removeFailed` | arms type-CONFIRM |

Note there is **no shortcut for `refreshValues` or `stopRebuild`** — those are reachable only through the menu. And `p` is the *only* mesh action that skips confirmation, because a ping is a harmless reachability probe. `Z` on ENGINE (v0.72.0) is also immediate and needs no write-actions gate — it removes writes and sends nothing; resuming is the guarded direction (Controller 3 → `A` → *Resume automatic writes*, typed `CONFIRM`).

#### Type-CONFIRM capture

`handleTypeConfirmKey` (`session.ts`) is the arming box:

- `Esc` → `cancelConfirm()`.
- `Enter` → if `confirmBuffer === CONFIRM_WORD`, clear all confirm state and `void executeAction(a)`; **otherwise reset the buffer to empty** so a wrong/partial word must be retyped cleanly (no "almost-armed" state lingers).
- printable chars append, but only while `confirmBuffer.length < CONFIRM_WORD.length` — the buffer can never grow past 7 chars, so overtyping cannot smuggle extra input past the exact-match test. `\x7f`/`\b` backspace one char. Arrows/tab are ignored (you stay in the box).

`cancelConfirm()` drops the pending action; if it came from the menu (`confirmFromMenu`), it **re-opens the menu**, re-snapshotting a fresh target and item list (§11.7).

#### Execute → working → outcome

`executeAction(action)` (`session.ts`) sets `actionInFlight`, forces a full repaint (`WORKING` card via `centeredNotice`), then `switch`es on `action.kind` to the matching runner method (node-scoped verbs pass `action.nodeId!`). Any throw is caught into `{ ok:false, message }`. On resolve it clears the in-flight flag and sets `actionNotice` to `✓  <label>` or `✗  <message>`, shown as a `RESULT` card ("press any key to continue"). While in flight, `feed()` **swallows every key but `Esc` and `Z` on ENGINE** (the pause is taken ahead of the WORKING and RESULT cards, v0.72.0 review) so a second action can't be launched over a running one.

**`Esc` leaves it running (v0.72.0).** A route rebuild can take twenty minutes and a dispatched WS command cannot be recalled, so holding the terminal hostage bought nothing. `Esc` on the `WORKING` card (which now says `Esc: leave it running`) marks that action's sequence number detached, clears the in-flight flag and shows `◷ <label> — running in the background · its result will be in the Log (e)`. When the detached call resolves, its result is dropped from the screen — the runner's own ring lines already carry it — so it can never replace a newer card. After `Esc` another action can be started; the runner tracks every running rebuild or removal on its own, so auto-ping's `operator-action` stand-down lasts until the last of them settles. The RESULT card shows the reply's note (a heal's unreported return-route step, a config write queued for a sleeper's wake-up) under the verdict, and an *outcome unknown* as a yellow `◷`, not a red failure.

### 11.7 Security guards

The confirm flow is hardened against several concrete attacks and race conditions:

- **Frozen target at menu open.** `openMenu(scope)` captures `menuTarget = actionTargetNode()` (device scope only — a NETWORK menu has no device target) and `menuSnapshot = buildMenu(...)` *once*, at the instant the menu opens, and the cursor indexes into that frozen snapshot. Streaming Log events or a rebuild starting/stopping mid-menu therefore **cannot move a row — or the target — out from under the cursor** before the operator selects. `selectMenuItem` passes the frozen `menuTarget` into `beginAction`, so the confirm modal arms against exactly the node the operator saw when they opened the menu, not whatever the live cursor drifted to.

- **Re-lock abandons half-armed actions across the auth boundary.** `resetLogin()` calls `resetActionState()`, which nulls `pendingAction`, clears `confirmBuffer`/`confirmFromMenu`, closes the menu, and drops `actionNotice`. This runs on **both** a fresh login and the **idle re-lock**, so a half-armed *destructive* action can **never survive re-authentication** — a re-authenticated operator must re-open the menu and re-type `CONFIRM` from scratch. `actionInFlight` is deliberately left untouched: an already-dispatched WS command can't be recalled, so its outcome card is simply hidden behind the login screen rather than falsely cancelled.

- **Exact-match arming only.** Because the buffer is length-capped at `CONFIRM_WORD.length` and compared with `===`, the *only* string that arms is the literal `CONFIRM`. A wrong Enter wipes the buffer.

- **Read-only selection is explicit, not silent.** Selecting a mesh-action row while `!actions.enabled` closes the menu and posts `✗ Read-only — set write_actions_enabled in the add-on config to unlock actions.` — a keypress is never silently ignored. The identity answers and *Pause*/*Resume automatic writes* are exempt: they act on the add-on's own state and arm the typed `CONFIRM` on a read-only install too.

- **In-flight lockout.** All keys but `Esc` (detach) and `Z` on ENGINE (pause) are swallowed during `actionInFlight`, preventing double-submission. After `Esc` another action can be started; the ledger then credits neither of two overlapping actions on one node (§9.3).

- **Menu never offers a no-op.** The `rebuildAll`/`stopRebuild` mutual exclusion tracks live controller state, so the operator can't fire a rebuild-start while one is already running.

### 11.8 The `onOutcome` hook → M5 learning ledger

The runner's optional `onOutcome(kind, nodeId, ok, refusal?, origin?, sentAt?, aliveAtLaunch?)` fires **after each action resolves** (both success and failure paths of `run()`, for the actions that feed the ledger). It is wired in `index.ts` to `zwaveData.recordActionOutcome`, which attributes the action to the node's open episodes in the M5 outcome ledger.

`recordActionOutcome` (`zwaveData.ts`) is deliberately conservative about what becomes learning data:

- **Mesh-wide actions (`nodeId == null`) are dropped.** `rebuildAll`/`stopRebuild` cannot be credited to any single node's episode without confounding, so they are not attributed.
- **A failure becomes episode data only when it is a driver refusal** (v0.43.1). `run()` classifies each failure on the driver's own error: a `removeFailed` the driver refuses because the node is not failed is `'refused'`; anything else, a transient WS error included, is `'transport'` and is dropped (`if (refusal !== 'refused') return`). A refusal is recorded with `refused = true` against only the symptom kinds whose plan offered the action (`refusalScope`), so it yields `refused-misdiagnosis` for `ghost-suspect` and leaves the node's other symptoms alone (§9.3). Since v0.79.9 it does so after a ping on the same episode too: a refusal replaces an unrefused stamp.
- **Actions against an already-recovering symptom are skipped** — `recordAction` is passed a `skip` predicate over `this.pendingResolve`, so an action **launched after** the symptom went absent isn't credited with a recovery that was happening anyway (v0.72.0: dated from the launch, not the reply).

This is the one thread by which manual operator behaviour feeds the learning engine — and it is strictly *observational*: the ledger learns from what the human chose to do; it never chooses.

### 11.9 Authentication — the login gate

Two independent auth mechanisms protect the add-on. Keep them distinct:

1. **The TUI login gate** (`auth/loginPolicy.ts`) — username/password in front of *interactive TUI sessions* (SSH `:2324` and the xterm `/console`). This is the primary subject here.
2. **The HTTP/ws origin layer** (`auth.ts`, `createAuth`) — the CORS origin allow-list and the `/console/ws` upgrade origin check. **Actuating the mesh is gated by `write_actions_enabled` at the action layer, not here.**

> **Changed in v0.24.4.** This layer used to include `requireWriteAuth`, a Fastify preHandler described as protecting "future mutating HTTP routes" via Supervisor-sourced ingress, same-origin, or an `X-Zwave-Write-Token` header. It was registered on **zero** routes and had no caller — there are no mutating HTTP routes; every action goes through the TUI. Its bootstrap nonetheless wrote a long-lived token to `/data` on every boot. A control that authorises nothing while persisting a secret is worse than none: it implies a protection that does not exist. `requireWriteAuth`, `tokenEquals` and `loadOrCreateWriteToken` are gone. An existing install may still hold a stale `/data/zwave-write-token.txt`; it authorises nothing and can be deleted.

#### Trust model — ingress-trusted vs SSH-always-gated

The decisive line is in the `TuiSession` constructor:

```
authRequired = !!auth?.enabled && !preAuthenticated && (!trusted || !!auth?.requireOnIngress)
```

- **HA Ingress (sidebar)** connections are `trusted`. Home Assistant has already authenticated the user; the add-on recognises them by the `X-Ingress-Path` header **and** a Supervisor-subnet source IP. `isIngressTrusted(req) = !!headers['x-ingress-path'] && isSupervisorSource(req.ip)`, where `isSupervisorSource` tests membership of the address `supervisor` actually **resolves to**, pinned once at startup by `pinSupervisorAddress()` before the server listens (normalising IPv4-mapped IPv6). Resolution failure **fails closed**: nothing is trusted and the operator simply logs in.

> **Changed in v0.24.3.** This used to match the whole **`172.30.32.0/23`** hassio bridge — which is where every *sibling add-on container* lives, not just the Supervisor. Because `:8788` is ingress-only, every peer able to open that socket was already inside the `/23`, so the second term was always true and the expression collapsed to *"did the client send a header it chooses."* Any sibling add-on — or an SSRF in a third-party one — got a login-free operator session. The header **alone is forgeable** by any peer that can open `:8788` directly (any sibling add-on on Home Assistant's internal network), so the socket-peer pin (`trustProxy: false`, so `req.ip` is unspoofable) is what makes it trustworthy. Trusted connections **skip the login** unless `requireOnIngress` is set.
- **SSH (`:2324`)** is direct LAN and never HA-authenticated, so it faces the login gate in the SSH handshake itself (`authenticate()` in `server.ts`): a password checked against the gate's users, under the shared per-peer backoff below. While `auth_enabled` is off or no user is configured it refuses every login (`ssh: login from <ip> refused — the login gate is off or has no users; …`), so **over SSH the gate is mandatory.** A connection that got in is built with `trusted: false` and `preAuthenticated: true` (`startSshServer()`), so `authRequired` is false and the TUI opens with no second, in-band login.
- The `/console/ws` transport computes `trusted = isTrusted(req)` per upgrade (`registerWsConsole()` in `wsConsole.ts`). A connection that does not arrive through Ingress faces the in-band login only while `auth_enabled` is on; while it is off (the default) it opens the TUI with no login. Port 8788 is not published on the LAN, so such a connection can only come from Home Assistant's internal add-on network.

#### Password handling — scrypt, plaintext, constant cost

`createAuthPolicy(cfg)` normalizes every stored password to canonical `scrypt:<saltHex>:<hashHex>` **at startup** (`normalizeStored` → `hashPassword` with a 16-byte random salt, `SCRYPT_KEYLEN = 32`). Operators may configure either plaintext or a pre-hashed `scrypt:…` string in the `users` list; both end up as scrypt in the in-memory `byName` map.

`verify(username, password)` is engineered against **timing/user-enumeration** attacks:

- It looks up `byName.get(username) ?? dummyHash`, where `dummyHash` is a real scrypt hash of random bytes computed once at construction. A missing username therefore costs **exactly one scrypt**, identical to a hit — response time never reveals whether a username exists.
- The final return is `byName.has(username) && ok`, so the dummy path can never authenticate even on an astronomically unlikely scrypt collision.
- It uses async `crypto.scrypt` (via `scryptAsync`), never `scryptSync`, so credential checking **never blocks the single Node event loop**. The comparison is `timingSafeEqual`.

A failed login is logged as `auth: login FAILED for "<user>" from <peer> (n/max)` only when `knows(user)` says the name is configured; any other text in the username field is logged as `an unknown username` (v0.75.4). That line is the `/console` login's; a failed SSH login is logged as `ssh: failed login from <ip>`, with ` (unknown user)` when the name is not configured, and never names the user. A password typed into the wrong field must not reach the log, which the durable archive (§12.9) keeps for days. `knows()` is called after `verify()` and decides nothing, so it changes no response timing.

`parseUsers(json)` tolerates malformed input: non-JSON or non-array → `[]`; each entry needs a non-empty trimmed `username` **and a non-empty `password`**. Before v0.24.3 only the username was checked, so a row with a blank password became a real account whose password was `""` — and because `hasUsers()` then returned true, the fail-closed "no users configured" branch never ran.

#### Shared per-peer backoff

Brute-force resistance lives in a `throttle` map keyed by **peer IP**, shared across SSH + console so **dropping and reconnecting does not reset the budget**:

- `registerFailure(peer)` increments `fails`. Once `fails >= maxAttempts`, it arms an escalating backoff:

```
over  = fails - maxAttempts
until = now + min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** over)
BACKOFF_BASE_MS = 5_000   BACKOFF_CAP_MS = 300_000
→ 5s, 10s, 20s, 40s, … capped at 5 min
```

- `blockedMsFor(peer)` returns remaining backoff; `submitPassword` refuses **without spending a scrypt** while a peer is blocked.
- `registerSuccess(peer)` clears the record on a good login.
- The map is capped at `MAX_THROTTLE_ENTRIES = 4096`, evicting the oldest key, so a flood of distinct peers can't grow it unbounded.

Two attempt counters coexist on `/console`: the *shared per-peer* throttle above (survives reconnects), and a *per-session* `loginAttempts` — when the latter reaches `maxAttempts`, the session posts `Too many failed attempts.` and drops the socket via `onClose`. SSH uses the per-peer throttle alone: `authenticate()` checks `blockedMsFor` before any scrypt and refuses every try until the backoff ends. `maxAttempts` is `int(1,10)`, default `3`; sanitized as `max(1, floor(cfg.maxAttempts))`.

#### Idle re-lock

If `auth_idle_lock_min > 0`, an authenticated session with no keystrokes for `idleLockMs = idleLockMin * 60_000` (checked at the top of `draw()`) drops back to the login gate: `mode = 'login'`, `resetLogin()` (which, per §11.7, also abandons any armed action), a full retry budget restored, and the notice `Session locked (idle) — please log in again.` Only sessions that typed the in-band login re-lock — a direct `/console` session while the gate is on, or a sidebar session when `auth_require_on_ingress` is on. Trusted ingress sessions without that option are exempt (`authRequired` is false for them), and so are SSH sessions: they are authenticated in the SSH handshake (`preAuthenticated`), and the listener closes one only after 30 minutes with no inbound traffic (client keep-alives count as traffic). Separately, the web console closes any connection that has received nothing from the browser (no keystroke or resize) for `WS_IDLE_TIMEOUT_MS = 5 min` (§1), and the page reconnects 1.5 s later to a new session, which for a gated connection opens at the login screen: with `auth_idle_lock_min` at `0`, or at 5 or more, an idle gated console meets the login screen after 5 minutes. `idleLockMin` is `int(0,240)`, default `0` (never).

#### Fail-closed when enabled with no users

A dangerous misconfiguration — `auth_enabled: true` but an empty `users` list — is handled **fail-closed**. In the constructor, an `authRequired` connection with `!auth.hasUsers()` is put into `mode = 'denied'` with the message *"No users configured — set the 'users' option in the add-on config."*, and any subsequent key disconnects. The gate refuses access rather than silently allowing it. `index.ts` additionally logs `login gate WARNING: auth_enabled but no users configured — direct LAN access will be denied` at boot. (Trusted ingress connections, being exempt from `authRequired`, still get in — HA already authenticated them.)

The login capture buffers are themselves length-bounded (`loginUser` ≤ 64 chars, `loginPass` ≤ 128) and input is fully ignored while `verifying` is true, so keys can't queue behind an in-flight scrypt.

### 11.10 Configuration knobs

All values are HA add-on options (`zwave_tui/config.yaml`), bridged to env by the s6 `run` script and read in `config.ts`. Booleans use the numeric `1`/`0` convention.

| Option | Type / range | Default | Env var | Effect |
|---|---|---|---|---|
| `auth_enabled` | bool | `false` | `AUTH_ENABLED` | Require login on direct (non-ingress) TUI access; while off, every SSH login is refused (not skipped) and a direct web-console connection opens with no login |
| `auth_idle_lock_min` | `int(0,240)` | `0` | `AUTH_IDLE_LOCK_MIN` | Idle minutes before a web-console session that typed a login re-locks (SSH sessions never re-lock); `0` = never |
| `auth_max_attempts` | `int(1,10)` | `3` | `AUTH_MAX_ATTEMPTS` | Failures before backoff / session drop |
| `auth_require_on_ingress` | bool | `false` | `AUTH_REQUIRE_ON_INGRESS` | Also require login over the HA sidebar |
| `ssh_enabled` | bool | `true` | `SSH_ENABLED` | Serve the SSH TUI on `:2324`; logins need `auth_enabled` and at least one user, otherwise every login is refused |
| `users` | list of `{username,password}` | `[]` | `ZWAVE_USERS` (compact JSON) | Login credentials; plaintext or `scrypt:salt:hash` |
| `write_actions_enabled` | bool | `false` | `WRITE_ACTIONS_ENABLED` | Master gate for all nine mutating verbs (the seven mesh-maintenance verbs, device control and config writes) and for auto-ping; off = read-only monitor |

Internal (non-tunable) constants: `CONFIRM_WORD = 'CONFIRM'`; scrypt `SCRYPT_KEYLEN = 32`; backoff `BASE = 5_000 ms`, `CAP = 300_000 ms`; `MAX_THROTTLE_ENTRIES = 4096`; menu `LABEL_W = MENU_LABEL_W = 28`, badge field 13 cells; view clamps `cols ∈ [60,200]`, `rows ∈ [16,80]`.

### 11.11 Edge-case guard summary

| Guard | Where | Protects against |
|---|---|---|
| `!o.enabled` check inside `run()` | `run()` in `zwaveActions.ts` | Runner executing even if called with write actions off |
| Buffer capped at `CONFIRM_WORD.length`, `===` match | `handleTypeConfirmKey()` in `session.ts` | Overtyping past `CONFIRM`; partial/"almost" arming |
| `deviceCmd`/`entryCmd`/ping throw on missing id | `deviceCmd` / `entryCmd` / `ping` in `createActionRunner()`, `zwaveActions.ts` | Sending a command with no device/entry/ping target |
| `dummyHash` + `byName.has(...) && ok` | `createAuthPolicy()` → `verify`, `loginPolicy.ts` | Username enumeration by timing; collision auth |
| Explicit read-only notice on a locked mesh-action select (identity and Pause/Resume rows still arm the typed CONFIRM) | `selectMenuItem()` in `session.ts` | A keypress being silently ignored |
| Frozen `menuTarget` + `menuSnapshot` at open | `openMenu()` in `session.ts` | Streaming events / rebuild flips moving a row or target under the cursor |
| Keys swallowed while `actionInFlight` (all but `Esc`, which detaches, and `Z` on ENGINE) | `feed()` in `session.ts` | Double-submitting an action; after `Esc` a second action may start, and the ledger's overlap confound (§9.3) keeps it from taking the first one's credit |
| Login buffers length-bounded, input ignored while verifying | `handleLoginKey()` in `session.ts` | Buffer abuse; keys racing an in-flight scrypt |
| `mode='denied'` when enabled w/o users | `TuiSession` constructor, `session.ts` | Silently allowing LAN access on misconfig |
| Per-source-IP SSH cap (4) + idle reclaim + TCP keepalive | `telnet/server.ts` | One host taking every SSH slot; silent sockets holding slots forever |
| `rebuildAll`/`stopRebuild` mutual exclusion | `buildMenu()` in `actionsCatalog.ts` | Offering a no-op action |
| `resetActionState()` on login & re-lock | `resetLogin()` in `session.ts` | A half-armed destructive action surviving the auth boundary |
| Shared per-peer throttle, capped map | `blockedMsFor` / `registerFailure` in `loginPolicy.ts` | Reconnect resetting brute-force budget; map growth flood |
| `X-Ingress-Path` **and** the pinned Supervisor address | `index.ts`, `auth.ts` | A sibling add-on on Home Assistant's internal network forging the ingress header or ingress trust (`:8788` is not published on the LAN) |

### 11.12 Auto-ping — the autonomous writes (v0.30, extended v0.36)

> **One pause for every autonomous write (v0.72.0).** `server/src/zwave/autonomyPause.ts`. Auto-ping's three lanes — the dead-node ladder, the liveness sweep and the verification probes (bursts and the rtt-degraded confirmation) — and the refresh trial (§11.14, v0.75.0; it decides only while auto-ping's last pass was unsuppressed, and reads the pause directly) are everything this add-on sends on its own, and one switch stops all of them, the ladder included. It has two sources, and either pauses:
>
> - **The TUI.** `Z` on ENGINE pauses at once — no `CONFIRM`, and no write-actions gate, because it removes writes and sends nothing. Controller 3 → `A` offers exactly one of *Pause automatic writes* / *Resume automatic writes*; both take the typed `CONFIRM`, and both are answerable on a read-only install (they act on this add-on's own state, like the identity answers — `isLocalDecisionKind`). The pause is persisted in `/data/autonomy.json` and has no expiry.
> - **Home Assistant.** `input_boolean.zwave_tui_pause_autonomy`, which an administrator may create as a Toggle helper if wanted — the entity id must be exactly that. The add-on reads it from the `state_changed` feed and from the full `get_states` read (before the registry check, so it is read even before the registry loads) and never writes it; while the `state_changed` feed is down (§2.5, v0.79.7), from the full reads alone: after each rebuild of the feed set, every 10 minutes, and at the attempt that makes the feed. `on` pauses; `off` clears this source; a toggle last seen pausing that is **absent** from a full read stays paused (`missing`) — only a `state_changed` to nothing (a deletion) or a TUI resume forgets it. A missing toggle has no switch to turn off, so its exits are to recreate the helper (off) or to resume from the TUI, which forgets it; ENGINE and the resume notice say so.
>
> Resuming one source never lifts the other — except that a TUI resume forgets a toggle that has gone missing, which has no switch left to turn off (the menu offers *Resume* for that case too): a TUI resume while the toggle is on says `✓ Resumed from the TUI — still paused by Home Assistant`. **It fails closed** every way it can be unsure: an unreadable, malformed or unknown-version pause file reads as paused (says so at WARN, and is rewritten valid so the pause keeps its age); a toggle that has been seen and then reads `unavailable`/`unknown` pauses; a toggle last seen pausing (remembered in the pause file) pauses after a restart until this run reads it — the state feed can fail to start, and the dead-node ladder is exempt from the boot window; and a toggle missing from a full state read (Home Assistant lists `input_boolean` late at startup) stays paused if it was last seen pausing — only a `state_changed` to nothing, a deletion, forgets it. A state LIST older than an event already applied (a snapshot landing after a newer event) is ignored; events are always applied. The HA source's age is when this add-on first saw it pausing, kept through later readings and restarts of either side — not its `last_changed`, which Home Assistant restamps on every restart — so the 24-hour escalation cannot be postponed. Two things do not fail closed: a save that fails keeps the pause in memory only (logged at ERROR), and a rollback to an earlier version ignores `/data/autonomy.json` and runs unpaused.
>
> In `decideAutoPings`, `paused` ranks **below** `storm`, `no-capability-data` and `operator-action` — every suppressor above it sends nothing too, and the first two raise `binary_sensor.zwave_tui_degraded`, which a pause must not hide. It is decided after the dead-node pass, so escalation, which sends nothing, continues: a node that had already spent its budget — including one whose last step is an owed routed read, which a pause cannot send — is still announced as given up and still summons a person. Probes already out are still judged; nothing new is owed while paused (`requestVerification` refuses, and entering a pause clears `verifyOwed`); an after-window burst the pause refused is not marked sent, so it goes out if the confirmation window is still open when the pause lifts; and every episode open while the pause is what stops auto-ping is confounded (§9.3), because it got none of the reads the rest of the baseline gets. Each transition is logged once at WARN to the add-on log and the Log screen. ENGINE and `sensor.zwave_tui_engine` read the pause from its own state, not from auto-ping's last pass, so it shows the moment `Z` is pressed, before auto-ping's first pass, beneath a higher-ranked suppressor (`also paused …`), and with auto-ping off (`nothing to stop while auto-ping is off`); the masthead chip shows it on every screen, with its age (`⚠ AUTO-PING PAUSED 7h`), while auto-ping is running and nothing outranks it (with auto-ping off there is nothing to pause, so no chip), and drops it at once on a resume. ENGINE names who paused and since when, with a resume path that fits 80 columns, and the sensor publishes `paused_by` and `paused_since`. A pause older than `PAUSE_ESCALATE_MS` (24 h) raises `binary_sensor.zwave_tui_degraded` with the reason `automatic writes paused Nh (by …) — nothing checks the mesh` while auto-ping is running for it to stop — a transient suppressor ranked above it (a heal, a rebuild, the boot window) does not clear the alarm; a pause over an auto-ping that is off, disabled or behind the master gate changes nothing and raises nothing. Only a full state LIST can be stale: one older than an event already applied on this Home Assistant connection is ignored (and logged at WARN), while a `state_changed` event is always applied, whatever its stamp — so a backward step of Home Assistant's clock can never swallow the owner turning the pause on. The order resets with every connection and is never taken from the stamp in the pause file. The recommendation sensor does not call a Dead node "being worked by the ladder" while the ladder is paused or suppressed.
>
> **An operator's one-node rebuild or removal stands auto-ping down (v0.72.0).** While any `healNode` or `removeFailed` is awaited — each tracked on its own — and, after an *outcome unknown*, until its reply bound has passed, `ActionRunner.operatorActionInFlight()` is set, and `decideAutoPings` returns `operator-action` (below `storm` and `no-capability-data`, which raise degraded; reported as `boot-window` inside the boot window). A probe sent while the driver deletes and reassigns a node's routes measures the rebuild, and a death on it would be charged to the operator's action.

> **A probe's answer is judged from evidence, not from the call (v0.36).** The ping verb is `call_service button.press`, and HA's zwave_js ping button starts `node.async_ping()` as a background task and returns without waiting for it. (Through v0.64.4 this note said the button awaits the ping, which is wrong; the conclusion never depended on it — `async_ping` raises nothing when the node stays silent either way.) The service call therefore fulfils whether or not the node answered, so the `.catch` around it can only ever fire on "this node has no ping button" or a WebSocket transport fault — never on the outcome auto-ping exists to detect. Through v0.35 the two `did not answer` log lines were unreachable for their stated purpose. `judgeProbeAnswers` now asks the only question that can be answered: `ANSWER_GRACE_MS` (90 s) after a probe, did the node's `lastSeen` advance past the moment the probe was sent? A node absent from the roster is judged **neither** way — a roster gap is not evidence of a failed probe. **Consecutive misses are counted (v0.36.5)** and the line says which (`3rd consecutive miss`); any answer resets the streak, so the ordinal always means "in a row". Severity follows it: a **first** miss logs `info`, a **streak** logs `warn`. Measured on the reference mesh, healthy nodes drop some probes to ordinary transient loss — about 2 % of NoOp pings in the v0.36.5 sample, 0.24 % (2 of 817 NoOps to live nodes) in the 39 h driver log reviewed for v0.71.0 — and across 35 candidates probed two-hourly that is a steady drip, and warning on each would sit a stream of false alarm beside the genuine article and teach an operator to skim past both. Nothing is suppressed; a single lost packet is simply not called a warning.

> **Giving up is now SAID, not just done (v0.36.4).** `maxAttempts` is documented as "attempts per dead episode, after which we stop and leave it to a human" — and through v0.36.3 it did the stopping only. The gate was a bare `continue`, and because `attempts` resets solely when a node LEAVES Dead, a node that stays down was abandoned permanently and in silence. Observed live: node 23 exhausted 3/3 and auto-ping said nothing for the next 80 minutes, while the operator had no way to distinguish "given up" from "resolved" — both look like an absence of lines. The node was very likely revivable throughout by a single manual ping, which is in fact how it was eventually recovered. `decideAutoPings` now returns a `gaveUp` lane and the runner announces it at **error** severity on both destinations, once per outage (`gaveUpAnnounced`), re-arming when the node recovers so a device that dies again is reported again. A roster gap is not a recovery (v0.82.0): `trackEpisodes` keeps what it holds for a node off the roster until the data layer hands the node over (`drainDepartedNodes`) and drops its bookkeeping at the first tick after that, on the roster or off it: at the node's eviction, a device swap, its return from a gap as another node object (§2.3 **Device swap**), a home-id change (every node of the old network) and a `removeFailed` from the TUI that succeeded, once a roster poll no longer lists the node or reads its id anything but Dead (§2.8). The data layer evicts only at a roster poll that succeeds, so it holds a node for as long as the polls fail; a runner that let the node go on its own clock meanwhile would ping one back from a blink three more times. A runner with no departures wired does keep its own dwell, `ROSTER_DEPART_MS` (5 min, the eviction dwell), timed from the first tick the node is missing. So does any runner for an id handed over at a tick whose roster still listed it, until a newer roster lists it again (v0.82.0 review; the same roster read again while the polls fail is no newer): the hand-over is read live and the roster is up to one refresh (2 s by default) old, so a home-id change can be drained on a tick that still lists the old network, and no second hand-over comes for an id the new one lacks. A Dead episode or a summons the runner forgets is said at info (v0.82.0 review): `auto-ping: node N forgotten — <why>; its summons ends`, or `its Dead episode ends (attempt k/max)`; one ended by a reading of the node other than Dead (Alive, Asleep, Awake or Unknown) is not forgotten and is not said. The cause is `the data layer handed it over as gone (evicted, replaced or filed as another device, back not ready after a poll missed it, removed, or on another network)`, `off the roster for over 5m` or `it no longer reads as a listening node`. Through 0.81.0 one tick off the roster dropped it: a Dead node given up on that came back still Dead lost its summons, was pinged three more times and was given up on a second time for the same outage. A node excluded or removed outside the TUI keeps its summons until the tick after its eviction, 5 to 6 minutes after it left the roster while the roster polls succeed and later while they fail (through 0.81.0, the next tick). The ladder's pings and routed reads that mature while it is off the roster stay pending and are judged at the first tick it is back, or go with the rest of its bookkeeping (v0.82.0 review): dropped unjudged, a ladder ping that matured in a blink earned no routed read, and the give-up counted one read fewer. One is then credited only with a frame inside its answer grace, and is not judged when the node was heard only later: `lastSeen` is the newest frame alone, so a later one does not show that the probe was answered. A sweep, verification or manual probe that matures in the gap is dropped unjudged, as before. A verification probe owed to it is held owed while it is off the roster, for at most `VERIFY_HELD_MS` (10 min, §9.7). The give-up is the one auto-ping message that asks for action rather than reporting activity.

> **Unprobeable nodes open no episodes at all (v0.38.1).** The v0.38.0 split counter made the structural churn visible; one audit window later, a single sleeping sensor had closed 16 unverifiable episodes — every one unscoreable by construction, since no lane may wake the device to fill its windows. Episode opening is now gated on `isPingCandidate`, the same rule `node-down` already applied: the SYMPTOM still renders, only the pretence of an experiment is dropped. The structural counter and the resolve-time `unprobeable` flag remain, holding history and covering the one live edge — a node whose `isListening` flips mid-episode.

**Unscoreable-by-design is counted apart from unscoreable-for-now (v0.38).** `OutcomeStore.unverifiableUnprobeable(kind)` tracks episodes that closed `unverifiable` on a node no lane may probe, and REMEDY renders it as its own line (`○ N more on sleeping devices that cannot be probed — unscoreable by design, not a gap`). One counter conflated two different facts: thin evidence is fixable — more probes, a wider window — while a sleeping device can never be asked at all, so no effort changes the outcome. Reported together, the permanent kind silently drained the meaning from a signal built to flag the fixable one. Probeability is passed in at `resolve()` because it is a property of the device that only the data layer knows; the ledger cannot compute it.

**A closure line carries the DECIDING quantity, not only the floors (v0.40.2).** The per-window counts prove the evidence floors were met; they do not show why the verdict came out as it did — the rtt branch decides on medians, flap/s2/route on event counts, timeout on a rate. An audit put it plainly: a line printing only counts is equally consistent with `improved`, `no-change` **and** `worse`. Because a resolved episode is never persisted, that line is the only lasting record of the verdict's inputs, so it now carries the medians, event counts and timeout rate alongside them.

**Every closure shows its arithmetic (v0.38.2).** The episode-closure log line carries per-window evidence counts — `[before fresh=5 rtt=1 rssi=5 rate=y | after fresh=5 rtt=0 rssi=5 rate=y]`, `none` for an absent window — because a bare `unverifiable` names the verdict but not the failing floor. Production showed the need precisely: `rate-fallback` episodes scored six-for-six while `rtt-degraded` episodes on the same probed, answering nodes closed `unverifiable` three-for-three, and nothing in the log could say which of three candidate mechanisms starved the RTT count (the driver omitting the optional `rtt` field from statistics events, the sampling cadence collapsing distinct probes into one reading, or the before-window refinement stopping early). The counts make the next such closure its own diagnosis. **And the before-window's age (v0.80.1).** The before half ends with `age=Nm`, the minutes from that window's newest fresh sample (its newest sample when none is fresh) to the close (`WindowMetrics.endMs`: a sample is recorded on every sampling tick, moved counters or not, and a re-sample is no reading). `refineBefore` keeps the window with the most fresh readings, so a long episode can set readings a day apart against each other: on the reference mesh the only `worse` verdict in 66 h compared an opening burst with a closing burst 19.5 h later, and nothing on the line said so. A window built from samples with no time carries none, and the line prints no age.

**"We could not sample it" is not "it was brief" (v0.41.2).** The transient split below (v0.39) is right in shape and was over-claiming in practice. For an ECHO-ONLY node — one whose only fresh readings are its 120-minute sweep replies — the before-side floor of `MIN_OBS` is unreachable *whatever the symptom's duration*, so `transient` was **arithmetically guaranteed rather than measured**, and the closure line asserted "degraded state ended before its evidence floor" on evidence that could not distinguish that from "we only ever got one look". A production audit caught it on the first such closure in the wild. The one signal that separates the two is DURATION: an episode whose symptom stayed LIVE past `UNDERSAMPLED_AFTER_MS` after its dwell matured (5 min — the span of a full verification burst, so every opportunity the engine can create to fill the window has passed) and *still* did not reach its floor was limited by the device's reporting rate, not by the symptom's brevity. Those close as `undersampled`, counted apart, tagged apart on the closure line, and rendered as their own REMEDY and ENGINE rows. Genuinely brief episodes keep `transient`, which now means what it says.

**The confirmation window is not live time (v0.64.6).** The v0.41.2 rule measured duration open-to-resolve, and resolution waits out the 10-minute confirmation window (§9.2), so every closure measured at least ten minutes: `transient` could never be assigned, and every brief blink closed as "this node reports too rarely to reach the floor, whatever the duration". In about 50 h of live log, 6 of 6 starved closures were tagged `undersampled`, all on listening nodes; in each, the first absence came within about two minutes of the verification burst starting — three cleared after the first answered probe, three after the second. The split now measures the symptom's live span, from its dwell start (`dwellStartMs`, the first breaching reading) to the first tick it was seen absent (`absentSinceMs`), against `DWELL_MS + UNDERSAMPLED_AFTER_MS` (10 min). Anchoring at the dwell start, not at the episode's open tick, matters for exactly the case `undersampled` exists for: one breaching reading on an echo-only node ages out of rtt-degraded's 10-minute lookback strictly past that boundary whatever the tick timing, whereas an open-tick anchor would let one late or skipped tick relabel it `transient`. A caller that passes neither timestamp keeps the old meaning, so a store-level `resolve()` without them still reads as live until it resolved. A starved `quiet-node` closure (a before-window present but below its floor, an after-window meeting its own) always closes `undersampled`, never `transient`: its breach is silence, so a transmission in its before-window would have ended it, and that window cannot reach the timeout floor at any duration — a live-span label would only record how fast the verification probe landed.

**A transient blink is not an evidence gap (v0.39).** The arithmetic paid for itself on its first unverifiable closure — `[before fresh=1 rtt=1 rssi=1 rate=y | after fresh=5 rtt=5 rssi=5 rate=y]` on a node that answered all ten probes — and settled the three-mechanism question: the driver was delivering `rtt` on every fresh sample (eight windows observed, `rtt` equal to `fresh` in each), and probes were not collapsing. The starving side was the *before*-window, and correctly so: `refineBefore` stops refining the moment the symptom clears, because folding recovered readings into the degraded window would compare the node against itself healthy. A degradation that lasts one sample therefore freezes its before-window below `MIN_OBS` forever — *structurally* unverifiable, exactly the shape the unprobeable split (above) was invented for. `resolve()` now classifies it: an `unverifiable` verdict whose before-window failed its kind's floor while the after-window met its own is counted as `unverifiableTransient`, tagged on the closure line (`(transient — degraded state ended before its evidence floor)`), and rendered on REMEDY as its own `unscoreable by design` row — so the plain `unverifiable` counter again means only what it should: a gap more evidence could have filled. The per-side floors live in one exported `sideFloorMet` (factored out of `scoreRecovery`, which keeps only its comparisons and the joint tx-ratio check), so the verdict and the classification can never disagree about where a floor sits. This also explains the original rate-vs-rtt asymmetry in one stroke: `rate`'s floor is one fresh reading, `rtt`'s is three, so the same one-sample blink scores the first and starves the second.

> Considered and rejected: skipping the confirm burst once the before-window is frozen below its floor. The five probes are what fill the after-window on a quiet node, and without them the classification itself would misfire — the transient would present as an after-side starvation and land back in the fixable counter. Five probes (routed reads since v0.71.0) are a fair price for the taxonomy staying honest.

> **Probing is impossible for battery/FLiRS nodes, and their episodes are permanently unscoreable.** `isPingCandidate` is `!isController && isListening === true`, so a sleeping device is never swept, never verification-probed, and never remediation-probed — waking one every cadence to ask whether it is alive would flatten it. The consequence is worth stating because it bounds everything above: the verification machinery of §9.7 helps quiet-but-**listening** nodes only (35 of 39 on the reference mesh), and an episode on a sleeping node closes `unverifiable` **by construction**, for a reason that is neither a fault nor fixable. Note that this dilutes the "could not be scored" counter (§9.7), which was built to flag evidence *starvation* — a fixable condition — and now also accumulates this permanent, expected one.
>
> **Those nodes have no liveness coverage from either layer (v0.65.0, live audit).** The driver marks a node Dead only when a transmission it attempted fails, and it rarely attempts one to a sleeping device (a FLiRS device gets a NoOp at each driver start and Supervision replies, and can be marked Dead from those; a Wake Up device is never marked Dead); this add-on never sweeps them, and `quiet-node` is gated on `isListening === true`. So a battery sensor that stops reporting altogether is invisible to both. On the reference mesh that is 3 of 39 nodes (two motion sensors reporting every ~71 min, one every ~61 min). The audit measured their cadence over 49 h: **zero missed slots** — no gap on any of the three exceeded 1.01x that node's own median — but the jitter around the period is percent-scale, not a fraction of a percent. Worst gap over median: ~71.19 min +0.39 % (5 gaps outside 0.1 %), ~71.28 min +0.00 % (none), ~61.04 min +0.93 % (4), with the outliers scattered across both days rather than clustered on the driver restarts or the 07:00 UTC blackouts. That is the data the original design note lacked when it worried that watching sleeping nodes would make "every sleeping sensor a standing alert", and it says which watch is safe: one keyed on a MISSED SLOT (say 1.5x the node's own measured period) is cheap and low-false-positive, while one sized on the period's jitter must allow several percent — a tenth of one would have alerted nine times in 48 h on a mesh this audit calls healthy. It was built in v0.73.0 as `missed-report`, keyed on the interval each device DECLARES rather than on a measured period (below).

> **Repeated frames (v0.74.0).** A node that does not hear the controller's acknowledgement sends the same frame again, and the driver drops each S2 copy as a duplicate (`Dropping message with invalid payload (Reason: Duplicate command …)`, logged with the node's context). The driver-WS client matches that line in the log stream it already receives and keeps only the node id and the time. A **burst** is 5 or more drops from one node within a minute; `repeated-frames` (watch) fires after the usual dwell while the node has had 2 bursts in 24 h, or one burst of 15 or more, and never on a Dead node. Drop times are kept in memory only, so a restart starts the count again. A burst's minute starts at its first drop, and the symptom holds for the 24 h its bursts stay inside the lookback, so the recommendation sensor can name the node for most of a day after one large burst. It opens no ledger episode: a 24 h count is not a per-sample metric, and an episode would queue verification reads to the node whose link is failing. When the log lane is dark, ENGINE says that s2-desync and repeated-frames detection are both off. On the reference mesh, over two measured days, one dimmer switched by an automation repeated one reply 20 times in a minute (flagged), and four other nodes each had one burst of 5–13 (not flagged). The plan leads with the physical path (a direct-link card for a Long-Range node); a route rebuild is offered only blocked, because it helps only after the path changed (RESEARCH §4.1).

> **The missed-report watch (v0.73.0).** A sleeping node (`isListening === false`) raises `missed-report` when it has been silent past **1.5×** the report interval it declares (`watch`), or past **2.5×** (`warn`), after the usual dwell. The declaration is read from the driver's value DB: a Wake Up interval (Command Class 132, seconds), or else a Configuration parameter whose label contains "heartbeat" and whose unit is seconds, minutes or hours. It comes from the driver-WS state dump, or from the node's `ready` event when the node was still interviewing at dump time (v0.73.1), and then from the value events for that one value. A silence that spans a controller radio-off (the nightly NVM backup, seen as `Turning RF on` in the driver's log stream) gets one more interval, because a heartbeat sent then is lost and not retried. The same extra interval applies when the log stream was not watched throughout the silence (a storm pause, a silence, a stretch below `info`; v0.76.0). A node is **watched** only while it sleeps, is not Dead (`node-down` owns that), declares a readable interval above 0, has been heard at least once, and the driver-WS link is live. `sensor.zwave_tui_engine` publishes `sleepers_watched` and `sleepers_total`, and ENGINE's `SLEEPERS` row counts the watched sleepers and names those that are not, with why, as many as fit the width (the rest shed as `+N`). A node whose sleep flags are not known yet is not counted as a sleeper (v0.73.4). A raised `watch` or `warn` holds until the node reports again or its declared interval changes: a radio-off or a log-stream gap that arrives after a threshold was crossed cannot explain the miss that crossed it, so it no longer clears the symptom (v0.73.4). Nor does a stretch in which the node cannot be watched (v0.82.3): while the driver-WS link is down, or a restarted driver has not read the node's values yet, a shown `missed-report` stays and its card says that it cannot be checked now, unless Home Assistant's own statistics show that the node was heard. While the node reads Dead it stays until `node-down` is raised, 90 minutes later for a sleeping device found Dead at a driver start, and is then handed to it (`handed to node-down` in the Log), dated from the missed report. Through v0.82.2 each of these ended it, logged as `cleared`. An interval switched off (0) ends it: no report is expected then. Nothing is learned from traffic. A learned cadence could not tell a device's timer from a household routine (a lock used twice a day, a door sensor): two adversarial design rounds each found new false alarms in the rules added to separate them. So a device that declares no interval is not watched, and says so. On the reference mesh the three sleepers declare `Heartbeat Interval` 70, 70 and 60 min, and run about 1.7 % slow (~71.2 min for 70), well inside the 1.5× margin.

> **Measurement probes never reach the ledger (v0.38.1).** The sweep and the verification probes (bursts and the rtt-degraded confirmation) ride non-learning verbs — `ActionRunner.probe`, the same NoOp ping with `learn=false`, and since v0.71.0 the routed read `routedRead(n, 'probe')`, also `learn=false` — while only the dead-node remediation ladder keeps the learning `ping` verb. (Not being RECORDED as a treatment is not the same as not being one: a read can re-route a node, and v0.71.0 confounds the episodes that could clear by that alone — see *A measurement can change the route it measures* below.) This closes an audited defect: all three lanes shared the learning verb, so every sweep and every verification probe stamped `ping` as the remediation action on any open episode (the open-burst fires within a minute of every episode opening, and first-action-wins), which meant **not one scoreable "(no action)" closure existed in the entire retained log**. The control arm was structurally starved, `baseRate` stayed null, and `expectedEfficacy` was uncomputable — the measurement instrument was the recorded treatment. With the split, a symptom that clears under measurement probes alone now feeds the CONTROL arm, which is what finally makes "helped vs self-healed" answerable for listening-node kinds.

> **The liveness sweep asks EVERYONE (v0.37).** Through v0.36 the sweep probed only nodes that had gone quiet past `staleMs`, on the reasoning that a talkative device proves itself and costs nothing to skip. That is true for *operations* and fatal for *measurement*: a reply rate sampled only when a node happens to be silent describes how talkative the node is, not how reachable. From v0.37 every listening non-Dead node is asked on the same cadence, and the outcomes are persisted per node in `NodeCoverage` (`probesAsked` / `probesAnswered` / `probesSelfProven`), surfaced on NODE DETAIL. The measured cost was small enough to settle the trade: on the reference mesh all 35 listening candidates were already crossing the silence threshold, so "ask everyone" is barely more traffic than "ask the quiet ones". The cadence gate remains and is now the only one — without it an unreachable node never refreshes `lastSeen`, stays permanently due, and is re-probed every tick. `probesSelfProven` records the probes where the node had **already** communicated within the cadence: a bare answered/asked ratio cannot distinguish a device whose own traffic keeps proving it alive from one whose only evidence is the probe. This is what the driver's `Dead` flag cannot supply, being set REACTIVELY — only on a failed transmission — so a node nobody addresses reads Alive indefinitely.

> **Self-proven means the node's OWN voice, not the add-on's echo (v0.40).** A probe answer advances `lastSeen` too, so the cadence-only definition counted the node's reply to the *previous sweep's probe* as it speaking on its own — the audit's tell was the line "already heard 120m ago on its own — confirming", a full staleness threshold of silence described as confirming. Worse, for quiet-but-answering nodes the confirming/unheard split was decided by sub-minute scheduling timing and was STICKY per node, so physically identical devices accrued opposite persisted `probesSelfProven` counts. Self-proven now additionally requires `lastSeen` to have advanced strictly PAST what the add-on's own last answered probe put on the record (`lastProbeSeen`, written at judgment). The sweep line gained a third honest state for the echo case: *"nothing heard since our last probe reached it Xm ago — probing for its own voice"* ("past our last probe's answer" through v0.82.0) — worded as exactly what is known, because the attribution value is stamped at judgment time (up to ~2.5 min after the probe) and a node's own report landing inside that ambiguous window is attributed to the probe (conservative: under-credits, never fabricates).

> **Traffic outranks the driver's Dead flag (v0.42.0).** `status === Dead` is the driver's REACTIVE opinion: set when a transmission fails, cleared only when one succeeds. It is not a measurement of reachability, and the engine used to treat it as one. On the reference mesh, one mains node ignored **six consecutive pings over ~12 hours** — the ladder's three, a manual one, and two more after a restart re-armed it — and was declared `node-down`; it then answered an ordinary on/off command immediately and came back reading grade A with +25 dB of margin. The ping button issues a NOP, and that device does not answer NOPs. Every conclusion downstream — the Dead status, the ladder, the give-up, the symptom — was drawn from the one frame it will not reply to. So the dead lane now skips any node **heard from inside the dwell**: no remediation budget spent, no human summoned, and the stale flag announced once per outage (*"reads Dead but was heard from within the dwell — trusting the traffic over the flag"*) rather than silently skipped, which would be worse than the old behaviour. A genuinely silent Dead node is still remediated exactly as before — the guard must not swallow the case the ladder exists for, and a test pins that. The give-up message was corrected in the same release to report what it MEASURED (*"did not answer N pings … that means it ignored N NOP frames, NOT that it is unreachable"*) and to lead with operating the device, which is a stronger reachability test than any number of NOPs.

> **A probe that never left is never judged (v0.40.2).** `zwaveActions.run()` catches its own errors and **returns** `{ ok: false }` — it does not re-throw. Every probe lane guarded its launch with `.catch(unpendProbe)`, which therefore sat on a promise that could not reject: `unpendProbe` never executed in production (zero "could not be probed" lines across the 1206 probes in the retained log; the defect is older than that window — it is simply where it was measured), and every add-on-side failure — HA WS down, Core restarting, no ping button — was judged a moment later as **the node** failing to answer. An audit caught it red-handed: during a Core restart a node logged `did NOT answer` while never going Dead, because the button press never reached HA and the driver never attempted a transmission at all. Three costs, worsening: the log blamed the device while the real transport error went only to the in-memory event ring; `probesAsked` incremented without `probesAnswered`, permanently poisoning a persisted counter the Detail screen colour-codes; and in the dead lane `noteAttempt` fires *before* the call, so the ladder spent a node's 3-attempt budget on packets that were never transmitted. `settleProbe` now treats a resolved `ok:false` exactly like a rejection — the probe is withdrawn from judgment, and the dead lane **refunds** the attempt it booked (captured before `noteAttempt`, or the refund hands back the value the attempt just spent). The backoff clock is deliberately **not** refunded, and launch failures carry their own bounded budget: the first cut of this fix returned both, which put `tries` back to 0, made the ladder index `BACKOFF_MS[-1]` → `undefined`, and turned a persistent launch failure into a once-per-tick ping loop with the give-up unreachable — 190 pings in 200 simulated minutes, caught by pre-release review. Exhausting the launch budget announces itself apart from a node that was genuinely asked and stayed silent, because the fault is on the add-on's side, not the device's. A launch failure reported after the tick that ended its outage (the node read alive, or the runner forgot it) gives nothing back (v0.82.0 review): a ping can fail up to a tick's send spread plus Home Assistant's own timeouts after its tick, and a device handed over on the id began its ladder at attempt 2 with one launch failure. A routed read's refund is skipped the same way, and a ladder ping judged unanswered on a node that no longer reads Dead earns the next outage no read.

> **Only the fixed-cadence sweep feeds the persisted reply rate (v0.40.2).** Verification bursts and dead-remediation probes are symptom-correlated: opening an episode injects up to ten extra probes and going Dead injects near-certain misses, all into the same denominator, so a node under investigation accrued 22 probes against every peer's 13. That destroys the one comparison the counter exists for — the v0.37 rebuild's whole point. Each pending probe now carries its `ProbeLane`, and only `'sweep'` reaches `recordProbe`. **The persisted counters are deliberately NOT migrated**: `probesAsked`/`probesAnswered`/`probesSelfProven` in `/data/evidence.json` keep whatever they accrued under the old all-lanes definition, so a long-lived install's ratio blends two definitions until the old contribution stops mattering. Resetting them would destroy real history to tidy a display ratio; the honest trade is to keep the history and record the discontinuity here. Misses in every lane still log and still move the miss streak: a miss is a miss. **The frame is recorded too (v0.71.0).** An answered NoOp means the controller reached the node on a stored route; an answered routed read means it reached it by any route it could find in one send, including one it computed. So the store keeps the read subset apart (`probesReadAsked` / `probesReadAnswered`, persisted as `ra`/`rk`) beside the unmigrated lifetime pair, and NODE DETAIL splits the ratio by frame on a **Frame** row; a read-era rate approaches 100 % and stops showing weak stored routes, whose signal moves to the **Rerouted** row (`probeReroutes`, `rr`: sweep reads whose stored route failed on the way and were delivered by another).

> **A driver restart is a third party's probe (v0.65.0).** zwave-js pings the whole mesh itself as it comes up, which advances every node's `lastSeen` within seconds — evidence this add-on did not produce and cannot attribute. Read as the node's own voice it becomes a `self-proven` credit, and the 2026-09-15 audit counted 28 of them across two driver restarts in 23 h, into the same persisted, never-decaying counter v0.40.2 was written to protect. A `lastSeen` that lands inside the driver-restart burst (`DRIVER_BURST_MS`, 2 min, plus a 5 s lead) is therefore classed `attribution-unknown` and credits nothing.

**The window has TWO anchors, because one of them is missing exactly when it is needed (v0.65.0 review).** The driver-WS version handshake is the precise signal, but a driver restart is the event most likely to take that link down: in the audit the *second* restart's reconnect ladder stopped after attempt 2 and never handshook again, so anchoring on it alone would have caught 3 of the 28 credits and left the other 25 exactly as they were. The `zwave_js` config-entry reload is the teardown half of the same restart, it is observed on the HA socket (which stayed up), and it lands seconds *before* the driver's ping burst — so `driverReconnectedAt()` reports whichever of the two is later. The window is BOUNDED on purpose, and bounded by construction: it is measured from the anchor, so a stale anchor matches nothing and neither signal can suppress self-proof for the life of the process. The handshake also moves at this add-on's own first connection and at a reconnect after its own liveness teardown. At the add-on's start that withholds nothing, since the boot window has sent no probe yet; after a liveness reconnect it withholds the self-proven credit of a probe answered inside the burst window, as a driver restart would. `node-down`'s start window does not read this anchor (v0.79.3): it reads the known driver starts (§7.2.4).

> **Unknown attribution is never credited (v0.40.2).** `lastProbeSeen` is per-process, so the first sweep after a restart cannot tell the node's own traffic from the previous process's probe echoes. v0.40/v0.40.1 resolved that ambiguity as "on its own" and credited it — measured cost: 35 fabricated `confirming` labels and 35 false self-proven credits into a persisted, never-decaying counter, once per boot, fleet-wide. The sweep now says what is actually known (*"heard Xm ago, but this run has no probe attribution yet — not credited"*) and credits nothing while attribution is unknown — a node that genuinely speaks on its own before any probe of this run has been judged is left uncredited too, which under-credits rather than fabricates.

> **The sweep runs in bursts, and a restart re-probes every node once — both on purpose.** The cadence gate (`lastStaleAt`, one probe per node per `staleMs`) is per-process, like attribution. A mesh probed back-to-back once stays synchronised, so the sweep settles into bursts — on the reference mesh 35 probes a minute apart, then about 86 minutes idle — and a restart makes every node due at the end of the boot window, re-probing all of them even if the previous process asked minutes earlier. A node handed over as gone is new to the runner in the same way (v0.82.0): after a home-id change each listening node is swept again, one a minute, and a replacement Home Assistant files as another product can be swept twice, once back on the id and once at the registry load. Neither costs what it appears to. Every node is still asked every 120 minutes to within a second, so per-node detection time and total airtime are unchanged by the bursts; even spacing would buy nothing but roughly 800 extra log lines a day (the trace line fires on every probing tick). The restart burst costs one extra probe per node per restart (a routed read since v0.71.0) — about 0.2 % of a normal week's airtime — and buys the two things a restart most needs: this process's probe attribution re-established for every node within about half an hour, instead of up to 120 minutes during which every sweep would read *not credited*; and a fresh reachability check of the whole mesh at exactly the moment a host reboot or an update may have changed it. Seeding the cadence from the previous run would remove the extra pings and both of those. Comparability, the reason the sweep asks every node (v0.37), is untouched: every node receives the same one extra probe.

The echo label is routed by attribution alone, never by the staleness threshold (v0.40.1): the first production audit of v0.40.0 caught the recency gate splitting one physical situation — a node answering every probe, silent otherwise — into "echo" at 119 minutes and "unheard for 120m" at 121, on sub-minute scheduling jitter, sticky per node. "Unheard" is reserved for a node this run can actually judge silent (v0.66.0): one with nothing on record at all, or one heard on its own past the answer to the add-on's last probe and then quiet past the threshold. With no probe attribution yet — the first sweep after a boot — an old `lastSeen` is `attribution-unknown`, not `unheard`, because `echo-only` cannot be ruled out: at one boot in the 2026-09-17 log review 24 nodes were booked `unheard`, and all 24 read `echo-only` at their next sweep. Two accepted residuals, documented in the state comment: that swallow window, and the in-memory map resetting on restart (the first sweep per node after a boot is attribution-unknown and credits nothing, v0.40.2). The pre-release review also removed same-tick twin probes: a node owed a verification probe is dropped from that tick's sweep — the verify probe is the same frame (both lanes choose it through one `frameOf`, v0.71.0) and answers the sweep's question, while twins shared one timestamp, let a transport failure withdraw the wrong lane's pending entry, and double-counted one silent instant as two misses.

> **Every probe gets its own judgment (v0.40).** `awaitingAnswer` was a single per-node slot, and burst spacing (60 s) runs under the answer grace (90 s) — so each new probe overwrote the pending judgment before it matured, only the LAST probe of every 5-probe verification burst was ever judged, and a node dying mid-burst had five consecutive misses logged as one "1st consecutive miss". Pending probes are now a per-node LIST; every matured entry is judged oldest-first, so the miss streak and the persisted reply rate see all of the traffic. Each entry also CARRIES its own self-proven flag — the per-node flag slot had the same overwrite disease, a newer sweep rewriting the flag before the older probe was judged. Non-sweep lanes (dead-remediation, verification) carry `self: false`: the flag answers a question only the sweep asks.

> **Verification probes ride this same runner (v0.36).** The outcome ledger requests them (§9.7), and since v0.78.0 the `rtt-degraded` detector requests one-probe confirmations (§7.2.4); they are cleared by `decideAutoPings` alongside the remediation and liveness lanes precisely so they inherit every gate rather than opening a second, less-guarded path to the mesh, and they are logged to **both** destinations at info, like every other autonomous write here. (v0.36.0 put them on the server log at debug only, on an estimate that did not survive contact with the mesh — roughly 60 verification probes per 39 hours against ~635 liveness probes is about a tenth more, not a flood — and the cost showed up immediately: the v0.36.0 deploy could not be verified from the container log at all. Corrected in v0.36.1.) The per-probe **answered** confirmation stays at debug: several hundred lines a day saying "as designed" is the noise that trains an operator to stop reading. The **unanswered** case is the signal, and it reaches both destinations — `info` for a first miss, `warn` from the second consecutive miss (v0.36.5).


> **When a Dead episode starts (v0.50.0, corrected v0.64.3).** The dwell is measured from `deadSince`, and what `deadSince` means depends on whether this run has seen the node alive. A node that is already `Dead` the first time the runner looks is dated from the driver's `lastSeen`: it has been down at least since it was last heard, and dating it from start-up handed it a fresh outage on every deploy (v0.50.0). The value is clamped to `now`, so a future or absent `lastSeen` cannot invent an outage older than the add-on's uptime. A node the runner has observed `Alive` is dated from the tick it is first seen `Dead` (v0.64.3). Its `lastSeen` is only its last transmission — about two hours old for a healthy node, because the liveness sweep runs every two hours. Backdating to it made every observed death skip the dwell entirely: in 50 h of live log, all six ladder probes fired one 60 s tick after the sweep miss that caused the death. Only `Alive` counts as observed, because `trackEpisodes` runs on every tick whether or not the roster is ready, and `Unknown` proves nothing. The mark is dropped when the node leaves the network (v0.82.0: at the first auto-ping tick after the data layer hands it over, however long the roster polls fail; only a runner with no departures wired, or an id already handed over, times it out on `ROSTER_DEPART_MS`, see "Giving up" above; through 0.81.0 at the first tick it was missing), so a device included on the id after that is a first sighting again. One the roster of the hand-over's own tick reads `Alive` was seen alive, so it keeps a mark (v0.82.0 review; that roster can be one refresh old, so after a home-id change drained on it the reading, and the mark, can be those of the old network's node): without it, a replacement that died on the sweep that same tick sent it was dated from the failed device's `lastSeen`, past the dwell a minute after it died, and the kill was neither counted nor followed by the hold. And no outage on a handed-over id is dated from before the hand-over (`departedAt`): a replacement that arrives `Dead` waits out the dwell from there. A replacement whose gap no poll saw, or which is back Dead and not ready where the failed device was not ready either, is not told apart until a registry load shows the swap (§2.3) and keeps it.

> **A sweep kill is not an outage (v0.64.4).** The ping verb is a single-attempt, ACK-only NoOp (transmit options `0x01`: no AutoRoute and no Explore bit — fixed by zwave-js-server, which calls `node.ping()` with no argument), so on a marginal hop the probe itself fails and the driver marks the node `Dead` on that frame. Of the six Dead flags the add-on saw outside a host reboot in 49 h on the reference mesh, five landed 0.26–1.74 s after a liveness-sweep probe, and the next ping reached the node in 30–50 ms; the sixth came 26 minutes after its sweep, from a node heard inside the dwell, and healed itself within two minutes. A quiet mains node that nothing else addresses cannot heal itself, so under v0.64.3 each sweep kill became 11 minutes Dead, a critical `node-down` and six minutes of `degraded`. `trackEpisodes` now settles the case on the tick it first sees a watched death: every pending probe the node has not answered — not heard since the probe's `at`, the judgment's own test applied early — is booked as a miss there and then (logged, added to the miss streak, and for the sweep lane passed to `onProbeResult`). If the newest of them was a **sweep** probe — or, since v0.71.0, a **verification** probe — the node joins `probeDeath` (keyed by that lane), which exempts it from the dwell and stops traffic heard *before* the death from counting as "heard within the dwell" — the failed probe is the newer evidence. Through v0.70.0 a verification burst did not earn the exemption, because it keeps probing: an immediate retry handed it a live node to kill again, and kill–revive–kill is enough crossings for a critical `dead-flap` whose episode requests another burst. The post-kill hold now bounds that loop instead (next note). A manual ping still does not (see the v0.64.5 note below). `deadSince` keeps the observed death, and the mark clears on recovery and when the node leaves the network, as the watched-alive mark does (v0.82.0). Booking at the death instead of at `ANSWER_GRACE_MS` also closes a credit leak present from v0.50.0 to v0.64.2 — the ladder's retry revived the node inside the grace, and the probe that killed it was booked answered — which NODE DETAIL discloses under **Probes** until `creditEpoch` retires the caveat for a node first seen after it. The probe nearest the death decides: an older sweep entry still pending after an ordinary lost reply lends no exemption to a manual kill (through v0.70.0: to a verification-burst kill). The two residuals this note once listed are closed in v0.71.0: a death that heals inside one 60 s tick is seen from the status feed, and a burst can no longer find the revived node inside the hold.

> **Verification kills, the hold, and deaths between ticks (v0.71.0).** A verification kill now gets the immediate retry a sweep kill has had since v0.64.4. The dwell was the only thing stopping a burst from killing its node again, and it cost the availability it guarded: on 2026-09-22 a verification probe killed a working outlet, the burst's own earlier answers — traffic from *before* the kill — filed it as "talking", and it read Dead for 101 minutes until a switch command reached it. Three rules replace the dwell as the brake:
>
> - **The hold.** When a node recovers from a death on the add-on's own sweep or verification probe, it gets no sweep and no verification probe for `PROBE_KILL_HOLD_MS` (15 min), timed from the RECOVERY. A kill and its revival are two Dead crossings; `dead-flap` needs three inside 10 minutes; so the add-on's own probing cannot produce one. (Timed from the kill, a late revival would leave room for the third.) A held node's verification burst is left **owed**, not drained — `drainVerifyRequests(now, skip)` skips it — so the ledger's budget is not spent on probes that are never sent (the v0.36.2 disease). The dead ladder is never held: an unprovoked death inside the hold still gets its dwell and its pings.
> - **The count.** Each own-probe kill is kept per node for `PROBE_KILL_WINDOW_MS` (24 h, across recoveries). The second inside the window raises ONE warning — *"went Dead on this add-on's own probes 2 times in 24 h … its routes are marginal"* — and ENGINE tracks the node with `N own-probe kills 24h` and, while it lasts, `probes held Nm`. A manual ping's kill is never counted.
> - **Deaths between ticks.** `trackEpisodes` level-samples status once a tick, so a death that clears inside one tick never reached it. Two things revive a node that fast: any frame FROM a Dead node marks it Alive, so a node that reports on its own clears a NoOp kill by itself; and a Get can clear its own — the node takes it, its ACK is lost, the driver marks it Dead on the NoAck, and the node's Report marks it Alive again within a second. The event feed already counted both crossings into `dead-flap` and the confound guard, so zwaveData now also queues every Alive→Dead transition with the node's `lastSeen` at that moment (`drainDeadEvents`, from the node's one Dead-boundary count, which any of its status feeds and each roster reading move since v0.79.8, §2.6; through v0.79.7 from the status feed or, for a node without one, the roster diff), and hands a death to the runner only once that count has seen it CLEAR — a Dead node the 2 s roster has not caught up with is left to `trackEpisodes`, which would otherwise book it a second time. The runner reads the queue after `trackEpisodes` and blames a death the tick did not see on the add-on's probe only by `settleProbeDeath`'s own test: the newest pending sweep or verification probe sent up to `ANSWER_GRACE_MS` before the death that the node had NOT answered by then. Such a death is counted as an own-probe kill and starts the hold. A routed read revived within `READ_REPORT_REVIVAL_MS` (5 s) of the death — inside the Get's own report timeout — stays pending and is judged ANSWERED: that revival was its Report, and a Report proves the Get arrived (*"went Dead Ns after our sweep routed read and was Alive again before the next tick (revived 0.3s later — a lost ACK, most likely: its Report revives it)"*). Anything else is settled there and then as a MISS: a NoOp gets no reply, and a Get whose NoAck was not followed at once by its Report was not delivered, so whatever revived the node — its own report, another sender's acknowledged frame — was not an answer, and crediting it would reopen the v0.64.4 credit leak. A death on a node whose statistics feed is not live is not blamed at all (`feedLive`): without that feed's `lastSeen` at the death, an answered probe cannot be told from an unanswered one. A read booked this way is marked (`killBooked`), so neither a second death inside its grace nor a later tick that sees the node Dead with it unanswered books it again. The deaths are judged even when the node is Dead AGAIN at the tick on a later death: `trackEpisodes`, reading the `lastSeen` the revival moved, cannot book the first one, and nothing can be booked twice, because `settleProbeDeath` removes every probe it books and an answered probe fails the at-death test.
>
> A read that goes unanswered is a sweep or verification **miss**, never a ladder read: its line ends `— sweep routed read` (every miss line now names its lane and frame), it feeds the reply rate as a missed READ, and it owes no ladder read — the ladder pings first. The immediate retry is the ladder's learning ping, because that ping is the episode's recorded treatment; when it goes unanswered the v0.70.0 routed read follows. A revival by that read in an episode that began on the add-on's own measurement probe does not spend `READ_REVIVAL_CAP`: that cap bounds a loop in which a NoOp keeps killing a device the read keeps reviving, and a measurement kill is bounded by the hold and counted apart. (Whether the episode began that way is captured when the read is launched, because recovery clears `probeDeath` before the read is judged.)

> **A measurement can change the route it measures (v0.71.0).** A NoOp can use only the stored routes; a routed read can also be delivered on a route the controller computes, and a successful Auto Route delivery can become the node's new last working route. v0.38.1 kept the measurement lanes from being RECORDED as a treatment; it never stopped a probe from BEING one. So zwaveData attributes a route change to the add-on's own probe only when all three hold: it arrived with that measurement probe's OWN TX report; that probe was a **routed read**; and the new `lwr` carries `routeFailedBetween`, which zwave-js sets only on a TX report whose route failed on the way (Node.ts `updateRouteStatistics`). zwave-js rewrites `lwr` from EVERY frame's TX report, so a time window alone would hand the measurement read the failover of the ladder's retry, an operator's ping or an automation's command sent inside the same 90 s. The read's own report is taken to be the first TX report for the node after the stamp (`onMeasurementSent`, taken before the send, with the node's `commandsTX + commandsDroppedTX`), within `ANSWER_GRACE_MS`. zwave-js throttles node statistics to one emit per 250 ms with a trailing call, so on a quiet node that one report usually arrives as TWO events: the counter increment at once, still carrying the OLD route, and the route it carried in the trailing emit about 250 ms later, counters unchanged. The attribution therefore stays open across events with the same counters for `OUR_TX_TRAIL_MS` (2 s), and closes when the counters move again (another frame's report), when the window passes, or once a route change has been judged on it. An event whose counters moved by MORE than one report since the stamp is not attributed at all — the throttle coalesced several, and the route it carries is the last one's. The stamp is withdrawn when the probe's launch was refused (`onMeasurementWithdrawn`), together with any report already taken for it, and dropped when the node is marked Dead (an unacknowledged frame was not delivered by any route). Two residuals: a frame to the node already queued or in flight when the read was stamped — or queued after it but sent first, since the read waits at NodeQuery priority — reports first and is taken for the read's, bounded to that one frame; and a read to a node that needs a nonce exchange first (every S0 node, and an S2 node re-establishing its SPAN) produces two or three TX reports, the failover on the first of them, so it attributes nothing and its failover is counted as ordinary route churn. Measured on the reference mesh (2026-09-28): no node uses S0, and 31 of 39 are S2 Authenticated, so the second residual applies only to a read that coincides with an S2 SPAN re-establishment. The driver's log stream reports those, and they feed `s2-desync`. A route change merely first SEEN on the add-on's probe — an operator's route rebuild, a priority route, a re-route the controller made earlier — is revealed, not caused: statistics move only on a TX report, and on a quiet node the add-on's sweep is often the next frame. An attributed change is logged (*"stored route failed on our sweep routed read and the controller delivered it by another"*), counted into the node's persisted `probeReroutes` when the probe was a SWEEP (a verification burst is symptom-correlated), kept out of `route-churn`'s accumulator — a burst whose reads keep failing over between two routes would otherwise open an episode the add-on's probing then asks to verify with more probing — and, at the next engine pass, confounds the node's open `rate-fallback`, `rtt-degraded`, `weak-signal`, `return-path-degraded` and `chronic-return-path` episodes (the kinds whose recovery metric a new route moves by itself) and its open `route-churn` episode: the confirm burst's own reads fill that episode's after-window, and with their failovers kept out of the count it would otherwise score `improved` on a node whose routes never settled. `dead-flap` is left alone, because a flap is its own measured signal (the v0.40 rule); `quiet-node` and `s2-desync` do not depend on the route.

> **What else a read does that a ping does not (v0.71.0).** Each is recorded so it is not mistaken for a defect:
>
> - **It asks for a Report.** A Get whose ACK arrives but whose Report does not still advances `lastSeen` (the node took the frame) and moves `timeoutResponse`, which a NoOp never does. The judge and the counters call that *answered* (`probesAnswered`, `probesReadAnswered`); the screens and log lines say **reached** (v0.82.1), since `lastSeen` cannot tell a Report from an acknowledgement alone. Through v0.82.0 DETAIL said `answered` of a node whose every reply went missing, beside its own `missed-replies` card. The miss lines keep `did NOT answer its probe`: there `lastSeen` had not moved, or moved only after the driver had marked the node Dead on that probe, on traffic that was not its answer (*Deaths between ticks*, above). A lost Report is a failed delivery on the return path, so it counts as evidence where timeouts count — `dTimeout`, the timeout baselines, and weak-signal's corroboration on an unmeasured window — as intended evidence, not noise.
> - **It is encrypted on a secure node.** 28 of the 35 mains nodes on the reference mesh are S2; a NoOp is always sent in plain, a Get is S2-encapsulated, and about 6 % of S2 frames needed a nonce exchange first. A resync it causes can reach the `s2-desync` lane, whose threshold (12 in 30 min) the add-on's probes alone cannot reach.
> - **Its Report can correct Home Assistant's state.** A Report carrying the value HA already holds is `state_reported` only: no `state_changed`, no automation, and REST `last_reported` does not move. A Report carrying a DIFFERENT value — HA's state was stale — is an ordinary `state_changed` and can fire automations, which is correct (the device's state changed earlier) and is not attributed in the log: a physical press inside the same second cannot be told apart.
> - **It costs more air.** A first-route Get plus its Report is about 2.1× a ping on air (about 2.4× under S2): roughly +32 s of controller transmit time a day for ~500 probes, about 500 more inbound frames, and a Z-Wave JS driver log about 7 % larger. A failing read can hold the send queue for up to the 20 s `SendDataAbort` timeout, against about 90 ms for a failing ping — once per outage onset.
> - **Home Assistant logs a failed one.** A `refresh_value` whose Get fails is logged by HA as `Error while refreshing value …` at ERROR — so it appears at the reference install's WARNING log level — though a race with the node going Dead can hide it. The per-call `Refreshing primary value` line is INFO and does not appear unless the zwave_js logger is raised.
> - **It leaves no `button.*_ping` state change in the recorder.** The 67-day kill attribution above was built from those; from v0.71.0 the add-on log is where each sweep and verification probe's time is recorded.

> **An answered manual ping is said (v0.80.0).** A miss on the operator's `p` reached LOG and the ENGINE streak; an answer reached only the debug log, so the ping reported *sent* and then nothing on any screen. The judge now books `node N was heard from after your ping (lastSeen advanced)` (`answered` through v0.82.0; a ping asks for an acknowledgement and nothing more, and `lastSeen` also moves on a report the node sent by itself) at info on the ring and the container log, for the manual lane only — the sweep's answered probes stay at debug, one per probe on every healthy node. With a runner the `p` result notice reads `auto-ping judges whether it was reached — see LOG (e)` (a paused runner judges answers too); with none, `HA does not return the answer — watch its Status / Last-seen`. The Actions-menu CONFIRM note carries the same split in one sentence, `Where auto-ping runs it judges the answer in LOG; otherwise watch the node's Status / Last-seen.` The whole note wraps to 6 lines at 80 columns and wider and 7 at 60, so the box keeps its `type CONFIRM to arm` prompt and `Esc = cancel` at 80x16 and 60x18: `centeredNotice` cuts the box at the terminal's height, and the session allows 16 rows.

> **A manual ping is dated from its launch (v0.64.5).** An operator's `p` is judged by the same `judgeProbeAnswers` as an engine probe (v0.47.0), but its pending entry was stamped by `notePending` when the data layer heard the outcome — after Home Assistant's `button.press` call had returned. HA's zwave_js ping button starts the driver's ping as a background task (`hass.async_create_task`) and returns without waiting for it, so that stamp usually precedes the answer: in five dead-ladder probes on the reference mesh, the driver logged the revived node alive 54–197 ms after the add-on logged the probe. Usually is not always. The node's answer and HA's reply race, and when the reply loses — a busy Home Assistant event loop, or a node that answers in a few tens of milliseconds — the stamp post-dated the answer, `lastSeen >= at` failed, and an answered manual ping was logged *did NOT answer* after the 90 s grace, with a miss on the node's consecutive-miss streak; the same test in `settleProbeDeath` could book it as the probe a later, unrelated death happened on. No instance has been observed, because no manual ping has been: over the 50.5 h of log reviewed for this release Home Assistant recorded 1,081 ping-button presses, and every one was the engine's. `zwaveActions.run()` now reads the clock before it awaits the call and passes it as `sentAt` through `onOutcome` → `recordActionOutcome` → the probe hook → `notePending(nodeId, 'manual', at)`. The runner's `now` and auto-ping's both default to `Date.now`, the wall clock `lastSeen` is compared against. The stamp now precedes the send, as every engine lane's does, so a frame the node happens to send between launch and transmission counts as the answer. That interval is the HA round trip and the driver's send queue, plus up to 10 s while the HA WebSocket is re-authenticating (`waitReady`) — the tolerance the sweep has always had, applied to the operator's lane. One ordering consequence: a manual entry registers after any engine probe pended during its call while pre-dating it, so across lanes a node's pending list is in registration order rather than strict send order. For `settleProbeDeath`'s newest-decides rule that selects the manual entry, which keeps the dwell. The persisted reply rate and the ledger's action arm are unchanged. Manual kills still keep the dwell; the loose stamp is no longer a reason, and two remain. No manual kill has been observed (the same 1,081 presses). And `probeDeath` discards traffic heard before the death: the give-up notice tells an operator to operate the device and then ping it, and if that command clears the Dead flag and a tick sees the node Alive before the ping, the ping's NOP makes a fresh watched death — for a device that ignores NOPs (v0.42.0), the exemption would trade its Dead-but-talking notice for an immediate retry of the frame it ignores.

Everything else in this reference is advisory: the engine detects, explains, and recommends, and a human presses the key. **Auto-ping breaks that rule on purpose and narrowly, so the rule stays meaningful everywhere else.** It and the opt-in refresh trial (§11.14: off by default, deciding only while auto-ping's last pass was unsuppressed) are the only code paths in the shipped build from a detector to a WS command with no human in the loop.

**Which frame each lane sends (v0.71.0).** Nothing in this module can remove a node or change a device's configuration, and it holds no privileged channel: every frame is an ordinary `ActionRunner` verb (§11.2) over the authenticated HA WS.

| Lane | Frame | HA call | Options, attempts, priority (at source) | Learned | Feeds reply rate |
|---|---|---|---|---|---|
| Dead ladder | NoOp ping | `button.press` on `button.*_ping` | `0x01` (ACK only), 1, Ping | yes (`ping`) | no |
| …its follow-up (v0.70.0) | routed read | `zwave_js.refresh_value`, `refresh_all_values: false` | `0x25` (ACK, AutoRoute, Explore), 1, NodeQuery | no | no |
| Liveness sweep | routed read; NoOp where the node has no switch/light value, or its read could not be sent in the last 30 min | the same | the same | no | yes, with the read subset apart |
| Verification burst | the same frame as the sweep (`frameOf`) | the same | the same | no | no |
| Manual `p` | NoOp ping | `button.press` | `0x01`, 1, Ping | yes | no |

A ping can use only the stored routes (the last working route, the next-to-last, then direct); when it goes unanswered the driver marks the node Dead. That is why the measurement lanes stopped sending it. Over 67 days of recorder history on the reference mesh, **100 of the 106** times a mains node went from Alive to Dead began 0.11–3.49 s (median 0.33 s) after one of this add-on's own ping presses: 63 on a sweep probe, 35 on a verification probe (28 of them one node's kill–revive loop on 2026-08-22/23), 2 not attributable to one lane; five nodes accounted for 89 of the 100, and 24 of the 35 mains nodes never had one. The per-probe kill rate was 0.46 % over the whole window, 0.39 % since v0.37 and 0.18 % since v0.64.4, when the immediate retry held a sweep kill to about 60 s; the one long episode of that later regime was a verification kill, 101 minutes. In the 39 h driver log reviewed for this release, 5 of 821 NoOps went genuinely unanswered, all to one weak node, and 0 of 170 `0x25` frames did (95 % upper bound ≈1.8 %): 18 of the 170 needed more than one routing attempt, 3 were delivered by Auto Route, none by an explorer frame. A read adds a controller-computed route to the attempts; it can still go unanswered, and then it marks the node Dead exactly as a ping does, which is why the containment below stays. Verification probes move with the sweep rather than keeping the NoOp: they go to symptomatic nodes, killed at 0.59 % per probe against 0.36 % for the sweep, and caused the only long episode; the concern that a read heals what it measures is handled by the re-route confound, not by keeping the killing frame. The dead ladder and `p` keep the ping: a node already Dead cannot be killed by it, the ladder's ping is the outcome ledger's recorded treatment, and an operator who asks for a ping gets one.

> **One routed read after an unanswered ladder ping (v0.70.0).** Because a ping is ACK-only, it can use only the controller's stored routes — the last working route, the next-to-last, then direct. Every ordinary command goes out with the driver's default options (`0x25`: ACK, AutoRoute, Explore), so the controller may also compute a route from its routing table. When every stored route is marginal, no number of pings reaches a node that any real command reaches at once. On the reference mesh, 2026-09-22, the ladder spent three pings on a plug-in outlet and summoned a human; a switch command then revived it in 340 ms through a repeater the stored routes did not use, and its next ping succeeded over that new route. So each ladder ping **judged** unanswered earns one `routedRead`: `zwave_js.refresh_value` with `refresh_all_values: false` on the node's own Binary/Multilevel Switch `currentValue` entity (chosen by the value id in its `unique_id`; config-parameter switches, node-level entities and `switch_as_x` wrappers never qualify). At source that is `Node.pollValue`: one Get, one attempt, default routing, no state change, and — unlike `refresh_node_values`, whose refresh task returns before querying anything when the node is Dead — it is sent regardless of status. It is judged exactly like a ping, by `lastSeen` advancing past the moment it went out, because HA returns before the Get is on the air. Rules: at most one read per rung, sent on the tick after the ping's judgment and before the next rung or the give-up (the give-up waits for its judgment, about four minutes later than before); it spends neither the attempt budget nor `launchFailures`; a read that never leaves is un-counted and not re-sent; a read the RF blackout swallows is owed again; it obeys every gate the ladder does; battery/FLiRS nodes and nodes with no readable value never get one (their ladder is exactly v0.69.0's). **Bounded:** a device whose stored routes keep failing is revived by the read and killed again by the next ping, and recovery resets the ladder, so after `READ_REVIVAL_CAP` (2) read revivals of one node inside `READ_REVIVAL_WINDOW_MS` (24 h) the read is withheld, a WARN names the loop, and the next death ends in a summons that says why. (Since v0.71.0 the next ping is the ladder's or an operator's — the measurement lanes read — and a revival in an episode that began on the add-on's own measurement probe does not count against the cap; see the v0.71.0 note above.) In v0.70.0 the sweep and verification lanes were left unchanged; v0.71.0 changed their frame (see *Which frame each lane sends*). A revival by the read is credited in the outcome ledger to the episode's first action (the ping), as a human's command is today; the log line `was reached by our routed read` (`answered our routed read` through v0.82.0) is the attribution. The v0.70.0 text cited "81 of 85 mains Dead episodes ended on one of this add-on's pings" as evidence that pings revive nodes; the same episodes had BEGUN on this add-on's own pings, and the count missed two nodes whose entities carry a `_2` suffix — the corrected figure is 100 of 106, and it is the reason for v0.71.0.

**Three probe kinds** (`server/src/zwave/autoPing.ts`) — the two below, plus the verification probes of §9.7, which ride the same runner (v0.36, see above); the outcome ledger requests them, and since v0.78.0 so does the `rtt-degraded` detector, one at a time:

1. **Remediation probe** — a mains node reported `Dead` for longer than the dwell is pinged, up to a per-episode budget with escalating backoff, and each ping judged unanswered is followed by **one routed read** on the next tick (v0.70.0; see the note below). Either the node answers (and the driver clears `Dead`) or the attempt budget exhausts and the node is left to the human remediation path with its evidence intact.
2. **Liveness probe** — Z-Wave JS sets `Dead` *reactively*, only when a transmission fails; a node nobody addresses can be unplugged for hours while still reading Alive (measured on the reference mesh: 10 of 38 nodes silent 35.7 h, all "Alive"). So every listening, non-Dead node is asked once per sweep cadence (v0.37; through v0.36 only nodes silent past the threshold) — by one routed read since v0.71.0, a NoOp ping where it has no switch/light value — to convert silence into evidence: an answer refreshes `lastSeen` (and route/RSSI statistics with it); a failure flips the node to `Dead`, where the remediation path owns it.

**The rtt-degraded confirmation (v0.78.0).** One verification probe owed to a node whose RTT average breaches on a single slow round trip (§7.2.4, §9.7). It is logged as `auto-ping: node N verification probe (rtt-degraded confirm, K nodes owed) — routed read` in place of `(episode evidence, burst start|+Ns, …)`, so an audit that counts episode bursts from these lines can set it apart; it is never the first probe of a burst (`first=false`). It counts against `VERIFY_MAX_PER_TICK`, passes every gate a burst probe does (write actions, boot window, rebuild, radio off, storm, operator action, the autonomy pause) and the post-kill hold, and is pended in lane `verify`, so a death on it gets the verification-kill hold and a re-route it causes confounds open episodes exactly as a burst probe's would. It always runs before the episode its answer may start, so that episode is confounded at its open instead: an episode of a route-sensitive kind opens confounded when the add-on's own routed read re-routed its node during its dwell or in the detector's lookback before it (`measurementRerouteAt`, v0.78.0). That lookback is 10 minutes, or 30 for `weak-signal`, which reads route, RSSI and failed deliveries that far back on a node too quiet for a rate. The dwell counts from no earlier than five minutes before its nominal maturity (its start plus its own dwell: 5 minutes, or 2 days for `chronic-return-path`), and a failover that long before a chronic dwell could mature neither started the breach nor can end it. An open held or emitted past that (subsumed by a mesh event, a node not yet a ping candidate, a window too thin to evaluate, a pass the symptom was missing from, a chronic dwell short of `CHRONIC_MIN_HITS`) keeps everything since, erring toward confounding. An episode re-opened on a dwell start that already had one counts from the re-open (`episodeDwellStart`), including a re-open a mesh event holds, so a failover in the lookback before the symptom's return but over 15 minutes before that held re-open does not confound it. Any mesh-identity answer forgets those dwell starts: after a fresh start a still-live symptom re-opens as a first open, and after keep or resume a re-open on an old dwell is judged as a first open too, erring toward confounding. This also covers a sweep read that fails over during a dwell, which the open-episode guard never saw. The stamp is not persisted: after an add-on restart a breach the restored ring raises again opens unconfounded. The confirmation itself opens no episode and never reaches the ledger.

**One tick's probes leave spaced (v0.79.1).** A tick used to send every probe it owed in the same millisecond — the sweep's, the ladder's, the dead lane's read and up to `VERIFY_MAX_PER_TICK` verification probes — and a probe sent right behind another node's routed read was timed across that node's exchange. Measured on the reference mesh with read-only routed reads on each node's own switch value, clean single-transmission readings only: a node that reads about 25 ms alone or first read 589–1,214 ms (median about 660; 9 clean trials of 11) when its read went out right behind a 9.6 kbps node's, and 24.7–25.6 ms sent 10 s after (5 of 5); at 2 s only 2 of 5 trials gave a clean reading, both about 25 ms, too few to judge. zwave-js times a round trip from its serial write (`Message.markAsSent`) to the transmit callback and runs one transaction at a time, so the wait is not in the driver's queue; it appears to be in the controller or on the air, behind the end of the first node's routed exchange (inferred, not traced). On 2026-11-17 a direct 100 kbps node was booked `rtt-degraded` twice that way: on a slow frame of its own traffic paired with a confirmation sent right behind a 9.6 kbps node's read, then on burst readings taken the same way.

- **Slots.** The k-th send of a tick leaves `k × step` after the first, `step = PROBE_SPACING_MS` (10 s), shrunk by `probeStep` so all of them leave within `PROBE_SPREAD_OF_TICK` (75 %) of the tick. The lanes take their slots in the order they always sent: sweep, ladder ping, dead-lane read, verification. Each probe is pended at its slot and noted (`onMeasurementSent`) right before its frame leaves, so its answer, a route change and a death are all attributed from that moment, and v0.71.0's order — pend, note, send — holds for every slot. Its slot is also handed to the data layer when it is pended (`onMeasurementPlanned`, v0.79.2), and only the settle guard (v0.75.3) reads it: an episode is not scored while a probe of its node is still waiting for its slot. In v0.79.1 the guard saw a probe only once it had left, and two episodes closed on four of their five closing readings, the fifth still waiting. A verification probe's `+Ns` burst gap is measured between slots. A line for a probe that waits ends `— waits N s for its slot`.
- **A shut gate at the slot.** A send waiting for its slot re-checks the gates the decision applied: the runner stopped, the autonomy pause, the controller's receiver off, an operator action in flight, Home Assistant not ready, a route rebuild, a dead-node storm and, for a sweep or verification probe, its node gone, Dead or in its post-kill hold, or, for a verification probe, not ready (v0.82.0 review). If one is shut it sends nothing and is withdrawn through its lane's refund, its planned stamp with it, with `could not be probed (<gate> at its slot) — not judged` at info, not warn. It is not a failed launch: a ladder ping gives back its attempt and its backoff clock (the gate suppresses the ladder until it reopens, so no loop forms), a dead-lane routed read is owed again, as one a blackout swallows is (v0.70.0), and no routed read starts the NoOp fallback (`READ_LAUNCH_FALLBACK_MS`). A verification probe withdrawn this way counts as taken (§7.2.4): its burst is one probe shorter. One owed to a node that reads Dead, is off the roster, is not an auto-ping candidate or is not ready when the tick is decided is not taken at all; it stays owed, held (§9.7, v0.82.0 review). The sweep always takes the first slot (one sweep probe per tick), so no gate can shut it.
- **Production keeps the default.** `index.ts` sets neither `probeSpacingMs` nor `setTimer` (pinned by a contract test); the runner's tests that predate spacing pass `probeSpacingMs: 0`.

**The decision is a pure function.** `decideAutoPings(input) → { ping[], stale[], suppressed, … }` takes a snapshot and returns what to do plus why; the runner (`startAutoPing`, one 60 s tick) performs the side effects. Every gate below is therefore directly unit- and mutation-tested.

**Gates and constants** (defaults; `config.yaml`):

| Gate | Value | Why |
|---|---|---|
| Attempt budget `auto_ping_max_attempts` | 3 per dead episode (1–10) | Then stop and leave it to a human; recovery clears the episode so a later failure gets a fresh budget. Each unanswered ping is followed by one routed read where the node has a switch/light value to read (withheld after two read revivals of the node in 24 h), which spends none of this budget (v0.70.0) |
| Backoff between attempts | 10 / 30 / 60 m; at the default 3 attempts only the first two waits are reached (10 m dwell + 10 m + 30 m ⇒ ~50 m to the give-up), and the 60 m rung governs the third wait onward | A node that did not answer seconds ago will not answer now; avoid avoidable RF |
| Controller RF off | The controller reported `Turning RF off` on the driver log stream and has not reported it back on (v0.65.0). The reading expires 2 min (`RF_OFF_MAX_MS`) after the controller LAST reported RF off — each `off` line refreshes it — and also on a refused or dropped log lane and on any driver-WS reconnect. A storm pause (v0.76.0) keeps a reading already taken until those 2 min run out, and sees no new one while paused | The nightly NVM backup takes the radio down for ~10 s and soft-resets the controller (observed 07:00 UTC, both nights of the 2026-09-15 audit). Seen firing live on 2026-09-21 at 07:00:08 UTC against zwave-js 15.29.0, whose log still emits both `Turning RF off` and `Turning RF on`; because the gate is read on the 60 s tick, a given night shows a `controller-rf-off` suppression line only when a tick lands inside the ~10 s window, so a night without one is not a failure. A frame sent across that window cannot be acknowledged, and ONE unacknowledged sweep frame is enough for the driver to mark a node Dead — a false death this engine would then report, remediate and count. Probes already in flight when the radio goes down are dropped **unjudged** rather than booked as misses: an unanswered frame there measures the radio, not the node. Two limits, stated so the guarantee is not read wider than it is: the drop can only act on a tick that sees the reading, so for a blackout shorter than the 60 s tick it covers the ticks that land inside the window and not the probe launched just before it; and a probe whose node was already seen to go Dead on it is settled first and stays booked — that death was observed with the radio on, and keeps its v0.64.4 dwell exemption |
| Boot window | 5 m after start (or roster not ready) for the sweep and verification lanes; the dead ladder waits only for a ready roster, and the gates it passes still report `boot-window` (v0.64.4) | Right after start every node can read Dead; without this the engine would ping the whole mesh on every restart. A ready roster is that hazard's own measure — holding the ladder to the wall clock kept a node's Home Assistant entities unavailable ~3 min longer after a host reboot. The trade: a restart loop no longer rate-limits the ladder, which can probe each quiet Dead node once per start, no sooner than the first tick |
| Candidate rule | `!isController && isListening === true` | ASLEEP IS NOT DEAD: battery/FLiRS devices answer on their own wakeup interval; a ping spends their charge to fail. `isListening: null` (not interviewed) is left alone rather than probed on an assumption |
| Dead dwell `auto_ping_after_min` | 10 m (2–120); not applied to a node that went Dead with a sweep (v0.64.4) or verification (v0.71.0) probe of the add-on's to it unanswered | Measured on the reference mesh: self-healing episodes resolve inside ~5 m, stuck ones run 6–9 h — 10 m sits in the gap. A node the add-on's own probe knocked Dead is not healing, so the dwell would only hold it down |
| Post-kill hold `PROBE_KILL_HOLD_MS` | 15 m from the recovery of a death on the add-on's own sweep or verification probe (v0.71.0) | No sweep and no verification probe to that node (its burst stays owed); longer than `dead-flap`'s 10-minute window, so the add-on's probing cannot make three crossings in one. The ladder is not held |
| Held verification `VERIFY_HELD_MS` | 10 m from the first drain in a row that found the node Dead, off the roster, not an auto-ping candidate or not ready; withdrawn at the first drain past it, or sooner when the node's last open episode closes (v0.82.0 review) | Its owed verification probes stay owed rather than spent unsent, and go if it can be probed again first; withdrawn, they go unsent with one info line. A gated tick reads no queue, so the probes outlast a gate. The span is as long as the confirmation window, and outlasts what is left of it when a confirmation burst is booked (§9.7) |
| Repeat-kill warning | `PROBE_KILL_WARN_AT` = 2 own-probe kills of one node inside `PROBE_KILL_WINDOW_MS` (24 h), once per crossing (v0.71.0) | Once is a lost frame; twice a day is a marginal route worth a human's look |
| Read fallback `READ_LAUNCH_FALLBACK_MS` | 30 m of NoOp measurement probes for a node whose routed read could not be SENT (v0.71.0) | The v0.40.2 refund keeps a refused sweep at the head of the one-per-tick queue; without a fallback one refusing entity would stall the sweep for every node |
| Answer grace `ANSWER_GRACE_MS` | 90 s | How long a probe waits before it is judged; also the window in which a route change can be attributed to the add-on's read, and in which a between-tick death can be put on the add-on's probe (v0.71.0) |
| Report revival `READ_REPORT_REVIVAL_MS` | 5 s (v0.71.0) | A routed read killed between ticks counts as answered only if the node was revived this soon after the death — its own Report; later, the read is a miss |
| Liveness rate cap | **one probe per tick**, stalest first | 36 nodes coming due together must trickle, not burst; per-node re-probe no sooner than the threshold |
| Probe spacing `PROBE_SPACING_MS` | 10 s between one tick's sends, the step shrunk to fit `PROBE_SPREAD_OF_TICK` (75 %) of the tick; a slot that finds a gate shut sends nothing (v0.79.1) | A read sent right behind a 9.6 kbps node's read measured about 660 ms instead of 25 on the reference mesh; the wait appears to be in the controller or on the air (inferred) |
| Liveness threshold `auto_ping_stale_min` | 120 m, `0` = off (0–1440) | Every listening non-Dead node is asked, chatty or not, once this long has passed since this run's last sweep probe of it (`lastStaleAt`), not since its own `lastSeen` (v0.37): a reply rate is comparable between devices only when each was asked the same question at the same interval. Since v0.71.0 the question is a routed read wherever the node has a switch/light value |
| Master gate `write_actions_enabled` | must *also* be on | Auto-ping is a write and obeys the master switch like every other; "write actions off" stays a true statement |
| Own switch `auto_ping_enabled` | **`false`** — opt-in | An autonomous write must be a decision, not a surprise |
| Rebuild suppression | `isRebuildingRoutes` ⇒ do nothing | A rebuild drops nodes in and out by design |
| Capability data | no listening candidate while any non-controller node's `isListening` is unknown ⇒ do nothing, reported `no-capability-data` (v0.52.0) | `isListening` comes only from the driver-WS flag dump; with that link dark the candidate set is empty by construction, and a pass over an empty population is not an all-clear |
| Storm guard | ≥ 25 % of listening nodes Dead (min 4) ⇒ do nothing, warn once | A quarter of the mesh dead is a controller-level event; probing adds traffic to a struggling controller |
| Operator action (v0.72.0) | any `healNode` / `removeFailed` awaited — and, after an outcome unknown, until its reply bound — ⇒ do nothing, reported `operator-action` (below storm and no-capability-data) | A probe sent while the driver rewrites a node's routes measures the rebuild, and a death on it would be charged to the operator's action |
| Autonomy pause (v0.72.0) | `Z` on ENGINE or `input_boolean.zwave_tui_pause_autonomy` on ⇒ nothing new is sent, reported `paused` (below storm, no-capability-data and operator-action; decided after the dead-node pass, so give-up escalation continues) | One switch stops every autonomous write |

**Observability.** The runner emits a decision trace — `auto-ping: candidates=N dead=N stale-due=N [stalest=Nm] -> probing N | suppressed: <reason>` — to both the event ring and the server log, on every state change plus a 30-minute heartbeat, so "there was nothing to do" and "this is broken" never produce identical (empty) logs. Every liveness-sweep line reports the node's **measured** silence (v0.32.1), with the threshold beside it when the node is judged unheard or past the threshold — never the threshold alone, which once masked a timestamp-parsing skew by printing a constant; ladder and verification lines carry no silence. Since v0.71.0 every sweep and verification line also names the frame it sent (`— routed read`, or `— NoOp ping (no switch/light value to read)` / `(a routed read could not be sent in the last 30m)`), and every `did NOT answer its probe` line ends with its lane and frame (`— sweep routed read`); the ladder's routed-read miss, `did NOT answer our routed read`, carries no such suffix. Verification probes held for a node auto-ping does not probe are withdrawn, when its last open episode closes or `VERIFY_HELD_MS` into the hold, with one line to both, `auto-ping: node N burst withdrawn unsent — K verification probes owed, none sent in Mm; <reason>` (v0.82.0 review, §9.7). The remediation lane's outcomes are recorded through the M5 ledger (the sweep and verification probes pass `learn: false`, v0.38.1; the ordinary outage, `node-down`, opens no episode, §9.7a) — since v0.72.0 in their own `engine` actor arm, shown on ENGINE (`ladder ping n≈… · shown, never claimed`) and never claimed: REMEDY's efficacy is the operator's arm alone, and whether a ping ends an outage is not scored.

### 11.13 Mesh Identity: Tagging Learned State, and Asking Before Acting (v0.64.0)

#### The problem

Three stores persist what the engine has learned: the outcome ledger
(`outcomes.json`), the per-node baselines (`baselines.json`) and the history
rings (`history.json`). All three are keyed by **numeric node id and nothing
else**. Swap the Z-Wave stick — or restore a different NVM backup — and node 23
is a different physical device in a different room, while the file still says
"node 23".

Only `evidenceStore` carried a controller identity. `zwaveData` did have a
mesh-identity guard that wiped the learned stores, but it is gated on
`this.lastHomeId != null && homeId !== this.lastHomeId`, and `lastHomeId` is
**in-memory only** — null at every boot. So:

| how the stick was swapped | before v0.64.0 |
| --- | --- |
| while it was **stopped**, or any restart after | **not caught**; adopted unvalidated |
| while the add-on was **running** | caught; all three wiped |

The first row is the more likely one — you power down, swap, power up.

#### The tag

Each envelope gained an **optional** `homeId`, at the **same schema version**.
That is deliberate: `outcomes`' guard is `if (!o || o.v !== 1) return;`, a silent
return that still logs the success-shaped `restored 0 kind(s)`, and `baselines`'
is a strict `!== SCHEMA_V`. Bumping either would discard every existing install's
learning. The in-repo precedent is `evidenceStore`'s `laneEpoch`, added the same
way for the same reason. **Absent means UNKNOWN, and unknown is adopted** — every
file written before this release is untagged, and treating untagged as foreign
would make a data-preserving feature open by discarding everyone's data.

#### The tag is read BEFORE the gates that reject the payload

This is the part that is easy to get wrong, and an adversarial review of the
first design caught it. Every one of these `load()`s has early returns that
predate this feature — history on a **1 h age gate** and a 3 min boot grace,
baselines on a 30-day age gate, outcomes on the version guard. Each `return`s
before the payload is parsed.

Read the tag after those gates and, on the *exact* scenario the tag exists for —
powered down, stick swapped, powered up an hour later — history's file is
age-rejected, the tag reads `null`, no conflict is detected, and the next flush
overwrites the previous network's file. **Loading data and identifying data are
separate questions.** `readHomeTag` answers the second from the raw parsed
object, before any gate that can reject the first.

#### What happens on a mismatch: nothing, until asked

`bindHomeId(id)` is called from one site in `zwaveData`, hoisted **above** the
legacy wipe branch — order is load-bearing, because that branch calls
`outcomes.reset(); outcomes.save()`, writing the empty ledger through to disk.
Binding afterwards would archive a file that had already been emptied.

On a mismatch each store **parks**:

- memory is wiped, so the engine cannot serve advice learned on other hardware;
- saves are **latched off**, so no routine flush overwrites the file;
- **nothing is archived or deleted** — the operator has not been asked yet.

Two triggers, not one. The obvious one is a conflicting tag. The other is a
**returning stick with nothing live to conflict with**: swap A→B, never save on
B, swap back to A. `loadedHomeId` is null there, so a conflict-only test finds
nothing and A's own archived learning is never offered.

#### The three answers

Offered as mesh-wide rows on the Controller screen's Actions menu (`3` then `A`),
gated to appear only while a decision is pending — the same shape as
`stopRebuild`. Each takes the typed **CONFIRM**.

| answer | offered when | effect |
| --- | --- | --- |
| **Keep existing learning** | always, while a decision is pending | adopt it under the live id. Correct for an **NVM backup restored onto replacement hardware**: physically the same mesh, new home id, so the learning is not stale — it is exactly right. |
| **Resume this controller's learning** | this controller has an archive | park what is live, restore this controller's own most recent archived generation. |
| **Start fresh** | always | park the live file, begin learning again. |

`resolveIdentity` re-stamps `loadedHomeId` to the live id afterwards. That looks
redundant — `tagToWrite` already prefers the bound id, so the save path is
identical without it — but it governs the **next** swap: keep under B without
re-stamping and a later move to C parks the file as `home-A`, a mislabelled
archive of B's learning, which is worse than no archive because it reads as
authoritative.

#### Nothing is ever deleted

Archives are renames: `/data/outcomes.json` → `/data/outcomes.home-3237998081.json`,
then `.2.json`, `.3.json`. `archivePathFor` walks a counter until it finds a free
name, so **an archive is never a rename target** and parking can only ever ADD a
file. The tempting one-sidecar-per-home design looks equivalent until the second
swap back, which renames over the older, richer archive.

`restoreArchive` takes the **highest** index, because the first-free rule means
`.2` was written after `.1`; taking the lowest would hand a twice-returned
controller its stalest learning while the newer generation sat unused. It also
parks what is live **before** moving the archive in — that is the one operation
here that could lose data, and if the parking fails nothing moves at all.

If an archive cannot be written (EACCES, ENOSPC, 50 generations already parked),
`resolveIdentity` returns **false**: memory stays wiped so the engine is safe,
saves stay latched so the file survives, and the decision stays pending for a
retry. Wiping anyway and letting the next flush overwrite would be a purge
wearing a warning label.

#### How the operator finds out

The console is not where anyone is at 3 am, so the held decision is published as
Home Assistant state (§12.11): `binary_sensor.zwave_tui_degraded` goes `on` with
`reason` reading `mesh identity changed (<previous> → <live>) — awaiting Keep or
Start-fresh` (for a returning stick with nothing live to conflict with,
`<previous>` prints as `null`; Resume, when offered, is on the Actions menu but
not named in the reason), and `sensor.zwave_tui_engine` reads
`awaiting-identity-decision`. It is degraded by the existing definition — the
engine is structurally unable to do its job — and it **never resolves on its
own**, which is exactly what an alert is for. When v0.64.0 shipped it was the
only engine condition here that waited for a person; a pause on automatic writes
past 24 hours (v0.72.0) and a latched refresh trial (v0.75.0, §11.14) now wait
the same way.

#### Answerable in read-only

`write_actions_enabled` gates **mesh** mutations. This decision mutates nothing
on the mesh, so it is offered without it — otherwise a read-only monitor that
swapped a stick is held indefinitely with `degraded` latched on and no reachable
way out. The menu footer tracks this per row: it reads `⏎ select` on an identity
row and `⏎ locked` on a real mesh action, rather than claiming everything is
locked over a row the operator can press.

---

### 11.14 The refresh trial — a pre-registered experiment (v0.75.0)

No verb passes the admission rule (§1.8, DESIGN §3.5), and DESIGN §3.5
pre-registered the only path by which one ever could: a randomized trial with
one verdict. v0.75.0 builds it for the one candidate kind whose live span
supports it, `rtt-degraded`, and the verb `refreshValues`.

**Off by default.** `refresh_trial_enabled` is its own switch. It also needs
`write_actions_enabled` and auto-ping running unsuppressed, and it stops at once
for the owner's pause (`Z` on ENGINE or the Home Assistant toggle), which it
reads directly rather than through auto-ping's last pass. Running the trial
**admits nothing**: `AutoVerb` stays `never`, the admission table keeps all three
of refresh's failure rows (it names the trial in `alreadyAutonomousAs`), and the
startup banner still says "none admitted".

#### Which nodes can take part — the revisit condition, per node

The revisit condition has two halves. The first, ≥ 30 scored closures live
≥ 10 min within 30 days (§9.3), counts episodes, not nodes. The second is that
the verb must differ from what the verification lane already sends to both
arms, and that is checked per node. zwave-js's user refresh
(`Node.refreshValues`) queries every actuator and sensor CC instance on every
endpoint; the verification lane sends one routed-read Get on the node's own
switch/light value (or a NoOp ping when it has none). The driver's state dump
gives each node's CC instances (`refreshQueriesOf`, Notification excluded,
since its refresh queries only pull-mode nodes), and a node is eligible only if
its refresh **adds something**: at least two Gets where the probe reads a value,
or at least one where the probe pings. On a mesh of plain switches and dimmers,
each with one switch value and nothing else, no node qualifies: ENGINE says
`eligible nodes: 0 of N mains`, the trial decides nothing, and after 120 days
it retires as not measurable here. That is the pre-registered answer for such a
mesh, not a fault.

#### What one decision does

On every engine tick, after this tick's deaths and confounds are known:

1. **Gates**, in this order (the first that fails is shown on ENGINE as
   "waiting: …"): the switch; the phase (a verdict or the deadline ends the
   trial); the latch; write actions; the owner's pause; a known home id that
   matches the one the trial's first decision was taken on (until then, any
   known id); auto-ping's last pass fresh (≤ 3 min) and unsuppressed; a known
   local time zone and an hour in **09:00–20:00**; no
   operator action running, and none in the last **10 minutes** (every verb you
   run, device control and config writes included); **no decision in flight**
   (in flight until filed at +30 min); at most **2** decisions in the last hour
   and **6** in the last 24 h.
2. **Eligibility**, per open episode: `rtt-degraded`, live (not in its
   confirmation window), not held (a breach standing on its last slow round
   trip, v0.79.1; §7.2.4), not confounded, **nothing yet acted on it**, live
   **≥ 10 minutes** from its dwell start, a mains listening node that is Alive,
   a refresh that adds something (above), a before-window with at least three
   round-trip readings, the node not excluded after a kill, and **no trial
   decision on that node in the last 24 h**. The oldest eligible episode is
   taken. Every one of these is checked before the coin, so both arms face the
   same filter.
3. **The coin.** p = 0.5, from `crypto.randomInt`. Treated or held.
4. **Freeze and persist.** The ledger's episode is marked as the trial's: its
   before-window stops being refined (in both arms) and it will file into no
   ledger arm. The assignment is written to `/data/refresh_trial.json`
   **before anything is sent**; a store that cannot be written sends nothing and
   latches the trial off.
5. **Send (treated only).** One `zwave_js/refresh_node_values` through a
   narrowed handle that holds that one call and nothing else, as origin
   `trial`, refused at send time if the owner has paused, the node is not
   Alive (zwave-js answers a refresh of a Dead node before querying anything,
   and Home Assistant still reports success), or the Home Assistant socket is
   not authenticated (a queued send could go out after a pause set in the
   meantime). A send that was refused or never left stays in the treated arm:
   the analysis is by intention to treat.

What a refresh can change is the same as a manual one (§11.2): it reads every
value the node has, and a reading that corrects a stale Home Assistant state is
a state change that state-triggered automations react to.

#### Scoring at a fixed horizon

Every decision is scored the same way in both arms, independently of when the
ledger's detector decides the episode is over (that timing depends on traffic,
which the treatment itself supplies):

- **Before:** the episode's degraded window, frozen at the decision.
- **+20 min:** a verification burst is requested for the node **in both arms**.
- **After:** the node's round trips from +20 to +30 min (raw estimates, §9.1),
  clear of the refresh's own traffic.
- **+30 min:** the decision is filed. `scoreRecovery` — the ledger's own rule —
  compares the two windows.

| at +30 min | files as |
| --- | --- |
| the node went Dead **≤ 30 min after the decision** | **harm**: scoreable, not improved, and a death — in either arm, never "confounded" |
| the owner paused, a route rebuild ran, or an operator action touched the node (or the whole mesh) inside the window — or the engine's tick stalled for more than 2 minutes inside it, so a pause or a rebuild could have come and gone unseen | unscoreable |
| `improved` / `no-change` / `worse` | scored (`improved` is the success) |
| `unverifiable` (too few readings) | unscoreable |
| in flight across a restart, or dropped with its node, with its device (the node's device changed in Home Assistant, v0.79.5) or with a mesh change | lost |

Tallies are **plain counts per arm, never decayed**, apart from every ledger
arm. Inside the ledger the trial's send is credited to nothing: any other open
episode on that node is confounded by it, and any other action on a trial
episode spoils that episode's comparison. Deaths and route episodes after a
trial send are the trial's to count, never the ledger's killed-after or
route-after tallies; a death after someone else's action on a trial episode is
still booked against that action, as on any confounded episode.

#### The verdict, the deadline, kills and the latch

- **One verdict**, when both arms reach **30 scoreable decisions**, comparing
  the **first 30** of each (later ones are shown as "past 30"): **pass** only if
  the Wilson lower bound of the treated success rate is at least the held rate
  **+ 5 points**, and treated deaths are at most held deaths + 1. Either way
  nothing more is sent. A pass does not admit the verb: admission still needs
  its failure rows deleted in review, a narrowed handle, its own default-off
  option, your re-consent, and a permanent ≥ ⅓ holdout.
- **Deadline:** 120 days from the trial's start without a verdict retires it
  as *not measurable here*.
- **Direct kill:** a node that goes Dead **≤ 5 minutes after an automatic send
  that may have left** (succeeded, still pending, or failed without proof that
  nothing was sent) is excluded from the trial for **7 days** — even when a
  restart inside those 5 minutes already filed the decision as lost. A **second**
  direct kill within 7 days **latches** the trial off: nothing is sent, ENGINE
  shows the latch in red, and `binary_sensor.zwave_tui_degraded` turns on with
  the reason. That latch clears only when the add-on starts with
  `refresh_trial_enabled` off — an owner act, logged.
- **Other latches** name their own way out: an unreadable trial file (move
  `/data/refresh_trial.json` aside; it is never overwritten), a missing
  `TRIAL_PATH`, or a `/data` that cannot be written — including a kill that
  could not be saved, which latches the run and is written as soon as `/data`
  accepts it.

#### Where it shows

- **ENGINE → REFRESH TRIAL**: off / running and why it is waiting / the
  decision in flight (node, arm, send result) / the verdict; the eligible-node
  count; then the counts per arm (scoreable/30, improved, deaths), any excluded
  node, decisions past 30, unscoreable and lost, decisions in the last 24 h and
  the deadline.
- **`sensor.zwave_tui_engine`** attributes `refresh_trial` (`off`, `running`,
  `latched`, `passed`, `failed`, `retired`) and `refresh_trial_treated`,
  `_treated_improved`, `_treated_deaths`, `_held`, `_held_improved`,
  `_held_deaths`. The six counts are taken from each arm's first 30 scoreable
  filed decisions (harm included), so they move only when a decision is filed;
  `refresh_trial` moves on a latch, the verdict or the 120-day retirement. A
  decision itself changes none of them.
- **Log screen**: every decision (arm, live time, the frozen before-window's
  round trip), the treated send and its result, every direct kill and the
  second-kill latch.
- **Container log**: every decision, a treated send that did not succeed, every
  filing, every death inside a harm window, every direct kill, every latch and
  its clearing, the retirement and the verdict.

## 12. Configuration, Deployment, Security & Operations

Everything the add-on lets an operator tune, every internal path it writes, how a
release actually reaches the Pi, and the trust boundaries that make an
opt-in mesh-mutating tool safe to run. Five files form the spine of this chapter
and are worth reading together, because they are a single contract split across
three languages:

| File | Role |
| --- | --- |
| `rootfs/etc/services.d/zwave-tui/run` | The s6/bashio **env-bridge**: turns each HA option, read from `/data/options.json`, into an environment variable. |
| `server/src/config.ts` | The **typed consumer**: reads those env vars into the `config` object the rest of the server uses. |
| `zwave_tui/config.yaml` | The HA add-on manifest: option **defaults** (`options:`) and their **types/validation** (`schema:`). |
| `zwave_tui/translations/en.yaml` | The Configuration-page **labels** (`name`) and **help text** (`description`), keyed by option. |
| `zwave_tui/translations/es-419.yaml` | The same, in Latin American Spanish (`es-419` is HA's code for it; plain `es` is Peninsular). Enforced against `config.yaml` by `test/translations.test.ts` — a key that does not match makes HA render the **raw key** as the field label, with no warning anywhere, in one language only. |

A value is only "wired" when all five agree on it. The header of `config.ts`
states the rule plainly: the boolean knobs follow the run script's *numeric*
convention (`1`/`0`, never `true`/`false`), and "flipping one without the other
makes the knob dead."

### 12.1 The env-bridge and the numeric-bool convention

`config.ts` does not talk to Home Assistant. Under the add-on the environment is
already populated by the `run` script; `config.ts` only normalizes env into
typed knobs. There is deliberately **no `dotenv` import**,
because under HA the environment is pre-populated and in
bare-metal dev you export the vars yourself.

**Options come from the file, not from the API (v0.80.4).** The Supervisor
writes the add-on's options, defaults filled in, to `/data/options.json` at
every start, and the run script reads that file with `jq`. Until v0.80.4 it
called `bashio::config`, which asks the Supervisor's API over TCP with a token
(§12.3.2): with no token, no option could be read. If the file
is missing or is not a JSON object the script logs why and does not start the
server, because the login gate (`auth_enabled`) reads as off when it cannot be
read. `test/runScript.test.ts` runs the script itself.

The load-bearing subtlety is how booleans cross the boundary. `opt`, which reads
a text or number option, yields the literal strings `"true"`/`"false"` for a
bool; the server would then compare them wrong. So the run script reduces every
bool to `1`/`0` with `flag`:

```bash
opt() { jq -r --arg k "$1" '.[$k] | if . == null then "" else . end' "${OPTIONS}"; }
flag() { jq -r --arg k "$1" 'if .[$k] == true then 1 else 0 end' "${OPTIONS}"; }

export SSH_ENABLED="$(flag 'ssh_enabled')"
```

`config.ts` reads that numeric form back — and the **comparison direction is not
uniform**, which encodes each knob's fail-safe posture:

```ts
writeActions:            process.env.WRITE_ACTIONS_ENABLED === '1',     // absent ⇒ OFF (fail-closed)
ssh.enabled:          process.env.SSH_ENABLED       !== '0',     // absent ⇒ ON  (fail-open)
auth.enabled:            process.env.AUTH_ENABLED          === '1',     // absent ⇒ OFF
auth.requireOnIngress:   process.env.AUTH_REQUIRE_ON_INGRESS === '1',   // absent ⇒ OFF
autoPing.enabled:        process.env.AUTO_PING_ENABLED     === '1',     // absent ⇒ OFF (fail-closed, v0.30)
refreshTrial.enabled:    process.env.REFRESH_TRIAL_ENABLED === '1',     // absent ⇒ OFF (fail-closed, v0.75.0)
logArchive.driver:       process.env.LOG_ARCHIVE_DRIVER    !== '0',     // absent ⇒ ON  (v0.75.4; moot: absent LOG_ARCHIVE_DAYS ⇒ archive off)
```

Write-actions, the login gate, auto-ping and the refresh trial default **off** when their env var
is missing; SSH and the archive's driver stream default **on** (the archive
itself is off without `LOG_ARCHIVE_DAYS`, so a missing driver flag archives
nothing). That asymmetry is intentional: a forgotten
`WRITE_ACTIONS_ENABLED` leaves the add-on a read-only monitor, while a forgotten
`SSH_ENABLED` still serves the TUI. Because the run script *always* exports
`1`/`0` for all seven, the code-side default only ever binds in bare-metal dev; in
the add-on the exported value wins. The comment "OMITTING the export entirely
makes the option DEAD (server only ever sees its code default)" is the invariant
that keeps the two ends in lock-step.

### 12.2 Full option reference

The `options:`/`schema:` order in `config.yaml` is also the on-screen order (HA
renders the form by `schema:`), grouped from everyday settings at the top down to
advanced ones. Every option below is a **tunable default** unless noted.

v0.72.0 adds **no option**: the pause on autonomous writes is runtime state
(`Z` on ENGINE, or the optional `input_boolean.zwave_tui_pause_autonomy`;
§11.12), and automatic remediation is decided, not configurable (DESIGN §3.5).
v0.75.0 adds one, `refresh_trial_enabled` (§11.14): it switches on an
experiment, not an admission.

| Option (config.yaml) | Default | Schema | Env var (run script) | config.ts field | Notes |
| --- | --- | --- | --- | --- | --- |
| `auth_enabled` | `false` | `bool` | `AUTH_ENABLED` (1/0) | `config.auth.enabled` | Gates DIRECT (SSH/`:8788`) access only. |
| `auth_idle_lock_min` | `0` | `int(0,240)` | `AUTH_IDLE_LOCK_MIN` | `config.auth.idleLockMin` | Minutes of no keystrokes before a web-console session that typed a login re-locks (SSH sessions never re-lock); `0` disables. An idle web-console connection is also closed after 5 min (§11.9). |
| `auth_max_attempts` | `3` | `int(1,10)` | `AUTH_MAX_ATTEMPTS` | `config.auth.maxAttempts` | Failed attempts from one address before an escalating backoff starts (5 s, doubling to 5 min), kept across reconnects. The web console's login screen also disconnects at this count; SSH refuses further tries until the backoff ends. |
| `auth_require_on_ingress` | `false` | `bool` | `AUTH_REQUIRE_ON_INGRESS` (1/0) | `config.auth.requireOnIngress` | Also gate the HA-sidebar console. |
| `auto_ping_after_min` | `10` | `int(2,120)` | `AUTO_PING_AFTER_MS` (run script ×60000) | `config.autoPing.afterMs` | Dwell before a Dead mains node's first probe; waits of 10/30/60 m BETWEEN attempts. At the default `max_attempts=3` only the first two waits are reached (10 m dwell + 10 m + 30 m ⇒ ~50 m to the give-up); the 60 m rung governs the third wait onward at `max_attempts ≥ 4`. |
| `auto_ping_enabled` | `false` | `bool` | `AUTO_PING_ENABLED` (numeric-bool) | `config.autoPing.enabled` | The engine's autonomous probes (§11.12). Also requires `write_actions_enabled` — the master gate is never bypassed. |
| `auto_ping_max_attempts` | `3` | `int(1,10)` | `AUTO_PING_MAX_ATTEMPTS` | `config.autoPing.maxAttempts` | Probes per dead episode, then the node is left to the human path. Each unanswered ping is followed by one routed read when the node has a switch/light value to read, withheld after two read revivals of the node in 24 h (v0.70.0). Recovery resets the budget. |
| `auto_ping_stale_min` | `120` | `int(0,1440)` | `AUTO_PING_STALE_MS` (run script ×60000) | `config.autoPing.staleMs` | Liveness sweep cadence: each listening non-Dead node is probed once per this interval, chatty or not — by one routed read since v0.71.0, a NoOp ping where it has no switch/light value; `0` disables the liveness lane. One probe per tick, stalest first. |
| `driver_ws_url` | `ws://core-zwave-js:3000` | `str?` | `DRIVER_WS_URL` | `config.driverWsUrl` (`\|\| null`) | **Empty ⇒ disabled.** Strictly read-only telemetry. |
| `log_archive_days` | `14` | `int(0,60)` | `LOG_ARCHIVE_DAYS` | `config.logArchive.days` | Days the durable log archive keeps, today included (§12.9); `0` turns it off and deletes the files it wrote, hourly until none is left. Absent env ⇒ `0` (off). |
| `log_archive_driver` | `true` | `bool` | `LOG_ARCHIVE_DRIVER` (numeric-bool) | `config.logArchive.driver` | Also archive the Z-Wave JS driver's log stream, redacted (§12.9). Off keeps only the add-on's own log. |
| `log_archive_max_mb` | `200` | `int(10,2000)` | `LOG_ARCHIVE_MAX_MB` | `config.logArchive.maxBytes` | The archive's size cap; the oldest whole files go first, today's never. Clamped to the schema range. |
| `log_level` | `info` | `list(trace…fatal)` | `LOG_LEVEL` | `config.logLevel` → `createLogger` | Threshold for the add-on log. `warning` and above silence the operational stream while still surfacing warnings and errors. **Dead config until v0.25.0** — it was parsed and then read by nobody. Since v0.50.0 every line except `info` is prefixed with its level (`DEBUG:`, `WARNING:`, `ERROR:`, `FATAL:`; see §12.9); `info` stays bare. |
| `refresh_interval` | `2` | `int(1,30)` | `REFRESH_INTERVAL_MS` | `config.refreshMs` | **seconds → ms**: run script does `* 1000`. Cheap render/roster cadence. |
| `refresh_trial_enabled` | `false` | `bool` | `REFRESH_TRIAL_ENABLED` (numeric-bool) | `config.refreshTrial.enabled` | The pre-registered refresh trial (§11.14). Also requires `write_actions_enabled` and auto-ping running unsuppressed; sends nothing otherwise. A start with it off clears a kill latch. |
| `route_poll_interval` | `10` | `int(5,120)` | `ROUTE_POLL_INTERVAL_MS` | `config.routePollMs` | **seconds → ms**. The evidence-sample tick: the detection engine's tick (symptoms, learned baselines, refresh-trial decisions). It polls nothing; node and controller statistics are pushed as the driver reports them. Each tick records one controller sample, so the 240-sample controller ring behind the INTERFERENCE screen's serial-link rates spans 240 × this interval, and the newest 24 that its noise-trend spark draws span 24 × it (§10.7). |
| `signal_display` | `margin` | `list(margin\|dbm)` | `SIGNAL_DISPLAY` | `config.signalDisplay` | Anything not exactly `"dbm"` ⇒ `'margin'`. Live-toggleable in the TUI (`T`). |
| `ssh_enabled` | `true` | `bool` | `SSH_ENABLED` (1/0) | `config.ssh.enabled` | Fail-**open** (`!== '0'`). |
| `users` | `[]` | repeatable `{username: str, password: password}` | `ZWAVE_USERS` (JSON) | `config.auth.users` | See §12.2.1 — lifted as JSON. |
| `write_actions_enabled` | `false` | `bool` | `WRITE_ACTIONS_ENABLED` (1/0) | `config.writeActions` | Master gate for all mutating actions. Off ⇒ pure monitor. |
| `zwave_entry_id` | `""` | `str?` | `ZWAVE_ENTRY_ID` | `config.entryId` (`\|\| null`) | Empty ⇒ auto-discover via `config_entries/get`. |

Two schema choices are deliberate and marked "do not tidy" in `config.yaml`:

- `driver_ws_url` uses **`str?`, not `url?`**. HA's voluptuous `url?` validator
  rejects an empty string on Save, and an empty `driver_ws_url` is how the driver
  client is turned off. The runtime validates the address itself.
- The `users` password field renders `password` (masked) but the stored value may
  be plaintext **or** a `scrypt:<salt>:<hash>` string — the type is intentionally
  permissive so an operator can paste a pre-hash.

`translations/en.yaml` supplies each field's on-screen `name` and `description`.
Its keys must byte-match the `config.yaml` option keys: a typo silently falls
back to the raw KEY with no warning. Port labels are single-sourced from
`config.yaml`'s `ports_description:` (there is no `network:` block in the
translations), and the `2324/tcp` label reads **"SSH TUI (password login with a
login-gate user; refused while auth_enabled is off). Change the LAN port here,
in Network."**

#### 12.2.1 The `users` list is lifted differently

`users` is a structured (repeatable) option, so it can't go through `opt` as a
scalar. The run script lifts it from the options file as compact JSON, with an
empty-array fallback:

```bash
export ZWAVE_USERS="$(jq -c '.users // []' "${OPTIONS}" 2>/dev/null || echo '[]')"
```

`config.ts` then runs it through `parseUsers(process.env.ZWAVE_USERS)`
(`auth/loginPolicy.ts`), which JSON-parses defensively (any parse failure or
non-array ⇒ `[]`) and keeps only rows with a non-empty `username` **and** a non-empty `password`.

### 12.3 Internal paths and the `/data` volume

Several paths are **hard-coded in the run script — no user knob** — and point at
the persistent `/data` volume (granted by `map: - data:rw` in `config.yaml`, so
they survive restarts, reconnects, and updates):

```bash
export PORT=8788
export HOST=::
export SSH_HOST=::
export SSH_PORT=2324                # fixed; remap the LAN side in Network
export HISTORY_PATH=/data/history.json    # v0.5 RSSI/RTT sparkline ring
export EVIDENCE_PATH=/data/evidence.json  # M2 symptom-engine time series
export BASELINES_PATH=/data/baselines.json# M3 learned per-node normals
export OUTCOMES_PATH=/data/outcomes.json  # M5 action-efficacy ledger
export AUTONOMY_PATH=/data/autonomy.json  # v0.72.0 the autonomy pause (§11.12)
export TRIAL_PATH=/data/refresh_trial.json # v0.75.0 the refresh trial (§11.14)
export LOG_ARCHIVE_DIR=/config/logs       # v0.75.4 the durable log archive (§12.9)
export LOG_ARCHIVE_HOLD=/tmp/zwave-tui-backup.hold # v0.76.0 the backup hold (§12.9)
```

`/config` is the add-on's `app_config` folder (mapped since v0.75.4;
`/addon_configs/<slug>` in the SSH add-on, which can read it). Only the log
archive lives in `/config`. Since v0.76.0 its finished days go into the
add-on's backups; `backup_exclude: ["logs/*.log", "*.tmp"]` keeps today's file
and every temp file out, in `/config` and in `/data` — the Supervisor applies
an app's exclude patterns to both folders and matches each path before reading
the file — and `backup_pre`/`backup_post` hold the archive's housekeeping while
the copy runs (§12.9).

Supervisor 2026.07.1 renamed the map type from `addon_config` to `app_config`,
with the same folder and the same `/config`; since v0.78.2 the add-on uses the
new name, because the old one logs a Supervisor warning at every store reload.
An older Supervisor does not know the new name. From 2023.12.1 it drops the
entry (from 2025.08.3 with an "invalid map entry" warning), so there is no
`/config` mount: the archive is written inside the container, which backups do
not cover and the Supervisor removes at every stop. 2023.12.0 and earlier
reject the add-on outright.

`/data/autonomy.json` differs from the stores above in one respect: it is
written only when the pause changes (TUI pause/resume, or a new reading of the
HA toggle), and an unreadable one reads as **paused** rather than as empty —
fail closed, because it is a safety latch, not learned state.

`/data/refresh_trial.json` (v0.75.0) holds the refresh trial's assignments,
tallies, exclusions and latch. It is written through on every change and, for an
assignment, **before** anything is sent. An unreadable or malformed file latches
the trial off and is left untouched (its tallies may be the only record of the
experiment); move it aside to start a new trial. A trial switched on with no
`TRIAL_PATH` latches itself off.

`config.ts` reads each with the `|| null` idiom, e.g.
`historyPath: process.env.HISTORY_PATH || null`. The semantics of that pattern are
important:

- **Under the add-on**, the path is exported, so each store persists atomically
  (temp-write + rename) to `/data`.
- **In bare-metal dev**, the var is absent ⇒ `null` ⇒ the store runs
  **in-memory only**. The engine still functions; it just forgets across a
  restart.

Flush cadence is fixed in code, not a knob. The relevant defaults in `config.ts`:

```ts
historyFlushMs:  Number(process.env.HISTORY_FLUSH_MS  ?? 120_000),  // 120 s + on shutdown (v0.26)
evidenceFlushMs: Number(process.env.EVIDENCE_FLUSH_MS ?? 900_000),  // 15 min + on shutdown (v0.26)
```

The run script never exports `HISTORY_FLUSH_MS`/`EVIDENCE_FLUSH_MS`, so those
`??` defaults always bind in production. **These are the values that decide** —
`zwaveData` reads `opts ?? env ?? default` and `index.ts` passes the config
value as `opts`, so the constructor's own default is unreachable in production.
A v0.26 draft raised only the constructor default and the change was inert;
`configContract.test.ts` now pins both layers to the same number.

All four stores are dirty-gated (`history`, `evidence`, `baselines`,
`outcomes` — the last of these gained its gate in v0.26, having previously
rewritten unconditionally 288×/day while this section claimed otherwise). The
evidence store also writes when the symptom engine's carry changes (v0.79.3),
and at every save while the carry holds a driver link the server ended that no
handshake has followed (v0.79.5, §5.9), so a flush while a link the server or
the network ended is down (a Z-Wave JS restart or shutdown, for one) rewrites
the whole file even when nothing was recorded. Be honest about what
the gates buy: on a live mesh recording a sample every ~10 s
the evidence store is dirty at nearly every flush, so the steady-state saving is
the **cadence**, not the gate — measured at roughly **3×**, with the remaining
cost dominated by the 14-day coarse tier, still rewritten in full each flush.
Cadences are chosen (per `DESIGN.md` §3.1) to bound crash-loss against SD-card
write amplification; at 15 min the evidence loss window is a few samples of a
fine ring that is display + recent-window evidence only.

`SUPERVISOR_SOCKET` is conspicuously **not** exported: it is the Supervisor's to
set, and the Node process inherits it. `config.ts` reads it as `supervisorSocket`
(§12.3.2). It is not set in dev, where the WS client no-ops rather than crashing,
unless the `DEV_HA_*` variables name a Home Assistant (§12.4).

#### 12.3.1 Dual-stack bind

`HOST`/`SSH_HOST` default to `::` so Fastify and the SSH server listen
dual-stack. Node does not set `IPV6_V6ONLY`, so one `::` socket accepts both v4
and v6. The header comment in `config.ts` documents *why* this matters: binding
only `0.0.0.0` silently breaks clients that resolve a hostname to its IPv6
address (macOS does this by default for `.local`) — they reach the host's IPv6
stack with no listener and get a TCP RST. The Dockerfile's image-level `ENV`
sets `HOST=::` as well, and the run script exports `::` again at start, so the
two agree.

#### 12.3.2 The way to Home Assistant: the Supervisor's Unix socket (v0.80.4)

The Supervisor's API carries Home Assistant's WebSocket and REST API under
`/core`. The add-on reaches it on **a Unix socket of the add-on's own**, at the
path in `SUPERVISOR_SOCKET` (`/run/supervisor/api/supervisor.sock` on the
reference install). The socket identifies the add-on; no token is read on it.
Both of the add-on's transports use it (`ha/supervisorSocket.ts`):

| Transport | Over the socket |
| --- | --- |
| WebSocket (`ha/haWsClient.ts`) | `ws+unix:<socket>:/core/websocket`. The auth message is still required and carries no token. |
| Published states (`haStates.ts`, §12.11) | `POST /core/api/states/…` with no `Authorization` header, by `node:http` (Node's `fetch` takes no socket path), one connection per post |

**There is no other way in (v0.81.0).** The other route to the Supervisor, TCP to
the host `supervisor` with a token, is one the Supervisor has deprecated. v0.80.5
stopped asking for the token: with `supervisor_api_tcp: false` in `config.yaml`
the Supervisor puts none in the add-on's environment and drops the one it had
issued, so the container holds no token that could call the Supervisor over TCP.
v0.81.0 removed the code for the route: the `ha_ws_url` option is gone, and
nothing in the server reads a token from the add-on's environment.

**Supervisor 2026.11.1 or later is needed**, the first release to give an add-on
the socket. On an older one the add-on logs `the Supervisor gives this add-on no
Unix socket` at warning level and does not connect to Home Assistant.

A socket that fails is an error, retried as any lost connection is. The start
line in the add-on log names the address in use, and so does the line logged at
each connection (`connected to ws+unix:…`).

### 12.4 Portability and the `DEV_HA_*` variables

The add-on is written to run on *any* Z-Wave JS install and to be startable
outside HA for development. Two mechanisms carry that:

**Auto-discovery.** `zwave_entry_id` empty ⇒ `config.entryId` is `null` ⇒ the
data layer auto-discovers the `zwave_js` config-entry via `config_entries/get`.
Nothing about a specific controller or mesh is hard-coded, so the same image runs
on a stranger's network with zero configuration.

**A developer's own Home Assistant.** Outside HA there is no Supervisor socket,
so the WS client takes an address from `DEV_HA_WS_URL` and a token from
`DEV_HA_TOKEN`, or from the file `DEV_HA_TOKEN_FILE` names. Both are needed;
without them the client is a no-op. They are **guarded behind a non-production
check**: the Dockerfile sets `NODE_ENV=production`, so they can never take effect
inside the shipped container. The published states (§12.11) stay off in dev.

Local dev needs no build step: `server/` is Fastify + TypeScript run directly
under `tsx` (`npm start`), and `npm run typecheck` is the CI gate.

### 12.5 Container build

The `Dockerfile` is a two-stage build; `build.yaml` supplies the per-arch base:

- **Stage 1 (`serverdeps`)** runs `npm ci` on `node:22-alpine`. `tsx` is a
  **runtime** dependency, not dev-only — there is no compile step, the server
  runs raw TypeScript — so it must never be `--omit=dev`'d away or startup breaks.
- **Stage 2** is `FROM ${BUILD_FROM}` (the HA base image: Alpine + s6-overlay +
  bashio), `apk add nodejs npm ca-certificates tzdata`, copies `server/` +
  `node_modules` + `rootfs/`, and `EXPOSE 8788 2324`.
- `build.yaml` pins `build_from` to `ghcr.io/home-assistant/{arch}-base:3.21`
  (Alpine 3.21 ships Node 22 in `main`). Release images are built per arch on
  native runners by `publish-release.yml` (QEMU is set up only as a fallback), and a
  local-folder deploy is built by HA Supervisor on the target arch, so neither path
  normally cross-compiles.
- The build metadata `ARG`s are promoted to `ENV` at the end
  (`ENV BUILD_VERSION=${BUILD_VERSION} …`) so `process.env.BUILD_VERSION` is
  populated at runtime and `/api/version` reports the real release instead of the
  `'0.1.0'` fallback in `config.ts`.

`config.yaml` also carries the non-obvious `init: false`. HA's default
`init: true` wraps the container with Docker's `tini` as PID 1; the HA base image
already ships its own s6 init at `/init`, and with `tini` in front s6-overlay
refuses to start ("can only run as pid 1"). Turning `tini` off lets `/init` (s6)
be PID 1 — mandatory for any add-on on the official HA base images.

### 12.6 The LOCAL add-on deploy model (as actually operated)

The repository is published as a Home Assistant **add-on repository** —
`repository.yaml` advertises the store entry, and `config.yaml`'s `image:` key
(`ghcr.io/<owner>/{arch}-zwave-tui`) points Supervisor at the prebuilt
multi-arch images `publish-release.yml` pushes for every release (§12.7). A store
install and the Update button **pull** the image for `version:`; nothing is built
on the user's host. That is the path documented in `README.md` for anyone
installing it. `configContract.test.ts` pins the image name in `image:` (the
`{arch}-zwave-tui` part) to a package name the workflow pushes; it does not check
the `ghcr.io/<owner>/` prefix.

The add-on can also run as a **local add-on** (slug `local_zwave_tui`): the repo's
`zwave_tui/` folder copied into the host's local add-on directory. What
Supervisor then does depends on one line of the copied `config.yaml`:

- **With `image:`** it pulls the published GHCR image for `version:`, exactly as
  a store install does. The copy only supplies the manifest, so the release for
  that version must already be published; an unpublished version fails to
  install.
- **Without `image:`** it builds the copied `Dockerfile` on the device (minutes,
  not seconds) and runs that build. This is the path for iterating on code that
  has no release yet.

The recipe, with its gotchas:

1. **Typecheck first** — `npm run typecheck` in `server/` (there is no compile
   step to catch errors otherwise).
2. **Copy the tree** to the host's local add-on directory. `scp` is unreliable
   for this tree; use a **tar-pipe** (for example `git archive` piped over ssh).
3. **Decide on `image:`** as above: keep it to run a published release, remove
   it to build from source.
4. **Reload + apply**: `/store/reload`, then the add-on `…/update`.
   - **Gotcha:** `…/update` **NO-OPs when the version is unchanged.** To force a
     rebuild at the same `version:`, call `…/rebuild` instead. (`version:` only
     bumps between releases, so intra-version iteration must use `rebuild`.)
   - **Gotcha:** an add-on already in `error` state is updated but not started;
     start it explicitly after the update.

Only the copy without `image:` builds from source; the store path and a copy
that keeps `image:` pull the published GHCR image and involve no on-device
build.

### 12.7 Release pipeline

Five workflows guard and publish the project. Two gate every change:

1. **`ci.yml`** (pushes to and PRs into `main` — a **required** check: `main` is
   protected and these contexts must pass to merge, with admin bypass left on
   for urgent fixes) — type-checks and runs the
   full server test suite (`tsc --noEmit -p tsconfig.test.json`, which covers the
   test tree too), smoke-builds the add-on container for amd64 and aarch64 (each
   on a native runner), and builds the printable manual, failing the PR if
   `DOCS.md` stops converting cleanly.
2. **`codeql.yml`** (pushes to and PRs into `main`, and weekly; also a required
   check) — CodeQL `security-extended` analysis of the server. Results are
   uploaded to the
   Security tab, and `.github/scripts/check-sarif.mjs` fails the job on
   actionable findings, because an upload alone does not fail a build.

**Runners (v0.75.3; CodeQL v0.75.4).** Every job runs on a pinned image, never `ubuntu-latest`: `ubuntu-26.04`, with both image builds on native runners (`ubuntu-26.04-arm` for aarch64). CodeQL followed in v0.75.4: its published system requirements still list Ubuntu 22.04 and 24.04 only, but its analysis runs on 26.04 — the move's own run passed with no platform warning — and the required check fails closed if a later release stops working. Since v0.76.0 a pull request's CodeQL analysis covers the whole codebase: codeql-action v4 makes PR runs "diff-informed" by default, keeping a result only when its source or sink sits on a changed line, so `codeql.yml` sets `CODEQL_ACTION_DIFF_INFORMED_QUERIES: 'false'` on the job (only the exact value `false` turns it off) and `check-sarif.mjs` refuses a SARIF whose `runs[].properties.incrementalMode` includes `diff-informed`; `overlay` alone, an incremental database build, passes. `ubuntu-latest` itself moves to 26.04 in a rollout from 2026-10-19 that would have changed python3, Docker, the docs job's pandoc and LibreOffice and the AppArmor job's `apparmor_parser` (5.0.2 on 26.04) under every job at once, and could mix images within one run. `test/workflowRunners.test.ts` holds the rule.

Three form the release relay:

3. **`release.yml`** (manual `workflow_dispatch`) — the one-click way to open a
   release: computes the next version, refuses one whose tag already exists,
   bumps `version:` in `config.yaml` together with `server/package.json` and the
   two version fields of `server/package-lock.json`, prepends a plain
   `## X.Y.Z` CHANGELOG section, rotates the oldest sections into
   `docs/CHANGELOG-history.md`, and opens a `release/vX.Y.Z` PR titled
   `Release vX.Y.Z` with auto-merge enabled.
4. **`tag-release.yml`** (a push to `main` that touches `config.yaml`, acting only
   when the commit subject starts with `Release v`) — reads the version from
   `config.yaml`, refuses to tag when `server/package.json` disagrees, pushes the
   annotated `vX.Y.Z` tag, and dispatches `publish-release.yml` for that version:
   a tag pushed with the default `GITHUB_TOKEN` cannot trigger another workflow
   by itself. A tag that already exists makes it a no-op.
5. **`publish-release.yml`** (a `vX.Y.Z` tag push, or `workflow_dispatch` with a
   `version` input) — checks the version against `config.yaml`, re-runs the
   tests, builds and pushes the aarch64 + amd64 images to GHCR
   (`ghcr.io/<owner>/{arch}-zwave-tui`, tagged `X.Y.Z` and `latest`, each arch on
   a native runner), builds the manual (`.docx` via pandoc + `.pdf` via
   LibreOffice), and cuts a GitHub Release using that version's `CHANGELOG.md`
   section as the notes, with the manual attached. A missing CHANGELOG section
   fails the release; a Release that already exists is not re-created.

Cutting a release is therefore: bump `version:` in `config.yaml`,
`server/package.json` and `server/package-lock.json` together
(`configContract.test.ts` pins them to each other), add a plain `## X.Y.Z`
CHANGELOG section and run `node .github/scripts/rotate-changelog.mjs`, and
squash-merge with a subject that starts `Release vX.Y.Z`
— or run `release.yml`, which opens that PR. Tagging is automatic; there is no
manual tag push. A merge whose subject does not start `Release v` releases
nothing. The dispatch path remains for running the release of an existing tag:

```bash
gh workflow run publish-release.yml -f version=X.Y.Z
```

The GHCR images pushed here are what store installs and updates pull (§12.6).
Green tests plus adversarial multi-agent review are the merge gate.

### 12.8 Security posture

The add-on handles no personal data and moves no money, but it can read a home's
Z-Wave device state and — with an opt-in — mutate the mesh, so its access is
treated as **privileged**. `SECURITY.md` and the code together define the posture.

**Read-only by default.** `write_actions_enabled` defaults **off**; a fresh
install exposes no mutating control. `homeassistant_api: true` grants the add-on
the Core WS/REST API (through the Supervisor, §12.3.2) needed for `zwave_js/*` reads;
`hassio_api: false` because no Supervisor-level calls are made; **`panel_admin:
true`** — the sidebar panel is restricted to Home Assistant **administrators**;
`host_network: false`.

> **Changed in v0.24.4.** This was `panel_admin: false`, which exposed the panel
> to *every* HA user while the add-on treats "arrived via ingress" as full
> operator authority — so the only authorisation the mesh-mutating console
> received was "HA let this browser through", and that bar had been lowered to
> non-admins. The official Z-Wave JS add-on takes the same position
> (`require_admin: true`). Note that Home Assistant registers an add-on panel
> **once**: after changing this, `require_admin` stays stale in the running
> frontend until an HA **Core restart** — an add-on restart, an add-on update,
> and a `hassio` config-entry reload all leave it unchanged. Verify with the
> `get_panels` WebSocket command, not by reading this file.

**Every operator mutation is human-gated; the engine is advisory except auto-ping (§11.12) and the refresh trial (§11.14).** When write
actions are enabled, each action — mesh maintenance (ping / refresh / re-interview /
rebuild-routes / remove-failed), **v0.23 device control** (on/off/toggle, open/close,
lock/unlock), and **config writes** — still requires the operator to type the literal word **CONFIRM**, whether it
starts from the Actions Menu or a shortcut key (only a bare `p` ping shortcut is
immediate). Device control + config writes are operator ops, never engine
remediation, so they are never attributed to the learning ledger. The learned engine **recommends but does not execute its recommendations** —
the executor / `auto_remediation` / `auto_safe` tiers are *designed* (`DESIGN.md`
§3.5) but **not built**. Two automatic paths ship, and neither reads the
planner's recommendations: **auto-ping** (§11.12), a separate module restricted
to its ping and one routed read, and the **refresh trial** (§11.14,
`refresh_trial_enabled`), which sends `zwave_js/refresh_node_values` to a node
in a live `rtt-degraded` episode that its p = 0.5 coin assigns to the treated
arm, and decides only while auto-ping runs unsuppressed. Both are off by
default, both are double-gated behind `write_actions_enabled`, and one switch
pauses both (§11.12). As a corollary of that design, a **route rebuild is never surfaced as a
runnable engine recommendation**: it cannot fix a physical link, it deletes
manual priority routes, and it *throws* on Long-Range nodes — so the planner's
protocol/topology gates strip it. (The manual `R` "rebuild ALL" key still exists
in the Actions Menu, but only behind the write gate + a mandatory confirm, and
never as engine advice.)

**All mesh mutations ride the HA WebSocket** (authenticated by the Supervisor, §12.3.2).
The separate, **unauthenticated driver WebSocket** (`ws://core-zwave-js:3000`) is
used **strictly read-only**, behind a closed command allowlist (`set_api_schema`,
`start_listening`, and the log-stream pair `start_listening_logs` /
`stop_listening_logs` — four, frozen), and is **never proxied or
re-exposed** to the TUI, ingress, or logs verbatim. Empty `driver_ws_url`
disables it entirely; a server unreachable since the add-on started, an untested schema, or a
different-network home id leaves the driver-fed telemetry blank the same way. The
add-on still monitors through Home Assistant, but in each case auto-ping and the
liveness sweep cannot run (with auto-ping on, it reports `no-capability-data`,
which raises `binary_sensor.zwave_tui_degraded`), and the quiet-node,
missed-report, missed-replies, s2-desync and repeated-frames detectors stay
silent.

**Trust model / ports.** Access over the HA sidebar (ingress) is already
HA-authenticated — the add-on sees an `X-Ingress-Path` header from the Supervisor
network — so it skips the login gate unless `auth_require_on_ingress`. Direct LAN
access is not HA-authenticated: only `2324/tcp` is published on the LAN, as the
SSH TUI (labeled "SSH TUI (password login with a login-gate user; refused while
auth_enabled is off)"), and `:8788` is never a mapped host port, so from the LAN
it is reached **only through HA Ingress**. Every SSH login needs a password
checked against the login gate's users (§12.2), with the shared per-peer backoff
below; while `auth_enabled` is off, or no user is configured, every SSH login is
refused, so over SSH the gate is mandatory. A web-console connection that does
not arrive through Ingress can only come from Home Assistant's internal add-on
network, and it faces the login gate only while `auth_enabled` is on: while it
is off (the default), such a connection opens the TUI with no login. With the
gate on and no users configured it **fails closed** and denies that connection.

**Auth internals** (`auth/loginPolicy.ts`), hardened after adversarial review:

- Passwords are **normalized to scrypt at startup**, so `verify()` always runs
  exactly one scrypt whether the stored value was plaintext or `scrypt:<salt>:
  <hash>`. A username-miss verifies against a random real `dummyHash`, so a
  missing username costs the same as a wrong password — **no timing-based user
  enumeration**.
- `verify()` is **async** (`crypto.scrypt`, not `scryptSync`), keeping credential
  checks off the single Node event loop.
- A **shared per-peer backoff** escalates across connections: past `maxAttempts`
  it arms `BACKOFF_BASE_MS` (5 s) doubling to `BACKOFF_CAP_MS` (5 min), so
  dropping and reconnecting does not reset the brute-force budget. The throttle
  map is capped at `MAX_THROTTLE_ENTRIES` (4096) so a flood of distinct peers
  can't grow it unbounded. `SCRYPT_KEYLEN` is 32.
- A plaintext password must not begin with `scrypt:` (that prefix marks a
  pre-hashed value); any other plaintext is fine.

**Boundary hygiene.** Device names and externally-sourced state strings are
stripped of control/ANSI sequences before reaching the terminal frame; inbound
console WebSocket frames are size-capped. Persisted evidence and learned state are
tagged with the controller's `homeId`, and a mismatch (a stick swap / different
NVM) never aliases one network's data onto another. The evidence store
**purges** its rings (and `reset()` immediately rewrites the on-disk file so a
crash cannot resurrect the old rings); the learned stores — outcome ledger,
baselines, history — are wiped from memory and **parked** with saves latched off,
nothing archived or deleted, until the operator answers the identity decision
(v0.64.0; see the Mesh Identity chapter).

**Scope.** In scope: the add-on server (`server/`), its HTTP/console/SSH
surfaces, the action-runner, and the auth paths. Out of scope (report upstream):
HA Core, the Z-Wave JS integration and driver, the Supervisor, and the physical
radio.

### 12.9 The container-log contract

> **The durable log archive (v0.75.4, `logArchive.ts`).** HAOS fixes the host
> journal at 500 MB (`SystemMaxUse=500M` in its read-only
> `/etc/systemd/journald.conf`, with no persisted drop-in), and the busiest
> writer on the host decides how far back it reaches — about 41 h on the
> reference host. So the add-on also keeps its own logs:
>
> - **What:** every line this add-on logs (`zwave-tui-YYYY-MM-DD.log`) and, with
>   `log_archive_driver` on, every driver `logging` event from the driver
>   WebSocket at the driver's own log level (`zwave-js-YYYY-MM-DD.log`), each
>   line prefixed with its UTC ISO time. The logger is created after the
>   archive, so the boot sequence is in it; shutdown flushes it, and the fatal
>   path writes it synchronously so the line that explains a crash is kept.
> - **Where:** `/config/logs` in the container, `/addon_configs/<slug>/logs` on
>   the host — readable over SSH without docker or protection-mode changes.
>   `ls /addon_configs/*zwave_tui/logs`, `zcat`/`zgrep` for finished days.
> - **How long:** `log_archive_days` (default 14, today included; `0` = off).
>   Off, what the archive wrote while it was on (`zwave-tui-*`/`zwave-js-*`
>   days and temp files, nothing else) is deleted at start and hourly until
>   none is left, under the same backup hold, and the add-on log says how many
>   went (v0.76.0): finished days are backed up, and an archive turned off must
>   not ride along in every later backup.
>   Finished days are gzipped hourly; files older than the window are deleted;
>   past `log_archive_max_mb` (default 200) the oldest whole files go first, and
>   today's never. Lines are buffered and appended every 2 s.
> - **Secrets:** zwave-js masks lock user codes, admin codes, credentials and
>   PINs in its CC log entries (`****`) and does not log a change of any value
>   it marks `secret`. The archive redacts again as a second layer, for
>   whatever a driver version, a CC or a line shape lets through: everything
>   after `userCode[n]`, `adminCode`, `credential[n]` or `adminPinCode` is cut
>   (in both the driver's and zwave-js-server's line shapes); a
>   `[User Code]`/`[User Credential]` line with any other property keeps only
>   its tags; an `EntryControlCCNotification` loses everything after
>   `event data:` (zwave-js masks it only for Enter and cached keys, and a
>   keypad can send the typed PIN with arm and disarm); and SmartStart DSKs,
>   128-bit key-shaped hex strings, JWTs and bearer tokens are replaced.
>   zwave-js cuts its text at 80 columns wherever the column falls, mid-token
>   included, so every pattern is matched both in the text as written and with
>   the wraps joined. Two public S2 values `verbose` prints are kept (v0.76.0):
>   a Nonce Report's receiver entropy and a SPAN extension's sender EI. Both go
>   over the air in clear, and the SPAN is derived from them together with the
>   network key, so neither reveals anything without it; each is kept only as
>   the whole value of its own line, directly under the tag zwave-js prints it
>   under, in the lower-case `0x` form it writes. Every other 128-bit hex string
>   is still replaced (the MPAN state and keys a development build prints, a
>   label out of place, a value a wrap has split), and so is a 32-byte S2
>   public key, whose first 16 bytes are the DSK for an unauthenticated node.
> - **Raw frames (v0.76.0):** at `debug` zwave-js logs every byte exchanged
>   with the controller as a `SERIAL` entry, and at `warn` (so at the default
>   `info` too) it dumps a frame it cannot parse. A non-secure frame's payload
>   is plaintext (a lock's user code, for one), and during an S0 inclusion the
>   network key travels under a fixed, published temporary key. A SERIAL entry
>   keeps only its first line, with the frame cut to its first four bytes
>   (start, length, type, function id) and its length when the event carries
>   its formatted text: `SERIAL « 0x012a00a8… (54 bytes)`. An entry counts as
>   SERIAL by its label, its context or the forwarder's exact text shape, any
>   one being enough; ACK, NAK and CAN carry no payload and stay. A hex run that
>   starts a line and runs to the end of an entry (zwave-js 15.31.1 writes one
>   only in that dump) is cut the same way, and so is a raw `payload:` (an
>   unimplemented CC), `event parameters:` or `parameters:` (the controller's
>   `[Notification]` line at `info`, for an event with no parameter
>   definition) value of more than four bytes, wraps included, under the
>   tree's `│` gutter too (any child but the last).
> - **Development builds (v0.76.0):** with `NODE_ENV` development or test on
>   the Z-Wave JS server, zwave-js prints S0/S2 `plaintext`, `ciphertext`,
>   `IV`, `auth data`, `auth tag`/`auth code` and `key` values: decrypted user
>   codes, and during an S0 inclusion the network key. Each is cut to its
>   length, with not one byte kept. The official images run in production
>   mode.
> - **Control characters (v0.76.0):** every control character but tab and
>   newline (C0, DEL, C1) is written as U+FFFD, in both files. A node's name is
>   decoded as raw bytes, and an escape sequence would act on the terminal of
>   whoever reads the file; the marker is not a hex digit, so a key beside it
>   is still replaced.
> - **Gaps (v0.76.0):** every gap in the driver file is marked with an
>   `[archive]` line, in order with the lines around it: the subscription and
>   the driver's log level, each storm pause (lines, seconds, rate, level,
>   resume time), each resume (duration, lines dropped), a silence
>   re-subscribe, a level change, a node-filter change, a refusal, and the end
>   of the stream with the loudest level the connection received. `zgrep '\[archive\]'` lists them. The dropped count
>   covers only lines that reached the add-on after the stop; lines the driver
>   logged while unsubscribed were never sent and are not estimated.
> - **Failure:** writes count their bytes, so one that fails part-way resumes
>   at the byte where it stopped and nothing is written twice. Unwritten lines
>   are held one by one (up to 1 MiB per stream, oldest dropped and counted),
>   the failure is reported once per 10 minutes on stdout, and the next flush
>   retries; the first write that succeeds records exactly how many lines were
>   dropped. A folder removed under a running add-on is made again. An uncaught
>   throw or rejection files its stack and writes the buffer
>   (`uncaughtExceptionMonitor`, which leaves Node's own exit unchanged); the
>   shutdown backstop and the fatal path also write what a flush had taken and
>   not yet written, ahead of the line that explains the exit.
> - **Late lines and odd clocks:** a line held through a failing write past
>   midnight joins the day already compressed as one more gzip member (`zcat`
>   reads members in order), and a `.gz.tmp` a crash left behind is deleted. A
>   file dated after today, from a clock that ran ahead, cannot age out, so the
>   size cap reaches it after the past days instead of never.
> - **Backups (v0.76.0):** finished days (`*.log.gz`) go into the add-on's
>   backups; today's file and every `*.tmp` do not (`backup_exclude:
>   ["logs/*.log", "*.tmp"]`): today's file is still being written, so a copy
>   would be cut off. The Supervisor lists a folder once, then lstats and opens
>   each file in turn, and a file renamed or deleted in between fails the copy
>   and leaves the WHOLE add-on, `/data` included, out of that backup —
>   Home Assistant 2026.10's backup screen does not report it (it looks for the
>   failure under old job names). So `backup_pre` runs
>   `/usr/bin/zwave-tui-backup-hook pre`, creating `/tmp/zwave-tui-backup.hold`,
>   and `backup_post` runs `… post`, removing it. While the hold is fresh,
>   housekeeping commits no compression and deletes nothing, checking before
>   each step; appends to today's file go on. A pass that meets a backup says so
>   once on the add-on log (`log archive: a backup is running …`). A hold 60 min
>   or more away from now, in either direction, is ignored and reported once,
>   because a Supervisor restarted mid-backup never runs `backup_post`; a new
>   container starts with an empty `/tmp`. Both hooks exit 0 on every path,
>   since a non-zero exit, even from `post` after a good copy, drops the add-on;
>   they run by docker exec, as root, under the add-on's AppArmor profile,
>   without a shell, and the image build runs both once. Each also writes
>   `… [backup] backup started: …` / `… [backup] backup finished: …` into the
>   day's `zwave-tui-YYYY-MM-DD.log` while the archive is on (stamped to the
>   second, written directly, so up to 2 s out of order), because a hook's own
>   output reaches no log. Size: what the `.gz` days hold — measured in a
>   6.35 h verbose trial (2026-10-15), about 3.3 MB a day raw and 181–195 KB a
>   day gzipped at `verbose` (about 2.7 MB a backup for 14 days), and about
>   16 KB a day raw at `info`, bounded by `log_archive_max_mb`. The archive is
>   not what makes `verbose` expensive: the Z-Wave JS app writes every entry to
>   the host journal too (§6.11). A restore replaces the add-on's config
>   folder with the backup's copy: finished days up to the day before the
>   backup return, and every line written after it is lost — copy
>   `/addon_configs/<slug>/logs` off first if those days matter; a backup made
>   before v0.76.0 brings the archive back empty. Uninstalling with its data
>   removed deletes it.

`logger.ts` writes to stdout, which is what `ha apps logs` and
`journalctl` surface. Every line is `[zwave-tui] ` followed, for every
severity except `info`, by the uppercase severity and a colon (`DEBUG:`,
`WARNING:`, `ERROR:`, `FATAL:`). The severities are the seven syslog names —
`trace debug info notice warning error fatal` — so `log.warn()` emits the
token `WARNING:`, not `WARN:`:

```
[zwave-tui] write actions disabled (read-only) — set write_actions_enabled to unlock
[zwave-tui] WARNING: auto-ping is enabled but write_actions_enabled is OFF — it will not act
[zwave-tui] ERROR: driver-ws: handshake never completed — terminating socket for reconnect
```

(The first two lines are the live v0.50.0 output, an `info` and a `warning`
adjacent, which is the pairing the fix exists to make distinguishable.)

Until v0.50.0 the severity gated the write and was then discarded, so a `warn`,
an `error` and a routine `info` line were byte-identical on disk: `grep ERROR`
returned nothing on a log that contained errors, and the single error in a
50-hour sample carried exactly the weight of the 941 routine sweep lines around
it. `info` deliberately stays bare — it is the overwhelming majority of the
volume, and tagging it would break existing greps to no benefit.

`Logger` also carries `fatal`, the top of the ladder: the `main().catch()`
bootstrap diagnostic emits there (v0.53.0), so the reason a crash loop is
crashing survives every configurable threshold — including `log_level: fatal`,
which until then was the one setting that could produce no output at all.

Subsystems that take a bare `(msg: string) => void` accept `LogSink` instead —
the callable plus optional `debug`/`warn`/`error`. Six were widened because
their failures were otherwise unreportable: the four persistence stores (a
failed save is the ONLY signal that a store stopped persisting — no screen, no
`/api/health` field), the SSH listener (a listen failure means the LAN port
never opened and nothing else says so), and the console asset check. Each opts
in per call with `(log.error ?? log)(…)` — the asset check with `warn`. A
seventh, the driver-WS client, claims `error` for its handshake timeout alone;
every other site there stays `info` deliberately, because the state machine
already reports the link on screen. The Home Assistant states publisher
(§12.11) types its sink the same way with only `warn` (v0.66.1): a publish
failure is the one line there that must survive `log_level: warning`.

The levelled sinks are optional members on the log companion (`log2.warn`,
`log2.debug`), so a caller that supplies a bare function still works and simply
lands at `info`; call sites choose their level with `(log2?.warn ?? log2)?.(m)`.

Volume and severity are separate problems. A routine line an operator can filter
is not the same as a line they cannot find, and autonomous writes — the auto-ping
sweep, the dead-node ladder's remediation probe, the verification probe — stay at
`info` in the container log for that reason: the feature was once diagnosed as a
no-op because 34 real probes existed only in the in-memory event ring, behind
the login gate, where the diagnosis never looked.

### 12.10 Degradation is disclosed, never silent

Every path that shortens text for the frame must leave evidence that it did.
The rule exists because a silent cut is not merely a short row — on a value it
is a *different value that reads as complete*. `chrome.ts` owns the token-level
forms (`shedLine` drops whole tokens with `+N`, `fieldStrip` drops whole fields,
`commandBar` drops whole keycaps with `+N`; ENGINE's own `fitBits`, in
`screens/engine.ts`, drops whole status bits the same way); `ansi.ts`
`clipWords` (v0.51.0) is the string-level form for prose that has no tokens to
shed, and it reserves TWO
columns so the `…` marker is separated from the text — `140…` would otherwise
read as `1400`.

`truncate` remains the last-resort clip and the enforcement of the frame's
`visLen <= cols` contract, so it still wraps the whole-token helpers at very
narrow widths. What it must not be is the *only* thing between a payload and
the screen. The motivating defects, all v0.51.0: an Activity Log value change of
`812 → 1240` rendered as `812 → 12` while the same frame's Detail row showed
the true number; three semantically opposite `ZW0360` verdicts rendered as one
identical sentence; and REMEDY's `[cost · basis]` provenance tag rendered as
`[physical`, an unbalanced bracket with the basis silently gone.

A panel that runs out of ROWS is governed by the same rule from the other
direction — `frame()` substitutes its own "N more lines hidden" row, so a
narrative that does not fit is disclosed as missing rather than dropped. That is
why capping a narrative with a bare `.slice()` is wrong even when the text is
long: the cap hides what the frame would have disclosed.

### 12.11 The machine-readable boundary

Everything the engine concludes was, until v0.57.0, reachable only from a
SSH screen behind a login gate — which nothing can poll and nobody watches at
3am. `/api/health` answered exactly one question, "can this add-on see Home
Assistant?", so a mesh with every node Dead and the ladder exhausted still
returned `200 OK`.

Two surfaces now carry the conclusions, and they are built from the SAME
function (`haStates.buildStates`) behind the same gate
(`haStates.conclusionsReady`, v0.79.5: the first roster and the engine's first
tick), so a monitor polling HTTP and an automation triggering on state report
the same conclusions, Home Assistant's copy up to one 30-second publish behind
while its posts succeed (the publisher posts on its interval, not when a
conclusion changes) and longer while Home Assistant answers slowly or refuses
them. After a restart, until that gate opens (at most one `route_poll_interval`
after the first roster), Home Assistant is sent nothing — it keeps what it last
held across a restart of the add-on alone, and after a host reboot or a restart
of Home Assistant it has no state for these entities until the next publish
(inferred: Home Assistant does not restore states posted through its REST API)
— and `/api/health` reports
`conclusionsReady: false`, `degraded: null` and an empty `engine` (v0.79.5;
v0.79.3 and v0.79.4 already reported there, `degraded: false` included):

- **`GET /api/health`** keeps `ok` as a pure TRANSPORT verdict — and the HTTP
  code still tracks `ok` alone, deliberately, because a degraded mesh is not a
  broken add-on and conflating them would make an existing uptime check flap on
  a single critical symptom. Alongside it: `conclusionsReady` (v0.79.5),
  `degraded` (`true` / `false` once judged, `null` before), `degradedReason`
  (`not judged yet — waiting for the first roster and engine tick` before the
  first roster, `not judged yet — waiting for the engine's first tick` after it,
  v0.82.0), and
  an `engine` object mirroring every published entity (empty before).
- **Home Assistant states**, re-published every 30 s:

  | entity | state | notable attributes |
  |---|---|---|
  | `binary_sensor.zwave_tui_degraded` | `on` / `off` | `reason` (since v0.82.3 with the node ids behind a critical symptom or a give-up: `1 critical symptom(s) (node 7)`), `published_at`; since v0.80.1 `node_down_held` (node ids whose `node-down` the alarm is holding while auto-ping's first revive attempt for them is pending; `[]` when none) |
  | `sensor.zwave_tui_engine` | `awaiting-identity-decision` / `disabled` / `no-auto-ping` / `running` / `suppressed:<why>` | `detectors_ready`, `detectors_unmeasured` (since v0.82.0, nodes no timeout detector rates), `detectors_total`, `rtt_ready`, `rtt_ceiling_only` (v0.79.0); since v0.72.0 `paused_by` (`["tui"]`, `["ha"]`, both, or null), `paused_since` (ISO or null) and `auto_remediation: none-admitted`; since v0.73.0 `sleepers_watched` and `sleepers_total` (counts for the missed-report watch); since v0.75.0 `refresh_trial` (`off`/`running`/`latched`/`passed`/`failed`/`retired`) and `refresh_trial_treated`, `refresh_trial_treated_improved`, `refresh_trial_treated_deaths`, `refresh_trial_held`, `refresh_trial_held_improved`, `refresh_trial_held_deaths` (§11.14); since v0.76.1 `driver_log_level` (the level the server reports, or null), `s2_lane` (`live` / `pending` / `storm-paused` / `silent` / `refused` / `level` / `down` / `disabled`) and `silence_watchdog` (`armed` / `disarmed`, or null without a driver client) (§6.11). Nothing is published before the first roster load: until v0.76.1 every count read 0 of 0 for about 30 s at each boot |
  | `sensor.zwave_tui_summons` | count | `node_ids` |
  | `sensor.zwave_tui_symptoms` | count | `critical`, `warning`, `kinds` |
  | `sensor.zwave_tui_route_failures` | failures in 7 d, or `unknown` | `links` (at most 10, below), `link_count`, `node_ids`, `last_failure_at`, `lower_bound` |
  | `sensor.zwave_tui_recommendation` (v0.72.0) | `summons` / `action` / `physical` / `none` | `node_id`, `node_name`, `symptom`, `severity`, `since`, `headline`, `recommendation`, `cost`, `action`, `automatic` (always `false`), `manual_because`, `others`, `watching_since` |

  **`sensor.zwave_tui_recommendation` is escalation, not execution** (v0.72.0;
  `server/src/zwave/recommendation.ts`). No verb runs on its own, so a problem
  the engine cannot solve has to reach a person; this names ONE, and the first
  thing to try. `summons` when auto-ping gave up on a device (lowest node id;
  `others` counts the rest). Otherwise the most severe, then oldest, symptom that
  is not subsumed and has lasted `RECOMMEND_PERSIST_MS` (60 min): `action` when
  its plan's first unblocked, non-destructive candidate is a verb the Actions
  Menu runs, `physical` when it is something only a person can do — and always
  `physical` for a `node-down`, or a `quiet-node` judged on a tick its node read
  Dead (node-down's card in waiting), while auto-ping's ladder is running and
  still working that node (v0.82.0 review, §7.2.4); otherwise such a quiet-node
  names node-down's first unblocked step: the `safe` `Ping the node`, or, where
  the ping is blocked (write actions off, for one), the physical power-cycle. A
  notification never leads with an irreversible step. `none` otherwise, with every field but
  `friendly_name`, `automatic` and `watching_since` null. Symptom dwell state is
  in memory, so the persistence clock restarts with the add-on, except
  `node-down`'s, which is carried (v0.79.3, §7.2.4). A `node-down` a shown
  quiet-node was handed to is dated from the earlier of its own start and the
  quiet-node's (`problemSinceMs`), so the hand-over never drops the
  recommendation to `none`, and moves `since` only earlier, when node-down's
  own start came first (v0.82.0 review). Off the roster the engine does not judge
  the node, so a summons has no `node-down` to read; it is dated from the dwell
  the engine keeps for the node while the data layer holds it, the hand-over's
  date included, and named by its own registry device, or as the roster last did
  when Home Assistant no longer lists one (it deletes the device of a node
  excluded, §2.3), so a roster blink neither moves `since` nor empties
  `node_name` (v0.82.0 review: they fell back to auto-ping's own Dead time and
  to null). From the engine tick that reads the
  node alive, or the poll that evicts it, until auto-ping's own next tick ends
  the summons (up to six engine ticks at the default cadences), it keeps the
  date it was served with. That date is in memory only, so a
  `node-down` carried across a restart is dated from its own start;
  `watching_since` says when. The engine does not judge a node off the
  roster, so on a tick that reads the roster without it none of its symptoms
  is listed, nor an edge cluster it heads, which is held, not shown; any own
  cards of the cluster's members are listed in its place (§7.3.1). A one-tick
  roster blink of such a node reads, for example, `1`, `0`, `1` on
  `sensor.zwave_tui_symptoms`, and this sensor can read `none` for that tick
  (or, for a cluster's head, name a member's own card); an automation
  like the example below then sends the problem a second time when the sensor
  names it again, and before it the member's card if that is a `warn` or `crit`.
  The attribute set is an exact allowlist — deliberately without a
  "minutes persisting" count, which would change every minute — and none of it
  moves per
  tick, so an unchanged recommendation republishes byte-identically.

  The engine sensor's states are listed in the order the code checks them:
  `awaiting-identity-decision` (a mesh identity decision is pending; it outranks
  every other state), `disabled` (no learned-baselines store), `no-auto-ping` (the
  engine is learning but auto-ping is not running, because `auto_ping_enabled` or
  `write_actions_enabled` is off — the default install), and `running` /
  `suppressed:<why>`, which appear only with both switches on.

  The route-failures sensor reads `unknown`, never `0`, while the statistics
  feed is blind (v0.68.0) and until a node other than the controller is on the
  roster (v0.68.1): a roster that holds only the controller has counted
  nothing, and a zero there would be a false all-clear (before v0.76.1 the
  first publish after a restart also ran before the first roster poll). It
  does not feed `degraded`. `links` holds at most `ROUTE_FAIL_LINKS_MAX` (10)
  links, each `{ between: [a, b], failures }`, ranked by failures, then by the
  first node id and then the second; `link_count` is the number of links in
  the window, so `links` is cut when `link_count` is larger, and the state,
  while it is a count, then exceeds the sum of the listed failures. The ranking
  has no time key, so among links with equal counts the one cut is the one with
  the higher first node id, then second, whatever its age (v0.68.0; documented
  v0.80.1).

**`degraded` is deliberately not "any symptom exists".** A warn-level symptom on
one node is the resting state of a real mesh, and an alert that is always on is
not an alert. It fires on a summons (the ladder gave up and is asking for a
person — since v0.70.0, only after its pings AND the routed reads that follow them went unanswered), a critical symptom (a `node-down` only once the hold below has ended for it, v0.80.1), a pause on automatic writes older than 24 hours while auto-ping is running for it to stop (v0.72.0), a refresh trial latched off while `refresh_trial_enabled` is on (v0.75.0, §11.14; nothing clears the latch on its own, and its `reason` names the way out), or the engine being structurally unable to do its
job — a pending mesh-identity decision (v0.64.0; see the Mesh Identity chapter), `storm`,
`no-capability-data` where the driver-WS flag dump is dark and the candidate
set is empty by construction, or a statistics feed that has gone silent for ten
minutes (v0.65.0). That last one is the strongest form of
"structurally unable": a `zwave_js` config-entry reload orphans the feeds with
the socket still up, and until v0.65.0 the sensor read `off` right through a
22 h 48 m evidence blackout while every detector starved. The reason names the
measured silence, so the operator is told how long rather than merely that.

**A `node-down` waits for auto-ping's first revive attempt (v0.80.1).**
`node-down` is raised after 5 minutes Dead, and auto-ping's first ping goes out
after its own dwell (`auto_ping_after_min`, 10 minutes by default), so a Dead
flag that the first ping cleared set the alarm for the minutes in between: on
the reference mesh, 5 to 6 minutes for one node flagged Dead by the morning
commands, while auto-ping logged that no human was needed. The alarm, and the
critical count in its `reason`, now leave out a `node-down` that has not yet
counted in them while auto-ping is running (not suppressed, paused or off) and
tracks the node in a dead episode it has not given up on, no launch to the node
has failed, the first attempt is not made yet (the dwell, or the node heard
within it) or its first ladder ping is still out (a manual ping or the routed
read holds nothing), and the `node-down`, timed from the node's first Dead
reading, is no older than auto-ping's dwell plus the 90 s answer grace and two
60 s auto-ping ticks. `node_down_held` lists those nodes. The engine judges the
hold once per engine tick, with that tick's symptoms, so Home Assistant and
`/api/health` report the same `degraded` and `reason`. Once the alarm has
counted a `node-down`, the hold leaves it counted while that `node-down` lasts:
a pause lifted during the first attempt, or an episode auto-ping restarts (a
node reading Unknown across a driver restart ends one), does not hold it again,
and a new `node-down` on the node starts unlatched: the hold judges it afresh.
A `node-down` lasts while the engine holds its dwell (v0.82.0): the
node reading Alive, Awake or Asleep ends it, and its eviction, a device swap
and a home-id change drop it. The engine does not judge a node off the roster,
so on such a tick the `node-down` is not among the symptoms and the alarm
reads `off` unless something else raises it (a one-tick roster blink reads
`on`, `off`, `on`); it counts again at the first tick the node is back.
Through 0.81.0 the first such tick ended the latch, so a node back on the
roster during the first attempt after a pause was held again: `node_down_held`
listed it and the alarm read `off` until the hold's age bound passed. The
hold also ends at any engine tick where auto-ping is not tracking the node in a
dead episode or reports itself suppressed, and the latch then keeps the alarm on
until that `node-down` ends, even when it is the new episode's first ping that
revives the node: a node reading Unknown across a driver restart when an
auto-ping tick runs, or an add-on restart, since the restarted runner tracks no
node before its first tick and then reports `boot-window` (`paused` during a
pause) until 5 minutes after its start, or longer while the roster is not ready,
though its dead-node ladder pings inside that window once the roster is ready.
That latch is kept in memory; a raised `node-down` carried across an add-on
restart keeps its start and is counted at the first engine tick after the
restart. For a silent outage the alarm is raised once the first attempt is
judged with the node still Dead or once the age bound passes, about
`auto_ping_after_min` plus 2 to 4 minutes after the death (about 12 to 14
minutes at the default instead of 5, up to about 124 at the 120-minute maximum),
or earlier, at the first tick another condition above fails; never before the
`node-down` itself. A death on the add-on's own sweep or verification probe
skips auto-ping's dwell, so the alarm is raised with the `node-down`, at 5
minutes. A node auto-ping does not track (a FLiRS or sleeping device), or any
node while auto-ping is not running, raises it with the `node-down` as before,
and a give-up raises it through the summons as before. The symptoms sensor
counts the `node-down` in `critical` from the start, and REMEDY shows its card.

**Why states and not a built-in notifier.** The add-on holds
`homeassistant_api: true` and already makes `call_service` calls, so it could
push to `notify.mobile_app_*` directly. It does not, because that hardcodes a
POLICY — who is told, when, how loudly, whether it bypasses Do Not Disturb —
into a diagnostic console. Published as state, the operator's existing
notification setup, automations, dashboards and history all work on it
unchanged:

```yaml
automation:
  - alias: Z-Wave needs a human
    trigger:
      - platform: state
        entity_id: binary_sensor.zwave_tui_degraded
        to: "on"
        for: "00:05:00"          # ride out a transient
    action:
      - service: notify.mobile_app_iphone
        data:
          title: Z-Wave mesh degraded
          message: >-
            {{ state_attr('binary_sensor.zwave_tui_degraded', 'reason') }}
  - alias: Z-Wave problem needs a person
    trigger:
      - platform: state          # no from: or to: — see below
        entity_id: sensor.zwave_tui_recommendation
    condition:
      - condition: template      # another problem, or one that now needs telling
        value_template: >-
          {% set tell = ['warn', 'crit'] %}
          {% set old, new = trigger.from_state, trigger.to_state %}
          {{ old is not none and new is not none
             and new.attributes.severity in tell
             and (old.attributes.severity not in tell
                  or old.attributes.node_id != new.attributes.node_id
                  or old.attributes.symptom != new.attributes.symptom
                  or (new.state == 'summons' and old.state != 'summons')) }}
    action:
      - service: notify.mobile_app_iphone
        data:
          title: >-
            {% set a = trigger.to_state.attributes %}
            Z-Wave: {{ a.node_name or ('whole mesh' if a.node_id is none
            else 'node %s' % a.node_id) }}
          message: >-
            {{ trigger.to_state.attributes.headline }} —
            try: {{ trigger.to_state.attributes.recommendation }}
```

**The recommendation passes from one problem to the next without reading
`none`** (v0.82.2). It names one problem at a time, and its state is only the
kind of step that comes first, so while anything is wrong a new problem can
change nothing but attributes. Through v0.82.1 this example waited for
`from: "none"`: on the reference mesh the sensor then went five days without
reading `none`, and neither of the two warnings it named in them would have been
sent. So the trigger takes every change of the entity, and the condition lets
three through: another device or symptom, a problem whose severity has risen
from outside `tell` into it, and a device auto-ping has just given up on. Add
`'watch'` to `tell` to hear of `watch` problems as well. What the example does
not send:

- a new problem ranked behind the one named. It raises `others`; behind a
  `summons`, only when it is another device given up on. The state of
  `sensor.zwave_tui_symptoms` counts every live problem, and its `critical` and
  `warning` those of the two severities, from the moment each is raised rather
  than an hour later; `node_ids` on `sensor.zwave_tui_summons` lists every
  device given up on;
- a further rise of a problem already in `tell`: `controller-degraded` from
  `warn` to `crit`, or, with `'watch'` added, a `watch` problem that becomes a
  `warn`;
- what the sensor names first after a restart of Home Assistant. The entity is
  not kept across one, so that publish has no `from_state`, and the test on
  `old` leaves it out: as a rule it is a problem already sent.

A problem is sent again when the sensor comes back to it: after a worse one has
ended, about an hour after the add-on restarts, or after a roster blink of its
node (above). A device given up on is sent again when auto-ping gives up on it
anew after such a restart. So is a problem each time its severity falls to
`watch` and rises to `warn` again, which one near a limit can do many times a
day.

**`published_at` is how you know the add-on is still there** (v0.66.0). Home
Assistant ignores a write whose state and attributes both match what it already
holds, so on a healthy mesh — publishing `off` / `none` every 30 s — the entity
never changed, and a stopped add-on looked exactly the same. `published_at` is
a heartbeat: the time of the last publish, rounded to the minute so it costs
one recorder row a minute rather than two. It makes `last_updated` advance at
least once a minute while publishes continue; `last_changed` still moves only
when the state flips, so the `for:` above still measures how long it has been
`on`. Watch for silence:

```yaml
  - alias: Z-Wave TUI has stopped reporting
    trigger:
      - platform: template
        value_template: >-
          {{ states.binary_sensor.zwave_tui_degraded is none
             or now() - states.binary_sensor.zwave_tui_degraded.last_updated
                > timedelta(minutes=10) }}
        for: "00:02:00"          # a Core restart republishes within 30 s
    action:
      - service: notify.mobile_app_iphone
        data:
          title: Z-Wave TUI is not reporting
          message: The mesh verdict has not been refreshed for 10 minutes.
```

**These are unmanaged states**: created over the REST API, with no device and no
`unique_id`, and they do NOT survive a Home Assistant Core restart. That is
handled by re-publishing on the interval rather than by adding an MQTT
dependency — a Core restart self-heals within 30 s. The entity ids are published
API: renaming one breaks every automation built on it.

**A refused publish is logged, and never mutes the rest.** Every entity is
attempted on every tick, so one payload Home Assistant rejects cannot stop the
others from publishing (v0.68.0); each request is abandoned after 7 s, so a
Core that hangs rather than refuses cannot hold a tick open indefinitely; and
because five such timeouts outlast the 30 s interval, a publish requested while
one is in flight joins it rather than doubling it, so ticks never pile up. A
failure is logged at `warn`, so it survives `log_level: warning` (v0.66.1), and
only when the failure message changes — a steady outage logs once, not once per
tick. The line carries the count of entities affected and the reason the
refusal gave: a JSON `message` is preferred, the text is bounded, and an
unreadable body never makes the publish fail harder (v0.69.0):

```
[zwave-tui] WARNING: ha-states: publish failed (HTTP 400: System is not ready with state: shutdown) for 6 of 6 entities — engine conclusions are not reaching HA
```

**A recovery is logged too (v0.80.1).** The first tick that publishes every
entity after a failed one logs one line at `info`: how long since the first
failed tick began, measured on a monotonic clock as the line is logged (after
that tick's own posts), and how many ticks failed, a partly failed one
included. Until then the log held the failure and nothing after it, so a
one-minute Core restart and a publisher stuck for hours left the same single
line:

```
[zwave-tui] ha-states: publish recovered after 87 s (3 tick(s) failed)
```
