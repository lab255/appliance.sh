// What the system makes of the page of a project's server in a Mac app that
// scripts/package.mjs made, which is at [::1]: see src/desktop-pages.ts.
//
//   APP=<Appliance.app> node --test app/previews.test.mjs
//
// The app's own Info.plist decides what it may load, and none of the tests of the
// sources has that. This needs nothing of this package, and opens no window.

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const { APP: app } = process.env;
if (!app) throw new Error('Which app? APP=<Appliance.app>');
const made = mkdtempSync(join(tmpdir(), 'appliance-previews-'));
const loads = join(made, 'Loads.app/Contents/MacOS/loads');
/** All that it asked for, with the cookies it gave. */
const heard = [];
/** Every way to set a cookie: for the one that says it, and for all that could be made to get it. */
const DOMAINS = ['', 'localhost', '.localhost', 'appliance.localhost', '127.0.0.1', '::1', '[::1]'];
const cookies = DOMAINS.map((domain, n) => `${n}=1; path=/${domain && `; domain=${domain}`}`);
const servers = ['::1', '127.0.0.1'].map((address) => ({
  address,
  server: createServer((from, to) => {
    heard.push({ host: from.headers.host, path: from.url, cookie: from.headers.cookie ?? '' });
    if (from.url === '/sets')
      to.setHeader(
        'set-cookie',
        cookies.map((cookie) => `server${cookie}`)
      );
    const script = cookies.map((cookie) => `document.cookie = ${JSON.stringify(`script${cookie}`)}`).join(';');
    to.setHeader('content-type', 'text/html').end(from.url === '/sets' ? `<script>${script}</script>` : '<p>Here');
  }),
}));
const port = (address) => servers.find((each) => each.address === address).server.address().port;
const load = async (...urls) =>
  (await promisify(execFile)(loads, urls, { timeout: 120_000 })).stdout.trim().split('\n');

before(async () => {
  // In an app that has the same Info.plist, so that the same is allowed.
  mkdirSync(join(loads, '..'), { recursive: true });
  copyFileSync(join(app, 'Contents/Info.plist'), join(loads, '../../Info.plist'));
  execFileSync('swiftc', [fileURLToPath(new URL('loads.swift', import.meta.url)), '-o', loads]);
  for (const { address, server } of servers) await once(server.listen(0, address), 'listening');
});
after(() => {
  for (const { server } of servers) server.close();
  rmSync(made, { recursive: true, force: true });
});

test('the pages of projects and of installed apps load, and no plain page of the web does', async () => {
  const refused = 'NSURLErrorDomain -1022';
  const all = {
    [`http://[::1]:${port('::1')}/`]: 'loaded',
    [`http://127.0.0.1:${port('127.0.0.1')}/`]: 'loaded',
    // Refused before anything is asked of the network.
    'http://example.com/': refused,
    'http://localhost.example.com/': refused,
  };
  const said = await load(...Object.keys(all));
  assert.deepEqual(Object.fromEntries(Object.keys(all).map((url, n) => [url, said[n]])), all);
});

test('no installed app gets a cookie of a project, nor a project one of an app', async () => {
  const [project, app, named] = [
    `http://[::1]:${port('::1')}`,
    `http://127.0.0.1:${port('127.0.0.1')}`,
    // macOS 26 is the first to know this name. An older one never gets to the server.
    `http://notes.appliance.localhost:${port('127.0.0.1')}`,
  ];
  const got = (url) => heard.filter(({ host, path }) => `http://${host}${path}` === url).map(({ cookie }) => cookie);
  await load(`${project}/sets`, `${app}/one`, `${named}/one`, `${project}/one`);
  assert.deepEqual([...got(`${app}/one`), ...new Set(got(`${named}/one`))].filter(Boolean), []);
  assert.equal(got(`${app}/one`).length, 1);
  assert.match(got(`${project}/one`)[0], /server0=1.*|script0=1/, 'it did set some');

  await load(`${app}/sets`, `${named}/sets`, `${project}/two`, `${app}/two`, `${named}/two`);
  assert.deepEqual(got(`${project}/two`), ['']);
  assert.match(got(`${app}/two`)[0], /server0=1/, 'it did set some');
  if (parseInt(release()) >= 25) assert.match(got(`${named}/two`)[0] ?? 'never there', /server0=1/, 'and so did this');
});
