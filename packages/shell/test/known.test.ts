import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { failsOn } from './known.ts';

test('a known failure counts only while it fails, and for its reason', async () => {
  const said: unknown[] = [];
  const t = { todo: (why: string) => said.push(why) } as unknown as TestContext;
  const fault = { why: 'no terminal', error: { message: 'not a terminal' } };
  const here = (run: () => Promise<void>) => failsOn({ [process.platform]: fault }, run)(t);

  await here(() => Promise.reject(new Error('not a terminal')));
  assert.deepEqual(said, ['no terminal']);
  await assert.rejects(
    here(async () => undefined),
    /works now.*no terminal/
  );
  await assert.rejects(
    here(() => Promise.reject(new Error('not a terminal, and more'))),
    /and more/
  );
  assert.equal(said.length, 1);

  const events = { why: 'no signal', error: { actual: ['opened', 'ended 1'] } };
  const launch = (seen: string[]) =>
    failsOn({ [process.platform]: events }, async () => assert.deepEqual(seen, ['opened', 'closed', 'ended 0']))(t);
  await launch(['opened', 'ended 1']);
  assert.equal(said.length, 2);
  await assert.rejects(launch(['ended 1']), /strictly deep-equal/, 'another crash');

  const run = async () => undefined;
  assert.equal(failsOn({}, run), run, 'elsewhere it is a test like any other');
});
