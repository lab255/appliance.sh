#!/usr/bin/env node
// Signs the programs for Mac that people download on their own: `appliance`, and the
// helper that keeps its login. For the action mac-commands, on a Mac.
//
//   mac-commands.mjs sign <from> <to> [released]        puts them there, signed
//   mac-commands.mjs notarize <folder>                  has Apple check them
//   mac-commands.mjs check <folder> <version> [released]
//     fails unless each is signed as it should be and starts, then writes its checksums
//   mac-commands.mjs check-one <file> <name> <processor> released
//     the same for one file, without starting it
//
// With `released` they have to carry our Developer ID and Apple's answer. Without it they
// are signed for this computer only, so that the steps can be tried without the certificate.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/** Whose Developer ID they carry. It can be read in each of them. */
const TEAM = 'CPSYSMAZTA';
const RELEASED =
  `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and ` +
  `certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${TEAM}"`;
/** As each is named on the release, the name in its signature, and its processor. */
const PROGRAMS = [
  ['appliance-aarch64-apple-darwin', 'appliance', 'arm64'],
  ['appliance-x86_64-apple-darwin', 'appliance', 'x86_64'],
  ['appliance-credhelper-aarch64-apple-darwin', 'appliance-credhelper', 'arm64'],
  ['appliance-credhelper-x86_64-apple-darwin', 'appliance-credhelper', 'x86_64'],
];
/**
 * The rights (entitlements) of each. `appliance` may compile while it runs, and nothing wider:
 * without that Bun only interprets, and packaging a project takes two to four times as long.
 */
const RIGHTS = { appliance: ['com.apple.security.cs.allow-jit'], 'appliance-credhelper': [] };
/** The list for the job that uploads them. It is not on the release. */
const LIST = 'mac-commands.sha256';

const fail = (message) => {
  throw new Error(message);
};

/** Runs it, and returns what it wrote. Codesign writes about a signature to stderr. */
function run(command, ...args) {
  const { status, stdout, stderr, error } = spawnSync(command, args, { encoding: 'utf8' });
  if (status !== 0) fail(`${command} ${args.join(' ')}: ${error?.message ?? `${stdout}${stderr}`.trim()}`);
  return { stdout, stderr };
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function processor(file, wanted) {
  const found = run('lipo', '-archs', file).stdout.trim();
  if (found !== wanted) fail(`${file} is for ${found}, not ${wanted}`);
}

/** The one Developer ID in the keychain of this job. */
function developerId() {
  const keychain = process.env.KEYCHAIN || fail('KEYCHAIN is not set');
  const found = run('security', 'find-identity', '-v', '-p', 'codesigning', keychain).stdout;
  const names = [...found.matchAll(/"(Developer ID Application: .*)"$/gm)].map(([, name]) => name);
  if (names.length !== 1) fail(`There are ${names.length} Developer IDs, not one`);
  return ['--timestamp', '--keychain', keychain, '--sign', names[0]];
}

function sign(from, to, released) {
  const who = released ? developerId() : ['--timestamp=none', '--sign', '-'];
  mkdirSync(to, { recursive: true });
  const place = mkdtempSync(join(tmpdir(), 'mac-commands-'));
  try {
    const rights = join(place, 'rights.plist');
    for (const [file, name, wanted] of PROGRAMS) {
      const path = join(to, file);
      copyFileSync(join(from, file), path);
      chmodSync(path, 0o755);
      processor(path, wanted);
      const keys = RIGHTS[name].map((right) => `<key>${right}</key><true/>`).join('');
      writeFileSync(rights, `<?xml version="1.0"?><plist version="1.0"><dict>${keys}</dict></plist>`);
      const its = keys ? ['--entitlements', rights] : [];
      run('codesign', '--force', '--options', 'runtime', '--identifier', name, ...its, ...who, path);
      console.log(`${file} is signed`);
    }
  } finally {
    rmSync(place, { recursive: true, force: true });
  }
}

/**
 * Has Apple check them, all in one go. Its answer can't be put on a bare program, as it can
 * on an app: macOS asks Apple for it the first time that the program is opened.
 */
function notarize(folder) {
  const { APPLE_ID, APPLE_PASSWORD, APPLE_TEAM_ID } = process.env;
  if (!APPLE_ID || !APPLE_PASSWORD || !APPLE_TEAM_ID) fail('The login for Apple is not there');
  const who = ['--apple-id', APPLE_ID, '--password', APPLE_PASSWORD, '--team-id', APPLE_TEAM_ID];
  // Never the arguments in an error: the password is one of them.
  const notary = (...args) => spawnSync('xcrun', ['notarytool', ...args, ...who], { encoding: 'utf8' }).stdout;
  const place = mkdtempSync(join(tmpdir(), 'mac-commands-'));
  try {
    const sent = join(place, 'to-check.zip');
    run('zip', '-q', '-j', sent, ...PROGRAMS.map(([file]) => join(folder, file)));
    const said = notary('submit', sent, '--wait', '--timeout', '30m', '--output-format', 'json');
    let answer = {};
    try {
      answer = JSON.parse(said);
    } catch {
      // It says why below.
    }
    if (answer.status !== 'Accepted') {
      if (answer.id) console.error(notary('log', answer.id));
      fail(`Apple did not accept them: ${answer.status ?? 'no answer'}`);
    }
    console.log('Apple accepted them');
  } finally {
    rmSync(place, { recursive: true, force: true });
  }
}

/** Its rights, each with its value. */
function rightsOf(path) {
  const list = run('codesign', '--display', '--entitlements', '-', '--xml', path).stdout.trim();
  if (!list) return {};
  const { status, stdout } = spawnSync('plutil', ['-convert', 'json', '-o', '-', '-'], {
    input: list,
    encoding: 'utf8',
  });
  return status === 0 ? JSON.parse(stdout) : fail(`The rights of ${path} can't be read:\n${list}`);
}

/** Fails unless it is signed as it should be. */
function signature(path, name, wanted, released) {
  processor(path, wanted);
  run('codesign', '--verify', '--strict', `-R=identifier "${name}"${released ? ` and ${RELEASED}` : ''}`, path);
  const about = run('codesign', '--display', '--verbose=4', path).stderr;
  if (!/^CodeDirectory .* flags=0x[0-9a-f]+\((?:\w+,)*runtime\)/m.test(about))
    fail(`${path} does not have the hardened runtime:\n${about}`);
  const rights = rightsOf(path);
  const right = Object.fromEntries(RIGHTS[name].map((key) => [key, true]));
  if (!isDeepStrictEqual(rights, right))
    fail(`${path} has the rights ${JSON.stringify(rights)}, not ${JSON.stringify(right)}`);
  if (released && !/^Timestamp=./m.test(about)) fail(`${path} has no secure timestamp:\n${about}`);
}

/** Asks Apple, as macOS does for a program that was downloaded. */
function accepted(path) {
  run('codesign', '--verify', '--strict', '--check-notarization', '-R=notarized', path);
  run('spctl', '--assess', '--type', 'install', path);
}

/** Its answer can take a little to be there for others: up to five minutes are waited for it. */
async function acceptedInTime(path) {
  for (let left = 10; ; left--) {
    try {
      return accepted(path);
    } catch (error) {
      if (left === 0) throw error;
      console.log(`Not yet: ${error.message}`);
      await new Promise((done) => setTimeout(done, 30_000));
    }
  }
}

/** What a copy of it says when it starts, with a home of its own. */
function starts(path) {
  const home = mkdtempSync(join(tmpdir(), 'mac-commands-'));
  try {
    const copy = join(home, 'program');
    copyFileSync(path, copy);
    chmodSync(copy, 0o755);
    const { status, signal, stdout, stderr, error } = spawnSync(copy, ['--version'], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { HOME: home, PATH: '/usr/bin:/bin' },
    });
    if (status !== 0) fail(`${path} does not start: ${error?.message ?? signal ?? status}\n${stdout}${stderr}`);
    return stdout.trim() || stderr.trim();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function check(folder, version, released) {
  const rosetta = spawnSync('arch', ['-x86_64', '/usr/bin/true']).status === 0;
  const sums = [];
  for (const [file, name, wanted] of PROGRAMS) {
    const path = join(folder, file);
    signature(path, name, wanted, released);
    if (released) await acceptedInTime(path);
    // Before it starts, so that the list is of what was checked.
    sums.push(`${sha256(path)}  ${file}\n`);
    console.log(`OK: ${file} is signed ${released ? `by ${TEAM}, and Apple accepted it` : 'for this computer only'}`);
  }
  for (const [file, name, wanted] of PROGRAMS) {
    if (wanted !== 'arm64' && !rosetta) {
      console.log(`Not started, as there is no Rosetta here: ${file}`);
      continue;
    }
    const said = starts(join(folder, file));
    const right = name === 'appliance' ? said === version : /^appliance-credhelper \d/.test(said);
    if (!right) fail(`${file} says ${said}${name === 'appliance' ? `, not ${version}` : ''}`);
    console.log(`OK: ${file} starts, and says ${said}`);
  }
  // The checksum that is on the release with each helper.
  for (const line of sums) {
    const file = line.trim().split('  ')[1];
    if (file.startsWith('appliance-credhelper-')) writeFileSync(join(folder, `${file}.sha256`), line);
  }
  writeFileSync(join(folder, LIST), sums.join(''));
}

const [command, ...args] = process.argv.slice(2);
const released = args.at(-1) === 'released';
if (released) args.pop();
try {
  if (command === 'sign' && args.length === 2) sign(...args, released);
  else if (command === 'notarize' && args.length === 1) notarize(...args);
  else if (command === 'check' && args.length === 2) await check(...args, released);
  else if (command === 'check-one' && args.length === 3 && released) {
    signature(...args, released);
    accepted(args[0]);
    console.log(`OK: ${args[0]} is signed by ${TEAM}, and Apple accepted it`);
  } else fail('See the start of this file for what it takes');
} catch (error) {
  console.error(`::error::${error.message.replaceAll('\n', '%0A')}`);
  process.exitCode = 1;
}
