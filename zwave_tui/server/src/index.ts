/**
 * Z-Wave TUI — server bootstrap.
 *
 * Wires the whole add-on together:
 *   HA Core WS client  ──▶  zwaveData (roster/discovery)  ──▶  TuiDataProvider
 *                                                               │
 *                          ┌────────────────────────────────────┤
 *                          ▼                                    ▼
 *                   telnet server (:2324)            xterm.js /console (:8788, ingress)
 *
 * One shared DataProvider feeds BOTH transports; each opens its own TuiSession
 * over it. Everything the render loop reads is a cheap cached accessor — the
 * expensive Z-Wave polling happens on the provider's own timers.
 */

import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyCompress from '@fastify/compress';
import fastifyCors from '@fastify/cors';

import { config } from './config';
import { createLogger } from './logger';
import { createAuth, ingressRedirectTarget, isAllowedOrigin, isSupervisorSource, pinSupervisorAddress } from './auth';
import { createAuthPolicy, describeSshAuth } from './auth/loginPolicy';
import { createHaWsClient } from './ha/haWsClient';
import { supervisorWsAddress } from './ha/supervisorSocket';
import { createZwaveData } from './zwave/zwaveData';
import { logGapNote } from './zwave/driverWsClient';
import { createActionRunner, NOT_SENT } from './zwave/zwaveActions';
import { startAutoPing, PROBE_KILL_HOLD_MS, type AutoPingSnapshot } from './zwave/autoPing';
import { buildZwaveDataSource, createTuiDataProvider, type ZwaveDataSource } from './telnet/dataProvider';
import { registerWsConsole } from './telnet/wsConsole';
import { startSshServer, loadOrCreateHostKey } from './telnet/server';
import { healthConclusions, startHaStates, ENTITY_DEGRADED, HA_STATE_PUBLISH_MS } from './haStates';
import { NodeStatus, type LogEvent } from './types';
import { appArmorLabel } from './securityLabel';
import { createRefreshTrial, trialHandle, type RefreshTrial } from './zwave/refreshTrial';
import { createLogArchive } from './logArchive';

/* ── logging ─────────────────────────────────────────────────────────────
 * One sink for the data layer, provider and transports — now honouring the
 * `log_level` option, which until v0.25.0 was parsed and then read by nobody
 * (see logger.ts). Still callable as `log(msg)` for the informational stream;
 * `log.warn` / `log.error` survive a raised threshold. */
/* ── durable log archive (v0.75.4, logArchive.ts) ─────────────────────────
 * Created BEFORE the logger, so the boot sequence is archived too. Every line
 * the logger writes goes to stdout (the journal) and to the archive; its own
 * warnings go straight to stdout, so they can never loop back into it. */
const archive = createLogArchive({ ...config.logArchive });
const log = createLogger(config.logLevel, (line) => {
  process.stdout.write(line);
  archive.tui(line);
});
// An uncaught throw or rejection: Node prints it to stderr and exits, which the
// archive never sees. The monitor changes nothing about that exit; it only
// files the stack and writes what is buffered first.
process.on('uncaughtExceptionMonitor', (e, origin) => {
  archive.tui(`[zwave-tui] FATAL: ${origin}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  archive.flushSync();
});

async function main(): Promise<void> {
  /** When this run began (v0.72.0): symptom dwell state is in memory, so the
   *  recommendation's persistence clock starts here, and says so. */
  const bootedAt = Date.now();
  log(`Z-Wave TUI v${config.version} starting — HA ${supervisorWsAddress(config.supervisorSocket) ?? '(no Supervisor socket)'}`);
  // Run by the Supervisor, which gives the add-on its socket.
  const underSupervisor = config.supervisorSocket != null;
  // Which AppArmor profile is in force (v0.74.4): a rejected profile is
  // otherwise silent. Only a Supervisor-run add-on is expected to enforce.
  {
    const aa = appArmorLabel();
    if (aa.enforcing || !underSupervisor) log(`security: AppArmor ${aa.label}`);
    else log.warn(`security: AppArmor ${aa.label} — the add-on's own profile is not in force (apparmor.txt, LOADING)`);
  }

  // 1) HA Core WebSocket, over the Supervisor's Unix socket (no-ops if
  //    unconfigured in dev).
  const client = createHaWsClient({
    socketPath: config.supervisorSocket,
    log,
  });
  client.start();

  // 2) Z-Wave data layer — entry-id auto-discovery + network_status roster poll.
  const zwaveData = createZwaveData({
    client,
    onDriverLog: (ev) => archive.driver(ev),
    onDriverLogGap: (g) => archive.note('zwave-js', logGapNote(g)),
    entryId: config.entryId,
    refreshMs: config.refreshMs,
    routePollMs: config.routePollMs,
    historyPath: config.historyPath,
    historyFlushMs: config.historyFlushMs,
    evidencePath: config.evidencePath,
    evidenceFlushMs: config.evidenceFlushMs,
    driverWsUrl: config.driverWsUrl,
    baselinesPath: config.baselinesPath,
    outcomesPath: config.outcomesPath,
    autonomyPath: config.autonomyPath,
    log,
  });
  zwaveData.start();

  // 3) Bridge ZwaveData → ZwaveDataSource. events() serves the live ring that
  //    feeds the Log screen; everything else maps straight through.
  // NO CAST (v0.44.0). `as unknown as` here silenced a real divergence: when
  // `controlArm` gained `bad`, ZwaveData kept the old shape and the compiler
  // could not say so — the exact seam that let v0.33 ship a dead feature. A
  // plain assignment makes every future member a build error instead.
  const source: ZwaveDataSource = buildZwaveDataSource(zwaveData);


  // 4) Shared, timer-refreshed render cache both transports read.
  const { provider, stop: stopProvider } = createTuiDataProvider({
    zwaveData: source,
    refreshMs: config.refreshMs,
    routePollMs: config.routePollMs,
    log,
  });

  // 4b) Mutating-action runner (v0.3), gated by write_actions_enabled. Outcomes
  //     are logged into the event ring (Log screen). Passed to the transports
  //     only so the session can offer actions when enabled.
  // The refresh trial (v0.75.0) is created after the runner, but the runner's
  // log line is where an operator action is seen first: every verb, device
  // control and config writes included, passes through it with its origin.
  let trialRef: RefreshTrial | null = null;
  const actions = createActionRunner({
    client,
    entryId: () => zwaveData.getEntryId(),
    deviceIdOf: (n) => zwaveData.deviceIdOf(n),
    pingEntityOf: (n) => zwaveData.pingEntityOf(n),
    readEntityOf: (n) => zwaveData.readEntityOf(n),
    // Provenance follows the CALLER (v0.41.0): one runner serves both the
    // operator's typed CONFIRM and auto-ping's autonomous ladder, so a fixed
    // source here made the Log screen attribute engine probes to the human —
    // including the RED-latching "→ failed" line describing the write itself.
    log: (sev, nodeId, text, origin) => {
      // "Never within 10 min of an operator action" (DESIGN §3.5).
      if (origin == null || origin === 'you') trialRef?.noteOperatorAction(Date.now(), nodeId);
      zwaveData.logByOrigin(sev, nodeId, text, origin);
    },
    // M5: feed operator-action outcomes into the learning ledger.
    // v0.64.5: with the launch stamp, so a manual ping is judged from its send.
    onOutcome: (kind, nodeId, ok, refusal, origin, sentAt, aliveAtLaunch) =>
      zwaveData.recordActionOutcome(kind, nodeId, ok, refusal, origin, sentAt, aliveAtLaunch),
    // v0.72.0: read at LAUNCH — a death after an action counts only against a
    // node that was alive for it, and a `queued` config write means opposite
    // things on a mains and a sleeping device.
    statusOf: (n) => provider.nodeById(n)?.status ?? null,
    // Listening for commands — mains OR FLiRS (v0.72.0 review): a FLiRS lock's
    // `isListening` is false, but a queued write to one was not "waiting for
    // its next wake-up".
    listeningOf: (n) => zwaveData.listensForCommands(n),
    // v0.72.0 review: the ledger dates its harm windows from the LAUNCH, and
    // holds an episode open while an action on its node runs.
    onLaunch: (kind, nodeId, origin, at, alive) => zwaveData.noteActionLaunched(kind, nodeId, origin, at, alive),
    onSettled: (kind, nodeId, origin, at, settledAt, effect) => zwaveData.noteActionSettled(kind, nodeId, origin, at, settledAt, effect),
    // v0.23: after a config write, drop the stale cache so DETAIL re-fetches.
    onConfigWritten: (nodeId) => zwaveData.invalidateConfigParams(nodeId),
    onNodeRemoved: (nodeId) => { zwaveData.forgetNodeBaselines(nodeId); zwaveData.noteNodeRemoved(nodeId); },
    enabled: config.writeActions,
  });
  log(
    config.writeActions
      ? 'write actions ENABLED (each requires a typed CONFIRM) — ping/refresh/re-interview/heal/rebuild/remove'
      : 'write actions disabled (read-only) — set write_actions_enabled to unlock',
  );
  // v0.72.0: the executor tier is decided — see src/zwave/admission.ts.
  log('automatic remediation: none admitted — no verb passes the admission rule (DESIGN §3.5); ' +
    'rebuild, re-interview, remove-failed, device control and config writes can never run automatically');
  {
    const p = zwaveData.autonomyPause();
    log(p == null
      ? 'automatic writes: running — pause with Z on ENGINE, or input_boolean.zwave_tui_pause_autonomy in Home Assistant'
      : `automatic writes: PAUSED by ${p.by.join(' + ')} since ${new Date(p.since).toISOString()} (${p.reason})`);
  }

  // 4c) Auto-ping — with the refresh trial (4d), the only things this engine
  //     does without a human pressing a key. Off unless BOTH its own switch and write_actions_enabled are on;
  //     see autoPing.ts for which frame each lane sends, and every suppressor.
  // The FULL return type (v0.47.0). A hand-maintained subset of a
  // single-implementation type buys nothing and is exactly how v0.33 shipped a
  // dead key: this annotation already omitted `tick`, and would have silently
  // omitted `notePending` too.
  let autoPing: ReturnType<typeof startAutoPing> | null = null;
  if (config.autoPing.enabled && config.writeActions) {
    autoPing = startAutoPing({
      nodes: () => provider.nodes(),
      controller: () => provider.controller(),
      ready: () => provider.ready(),
      ping: (n) => actions.ping(n, 'engine'),
      // v0.38.1: measurement lanes (sweep + verification) must not stamp the
      // ledger — see ActionRunner.probe.
      probe: (n) => actions.probe(n),
      // v0.70.0: one routed read after an unanswered ladder ping.
      read: (n) => actions.routedRead(n),
      canRead: (n) => zwaveData.readEntityOf(n) != null,
      // v0.71.0: the MEASUREMENT lanes' frame — the same single Get, logged as a
      // probe — so our own sweep stops marking working nodes Dead; the stamp
      // lets the data layer tell a route our read changed from one it revealed,
      // and the death feed shows the containment a death that clears between ticks.
      probeRead: (n) => actions.routedRead(n, 'probe'),
      onMeasurementSent: (n, at, lane, frame) => zwaveData.noteMeasurementProbe(n, at, lane, frame),
      // v0.79.2: the settle guard waits for a probe still waiting for its slot.
      onMeasurementPlanned: (n, at) => zwaveData.noteMeasurementPlanned(n, at),
      onMeasurementWithdrawn: (n, at) => zwaveData.clearMeasurementProbe(n, at),
      deaths: () => zwaveData.drainDeadEvents(),
      // v0.82.0: a node the data layer hands over as gone (an eviction, a
      // device swap, a home-id change, the operator's own removal) drops what
      // auto-ping holds for it at the next tick.
      departed: () => zwaveData.drainDepartedNodes(),
      // v0.36: the outcome ledger's verification probes ride the same runner,
      // so they inherit every gate auto-ping already applies rather than
      // opening a second, less-guarded path to the mesh. v0.82.0 review: the
      // decision's reason a node is not probed at all reaches the queue too,
      // so a Dead node's probes stay owed instead of being spent unsent.
      verifyRequests: (now, skip, notProbed) => zwaveData.drainVerifyRequests(now, skip, notProbed),
      verifyOwedCount: () => zwaveData.verifyOwedCount(),
      // v0.65.0 (live audit): the controller's receiver goes down for ~10 s
      // every night for the NVM backup, and the driver pings the whole mesh
      // itself whenever it restarts. Neither is this add-on's probe, and both
      // are indistinguishable from mesh behaviour without these two readings.
      rfOffSince: () => zwaveData.controllerRfOffSince(),
      // v0.72.0: the owner's pause — every lane, the dead-node ladder included.
      paused: () => zwaveData.autonomyPause() != null,
      // v0.72.0: a single-device rebuild or removal the operator is waiting on.
      operatorBusy: () => actions.operatorActionInFlight() != null,
      driverReconnectedAt: () => zwaveData.driverReconnectedAt(),
      onProbeResult: (nodeId, answered, cls, frame) => zwaveData.recordProbeResult(nodeId, answered, cls, frame),
      // v0.41: the ENGINE's own writes, not the operator's — the Log screen
      // rendered every autonomous probe as "operator" before this.
      log: (sev, nodeId, text) => zwaveData.logEngineAction(sev, nodeId, text),
      log2: log,
      config: {
        enabled: config.autoPing.enabled,
        writeActions: config.writeActions,
        afterMs: config.autoPing.afterMs,
        maxAttempts: config.autoPing.maxAttempts,
        staleMs: config.autoPing.staleMs,
      },
    });
    // Auto-ping's autonomous writes have a screen (v0.41): hand its
    // read-only snapshot to the data layer so ENGINE can render live
    // suppression, ladder position and probe debt instead of the operator
    // tailing the container log for them.
    zwaveData.setAutoPingSnapshot(() => autoPing!.snapshot());
    // v0.64.5: a manual probe is dated from the runner's launch stamp, not from
    // when Home Assistant's call returned (the node's answer can beat HA's reply).
    zwaveData.setProbeNotePending((n, sentAt) => autoPing?.notePending(n, 'manual', sentAt));
    log(
      `auto-ping ENABLED — a MAINS node Dead for ${Math.round(config.autoPing.afterMs / 60_000)}m is probed, ` +
        `or at once if it went Dead with our sweep or verification probe to it unanswered — and once it revives it gets ` +
        `no sweep or verification probe for ${Math.round(PROBE_KILL_HOLD_MS / 60_000)}m ` +
        `(max ${config.autoPing.maxAttempts}/outage, waits 10/30/60m between attempts — at the default 3 that is 10m dwell + 10m + 30m, so ~50m to "needs a human", ~40m after a probe kill; ` +
        `suppressed on storm and rebuild, and for 5m after start — the dead ladder only until the roster is ready); ` +
        `an unanswered ladder ping is followed by one routed read (zwave_js.refresh_value on the node's own switch/light value — a Get, read-only), ` +
        `which adds ~4m before "needs a human"` +
        (config.autoPing.staleMs > 0
          ? `; liveness sweep of every mains node every ${Math.round(config.autoPing.staleMs / 60_000)}m by one routed read ` +
            `(the same Get; a NoOp ping for a node with no switch/light value, or for 30m after its read could not be sent), and verification bursts send the same frame`
          : '; liveness sweep off'),
    );
  } else if (config.autoPing.enabled) {
    // Its own switch is on but the master gate is not. Say so, rather than
    // leaving the operator to wonder why nothing ever happens.
    log.warn('auto-ping is enabled but write_actions_enabled is OFF — it will not act');
  }
  void autoPing;

  // 4d) The pre-registered refresh trial (v0.75.0, DESIGN §3.5). Created even
  //     when off, so its record shows on ENGINE and an owner restart with the
  //     option off clears a latch. It is handed ONE function, never the runner:
  //     refreshValues for a node that is Alive at send time, as origin 'trial',
  //     which the ledger keeps out of every arm. A socket that is not
  //     authenticated refuses rather than queueing: the send would wait for the
  //     reconnect, after which a pause set meanwhile may not yet be re-read.
  const trial = createRefreshTrial({
    enabled: config.refreshTrial.enabled,
    path: config.refreshTrial.path,
    handle: config.refreshTrial.enabled
      ? trialHandle((n) => actions.refreshValues(n, 'trial'), (n) =>
        !client.ready() ? 'HA WS not ready'
          : zwaveData.autonomyPause() != null ? 'automatic writes paused'
          : provider.nodeById(n)?.status !== NodeStatus.Alive ? `node ${n} is not Alive` : null)
      : null,
    // A failure that proves nothing left the add-on (the runner's own list);
    // anything else may have reached the driver and counts toward a kill.
    notSent: (m) => NOT_SENT.test(m),
    log,
    warn: (m) => log.warn(m),
    ring: (sev, nodeId, text) => zwaveData.logEngineAction(sev, nodeId, text),
  });
  trialRef = trial;
  zwaveData.attachRefreshTrial(trial, { writeActions: config.writeActions, operatorBusy: () => actions.operatorActionInFlight() != null });
  {
    const la = archive.status();
    log(la.enabled
      ? `log archive: ${la.days} days, ≤${Math.round(la.maxBytes / 1_048_576)} MB, in ${la.dir} (/addon_configs/<slug>/logs on the host) — ` +
        (la.driver ? 'the add-on log and the Z-Wave JS driver log stream, secrets redacted' : 'the add-on log only (log_archive_driver off)')
      : 'log archive: off (log_archive_days 0)');
  }
  if (!config.refreshTrial.enabled) log('refresh trial: off (refresh_trial_enabled)');
  else if (!config.writeActions || !autoPing) log.warn('refresh trial: enabled, but it also needs write_actions_enabled and auto-ping running — it will not decide anything');
  else log('refresh trial: ENABLED — rtt-degraded episodes live ≥10m on mains nodes whose refresh adds to the probe are randomized 50/50 between one refresh values and nothing, 09:00–20:00, ≤1/node/day, ≤2/h, ≤6/day; pause with Z on ENGINE');

  // 5) Auth — the CORS allow-list + the /console/ws upgrade origin check.
  //    (The write-token gate this used to bootstrap was removed in v0.24.4:
  //    it was registered on zero routes and still wrote a secret to /data.)
  const auth = createAuth({ host: config.host, port: config.port });

  // TUI login policy — gates direct (non-ingress) telnet + console access.
  const loginPolicy = createAuthPolicy(config.auth);
  if (loginPolicy.enabled) {
    log(
      `login gate ENABLED (${config.auth.users.length} user(s)` +
        `${loginPolicy.requireOnIngress ? ', required on ingress too' : ', trusted over HA ingress'}` +
        `${loginPolicy.idleLockMs > 0 ? `, idle-lock ${config.auth.idleLockMin}m` : ''})`,
    );
    if (!loginPolicy.hasUsers()) {
      log.warn('login gate WARNING: auth_enabled but no users configured — direct LAN access will be denied');
    }
  }
  // Ingress requests carry X-Ingress-Path AND originate from the Supervisor
  // subnet (req.ip is the unspoofable socket peer; trustProxy is off).
  // Pin ingress trust to the Supervisor's REAL address before serving. Until
  // this resolves, isSupervisorSource() returns false for everything, so a
  // request arriving mid-startup is treated as untrusted (login required)
  // rather than trusted-by-default.
  await pinSupervisorAddress(log);

  const isIngressTrusted = (req: { headers: Record<string, unknown>; ip: string }): boolean =>
    !!req.headers['x-ingress-path'] && isSupervisorSource(req.ip);

  // 6) HTTP + ingress console.
  const app = Fastify({ trustProxy: false });
  await app.register(fastifyCompress);
  await app.register(fastifyCors, { origin: auth.corsOriginCallback });
  // Cap inbound ws frames: the console only carries keystrokes + tiny resize
  // JSON, so 64 KiB is generous. Without this the default is 100 MiB, which a
  // single frame could weaponize into an OOM/stall.
  await app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } });

  registerWsConsole({
    app,
    data: provider,
    log,
    isOriginAllowed: (origin) => isAllowedOrigin(origin ?? '', auth.sameOrigins),
    signalDisplay: config.signalDisplay,
    auth: loginPolicy,
    isTrusted: isIngressTrusted,
    actions,
  });

  // Ingress landing → the terminal console.
  //
  // The redirect MUST carry the ingress prefix. Home Assistant loads the panel
  // at `/api/hassio_ingress/<token>/`, and a bare `/console` is an absolute-path
  // redirect: the browser drops the prefix and asks HA itself for `/console`,
  // which HA does not serve. The sidebar panel therefore rendered a bare
  // "404: Not Found" inside an otherwise-working Home Assistant — the address
  // bar still on /local_zwave_tui, so the failure looked like a broken panel
  // registration rather than a redirect that had thrown its own path away.
  //
  // The rest of the console page was already ingress-safe (relative asset URLs,
  // a WS URL derived from location.pathname); this one line was not.
  app.get('/', (req, reply) => reply.redirect(ingressRedirectTarget(req.headers['x-ingress-path'])));
  app.get('/api/version', () => ({ version: config.version }));
  app.get('/api/health', (_req, reply) => {
    // `ok` IS A TRANSPORT VERDICT AND NOTHING MORE (v0.57.0). It answers "can
    // this add-on see Home Assistant?", so a mesh with every node Dead and the
    // ladder exhausted still returned 200 OK — and this endpoint was the only
    // machine-readable surface the add-on had. Everything the ENGINE concludes
    // now rides alongside it under `engine`, and `degraded` is the one field a
    // monitor should page on. The HTTP CODE deliberately still tracks `ok`
    // alone: a degraded mesh is not a broken add-on, and conflating them would
    // make an existing uptime check flap on a single crit symptom.
    const healthy = client.ready() && provider.ready() && !provider.lastError();
    const concl = healthConclusions(provider, Date.now(), { writeActions: config.writeActions, startedAt: bootedAt });
    reply.code(healthy ? 200 : 503).send({
      ok: healthy,
      ready: provider.ready(),
      nodes: provider.nodes().length,
      haReady: client.ready(),
      lastUpdated: provider.lastUpdated(),
      lastStatsUpdated: zwaveData.lastStatsUpdated(),
      error: provider.lastError(),
      // The HA socket's OWN last failure (v0.35). Distinct from the roster
      // error above: an auth rejection or a refused connect leaves the data
      // layer with nothing to report but "not ready", so the only line that
      // names the actual cause was the one the endpoint did not print.
      haError: client.lastError(),
      // WHAT THE ENGINE CONCLUDED — the half this endpoint never carried.
      // The values published as HA states (HA's copy up to one 30-second
      // publish behind), behind the same gate (v0.79.5): after a restart,
      // until the first roster and the engine's first tick, HA is sent
      // nothing and this reports `conclusionsReady: false`, `degraded: null`
      // and an empty `engine`.
      ...concl,
    });
  });

  // 7) SSH transport (v0.77.0; telnet until v0.76.1).
  let sshTui: { stop: () => void } | null = null;
  if (config.ssh.enabled) {
    const hostKey = loadOrCreateHostKey(config.ssh.hostKeyPath, log);
    sshTui = startSshServer({
      data: provider,
      host: config.ssh.host,
      port: config.ssh.port,
      log,
      hostKey: hostKey.key,
      signalDisplay: config.signalDisplay,
      auth: loginPolicy,
      actions,
    });
    // Report the policy this listener ACTUALLY enforces (v0.27 lesson: a
    // hard-coded suffix once told an authenticated deployment the opposite).
    log(`ssh TUI on ${config.ssh.host}:${config.ssh.port} ${describeSshAuth(loginPolicy.enabled, loginPolicy.hasUsers())} — host key ${hostKey.fingerprint}`);
  } else {
    log('ssh TUI disabled (ssh_enabled=false) — /console only');
  }

  await app.listen({ host: config.host, port: config.port });
  log(`HTTP + /console on ${config.host}:${config.port} — ingress ready`);

  // 7b) Publish the engine's conclusions as HA states, so the operator's own
  // automations can act on them. Deliberately NOT a built-in notifier: who is
  // told, how loudly, and whether it bypasses Do Not Disturb are policy, and
  // policy belongs to the person being woken up. See haStates.ts.
  const haStates = startHaStates({
    data: provider,
    socketPath: config.supervisorSocket,
    log,
    // v0.72.0: the recommendation names a verb only when the operator could run it.
    writeActions: config.writeActions,
    startedAt: bootedAt,
  });
  log(underSupervisor
    ? `HA states: publishing ${ENTITY_DEGRADED} + 5 sensors every ${HA_STATE_PUBLISH_MS / 1000}s`
    : 'HA states: no Supervisor socket — engine conclusions stay local');

  // 8) Graceful shutdown — stop the transports, timers, and sockets in order.
  let closing = false;
  const shutdown = (sig: string): void => {
    if (closing) return;
    closing = true;
    log(`${sig} — shutting down`);
    try { sshTui?.stop(); } catch { /* ignore */ }
    try { haStates.stop(); } catch { /* ignore */ }
    try { stopProvider(); } catch { /* ignore */ }
    try { zwaveData.stop(); } catch { /* ignore */ }
    try { client.stop(); } catch { /* ignore */ }
    // The archive is flushed before exit, so a restart's last lines are kept.
    Promise.allSettled([app.close(), archive.close()]).finally(() => process.exit(0));
    // Hard backstop if Fastify hangs on close: what is buffered is written synchronously.
    setTimeout(() => { archive.flushSync(); process.exit(0); }, 3000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
  // `fatal`, the TOP of the ladder — so the reason a crash loop is crashing
  // survives every configurable threshold (v0.53.0). This went out through the
  // info sink, which meant the one line explaining a bootstrap death was
  // invisible at `log_level: warning` — the value the option's own help text
  // recommends — leaving only the s6 restart banner repeating. The rendered
  // bytes are unchanged: `emit` writes the `FATAL: ` tag itself.
  log.fatal(msg);
  archive.flushSync(); // the line that explains a crash loop is the one to keep
  process.exit(1);
});
