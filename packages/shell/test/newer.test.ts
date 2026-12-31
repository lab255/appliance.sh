// Appliance looks once a day whether there is a newer version, and says no more
// about itself than its own. Whatever is answered, it only ever shows a number.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { Agent, createServer, request as plain, type Server, type ServerResponse } from 'node:http';
import type { request as ask } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import type { Build } from '../src/build.ts';
import { isNewer, look, newerVersion, versionIn } from '../src/newer.ts';

// The app that looks is only for macOS. Windows has no owner of a file to ask for.
const here = { skip: process.platform === 'win32' && 'the app that looks is for macOS' };
const DAY = 24 * 60 * 60_000;
let all: string;
let home: string;
let server: Server;
let asked: string[] = [];
let answer: (response: ServerResponse) => void;

before(async () => {
  all = await mkdtemp(join(tmpdir(), 'appliance-newer-'));
  server = createServer((message, response) => {
    const headers = message.rawHeaders.flatMap((each, i) => (i % 2 ? [] : `${each}: ${message.rawHeaders[i + 1]}`));
    asked.push([`${message.method} ${message.url}`, ...headers].join('\n'));
    answer(response);
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
});
after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(all, { recursive: true, force: true });
});
beforeEach(async () => {
  home = await mkdtemp(join(all, 'home-'));
  asked = [];
  answer = (response) => response.end('{"version":"1.77.0"}');
});

/** The website's address, but this test's own server behind it. */
const to: string[] = [];
const request = ((address: string, options: object, callback: () => void) => {
  to.push(address);
  const agent = new Agent({ keepAlive: false });
  agent.createConnection = () => connect((server.address() as AddressInfo).port, '127.0.0.1');
  return plain(address.replace('https:', 'http:'), { ...options, agent }, callback);
}) as unknown as typeof ask;
const file = () => join(home, '.appliance/shell-version.json');
const written = async () => JSON.parse(await readFile(file(), 'utf8'));
let time = 1_800_000_000_000;
const go = (after = 0) => look('1.76.0', { home, request, now: () => (time += after) });

/** Appliance Classic reads the same list, and the same file. */
const cases: {
  answers: { text: string; version: string | null }[];
  newer: { one: string; than: string; is: boolean }[];
  written: { text: string; says: { lookedAt: number; newest: string | null } | null }[];
} = JSON.parse(readFileSync(new URL('../../desktop/testdata/newer-version.json', import.meta.url), 'utf8'));

test('only three plain numbers are a version, and they are compared as numbers', () => {
  for (const { text, version } of cases.answers) assert.equal(versionIn(text), version, text);
  for (const { one, than, is } of cases.newer) assert.equal(isNewer(one, than), is, `${one} ${than}`);
});

test('what one desktop wrote down, the other goes by', here, async () => {
  answer = (response) => response.destroy();
  await mkdir(join(home, '.appliance'), { mode: 0o700 });
  for (const { text, says } of cases.written) {
    asked = [];
    await writeFile(file(), text);
    const now = says?.lookedAt ?? 1_800_000_000_000;
    await look('1.76.0', { home, request, now: () => now });
    assert.equal(asked.length, says ? 0 : 1, text);
    assert.deepEqual(await written(), { version: 1, ...(says ?? { lookedAt: now, newest: null }) }, text);
    // And it writes the same text.
    if (!says) continue;
    await look('1.76.0', { home, request, now: () => now + DAY });
    assert.equal(await readFile(file(), 'utf8'), text.replace(String(now), String(now + DAY)));
  }
});

test('it asks one address, and says only its own version', here, async () => {
  await go();
  assert.deepEqual([...new Set(to)], ['https://www.appliance.sh/desktop/version.json']);
  assert.deepEqual(asked, [
    'GET /desktop/version.json\nUser-Agent: Appliance/1.76.0\nHost: www.appliance.sh\nConnection: close',
  ]);
  assert.deepEqual(await written(), { version: 1, lookedAt: time, newest: '1.77.0' });
  assert.equal(statSync(file()).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(home, '.appliance')), ['shell-version.json']);
});

test('it asks once a day, also after a failure or a restart', here, async () => {
  answer = (response) => response.destroy();
  await go();
  assert.deepEqual(await written(), { version: 1, lookedAt: time, newest: null });
  await go(DAY - 1);
  assert.equal(asked.length, 1);
  answer = (response) => response.end('{"version":"1.77.0"}');
  await go(1);
  assert.equal(asked.length, 2);
  assert.equal((await written()).newest, '1.77.0');
  // What it knew stays when it can't be asked.
  answer = (response) => response.writeHead(500).end('{"version":"1.78.0"}');
  await go(DAY);
  assert.equal(asked.length, 3);
  assert.deepEqual(await written(), { version: 1, lookedAt: time, newest: '1.77.0' });
  // The clock was a year ahead once.
  await writeFile(file(), `{"version":1,"lookedAt":${time + 365 * DAY},"newest":null}\n`);
  await go();
  assert.equal(asked.length, 4);
  assert.equal((await written()).lookedAt, time);
});

test('the time is written down before it asks', here, async () => {
  let there: unknown;
  answer = (response) => void written().then((is) => ((there = is), response.end('{"version":"1.77.0"}')));
  await go();
  assert.deepEqual(there, { version: 1, lookedAt: time, newest: null });
});

test('no answer but the right one is kept, and no other address is asked', here, async () => {
  const version = '{"version":"1.77.0"}';
  const { port } = server.address() as AddressInfo;
  const answers: ((response: ServerResponse) => void)[] = [
    (response) => response.end('https://example.com'),
    (response) => response.end('{"version":"1.77.0","text":"Get it now"}'),
    (response) => response.end(version + ' '.repeat(1024)),
    (response) => response.writeHead(302, { Location: `http://127.0.0.1:${port}/other` }).end(version),
    (response) => response.writeHead(404).end(version),
    (response) => response.writeHead(204).end(),
    // It says that more is to come, and then ends.
    (response) => (response.writeHead(200, { 'Content-Length': 100 }).write(version), response.destroy()),
  ];
  for (const each of answers) {
    answer = each;
    asked = [];
    await go(DAY);
    assert.equal(asked.length, 1, String(each));
    assert.equal((await written()).newest, null, String(each));
  }
});

test('it does not ask where the time can’t be written down', here, async () => {
  const folder = join(home, '.appliance');
  await mkdir(folder);
  await chmod(folder, 0o777);
  await go();
  assert.equal(asked.length, 0);
  assert.ok(!existsSync(file()));
  // The folder itself can be in another place.
  await rm(folder, { recursive: true });
  await mkdir(join(home, 'elsewhere'), { mode: 0o700 });
  await symlink(join(home, 'elsewhere'), folder);
  await go();
  assert.equal(asked.length, 1);
});

test('a file that it did not write counts for nothing, and another is never written to', here, async () => {
  await mkdir(join(home, '.appliance'), { mode: 0o700 });
  const other = join(home, 'other');
  const good = `{"version":1,"lookedAt":${time},"newest":"1.99.0"}\n`;
  await writeFile(other, good);
  await symlink(other, file());
  await go();
  assert.equal(asked.length, 1);
  assert.equal(await readFile(other, 'utf8'), good);
  assert.ok(statSync(file()).isFile() && (await written()).newest === '1.77.0');
  for (const no of [good.slice(0, -2), good.replace('1.99.0', '1.99.0-x'), `${good} `, good + ' '.repeat(2000), '{}']) {
    asked = [];
    await writeFile(file(), no);
    await go();
    assert.equal(asked.length, 1, no);
  }
});

test('it is shown only in the app with both desktops, and only if it is newer', here, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: time });
  const app = (version: string, both = true): Build => ({
    packaged: true,
    changeable: 'never',
    both,
    release: { name: 'Appliance', version },
  });
  await go();
  assert.equal(newerVersion(home, app('1.76.0', false)), null);
  assert.equal(newerVersion(home, { packaged: false, changeable: 'always', both: false }), null);
  assert.equal(newerVersion(home, app('1.76.0')), '1.77.0');
  assert.equal(newerVersion(home, app('1.77.0')), null, 'after the update');
  assert.equal(newerVersion(home, app('1.78.0')), null);
  // A window looks at the file again once a minute.
  answer = (response) => response.end('{"version":"1.79.0"}');
  await go(DAY);
  assert.equal(newerVersion(home, app('1.78.0')), null);
  t.mock.timers.tick(60_000);
  assert.equal(newerVersion(home, app('1.78.0')), '1.79.0');
  assert.equal(newerVersion(join(home, 'another'), app('1.78.0')), null);
});

test('it goes on when the app is moved or replaced while it is open', here, async () => {
  const build = (version: string) => JSON.stringify({ both: true, changeable: false, name: 'Appliance', version });
  const app = join(home, 'Fixture.app');
  const shell = join(app, 'Contents/Resources/shell');
  const put = async (version: string) => {
    await mkdir(join(shell, 'src'), { recursive: true });
    await writeFile(join(shell, 'build.json'), build(version));
    for (const name of ['newer.ts', 'build.ts'])
      await copyFile(join(import.meta.dirname, '../src', name), join(shell, 'src', name));
  };
  await put('1.76.0');
  await writeFile(join(home, 'package.json'), '{"type":"module"}');
  await go();
  const script = `
    import { mock } from 'node:test';
    import { renameSync, writeFileSync } from 'node:fs';
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
    const [app, file, build] = process.argv.slice(1);
    const { newerVersion, onNewerVersion } = await import(app + '/Contents/Resources/shell/src/newer.ts');
    const said = [newerVersion()];
    onNewerVersion(() => said.push(newerVersion()));
    const found = (newest) => writeFileSync(file, '{"version":1,"lookedAt":1,"newest":"' + newest + '"}\\n');
    renameSync(app, app + '.moved');
    found('1.78.0');
    mock.timers.tick(60_000);
    writeFileSync(build, ${JSON.stringify(build('9.0.0'))});
    found('1.79.0');
    mock.timers.tick(60_000);
    console.log(said.join(' '));`;
  const moved = join(home, 'Fixture.app.moved/Contents/Resources/shell/build.json');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.APPLIANCE_SHELL_ROOT;
  const args = ['--input-type=module', '-e', script, app, file(), moved];
  const { stdout } = await promisify(execFile)(process.execPath, args, { env });
  assert.equal(stdout, '1.77.0 1.78.0 1.79.0\n');
});
