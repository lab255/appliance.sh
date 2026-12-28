import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';

const text = (path) => readFileSync(join(import.meta.dirname, '../..', path), 'latin1');

for (const name of ['install.sh', 'install.ps1']) {
  // The website sends people to these files in the latest release.
  it(`${name} is in every release`, () => {
    assert(text('.github/workflows/release.yml').includes(`scripts/install/${name}`));
  });

  // GitHub sends no character set, so Windows PowerShell 5.1 can misread every
  // other character, and a byte order mark breaks `iex`.
  it(`${name} is plain ASCII with Unix line ends`, () => {
    assert(/^[\n -~]+$/.test(text(`scripts/install/${name}`)));
  });

  it(`${name} starts its functions on the last line`, () => {
    const last = { 'install.sh': '\nmain "$@"\n', 'install.ps1': '\nInstall-Appliance\n' }[name];
    assert(text(`scripts/install/${name}`).endsWith(`}\n${last}`));
  });
}

it('install.sh asks only for files that a release has', () => {
  const cli = text('.github/workflows/release-cli-binaries.yml');
  for (const triple of ['x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu']) {
    assert(cli.split(/\s+/).includes(`appliance-${triple}`));
  }
  assert(cli.includes('checksums-cli.txt'));
  const desktop = text('.github/workflows/release-desktop.yml');
  assert(desktop.includes('checksums-${ARCH}.txt'));
  assert(desktop.includes('checksums-windows-x86_64.txt'));
});
