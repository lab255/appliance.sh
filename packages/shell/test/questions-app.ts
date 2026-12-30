// The shell on sample data, with something to ask every question about. It says
// what it was told to do, as that is what no question may do by itself.
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';
import { SELF } from '../src/host.ts';
import { newBoard } from '../src/model.ts';
import { app } from '../src/ui.ts';

const did = new BroadcastChannel('shell-did');
did.unref();

const host = new DemoHost();
await host.change(SELF, () => newBoard('Appliance Desktop'));
for (const name of ['made-running', 'made-stopped']) {
  await host.change(name, () => ({ ...newBoard(name), isolation: 'vm' }));
}
/** Make `on[name]` say so, instead of doing it. */
const say = <T extends object>(on: T, ...names: (keyof T & string)[]) => {
  for (const name of names) Object.assign(on, { [name]: async () => (did.postMessage(name), true) });
};
say(host as DemoHost, 'start', 'shutDown', 'shell', 'disconnect');
say(host.plugins, 'remove');
say(host.store, 'uninstall', 'takeBack');
const { install } = host.store;
Object.assign(host.store, {
  install: async (...[source, consent]: Parameters<typeof install>) => {
    if (consent.unknown) did.postMessage('install');
    return install.call(host.store, source, consent);
  },
});
say(host.self!, 'restore', 'use');
Object.assign(host.self!, { edited: true });
Object.assign(host, { converts: async (name: string) => (name === 'made-running' ? 'running' : 'stopped') });

const desk = app(host, { mac: true, drawToolbar: true });
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = (event) => {
  const { data } = event as unknown as { data: string };
  // As when an agent is done changing Appliance itself.
  if (data === 'edits') void desk.checkProposal(desk.all.peek().find((live) => live.name === SELF)!);
  else desk.go(data);
};
