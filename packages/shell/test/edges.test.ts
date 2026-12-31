// A button starts where the text or the box above it does, also on a Mac. See edges.ts.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { ABOUT, BROWSE, BUILD, INSTALLED, PLUGINS, SELF, SETTINGS } from '../src/applets.ts';
import { DemoHost } from '../src/demo-host.ts';
import { addNote, newBoard } from '../src/model.ts';
import { Edges } from './edges.ts';
import { furnish } from './homes.ts';

let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
const edges = new Edges();
let wrong = 0;
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send: (ops: string) => edges.take(JSON.parse(ops)),
  report: (what: string, error: unknown) => {
    wrong++;
    console.error(what, error);
  },
  attach: (its: typeof runtime) => (runtime = its),
  teardown() {},
};
const aluminium = new URL('../.aluminium/packages/aluminium-ts/index.js', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' ? { url: aluminium, shortCircuit: true } : next(name, context),
});
const { app } = await import('../src/ui.ts');
const host = new DemoHost();
const desk = app(host, { mac: true });
after(() => desk.close());
runtime!.loaded();
runtime!.capabilities('{}');
runtime!.start();

const until = async (what: string, ready: () => unknown) => {
  for (const end = Date.now() + 5000; Date.now() < end; await new Promise((r) => setTimeout(r, 2))) if (ready()) return;
  assert.fail(`never: ${what}`);
};
const { store } = host;
const { open, browse } = store;
const about = (id: string) => {
  desk.go(BROWSE);
  desk.go(ABOUT + id);
};
const fails = async () => {
  throw new Error('it did not say why');
};

/** How to get there, and a button that is there right below or above a text or a box. */
const PLACES: Record<string, [go: () => unknown, button: string]> = {
  'the first page of the Catalogue': [() => desk.go(BROWSE), 'home.ours.notes-suite.get'],
  'a list that is old': [
    async () => {
      furnish(host, 'old');
      await desk.shelf.browse();
    },
    'browse.offline.again',
  ],
  'no list': [
    async () => {
      Object.assign(store, { browse: fails });
      desk.shelf.listings.set(null);
      await desk.shelf.browse();
    },
    'browse.trouble.again',
  ],
  'an app to get': [
    async () => {
      Object.assign(store, { browse });
      await desk.shelf.browse();
      about('recipe-box');
    },
    'app.get',
  ],
  'the way back from it': [() => {}, 'app.back'],
  'what it asks for': [
    () => desk.shelf.get(desk.shelf.listings.peek()!.find(({ id }) => id === 'recipe-box')!),
    'consent.cancel',
  ],
  'an app that is here': [
    () => {
      desk.shelf.asking.set(null);
      about('journal');
    },
    'app.get',
  ],
  'an app that did not open': [
    () => {
      Object.assign(store, { open: fails });
      desk.openApp('journal');
    },
    'player.again',
  ],
  'an app nobody vouches for': [
    () => {
      Object.assign(store, { open: async () => ({ name: 'Journal', publisher: 'Someone', subject: 'a' }) });
      desk.go(BROWSE);
      desk.openApp('journal');
    },
    'player.cancel',
  ],
  'what else there is': [
    () => {
      Object.assign(store, { open });
      desk.go(BUILD);
    },
    'build.on',
  ],
  Settings: [() => desk.go(SETTINGS), ''],
  Installed: [() => desk.go(INSTALLED), ''],
  Agents: [() => desk.go('agents'), 'agents.codex.add'],
  Plugins: [() => desk.go(PLUGINS), 'plugins.review'],
  'a new project': [() => desk.go('new'), 'new.create'],
  'a project': [() => desk.go('appliance:corner-shop'), 'run.dev'],
  'the comments on a card': [() => desk.open({ part: 'block.tests', spot: null, about: 'part' }), ''],
  'all comments': [
    async () => {
      await desk.edit((board) => void addNote(board, 'block.tests', 'Say which failed'));
      desk.closeComments();
      desk.listing.set(true);
    },
    '',
  ],
  'a new board to look over': [() => desk.current()!.proposal.set(newBoard('Corner Shop')), 'comments.use'],
  'the details of a card': [() => desk.customize('tests'), ''],
  'changes to Appliance itself': [
    async () => {
      desk.customize(null);
      await host.change(SELF, () => newBoard('Appliance'));
      await desk.load();
      const live = desk.all.peek().find(({ name }) => name === SELF)!;
      live.edits.set(await host.self.changes(SELF));
      desk.go(`appliance:${SELF}`);
    },
    'review.use',
  ],
};

for (const width of [1120, 380])
  test(`a button starts where what is above it does, ${width} wide`, async (t) => {
    await until('the lists', () => desk.shelf.owned.peek() && desk.shelf.listings.peek() && desk.all.peek().length);
    runtime.dispatch([{ Window: { window: 1, kind: { Resized: { width, height: 760 } } } }]);
    for (const [name, [go, button]] of Object.entries(PLACES))
      await t.test(name, async () => {
        await go();
        if (button) await until(button, () => edges.has(button));
        else await new Promise((done) => setTimeout(done, 100));
        // Without what lines them up, that one is further in. Else nothing was looked at.
        if (button)
          assert.ok(
            edges.apart(false).some(({ id }) => id === button),
            button
          );
        assert.deepEqual(edges.apart(), []);
      });
    assert.equal(wrong, 0);
  });
