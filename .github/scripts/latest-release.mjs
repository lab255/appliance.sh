#!/usr/bin/env node
// Decides which release is the "latest" on GitHub. The updater of the desktop,
// the command line and the download page all go by that mark, so a release only
// gets it once all its files are there.
//
//   latest-release.mjs now                  says which one has the mark
//   latest-release.mjs hold v1.2.3 v1.2.2   right after `nx release` made the first, which
//                                           marks it at once: gives the mark back to the
//                                           second, which had it
//   latest-release.mjs mark v1.2.3          the last step of all: waits for its files, then
//                                           marks it, unless a newer one has the mark

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const each = (name, ...endings) => ['', ...endings].map((ending) => name + ending);
/** What each release has. Leave a file out here first, when a release is to do without it. */
export const FILES = [
  ...['aarch64-apple-darwin', 'x86_64-apple-darwin', 'aarch64-unknown-linux-gnu', 'x86_64-unknown-linux-gnu'].flatMap(
    (system) => [`appliance-${system}`, ...each(`appliance-credhelper-${system}`, '.sha256')]
  ),
  'appliance-x86_64-pc-windows-msvc.exe',
  ...each('appliance-credhelper-x86_64-pc-windows-msvc.exe', '.sha256'),
  'appliance-api-server-linux-arm64',
  'appliance-api-server-linux-x64',
  'appliance-console.tar.gz',
  'control-plane-release.json',
  'control-plane-release.sig.json',
  'SHA256SUMS',
  ...each('Appliance_aarch64.app.tar.gz', '.sig'),
  'Appliance_aarch64.dmg',
  ...each('Appliance_x86_64.app.tar.gz', '.sig'),
  'Appliance_x86_64.dmg',
  ...each('Appliance_x86_64-setup.exe', '.sig'),
  'checksums-aarch64.txt',
  'checksums-x86_64.txt',
  'checksums-windows-x86_64.txt',
  'latest.json',
];

const numbers = (tag) => {
  const found = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  if (!found) throw new Error(`${tag} is not a version`);
  return found.slice(1).map(Number);
};
/** By number, so that 1.10.0 comes after 1.9.0. */
export function compare(one, other) {
  const [a, b] = [numbers(one), numbers(other)];
  const at = a.findIndex((number, i) => number !== b[i]);
  return at < 0 ? 0 : a[at] - b[at];
}

export const missing = (assets) => {
  const there = new Set(assets.filter((each) => each.state === 'uploaded' && each.size > 0).map((each) => each.name));
  return FILES.filter((name) => !there.has(name));
};

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

const latest = (ask) => JSON.parse(ask('release', 'view', '--json', 'tagName')).tagName;

/** Gives the mark back to the release that had it. That is not always the one before: its files may be missing too. */
export function hold(tag, previous, ask = gh) {
  numbers(tag);
  numbers(previous);
  if (tag === previous) throw new Error(`${tag} was the latest already`);
  const now = latest(ask);
  if (now !== tag && now !== previous) return `${now} stays the latest.`;
  ask('release', 'edit', previous, '--latest');
  return `${previous} stays the latest until ${tag} has its files.`;
}

async function main([what, tag, previous]) {
  if (what === 'now') return console.log(latest(gh));
  if (what === 'hold') return console.log(hold(tag, previous));
  if (what !== 'mark') throw new Error('it is `now`, `hold` or `mark`');
  numbers(tag);
  // The other workflows of the release usually end long before this one.
  for (const end = Date.now() + 30 * 60_000; ; await new Promise((resolve) => setTimeout(resolve, 30_000))) {
    const left = missing(JSON.parse(gh('release', 'view', tag, '--json', 'assets')).assets);
    if (!left.length) break;
    if (Date.now() > end) throw new Error(`${tag} is not the latest yet: it has no ${left.join(', ')}`);
    console.log(`Waiting for ${left.join(', ')}`);
  }
  // Someone can also publish an older one again.
  const now = latest(gh);
  if (compare(tag, now) < 0) return console.log(`${now} stays the latest. It is newer than ${tag}.`);
  gh('release', 'edit', tag, '--latest');
  console.log(`${tag} is the latest.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
