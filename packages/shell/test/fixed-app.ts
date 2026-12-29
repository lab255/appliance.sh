// The desktop shell as a packaged app has it, over sample data: see src/build.ts.
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';
import type { Live } from '../src/desk.ts';
import { SELF } from '../src/host.ts';
import { addNote, newBoard } from '../src/model.ts';
import { app } from '../src/ui.ts';

const board = newBoard('Appliance Desktop');
addNote(board, 'shell', 'Make the button larger');
let sent = false;
class Host extends DemoHost {
  override handOff(...args: Parameters<DemoHost['handOff']>): ReturnType<DemoHost['handOff']> {
    sent = true;
    return super.handOff(...args);
  }
}
const host = new Host(undefined, undefined, 'never');
await host.save(SELF, board);
// What another window saved since.
Object.assign(host, { changed: async (name: string) => (name === SELF ? board : null) });
const desk = app(host, { mac: true, drawToolbar: true });
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = async (event) => {
  const { data } = event as unknown as { data: string };
  if (data !== 'look') return desk.go(data);
  await desk.look();
  const live = { name: SELF, board: { peek: () => board }, asked: { peek: () => null } };
  await desk.send(live as unknown as Live);
  go.postMessage(sent ? 'it was sent' : 'nothing was sent');
};
