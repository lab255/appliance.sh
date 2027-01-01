// The desktop shell over sample data, where the test is the page in a card.
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';
import type { Framed, Host as Agents, PageComments, Shown } from '../src/host.ts';
import { addBlock, boardJson, newBoard, parseBoard, type Board } from '../src/model.ts';
import { app } from '../src/ui.ts';

const pages = new Map<string, PageComments>();
const framing = new Map<string, Framed>();
const told: Record<string, object[]> = {};
let task = '';
class Host extends DemoHost {
  override async page(...[, block, address, comments, framed]: Parameters<DemoHost['page']>): Promise<Shown> {
    pages.set(block, comments!);
    framing.set(block, framed!);
    comments!.watch((notes) => (told[block] = notes));
    // Where a project's server is on a Mac, which has a line below it.
    return { url: address.replace('//localhost:', '//[::1]:'), store: null };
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
await host.change('tide-clock', () => saved);
const change = host.change.bind(host);
host.change = async (name, make) => {
  await freed;
  await change(name, (now) => {
    const next = make(now);
    saved = next ?? saved;
    return next;
  });
};
await host.saveAgentSettings({ ...(await host.agentSettings()), use: 'bb', picks: { bb: 'shop' } });
/** Another window saves, for as long as the test says. */
let free = () => {};
let freed = Promise.resolve();
const desk = app(host, { mac: true, drawToolbar: true });

const page = new BroadcastChannel('shell-page');
page.unref();
page.onmessage = async (event) => {
  const { data } = event as unknown as {
    data: {
      go?: string;
      point?: string;
      add?: string;
      source?: string;
      elsewhere?: string;
      without?: string;
      hold?: boolean;
      review?: boolean;
      empty?: boolean;
      framed?: [document: string, server: string | null][];
    };
  };
  let kept: unknown;
  const at = { page: '/', element: data.point ?? 'p', shows: '' };
  if (data.go) desk.go(data.go);
  for (const each of data.framed ?? []) framing.get('site')!(...each);
  if (data.point) kept = pages.get('journal')!.point!(at);
  if (data.add) kept = await pages.get('site')!.add!(data.add, at);
  // Another window saves the board: this one hears of it when it saves next.
  if (data.elsewhere) {
    const other = structuredClone(saved);
    other.blocks.find((c) => c.id === 'journal')!.source = data.elsewhere;
    await change('tide-clock', () => (saved = other));
    kept = true;
  }
  // An agent's changes are to be read.
  if (data.review !== undefined) desk.current()!.edits.set(data.review ? [] : null);
  if (data.empty) await desk.edit((b) => void (b.blocks = []));
  if (data.hold) freed = new Promise((resolve) => (free = resolve));
  if (data.hold === false) free();
  if (data.without) {
    const all = saved;
    await change('tide-clock', () => ({ ...all, blocks: all.blocks.filter(({ id }) => id !== data.without) }));
    kept = await pages.get('site')!.add!('On nothing', at);
    await change('tide-clock', () => all);
  }
  if (data.source)
    kept = await desk.edit((b) => void (b.blocks.find((c) => c.id === 'journal')!.source = data.source!));
  const [{ title, source } = { title: '', source: '' }] = saved.blocks;
  page.postMessage({
    kept,
    told,
    task,
    notes: saved.notes,
    card: `${title} ${source}`,
    can: [...pages].map(([id, c]) => [id, ...Object.keys(c)]),
  });
};
