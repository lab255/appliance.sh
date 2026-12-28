// Runs the two commands for the owner's key, with a stand-in for `gh`, and signs and
// checks a list with that key as a release does. Sends nothing to GitHub.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { isSigned } from '../../packages/cli/scripts/install-manifest.mjs';
import { command } from './fake-release.mjs';
import { PARTS, createManifest } from './release-manifest.mjs';

const CHECK = join(import.meta.dirname, 'check-install-key.sh');

describe('the key of the owner', { skip: process.platform === 'win32' }, () => {
  let root;
  let home;
  let sent;
  let number = 0;
  let last;

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'create-install-key-'));
    writeFileSync(
      join(root, 'gh'),
      `#!/bin/sh
       echo "$*" >> "$TEST_SENT/arguments"
       case "$1 $2" in
         'api repos/lab255/appliance.sh/environments/install-signing/deployment-branch-policies')
           if [ -z "$TEST_RULES" ]; then exit 1; fi
           printf '%s\\n' "$TEST_RULES" ;;
         'secret list')
           if [ "$TEST_NAMES" = error ]; then exit 1; fi
           printf '%s\\n' "$TEST_NAMES"
           if [ -e "$TEST_SENT/taken" ]; then echo APPLIANCE_INSTALL_SIGNING_KEY; fi ;;
         'secret set')
           cat > "$TEST_SENT/secret"
           case $TEST_SET in
             works) touch "$TEST_SENT/taken" ;;
             fails) exit 1 ;;
             # Stopped with Ctrl+C after GitHub has it, or before.
             taken) touch "$TEST_SENT/taken"; touch "$TEST_SENT/waiting"; exec sleep 20 ;;
             waits) touch "$TEST_SENT/waiting"; exec sleep 20 ;;
           esac ;;
         *) exit 9 ;;
       esac`,
      { mode: 0o755 }
    );
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  // Without this, a test that fails would leave the command waiting for an answer,
  // and the whole run with it.
  afterEach(() => last?.stdin.end());
  beforeEach(() => {
    home = join(root, `home ${++number}`);
    sent = join(root, `sent ${number}`);
    mkdirSync(home);
    mkdirSync(sent);
  });

  /** Starts the command. `until` waits for a text, and `end` for the end. */
  function start({ rules = 'tag v*', names = 'ANOTHER_SECRET', set = 'works', options = [] } = {}) {
    const child = spawn('sh', [...options, join(import.meta.dirname, 'create-install-key.sh')], {
      cwd: home,
      detached: true,
      env: {
        ...{ HOME: home, TMPDIR: home, PATH: `${root}:/usr/bin:/bin` },
        ...{ TEST_SENT: sent, TEST_RULES: rules, TEST_NAMES: names, TEST_SET: set },
      },
    });
    last = child;
    const state = { output: '', child };
    child.stdout.on('data', (data) => (state.output += data));
    child.stderr.on('data', (data) => (state.output += data));
    child.stdin.on('error', () => {});
    const closed = new Promise((resolve) => child.on('close', resolve));
    const poll = async (done, what) => {
      for (let left = 400; !done(); left--) {
        assert(left > 0 && child.exitCode === null, `${what}: ${state.output}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    state.until = (text) => poll(() => state.output.includes(text), text);
    state.whileSending = () => poll(() => existsSync(join(sent, 'waiting')), 'waiting');
    state.answer = (text) => child.stdin.write(`${text}\n`);
    state.stop = (signal) => process.kill(-child.pid, signal);
    state.end = async () => {
      child.stdin.end();
      state.code = await closed;
      // The private key is not left anywhere, and was never shown.
      assert.deepEqual(readdirSync(home), []);
      if (existsSync(join(sent, 'secret'))) {
        showsNoPrivateKey(state.output);
        showsNoPrivateKey(readFileSync(join(sent, 'arguments'), 'utf8'));
      }
      return state;
    };
    return state;
  }

  const keyFile = () => {
    const [folder] = readdirSync(home);
    return join(home, folder, 'install-signing-key.pem');
  };
  const secret = () => readFileSync(join(sent, 'secret'), 'utf8');
  /** The file also contains the public key, so this looks for the secret number. */
  function showsNoPrivateKey(text) {
    assert(!text.includes('PRIVATE'), text);
    const number = Buffer.from(createPrivateKey(secret()).export({ format: 'jwk' }).d, 'base64url');
    const forms = [secret().split('\n')[1], number.toString('hex')];
    // In base64 it looks different at each of three places.
    for (const from of [0, 1, 2]) forms.push(number.subarray(from, from + 27).toString('base64'));
    for (const form of forms) assert(!text.includes(form), 'The private key was shown.');
  }

  it('sends the key to GitHub, and removes the file when the copy is in the vault', async () => {
    const run = start();
    await run.until('Type "saved"');
    const file = keyFile();
    assert(run.output.includes(`Only you can read this file:\n${file}\n`), run.output);
    assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, 'utf8'), secret());
    assert.match(
      readFileSync(join(sent, 'arguments'), 'utf8'),
      /secret set APPLIANCE_INSTALL_SIGNING_KEY --repo lab255\/appliance\.sh --env install-signing\n$/
    );

    // Any other answer keeps the file.
    run.answer('no');
    run.answer('');
    await run.until('removed: \nType "saved" when the copy is in your vault. Then the file is removed: \nType');
    assert(existsSync(file));

    // The check of the copy.
    const copy = join(sent, 'copy');
    writeFileSync(copy, readFileSync(file, 'utf8').trim());
    const checked = command('sh', [CHECK, copy]);
    assert.match(checked, /^[0-9a-f]{64}\n$/);
    assert(run.output.includes(`\nFingerprint:\n${checked}`));
    // Through a pipe, as in the docs. Node itself gives a program a socket, which
    // Linux does not open again as /dev/stdin.
    const piped = command('sh', ['-c', 'cat "$1" | sh "$2" /dev/stdin', 'sh', copy, CHECK]);
    assert.equal(piped, checked);

    const [, publicKey] = /to be committed:\n([A-Za-z0-9+/=]{124})\n/.exec(run.output);
    const fingerprint = command('openssl', ['dgst', '-sha256', '-r'], { input: Buffer.from(publicKey, 'base64') });
    assert.equal(checked.trim(), fingerprint.slice(0, 64));

    run.answer('saved');
    const { code, output } = await run.end();
    assert.equal(code, 0, output);
    assert.match(output, /was removed from this computer\.\n$/);

    // As in sign-install-list.yml.
    const list = createManifest('cli', '9.8.7', (name) => Buffer.from(name), PARTS.cli);
    const folder = mkdtempSync(join(root, 'sign-'));
    writeFileSync(join(folder, 'list'), list);
    writeFileSync(join(folder, 'key.pem'), `${secret()}\n`);
    command('openssl', ['dgst', '-sha256', '-sign', 'key.pem', '-out', 'list.sig', 'list'], { cwd: folder });
    assert(isSigned(list, readFileSync(join(folder, 'list.sig')), [publicKey]));
  });

  it('would notice a private key', async () => {
    const run = start();
    run.answer('saved');
    await run.end();
    const number = Buffer.from(createPrivateKey(secret()).export({ format: 'jwk' }).d, 'base64url');
    for (const text of [secret(), number.toString('hex'), secret().replaceAll(/-----.*-----|\n/g, '')]) {
      assert.throws(() => showsNoPrivateKey(`before ${text} after`));
    }
  });

  it('shows no private key with `sh -x`', async () => {
    const run = start({ options: ['-x'] });
    run.answer('saved');
    assert.equal((await run.end()).code, 0);
  });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    it(`removes the file after ${signal}, and says whether GitHub has the key`, async () => {
      for (const [set, message] of [
        ['works', /The GitHub secret WAS set/],
        ['taken', /The GitHub secret WAS set/],
        ['waits', /The GitHub secret was NOT set/],
      ]) {
        rmSync(sent, { recursive: true });
        mkdirSync(sent);
        const run = start({ set });
        await (set === 'works' ? run.until('Type "saved"') : run.whileSending());
        assert(existsSync(keyFile()));
        run.stop(signal);
        const { code, output } = await run.end();
        assert.notEqual(code, 0);
        assert.match(output, message);
        assert.match(output, /was removed from this computer[^]*Run this again/);
      }
    });
  }

  it('removes the file when there is no answer, or when GitHub does not take the key', async () => {
    const closed = await start().end();
    assert.equal(closed.code, 1);
    assert.match(closed.output, /There was no answer[^]*was removed[^]*secret WAS set/);
    rmSync(join(sent, 'taken'));
    const failed = await start({ set: 'fails' }).end();
    assert.equal(failed.code, 1);
    assert.match(failed.output, /GitHub did not take the key[^]*was removed[^]*secret was NOT set/);
    assert(!failed.output.includes('Public key'));
  });

  it('replaces a key only when it is told to', async () => {
    const names = 'ANOTHER\nAPPLIANCE_INSTALL_SIGNING_KEY';
    const no = start({ names });
    no.answer('yes');
    assert.match((await no.end()).output, /There is a key on GitHub already[^]*Nothing was changed/);
    assert(!existsSync(join(sent, 'secret')));
    const yes = start({ names });
    yes.answer('replace');
    yes.answer('saved');
    assert.equal((await yes.end()).code, 0);
    assert(existsSync(join(sent, 'secret')));
    // GitHub had a key before, so it can't say which one it has now.
    const stopped = start({ names, set: 'taken' });
    rmSync(join(sent, 'waiting'), { force: true });
    stopped.answer('replace');
    await stopped.whileSending();
    stopped.stop('SIGINT');
    assert.match((await stopped.end()).output, /It is not known whether the GitHub secret was set/);
  });

  it('needs an environment only for version tags', async () => {
    for (const [options, message] of [
      [{ rules: '' }, /does not exist, or it has no rule/],
      [{ rules: 'branch main' }, /must allow only tags/],
      [{ rules: 'tag v*\nbranch main' }, /must allow only tags/],
      [{ names: 'error' }, /could not be listed/],
    ]) {
      const { code, output } = await start(options).end();
      assert.equal(code, 1);
      assert.match(output, message);
      assert(!existsSync(join(sent, 'secret')));
    }
  });

  it('checks only a complete private key, and shows nothing of another file', () => {
    const run = (...files) => spawnSync('sh', [CHECK, ...files], { encoding: 'utf8' });
    const make = (...options) => command('openssl', options);
    const good = make('ecparam', '-name', 'prime256v1', '-param_enc', 'named_curve', '-genkey', '-noout');
    const file = join(home, 'file');
    for (const text of [
      good.slice(0, 120),
      good.replace(/\n./, '\n'),
      'a private text',
      '',
      make('ecparam', '-name', 'secp384r1', '-genkey', '-noout'),
    ]) {
      writeFileSync(file, text);
      const { status, stdout, stderr } = run(file);
      assert.equal(status, 1);
      assert.equal(stdout + stderr, 'Error: This file is not a complete private key for the installers.\n');
    }
    writeFileSync(file, good.replaceAll('\n', '\r\n'));
    assert.match(run(file).stdout, /^[0-9a-f]{64}\n$/);
    assert.match(run(join(home, 'none')).stderr, /could not be read/);
    assert.match(run().stderr, /Name one file/);
  });
});
