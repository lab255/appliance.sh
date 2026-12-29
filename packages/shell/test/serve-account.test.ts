import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Unsure } from '../src/host.ts';
import { Account, type Who } from '../src/serve/account.ts';

const settle = () => new Promise((done) => setImmediate(done));

/** A command that answers when it is told to. */
function slow() {
  const out: ((who: Who | null | Error) => void)[] = [];
  const over: string[] = [];
  const account = new Account(
    () => new Promise((done, failed) => out.push((who) => (who instanceof Error ? failed(who) : done(who))))
  );
  account.over = () => void over.push('over');
  account.unsure = () => void over.push('unsure');
  return { account, out, over };
}

test('there is one request at a time, and none that began before it was asked for does', async () => {
  const { account, out } = slow();
  const heard: unknown[] = [];
  const read = (name: string) => void account.read().then((who) => heard.push([name, who?.subject ?? null]));
  read('first');
  await settle();
  read('second');
  read('third');
  await settle();
  assert.equal(out.length, 1);
  out[0]({ subject: 'before', signIn: '1' });
  await settle();
  assert.deepEqual(heard, [['first', 'before']]);
  assert.equal(out.length, 2, 'one for both that came since');
  out[1](null);
  await settle();
  assert.deepEqual(heard.slice(1), [
    ['second', null],
    ['third', null],
  ]);
});

test('one that fails does not keep the next', async () => {
  const { account, out } = slow();
  const first = account.read();
  await settle();
  const second = account.read();
  out[0](new Error('no answer'));
  await assert.rejects(first, /no answer/);
  await settle();
  const who = { subject: 'person', signIn: '1' };
  out[1](who);
  assert.deepEqual(await second, who);
});

test('any other sign-in is the end of the one before, and that is said before the answer', async () => {
  const { account, out, over } = slow();
  const says = async (who: Who | null | Error) => {
    const answer = account.read().then(
      () => void over.push('read'),
      () => undefined
    );
    await settle();
    out.at(-1)!(who);
    await answer;
    return over.splice(0);
  };
  const one = { subject: 'person', signIn: '1' };
  assert.deepEqual(await says(one), ['read']);
  assert.deepEqual(await says({ ...one }), ['read']);
  assert.deepEqual(await says(new Error('no answer')), []);
  assert.deepEqual(await says(one), ['read']);
  assert.deepEqual(await says({ ...one, signIn: '2' }), ['over', 'read']);
  assert.deepEqual(await says(null), ['over', 'read']);
  assert.deepEqual(await says(null), ['read']);
  assert.deepEqual(await says(one), ['over', 'read']);
  // One that can’t be told apart is not the same as the one before, also if that could not be either.
  assert.deepEqual(await says(new Unsure()), ['unsure']);
  assert.deepEqual(await says(new Unsure()), ['unsure']);
  assert.deepEqual(await says({ ...one, signIn: '3' }), ['read'], 'there is none before it');
});
