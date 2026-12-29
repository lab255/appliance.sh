// What a browser runs in place of a worker of another program, step by step.
// What browsers make of it is in serve-planted.test.ts.

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { KEPT_IN } from '../src/serve/api.ts';
import { LAST_WORKER } from '../src/serve/worker.ts';

const settle = () => new Promise((done) => setImmediate(done));

/** The script in a browser that keeps these databases. `held`: a page does not let go of them. */
async function run(t: TestContext, { lists = true, held = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const did: string[] = [];
  const hears = new Map<string, (event: object) => void>();
  let gone!: (value: boolean) => void;
  runInNewContext(LAST_WORKER, {
    setTimeout,
    addEventListener: (name: string, hear: () => void) => hears.set(name, hear),
    skipWaiting: () => did.push('skipWaiting'),
    registration: { unregister: () => (did.push('unregister'), new Promise((done) => (gone = done))) },
    caches: { keys: async () => ['a', 'b'], delete: async (name: string) => did.push(`cache ${name}`) },
    indexedDB: {
      ...(lists && { databases: async () => [{ name: 'other' }] }),
      deleteDatabase(name: string) {
        did.push(`database ${name}`);
        const asked = { onsuccess() {} };
        if (!held) setImmediate(() => asked.onsuccess());
        return asked;
      },
    },
  });
  assert.deepEqual([...hears.keys()], ['install', 'activate'], 'it answers for no page, and hears none');
  hears.get('install')!({});
  let is = 'waits';
  hears.get('activate')!({ waitUntil: (work: Promise<unknown>) => void work.then(() => (is = 'over')) });
  // It waits for nothing before it goes, and the key was asked for by then: a browser can end it right after.
  assert.deepEqual(did, ['skipWaiting', `database ${KEPT_IN}`, 'unregister']);
  await settle();
  assert.equal(is, 'waits');
  gone(true);
  for (let n = 0; n < 5; n++) await settle();
  return { did: did.sort(), is: () => is };
}

test('it goes at once, and takes along what another program can have left', async (t) => {
  const { did, is } = await run(t);
  assert.deepEqual(did, ['cache a', 'cache b', `database ${KEPT_IN}`, 'database other', 'skipWaiting', 'unregister']);
  assert.equal(is(), 'over');
});

test('the key goes also where a browser does not say what it keeps', async (t) => {
  const { did, is } = await run(t, { lists: false });
  assert.ok(did.includes(`database ${KEPT_IN}`));
  assert.equal(is(), 'over');
});

test('a page that holds on to a database holds it up for a second at most', async (t) => {
  const { is } = await run(t, { held: true });
  assert.equal(is(), 'waits');
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(is(), 'over');
});
