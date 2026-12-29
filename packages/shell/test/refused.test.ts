// Once a list could not be verified, nothing from the Catalogue is installed
// until a later check works: in no window, and after no answer to a question.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Applet } from '../src/applets.ts';
import type { Desk } from '../src/desk.ts';

const cli = [process.execPath, fileURLToPath(new URL('./appliance-stand-in.mjs', import.meta.url))];
const home = await realpath(await mkdtemp(join(tmpdir(), 'appliance-refused-')));
const marker = join(home, '.appliance/shell-catalogue-refused');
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
const says = (problem?: string, slow = 0) => {
  process.env.CATALOGUE_SAVED = 'yes';
  process.env.CATALOGUE_SLOW = String(slow);
  if (problem) process.env.CATALOGUE_PROBLEM = problem;
  else delete process.env.CATALOGUE_PROBLEM;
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

afterEach(() => rm(marker, { force: true }));
after(() => rm(home, { recursive: true, force: true }));

test('an install that is asked for while that is so fails, before the command is run', async () => {
  const store = new DesktopStore(cli, marker);
  assert.equal((await store.install(SOURCE, {}))?.about, 'needs');
  await writeFile(marker, '');
  // Nothing was read in this window. Neither the first try nor the one after a yes gets by.
  for (const consent of [{}, NEEDS, { unknown: true, ...NEEDS }])
    await assert.rejects(store.install(SOURCE, consent), Unverified);
  assert.deepEqual(await installed(), {});
  // A file is not from there.
  const own = join(home, 'own.zip');
  await writeFile(own, '');
  assert.equal((await store.install(own, {}))?.about, 'publisher');
  await rm(marker);
  assert.equal((await store.install(SOURCE, {}))?.about, 'needs');
});

test('what one window was told holds in the other, also once it has the Catalogue too', async () => {
  says('unreachable');
  const workspace = await window('workspace');
  const { shelf } = workspace;
  assert.equal(shelf.stale.peek(), false);
  await shelf.install(SOURCE);
  assert.equal(shelf.asking.peek()?.source, SOURCE);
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
  await writeFile(marker, '');
  await shelf.install(SOURCE, NEEDS);
  assert.deepEqual(await installed(), {});
  assert.ok(shelf.stale.peek() && shelf.refused.peek());
});

test('only a check that began after it ends it', async () => {
  const [one, other] = [1, 2].map(() => new DesktopStore(cli, marker));
  says(undefined, 1500);
  const early = one.browse();
  says('unverified');
  await other.browse();
  assert.equal((await early).refused, true);
  assert.equal(one.refused(), true);
  says();
  assert.equal((await one.browse()).refused, false);
  assert.equal(other.refused(), false);
  // One from a clock that was wrong does not last for ever.
  await writeFile(marker, '');
  await utimes(marker, new Date(2099, 1), new Date(2099, 1));
  await one.browse();
  assert.equal(one.refused(), false);
});

test('where it can’t be kept, the window that was told knows it all the same', async () => {
  await writeFile(join(home, 'file'), '');
  const store = new DesktopStore(cli, join(home, 'file/refused'));
  assert.equal(store.refused(), false);
  says('unverified');
  await store.browse();
  await assert.rejects(store.install(SOURCE, {}), Unverified);
  says();
  await store.browse();
  assert.equal(store.refused(), false);
});
