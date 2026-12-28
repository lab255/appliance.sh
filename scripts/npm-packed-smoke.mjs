// Run after the workspace build. Packs `@appliance.sh/cli` and its alias
// `appliance.sh`, installs only the tarballs in an empty folder, and starts the
// command that each package declares.
//
// The package's own bin is started, not `node_modules/.bin/appliance`: in a local
// install npm may link that name to the other package, which hides a broken one.
// A global install does not do that.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const windows = process.platform === 'win32';
const extension = windows ? '.exe' : '';
const program = join(root, 'packages/cli/dist', `appliance${extension}`);
const temporary = mkdtempSync(join(tmpdir(), 'appliance-npm-packed-'));

function run(cwd, command, args, env = {}) {
  // npm and pnpm are .cmd files on Windows, which only a shell can start.
  const shell = windows && command !== process.execPath;
  const result = spawnSync(command, args, { cwd, shell, encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(result.status, 0, `${command} ${args.join(' ')} failed\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

function pack(folder) {
  const destination = join(temporary, folder);
  mkdirSync(destination);
  run(join(root, 'packages', folder), 'pnpm', ['pack', '--pack-destination', destination]);
  const [file, ...others] = readdirSync(destination).filter((name) => name.endsWith('.tgz'));
  assert(file && others.length === 0, `Expected one tarball of packages/${folder}`);
  return `file:${join(destination, file).replaceAll('\\', '/')}`;
}

try {
  const cli = pack('cli');
  const alias = pack('appliance.sh');
  const consumer = join(temporary, 'consumer');
  mkdirSync(consumer);
  writeFileSync(
    join(consumer, 'package.json'),
    JSON.stringify({ private: true, dependencies: { '@appliance.sh/cli': cli, 'appliance.sh': alias } })
  );
  // This version's release files do not exist yet, so the program that was just
  // built takes the place of the download.
  run(consumer, 'npm', ['install', '--no-audit', '--no-fund'], {
    APPLIANCE_SKIP_BINARY_DOWNLOAD: '1',
    npm_config_cache: join(temporary, 'npm-cache'),
  });
  const modules = join(consumer, 'node_modules');
  const downloaded = join(modules, '@appliance.sh/cli/bin', `appliance-bin${extension}`);
  copyFileSync(program, downloaded);
  chmodSync(downloaded, 0o755);

  for (const name of ['@appliance.sh/cli', 'appliance.sh']) {
    const folder = join(modules, name);
    const manifest = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
    const output = run(consumer, process.execPath, [join(folder, manifest.bin.appliance), '--version']);
    assert.equal(output.trim(), `v${manifest.version}`, `${name} printed ${output}`);
    console.log(`${name}: appliance --version printed ${output.trim()}`);
  }
} finally {
  rmSync(temporary, { recursive: true, force: true, maxRetries: 5 });
}
