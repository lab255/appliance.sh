import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Talk, type Message } from '../src/talk.ts';

type One = { double(n: number): number; never(its: undefined, over: AbortSignal): Promise<void>; fails(): void };
type Other = { name(): string };

/** Two that talk, and all that was said. Each message goes as text, and later, as over a pipe. */
function two() {
  const said: Message[] = [];
  let gone = false;
  const to = (other: () => { hear(message: Message): void }) => (message: Message) => {
    said.push(message);
    const text = JSON.stringify(message);
    setImmediate(() => other().hear(JSON.parse(text)));
  };
  const one: Talk<One, Other> = new Talk<One, Other>(
    to(() => other),
    {
      double: (n) => 2 * n,
      never: (_its, over) =>
        new Promise((_, no) => over.addEventListener('abort', () => (no(new Error()), (gone = true)))),
      fails() {
        throw new Error('no disk');
      },
    }
  );
  const other: Talk<Other, One> = new Talk<Other, One>(
    to(() => one),
    { name: () => 'other' }
  );
  return { one, other, said, isGone: () => gone };
}
const settle = async () => {
  for (let n = 0; n < 5; n++) await new Promise((done) => setImmediate(done));
};

test('each asks the other, and gets its own answer', async () => {
  const { one, other } = two();
  assert.deepEqual(await Promise.all([other.ask('double', 2), one.ask('name'), other.ask('double', 5)]), [
    4,
    'other',
    10,
  ]);
  await assert.rejects(other.ask('fails'), { message: 'no disk' });
});

test('what the other side does not know is said, also if every object has it', async () => {
  const { other } = two();
  for (const name of ['more', 'constructor', '__proto__', 'toString'])
    await assert.rejects(other.ask(name as 'double', 1), { message: `there is no ${name}` });
});

test('a question that is over is taken back, and not answered', async () => {
  const { other, said, isGone } = two();
  const over = new AbortController();
  const asked = other.ask('never', undefined, over.signal);
  await settle();
  assert.equal(isGone(), false);
  over.abort();
  await assert.rejects(asked, { message: 'it is over' });
  await settle();
  assert.equal(isGone(), true);
  assert.deepEqual(said, [{ ask: 'never', id: 1, its: undefined }, { over: 1 }]);
  await assert.rejects(other.ask('never', undefined, over.signal));
  assert.equal(said.length, 2);
});

test('once the other side is gone, nobody waits for it', async () => {
  const { one, other, said, isGone } = two();
  const asked = other.ask('never');
  await settle();
  other.end();
  await assert.rejects(asked, { message: 'nobody is there' });
  await assert.rejects(other.ask('double', 1), { message: 'nobody is there' });
  one.end();
  await settle();
  assert.equal(isGone(), true);
  assert.equal(said.length, 1);
});
