// What windows-open-app.mjs does to a computer that has something of a person,
// or that does not say what it has. All programs that it runs are stand-ins.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ID = '0a1b2c3d';
const DISTRO = `appliance-vm-ci-apps-${ID}`;
const SERVICE = `sh.appliance.ci-apps-${ID}`;
const KEYS = '\r\nCurrently stored credentials:\r\n\r\n    Target: LegacyGeneric:target=git:https://example.test\r\n';
const script = fileURLToPath(new URL('windows-open-app.mjs', import.meta.url));
const asWindows = `data:text/javascript,Object.defineProperty(process, 'platform', { value: 'win32' })`;
// The stand-ins are shell scripts.
const options = { skip: process.platform === 'win32' };
const utf16 = (text) => Buffer.from(text, 'utf16le');
let folder;
let work;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'windows-open-app-test-'));
  work = join(folder, 'work');
  mkdirSync(work);
  writeFileSync(join(folder, 'id'), ID);
  writeFileSync(join(folder, 'page'), 'A page');
  standIn('wsl.exe', utf16('docker-desktop\r\n'));
  standIn('cmdkey.exe', KEYS);
  standIn('engine');
  standIn('appliance-credhelper.exe');
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** It notes how it is called, says this, and ends with `code`, or fails at one kind of call. */
function standIn(name, says = '', { code = 0, failsAt } = {}) {
  const file = join(folder, name);
  writeFileSync(`${file}.says`, says);
  const fails = failsAt ? `case "$*" in *"${failsAt}"*) exit 1;; esac` : '';
  writeFileSync(
    file,
    `#!/bin/sh\necho "${name} $*" >> '${folder}/calls'\n${fails}\ncat '${file}.says'\nexit ${code}\n`
  );
  chmodSync(file, 0o755);
}

function run() {
  const env = { ...process.env, PATH: `${folder}${delimiter}${process.env.PATH}`, HOME: folder, RUNNER_TEMP: work };
  const args = ['--import', asWindows, script, join(folder, 'engine'), folder];
  const { status, stderr } = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 30_000 });
  const calls = existsSync(join(folder, 'calls')) ? readFileSync(join(folder, 'calls'), 'utf8').trim().split('\n') : [];
  /** All but the questions of what is there. */
  return { status, stderr, calls: calls.filter((call) => !/^(wsl|cmdkey)\.exe /.test(call)) };
}

function assertNothingMade({ status, stderr, calls }, reason) {
  assert.match(stderr, reason);
  assert.equal(status, 2);
  assert.deepEqual(calls, []);
  assert.deepEqual(readdirSync(work), []);
}

const none =
  'Windows Subsystem for Linux has no installed distributions.\r\nYou can resolve this by installing one.\r\n';
for (const [what, says, wsl, reason] of [
  ['a distro of that name, in UTF-8', `Ubuntu\r\n${DISTRO}\r\n`, {}, /There is a distro/],
  ['a distro of that name, in UTF-16', utf16(`Ubuntu\r\n${DISTRO}\r\n`), {}, /There is a distro/],
  ['a list of distros that failed', '', { code: 1 }, /ended with 1/],
  ['a list of distros that failed after the first', utf16('Ubuntu\r\n'), { code: 1 }, /ended with 1/],
  ['a message in place of distros', utf16('WSL must be updated.\r\n'), {}, /not understood/],
  ['distros in another encoding', Buffer.from([0xff, 0x41, 0x0d, 0x0a]), {}, /not valid/],
]) {
  test(`stops before it makes anything: ${what}`, options, () => {
    standIn('wsl.exe', says, wsl);
    assertNothingMade(run(), reason);
  });
}

for (const [what, says, cmdkey, reason] of [
  ['keys of that name', `${KEYS}    Target: LegacyGeneric:target=cluster:x.${SERVICE}\r\n`, {}, /or keys with/],
  ['a list of keys that failed', '', { code: 1 }, /ended with 1/],
  ['a list of keys that failed after the first', KEYS, { code: 1 }, /ended with 1/],
  ['no answer about keys', '', {}, /not understood/],
]) {
  test(`stops before it makes anything: ${what}`, options, () => {
    standIn('cmdkey.exe', says, cmdkey);
    assertNothingMade(run(), reason);
  });
}

test('stops before it makes anything: a program that is not there', options, () => {
  chmodSync(join(folder, 'cmdkey.exe'), 0o644);
  assertNothingMade(run(), /cmdkey\.exe/);
});

/** They only read. */
const asked = [`engine runtime status ci-apps-${ID} ci-page`, `engine shell ci-apps-${ID} --root`];
const deleted = {
  vm: [`engine stop ci-apps-${ID}`, `engine delete ci-apps-${ID}`],
  keys: ['key', 'anchor'].map((key) => `appliance-credhelper.exe cluster delete --profile ci-${key}-${ID}`),
};
for (const [failsAt, expected] of [
  ['builder package', []],
  ['runtime install', deleted.keys],
  ['runtime open', [...asked, ...deleted.vm, ...deleted.keys]],
]) {
  test(`deletes only what it made if it fails at \`${failsAt}\``, options, () => {
    standIn('appliance.exe', '', { failsAt });
    const { status, stderr, calls } = run();
    assert.equal(status, 1);
    assert.match(stderr, new RegExp(`exit code of .*${failsAt}`));
    assert.deepEqual(
      calls.filter((call) => !call.startsWith('appliance.exe ')).map((call) => call.split(' -- ')[0]),
      expected
    );
    assert.deepEqual(readdirSync(work), []);
  });
}

for (const [what, wsl, keys] of [
  ['nothing, in UTF-16', '', '\r\nCurrently stored credentials:\r\n\r\n* NONE *\r\n'],
  ['nothing, in UTF-8 and with an error', none, '\r\nAktuell gespeicherte Anmeldeinformationen:\r\n\r\n* KEINE *\r\n'],
]) {
  test(`starts on a computer that has ${what}`, options, () => {
    standIn('wsl.exe', wsl, { code: wsl ? 1 : 0 });
    standIn('cmdkey.exe', keys);
    standIn('appliance.exe', '', { failsAt: 'builder package' });
    const { status, calls } = run();
    assert.equal(status, 1);
    assert.match(calls.join('\n'), /^appliance\.exe builder package/);
  });
}

test('a build is for one run', options, () => {
  standIn('appliance.exe', '', { failsAt: 'builder package' });
  assert.equal(run().status, 1);
  rmSync(join(folder, 'calls'));
  assertNothingMade(run(), /used by another run already/);
});
