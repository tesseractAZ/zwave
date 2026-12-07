/**
 * The s6 run script, RUN (v0.80.4): the real script under bash, against an
 * options.json of the test's own, with `npm start` replaced by a dump of the
 * environment the server would have been started with.
 *
 * The script reads its options from the file the Supervisor writes, not from
 * the Supervisor's API: `bashio::config` asks over TCP with SUPERVISOR_TOKEN,
 * and where there is no token every option would be unreadable. Only two bashio
 * functions exist here, neither of which touches the API, so a call to any
 * other fails the run.
 *
 * Needs bash and jq, as the add-on's image has.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const RUN = readFileSync(resolve(here, '../../rootfs/etc/services.d/zwave-tui/run'), 'utf8');

/** Every option config.yaml declares, each at a value that is not its default
 *  and differs from every other, so a swapped key cannot pass. */
const OPTIONS: Record<string, unknown> = {
  signal_display: 'rssi',
  write_actions_enabled: true,
  auto_ping_enabled: false,
  auto_ping_after_min: 11,
  auto_ping_max_attempts: 4,
  auto_ping_stale_min: 121,
  refresh_trial_enabled: true,
  ssh_enabled: false,
  auth_enabled: true,
  auth_require_on_ingress: false,
  auth_max_attempts: 7,
  auth_idle_lock_min: 13,
  users: [{ username: 'a b', password: 'p"$(echo x)\'\\ é' }, { username: 'c', password: 'd' }],
  log_level: 'debug',
  refresh_interval: 3,
  route_poll_interval: 17,
  zwave_entry_id: 'entry $(echo x) `id`',
  ha_ws_url: 'ws://example.test/api/websocket?a=1&b=2',
  driver_ws_url: 'ws://core-zwave-js:3000',
  log_archive_days: 15,
  log_archive_max_mb: 201,
  log_archive_driver: true,
};

interface Run { status: number | null; env: Record<string, string> | null; stderr: string }

/** Run the script; `raw` is what options.json holds, null for no file. */
function run(raw: string | null): Run {
  const dir = mkdtempSync(join(tmpdir(), 'zt-run-'));
  try {
    const options = join(dir, 'options.json');
    if (raw != null) writeFileSync(options, raw);
    const dump = join(dir, 'env.json');
    const swap = (s: string, from: string, to: string): string => {
      assert.equal(s.split(from).length, 2, `the script has exactly one ${JSON.stringify(from)}`);
      return s.replace(from, () => to);
    };
    let script = swap(RUN, 'OPTIONS=/data/options.json\n', `OPTIONS='${options}'\n`);
    script = swap(script, '\ncd /app/server\nexec npm start\n',
      `\nexec '${process.execPath}' -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.env))' '${dump}'\n`);
    const file = join(dir, 'run');
    // bashio runs a script under these options and defines these functions.
    writeFileSync(file, 'set -o errexit -o errtrace -o nounset -o pipefail\n' +
      'bashio::log.info() { :; }\n' +
      'bashio::exit.nok() { echo "FATAL: $*" >&2; exit 1; }\n' + script);
    const r = spawnSync('bash', [file], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
    if (r.error) throw r.error;
    return {
      status: r.status,
      env: existsSync(dump) ? JSON.parse(readFileSync(dump, 'utf8')) as Record<string, string> : null,
      stderr: r.stderr,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const started = (options: Record<string, unknown>): Record<string, string> => {
  const r = run(JSON.stringify(options));
  assert.ok(r.env, `the server was started (exit ${r.status}): ${r.stderr}`);
  assert.equal(r.stderr, '', 'and nothing was written to stderr');
  return r.env;
};

test('run script (v0.80.4): the fixture holds every option config.yaml declares', () => {
  const yaml = readFileSync(resolve(here, '../../config.yaml'), 'utf8');
  const block = /^options:\n((?:[ #].*\n|\n)+)/m.exec(yaml);
  assert.ok(block);
  const keys = [...block[1].matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]);
  assert.ok(keys.length > 15, 'fixture guard: the scan found the options');
  assert.deepEqual(Object.keys(OPTIONS).sort(), keys.sort());
});

test('run script (v0.80.4): every option reaches the server from options.json', () => {
  const env = started(OPTIONS);
  const want: Record<string, string> = {
    SIGNAL_DISPLAY: 'rssi',
    LOG_LEVEL: 'debug',
    REFRESH_INTERVAL_MS: '3000',
    ROUTE_POLL_INTERVAL_MS: '17000',
    ZWAVE_ENTRY_ID: 'entry $(echo x) `id`',
    HA_WS_URL: 'ws://example.test/api/websocket?a=1&b=2',
    DRIVER_WS_URL: 'ws://core-zwave-js:3000',
    SSH_ENABLED: '0',
    AUTO_PING_ENABLED: '0',
    AUTO_PING_AFTER_MS: '660000',
    AUTO_PING_MAX_ATTEMPTS: '4',
    AUTO_PING_STALE_MS: '7260000',
    REFRESH_TRIAL_ENABLED: '1',
    WRITE_ACTIONS_ENABLED: '1',
    AUTH_ENABLED: '1',
    AUTH_REQUIRE_ON_INGRESS: '0',
    AUTH_MAX_ATTEMPTS: '7',
    AUTH_IDLE_LOCK_MIN: '13',
    LOG_ARCHIVE_DAYS: '15',
    LOG_ARCHIVE_MAX_MB: '201',
    LOG_ARCHIVE_DRIVER: '1',
    // Not options.
    PORT: '8788', HOST: '::', SSH_HOST: '::', SSH_PORT: '2324',
    LOG_ARCHIVE_DIR: '/config/logs',
  };
  for (const [k, v] of Object.entries(want)) assert.equal(env[k], v, k);
  assert.deepEqual(JSON.parse(env.ZWAVE_USERS), OPTIONS.users, 'the login list, character for character');
});

test('run script (v0.80.4): each switch is 1 when on and 0 when off', () => {
  const flags = Object.keys(OPTIONS).filter((k) => typeof OPTIONS[k] === 'boolean');
  assert.equal(flags.length, 7, 'fixture guard');
  const on = started({ ...OPTIONS, ...Object.fromEntries(flags.map((k) => [k, true])) });
  const off = started({ ...OPTIONS, ...Object.fromEntries(flags.map((k) => [k, false])) });
  for (const k of flags) {
    assert.equal(on[k.toUpperCase()], '1', `${k} on`);
    assert.equal(off[k.toUpperCase()], '0', `${k} off`);
  }
});

test('run script (v0.80.4): a cleared or absent text option is the empty string, so the server takes its default', () => {
  for (const text of [{ ha_ws_url: '', zwave_entry_id: '' }, { ha_ws_url: null, zwave_entry_id: null }, { ha_ws_url: undefined, zwave_entry_id: undefined }]) {
    const env = started({ ...OPTIONS, ...text });
    assert.equal(env.HA_WS_URL, '', JSON.stringify(text));
    assert.equal(env.ZWAVE_ENTRY_ID, '', JSON.stringify(text));
  }
  assert.equal(started({ ...OPTIONS, users: undefined }).ZWAVE_USERS, '[]', 'no login list is an empty one');
  assert.equal(started({ ...OPTIONS, auto_ping_stale_min: 0 }).AUTO_PING_STALE_MS, '0', 'and 0 is a value, not a missing one');
});

test('run script (v0.80.4): with no readable options it does not start, for the login gate would be off', () => {
  for (const [what, raw] of [['missing', null], ['empty', ''], ['cut short', '{"auth_enabled": tr'], ['not an object', '[]']] as const) {
    const r = run(raw);
    assert.equal(r.env, null, `${what}: the server is not started`);
    assert.equal(r.status, 1, what);
    assert.match(r.stderr, /^FATAL: .*options\.json is missing or is not a JSON object/, `${what}: and the log says why`);
  }
});

test('run script (v0.80.4): nothing in it asks the Supervisor\'s API', () => {
  const code = RUN.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.deepEqual([...new Set([...code.matchAll(/bashio::[a-z._]+/g)].map((m) => m[0]))].sort(), ['bashio::exit.nok', 'bashio::log.info']);
  assert.doesNotMatch(code, /SUPERVISOR_|supervisor/);
});
