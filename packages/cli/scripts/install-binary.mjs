#!/usr/bin/env node
// Postinstall hook for the npm-published `@appliance.sh/cli`. Fetches
// the Bun-compiled CLI binary that matches the host platform/arch
// from the GitHub Release matching this package's version, compares it
// with the signed list of files of that release, drops it
// at `bin/appliance-bin` (or `.exe` on Windows), and chmods +x.
//
// The binary is published by
// `.github/workflows/release-cli-binaries.yml`, which is dispatched
// by `.github/workflows/release.yml` right after `nx release` cuts
// the version. npm has the new version some minutes before the GitHub
// Release has its CLI and the signed list — we wait for the list.

import * as fs from 'node:fs';
import * as https from 'node:https';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import {
  credentialHelperAssetName,
  credentialHelperInstallPath,
  expectedCredentialHelperDigest,
  verifyDownloadedSha256,
} from './binary-integrity.mjs';
import {
  MANIFEST_LIMIT,
  SIGNATURE_LIMIT,
  isSigned,
  manifestAssetName,
  readManifest,
  signatureAssetName,
  verifyListed,
} from './install-manifest.mjs';
import { isWorkspaceInstall } from './workspace-install.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, '..');
const binDir = path.join(pkgDir, 'bin');

// ---- early exits ------------------------------------------------------

if (process.env.APPLIANCE_SKIP_BINARY_DOWNLOAD === '1') {
  console.log('appliance-cli: APPLIANCE_SKIP_BINARY_DOWNLOAD=1 set, skipping.');
  process.exit(0);
}

// Workspace dev installs (pnpm install at the monorepo root) run this
// script in every workspace package. We don't want to download an
// in-development version — the binary is built locally by
// `pnpm run compile`.
if (isWorkspaceInstall(pkgDir)) {
  console.log('appliance-cli: workspace install detected, skipping binary download.');
  console.log('  (run `pnpm --filter @appliance.sh/cli run compile` to build a local binary.)');
  process.exit(0);
}

// ---- resolve target binary --------------------------------------------

const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf-8'));
const triple = resolveHostTriple();
if (!triple) {
  console.error(
    `appliance-cli: no prebuilt binary for ${process.platform}/${process.arch}. ` +
      'Open an issue at https://github.com/lab255/appliance.sh/issues.'
  );
  process.exit(1);
}
const ext = process.platform === 'win32' ? '.exe' : '';
const assetName = `appliance-${triple}${ext}`;
const version = pkg.version;
const releaseUrl = `https://github.com/lab255/appliance.sh/releases/download/v${version}`;
const destBin = path.join(binDir, `appliance-bin${ext}`);

// ---- download with retry ----------------------------------------------

fs.mkdirSync(binDir, { recursive: true });

try {
  await installPrograms();
} catch (err) {
  console.error(`appliance-cli: installation failed: ${err.message ?? err}`);
  process.exit(1);
}

// ---- helpers ----------------------------------------------------------

function resolveHostTriple() {
  const { platform, arch } = process;
  if (platform === 'darwin' && arch === 'arm64') return 'aarch64-apple-darwin';
  if (platform === 'darwin' && arch === 'x64') return 'x86_64-apple-darwin';
  if (platform === 'linux' && arch === 'x64') return 'x86_64-unknown-linux-gnu';
  if (platform === 'linux' && arch === 'arm64') return 'aarch64-unknown-linux-gnu';
  if (platform === 'win32' && arch === 'x64') return 'x86_64-pc-windows-msvc';
  return null;
}

function retryOptions() {
  return {
    attempts: 6,
    // 5/10/20/40/80s, for a connection that fails.
    delayMs: (n) => Math.min(5000 * 2 ** n, 80_000),
  };
}

/** For the signed list, which a new release gets last: 5/10/20/40/60/60…s. The
 *  waits add up to about 20 minutes. In docs/release.md is how long the release
 *  needs. */
function waitForReleaseOptions() {
  return { attempts: 24, delayMs: (n) => Math.min(5000 * 2 ** n, 60_000) };
}

/** What this computer needs. On Windows, the CLI also needs the helper for the
 *  Credential Manager. The package has a checksum of that one without its
 *  signature, which is checked, too. */
function programs() {
  const program = { name: assetName, destination: destBin };
  if (process.platform !== 'win32') return [program];
  const checksums = JSON.parse(fs.readFileSync(path.join(__dirname, 'credential-helper-checksums.json'), 'utf-8'));
  const helper = {
    name: credentialHelperAssetName(triple),
    destination: credentialHelperInstallPath(pkgDir, process.platform),
    digest: expectedCredentialHelperDigest(checksums, triple),
  };
  return [program, helper];
}

/**
 * Download the programs next to their places, compare them with the signed list
 * of their release, and only when all are right put them there. Otherwise the
 * install fails, and puts none of them there.
 *
 * npm publishes this package before the CLI is built, so the package can't
 * contain its checksum. It contains the public key for the list instead. This
 * finds a program that somebody changed in the release. It does not protect
 * against somebody who has the signing key, or who can run the release process.
 */
async function installPrograms() {
  const wanted = programs().map((program) => ({
    ...program,
    candidate: `${program.destination}.verifying.${process.pid}`,
  }));
  const listFile = path.join(binDir, `list.${process.pid}`);
  try {
    const read = async (name, file, limit, options) => {
      await downloadWithRetry(`${releaseUrl}/${name}`, file, { ...options, limit });
      return fs.readFileSync(file);
    };
    const manifest = await read(manifestAssetName('cli'), listFile, MANIFEST_LIMIT, waitForReleaseOptions());
    const signature = await read(signatureAssetName('cli'), listFile, SIGNATURE_LIMIT, retryOptions());
    if (!isSigned(manifest, signature)) {
      throw new Error(`the list of files of version ${version} does not have a valid signature`);
    }
    // Nothing in the list is read before this point.
    const files = readManifest(manifest, { part: 'cli', version });
    for (const { name } of wanted) {
      if (!files.has(name)) throw new Error(`the signed list of files does not contain ${name}`);
    }
    for (const { name, candidate, digest } of wanted) {
      verifyListed(files, name, await read(name, candidate, files.get(name).size, retryOptions()));
      if (digest) verifyDownloadedSha256(candidate, digest);
      if (process.platform !== 'win32') fs.chmodSync(candidate, 0o755);
    }
    for (const { name, candidate, destination } of wanted) {
      fs.renameSync(candidate, destination);
      console.log(`appliance-cli: installed ${name} (v${version}) at ${destination}`);
    }
  } finally {
    for (const file of [listFile, ...wanted.map(({ candidate }) => candidate)]) fs.rmSync(file, { force: true });
  }
}

async function downloadWithRetry(srcUrl, dest, opts) {
  const { attempts, delayMs, limit = Infinity } = opts;
  for (let n = 0; n < attempts; n++) {
    try {
      await downloadFollowingRedirects(srcUrl, dest, limit);
      return;
    } catch (err) {
      const transient = err && (err.status === 404 || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT');
      const lastAttempt = n === attempts - 1;
      if (!transient || lastAttempt) {
        console.error(`appliance-cli: download failed: ${err.message ?? err}`);
        console.error(`  URL: ${srcUrl}`);
        if (err && err.status === 404 && !lastAttempt) {
          console.error('  (asset may still be uploading from a fresh release — retrying)');
        }
        if (lastAttempt) {
          console.error('  After multiple retries — check your network and retry, or download manually:');
          console.error('  https://github.com/lab255/appliance.sh/releases');
        }
        throw err;
      }
      const wait = delayMs(n);
      console.warn(
        `appliance-cli: download attempt ${n + 1}/${attempts} failed (${err.status ?? err.code ?? 'error'}` +
          `${err.status === 404 ? ', a new version may still be uploading' : ''}). ` +
          `Retrying in ${Math.round(wait / 1000)}s…`
      );
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/** Fails as soon as there are more bytes than there can be. */
function atMost(limit) {
  let size = 0;
  return async function* (chunks) {
    for await (const chunk of chunks) {
      size += chunk.length;
      if (size > limit) throw new Error(`the file is larger than ${limit} bytes`);
      yield chunk;
    }
  };
}

function downloadFollowingRedirects(srcUrl, dest, limit, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(srcUrl, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if (redirectsLeft <= 0) {
          reject(new Error('Too many redirects'));
          return;
        }
        if (!res.headers.location.startsWith('https://')) {
          reject(new Error('refusing non-HTTPS redirect'));
          return;
        }
        res.resume();
        downloadFollowingRedirects(res.headers.location, dest, limit, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        const err = new Error(`HTTP ${res.statusCode} ${res.statusMessage}`);
        err.status = res.statusCode;
        reject(err);
        return;
      }
      const tmp = `${dest}.partial.${process.pid}`;
      // Unlike `pipe`, this also fails when the connection ends too early.
      const file = fs.createWriteStream(tmp);
      const closed = new Promise((done) => file.once('close', done));
      pipeline(res, atMost(limit), file)
        .then(() => fs.renameSync(tmp, dest))
        .catch(async (err) => {
          // It can still be about to make the file.
          await closed;
          fs.rmSync(tmp, { force: true });
          throw err;
        })
        .then(resolve, reject);
    });
    req.on('error', reject);
  });
}
