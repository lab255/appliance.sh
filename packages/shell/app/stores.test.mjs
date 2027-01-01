// What the pages of one store find of another's, in a window of the built Aluminium, through all that is between it
// and src/desktop.ts:
//
//   node --test app/stores.test.mjs
//
// Only for CI's own computers, as it opens windows. What else a store keeps is tested in Aluminium, without one.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isHosted } from './ci.mjs';

if (!isHosted(process.env)) throw new Error('This opens windows. It is for CI.');
const A = '6f1f2f4e-1111-4111-8111-00000000000a';
const B = '6f1f2f4e-1111-4111-8111-00000000000b';
const PAGE = `<!doctype html><title>Keeps</title><script>
  aluminium.postMessage([document.cookie, localStorage.kept].filter(Boolean).join(' '));
  document.cookie = 'kept=1; max-age=3600';
  localStorage.kept = 'too';
</script>`;
const home = mkdtempSync(join(tmpdir(), 'appliance-stores-'));
const server = createServer((_, to) => to.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
before(() => once(server.listen(0, '127.0.0.1'), 'listening'));
after(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

/** A window that shows these, one after the other, and then removes those. */
async function shows(stores, remove = []) {
  const at = (path) => fileURLToPath(new URL(path, import.meta.url));
  const child = spawn(process.execPath, [at('../bin/window.mjs'), at('stores-app.mjs')], {
    env: {
      ...process.env,
      CFFIXED_USER_HOME: home,
      SITE: `http://127.0.0.1:${server.address().port}/`,
      STORES: stores.join(' '),
      REMOVE: remove.join(' '),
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
  return lines;
}

test('a page finds what its own store has, and nothing of another’s', async () => {
  const both = 'kept=1 too';
  assert.deepEqual(await shows(['shared', A, B, A, 'shared']), [
    'found shared nothing',
    `found ${A} nothing`,
    `found ${B} nothing`,
    `found ${A} ${both}`,
    `found shared ${both}`,
  ]);
  // The next time that it is opened.
  assert.deepEqual(await shows([B]), [`found ${B} ${both}`]);
  assert.deepEqual(await shows([], [A, 'shared']), [`removed ${A}`, 'removed shared']);
  assert.deepEqual(await shows([A, B, 'shared']), [`found ${A} nothing`, `found ${B} ${both}`, 'found shared nothing']);
});

test('a store that can’t be had is an error, and no other one in its place', async () => {
  const [said] = await shows(['x']);
  assert.match(said, /^failed x other /);
});
