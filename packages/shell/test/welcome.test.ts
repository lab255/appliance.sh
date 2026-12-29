// The welcome is for who has nothing here yet, and is shown once.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { parsePrefs, type Prefs } from '../src/applets.ts';
import { DemoHost } from '../src/demo-host.ts';
import { Unreachable } from '../src/host.ts';

// Without a window: nothing here is drawn.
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
const { Desk } = await import('../src/desk.ts');

/** Open it on a computer that has this, and say whether it welcomes. `saved`: what is chosen there, as it is kept. */
async function opened(
  saved: { prefs: string | null },
  installed: 'nothing' | 'an app' | 'unknown',
  catalogue: 'there' | 'old' | 'away' = 'there'
) {
  const host = new DemoHost();
  host.prefs = async () => parsePrefs(saved.prefs);
  host.savePrefs = async (change: Partial<Prefs>) => {
    saved.prefs = JSON.stringify({ ...parsePrefs(saved.prefs), ...change });
  };
  const { store } = host;
  const some = store.installed.bind(store);
  store.installed = async () => {
    if (installed === 'unknown') throw new Error('it did not say why');
    return installed === 'nothing' ? [] : some();
  };
  const browse = store.browse.bind(store);
  store.browse = async () => {
    if (catalogue === 'away') throw new Unreachable('it did not answer');
    return { ...(await browse()), stale: catalogue === 'old' };
  };
  const desk = new Desk(host);
  await desk.begin();
  return desk.welcome.peek();
}

test('who opens it for the first time is welcomed, and not again', async () => {
  const saved = { prefs: null };
  assert.equal(await opened(saved, 'nothing'), true);
  assert.equal(await opened(saved, 'nothing'), false);
});

test('who has an app or builds already is not', async () => {
  assert.equal(await opened({ prefs: null }, 'an app'), false);
  assert.equal(await opened({ prefs: '{"workspace":true}' }, 'nothing'), false);
});

test('while it is not known what is installed, that is left for the next time', async () => {
  const saved = { prefs: null };
  assert.equal(await opened(saved, 'unknown'), false);
  assert.equal(await opened(saved, 'nothing'), true);
});

test('nor is anyone without the Catalogue, until the next time that it is there', async () => {
  const saved = { prefs: null };
  assert.equal(await opened(saved, 'nothing', 'away'), false);
  assert.equal(await opened(saved, 'nothing', 'old'), false);
  assert.equal(saved.prefs, null);
  assert.equal(await opened(saved, 'nothing'), true);
});
