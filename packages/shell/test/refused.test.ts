// Once a list could not be verified, nothing from the Catalogue is installed
// until a later check works: in no window, and after no answer to a question.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import promises, { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Applet } from '../src/applets.ts';
import type { Desk } from '../src/desk.ts';

const cli = [process.execPath, fileURLToPath(new URL('./appliance-stand-in.mjs', import.meta.url))];
const home = await realpath(await mkdtemp(join(tmpdir(), 'appliance-refused-')));
const refusals = join(home, '.appliance/shell-catalogue-refused');
const refuse = async () => {
  await mkdir(refusals, { recursive: true });
  await writeFile(join(refusals, `refused-${randomUUID()}`), '');
};
process.env.HOME = process.env.USERPROFILE = home;
delete process.env.FORCE_COLOR;
await mkdir(join(home, '.appliance'));
await writeFile(join(home, '.appliance/shell-window.json'), JSON.stringify({ workspace: true, together: false }));

// The windows' state, without the windows: what they would show goes nowhere.
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send() {},
  report: (what: string, error: unknown) => assert.fail(`${what}: ${error}`),
  attach() {},
  teardown() {},
};
const aluminium = new URL('../.aluminium/packages/aluminium-ts/index.js', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' ? { url: aluminium, shortCircuit: true } : next(name, context),
});
const { Desk: AnyDesk } = await import('../src/desk.ts');
const { DesktopHost } = await import('../src/desktop-host.ts');
const { DesktopStore } = await import('../src/desktop-store.ts');
const { Unverified } = await import('../src/host.ts');

/** What the command says about the next lists. Without `problem`, they are new and good. */
const says = (problem?: string) => {
  process.env.CATALOGUE_SAVED = 'yes';
  if (problem) process.env.CATALOGUE_PROBLEM = problem;
  else delete process.env.CATALOGUE_PROBLEM;
};
/** `begin` a check whose answer waits until what this returns is called. */
const slowly = async <T>(begin: () => Promise<T>) => {
  const slow = join(home, 'slow-search');
  await writeFile(slow, '');
  const answer = begin();
  while (!existsSync(`${slow}-now`)) await new Promise((r) => setTimeout(r, 10));
  return async () => {
    await rm(`${slow}-now`);
    return answer;
  };
};
const window = async (applet: Applet): Promise<Desk> => {
  process.env.APPLIANCE_SHELL_APPLET = applet;
  const desk = new AnyDesk(new DesktopHost({ cli, home }));
  await desk.begin();
  return desk;
};
const off = ({ shelf }: Desk) => shelf.stale.peek() && shelf.refused.peek();
const SOURCE = 'https://example.org/journal.zip';
const NEEDS = { needs: ['mount:data'] };
const installed = async () => JSON.parse(await readFile(join(home, 'apps.json'), 'utf8').catch(() => '{}'));

afterEach(() => rm(refusals, { recursive: true, force: true }));
after(() => rm(home, { recursive: true, force: true }));

test('an install that is asked for while that is so fails, before the command is run', async () => {
  const store = new DesktopStore(cli, refusals);
  assert.equal((await store.install(SOURCE, { digest: 'sha256:1' }))?.about, 'needs');
  await refuse();
  // Nothing was read in this window. Neither the first try nor the one after a yes gets by.
  for (const consent of [{}, NEEDS, { unknown: true, ...NEEDS }])
    await assert.rejects(store.install(SOURCE, { digest: 'sha256:1', ...consent }), Unverified);
  assert.deepEqual(await installed(), {});
  // A file is not from there.
  const own = join(home, 'own.zip');
  await writeFile(own, '');
  assert.equal((await store.install(own, {}))?.about, 'publisher');
  await rm(refusals, { recursive: true });
  assert.equal((await store.install(SOURCE, { digest: 'sha256:1' }))?.about, 'needs');
});

test('what one window was told holds in the other, also once it has the Catalogue too', async () => {
  says('unreachable');
  const workspace = await window('workspace');
  const { shelf } = workspace;
  assert.equal(shelf.stale.peek(), false);
  await shelf.install(SOURCE);
  assert.equal(shelf.asking.peek()?.what.source, SOURCE);
  says('unverified');
  const catalogue = await window('catalogue');
  assert.ok(off(catalogue) && !off(workspace));

  await workspace.setTogether(true);
  workspace.go('browse');
  assert.equal(workspace.applet.peek(), 'catalogue');
  assert.ok(off(workspace), 'nothing can be got in the window that is left');
  await shelf.install(SOURCE, NEEDS);
  assert.equal(shelf.asking.peek(), null);
  assert.deepEqual(await installed(), {});

  // The saved list again is no new one. A new one ends it, for both.
  says('unreachable');
  await shelf.browse();
  assert.ok(off(workspace));
  says();
  await shelf.browse();
  assert.ok(!off(workspace));
  await catalogue.shelf.browse();
  assert.ok(!off(catalogue));
  await shelf.install(SOURCE, NEEDS);
  assert.equal(Object.keys(await installed()).length, 1);
});

test('a yes gets nothing if it was refused since, even if the window does not know', async () => {
  says();
  const { shelf } = await window('catalogue');
  await shelf.install('https://example.org/journal.zip');
  assert.ok(shelf.asking.peek());
  await rm(join(home, 'apps.json'), { force: true });
  await refuse();
  await shelf.install(SOURCE, NEEDS);
  assert.deepEqual(await installed(), {});
  assert.ok(shelf.stale.peek() && shelf.refused.peek());
});

test('only a check that began after it ends it', async () => {
  const [one, other] = [1, 2].map(() => new DesktopStore(cli, refusals));
  // Also if all of it is at the same time, by the clock.
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    says('unverified');
    await other.browse();
    says();
    const early = await slowly(() => one.browse());
    says('unverified');
    await other.browse();
    assert.equal((await early()).refused, true);
    assert.equal(one.refused(), true);
    says();
    assert.equal((await one.browse()).refused, false);
    assert.equal(other.refused(), false);
  } finally {
    mock.timers.reset();
  }
});

test('nor does one that is just about to end an earlier one', async () => {
  const [one, other] = [1, 2].map(() => new DesktopStore(cli, refusals));
  says('unverified');
  await other.browse();
  const { rm: remove } = promises;
  let [reach, resume] = [() => {}, () => {}];
  const reached = new Promise<void>((done) => (reach = done));
  const resumed = new Promise<void>((done) => (resume = done));
  promises.rm = async (...what) => {
    reach();
    await resumed;
    return remove(...what);
  };
  syncBuiltinESMExports();
  try {
    says();
    const good = one.browse();
    await reached;
    says('unverified');
    await other.browse();
    resume();
    assert.equal((await good).refused, true);
  } finally {
    promises.rm = remove;
    syncBuiltinESMExports();
  }
  assert.deepEqual([one.refused(), other.refused()], [true, true]);
  says('unreachable');
  assert.equal((await new DesktopStore(cli, refusals).browse()).refused, true);
});

test('a yes gets nothing if another window is told just before the command starts', async () => {
  const [one, other] = [1, 2].map(() => new DesktopStore(cli, refusals));
  await rm(join(home, 'apps.json'), { force: true });
  const { mkdtemp: make } = promises;
  let [reach, resume] = [() => {}, () => {}];
  const reached = new Promise<void>((done) => (reach = done));
  const resumed = new Promise<void>((done) => (resume = done));
  let made = '';
  Object.assign(promises, {
    mkdtemp: async (prefix: string) => {
      reach();
      await resumed;
      return (made = await make(prefix));
    },
  });
  syncBuiltinESMExports();
  try {
    says();
    const answer = one.install(SOURCE, { digest: 'sha256:1', ...NEEDS });
    await reached;
    says('unverified');
    await other.browse();
    resume();
    await assert.rejects(answer, Unverified);
  } finally {
    Object.assign(promises, { mkdtemp: make });
    syncBuiltinESMExports();
  }
  assert.deepEqual(await installed(), {});
  assert.ok(made && !existsSync(made));
});

test('nor in another process, and all that are refused at once are kept', async () => {
  /** Another Appliance, which checks this often at once and says whether it is refused then. */
  const run = async (times: number) => {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { DesktopStore } from ${JSON.stringify(new URL('../src/desktop-store.ts', import.meta.url).href)};
        const store = () => new DesktopStore(${JSON.stringify(cli)}, ${JSON.stringify(refusals)});
        await Promise.all(Array.from({ length: ${times} }, () => store().browse()));
        console.log(store().refused());`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    );
    let said = '';
    child.stdout.on('data', (data) => (said += data));
    assert.deepEqual(await once(child, 'close'), [0, null]);
    return said.trim();
  };
  // All of the others are refused while the first is on its way.
  says();
  const good = await slowly(() => run(1));
  says('unverified');
  await Promise.all([run(3), run(3)]);
  assert.equal(await good(), 'true');
  assert.equal((await readdir(refusals)).length, 6);
  says();
  assert.equal(await run(1), 'false');
});

test('what can’t be read counts as refused, until a check works', async () => {
  await writeFile(refusals, 'not a folder');
  const store = new DesktopStore(cli, refusals);
  await assert.rejects(store.install(SOURCE, { digest: 'sha256:1' }), Unverified);
  says('unreachable');
  assert.equal((await store.browse()).refused, true);
  says();
  assert.equal((await store.browse()).refused, false);
});

test('no file but its own is counted or removed, and none through a link', async () => {
  const theirs = join(home, 'theirs');
  const looksLikeOurs = `refused-${randomUUID()}`;
  await mkdir(theirs);
  for (const name of ['note', looksLikeOurs]) await writeFile(join(theirs, name), 'mine');
  const untouched = async () => {
    assert.deepEqual((await readdir(theirs)).sort(), ['note', looksLikeOurs]);
    assert.equal(await readFile(join(theirs, 'note'), 'utf8'), 'mine');
  };
  const store = new DesktopStore(cli, refusals);
  const link = async () => {
    await rm(refusals, { recursive: true, force: true });
    await symlink(theirs, refusals, 'junction');
    assert.equal(store.refused(), true);
  };
  // A check that works takes the link away, and one that fails puts a folder in its place.
  await link();
  says();
  assert.equal((await store.browse()).refused, false);
  await untouched();
  await link();
  says('unverified');
  await store.browse();
  await untouched();
  assert.equal((await readdir(refusals)).length, 1);

  const others = ['.DS_Store', `refused-${'a'.repeat(36)}`];
  for (const name of others) await writeFile(join(refusals, name), '');
  says();
  assert.equal((await store.browse()).refused, false);
  assert.deepEqual((await readdir(refusals)).sort(), others);
});

test(
  'where it can’t be kept, the window that was told knows it all the same',
  {
    skip: process.platform === 'win32' && 'a folder can’t be locked like this there',
  },
  async () => {
    const locked = join(home, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o500);
    const store = new DesktopStore(cli, join(locked, 'refused'));
    assert.equal(store.refused(), false);
    says('unverified');
    await store.browse();
    await assert.rejects(store.install(SOURCE, { digest: 'sha256:1' }), Unverified);
    says();
    await store.browse();
    assert.equal(store.refused(), false);
  }
);
