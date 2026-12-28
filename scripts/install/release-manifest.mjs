// Makes and checks the signed lists of files for a release. Used by
// .github/workflows/release.yml and sign-install-list.yml. Needs no packages.
//
//   check-key                                   fails until the owner's key is in place
//   create <part> <version> <folder> <out>      writes the list of the files in the folder
//   verify <part> <version> <list folder>       checks its signature with the committed key
//   names <part>                                shows the names of its files
//   check-files <part> <version> <list folder> <folder>
//                                               verify, and compares the files with the list
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INSTALL_PUBLIC_KEYS,
  MANIFEST_LIMIT,
  installPublicKey,
  isSigned,
  manifestAssetName,
  readManifest,
  signatureAssetName,
  verifyListed,
} from '../../packages/cli/scripts/install-manifest.mjs';

/** Every file that people install, per list. A release without one of them fails. */
export const PARTS = {
  cli: [
    'appliance-aarch64-apple-darwin',
    'appliance-x86_64-apple-darwin',
    'appliance-x86_64-unknown-linux-gnu',
    'appliance-aarch64-unknown-linux-gnu',
    'appliance-x86_64-pc-windows-msvc.exe',
    'appliance-credhelper-x86_64-pc-windows-msvc.exe',
  ],
  desktop: [
    'Appliance_aarch64.app.tar.gz',
    'Appliance_x86_64.app.tar.gz',
    'Appliance_aarch64.dmg',
    'Appliance_x86_64.dmg',
    'Appliance_x86_64-setup.exe',
  ],
};

/** The same pattern as in the scripts. */
const VERSION = /^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

export function createManifest(part, version, read, names = PARTS[part]) {
  assert.match(version, VERSION);
  const files = names.map((name) => {
    const content = read(name);
    assert(content.length > 0, `${name} is empty`);
    return `file ${createHash('sha256').update(content).digest('hex')} ${content.length} ${name}\n`;
  });
  const manifest = Buffer.from(`appliance-install-v1\npart ${part}\nversion ${version}\n${files.join('')}`, 'latin1');
  assert(manifest.length <= MANIFEST_LIMIT);
  // What the installers will read.
  assert.deepEqual([...readManifest(manifest, { part, version }).keys()], names);
  return manifest;
}

/** The key list in each of the three places that have one. */
export function publicKeyLists() {
  const script = (name) => readFileSync(join(import.meta.dirname, name), 'latin1');
  const shell = /^public_keys='([^']*)'$/m.exec(script('install.sh'));
  const powershell = /^ {2}\$publicKeys = @\(([^)]*)\)$/m.exec(script('install.ps1'));
  assert(shell && powershell, 'A script has no list of public keys.');
  return {
    npm: INSTALL_PUBLIC_KEYS,
    'install.sh': shell[1].split(/\s+/),
    'install.ps1': powershell[1].split(',').map((key) => key.trim().replace(/^'(.*)'$/, '$1')),
  };
}

export function checkKeys(lists = publicKeyLists()) {
  for (const [place, keys] of Object.entries(lists)) {
    assert.deepEqual(keys, lists.npm, `The public keys in ${place} are not the ones of the npm package.`);
  }
  assert(lists.npm.length > 0, 'There is no public key.');
  for (const key of lists.npm) {
    assert(
      installPublicKey(key),
      `"${key}" is not a P-256 public key. The owner makes one with scripts/install/create-install-key.sh; see docs/release.md.`
    );
  }
}

function verified(part, version, folder) {
  const manifest = readFileSync(join(folder, manifestAssetName(part)));
  const signature = readFileSync(join(folder, signatureAssetName(part)));
  assert(isSigned(manifest, signature), 'The signature is not from a key that the installers accept.');
  const files = readManifest(manifest, { part, version });
  assert.deepEqual([...files.keys()], PARTS[part]);
  return files;
}

const commands = {
  'check-key': () => checkKeys(),
  names: (part) => console.log(PARTS[part].join('\n')),
  create(part, version, folder, out) {
    const manifest = createManifest(part, version, (name) => readFileSync(join(folder, name)));
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, manifestAssetName(part)), manifest);
    console.log(manifest.toString());
  },
  verify: (part, version, folder) => void verified(part, version, folder),
  'check-files'(part, version, list, folder) {
    const files = verified(part, version, list);
    for (const name of files.keys()) verifyListed(files, name, readFileSync(join(folder, name)));
  },
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  assert(Object.hasOwn(commands, command ?? ''), `Unknown command: ${command}`);
  try {
    commands[command](...args);
  } catch (error) {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : 'Error: '}${error.message.split('\n')[0]}`);
    process.exit(1);
  }
}
