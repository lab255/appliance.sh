// The desktop shell as a packaged app has it, over sample data: see src/build.ts.
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';
import { SELF, type Shown } from '../src/host.ts';
import { addBlock, newBoard } from '../src/model.ts';
import { app } from '../src/ui.ts';

const go = new BroadcastChannel('shell-go');
go.unref();
/** Says whether the page of a preview takes comments. */
class Host extends DemoHost {
  override async page(...[name, , address, comments]: Parameters<DemoHost['page']>): Promise<Shown> {
    const kept = await comments?.add?.('Do this', { page: '/', element: 'p', shows: '' });
    go.postMessage(`${name}: ${kept ? 'kept' : 'no comments'}`);
    return { url: address, store: null };
  }
}
const host = new Host(() => '', undefined, 'never');
const board = newBoard('Appliance Desktop');
addBlock(board, 'Shop', 'preview', 'http://localhost:5173/');
await host.change(SELF, () => board);
const desk = app(host, { mac: true, drawToolbar: true });
go.onmessage = (event) => desk.go((event as unknown as { data: string }).data);
