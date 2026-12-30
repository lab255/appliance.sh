// The desktop shell over sample data, where the test is the page in a card.
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';
import type { Host as Agents, PageComments } from '../src/host.ts';
import { addBlock, boardJson, newBoard, parseBoard, type Board } from '../src/model.ts';
import { app } from '../src/ui.ts';

const pages = new Map<string, PageComments>();
const told: Record<string, object[]> = {};
let task = '';
class Host extends DemoHost {
  override async page(...[, block, address, comments]: Parameters<DemoHost['page']>): Promise<string> {
    pages.set(block, comments!);
    comments!.watch((notes) => (told[block] = notes));
    return address;
  }
}
const host = new Host();
Object.assign(host, {
  handOff: async (...[, , , , text]: Parameters<Agents['handOff']>) => {
    task = text;
    return { done: new Promise(() => undefined) };
  },
});
const board = newBoard('Tide Clock');
addBlock(board, 'Journal', 'preview', 'app:journal');
addBlock(board, 'Site', 'preview', 'http://localhost:5173/');
const spot = { page: '/', element: 'p#old', shows: '<p>Old' };
board.notes.push({ id: 'old', on: 'block.journal', spot, text: 'From before' });
let saved: Board = parseBoard(boardJson(board));
await host.save('tide-clock', saved);
const save = host.save.bind(host);
host.save = (name, next) => ((saved = next), save(name, next));
await host.saveAgentSettings({ ...(await host.agentSettings()), use: 'bb', picks: { bb: 'shop' } });
const desk = app(host, { mac: true, drawToolbar: true });

const page = new BroadcastChannel('shell-page');
page.unref();
page.onmessage = async (event) => {
  const { data } = event as unknown as {
    data: { go?: string; point?: string; add?: string; source?: string; elsewhere?: string };
  };
  let kept: unknown;
  const at = { page: '/', element: data.point ?? 'p', shows: '' };
  if (data.go) desk.go(data.go);
  if (data.point) kept = pages.get('journal')!.point!(at);
  if (data.add) kept = await pages.get('site')!.add!(data.add, at);
  // Another window saves the board: this one hears of it when it saves next.
  if (data.elsewhere) {
    const other = structuredClone(saved);
    other.blocks.find((c) => c.id === 'journal')!.source = data.elsewhere;
    let left = 1;
    Object.assign(host, { changed: async (name: string) => (name === 'tide-clock' && left-- > 0 ? other : null) });
    kept = true;
  }
  if (data.source)
    kept = await desk.edit((b) => void (b.blocks.find((c) => c.id === 'journal')!.source = data.source!));
  page.postMessage({ kept, told, task, notes: saved.notes, can: [...pages].map(([id, c]) => [id, ...Object.keys(c)]) });
};
