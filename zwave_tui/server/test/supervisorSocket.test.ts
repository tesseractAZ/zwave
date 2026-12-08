/**
 * The Supervisor's Unix socket (v0.80.4): the WebSocket and the published
 * states, each over a real socket file with no token anywhere.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { createHaWsClient, type HaWsClientOptions } from '../src/ha/haWsClient';
import { socketFetch, supervisorWsAddress } from '../src/ha/supervisorSocket';
import { startHaStates } from '../src/haStates';
import type { DataProvider } from '../src/types';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, what: string, ms = 6000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`waitFor: ${what}`);
    await sleep(20);
  }
}

// What has ever told the server where Home Assistant is, or how to log in. No
// test here may find one it did not set itself.
const ENV = ['NODE_ENV', 'SUPERVISOR_TOKEN', 'HASSIO_TOKEN', 'SUPERVISOR_SOCKET', 'HA_WS_URL', 'DEV_HA_TOKEN', 'DEV_HA_TOKEN_FILE', 'DEV_HA_WS_URL'];
for (const k of ENV) delete process.env[k];

/** Set some of them, for one test. */
function env(t: TestContext, vars: Record<string, string>): void {
  t.after(() => { for (const k of ENV) delete process.env[k]; });
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, vars);
}

function sockDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'zt-s-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Req { method: string; url: string; headers: IncomingHttpHeaders; body: string }
interface FakeSupervisor { reqs: Req[]; upgrades: { url: string; headers: IncomingHttpHeaders }[]; auths: unknown[]; stop(): Promise<void> }

/** The Supervisor's side of an add-on's socket: the WebSocket asks for an auth
 *  message and accepts it whatever it holds, as the Supervisor does. */
async function supervisor(t: TestContext, path: string, answer?: (req: Req, res: ServerResponse) => void): Promise<FakeSupervisor> {
  const f: FakeSupervisor = { reqs: [], upgrades: [], auths: [], stop: async () => {} };
  const srv: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const r: Req = { method: req.method!, url: req.url!, headers: req.headers, body };
      f.reqs.push(r);
      if (answer) answer(r, res); else res.end('{}');
    });
  });
  const wss = new WebSocketServer({ server: srv });
  wss.on('connection', (ws, req) => {
    f.upgrades.push({ url: req.url!, headers: req.headers });
    ws.send(JSON.stringify({ type: 'auth_required' }));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as { id?: number; type: string };
      if (m.type === 'auth') { f.auths.push(m); ws.send(JSON.stringify({ type: 'auth_ok' })); return; }
      ws.send(JSON.stringify({ id: m.id, type: 'result', success: true, result: { echo: m.type } }));
    });
  });
  await new Promise<void>((r) => srv.listen(path, () => r()));
  let stopped = false;
  f.stop = async () => {
    if (stopped) return;
    stopped = true;
    for (const c of wss.clients) c.terminate();
    wss.close();
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  };
  t.after(() => f.stop());
  return f;
}

function client(t: TestContext, opts: HaWsClientOptions): { c: ReturnType<typeof createHaWsClient>; logs: string[] } {
  const logs: string[] = [];
  const c = createHaWsClient({ log: (m) => logs.push(m), ...opts });
  t.after(() => c.stop());
  return { c, logs };
}

/** A Home Assistant on TCP that lets anyone in, and what reached it. */
async function homeAssistant(t: TestContext): Promise<{ url: string; dials: number; auths: unknown[] }> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  t.after(() => new Promise<void>((r) => { for (const s of wss.clients) s.terminate(); wss.close(() => r()); }));
  const f = { url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`, dials: 0, auths: [] as unknown[] };
  wss.on('connection', (ws) => {
    f.dials++;
    ws.send(JSON.stringify({ type: 'auth_required' }));
    ws.on('message', (raw) => { f.auths.push(JSON.parse(String(raw))); ws.send(JSON.stringify({ type: 'auth_ok' })); });
  });
  return f;
}

const ready: DataProvider = {
  ready: () => true,
  symptoms: () => [],
  engineStatus: () => ({ enabled: true, ready: 3, total: 38, timeoutReady: 38, timeoutWindowBlind: 0, rttReady: 22, rttCeiling: 0, rssiReady: 22, band: 0, bands: 6 }),
  autoPingState: () => null,
  autonomyPause: () => null,
  sleeperWatches: () => [],
  autonomyPauseOverdue: () => false,
  nodeById: () => undefined,
  efficacyFor: () => null,
} as never;

test('supervisor socket (v0.80.4): the WebSocket\'s address on it, and none without it', () => {
  const sock = '/run/supervisor/api/supervisor.sock';
  assert.equal(supervisorWsAddress(sock), `ws+unix:${sock}:/core/websocket`);
  for (const none of [null, undefined, '']) assert.equal(supervisorWsAddress(none), null, 'no socket');
});

test('supervisor socket (v0.80.4): with no token at all, the WebSocket connects over it, authenticates and answers', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const f = await supervisor(t, path);
  const { c, logs } = client(t, { socketPath: path });
  c.start();
  await waitFor(() => c.ready(), 'the client authenticates');
  assert.deepEqual(f.upgrades.map((u) => u.url), ['/core/websocket']);
  assert.deepEqual(await c.send({ type: 'zwave_js/network_status' }), { echo: 'zwave_js/network_status' });
  assert.ok(logs.some((l) => l === `connected to ws+unix:${path}:/core/websocket; awaiting auth`), `the log names the way in: ${logs.join(' | ')}`);
});

test('supervisor socket (v0.81.0): with a socket, no other address is dialled and no token is sent', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const f = await supervisor(t, path);
  const other = await homeAssistant(t);
  // Handed to the client, and left in the environment.
  env(t, { DEV_HA_WS_URL: other.url, DEV_HA_TOKEN: 'the-real-token', SUPERVISOR_TOKEN: 'the-real-token', HA_WS_URL: other.url });
  for (const opts of [{ url: other.url, token: 'the-real-token' }, {}]) {
    f.auths.length = 0;
    const { c } = client(t, { ...opts, socketPath: path });
    c.start();
    await waitFor(() => c.ready(), 'the client authenticates');
    assert.deepEqual(f.auths, [{ type: 'auth', access_token: 'supervisor-socket' }], 'the message is required, and its token is not read');
  }
  assert.doesNotMatch(JSON.stringify(f.upgrades), /the-real-token/);
  await sleep(200); // a dial is accepted on a later turn of the event loop
  assert.equal(other.dials, 0);
});

test('supervisor socket (v0.80.4): a missing socket is an error, retried until it is back, never a fallback to TCP', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const other = await homeAssistant(t);
  const { c, logs } = client(t, { url: other.url, socketPath: path, token: 'the-real-token' });
  c.start();
  await waitFor(() => logs.some((l) => /^ws error: /.test(l)), 'the dial fails');
  assert.match(c.lastError() ?? '', /ENOENT/, 'the failure is the socket file');
  assert.equal(c.ready(), false);
  const f = await supervisor(t, path);
  await waitFor(() => c.ready(), 'the client reconnects once the socket exists', 15_000);
  assert.ok(f.upgrades.length >= 1);
  assert.equal(other.dials, 0, `nothing dialled TCP: ${logs.join(' | ')}`);
});

test('supervisor socket (v0.80.4): a Supervisor that restarts makes a new socket file, and the client takes it', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const first = await supervisor(t, path);
  const { c } = client(t, { socketPath: path });
  c.start();
  await waitFor(() => c.ready(), 'the first connection');
  await first.stop();
  await waitFor(() => !c.ready(), 'the drop is seen');
  const second = await supervisor(t, path);
  await waitFor(() => c.ready(), 'the second connection', 15_000);
  assert.equal(second.upgrades.length, 1);
});

const UNCONFIGURED = /^Error: HA WS client not configured \(no Supervisor socket\)$/;

test('no TCP route (v0.81.0): the add-on with no socket dials nothing, whatever token or address it is left with, and warns once', { timeout: 30_000 }, async (t) => {
  const other = await homeAssistant(t);
  const left = { SUPERVISOR_TOKEN: 'tok', HASSIO_TOKEN: 'tok', HA_WS_URL: other.url, DEV_HA_WS_URL: other.url, DEV_HA_TOKEN: 'tok' };
  env(t, { ...left, NODE_ENV: 'production' });

  const info: string[] = [];
  const warned: string[] = [];
  const c = createHaWsClient({ socketPath: null, log: Object.assign((m: string) => { info.push(m); }, { warn: (m: string) => { warned.push(m); } }) });
  t.after(() => c.stop());
  c.start();
  c.start();
  assert.deepEqual(warned, ['the Supervisor gives this add-on no Unix socket (SUPERVISOR_SOCKET is not set) — not connecting to Home Assistant; Supervisor 2026.11.1 or later is needed']);
  assert.deepEqual(info, [], 'at warning level: it is seen at log_level: warning');
  await assert.rejects(c.send({ type: 'x' }), UNCONFIGURED);
  // An empty path is no socket, a logger with no levels still says it, and half
  // of a way in is not made whole by the environment.
  for (const opts of [{ socketPath: '' }, { url: other.url }, { token: 'tok' }]) {
    const plain = client(t, opts);
    plain.c.start();
    assert.deepEqual(plain.logs, warned, JSON.stringify(opts));
    await assert.rejects(plain.c.send({ type: 'x' }), UNCONFIGURED);
  }
  await sleep(200); // a dial is accepted on a later turn of the event loop
  assert.equal(other.dials, 0);

  // Control: outside the add-on the same environment is a developer's own Home
  // Assistant, so nothing above passed because the address was unreachable.
  env(t, left);
  const dev = client(t, { socketPath: null });
  dev.c.start();
  await waitFor(() => dev.c.ready(), 'the dev client authenticates');
  assert.deepEqual(other.auths, [{ type: 'auth', access_token: 'tok' }]);
});

test('dev (v0.81.0): an address and its token are both needed, and the token may be in a file', { timeout: 30_000 }, async (t) => {
  const other = await homeAssistant(t);
  const dir = sockDir(t);
  const file = join(dir, 'token');
  writeFileSync(file, ' from-a-file\n');
  const blank = join(dir, 'blank');
  writeFileSync(blank, '\n');
  // SUPERVISOR_TOKEN and HA_WS_URL are not read outside the add-on either.
  const short: Record<string, string>[] = [
    {},
    { DEV_HA_WS_URL: other.url },
    { DEV_HA_TOKEN: 'tok' },
    { DEV_HA_WS_URL: other.url, SUPERVISOR_TOKEN: 'tok' },
    { HA_WS_URL: other.url, DEV_HA_TOKEN: 'tok' },
    { DEV_HA_WS_URL: other.url, DEV_HA_TOKEN_FILE: join(dir, 'gone') },
    { DEV_HA_WS_URL: other.url, DEV_HA_TOKEN_FILE: blank },
  ];
  for (const vars of short) {
    env(t, vars);
    const { c, logs } = client(t, { socketPath: null });
    c.start();
    assert.deepEqual(logs, ['no Supervisor socket, and no DEV_HA_WS_URL with a token — HA WS client is a no-op (dev mode)'], JSON.stringify(vars));
    await assert.rejects(c.send({ type: 'x' }), UNCONFIGURED);
  }
  await sleep(200);
  assert.equal(other.dials, 0);

  env(t, { DEV_HA_WS_URL: other.url, DEV_HA_TOKEN_FILE: file });
  const { c } = client(t, { socketPath: null });
  c.start();
  await waitFor(() => c.ready(), 'the dev client authenticates');
  assert.deepEqual(other.auths, [{ type: 'auth', access_token: 'from-a-file' }]);
});

test('supervisor socket (v0.80.4): with no token, the states are posted over it, six to a publish', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const f = await supervisor(t, path);
  const logs: string[] = [];
  const p = startHaStates({ writeActions: false, data: ready, socketPath: path, intervalMs: 3_600_000, log: (m) => logs.push(m) });
  t.after(() => p.stop());
  await p.publishNow();
  assert.deepEqual(logs, [], 'nothing failed');
  assert.equal(f.reqs.length, 6);
  for (const r of f.reqs) {
    assert.equal(r.method, 'POST');
    assert.match(r.url, /^\/core\/api\/states\/(binary_)?sensor\.zwave_tui_[a-z_]+$/);
    assert.equal(r.headers['content-type'], 'application/json');
    assert.equal(Number(r.headers['content-length']), Buffer.byteLength(r.body), 'the length is in bytes');
    assert.equal(r.headers.authorization, undefined, 'no token goes with it');
    assert.ok('state' in (JSON.parse(r.body) as object));
  }
});

test('supervisor socket (v0.80.4): a refused post reports its status and reason, and a missing socket its error', { timeout: 30_000 }, async (t) => {
  const dir = sockDir(t);
  const path = join(dir, 's');
  await supervisor(t, path, (_r, res) => { res.statusCode = 400; res.end('{"message":"System is not ready with state: shutdown"}'); });
  const publish = async (socketPath: string): Promise<string[]> => {
    const logs: string[] = [];
    const p = startHaStates({ writeActions: false, data: ready, socketPath, intervalMs: 3_600_000, log: (m) => logs.push(m) });
    await p.publishNow();
    p.stop();
    return logs;
  };
  assert.deepEqual(await publish(path), ['ha-states: publish failed (HTTP 400: System is not ready with state: shutdown) for 6 of 6 entities — engine conclusions are not reaching HA']);
  const gone = await publish(join(dir, 'gone'));
  assert.equal(gone.length, 1);
  assert.match(gone[0], /^ha-states: publish failed \(connect ENOENT .*\) for 6 of 6 entities/);
});

const post = (url: string, signal?: AbortSignal): [string, { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }] =>
  [url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'é', signal }];

test('socketFetch (v0.80.4): the path and query reach the socket, and the reply comes back whole', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const big = 'x'.repeat(300_000);
  const f = await supervisor(t, path, (r, res) => {
    if (r.url === '/none') { res.statusCode = 204; res.end(); return; }
    if (r.url === '/same') { res.statusCode = 304; res.end(); return; }
    res.end(big);
  });
  const go = socketFetch(path);
  const r = await go(...post('http://supervisor/a/b?c=d%20e'));
  assert.equal(r.ok, true);
  assert.equal(await r.text(), big);
  assert.equal(f.reqs[0].url, '/a/b?c=d%20e');
  assert.equal(f.reqs[0].headers.host, 'supervisor');
  assert.equal(f.reqs[0].headers.connection, 'close', 'a connection is not kept for the next request');
  assert.equal(f.reqs[0].body, 'é', 'a two-byte character is not cut off');
  assert.equal((await go(...post('http://supervisor/none'))).status, 204, 'a reply that may have no body');
  assert.equal((await go(...post('http://supervisor/same'))).status, 304);
});

test('socketFetch (v0.80.4): a reply that never comes is abandoned with the signal\'s own reason, before or after the head', { timeout: 30_000 }, async (t) => {
  for (const head of [false, true]) {
    const path = join(sockDir(t), 's');
    await supervisor(t, path, (_r, res) => { if (head) { res.writeHead(200, { 'content-length': '10' }); res.write('abc'); } });
    const t0 = Date.now();
    await assert.rejects(socketFetch(path)(...post('http://supervisor/x', AbortSignal.timeout(150))),
      (e: Error) => e.name === 'TimeoutError' && /aborted due to timeout/.test(e.message), `head sent: ${head}`);
    assert.ok(Date.now() - t0 < 3000, 'and promptly');
  }
});

test('socketFetch (v0.80.4): a reply cut short, one that is not HTTP, an upgrade and a bad address each reject', { timeout: 30_000 }, async (t) => {
  const cut = join(sockDir(t), 's');
  await supervisor(t, cut, (_r, res) => { res.writeHead(200, { 'content-length': '10' }); res.write('abc'); setTimeout(() => res.destroy(), 20); });
  await assert.rejects(socketFetch(cut)(...post('http://supervisor/x')), /aborted|ECONNRESET/);

  const garbage = join(sockDir(t), 's');
  const srv = createNetServer((s) => { s.on('error', () => {}); s.resume(); s.end('not http\r\n\r\n'); });
  await new Promise<void>((r) => srv.listen(garbage, () => r()));
  t.after(() => new Promise<void>((r) => srv.close(() => r())));
  await assert.rejects(socketFetch(garbage)(...post('http://supervisor/x')), /Parse Error/);

  // An upgrade nobody asked for ends the request with no reply and no error.
  const upgrade = join(sockDir(t), 's');
  const up = createNetServer((s) => { s.on('error', () => {}); s.resume(); s.write('HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: x\r\n\r\n'); });
  await new Promise<void>((r) => up.listen(upgrade, () => r()));
  t.after(() => new Promise<void>((r) => up.close(() => r())));
  await assert.rejects(socketFetch(upgrade)(...post('http://supervisor/x')), /^Error: unexpected upgrade$/);

  // Response() refuses a status over 599.
  const odd = join(sockDir(t), 's');
  await supervisor(t, odd, (_r, res) => { res.statusCode = 999; res.end('x'); });
  await assert.rejects(socketFetch(odd)(...post('http://supervisor/x')), RangeError);

  await assert.rejects(socketFetch(cut)(...post('not a url')), /Invalid URL/);
});

test('supervisor socket (v0.81.0): the server hands both transports the socket and nothing else, and takes it as being run by the Supervisor', () => {
  const src = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
  const read = (p: string): string => readFileSync(resolve(src, p), 'utf8');
  assert.match(read('config.ts'), /\n  supervisorSocket: process\.env\.SUPERVISOR_SOCKET \|\| null,\n/);
  const idx = read('index.ts');
  assert.match(idx, /createHaWsClient\(\{\n    socketPath: config\.supervisorSocket,\n    log,\n  \}\);\n/);
  const states = /startHaStates\(\{\n([\s\S]*?)\n  \}\);\n/.exec(idx);
  assert.ok(states);
  assert.deepEqual([...states[1].matchAll(/^    (\w+)/gm)].map((m) => m[1]), ['data', 'socketPath', 'log', 'writeActions', 'startedAt']);
  assert.match(states[1], /^    socketPath: config\.supervisorSocket,$/m);
  assert.match(idx, /const underSupervisor = config\.supervisorSocket != null;/);
  assert.match(idx, /if \(aa\.enforcing \|\| !underSupervisor\) log\(/, 'a missing AppArmor profile is still warned of');
  assert.match(idx, /log\(underSupervisor\n    \? `HA states: publishing/);

  // Nothing reads a token, or an address for Home Assistant, from the add-on's
  // environment.
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((p) => p.endsWith('.ts'));
  assert.ok(files.includes('index.ts') && files.some((p) => p.endsWith('haWsClient.ts')), 'fixture guard: the scan sees the sources');
  for (const p of files) assert.doesNotMatch(read(p), /SUPERVISOR_TOKEN|HASSIO_TOKEN|(?<!DEV_)HA_WS_URL|ha_ws_url/, p);
});
