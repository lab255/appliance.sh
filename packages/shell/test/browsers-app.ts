// The shell on sample data, on a computer where a browser can come in. The test is the program that opened its window.
import { registerHooks } from 'node:module';
import { BroadcastChannel } from 'node:worker_threads';
import type { Shows } from '../src/browser-asks.ts';
import { DemoHost } from '../src/demo-host.ts';
import { DemoStore } from '../src/demo-store.ts';
import { Unsure, type Browsers } from '../src/host.ts';

registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' && context.parentURL?.endsWith('/src/parts.ts')
      ? { url: new URL('./ops.ts', import.meta.url).href, shortCircuit: true }
      : next(name, context),
});
const { app } = await import('../src/ui.ts');

/** What the test answers to each thing that is asked for. An error is thrown, so is `too old`, `wait` is no answer, and `late` comes later. */
const answers: Record<string, unknown> = {};
const door = new BroadcastChannel('shell-door');
door.unref();
const does =
  (name: string) =>
  async (...its: unknown[]): Promise<never> => {
    door.postMessage({ did: [name, ...its] });
    const answer = answers[name];
    if (answer instanceof Object && 'late' in answer) {
      await new Promise((done) => setTimeout(done, 100));
      return answer.late as never;
    }
    while (answers[name] === 'wait') await new Promise((done) => setTimeout(done, 5));
    if (answers[name] === 'too old') throw new Unsure('too old');
    if (answers[name] instanceof Error) throw answers[name];
    return answers[name] as never;
  };
let shows: Shows;
const overs = new Map<number, AbortController>();
door.onmessage = async (event) => {
  const { data } = event as unknown as {
    data: { answers?: object; over?: number; ask?: keyof Shows; id: number; its: never; isOver?: boolean };
  };
  if (data.answers) Object.assign(answers, data.answers);
  if (data.over) overs.get(data.over)!.abort();
  if (!data.ask) return;
  const over = new AbortController();
  overs.set(data.id, over);
  if (data.isOver) over.abort();
  door.postMessage({ said: data.id, value: await shows[data.ask](data.its, over.signal) });
};

class Host extends DemoHost {
  /** An app that is opened has a page. Nothing is there. */
  override readonly store = new DemoStore(() => 'http://localhost:1/');
  readonly browsers: Browsers = {
    begin(its) {
      shows = its;
      door.postMessage({ did: ['begin'] });
    },
    choose: does('choose'),
    address: does('address'),
    takeBack: does('takeBack'),
    end: does('end'),
    isSignedIn: does('isSignedIn'),
    signIn: does('signIn'),
    stopSignIn: does('stopSignIn'),
  };
}
const desk = app(new Host(), { mac: true });
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = (event) => desk.go((event as unknown as { data: string }).data);
