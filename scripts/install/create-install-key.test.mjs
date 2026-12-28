// Runs the command that makes the owner's key, with a stand-in for `gh`, and signs
// and checks a list with that key as a release does. Sends nothing to GitHub.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { isSigned } from '../../packages/cli/scripts/install-manifest.mjs';
import { command } from './fake-release.mjs';
import { PARTS, createManifest } from './release-manifest.mjs';

describe('create-install-key.sh', { skip: process.platform === 'win32' }, () => {
  let root;
  let home;
  let sent;
  let number = 0;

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
         'secret list') printf '%s\\n' "$TEST_NAMES" ;;
         'secret set') cat > "$TEST_SENT/secret"; exit "$TEST_RESULT" ;;
         *) exit 9 ;;
       esac`,
      { mode: 0o755 }
    );
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  beforeEach(() => {
    home = join(root, `home ${++number}`);
    sent = join(root, `sent ${number}`);
    mkdirSync(home);
    mkdirSync(sent);
  });

  function run({ rules = 'tag v*', names = 'ANOTHER_SECRET', result = 0, options = [] } = {}) {
    const { status, stdout, stderr } = spawnSync(
      'sh',
      [...options, join(import.meta.dirname, 'create-install-key.sh')],
      {
        cwd: home,
        encoding: 'utf8',
        env: {
          ...{ HOME: home, TMPDIR: home, PATH: `${root}:/usr/bin:/bin` },
          ...{ TEST_SENT: sent, TEST_RULES: rules, TEST_NAMES: names, TEST_RESULT: String(result) },
        },
      }
    );
    // No file is left anywhere.
    assert.deepEqual(readdirSync(home), []);
    return { status, stdout, output: stdout + stderr };
  }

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

  it('sends the private key only to GitHub, and shows the public key that belongs to it', () => {
    const { status, stdout, output } = run();
    assert.equal(status, 0, output);
    showsNoPrivateKey(output);
    showsNoPrivateKey(readFileSync(join(sent, 'arguments'), 'utf8'));
    assert.match(
      readFileSync(join(sent, 'arguments'), 'utf8'),
      /secret set APPLIANCE_INSTALL_SIGNING_KEY --repo lab255\/appliance\.sh --env install-signing\n$/
    );
    const [, publicKey] = /to be committed:\n([A-Za-z0-9+/=]{124})\n/.exec(stdout);
    const fingerprint = command('openssl', ['dgst', '-sha256', '-r'], { input: Buffer.from(publicKey, 'base64') });
    assert.equal(/Fingerprint \(SHA-256\):\n([0-9a-f]{64})\n$/.exec(stdout)[1], fingerprint.slice(0, 64));

    // As in sign-install-list.yml.
    const list = createManifest('cli', '9.8.7', (name) => Buffer.from(name), PARTS.cli);
    const folder = mkdtempSync(join(root, 'sign-'));
    writeFileSync(join(folder, 'list'), list);
    writeFileSync(join(folder, 'key.pem'), `${secret()}\n`);
    command('openssl', ['dgst', '-sha256', '-sign', 'key.pem', '-out', 'list.sig', 'list'], { cwd: folder });
    assert(isSigned(list, readFileSync(join(folder, 'list.sig')), [publicKey]));
  });

  it('would notice a private key', () => {
    run();
    const number = Buffer.from(createPrivateKey(secret()).export({ format: 'jwk' }).d, 'base64url');
    for (const text of [secret(), number.toString('hex'), secret().replaceAll(/-----.*-----|\n/g, '')]) {
      assert.throws(() => showsNoPrivateKey(`before ${text} after`));
    }
  });

  it('shows no private key with `sh -x`', () => {
    const { status, output } = run({ options: ['-x'] });
    assert.equal(status, 0, output);
    showsNoPrivateKey(output);
  });

  it('shows no public key when GitHub did not take the private one', () => {
    const { status, output } = run({ result: 1 });
    assert.equal(status, 1);
    assert.match(output, /GitHub did not take the key/);
    assert(!output.includes('Public key'));
    showsNoPrivateKey(output);
  });

  it('does not replace a key, and needs an environment only for version tags', () => {
    for (const [options, message] of [
      [{ names: 'ANOTHER\nAPPLIANCE_INSTALL_SIGNING_KEY' }, /There is a key already/],
      [{ rules: '' }, /does not exist, or it has no rule/],
      [{ rules: 'branch main' }, /must allow only tags/],
      [{ rules: 'tag v*\nbranch main' }, /must allow only tags/],
    ]) {
      const { status, output } = run(options);
      assert.equal(status, 1);
      assert.match(output, message);
      assert(!existsSync(join(sent, 'secret')));
    }
  });
});
