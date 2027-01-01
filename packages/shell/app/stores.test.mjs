// What the pages of one store find of another's at the same address, in a window of a Mac app that
// scripts/package.mjs made: its own Node, its own Aluminium and its own Info.plist, and macOS keeps the stores as
// those of that app.
//
//   APP=<Appliance.app> node --test app/stores.test.mjs
//
// It needs nothing of this package, so it also runs where the app was not made: on an older macOS. Only for CI's own computers, as it opens windows. What else a store keeps is tested in Aluminium, without one.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isHosted } from './ci.mjs';

const { APP: app } = process.env;
if (!app) throw new Error('Which app? APP=<Appliance.app>');
if (!isHosted(process.env)) throw new Error('This opens windows. It is for CI.');
const A = '6f1f2f4e-1111-4111-8111-00000000000a';
const B = '6f1f2f4e-1111-4111-8111-00000000000b';
const PAGE = `<!doctype html><title>Keeps</title><script>
  aluminium.postMessage([document.cookie, localStorage.kept].filter(Boolean).join(' '));
  document.cookie = 'kept=1; max-age=3600';
  localStorage.kept = 'too';
</script>`;
const read = (command, ...args) => execFileSync(command, args, { encoding: 'utf8' }).trim();
const node = read('plutil', '-extract', 'ApplianceNode', 'raw', join(app, 'Contents/Info.plist'));
const home = mkdtempSync(join(tmpdir(), 'appliance-stores-'));
const server = createServer((_, to) => to.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
before(() => once(server.listen(0, '127.0.0.1'), 'listening'));
after(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

/** A window that shows these, one after the other, and then removes those. `stays`: for how long before that. */
async function shows(stores, { remove = [], stays = 0 } = {}) {
  const inside = (path) => join(app, 'Contents', path);
  const shown = fileURLToPath(new URL('stores-app.mjs', import.meta.url));
  const child = spawn(inside(`MacOS/${node}`), [inside('Resources/shell/bin/window.mjs'), shown], {
    env: {
      ...process.env,
      CFFIXED_USER_HOME: home,
      SITE: `http://127.0.0.1:${server.address().port}/`,
      STORES: stores.join(' '),
      REMOVE: remove.join(' '),
      STAYS: String(stays),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  let [said, wrong] = ['', ''];
  child.stdout.setEncoding('utf8').on('data', (text) => (said += text));
  child.stderr.setEncoding('utf8').on('data', (text) => (wrong += text));
  await once(child, 'close');
  const lines = said.trim().split('\n');
  assert.equal(lines.shift(), 'stores true', `${said}\n${wrong}`);
  assert.equal(lines.length, stores.length + remove.length, `${said}\n${wrong}`);
  return lines;
}

test('a page finds what its own store has, and nothing of another’s', async (t) => {
  t.diagnostic(`on macOS ${read('sw_vers', '-productVersion')}`);
  const both = 'kept=1 too';
  // WebKit writes a cookie some seconds after it was set.
  assert.deepEqual(await shows(['shared', A, B, A, 'shared'], { stays: 10_000 }), [
    'found shared nothing',
    `found ${A} nothing`,
    `found ${B} nothing`,
    `found ${A} ${both}`,
    `found shared ${both}`,
  ]);
  // The next time that it is opened.
  assert.deepEqual(await shows([B]), [`found ${B} ${both}`]);
  assert.deepEqual(await shows([], { remove: [A, 'shared'] }), [`removed ${A}`, 'removed shared']);
  assert.deepEqual(await shows([A, B, 'shared']), [`found ${A} nothing`, `found ${B} ${both}`, 'found shared nothing']);
});

test('a store that can’t be had is an error, and no other one in its place', async () => {
  const [said] = await shows(['x']);
  assert.match(said, /^failed x other /);
});
