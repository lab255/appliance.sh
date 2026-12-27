// Builds the CLI and its credential helper with names of their own, and the app
// for the test. Each build is for one run of that. The product has no setting
// for these names, and none of its files is changed: they are read, and replaced
// on the way to the compiler.
//
//   bun packages/vm/scripts/windows-open-app/build.mjs <folder>
import { build } from 'bun';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { namesOf } from './names.mjs';

const out = resolve(process.argv[2]);
const root = resolve(import.meta.dir, '../../../..');
const exe = process.platform === 'win32' ? '.exe' : '';
mkdirSync(out, { recursive: true });
rmSync(join(out, 'id'), { force: true });
const id = randomBytes(4).toString('hex');
const { vm, service, profiles } = namesOf(id);

/** Each of `names` has to be there, so that a new name in the product is noticed. */
function rename(text, names, file) {
  for (const [from, to] of names) {
    if (!text.includes(from)) throw new Error(`${file} does not have ${from} any more`);
    text = text.replaceAll(from, to);
  }
  return text;
}

function run(program, args) {
  const { status, error } = spawnSync(program, args, { stdio: 'inherit' });
  if (status !== 0) throw error ?? new Error(`${program} ended with ${status}`);
}

const POOL = [["'appliance-runtime'", `'${vm}'`]];
const SERVICES = [
  ['sh.appliance.desktop', service],
  ['sh.appliance.agent', `${service}.agent`],
];
const NAMES_IN_CLI = {
  'appliance-runtime.ts': POOL,
  'appliance-runtime-open.ts': POOL,
  'appliance-vm.ts': POOL,
  'microvm-up.ts': POOL,
  'runtime-wsl-egress.ts': POOL,
  'settings.ts': POOL,
  'credential-store.ts': SERVICES,
};
const left = new Set(Object.keys(NAMES_IN_CLI));
const names = {
  name: 'names',
  setup(plugin) {
    plugin.onLoad({ filter: /[\\/]packages[\\/]cli[\\/]src[\\/].*\.ts$/ }, ({ path }) => {
      const file = basename(path);
      const contents = rename(readFileSync(path, 'utf8'), NAMES_IN_CLI[file] ?? [], file);
      if (contents.includes(POOL[0][0])) throw new Error(`${file} has the name of the VM, and is not in the list here`);
      left.delete(file);
      return { contents, loader: 'ts' };
    });
  },
};
const built = await build({
  entrypoints: [join(root, 'packages/cli/src/appliance.ts')],
  compile: { outfile: join(out, `appliance${exe}`) },
  plugins: [names],
});
if (!built.success) throw new AggregateError(built.logs, 'the CLI was not built');
if (left.size) throw new Error(`the CLI does not use ${[...left].join(', ')} any more`);

const sources = mkdtempSync(join(tmpdir(), 'windows-open-app-'));
try {
  for (const name of ['credhelper', 'credential-store']) {
    const from = join(root, 'packages', name);
    cpSync(from, join(sources, name), { recursive: true, filter: (path) => path !== join(from, 'target') });
  }
  const file = join(sources, 'credential-store/src/keyring_store.rs');
  const accounts = [
    ['device:entitlements:v1', `cluster:${profiles[0]}`],
    ['device:entitlements-anchor:v1', `cluster:${profiles[1]}`],
  ];
  writeFileSync(file, rename(readFileSync(file, 'utf8'), [...SERVICES, ...accounts], basename(file)));
  // In the usual folder, where most of what it needs is built already.
  const target = join(root, 'packages/credhelper/target');
  const manifest = join(sources, 'credhelper/Cargo.toml');
  run('cargo', ['build', '--locked', '--manifest-path', manifest, '--target-dir', target]);
  copyFileSync(join(target, 'debug', `appliance-credhelper${exe}`), join(out, `appliance-credhelper${exe}`));
} finally {
  rmSync(sources, { recursive: true, force: true });
}

// An app starts in an empty folder, so it has to be one file that needs no other.
const page = join(import.meta.dir, 'page.rs');
const linux = ['--target', 'x86_64-unknown-linux-musl', '-C', 'linker=rust-lld', '-C', 'strip=symbols'];
run('rustc', [...linux, '--edition', '2021', '-O', '-o', join(out, 'page'), page]);

// The run takes this away, so that no other has the same names.
writeFileSync(join(out, 'id'), id);
