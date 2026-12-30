// The desktop shell as an installed app has it: it asks whether Appliance
// itself can be changed, or with CHANGEABLE=never that it can't be. See test/window.ts for how its questions are answered.
import { registerHooks } from 'node:module';
import { BroadcastChannel } from 'node:worker_threads';
import { DesktopHost } from '../src/desktop-host.ts';

registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' && context.parentURL?.endsWith('/src/parts.ts')
      ? { url: new URL('./window.ts', import.meta.url).href, shortCircuit: true }
      : next(name, context),
});
const { app } = await import('../src/ui.ts');

const did = new BroadcastChannel('shell-did');
did.unref();
const cli = JSON.parse(process.env.APPLIANCE_CLI!) as string[];
const host = new DesktopHost({
  cli,
  packaged: true,
  changeable: process.env.CHANGEABLE === 'never' ? 'never' : 'asked',
  release: { name: 'Appliance Preview', version: '1.2.3' },
});
// Nothing opened this window that could open it again.
const { reopen } = DesktopHost.prototype;
host.reopen = (...how) => (did.postMessage(how), reopen.apply(host, how));
const desk = app(host, { mac: true, drawToolbar: true });
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = (event) => desk.go((event as unknown as { data: string }).data);
