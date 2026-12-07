/**
 * The Supervisor's Unix socket (v0.80.4): the WebSocket and the published
 * states, each over a real socket file with no token anywhere.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

// The dev and production fallbacks read these; no test here may use one.
for (const k of ['SUPERVISOR_TOKEN', 'SUPERVISOR_SOCKET', 'HA_WS_URL', 'DEV_HA_TOKEN', 'DEV_HA_TOKEN_FILE', 'DEV_HA_WS_URL']) delete process.env[k];

const SUPERVISOR_URL = 'ws://supervisor/core/websocket';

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

test('supervisor socket (v0.80.4): only the Supervisor\'s own address goes over it', () => {
  const sock = '/run/supervisor/api/supervisor.sock';
  assert.equal(supervisorWsAddress(SUPERVISOR_URL, sock), `ws+unix:${sock}:/core/websocket`);
  assert.equal(supervisorWsAddress('ws://supervisor/core/websocket?x=1', sock), `ws+unix:${sock}:/core/websocket?x=1`);
  for (const none of [null, undefined, '']) assert.equal(supervisorWsAddress(SUPERVISOR_URL, none), null, 'no socket');
  for (const other of ['ws://192.0.2.1:8123/api/websocket', 'ws://supervisor.example/core/websocket', 'ws://homeassistant:8123/api/websocket', 'not a url', '']) {
    assert.equal(supervisorWsAddress(other, sock), null, other);
  }
});

test('supervisor socket (v0.80.4): with no token at all, the WebSocket connects over it, authenticates and answers', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const f = await supervisor(t, path);
  const { c, logs } = client(t, { url: SUPERVISOR_URL, socketPath: path, token: null });
  c.start();
  await waitFor(() => c.ready(), 'the client authenticates');
  assert.deepEqual(f.upgrades.map((u) => u.url), ['/core/websocket']);
  assert.deepEqual(await c.send({ type: 'zwave_js/network_status' }), { echo: 'zwave_js/network_status' });
  assert.ok(logs.some((l) => l === `connected to ws+unix:${path}:/core/websocket; awaiting auth`), `the log names the way in: ${logs.join(' | ')}`);
});

test('supervisor socket (v0.80.4): a token beside the socket is not sent on it', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const f = await supervisor(t, path);
  const { c } = client(t, { url: SUPERVISOR_URL, socketPath: path, token: 'the-real-token' });
  c.start();
  await waitFor(() => c.ready(), 'the client authenticates');
  assert.deepEqual(f.auths, [{ type: 'auth', access_token: 'supervisor-socket' }], 'the message is required, and its token is not read');
  assert.doesNotMatch(JSON.stringify(f.upgrades), /the-real-token/);
});

test('supervisor socket (v0.80.4): another Home Assistant address is dialled with the token, socket or no socket', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const f = await supervisor(t, path);
  const auths: unknown[] = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  t.after(() => new Promise<void>((r) => { for (const s of wss.clients) s.terminate(); wss.close(() => r()); }));
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'auth_required' }));
    ws.on('message', (raw) => { auths.push(JSON.parse(String(raw))); ws.send(JSON.stringify({ type: 'auth_ok' })); });
  });
  const { c } = client(t, { url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`, socketPath: path, token: 'tok' });
  c.start();
  await waitFor(() => c.ready(), 'the client authenticates');
  assert.deepEqual(auths, [{ type: 'auth', access_token: 'tok' }]);
  assert.equal(f.upgrades.length, 0, 'the socket was not used');
});

test('supervisor socket (v0.80.4): a missing socket is an error, retried until it is back, never a fallback to TCP', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const { c, logs } = client(t, { url: SUPERVISOR_URL, socketPath: path, token: 'the-real-token' });
  c.start();
  await waitFor(() => logs.some((l) => /^ws error: /.test(l)), 'the dial fails');
  assert.match(c.lastError() ?? '', /ENOENT/, 'the failure is the socket file, not a name lookup of the Supervisor');
  assert.equal(c.ready(), false);
  const f = await supervisor(t, path);
  await waitFor(() => c.ready(), 'the client reconnects once the socket exists', 15_000);
  assert.ok(f.upgrades.length >= 1);
  assert.ok(!logs.some((l) => /ENOTFOUND|EAI_AGAIN|ws:\/\/supervisor/.test(l)), `nothing dialled TCP: ${logs.join(' | ')}`);
});

test('supervisor socket (v0.80.4): a Supervisor that restarts makes a new socket file, and the client takes it', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const first = await supervisor(t, path);
  const { c } = client(t, { url: SUPERVISOR_URL, socketPath: path, token: null });
  c.start();
  await waitFor(() => c.ready(), 'the first connection');
  await first.stop();
  await waitFor(() => !c.ready(), 'the drop is seen');
  const second = await supervisor(t, path);
  await waitFor(() => c.ready(), 'the second connection', 15_000);
  assert.equal(second.upgrades.length, 1);
});

test('supervisor socket (v0.80.4): neither socket nor token is still a no-op that says so', { timeout: 30_000 }, async (t) => {
  const { c, logs } = client(t, { url: SUPERVISOR_URL, socketPath: null, token: null });
  c.start();
  assert.deepEqual(logs, ['no Supervisor socket or token — HA WS client is a no-op (dev mode)']);
  await assert.rejects(c.send({ type: 'x' }), /^Error: HA WS client not configured \(no Supervisor socket or token\)$/);
  // Another address changes nothing, and an empty socket path is no socket.
  const dev = client(t, { url: 'ws://192.0.2.1:8123/api/websocket', socketPath: '', token: null });
  dev.c.start();
  assert.deepEqual(dev.logs, ['no Supervisor socket or token — HA WS client is a no-op (dev mode)']);
  await assert.rejects(dev.c.send({ type: 'x' }), /^Error: HA WS client not configured \(no Supervisor socket or token\)$/);
});

test('no token (v0.80.5): with a socket, an ha_ws_url it does not serve is warned of by name, once, and not dialled', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const f = await supervisor(t, path);
  let dials = 0;
  const elsewhere = createNetServer((s) => { dials++; s.destroy(); });
  await new Promise<void>((r) => elsewhere.listen(0, '127.0.0.1', () => r()));
  t.after(() => new Promise<void>((r) => elsewhere.close(() => r())));
  const url = `ws://127.0.0.1:${(elsewhere.address() as { port: number }).port}/api/websocket`;

  const info: string[] = [];
  const warned: string[] = [];
  const c = createHaWsClient({ url, socketPath: path, token: null, log: Object.assign((m: string) => { info.push(m); }, { warn: (m: string) => { warned.push(m); } }) });
  t.after(() => c.stop());
  c.start();
  c.start();
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^ha_ws_url must name the host supervisor: .* not connecting to Home Assistant/);
  assert.deepEqual(info, [], 'at warning level: it is seen at log_level: warning');
  await assert.rejects(c.send({ type: 'x' }), /^Error: HA WS client not configured \(ha_ws_url does not name the host supervisor\)$/);
  await sleep(200); // a dial is accepted on a later turn of the event loop
  assert.equal(dials, 0, 'the address was not dialled');
  assert.equal(f.upgrades.length, 0, 'nor the socket in its place');

  // A logger with no levels still says it.
  const plain = client(t, { url, socketPath: path, token: null });
  plain.c.start();
  assert.deepEqual(plain.logs, warned);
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

test('supervisor socket (v0.80.4): a token beside the socket is not sent with a post either', { timeout: 30_000 }, async (t) => {
  const path = join(sockDir(t), 's');
  const f = await supervisor(t, path);
  const p = startHaStates({ writeActions: false, data: ready, socketPath: path, token: 'the-real-token', intervalMs: 3_600_000 });
  t.after(() => p.stop());
  await p.publishNow();
  assert.equal(f.reqs.length, 6);
  assert.doesNotMatch(JSON.stringify(f.reqs), /the-real-token|authorization/i);
});

test('supervisor socket (v0.80.4): where there is no socket, a post carries the token as before', { timeout: 30_000 }, async (t) => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  for (const socketPath of [undefined, null, '']) {
    seen.length = 0;
    const p = startHaStates({
      writeActions: false, data: ready, socketPath, token: 'tok', intervalMs: 3_600_000,
      fetchImpl: async (url, init) => { seen.push({ url, headers: init.headers }); return new Response('{}'); },
    });
    await p.publishNow();
    p.stop();
    assert.equal(seen.length, 6);
    for (const s of seen) {
      assert.match(s.url, /^http:\/\/supervisor\/core\/api\/states\//);
      assert.deepEqual(s.headers, { authorization: 'Bearer tok', 'content-type': 'application/json' });
    }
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

test('supervisor socket (v0.80.4): the server hands it to both transports, and takes it as being run by the Supervisor', () => {
  const read = (p: string): string => readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src', p), 'utf8');
  assert.match(read('config.ts'), /\n  supervisorSocket: process\.env\.SUPERVISOR_SOCKET \|\| null,\n/);
  const idx = read('index.ts');
  assert.match(idx, /createHaWsClient\(\{\n    url: config\.haWsUrl,\n    socketPath: config\.supervisorSocket,\n    token: config\.supervisorToken \?\? null,\n/);
  assert.match(idx, /startHaStates\(\{\n    data: provider,\n    socketPath: config\.supervisorSocket,\n    token: config\.supervisorToken,\n/);
  assert.match(idx, /const underSupervisor = config\.supervisorSocket != null \|\| Boolean\(config\.supervisorToken\);/);
  assert.match(idx, /if \(aa\.enforcing \|\| !underSupervisor\) log\(/, 'a missing AppArmor profile is still warned of');
  assert.match(idx, /log\(underSupervisor\n    \? `HA states: publishing/);
});
