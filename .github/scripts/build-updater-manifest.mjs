#!/usr/bin/env node
// Assemble the Tauri updater manifest (`latest.json`) from the per-arch
// build artifacts, for .github/workflows/release-desktop.yml's publish
// job.
//
// The desktop's tauri.conf.json points `plugins.updater.endpoints` at
// `.../releases/latest/download/latest.json`. The running app fetches
// that, compares `version` against its own, and — when behind —
// downloads the matching platform's `url` and verifies it against
// `signature` (the verbatim contents of the Tauri-emitted `.sig`).
//
// Inputs (env, set by the workflow):
//   TAG      release tag, e.g. v1.48.0
//   VERSION  tag without the leading v, e.g. 1.48.0
//   REPO     owner/name, e.g. lab255/appliance.sh
//
// Reads:  dist-artifacts/desktop-<arch>/Appliance_<arch>.app.tar.gz.sig
// Writes: latest.json (cwd)
//
// Fails if a platform has no file or no .sig in this run, or an empty one. It replaces the
// feed that is there, so that platform would get no more updates.

import * as fs from 'node:fs';
import * as path from 'node:path';

const TAG = requireEnv('TAG');
const VERSION = requireEnv('VERSION');
const REPO = requireEnv('REPO');

function requireEnv(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`[updater-manifest] missing required env ${name}`);
    process.exit(1);
  }
  return v;
}

// Map our build jobs onto the updater's platform keys (`<os>-<arch>`).
// macOS updates from the .app tarball; Windows updates in place from
// the NSIS -setup.exe (Tauri v2).
const PLATFORMS = [
  { artifactDir: 'desktop-aarch64', asset: 'Appliance_aarch64.app.tar.gz', key: 'darwin-aarch64' },
  { artifactDir: 'desktop-x86_64', asset: 'Appliance_x86_64.app.tar.gz', key: 'darwin-x86_64' },
  { artifactDir: 'desktop-windows-x86_64', asset: 'Appliance_x86_64-setup.exe', key: 'windows-x86_64' },
];

const artifactsRoot = 'dist-artifacts';
const platforms = {};

for (const { artifactDir, asset, key } of PLATFORMS) {
  const dir = path.join(artifactsRoot, artifactDir);
  const sigPath = path.join(dir, `${asset}.sig`);
  const signature = fs.existsSync(sigPath) ? fs.readFileSync(sigPath, 'utf8').trim() : '';
  const file = fs.statSync(path.join(dir, asset), { throwIfNoEntry: false });
  if (!signature || !file?.isFile() || !file.size) {
    console.error(
      `[updater-manifest] ${asset} or its signature is missing or empty in ${dir}, so there is no update for ${key}.`
    );
    process.exit(1);
  }
  // The updater downloads from the release's asset URL. The artifact is
  // uploaded under its platform-tagged name by the publish job.
  const url = `https://github.com/${REPO}/releases/download/${TAG}/${asset}`;
  platforms[key] = { signature, url };
  console.log(`[updater-manifest] + ${key} -> ${url}`);
}

const manifest = {
  version: VERSION,
  // Notes are intentionally left to the GitHub Release body; the updater
  // surfaces this string, so keep it short + generic. The Settings panel
  // already links users to the full release notes.
  notes: `Appliance ${VERSION}. See the release notes on GitHub for details.`,
  pub_date: new Date().toISOString(),
  platforms,
};

fs.writeFileSync('latest.json', JSON.stringify(manifest, null, 2) + '\n');
console.log(`[updater-manifest] wrote latest.json for ${VERSION} (${Object.keys(platforms).length} platform(s)).`);
