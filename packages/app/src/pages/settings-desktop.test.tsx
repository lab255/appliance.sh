// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import type { DesktopWork } from '@/lib/host';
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

async function show(work: DesktopWork[], offered = true) {
  const desktop = { state: vi.fn(async () => ({ offered, work })), ask };
  await act(async () =>
    root.render(
      <ConfirmProvider>
        <DesktopSwitchSection desktop={desktop} />
      </ConfirmProvider>
    )
  );
}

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
  await click('Switch to Appliance…');
  expect(button('Switch to Appliance…')!.disabled).toBe(true);
  await until(() => container.textContent!.includes('asks you once more'));
  expect(ask).toHaveBeenCalledTimes(1);
  expect(button('Switch to Appliance…')!.disabled).toBe(false);
});

it('names the work that can be cut off, and switches only after a yes', async () => {
  await show(['deploy', 'install']);
  await click('Switch to Appliance…');
  await until(() => document.querySelector('[role=alertdialog]'));
  expect(document.querySelector('[role=alertdialog]')!.textContent).toContain('a deploy and an installation');
  await click('Cancel');
  await until(() => !button('Switch to Appliance…')!.disabled);
  expect(ask).not.toHaveBeenCalled();

  await click('Switch to Appliance…');
  await until(() => button('Switch anyway'));
  await click('Switch anyway');
  await until(() => ask.mock.calls.length);
  await until(() => container.textContent!.includes('asks you once more'));
});

it('says what to do when nothing answers', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  ask.mockRejectedValue('the package did not start this app');
  await show([]);
  await click('Switch to Appliance…');
  await until(() => container.textContent!.includes('Quit Appliance, open it again'));
});

it('is not there where the new desktop cannot run', async () => {
  await show([], false);
  expect(container.textContent).toBe('');
});
