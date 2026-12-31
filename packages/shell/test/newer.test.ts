// Appliance looks once a day whether there is a newer version, and says no more
// about itself than its own. Whatever is answered, it only ever shows a number.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { Agent, createServer, request as plain, type Server, type ServerResponse } from 'node:http';
import type { request as ask } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Build } from '../src/build.ts';
import { isNewer, later, look, lookNow, newerVersion, versionIn } from '../src/newer.ts';

// The app that looks is only for macOS. Windows has no owner of a file to ask for.
const here = { skip: process.platform === 'win32' && 'the app that looks is for macOS' };
const DAY = 24 * 60 * 60_000;
const HOUR = DAY / 24;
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
/** Long ago, so that a window, which goes by the real clock, never takes it for one that was wrong. */
let time = Date.now() - 1000 * DAY;
const go = (after = 0) => {
  const at = (time += after);
  return look('1.76.0', { home, request, now: () => at });
};
/** A person asks for it, `after` that long. It takes 20 ms. */
const press = (after = 0) => {
  const at = (time += after);
  let begun = false;
  const now = () => (begun ? at + 20 : ((begun = true), at));
  return look('1.76.0', { home, request, now, asked: true });
};
const app = (version: string, both = true): Build => ({
  packaged: true,
  changeable: 'never',
  both,
  release: { name: 'Appliance', version },
});
/** What a window of 1.76.0 has to say. */
const known = () => newerVersion(home, app('1.76.0'));
/** Another program writes this down. */
const theirs = (newest: string | null, after = 0) =>
  writeFileSync(file(), `${JSON.stringify({ version: 1, lookedAt: time + after, newest })}\n`, { mode: 0o600 });
/** Nothing can be written down until that is called. */
const taken = async () => {
  const made = `${file()}.${process.pid}`;
  await mkdir(join(made, 'in'), { recursive: true });
  return () => rm(made, { recursive: true });
};
const offline = (response: ServerResponse) => void response.destroy();

type Known = { lookedAt: number; newest: string | null };
/** Appliance Classic reads the same list, and the same file. */
const cases: {
  answers: { text: string; version: string | null }[];
  newer: { one: string; than: string; is: boolean }[];
  later: { about: string; file: Known | null; look: Known; now: number; is: string }[];
  written: { text: string; says: { lookedAt: number; newest: string | null } | null }[];
} = JSON.parse(readFileSync(new URL('../../desktop/testdata/newer-version.json', import.meta.url), 'utf8'));

test('only three plain numbers are a version, they are compared as numbers, and the later look counts', () => {
  for (const { text, version } of cases.answers) assert.equal(versionIn(text), version, text);
  for (const { one, than, is } of cases.newer) assert.equal(isNewer(one, than), is, `${one} ${than}`);
  for (const { about, file, look, now, is } of cases.later) assert.equal(later(file, look, now).newest, is, about);
});

test('what one desktop wrote down, the other goes by', here, async () => {
  answer = (response) => response.destroy();
  for (const { text, says } of cases.written) {
    home = await mkdtemp(join(all, 'home-'));
    await mkdir(join(home, '.appliance'), { mode: 0o700 });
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

test('a person who asks gets a look now, which is that day’s', here, async () => {
  assert.equal(await go(), true);
  assert.equal(await go(HOUR), false);
  assert.equal(await press(HOUR), true);
  assert.equal(asked.length, 2);
  assert.equal(asked[0], asked[1], 'the same request');
  assert.deepEqual(await written(), { version: 1, lookedAt: time, newest: '1.77.0' });
  await go(DAY - 1);
  assert.equal(asked.length, 2);
  await go(1);
  assert.equal(asked.length, 3);
  // Without an answer nobody knows, and what was known stays. It does not count as that day's.
  answer = offline;
  assert.equal(await press(HOUR), false);
  assert.equal(known(), '1.77.0');
  assert.equal((await written()).newest, '1.77.0');
  await go(DAY - HOUR);
  assert.equal(asked.length, 5);
});

test('presses in one program are one look, and the next one is another', here, async () => {
  let reply = () => {};
  answer = (response) => void (reply = () => void response.end('{"version":"1.78.0"}'));
  const now = () => lookNow(home, app('1.76.0'), request);
  const looks = [now(), now()];
  while (!asked.length) await wait(5);
  looks.push(now());
  reply();
  assert.deepEqual(await Promise.all(looks), [true, true, true]);
  assert.equal(asked.length, 1);
  assert.equal(known(), '1.78.0');
  answer = offline;
  assert.equal(await now(), false);
  assert.equal(asked.length, 2);
});

test('the answer to the later look counts, higher or lower', here, async () => {
  await go();
  // It was a wrong number, and is taken back: by a press here, and by a look of another program.
  answer = (response) => response.end('{"version":"9.0.0"}');
  await press(HOUR);
  assert.equal(known(), '9.0.0');
  answer = (response) => response.end('{"version":"1.77.0"}');
  await press(HOUR);
  assert.deepEqual([(await written()).newest, known()], ['1.77.0', '1.77.0']);
  theirs('9.0.0', 1);
  assert.equal(known(), '9.0.0');
  theirs('1.76.0', 2);
  assert.equal(known(), null);
  // One that fails changes nothing, and leaves nothing behind.
  theirs('1.78.0', 3);
  const before = await readFile(file(), 'utf8');
  answer = offline;
  assert.equal(await press(HOUR), false);
  assert.deepEqual([await readFile(file(), 'utf8'), known()], [before, '1.78.0']);
});

test('a slow answer does not take the place of a later one', here, async () => {
  await go();
  for (const [slow, its] of [
    ['1.80.0', '1.79.0'],
    ['1.78.0', '1.79.1'],
  ]) {
    answer = (response) => (theirs(its!, 10), response.end(`{"version":"${slow}"}`));
    assert.equal(await press(HOUR), true);
    assert.deepEqual([await written(), known()], [{ version: 1, lookedAt: time + 10, newest: its }, its]);
  }
  // Also where the later one was read, and then it is gone.
  answer = (response) => {
    theirs('1.81.0', 10);
    assert.equal(known(), '1.81.0');
    rmSync(file());
    response.end('{"version":"1.80.0"}');
  };
  await press(HOUR);
  assert.deepEqual([existsSync(file()), known()], [false, '1.81.0']);
  // And where only this look has read it.
  answer = (response) => (theirs('1.82.0', 10), response.end('{"version":"1.81.0"}'));
  await press(HOUR);
  rmSync(file());
  assert.equal(known(), '1.82.0');
});

/** Who is root can read everything. */
const locks = { skip: here.skip || (process.getuid?.() === 0 && 'root can read it') };

test('a file that can’t be read is not written over, and counts again once it can', locks, async () => {
  await mkdir(join(home, '.appliance'), { mode: 0o700 });
  theirs('1.80.0');
  await chmod(file(), 0);
  // The day's look does not go on without it. A person's does.
  await go(DAY);
  assert.equal(asked.length, 0);
  assert.equal(await press(), true);
  assert.equal(known(), '1.77.0');
  await chmod(file(), 0o600);
  assert.equal((await written()).newest, '1.80.0');
  // That was before this look, and what is after it is not.
  assert.equal(known(), '1.77.0');
  theirs('1.80.0', 1);
  assert.equal(known(), '1.80.0');
  // What was read before is still known.
  await chmod(file(), 0);
  assert.equal(known(), '1.80.0');
  await chmod(file(), 0o600);
});

test('what is read counts from the first time', locks, async () => {
  await go();
  theirs('1.80.0', 1);
  // The day's look sees that there was one, and says nothing else.
  assert.equal(await go(HOUR), false);
  await chmod(file(), 0);
  assert.equal(known(), '1.80.0');
  await chmod(file(), 0o600);
});

test('what can’t be written down is known here, and is written down the next time', here, async () => {
  await go();
  const free = await taken();
  answer = (response) => response.end('{"version":"1.78.0"}');
  assert.equal(await press(HOUR), true);
  assert.equal((await written()).newest, '1.77.0');
  for (let n = 0; n < 2; n++) assert.equal(known(), '1.78.0');
  await free();
  // By the look of the day, also if that has no answer.
  answer = offline;
  await go(DAY);
  assert.deepEqual(await written(), { version: 1, lookedAt: time, newest: '1.78.0' });
  assert.equal(known(), '1.78.0');
});

test('a checkout and Preview do not look, whoever asks', here, async () => {
  const release = { name: 'Appliance Preview', version: '1.76.0' };
  for (const its of [{ both: false }, { both: false, release }, { both: true }])
    assert.equal(await lookNow(home, { packaged: false, changeable: 'always', ...its }, request), false);
  assert.equal(asked.length, 0);
  assert.ok(!existsSync(join(home, '.appliance')));
});

test('a window that reads the file while another program waits for the answer has it, too', here, async () => {
  await go();
  // The launcher looks, and opens the window. Both the time before and the answer have the time of that look.
  for (const [before, its, says] of [
    [null, '1.80.0', '1.80.0'],
    ['1.80.0', '1.76.0', null],
  ] as const) {
    theirs(before, DAY);
    assert.equal(known(), before);
    theirs(its, DAY);
    assert.equal(known(), says);
    time += DAY;
  }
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

test('it is shown only in the app with both desktops, and only if it is newer', here, async () => {
  await go();
  assert.equal(newerVersion(home, app('1.76.0', false)), null);
  assert.equal(newerVersion(home, { packaged: false, changeable: 'always', both: false }), null);
  assert.equal(newerVersion(home, app('1.76.0')), '1.77.0');
  assert.equal(newerVersion(home, app('1.77.0')), null, 'after the update');
  assert.equal(newerVersion(home, app('1.78.0')), null);
  answer = (response) => response.end('{"version":"1.79.0"}');
  await go(DAY);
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
    import { chmodSync, renameSync, writeFileSync } from 'node:fs';
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
    const [app, file, build] = process.argv.slice(1);
    const { newerVersion, onNewerVersion } = await import(app + '/Contents/Resources/shell/src/newer.ts');
    const said = [newerVersion()];
    onNewerVersion(() => said.push(newerVersion()));
    let at = Date.now();
    const found = (newest) => writeFileSync(file, '{"version":1,"lookedAt":' + ++at + ',"newest":"' + newest + '"}\\n');
    renameSync(app, app + '.moved');
    found('1.78.0');
    mock.timers.tick(60_000);
    writeFileSync(build, ${JSON.stringify(build('9.0.0'))});
    found('1.79.0');
    mock.timers.tick(60_000);
    // What is known stays when it can't be read.
    chmodSync(file, 0);
    mock.timers.tick(60_000);
    // It is taken back.
    chmodSync(file, 0o600);
    found('1.76.0');
    mock.timers.tick(60_000);
    console.log(said.join(' '));`;
  const moved = join(home, 'Fixture.app.moved/Contents/Resources/shell/build.json');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.APPLIANCE_SHELL_ROOT;
  const args = ['--input-type=module', '-e', script, app, file(), moved];
  const { stdout } = await promisify(execFile)(process.execPath, args, { env });
  assert.equal(stdout, '1.77.0 1.78.0 1.79.0 1.79.0 \n');
});
