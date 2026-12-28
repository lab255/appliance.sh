import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

// Bun becomes a part of every program that it compiles, and it gets the Bun for
// another platform by itself, without a check. So all of them are fetched here,
// and nothing runs before its checksum is right.
//
// For another version, take the checksums of the `bun` programs in the archives
// of its release (github.com/oven-sh/bun/releases), after checking the archives
// against the SHASUMS256.txt there. The npm packages have the same programs.
const VERSION = '1.5.0';
const SHA256 = {
  'darwin-aarch64': '1a41a4c12c8d5ea97ae760da50fdd914a8c912214ac12581026530f75f3a3a00',
  'darwin-x64': 'c446966a6e02f8c630c70668432c847c5a2e1638d0495bcd29ba48db4debba5d',
  'linux-aarch64': '7f88e16aa5cf5a683d25b6896d10f1c9bd3d3c060055f668c309904da4d04a29',
  'linux-aarch64-musl': '1dc3c5941a14e7a514f065742c0af6f33e18081c9530f11ddbc3d8446544863f',
  'linux-x64': '323303f7f3d43ff465f76d452a6a3a4a95c1493f76a4441b3f819f9a4e197f63',
  'linux-x64-musl': 'f3566d9efae4ec00f41bf7d827fb062b160d25ae25200d47ecd5ec0beaabb916',
  'windows-x64': '19c7f6a954e07af88d7bd7dbdbef6fc8f77a361a2dbd0d11d96f45cb45d0734e',
};

async function download(url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 3) throw error;
      console.log(`Trying again: ${error.message}`);
    }
  }
}

/** The program in an npm package, which is a packed tar archive. */
function programIn(archive) {
  const text = (from, length) => archive.toString('latin1', from, from + length).split('\0')[0];
  for (let at = 0; at < archive.length && text(at, 100); ) {
    const size = parseInt(text(at + 124, 12), 8);
    if (/^package\/bin\/bun(\.exe)?$/.test(text(at, 100))) return archive.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error('The package has no Bun');
}

async function install(platform, file) {
  const expected = SHA256[platform];
  if (!expected) throw new Error(`No checksum of Bun for ${platform}`);
  const name = `bun-${platform}`;
  const packed = await download(`https://registry.npmjs.org/@oven/${name}/-/${name}-${VERSION}.tgz`);
  const program = programIn(gunzipSync(packed));
  const actual = createHash('sha256').update(program).digest('hex');
  if (actual !== expected) throw new Error(`Bun for ${platform} has the checksum ${actual}, not ${expected}`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, program, { mode: 0o755 });
  console.log(`Bun ${VERSION} for ${platform}: ${file}`);
}

const { RUNNER_TEMP, GITHUB_PATH, GITHUB_ENV, RUNTIMES = '' } = process.env;
const folder = path.join(RUNNER_TEMP, `bun-${VERSION}`);
const windows = process.platform === 'win32';
const here = `${windows ? 'windows' : process.platform}-${process.arch === 'arm64' ? 'aarch64' : process.arch}`;
await install(here, path.join(folder, 'bin', windows ? 'bun.exe' : 'bun'));
// Bun looks here, by these names, before it downloads.
for (const platform of RUNTIMES.split(/\s+/).filter(Boolean)) {
  await install(platform, path.join(folder, 'cache', `bun-${platform}-v${VERSION}`));
}
appendFileSync(GITHUB_PATH, `${path.join(folder, 'bin')}\n`);
appendFileSync(GITHUB_ENV, `BUN_INSTALL_CACHE_DIR=${path.join(folder, 'cache')}\n`);
