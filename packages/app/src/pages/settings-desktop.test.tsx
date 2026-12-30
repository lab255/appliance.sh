// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import type { DesktopWork } from '@/lib/host';
import { beginWork, workUnderWay } from '@/lib/work-under-way';
import { DesktopSwitchSection } from './settings-desktop';

let root: Root;
let container: HTMLElement;
const ask = vi.fn(async () => {});

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((element) => element.textContent === name);

/** Waits in short steps, as React shows nothing before a step ends. */
async function until(ready: () => unknown) {
  for (let tries = 0; !ready(); tries++) {
    if (tries > 400) throw new Error(`still waiting: ${document.body.textContent}`);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }
}
const click = (name: string) => act(async () => button(name)!.click());

type State = { offered: boolean; work: DesktopWork[] };
async function showWith(state: () => Promise<State>) {
  const desktop = { state: vi.fn(state), ask };
  const page = (here: boolean) =>
    act(async () =>
      root.render(<ConfirmProvider>{here ? <DesktopSwitchSection desktop={desktop} /> : null}</ConfirmProvider>)
    );
  await page(true);
  return { desktop, leave: () => page(false) };
}
const show = (work: DesktopWork[], offered = true) => showWith(async () => ({ offered, work }));
/** An answer that the test gives later. */
function later() {
  let give!: (state: State) => void;
  const answer = new Promise<State>((resolve) => (give = resolve));
  return { answer, give: (state: State) => act(async () => give(state)) };
}
const SWITCH = 'Switch to Appliance…';

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  ask.mockReset().mockResolvedValue(undefined);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('asks Appliance for the switch, once', async () => {
  await show([]);
  await click(SWITCH);
  expect(button(SWITCH)!.disabled).toBe(true);
  await until(() => container.textContent!.includes('asks you once more'));
  expect(ask).toHaveBeenCalledTimes(1);
  expect(button(SWITCH)!.disabled).toBe(false);
});

it('names the work that can be cut off, and switches only after a yes', async () => {
  await show(['deploy', 'install']);
  await click(SWITCH);
  await until(() => document.querySelector('[role=alertdialog]'));
  expect(document.querySelector('[role=alertdialog]')!.textContent).toContain('a deploy and an installation');
  await click('Cancel');
  await until(() => !button(SWITCH)!.disabled);
  expect(ask).not.toHaveBeenCalled();

  await click(SWITCH);
  await until(() => button('Switch anyway'));
  await click('Switch anyway');
  await until(() => ask.mock.calls.length);
  await until(() => container.textContent!.includes('asks you once more'));
});

it('says what to do when nothing answers', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  ask.mockRejectedValue('the package did not start this app');
  await show([]);
  await click(SWITCH);
  await until(() => container.textContent!.includes('Quit Appliance, open it again'));
});

it('is not there where the new desktop cannot run', async () => {
  await show([], false);
  expect(container.textContent).toBe('');
});

it('is not there before the app has offered it, nor when that failed', async () => {
  const first = later();
  await showWith(() => first.answer);
  expect(container.textContent).toBe('');
  await first.give({ offered: true, work: [] });
  expect(button(SWITCH)!.disabled).toBe(false);

  await act(async () => root.render(null));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await showWith(() => Promise.reject(new Error('no')));
  expect(container.textContent).toBe('');
});

it('asks for nothing when it is no longer offered', async () => {
  const { desktop } = await show([]);
  desktop.state.mockResolvedValue({ offered: false, work: [] });
  await click(SWITCH);
  await until(() => !button(SWITCH));
  expect(ask).not.toHaveBeenCalled();
});

it('asks for nothing after Settings was left', async () => {
  const { desktop, leave } = await show([]);
  const second = later();
  desktop.state.mockReturnValue(second.answer);
  await click(SWITCH);
  await until(() => desktop.state.mock.calls.length === 2);
  await leave();
  await second.give({ offered: true, work: [] });
  expect(ask).not.toHaveBeenCalled();
});

it('also names work of a page that was left', async () => {
  const [one, two] = [beginWork('deploy'), beginWork('deploy')];
  try {
    one();
    one();
    await show(['sign-in']);
    await click(SWITCH);
    await until(() => document.querySelector('[role=alertdialog]'));
    expect(document.querySelector('[role=alertdialog]')!.textContent).toContain('busy with a sign-in and a deploy.');
    await click('Cancel');
  } finally {
    two();
  }
  expect(workUnderWay()).toEqual([]);
});
