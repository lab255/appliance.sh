// Experiment only. What a package would hold, and how large it is: Node, the
// addon and our source for the native desktop; dist/ for the web one.
//   node spike/pack.mjs <folder>

import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const to = process.argv[2];
const alu = join(root, '.aluminium');
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;
const size = (path) =>
  statSync(path).isDirectory()
    ? readdirSync(path).reduce((sum, name) => sum + size(join(path, name)), 0)
    : statSync(path).size;

rmSync(to, { recursive: true, force: true });
const app = join(to, 'native');
mkdirSync(app, { recursive: true });
const exe = process.platform === 'win32' ? '.exe' : '';
cpSync(process.execPath, join(app, `node${exe}`));
const library = { win32: 'aluminium_node.dll', darwin: 'libaluminium_node.dylib', linux: 'libaluminium_node.so' }[
  process.platform
];
cpSync(join(alu, 'target/release', library), join(app, 'aluminium.node'));
for (const part of ['src', 'bin']) cpSync(join(root, part), join(app, part), { recursive: true });
for (const part of ['aluminium-ts', 'aluminium-node']) {
  cpSync(join(alu, 'packages', part), join(app, part), {
    recursive: true,
    filter: (path) => !/node_modules|[\\/]test$|[\\/]npm$/.test(path),
  });
}
cpSync(join(root, 'dist'), join(to, 'web'), { recursive: true });
for (const name of ['native', 'web']) {
  for (const part of name === 'native' ? readdirSync(app) : [])
    console.log(`${name}/${part}: ${mb(size(join(app, part)))}`);
  const { status, stderr } = spawnSync('tar', ['-czf', `${name}.tar.gz`, name], { cwd: to, encoding: 'utf8' });
  if (status !== 0) throw new Error(stderr);
  console.log(`${name}: ${mb(size(join(to, name)))}, ${mb(size(join(to, `${name}.tar.gz`)))} as .tar.gz`);
}
if (process.platform === 'linux') {
  const { stdout } = spawnSync('ldd', [join(app, 'aluminium.node')], { encoding: 'utf8' });
  console.log(`system libraries it loads: ${stdout.trim().split('\n').length}`);
  console.log(
    spawnSync('sh', ['-c', `readelf -d '${join(app, 'aluminium.node')}' | grep NEEDED`], { encoding: 'utf8' }).stdout
  );
}
