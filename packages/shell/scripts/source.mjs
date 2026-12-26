// Aluminium's source: a clone of our own in a folder of this package.
//
// That folder is inside this repository. Git, run where there is no working
// clone, looks for one further up, finds this repository and changes that. So
// it is always told which clone to use, and is only run in one that says it was
// made here.

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** In the clone's own settings, written last when it is made. */
const OURS = 'appliance.setup';

/** Without what git gives its hooks to say which repository they are for. */
export const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^GIT_(?!CONFIG|SSH|TRACE|ASKPASS|TERMINAL|SSL|PROXY)/i.test(name))
);

const git = (args, options = {}) => spawnSync('git', args, { env, stdio: 'inherit', ...options });

const kind = (path) => {
  const is = lstatSync(path, { throwIfNoEntry: false });
  if (!is) return 'nothing';
  if (!is.isDirectory()) return 'other';
  return readdirSync(path).length ? 'folder' : 'empty';
};

/** There is nothing in `root` that making a clone could change. An empty `.git` is left when that was not allowed. */
const free = (root) =>
  ['nothing', 'empty'].includes(kind(root)) ||
  (kind(root) === 'folder' && readdirSync(root).join() === '.git' && kind(join(root, '.git')) === 'empty');

/** The clone in `root` was made here, and by nobody else. */
function ours(root) {
  const config = join(root, '.git', 'config');
  if (kind(join(root, '.git')) !== 'folder' || !existsSync(config)) return false;
  // One from before clones said so got to the end of a setup.
  return (
    git(['config', '--file', config, '--get', OURS], { stdio: 'ignore' }).status === 0 ||
    existsSync(join(root, 'ready', 'source'))
  );
}

/** Puts commit `rev` of `source` in `root`, with `patch` on top. Throws when it can't. */
export function getSource({ root, rev, source, patch }) {
  const run = (args) => {
    const { status, error } = git(args, { cwd: root });
    if (error || status !== 0) throw new Error(`git ${args.join(' ')} failed${error ? `: ${error.message}` : ''}`);
  };
  const folder = join(root, '.git');
  if (kind(root) === 'other') throw new Error(`${root} is not a folder. Move it away and run this again.`);
  if (free(root)) {
    const { status, error } = git(['init', '--template=', '--quiet', root]);
    if (error || status !== 0) throw new Error(`git init ${root} failed${error ? `: ${error.message}` : ''}`);
    const set = (name, value) => run(['config', '--file', join(folder, 'config'), name, value]);
    // The patch has Unix line endings, so on Windows too the files it changes need them.
    set('core.autocrlf', 'false');
    set(OURS, 'true');
  }
  if (!ours(root)) {
    throw new Error(
      `${root} holds something that this did not make, or did not finish making. Nothing was changed.\n` +
        `If there is nothing in it that you want to keep, delete that folder and run this again.`
    );
  }
  const here = ['--git-dir', folder, '--work-tree', root];
  const has = git([...here, 'cat-file', '-e', `${rev}^{commit}`], { cwd: root, stdio: 'ignore' }).status === 0;
  if (!has) run([...here, 'fetch', '--quiet', '--depth=1', source, rev]);
  run([...here, 'checkout', '--quiet', '--force', '--detach', rev]);
  run([...here, 'apply', patch]);
}
