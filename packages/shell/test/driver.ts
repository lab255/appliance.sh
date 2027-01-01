// Drives the whole shell, its windows on Aluminium's headless backend, over the
// stand-in for `appliance`.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemOf } from '../src/tokens.ts';
import { titled } from '../src/words.ts';

interface Widget {
  id: number;
  kind: string;
  text: string;
  /** What assistive technology calls it: all there is of a button that is an icon. */
  a11yLabel: string | null;
  placeholder: string;
  enabled: boolean;
  checked?: boolean | null;
  items?: string[];
  /** x, y, width and height, in what it is in. */
  frame: number[];
  /** The id of what it is in, unless that is the window. */
  parent: { surface?: number; scroll?: number; split?: number };
}
type Role = 'Normal' | 'Default' | 'Cancel' | 'Destructive';
/** Of the button that does what can't be undone: a Mac draws that role so that it can hardly be read. */
export const DOES_HARM: Role = systemOf(navigator.platform) === 'mac' ? 'Normal' : 'Destructive';
interface Alert {
  title: string;
  message: string;
  buttons: { title: string; role: Role }[];
}
interface Session {
  errors: number;
  command(command: object): { widgets: Widget[]; windows: { title: string }[] };
  act(command: object): Promise<unknown>;
  settle(): Promise<void>;
  close(): Promise<void>;
}

const WINDOWS = systemOf(navigator.platform) === 'windows';
/** Whether it says this. The tests have it in Title Case, which Windows does not. */
export const says = (text: string | null, label: string) =>
  text === label || (WINDOWS && text !== null && titled(text) === label);

/** Where the test's computer keeps its files. */
export let home: string;
export let ui: Session;

export const widgets = () => ui.command({ cmd: 'dump' }).widgets;
const asked = () =>
  ui.command({ cmd: 'alerts' }) as unknown as { title: string; message: string; buttons: string[]; roles: Role[] }[];
/** The question on screen, with its buttons in Title Case. */
export const alert = (): Alert | undefined => {
  const [now] = asked();
  return now && { ...now, buttons: now.buttons.map((title, n) => ({ title: titled(title), role: now.roles[n] })) };
};
/** The button that says this. */
export const button = (label: string) => widgets().find((w) => w.kind === 'Button' && says(w.text, label));
/** The test id of what has the keyboard. */
export const focused = () => {
  const tree = ui.command({ cmd: 'a11y' }) as unknown as string;
  return / id="([^"]*)".* focused$/m.exec(tree)?.[1];
};
export const has = (text: string) => widgets().some((w) => says(w.text, text) || says(w.a11yLabel, text));
export const log = () =>
  widgets()
    .filter((w) => w.kind === 'LogView')
    .map((w) => w.text)
    .join('\n');
/** Long enough for Windows, where the stand-in's shell takes seconds over many files. */
const PATIENCE = 20_000;
export async function until(what: string, ready: () => boolean, patience = PATIENCE): Promise<void> {
  for (const end = Date.now() + patience; Date.now() < end; ) {
    await ui.settle();
    if (ready()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(
    `never: ${what}\n${widgets()
      .map((w) => `${w.kind} ${w.text}`)
      .join('\n')}`
  );
}
/** Write it all at once: a program may be reading it, and would find it empty. */
export async function replace(file: string, value: object): Promise<void> {
  await writeFile(`${file}.new`, JSON.stringify(value));
  for (const end = Date.now() + 5000; ; ) {
    try {
      return await rename(`${file}.new`, file);
    } catch (error) {
      // Windows refuses while another has it open: soon it won't.
      if (!['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code!) || Date.now() > end)
        throw error;
      await new Promise((r) => setTimeout(r, 5));
    }
  }
}
export function click(label: string): Promise<unknown> {
  const found = widgets().find((w) => (w.kind === 'Button' && says(w.text, label)) || says(w.a11yLabel, label));
  assert.ok(found, `no button “${label}”`);
  return ui.act({ cmd: found.kind === 'Switch' ? 'flip' : 'clickId', id: found.id });
}
/** The page scrolls in no more than `room`: what doesn't fit is scrolled to, not drawn over the rest. */
export function fits(room: number): void {
  // All that is wider than the sidebar, which has a scroll of its own.
  const pages = widgets().filter((w) => w.kind === 'Scroll' && w.frame[2] > 220);
  const tallest = Math.max(...pages.map((w) => w.frame[3]));
  assert.ok(tallest > 0 && tallest <= room, `scrolls in ${tallest}, with room for ${room}`);
}
/** The top and bottom, in the window, of what can be seen of this: no more than what it scrolls in shows. */
export function seen(what: Widget): [number, number] {
  const all = new Map(widgets().map((w) => [w.id, w]));
  let [top, bottom] = [what.frame[1], what.frame[1] + what.frame[3]];
  for (let { surface, scroll, split } = what.parent; ; ) {
    const at = all.get((surface ?? scroll ?? split)!);
    if (!at) return [top, bottom];
    if (scroll !== undefined) [top, bottom] = [Math.max(top, 0), Math.min(bottom, at.frame[3])];
    [top, bottom] = [top + at.frame[1], bottom + at.frame[1]];
    ({ surface, scroll, split } = at.parent);
  }
}
/** The top and bottom, in the window, of what holds the button called this. */
export function around(label: string): [number, number] {
  const all = new Map(widgets().map((w) => [w.id, w]));
  const within = ({ parent: { surface, scroll, split } }: Widget) => all.get((surface ?? scroll ?? split)!);
  const button = [...all.values()].find((w) => says(w.text, label) || says(w.a11yLabel, label));
  assert.ok(button, `no button “${label}”`);
  const box = within(button)!;
  let top = 0;
  for (let at: Widget | undefined = box; at; at = within(at)) top += at.frame[1];
  return [top, top + box.frame[3]];
}
/** Press a key as a person would, wherever the focus is, or in the question that is up. */
export const press = (key: string | { Character: string }, modifiers = 0) => {
  const [now] = asked();
  // An alert knows only these two, and no others reach the window it blocks.
  if (!now) return ui.act({ cmd: 'key', window: 1, key, modifiers });
  assert.ok(!modifiers && (key === 'Enter' || key === 'Escape'), `a question is up: ${now.title}`);
  return ui.act({ cmd: 'alertKey', title: now.title, key });
};
/** Command, or Control where that is what shortcuts use. */
export const COMMAND = process.platform === 'darwin' ? 8 : 2;
export const input = (n = 0) => widgets().filter((w) => w.kind === 'TextInput')[n];
export async function run(command: string): Promise<void> {
  await until('the shell is free', () => input()?.enabled && !has('Running'));
  await ui.act({ cmd: 'type', id: input().id, text: command });
  await ui.act({ cmd: 'submit', id: input().id });
}

/** What someone who builds has chosen: both, in one window. */
export const BUILDS = { workspace: true, together: true };

/** Open it on a computer of its own, after `prepare` has put there what it should find. */
export async function start(
  prepare: (home: string) => Promise<void> = async () => undefined,
  prefs: object | null = BUILDS,
  app = './app.ts'
): Promise<void> {
  home = await realpath(await mkdtemp(join(tmpdir(), 'appliance-shell-ui-')));
  process.env.HOME = process.env.USERPROFILE = home;
  // Nx sets it, and then Node warns about NO_COLOR in what `appliance` says.
  delete process.env.FORCE_COLOR;
  // Never this computer's own.
  process.env.BB_CLI = join(home, 'no-bb');
  process.env.APPLIANCE_CLI = JSON.stringify([
    process.execPath,
    fileURLToPath(new URL('./appliance-stand-in.mjs', import.meta.url)),
  ]);
  if (prefs) {
    await mkdir(join(home, '.appliance'));
    await writeFile(join(home, '.appliance/shell-window.json'), JSON.stringify(prefs));
  }
  await prepare(home);
  const node = new URL('../.aluminium/packages/aluminium-node/index.js', import.meta.url).href;
  ui = await (await import(node)).open(new URL(app, import.meta.url));
}
export async function finish(): Promise<void> {
  await ui?.close();
  // Windows keeps a folder while a program that just ended was in it.
  await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
