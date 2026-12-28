import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { manifestText, testKey } from './manifest-cases.mjs';
import { PARTS, checkKeys, createManifest, publicKeyLists } from './release-manifest.mjs';

const root = join(import.meta.dirname, '../..');
// Git may write other line ends on Windows. The scripts keep theirs.
const text = (path) => {
  const content = readFileSync(join(root, path), 'latin1');
  return path.startsWith('scripts/install/install.') ? content : content.replaceAll('\r\n', '\n');
};

for (const name of ['install.sh', 'install.ps1']) {
  // Windows PowerShell 5.1 can misread every other character, and a byte order
  // mark breaks `iex`. The website serves the same bytes.
  it(`${name} is plain ASCII with Unix line ends`, () => {
    assert(/^[\n -~]+$/.test(text(`scripts/install/${name}`)));
  });

  it(`${name} starts its functions on the last line`, () => {
    const last = { 'install.sh': '\nmain "$@"\n', 'install.ps1': '\nInstall-Appliance\n' }[name];
    assert(text(`scripts/install/${name}`).endsWith(`}\n${last}`));
  });
}

it('the scripts ask only for files that are in a signed list', () => {
  const shell = text('scripts/install/install.sh');
  assert(
    shell.includes('file="appliance-$arch-unknown-linux-gnu"') && shell.includes('file="Appliance_$arch.app.tar.gz"')
  );
  assert(text('scripts/install/install.ps1').includes("$name = 'Appliance_x86_64-setup.exe'"));
  for (const arch of ['x86_64', 'aarch64']) {
    assert(PARTS.cli.includes(`appliance-${arch}-unknown-linux-gnu`));
    assert(PARTS.desktop.includes(`Appliance_${arch}.app.tar.gz`));
  }
  assert(PARTS.desktop.includes('Appliance_x86_64-setup.exe'));
});

it('the release builds hand over every file for its signed list', () => {
  const cli = text('.github/workflows/release-cli-binaries.yml');
  const handOver = cli.slice(cli.indexOf('name: Hand over the CLI'), cli.indexOf('compression-level'));
  assert.deepEqual(
    [...handOver.matchAll(/packages\/cli\/dist\/(\S+)/g)].map(([, name]) => name).sort(),
    [...PARTS.cli].sort()
  );
  const desktop = text('.github/workflows/release-desktop.yml');
  for (const name of ['Appliance_${ARCH}.app.tar.gz', 'Appliance_${ARCH}.dmg', 'Appliance_x86_64-setup.exe']) {
    assert(desktop.includes(name));
  }
});

it('only the signing job can read the key, and it runs nothing from here or from a package', () => {
  const folder = join(root, '.github/workflows');
  const users = readdirSync(folder).filter((name) => text(`.github/workflows/${name}`).includes('INSTALL_SIGNING_KEY'));
  assert.deepEqual(users, ['sign-install-list.yml']);
  const workflow = text('.github/workflows/sign-install-list.yml');
  const jobs = Object.fromEntries(
    workflow
      .slice(workflow.indexOf('jobs:\n') + 6)
      .split(/\n(?= {2}[a-z]+:\n)/)
      .map((job) => [/^ {2}([a-z]+):$/m.exec(job)[1], job])
  );
  assert.deepEqual(Object.keys(jobs), ['list', 'sign', 'upload']);
  for (const [name, job] of Object.entries(jobs)) {
    const code = job.replaceAll(/^ *#.*$/gm, '');
    assert.equal(/environment: install-signing|secrets\./.test(code), name === 'sign', name);
    assert(!/pnpm|npm |npx|cache/.test(code), name);
    for (const [, action] of code.matchAll(/uses: (\S+)/g)) assert.match(action, /^actions\/[a-z-]+@[0-9a-f]{40}$/);
  }
  assert(jobs.sign.includes('    permissions: {}\n'));
  assert(!/checkout|node |scripts\/|pattern:|merge-multiple/.test(jobs.sign.replaceAll(/^ *#.*$/gm, '')));
});

it('the three installers have the same keys', () => {
  const lists = publicKeyLists();
  assert.deepEqual(lists['install.sh'], lists.npm);
  assert.deepEqual(lists['install.ps1'], lists.npm);
  const minimum = /^minimum=(\S+)$/m.exec(text('scripts/install/install.sh'))[1];
  assert(text('scripts/install/install.ps1').includes(`  $minimum = '${minimum}'\n`));
});

it('a release stops while there is no key of the owner', () => {
  const { publicKey } = testKey();
  const placeholder = 'PLACEHOLDER-THE-OWNER-HAS-NOT-MADE-A-KEY-YET';
  const lists = (npm, shell = npm) => ({ npm, 'install.sh': shell, 'install.ps1': npm });
  checkKeys(lists([publicKey]));
  for (const wrong of [
    lists([placeholder]),
    lists([publicKey, placeholder]),
    lists([]),
    lists(['']),
    lists([publicKey], [testKey().publicKey]),
    lists([publicKey.slice(4)]),
    lists([
      generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
        .publicKey.export({ format: 'der', type: 'spki' })
        .toString('base64'),
    ]),
    lists([generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64')]),
  ]) {
    assert.throws(() => checkKeys(wrong));
  }
  // This runs before anything is published.
  const release = text('.github/workflows/release.yml');
  const check = release.indexOf('run: node scripts/install/release-manifest.mjs check-key');
  assert(check > 0 && check < release.indexOf('run: pnpm run release:ci'));
  // And again when the workflow took the newest state of main.
  const again = release.indexOf('node scripts/install/release-manifest.mjs check-key', check + 100);
  assert(again > release.lastIndexOf('git pull') && again < release.indexOf('run: pnpm run release:ci'));
  const { status } = spawnSync(process.execPath, [join(root, 'scripts/install/release-manifest.mjs'), 'check-key']);
  assert.equal(status, publicKeyLists().npm.includes(placeholder) ? 1 : 0);
});

it('makes a list that the installers read', () => {
  const files = Object.fromEntries(PARTS.cli.map((name) => [name, Buffer.from(`content of ${name}`)]));
  const manifest = createManifest('cli', '9.8.7', (name) => files[name]);
  assert.equal(manifest.toString(), manifestText('cli', '9.8.7', Object.entries(files)));
  assert.throws(() => createManifest('cli', '9.8.7', () => Buffer.alloc(0)), /is empty/);
  assert.throws(() => createManifest('cli', '9.8', (name) => files[name]));
});
