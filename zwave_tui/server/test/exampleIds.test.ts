/**
 * The home ids and pairing codes in this repository are made up.
 *
 * A home id names one household's network, and its devices send it in the clear
 * with every frame. A pairing code (DSK) names one device. The repository is
 * public, so a fixture copied from a live system gets an example in place of
 * its own.
 *
 * This test knows the examples and the shape, not a value to keep out: a list
 * of those would publish them, and so would a failure that printed one (the log
 * of a run is public too), so it names the file and the line. The shape of a
 * home id is the range a controller draws a random one from, 0xC0000000 to
 * 0xFFFFFFFE (Silicon Labs' SDK, "Set the device back to the factory default
 * state").
 *
 * Not found: a home id set at the factory, which can lie below that range; one
 * inside a longer run of hex digits (a raw frame); one straight after a colour
 * code or a written `\n`; one with digit separators or cut by a line break; a
 * pairing code without its dashes (in a QR code) or in hex.
 *
 * A number of the same shape that is no id (a CRC constant, the slug of another
 * app) fails too: leave that one out by its value in `liveIdsIn`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';

/** The network of the screenshots, the guide and most tests, and the other network of the two device-swap tests. */
const HOME_IDS = [0xC0FFEE01, 4012345678];
const PAIRING_CODE = '12345-23456-34567-45678-56789-01234-12345-23456';

/** What `text` holds that can name a live network or device: a home id is ten digits, or eight hex digits with or
 *  without `0x` (without it at least one is 0-9: `deadbeef` is a word); a pairing code is four or more of its eight
 *  groups of five digits, because the driver's log breaks a long line at 80 columns, inside a code too. Left out are
 *  the examples, the ends of the range (a text that names the range is no fixture) and a run of 32 hex digits or more
 *  (a commit id or a checksum: random digits). */
function liveIdsIn(text: string): (number | string)[] {
  const t = text.replace(/[0-9a-f]{32,}/gi, ' ');
  const dec = [...t.matchAll(/(?<!\d|\d\.)\d{10}(?!\d)/g)].map((m) => Number(m[0]));
  const hex = [...t.matchAll(/(?<![#0-9a-z])(?:0x|(?=[a-f]*\d))([c-f][0-9a-f]{7})(?![0-9a-z])/gi)].map((m) => Number.parseInt(m[1], 16));
  const codes = [...t.matchAll(/(?<!\d)\d{5}(?:-\d{5}){3,}(?!\d)/g)].map((m) => m[0]);
  return [
    ...[...dec, ...hex].filter((n) => n > 0xC0000000 && n < 0xFFFFFFFE && !HOME_IDS.includes(n)),
    ...codes.filter((c) => !PAIRING_CODE.includes(c)),
  ];
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
/** What .gitignore keeps out of the repository, and a lock file: its checksums are random text. */
const SKIP = /^(?:\.claude|\.git|\.idea|\.vscode|data|dist|node_modules|package-lock\.json|\.DS_Store|\.env(?:\.local|\.production)?|\.mutation-check-pending\.json|.+\.log|.+\.tsbuildinfo)$/;

function* filesUnder(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.test(e.name)) continue;
    if (e.isDirectory()) yield* filesUnder(join(dir, e.name));
    else if (e.isFile()) yield join(dir, e.name);
  }
}

/** The files under `root`, and the names and lines among them that `liveIdsIn` finds something in. A name can hold an
 *  id too, so it is shown without. */
function scan(root: string): { read: string[]; others: string[] } {
  const read: string[] = [];
  const others: string[] = [];
  for (const file of filesUnder(root)) {
    const name = relative(root, file);
    read.push(name);
    const shown = name.replace(/\d{5}(?:-\d{5}){3,}|\d{10}/g, '(id)').replace(/[0-9a-f]{8}/gi, '(id)');
    if (liveIdsIn(name).length > 0) others.push(shown);
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (liveIdsIn(line).length > 0) others.push(`${shown}:${i + 1}`);
    });
  }
  return { read, others: others.sort() };
}

/** Made here, so that this file holds none of them: another network, and a pairing code that shares no group with the
 *  example. */
const OTHER_ID = HOME_IDS[0] + 0x1234567;
const OTHER_CODE = PAIRING_CODE.split('-').map((group) => [...group].reverse().join('')).join('-');

test('liveIdsIn finds a home id and a pairing code as a log, a file name or an identifier writes them', () => {
  const id = OTHER_ID;
  const hex = id.toString(16);
  for (const s of [`homeId: ${id},`, `"${id}-24-37"`, `${id}.24-37-0`, `outcomes.home-${id}.2.json`, `HOME ${id}`, `home_${id}_x`, `HomeId=${id};`,
    `0x${hex}`, `0x${hex.toUpperCase()}`, `${hex}.jsonl`, `cache_${hex}_x`, `home id ${hex.toUpperCase()}`]) {
    assert.deepEqual(liveIdsIn(s), [id], s);
  }
  assert.equal(liveIdsIn(`0x${'deadbeef'}`).length, 1, 'letters only, after 0x');
  const [first, last] = [0xC0000000 + 1, 0xFFFFFFFE - 1];
  assert.deepEqual(liveIdsIn(`${first} ${last}`), [first, last], 'all of the range but its ends');
  const code = OTHER_CODE;
  assert.deepEqual(liveIdsIn(`provision_${code}`), [code]);
  for (let cut = 1; cut < code.length; cut++) {
    assert.ok(liveIdsIn(`DSK ${code.slice(0, cut)}`).length + liveIdsIn(code.slice(cut)).length > 0, `a line break after ${cut} characters`);
  }
  assert.deepEqual(liveIdsIn(`${id} and DSK ${code}`), [id, code]);

  for (const s of [`${first - 1}`, `${last + 1}`, `${id}000`, `0.${id}`, `1${id}`, `#${hex}`, `${hex}0`, `a${hex}`, 'deadbeef', 'effaced1x',
    code.slice(0, 17), `1${code.slice(0, 23)}`, `${code.slice(0, 23)}0`, PAIRING_CODE.slice(6), `uses: actions/checkout@${'ab'.repeat(5)}${id}${'cd'.repeat(10)} # v4`,
    `${HOME_IDS[0]} 0x${HOME_IDS[0].toString(16)} ${HOME_IDS[1]} provision_${PAIRING_CODE}`]) {
    assert.deepEqual(liveIdsIn(s), [], s);
  }
});

test('scan reads every line and every name, and shows no id', () => {
  const root = mkdtempSync(join(tmpdir(), 'example-ids-'));
  try {
    for (const dir of ['a', 'data', 'node_modules']) mkdirSync(join(root, dir));
    writeFileSync(join(root, 'a', 'notes.md'), `# notes\nhome id ${OTHER_ID}\nDSK ${OTHER_CODE}\n`);
    for (const name of [`data${OTHER_ID}.json`, `home-0x${OTHER_ID.toString(16)}.md`, `${OTHER_CODE}.txt`]) writeFileSync(join(root, 'a', name), name);
    for (const name of ['data/x.json', 'node_modules/x.js', 'driver.log', '.env']) writeFileSync(join(root, name), `${OTHER_ID}\n`);
    const { read, others } = scan(root);
    assert.equal(read.length, 4);
    assert.deepEqual(others, ['a/(id).txt', 'a/(id).txt:1', 'a/data(id).json', 'a/data(id).json:1', 'a/home-0x(id).md', 'a/home-0x(id).md:1',
      'a/notes.md:2', 'a/notes.md:3']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('every home id and pairing code in the repository is a made-up one', () => {
  assert.ok(existsSync(join(ROOT, 'repository.yaml')), 'this is the whole repository');
  const { read, others } = scan(ROOT);
  for (const name of ['README.md', '.github/workflows/ci.yml', 'docs/CHANGELOG-history.md', 'zwave_tui/DOCS.md', 'zwave_tui/server/scripts/mutation-check.mjs',
    'zwave_tui/server/src/zwave/homeTag.ts', 'zwave_tui/server/test/exampleIds.test.ts']) assert.ok(read.includes(name), `${name} was read`);
  assert.deepEqual(others, [], 'this can name a live network or device: use an example from the top of this test');
});
