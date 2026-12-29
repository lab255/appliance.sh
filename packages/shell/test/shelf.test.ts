// What may be installed after a question, whatever the page shows of it.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { beforeEach, test } from 'node:test';
import type { Failures as AnyFailures } from '../src/failures.ts';
import type { Consent, Listing, Need, Question, Shelf as AnyShelf, Store } from '../src/shelf.ts';
import { words } from '../src/words.ts';

/** The questions that the system shows, and what a person does with them. */
const alerts: number[] = [];
/** What each of them says. */
const said: string[] = [];
let runtime: { dispatch(events: object[]): void };
// Without a window: what it would show goes nowhere.
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send(json: string) {
    for (const op of JSON.parse(json) as { ShowAlert?: { id: number; options: { message: string } } }[])
      if (op.ShowAlert) {
        alerts.push(op.ShowAlert.id);
        said.push(op.ShowAlert.options.message);
      }
  },
  report: (what: string, error: unknown) => assert.fail(`${what}: ${error}`),
  attach: (its: typeof runtime) => void (runtime = its),
  teardown() {},
};
const aluminium = new URL('../.aluminium/packages/aluminium-ts/index.js', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' ? { url: aluminium, shortCircuit: true } : next(name, context),
});
const { Shelf } = await import('../src/shelf.ts');
const { Failures } = await import('../src/failures.ts');
const { Changed } = await import('../src/host.ts');
const { hearShellEvents } = await import('../src/parts.ts');
hearShellEvents();

const JOURNAL = { id: 'journal', source: 'https://example.org/journal.zip', digest: 'sha256:1', categories: [] };
const NEEDS: Need[] = [
  { id: 'net', text: 'Connect', required: true },
  { id: 'mount:own', text: 'Keep files', required: false },
  { id: 'mount:photos', text: 'Read a folder', required: false, notYet: true },
];
let listing = JOURNAL;
let asked: [source: string, consent: Consent][];
let answers: (() => void)[];
let shelf: AnyShelf;
let failures: AnyFailures;
/** Asked in place of the permissions. */
let publisher: Question | null;
/** The digest of the app's file at any path. */
let there: string;
beforeEach(async () => {
  [listing, asked, answers, publisher, there] = [JOURNAL, [], [], null, 'sha256:own'];
  alerts.length = said.length = 0;
  failures = new Failures(() => '');
  const store = {
    browse: async () => ({ listings: [listing as unknown as Listing], stale: false }),
    installed: async () => [],
    refused: () => false,
    install: async (source: string, consent: Consent) => {
      asked.push([source, consent]);
      await new Promise<void>((answer) => answers.push(answer));
      const digest = source === '/own.zip' ? there : consent.digest;
      if (consent.digest && consent.digest !== digest) throw new Changed('another');
      if (publisher && !consent.unknown) return { ...publisher, digest };
      return consent.needs ? null : { about: 'needs', name: 'one', needs: NEEDS, digest };
    },
  } as Partial<Store> as Store;
  shelf = new Shelf(store, failures);
  await shelf.browse();
});
/** The command is done. */
const answer = async (doing: Promise<void>) => {
  answers.pop()!();
  await doing;
};

test('nothing is allowed that does nothing yet, whatever its box says', async () => {
  await answer(shelf.get(shelf.listings.peek()![0]));
  for (const { chosen } of shelf.asking.peek()!.needs) chosen.set(true);
  shelf.agree();
  assert.deepEqual(asked.at(-1), [JOURNAL.source, { digest: 'sha256:1', needs: ['net', 'mount:own'] }]);
});

test('the path of a file stays the one that is asked about, until there is an answer', async () => {
  shelf.file.set(' /own.zip ');
  const doing = shelf.install('/own.zip');
  assert.ok(shelf.adding.peek());
  await answer(doing);
  assert.ok(shelf.asking.peek() && shelf.adding.peek());
  shelf.asking.set(null);
  assert.ok(!shelf.adding.peek());

  // It is typed over while a question of the system's is up, which is then agreed to.
  shelf.file.set('/another.zip');
  await answer(shelf.install('/own.zip', { unknown: true }));
  assert.equal(shelf.file.peek(), '/own.zip');
  assert.ok(shelf.adding.peek());
  assert.equal(asked.at(-1)![0], '/own.zip');
});

test('a question ends when the Catalogue has another file, and only then', async () => {
  shelf.look('journal');
  await answer(shelf.get(shelf.listings.peek()![0]));
  await shelf.browse();
  assert.ok(shelf.asking.peek() && !shelf.stopped.peek());
  listing = { ...JOURNAL, digest: 'sha256:2' };
  await shelf.browse();
  assert.equal(shelf.asking.peek(), null);
  assert.deepEqual(shelf.stopped.peek(), { id: 'journal', why: null });

  // Also if that is at another address.
  await answer(shelf.get(shelf.listings.peek()![0]));
  shelf.stopped.set(null);
  listing = { ...JOURNAL, source: 'https://example.org/journal-2.zip', digest: 'sha256:3' };
  await shelf.browse();
  assert.equal(shelf.asking.peek(), null);
  assert.deepEqual(shelf.stopped.peek(), { id: 'journal', why: null });

  // The list is newer by the time that the command asks.
  const doing = shelf.get(shelf.listings.peek()![0]);
  listing = JOURNAL;
  await shelf.browse();
  await answer(doing);
  assert.equal(shelf.asking.peek(), null);
  assert.deepEqual(shelf.stopped.peek(), { id: 'journal', why: null });

  // What is asked about a file has nothing to do with the list.
  await answer(shelf.install('/own.zip'));
  await shelf.browse();
  assert.equal(shelf.asking.peek()?.what.source, '/own.zip');
});

test('what was allowed does not count after another question about the publisher', async () => {
  await answer(shelf.get(shelf.listings.peek()![0]));
  // The app that it was to replace is gone by now.
  publisher = { about: 'publisher', name: 'one', publisher: 'Someone', signed: true, replaced: 'none' };
  shelf.agree();
  answers.pop()!();
  while (!alerts.length) await new Promise((later) => setImmediate(later));
  assert.deepEqual(asked.at(-1)![1].needs, ['net']);
  publisher = null;
  runtime.dispatch([{ Alert: { id: alerts.at(-1), button: 0 } }]);
  assert.deepEqual(asked.at(-1), [JOURNAL.source, { digest: 'sha256:1', unknown: true, replaced: 'none' }]);
  while (!answers.length) await new Promise((later) => setImmediate(later));
  answers.pop()!();
  while (!shelf.asking.peek()) await new Promise((later) => setImmediate(later));
  assert.equal(shelf.asking.peek()!.needs.length, NEEDS.length);
});

/** The command is asked something new by what was just done, and is done with it. */
const next = async () => {
  await until(() => answers.length > 0);
  answers.pop()!();
};
const until = async (ready: () => boolean) => {
  for (const end = Date.now() + 5000; !ready(); await new Promise((later) => setImmediate(later)))
    assert.ok(Date.now() < end, `never: ${ready}`);
};

test('each answer about a file is about the one that was there when it was asked about', async () => {
  publisher = { about: 'publisher', name: 'one', publisher: 'Someone', signed: false, replaced: 'none' };
  await answer(shelf.install('/own.zip'));
  assert.deepEqual(asked, [['/own.zip', {}]]);
  await until(() => alerts.length === 1);
  runtime.dispatch([{ Alert: { id: alerts[0], button: 0 } }]);
  await next();
  await until(() => !!shelf.asking.peek());
  const yes = { unknown: true, replaced: 'none', digest: 'sha256:own' };
  assert.deepEqual(asked.at(-1), ['/own.zip', yes]);
  assert.ok(!shelf.asking.peek()!.changed);
  // A list of the Catalogue says nothing about it.
  await shelf.browse();
  shelf.agree();
  assert.deepEqual(asked.at(-1), ['/own.zip', { ...yes, needs: ['net'] }]);
  await next();
  await until(() => !shelf.busy.peek());
  assert.ok(!shelf.asking.peek() && !failures.at(''));
});

test('all is asked again about another file at that path, and it says why', async () => {
  publisher = { about: 'publisher', name: 'one', publisher: 'Someone', signed: false, replaced: 'none' };
  await answer(shelf.install('/own.zip', { unknown: true }));
  assert.ok(shelf.asking.peek());
  assert.ok(!said.length);
  there = 'sha256:other';
  shelf.agree();
  await next();
  await next();
  await until(() => alerts.length === 1);
  // Nothing that was agreed to before.
  assert.deepEqual(asked.at(-1), ['/own.zip', {}]);
  assert.ok(!shelf.asking.peek());
  assert.ok(said[0].startsWith(words.asks.changed));
  runtime.dispatch([{ Alert: { id: alerts[0], button: 0 } }]);
  await next();
  await until(() => !!shelf.asking.peek());
  assert.deepEqual(asked.at(-1)![1], { unknown: true, replaced: 'none', digest: 'sha256:other' });
  // This one follows from that answer.
  assert.ok(!shelf.asking.peek()!.changed);

  // Also where the permissions are the only question.
  [publisher, there] = [null, 'sha256:third'];
  shelf.agree();
  await next();
  await next();
  await until(() => !!shelf.asking.peek()?.changed);
  assert.deepEqual(shelf.asking.peek()!.consent, { digest: 'sha256:third' });
});
