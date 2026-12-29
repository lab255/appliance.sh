// The shell on sample data, with its toolbar in the window as on a Mac.
import { registerHooks } from 'node:module';
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';

registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' && context.parentURL?.endsWith('/src/parts.ts')
      ? { url: new URL('./toolbar.ts', import.meta.url).href, shortCircuit: true }
      : next(name, context),
});
const { app } = await import('../src/ui.ts');

const desk = app(new DemoHost(), { mac: true });
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = (event) => desk.go((event as unknown as { data: string }).data);
