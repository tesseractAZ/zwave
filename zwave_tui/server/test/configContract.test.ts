/**
 * The option → schema → translation → env → config.ts contract.
 *
 * ★ v0.25.0. `config.ts`'s own header says to "keep the two in lock-step —
 *   flipping one without the other makes the knob dead", and nothing enforced
 *   it. Two real defects had already slipped through by v0.24.4:
 *
 *     • `log_level` was declared, translated, exported as LOG_LEVEL and parsed
 *       into `config.logLevel` — and read by no consumer at all.
 *     • `telnet_port` was declared and exported, but the published `ports:`
 *       key is a hard-coded literal, so any non-default value moved only the
 *       in-container bind and silently killed LAN telnet.
 *
 * These tests read the shipped files as DATA. They are deliberately structural
 * rather than behavioural: the failure mode is a key that exists in one file
 * and not another, which no amount of exercising the server can reveal.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const ADDON = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel: string): string => readFileSync(resolve(ADDON, rel), 'utf8');

/** Keys of a top-level `block:` mapping in config.yaml (2-space indented). */
function blockKeys(yaml: string, block: string): string[] {
  const lines = yaml.split('\n');
  const start = lines.findIndex((l) => l === `${block}:`);
  assert.notEqual(start, -1, `config.yaml has no top-level '${block}:'`);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === '' || l.startsWith('  #')) continue;
    if (!l.startsWith('  ')) break; // dedent ⇒ block over
    const m = /^ {2}([a-z_][a-z0-9_]*):/.exec(l);
    if (m) out.push(m[1]);
  }
  return out;
}

test('every option has a schema entry and vice versa', () => {
  const cfg = read('config.yaml');
  const options = blockKeys(cfg, 'options');
  const schema = blockKeys(cfg, 'schema');
  assert.ok(options.length > 0, 'no options parsed — the parser or the file changed shape');
  assert.deepEqual(
    options.filter((k) => !schema.includes(k)),
    [],
    'option(s) with no schema entry — HA will reject the add-on config',
  );
  assert.deepEqual(
    schema.filter((k) => !options.includes(k)),
    [],
    'schema entr(ies) with no default in options',
  );
});

test('every option has a translation label', () => {
  const options = blockKeys(read('config.yaml'), 'options');
  const en = read('translations/en.yaml');
  // Labels live under `configuration:`; `network:` (the ports_description twin)
  // sits alongside it, so scope to the configuration block. Line-based, NOT a
  // regex with `\Z` — JavaScript has no such escape, so `\Z` is a literal "Z"
  // and the capture stopped at the first "Z-Wave" in the file.
  const enLines = en.split('\n');
  const cfgStart = enLines.findIndex((l) => l === 'configuration:');
  assert.notEqual(cfgStart, -1, 'translations/en.yaml has no `configuration:` block');
  const labelled = new Set<string>();
  for (let i = cfgStart + 1; i < enLines.length; i++) {
    const l = enLines[i];
    if (l.trim() === '') continue;
    if (!l.startsWith('  ')) break; // dedent ⇒ block over
    const m = /^ {2}([a-z_][a-z0-9_]*):$/.exec(l);
    if (m) labelled.add(m[1]);
  }
  assert.deepEqual(
    options.filter((k) => !labelled.has(k)),
    [],
    'option(s) with no label in translations/en.yaml — HA shows the raw key',
  );
  assert.deepEqual(
    [...labelled].filter((k) => !options.includes(k)),
    [],
    'translation label(s) for option(s) that no longer exist',
  );
});

test('every option is exported by the run script', () => {
  const options = blockKeys(read('config.yaml'), 'options');
  const run = read('rootfs/etc/services.d/zwave-tui/run');
  // Three legitimate read mechanisms, all from options.json (v0.80.4): `opt
  // 'key'` for text and numbers, `flag 'key'` for switches, and a direct `jq
  // '.key'` for the structured `users`. test/runScript.test.ts runs the script.
  const missing = options.filter((k) => !run.includes(`'${k}'`) && !run.includes(`.${k}`));
  assert.deepEqual(missing, [], 'option(s) declared but never read by the run script — dead config');
});

test('every env var the run script exports is consumed by the server', () => {
  const run = read('rootfs/etc/services.d/zwave-tui/run');
  // An export inside an `if` would count too, as every switch was until v0.80.4.
  const exported = new Set(
    [...run.matchAll(/^[ \t]*export ([A-Z_][A-Z0-9_]*)=/gm)].map((m) => m[1]),
  );
  assert.ok(exported.has('SSH_ENABLED'), 'the scan sees the switches');
  // Read the whole src tree, not just config.ts: a few vars (NODE_ENV) are read
  // by libraries or by other modules directly.
  const src = [
    'server/src/config.ts',
    'server/src/index.ts',
    'server/src/logger.ts',
  ].map(read).join('\n');
  const known = new Set(['NODE_ENV']); // consumed by Node/Fastify, not by us
  // Whole names only: `process.env.SSH_HOST` is also the start of
  // `process.env.SSH_HOST_KEY`, so a substring check passed with no SSH_HOST read.
  const reads = (v: string): boolean => new RegExp(`process\\.env\\.${v}(?![A-Z0-9_])`).test(src);
  const orphans = [...exported].filter((v) => !known.has(v) && !reads(v));
  assert.deepEqual(
    orphans,
    [],
    'run script exports env var(s) the server never reads — dead plumbing',
  );
});

test('the SSH port the server binds matches the published ports: key (telnet until v0.76.1)', () => {
  // The `ports:` key is the CONTAINER port. If the run script ever exports an
  // SSH_PORT that differs from it, the published mapping points at nothing
  // and the LAN TUI dies with no error anywhere — the exact v0.24.4 defect.
  const cfg = read('config.yaml');
  const published = /^ {2}"(\d+)\/tcp":/m.exec(cfg);
  assert.ok(published, 'no published tcp port found in config.yaml');
  const run = read('rootfs/etc/services.d/zwave-tui/run');
  const bound = /^export SSH_PORT=(\d+)\s*$/m.exec(run);
  assert.ok(bound, 'run script must export a LITERAL SSH_PORT (not a bashio option)');
  assert.equal(bound[1], published[1], 'the bound SSH port and the published container port disagree');
  assert.doesNotMatch(run, /TELNET_/, 'no telnet export is left behind');
  assert.match(read('server/src/config.ts'), /port: Number\(process\.env\.SSH_PORT \?\? 2324\)/, 'the server reads the exported port');
});

test('the Supervisor is asked for Home Assistant\'s API and for no TCP token (v0.80.5)', () => {
  const keys = read('config.yaml').split('\n').filter((l) => /^[a-z]/.test(l));
  for (const want of ['homeassistant_api: true', 'hassio_api: false', 'supervisor_api_tcp: false']) {
    const key = want.slice(0, want.indexOf(':') + 1);
    assert.deepEqual(keys.filter((l) => l.startsWith(key)), [want]);
  }
});

test('log_level actually reaches a consumer', () => {
  // The regression that started this file: parsed, then read by nobody.
  const cfg = read('server/src/config.ts');
  assert.match(cfg, /logLevel: process\.env\.LOG_LEVEL/, 'config.logLevel is gone');
  const index = read('server/src/index.ts');
  assert.match(
    index,
    /createLogger\(config\.logLevel[,)]/,
    'config.logLevel is parsed but never handed to a logger — dead config again',
  );
});

test('server/package.json version tracks the add-on version', () => {
  // These drifted for 14 releases: package.json still said 0.10.0 while the
  // add-on shipped 0.24.4. Nothing breaks, but every reader of package.json is
  // told the wrong thing, and the release workflow now cross-checks the tag
  // against config.yaml — so this keeps the third copy honest too.
  const cfg = /^version:\s*"?([0-9.]+)"?\s*$/m.exec(read('config.yaml'));
  assert.ok(cfg, 'no version: in config.yaml');
  const pkg = JSON.parse(read('server/package.json')) as { version: string };
  assert.equal(pkg.version, cfg[1], 'server/package.json version has drifted from config.yaml');
});

test('server/package-lock.json version tracks server/package.json', () => {
  // The lock carries the package version twice — top level and packages[""] —
  // and nothing read either: it still said 0.63.5 when package.json shipped
  // 0.64.6. `npm ci` does not compare them, so only a test notices, and it
  // notices whether the release PR came from release.yml or was made by hand.
  const pkg = JSON.parse(read('server/package.json')) as { version: string };
  const lock = JSON.parse(read('server/package-lock.json')) as {
    version: string;
    packages: Record<string, { version?: string }>;
  };
  assert.equal(lock.version, pkg.version,
    'server/package-lock.json version has drifted from server/package.json');
  assert.equal(lock.packages['']?.version, pkg.version,
    'server/package-lock.json packages[""].version has drifted from server/package.json');
});

test('the Node major is the same in dev, CI and the container', () => {
  // These had silently diverged: the container installs Node 22 (alpine 3.21 is
  // the newest Home Assistant base image, and it ships nodejs 22.x), CI pinned
  // 22 — but a developer machine runs whatever is installed, and this suite was
  // being run locally on Node 26. A green local run on a different major than
  // production is a weaker signal than it looks, in exactly the direction that
  // hides problems: newer Node accepts more.
  //
  // `engines` is the single source of truth; .nvmrc and CI must agree with it.
  const pkg = JSON.parse(read('server/package.json')) as { engines?: { node?: string } };
  const range = pkg.engines?.node;
  assert.ok(range, 'server/package.json declares no engines.node');
  const major = /(\d+)/.exec(range)?.[1];
  assert.ok(major, `could not read a major out of engines.node "${range}"`);

  const nvmrc = read('server/.nvmrc').trim();
  assert.equal(nvmrc, major, `.nvmrc (${nvmrc}) disagrees with engines.node (${major})`);

  const ci = readFileSync(
    new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const ciNode = /node-version:\s*'?(\d+)'?/.exec(ci)?.[1];
  assert.equal(ciNode, major,
    `ci.yml node-version (${ciNode}) disagrees with engines.node (${major}) — ` +
    'CI would be testing a different runtime than the add-on ships');

  // The container's Node comes from the HA base image's Alpine version, so a
  // base bump is what moves this. Keep the note beside the assertion.
  const build = read('build.yaml');
  assert.match(build, /base:3\.21/,
    'the HA base image changed — re-check which Node the new Alpine ships and ' +
    'update engines/.nvmrc/ci.yml together (3.21 ships nodejs 22.x)');
});

test('flush cadences: the SD-wear defaults are the ones production actually gets', () => {
  // THE PRECEDENCE TRAP (v0.26): index.ts passes config.historyFlushMs as
  // opts.historyFlushMs, and zwaveData reads `opts ?? env ?? default` — so opts
  // ALWAYS wins and the constructor's default is dead code in production.
  // Raising only the constructor default left the entire SD-wear fix inert on
  // the one host that matters. Pin the value at the layer that actually
  // decides, AND pin that the two layers still agree.
  const cfg = read('server/src/config.ts');
  assert.match(cfg, /HISTORY_FLUSH_MS \?\? 120_000/, 'config.ts history flush cadence regressed');
  assert.match(cfg, /EVIDENCE_FLUSH_MS \?\? 900_000/, 'config.ts evidence flush cadence regressed');

  const zd = read('server/src/zwave/zwaveData.ts');
  assert.match(zd, /HISTORY_FLUSH_MS \?\? 120_000/, 'zwaveData default drifted from config');
  assert.match(zd, /EVIDENCE_FLUSH_MS \?\? 900_000/, 'zwaveData default drifted from config');

  // And index.ts must still be the thing that forwards them — if that wiring
  // is removed, the two defaults above stop being what production gets.
  const index = read('server/src/index.ts');
  assert.match(index, /historyFlushMs: config\.historyFlushMs/, 'index.ts no longer forwards historyFlushMs');
  assert.match(index, /evidenceFlushMs: config\.evidenceFlushMs/, 'index.ts no longer forwards evidenceFlushMs');
});

/* ── the release relay ───────────────────────────────────────────────────
 *
 * v0.29.2. The pipeline is a RELAY — release.yml opens a PR whose subject
 * starts "Release v"; tag-release.yml matches that subject, reads the version
 * out of config.yaml and dispatches publish-release.yml. Every link is a
 * string match against another file, and none of it was checked.
 *
 * It had already failed silently: v0.29.0 and v0.29.1 both merged to main and
 * sat UNTAGGED because no link existed at all, while `publish-release.yml`
 * waited for a tag that nothing pushed. A broken relay does not error — it
 * just quietly stops releasing, which is the hardest kind of failure to
 * notice. These read the workflows as DATA and pin the joins.
 */

const wf = (name: string): string =>
  readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), 'utf8');

test('tag-release watches the path that actually holds the version', () => {
  const tr = wf('tag-release.yml');
  assert.match(tr, /paths:\s*\n\s*-\s*'zwave_tui\/config\.yaml'/,
    'tag-release.yml watches a path that is not the add-on config — moving or ' +
    'renaming config.yaml would stop every release with no error');
  assert.match(tr, /zwave_tui\/config\.yaml/,
    'tag-release.yml must read the version from the add-on config');
});

test('tag-release keys on the subject release.yml actually writes', () => {
  // If these two strings drift, releases stop happening and nothing fails.
  assert.match(wf('tag-release.yml'), /startsWith\(github\.event\.head_commit\.message,\s*'Release v'\)/);
  assert.match(wf('release.yml'), /git commit -m "Release v\$\{NEXT\}"/,
    'release.yml must write a subject tag-release.yml recognises');
});

test('tag-release dispatches a workflow that exists and takes a version', () => {
  const m = /gh workflow run ([\w.-]+\.yml)/.exec(wf('tag-release.yml'));
  assert.ok(m, 'tag-release.yml dispatches nothing — a tag would be created but no release cut');
  const target = wf(m![1]); // throws if the file is missing
  assert.match(target, /workflow_dispatch:/,
    `${m![1]} has no workflow_dispatch trigger, so the dispatch would fail`);
  assert.match(target, /version:/,
    `${m![1]} does not accept the version input tag-release.yml passes`);
});

test('release.yml bumps and stages every file the version contract pins together', () => {
  // Bumping only config.yaml (which is all the power equivalent needs) would
  // open a release PR that fails its own CI on the version-drift assertions
  // above (package.json against config.yaml, the lock against package.json).
  // Each check names the line that does the work: a bare path would also be
  // satisfied by the header comment or the step that prints the bumped versions.
  const r = wf('release.yml').split('\n').map((l) => l.replace(/^\s*#.*$/, '')).join('\n');
  assert.match(r, /sed -i -E "s\/\^version:[^\n]*zwave_tui\/config\.yaml/,
    'release.yml must bump version: in config.yaml');
  assert.match(r, /bump\("zwave_tui\/server\/package\.json"/,
    'release.yml must bump server/package.json too — configContract pins it to config.yaml');
  assert.match(r, /bump\("zwave_tui\/server\/package-lock\.json"/,
    'release.yml must bump server/package-lock.json too — configContract pins it to package.json');
  assert.match(r, /j\.packages\[""\]\.version = process\.env\.NEXT/,
    'release.yml must bump the lock\'s packages[""].version as well as its top-level version');
  const staged = /git add((?:[^\n]*\\\n)*[^\n]*)/.exec(r)?.[1] ?? '';
  for (const f of ['zwave_tui/config.yaml', 'zwave_tui/server/package.json', 'zwave_tui/server/package-lock.json', 'zwave_tui/CHANGELOG.md', 'docs/CHANGELOG-history.md']) {
    assert.ok(staged.includes(f), `release.yml does not git add ${f}, so its bump would not reach the release PR`);
  }
});

test('config.yaml and the publisher agree on the image', () => {
  // v0.29.2 turned on GHCR publishing, so the old assertion here ("this add-on
  // publishes no container image") is no longer the invariant — this is.
  //
  // The dangerous state is a MISMATCH, and it is asymmetric:
  //   • `image:` present with no publisher, or pointing at a name nothing
  //     pushes  ⇒ Supervisor pulls a tag that does not exist and EVERY install
  //     and update fails.
  //   • a publisher with no `image:` key ⇒ harmless. That is the rollout order
  //     on purpose: publish first, verify the packages exist and are public,
  //     THEN point config.yaml at them.
  const code = (name: string): string =>
    wf(name).split('\n').map((l) => l.replace(/#.*$/, '')).join('\n');
  const pub = code('publish-release.yml');
  const declared = /^image:\s*(\S+)/m.exec(read('config.yaml'))?.[1];

  // Collapse `${{ … }}` FIRST. The owner segment is
  // `${{ steps.owner.outputs.name }}` — it contains SPACES, so a `[^\s:]*`
  // pattern silently matches nothing and the check passes vacuously in the one
  // direction that matters (image: declared, publisher pushing something else).
  const expanded = pub.replace(/\$\{\{[^}]*\}\}/g, 'X');
  const pushed = [...expanded.matchAll(/ghcr\.io\/X\/X-([a-z0-9-]+):/g)].map((m) => m[1]);
  if (declared) {
    assert.ok(pushed.length, 'config.yaml declares image: but publish-release.yml pushes nothing');
    const suffix = /\{arch\}-([a-z0-9-]+)\s*$/.exec(declared)?.[1];
    assert.ok(suffix, `image: '${declared}' is not the {arch}-<name> form Supervisor expands`);
    assert.ok(pushed.includes(suffix!),
      `config.yaml pulls '${suffix}' but the workflow pushes ${JSON.stringify([...new Set(pushed)])}`);
  }
  // Whenever it does publish, it needs the scope to do so.
  if (pushed.length) {
    assert.match(pub, /packages:\s*write/,
      'publish-release.yml pushes to GHCR without packages: write');
  }
});

test('every workflow file is structurally parseable YAML', () => {
  // The relay tests above all PASSED against a release.yml that GitHub could
  // not parse at all: an inline multi-line PR body had escaped its `run: |`
  // block, putting prose at column 0. Regex joins prove the links point at each
  // other; they say nothing about whether the file loads. An unparseable
  // workflow does not error loudly — it simply never runs.
  //
  // No YAML dependency here, so this checks the property that actually broke:
  // outside a block scalar, a non-comment line at column 0 must be a `key:`.
  for (const name of ['ci.yml', 'codeql.yml', 'publish-release.yml', 'release.yml', 'tag-release.yml']) {
    const lines = wf(name).split('\n');
    let blockIndent: number | null = null;
    lines.forEach((line, i) => {
      if (!line.trim() || line.trimStart().startsWith('#')) return;
      const indent = line.length - line.trimStart().length;
      if (blockIndent != null) {
        if (indent > blockIndent) return;   // still inside the block scalar
        blockIndent = null;                 // dedented back out
      }
      if (/[|>][-+]?\s*$/.test(line)) { blockIndent = indent; return; }
      if (indent === 0) {
        assert.match(line, /^[A-Za-z_][\w-]*:/,
          `${name}:${i + 1} — column-0 line is not a YAML key: ${JSON.stringify(line.slice(0, 60))}`);
      }
    });
  }
});

test('no workflow uses a floating action tag', () => {
  // dependabot.yml opens with "Every workflow pins its actions by commit SHA
  // rather than by a floating tag" — and nothing enforced it. The two workflows
  // added in v0.29.2 were copied from a sibling repo and arrived on
  // `actions/checkout@v5`: unpinned, AND a different major than the v7.0.1 the
  // rest of the repo runs. A floating tag is the exact supply-chain hole the
  // pinning policy exists to close, and it had landed inside the release
  // machinery itself.
  for (const name of ['ci.yml', 'codeql.yml', 'publish-release.yml', 'release.yml', 'tag-release.yml']) {
    for (const line of wf(name).split('\n')) {
      const m = /^\s*-?\s*uses:\s*(\S+)/.exec(line);
      if (!m) continue;
      assert.match(m[1], /@[0-9a-f]{40}$/,
        `${name}: '${m[1]}' is not pinned to a 40-char commit SHA`);
    }
  }
});

test('the release workflow resolves against the version being released', () => {
  // The resolve job compares the requested version against config.yaml. On a
  // tag push the default checkout IS the tag, so this was invisible; on a
  // workflow_dispatch the default is main, and the guard then refused every
  // version except the one currently on main — disabling the re-release path
  // it exists to serve. Re-running the failed v0.29.0 release is what exposed
  // it: "tag v0.29.0 does not match config.yaml version '0.29.3'".
  const pub = wf('publish-release.yml');
  const resolve = pub.slice(pub.indexOf('  resolve:'), pub.indexOf('  test:'));
  assert.match(resolve, /ref:\s*\$\{\{\s*inputs\.version\s*&&/,
    'the resolve job must check out the REQUESTED tag on a dispatch, not the default branch');
});

test('the bootstrap crash cause is emitted at FATAL, not through the info sink (v0.53.0)', () => {
  // A source assertion, and labelled as one: index.ts's top-level catch cannot
  // be driven from a test without killing the process, and the thing that must
  // hold is WHICH SINK it uses. The defect it guards is real — at
  // `log_level: warning`, the level translations/en.yaml recommends to "quiet
  // routine output", a crash loop left only the s6 restart banner repeating and
  // not one line saying why. `fatal` is the top of the ladder, so it survives
  // every configurable threshold. (Behaviour of `fatal` itself is pinned for
  // real in logger.test.ts.)
  const index = read('server/src/index.ts');
  assert.match(
    index,
    /main\(\)\.catch[\s\S]{0,600}?log\.fatal\(/,
    'the bootstrap catch must not emit through the info sink — it is invisible at '
    + 'log_level notice/warning/error/fatal, which is exactly when a crash loop is '
    + 'all the operator has',
  );
});

test("index.ts carries the runner's launch stamp to the manual probe (v0.64.5)", () => {
  // A source assertion, and labelled as one: these two lambdas are the only hops
  // between the action runner and auto-ping that no unit test can drive, and
  // TypeScript cannot pin them — `(n) => autoPing?.notePending(n)` still
  // type-checks against a two-argument hook. Dropping `sentAt` at either hop
  // silently restores the post-dated stamp that judged answered manual pings as
  // misses. (The stamp's behaviour is pinned for real in the zwaveActions,
  // zwaveDataChurn and autoPing tests.)
  const index = read('server/src/index.ts');
  assert.match(
    index,
    /onOutcome: \(kind, nodeId, ok, refusal, origin, sentAt, aliveAtLaunch\) =>\s+zwaveData\.recordActionOutcome\(kind, nodeId, ok, refusal, origin, sentAt, aliveAtLaunch\)/,
    'onOutcome must forward the launch stamp — and, since v0.72.0, the launch status — to the data layer',
  );
  // v0.72.0: the launch status and listening flag are read from the roster.
  assert.match(index, /statusOf: \(n\) => provider\.nodeById\(n\)\?\.status \?\? null/);
  assert.match(index, /listeningOf: \(n\) => zwaveData\.listensForCommands\(n\)/, 'FLiRS counts as listening for a queued write');
  assert.match(index, /onLaunch: \(kind, nodeId, origin, at, alive\) => zwaveData\.noteActionLaunched\(kind, nodeId, origin, at, alive\)/);
  assert.match(index, /onSettled: \(kind, nodeId, origin, at, settledAt, effect\) => zwaveData\.noteActionSettled\(kind, nodeId, origin, at, settledAt, effect\)/);
  // v0.77.1: read inside auto-ping's own options. The refresh trial's copy
  // (pinned in refreshTrial.test.ts) also matched across the whole file, so
  // stubbing auto-ping's flag stayed green.
  const apStart = index.indexOf('autoPing = startAutoPing({');
  const apEnd = index.indexOf('zwaveData.setAutoPingSnapshot(', apStart);
  assert.ok(apStart > -1 && apEnd > apStart, 'the auto-ping options block is found');
  assert.match(index.slice(apStart, apEnd), /operatorBusy: \(\) => actions\.operatorActionInFlight\(\) != null,/, 'auto-ping stands down for a one-node rebuild');
  assert.match(
    index,
    /setProbeNotePending\(\(n, sentAt\) => autoPing\?\.notePending\(n, 'manual', sentAt\)\)/,
    'the probe hook must pend a MANUAL probe at the launch stamp',
  );
});

test('index.ts leaves auto-ping\'s probe spacing at its default, on real timers (v0.79.1)', () => {
  // The runner spaces one tick's probes PROBE_SPACING_MS apart unless told
  // otherwise, and the tests that predate it opt out with 0. A 0 or a stub
  // timer here would quietly put production back on same-millisecond sends.
  const index = read('server/src/index.ts');
  const apStart = index.indexOf('autoPing = startAutoPing({');
  const apEnd = index.indexOf('zwaveData.setAutoPingSnapshot(', apStart);
  assert.ok(apStart > -1 && apEnd > apStart, 'the auto-ping options block is found');
  const block = index.slice(apStart, apEnd);
  assert.doesNotMatch(block, /probeSpacingMs/, 'no spacing override in production');
  assert.doesNotMatch(block, /setTimer/, 'and no timer override');
  // v0.79.2: the settle guard hears of a probe still waiting for its slot.
  assert.match(block, /onMeasurementPlanned: \(n, at\) => zwaveData\.noteMeasurementPlanned\(n, at\),/, 'a planned probe reaches the settle guard');
});

test('index.ts hands auto-ping the two driver-WS readings (v0.65.0)', () => {
  // Source assertions for the same reason as the launch stamp above: these are
  // the only hops between the data layer and the engine that no unit test can
  // drive, and TypeScript cannot pin them either — both hooks are OPTIONAL on
  // `AutoPingRunnerOptions`, so `() => null`, or dropping the line entirely,
  // still type-checks. Either way the engine reverts silently to v0.64.7: the
  // sweep probes into a switched-off receiver and books the NoAcks as misses,
  // and the driver's own restart burst is credited as the node's own voice.
  // (Both behaviours are pinned for real in autoPing.test.ts and, on the
  // producer side, in zwaveDataChurn.test.ts against a live mock driver-WS.)
  const index = read('server/src/index.ts');
  assert.match(
    index,
    /rfOffSince: \(\) => zwaveData\.controllerRfOffSince\(\)/,
    'auto-ping must read the live RF-off state, or the blackout suppression never fires',
  );
  assert.match(
    index,
    /driverReconnectedAt: \(\) => zwaveData\.driverReconnectedAt\(\)/,
    'auto-ping must read the driver-restart stamp, or the burst is credited as self-proof',
  );
});

test('index.ts wires the measurement read, its stamp, the death feed, the verify skip and the probe frame (v0.71.0)', () => {
  // Each of these is an OPTIONAL runner input: omitted, the runner silently
  // behaves as v0.70.0 — NoOp sweeps, no reroute attribution, no between-tick
  // kills, a hold that drains the ledger's bursts — with every gate green.
  const index = read('server/src/index.ts');
  assert.match(index, /probeRead: \(n\) => actions\.routedRead\(n, 'probe'\)/, 'the measurement lanes must read');
  assert.match(index, /onMeasurementSent: \(n, at, lane, frame\) => zwaveData\.noteMeasurementProbe\(n, at, lane, frame\)/);
  assert.match(index, /deaths: \(\) => zwaveData\.drainDeadEvents\(\)/);
  assert.match(index, /onMeasurementWithdrawn: \(n, at\) => zwaveData\.clearMeasurementProbe\(n, at\)/);
  assert.match(index, /verifyRequests: \(now, skip, notProbed\) => zwaveData\.drainVerifyRequests\(now, skip, notProbed\)/);
  assert.match(index, /onProbeResult: \(nodeId, answered, cls, frame\) => zwaveData\.recordProbeResult\(nodeId, answered, cls, frame\)/);
});

test('index.ts hands auto-ping the nodes the data layer hands over as departed, the operator\'s own removals among them (v0.82.0)', () => {
  // Optional too: omitted, auto-ping keeps an evicted node to its own roster
  // dwell, and a device swapped or included on the id inside it inherits the
  // old device's miss streak, kill and revival history.
  const index = read('server/src/index.ts');
  assert.match(index, /departed: \(\) => zwaveData\.drainDepartedNodes\(\)/);
  assert.match(index, /onNodeRemoved: \(nodeId\) => \{ zwaveData\.forgetNodeBaselines\(nodeId\); zwaveData\.noteNodeRemoved\(nodeId\); \}/);
});

test('the pause file path is exported and read, and index.ts wires the pause into auto-ping (v0.72.0)', () => {
  const run = read('rootfs/etc/services.d/zwave-tui/run');
  assert.match(run, /^export AUTONOMY_PATH=\/data\/autonomy\.json$/m);
  assert.match(read('server/src/config.ts'), /autonomyPath: process\.env\.AUTONOMY_PATH \|\| null/);
  const idx = read('server/src/index.ts');
  assert.match(idx, /autonomyPath: config\.autonomyPath/);
  assert.match(idx, /paused: \(\) => zwaveData\.autonomyPause\(\) != null/, 'auto-ping must read the pause');
  const dp = read('server/src/telnet/dataProvider.ts');
  for (const m of ['autonomyPause', 'pauseAutonomy', 'resumeAutonomy', 'autonomyPauseOverdue']) {
    assert.equal((dp.match(new RegExp(`\\b${m}: `, 'g')) ?? []).length, 2, `${m} is forwarded by BOTH bridges`);
  }
});

test('the HA publisher is told the master gate and the boot time (v0.72.0)', () => {
  const idx = read('server/src/index.ts');
  assert.match(idx, /writeActions: config\.writeActions,\n\s+startedAt: bootedAt,/, 'startHaStates gets both');
  assert.match(idx, /\+ 5 sensors every/);
});

test('the log archive is wired end to end: options → run script → config → the logger, the driver stream, shutdown, the fatal path and an uncaught throw (v0.75.4)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const read = (p: string) => readFileSync(resolve(here, p), 'utf8');
  const yamlTxt = read('../../config.yaml');
  assert.match(yamlTxt, /^map:\n  - data:rw\n(?:  #.*\n)*  - app_config:rw$/m, 'the add-on config folder is mapped (at /config)');
  // Supervisor 2026.07.1 renamed these; the old names log a warning at every store reload (v0.78.2).
  assert.doesNotMatch(yamlTxt, /^  - (?:addon_config|all_addon_configs|addons)(?::r[ow])?$/m, 'no legacy map type');
  // Any stage but stable puts a badge on the app info page (v0.78.3).
  assert.match(yamlTxt, /^stage: stable$/m, 'the app is published as stable');
  const run = read('../../rootfs/etc/services.d/zwave-tui/run');
  assert.match(run, /^export LOG_ARCHIVE_DIR=\/config\/logs$/m);
  assert.match(run, /^export LOG_ARCHIVE_DAYS="\$\(opt 'log_archive_days'\)"$/m);
  assert.match(run, /^export LOG_ARCHIVE_MAX_MB="\$\(opt 'log_archive_max_mb'\)"$/m);
  assert.match(run, /^export LOG_ARCHIVE_DRIVER="\$\(flag 'log_archive_driver'\)"$/m);
  const idx = read('../src/index.ts');
  assert.match(idx, /const archive = createLogArchive\(\{ \.\.\.config\.logArchive \}\);\nconst log = createLogger\(config\.logLevel, \(line\) => \{\n  process\.stdout\.write\(line\);\n  archive\.tui\(line\);/,
    'created before the logger, and every logged line reaches it');
  assert.match(idx, /onDriverLog: \(ev\) => archive\.driver\(ev\),/, 'the driver stream reaches it');
  assert.match(idx, /onDriverLogGap: \(g\) => archive\.note\('zwave-js', logGapNote\(g\)\),/, 'and every gap in it is noted (v0.76.0)');
  assert.match(idx, /Promise\.allSettled\(\[app\.close\(\), archive\.close\(\)\]\)/, 'flushed on shutdown');
  assert.match(idx, /log\.fatal\(msg\);\n  archive\.flushSync\(\);/, 'and on the fatal path');
  assert.match(idx, /process\.on\('uncaughtExceptionMonitor', \(e, origin\) => \{\n  archive\.tui\([^\n]*\);\n  archive\.flushSync\(\);\n\}\);/, 'and on an uncaught throw or rejection, without changing how it exits');
  const zd = read('../src/zwave/zwaveData.ts');
  assert.match(zd, /callbacks: \{\n            onDriverLog: opts\.onDriverLog,\n            onDriverLogGap: opts\.onDriverLogGap,/, 'the data layer hands the stream and its gaps to the driver client');
});

/** Python's PurePath.match, for the pattern shapes config.yaml uses: compare
 *  segments from the right, `*` within a segment, the pattern no longer than
 *  the path. Cross-checked against Python 3.14's PurePosixPath.match, which the
 *  Supervisor applies to every path of an app's /data and /config. */
const pureMatch = (path: string, pattern: string): boolean => {
  const ps = path.split('/').filter(Boolean), qs = pattern.split('/').filter(Boolean);
  if (qs.length > ps.length) return false;
  const seg = (q: string) => new RegExp('^' + q.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$');
  return qs.every((q, i) => seg(q).test(ps[ps.length - qs.length + i]));
};

test('backups: finished log days go in; today\'s file and every temp file stay out; both hooks are wired, shipped executable and shell-free (v0.76.0)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const read = (p: string) => readFileSync(resolve(here, p), 'utf8');
  const yamlTxt = read('../../config.yaml');
  assert.match(yamlTxt, /^backup_exclude:\n  - "logs\/\*\.log"\n  - "\*\.tmp"\nbackup_pre: \/usr\/bin\/zwave-tui-backup-hook pre\nbackup_post: \/usr\/bin\/zwave-tui-backup-hook post$/m);
  assert.doesNotMatch(yamlTxt, /^backup:\s*cold/m, 'a cold backup would skip the hooks and stop the add-on');
  const patterns = [...yamlTxt.matchAll(/^  - "([^"]+)"$/gm)].map((m) => m[1]).filter((p) => p.includes('*'));
  const excluded = (p: string) => patterns.some((q) => pureMatch(p, q));
  const cfg = '/data/app_configs/local_zwave_tui', data = '/data/apps/data/local_zwave_tui';
  for (const p of [`${cfg}/logs/zwave-tui-2026-10-14.log`, `${cfg}/logs/zwave-js-2026-10-14.log`, `${cfg}/logs/zwave-js-2026-10-13.log.gz.tmp`]) {
    assert.ok(excluded(p), `${p} stays out`);
  }
  for (const p of [`${cfg}/logs/zwave-tui-2026-10-13.log.gz`, `${cfg}/logs/zwave-js-2026-10-13.log.gz`, `${cfg}/logs`]) {
    assert.ok(!excluded(p), `${p} goes in`);
  }
  for (const n of ['history', 'evidence', 'baselines', 'outcomes', 'autonomy', 'refresh_trial']) {
    assert.ok(excluded(`${data}/${n}.json.tmp`), `${n}'s temp file stays out`);
    assert.ok(!excluded(`${data}/${n}.json`), `${n} goes in`);
  }
  assert.ok(!excluded(`${data}/options.json`));
  for (const cmd of [...yamlTxt.matchAll(/^backup_(?:pre|post): (.+)$/gm)].map((m) => m[1])) {
    assert.match(cmd, /^[\w/.\- ]+$/, 'the Supervisor splits it without a shell');
  }
  assert.ok(read('../../rootfs/usr/bin/zwave-tui-backup-hook').startsWith('#!/bin/sh\n'));
  const docker = read('../../Dockerfile');
  assert.match(docker, /^RUN chmod a\+x \/etc\/services\.d\/zwave-tui\/run \/usr\/bin\/zwave-tui-backup-hook \\$/m);
  assert.match(docker, /zwave-tui-backup-hook pre \\\n && test -f \/tmp\/hook-smoke\.hold \\\n && [^\n]*zwave-tui-backup-hook post \\\n && test ! -e \/tmp\/hook-smoke\.hold/, 'both phases run at build time');
});

test('the backup hold reaches the archive: run script → config → createLogArchive, and the hook uses the same path, outside every backed-up folder (v0.76.0)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const read = (p: string) => readFileSync(resolve(here, p), 'utf8');
  const run = /^export LOG_ARCHIVE_HOLD=(\/tmp\/[\w.-]+)$/m.exec(read('../../rootfs/etc/services.d/zwave-tui/run'))?.[1];
  const hook = /^hold="\$\{LOG_ARCHIVE_HOLD:-([^}]+)\}"$/m.exec(read('../../rootfs/usr/bin/zwave-tui-backup-hook'))?.[1];
  assert.ok(run, 'the run script exports the hold path');
  assert.equal(hook, run, 'the hook defaults to the same path (docker exec does not see the run script\'s environment)');
  assert.ok(run!.startsWith('/tmp/'));
  assert.match(read('../src/config.ts'), /holdPath: process\.env\.LOG_ARCHIVE_HOLD \|\| null,/);
  assert.match(read('../../rootfs/usr/bin/zwave-tui-backup-hook'), /^opts="\$\{LOG_ARCHIVE_OPTIONS:-\/data\/options\.json\}"$/m, 'the archive-on check reads the add-on\'s options');
});

test("index.ts: /api/health reports the engine's half through the publisher's gate (v0.79.5)", () => {
  // A source assertion, and labelled as one: the endpoint lives inside main(),
  // which a test cannot boot. The gate itself is pinned in haStates.test.ts.
  const index = read('server/src/index.ts');
  const h = index.slice(index.indexOf("app.get('/api/health'"), index.indexOf('// 7) SSH transport'));
  assert.ok(h.length > 0 && h.length < 4000, 'the handler was found');
  assert.match(h, /const concl = healthConclusions\(provider, Date\.now\(\), \{ writeActions: config\.writeActions, startedAt: bootedAt \}\);/);
  assert.match(h, /\n      \.\.\.concl,\n/);
  assert.doesNotMatch(h, /buildStates\(/, 'the endpoint builds no conclusions of its own, outside the gate');
});
