// The shell on sample data, where opening an app goes as it is told, and only once that is told.
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';
import { INSTALLED } from '../src/applets.ts';
import { AtComputer } from '../src/host.ts';
import type { Unvouched } from '../src/shelf.ts';
import { app } from '../src/ui.ts';

const host = new DemoHost();
const { store } = host;
const [own] = await store.installed();
const FIRST = { running: false, failed: false, older: false, opens: true, asked: 0 };
const state = { ...FIRST };
let answer: (how: string) => void = () => {};
const HOW: Record<string, () => string | Unvouched | { lacks: string }> = {
  page: () => 'about:blank',
  lacks: () => ({ lacks: 'Connect to weather.example.com' }),
  asks: () => ({ name: 'Journal', publisher: 'Appliance', subject: {} }),
  fails: () => {
    throw new Error('its page did not answer');
  },
  ends: () => {
    state.failed = true;
    throw new Error('its page did not answer');
  },
  computer: () => {
    throw new AtComputer('It asks a question there.');
  },
};
Object.assign(store, {
  installed: async () => [
    {
      ...own,
      version: state.older ? '1.1.0' : own.version,
      running: state.running,
      opens: state.opens,
      ...(state.failed && { trouble: { exit: 1 } }),
    },
    { ...own, id: 'notes-suite', name: 'Notes Suite', digest: 'sha256:notes-suite' },
  ],
  open: async () => {
    state.asked++;
    const how = await new Promise<string>((done) => (answer = done));
    if (how === 'page') state.running = true;
    return HOW[how]();
  },
  stop: async () => void (state.running = false),
});
const desk = app(host, { mac: true, drawToolbar: true });
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = async (event) => {
  const { data } = event as unknown as { data: string };
  const [what, how] = data.split('=');
  if (what === 'answer') answer(how);
  else if (what === 'app') {
    Object.assign(state, FIRST, how && { [how]: how !== 'opens' });
    desk.shelf.busy.set(null);
    desk.go(INSTALLED);
    await desk.shelf.refresh();
  } else if (what === 'busy') desk.shelf.busy.set('another one');
  else if (what === 'asked') return go.postMessage(`asked ${state.asked}`);
  else desk.go(data);
  go.postMessage('done');
};
