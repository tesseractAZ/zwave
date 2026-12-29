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
 * code or a written `\n`; one with digit separators.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';

/** The network of the screenshots, the guide and most tests, and the other network of the two device-swap tests. */
const HOME_IDS = [0xC0FFEE01, 4012345678];
const PAIRING_CODE = '12345-23456-34567-45678-56789-01234-12345-23456';

/** What `text` holds that can name a live network or device: a home id is ten digits, or eight hex digits with or
 *  without `0x` (without it at least one is 0-9: `deceased` is a word); a pairing code is eight groups of five
 *  digits. Left out are the examples, the ends of the range (a text that names the range is no fixture) and a run of
 *  32 hex digits or more (a commit id or a checksum: random digits). */
function liveIdsIn(text: string): (number | string)[] {
  const t = text.replace(/[0-9a-f]{32,}/gi, ' ');
  const dec = [...t.matchAll(/(?<!\d|\d\.)\d{10}(?!\d)/g)].map((m) => Number(m[0]));
  const hex = [...t.matchAll(/(?<![#0-9a-z])(?:0x|(?=[a-f]*\d))([c-f][0-9a-f]{7})(?![0-9a-z])/gi)].map((m) => Number.parseInt(m[1], 16));
  const codes = [...t.matchAll(/(?<!\d)\d{5}(?:-\d{5}){7}(?!\d)/g)].map((m) => m[0]);
  return [
    ...[...dec, ...hex].filter((n) => n > 0xC0000000 && n < 0xFFFFFFFE && !HOME_IDS.includes(n)),
    ...codes.filter((c) => c !== PAIRING_CODE),
  ];
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
/** What is not in the repository (.gitignore), and a lock file: its checksums are random text. */
const SKIP = ['.claude', '.git', 'data', 'dist', 'node_modules', 'package-lock.json'];

function* filesUnder(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.includes(e.name)) continue;
    if (e.isDirectory()) yield* filesUnder(join(dir, e.name));
    else if (e.isFile()) yield join(dir, e.name);
  }
}

test('liveIdsIn finds a home id and a pairing code as a log, a file name or an identifier writes them', () => {
  // Made here, so that this file holds none of them.
  const id = HOME_IDS[0] + 0x1234567;
  const hex = id.toString(16);
  for (const s of [`homeId: ${id},`, `"${id}-24-37"`, `${id}.24-37-0`, `outcomes.home-${id}.2.json`, `HOME ${id}`, `home_${id}_x`, `HomeId=${id};`,
    `0x${hex}`, `0x${hex.toUpperCase()}`, `${hex}.jsonl`, `cache_${hex}_x`, `home id ${hex.toUpperCase()}`]) {
    assert.deepEqual(liveIdsIn(s), [id], s);
  }
  assert.equal(liveIdsIn(`0x${'deadbeef'}`).length, 1, 'letters only, after 0x');
  const [first, last] = [0xC0000000 + 1, 0xFFFFFFFE - 1];
  assert.deepEqual(liveIdsIn(`${first} ${last}`), [first, last], 'all of the range but its ends');
  const code = PAIRING_CODE.replace('12345', '54321');
  assert.deepEqual(liveIdsIn(`provision_${code}`), [code]);
  assert.deepEqual(liveIdsIn(`${id} and DSK ${code}`), [id, code]);

  for (const s of [`${first - 1}`, `${last + 1}`, `${id}000`, `0.${id}`, `1${id}`, `#${hex}`, `${hex}0`, `a${hex}`, 'deceased', 'effaced1x',
    `${code}0`, `1${code}`, code.slice(6), `uses: actions/checkout@${'ab'.repeat(5)}${id}${'cd'.repeat(10)} # v4`,
    `${HOME_IDS[0]} 0x${HOME_IDS[0].toString(16)} ${HOME_IDS[1]} provision_${PAIRING_CODE}`]) {
    assert.deepEqual(liveIdsIn(s), [], s);
  }
});

test('every home id and pairing code in the repository is a made-up one', () => {
  assert.ok(existsSync(join(ROOT, 'repository.yaml')), 'this is the whole repository');
  const read: string[] = [];
  const others: string[] = [];
  for (const file of filesUnder(ROOT)) {
    const name = relative(ROOT, file);
    read.push(name);
    const shown = name.replace(/\d{5}(?:-\d{5}){7}|\d{10}|[0-9a-f]{8}/gi, '(id)'); // a name can hold one too
    if (liveIdsIn(name).length > 0) others.push(shown);
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (liveIdsIn(line).length > 0) others.push(`${shown}:${i + 1}`);
    });
  }
  for (const name of ['README.md', 'zwave_tui/DOCS.md', '.github/workflows/ci.yml']) assert.ok(read.includes(name), `${name} was read`);
  assert.deepEqual(others, [], 'this can name a live network or device: use an example from the top of this test');
});
