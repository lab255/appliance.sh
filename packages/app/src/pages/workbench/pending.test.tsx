// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HostProvider } from '@/providers/host-provider';
import type { ConsoleHost } from '@/lib/host';
import { WorkbenchPage } from './index';

const broken = {
  directory: '/project',
  binding: { version: 1 },
  sessions: [],
  error: { kind: 'operation', message: 'No such file or directory (os error 2)' },
};
let frames: FrameRequestCallback[];
let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  frames = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  client = new QueryClient();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  client.clear();
  vi.unstubAllGlobals();
});

const frame = () => act(async () => frames.splice(0).forEach((callback) => callback(0)));
/** What a person can use: the open dialog, or else the page. */
const button = (text: string) =>
  [...(document.querySelector('[role=dialog]') ?? container).querySelectorAll('button')].find(
    (one) => one.textContent === text
  );
const click = (text: string) => act(async () => button(text)!.click());
/** Work that a test ends itself. */
function work() {
  let settle!: { resolve: (value?: unknown) => void; reject: (error: Error) => void };
  const call = vi.fn(() => new Promise<unknown>((resolve, reject) => (settle = { resolve, reject })));
  return {
    call,
    end: () => act(async () => settle.resolve(null)),
    fail: () => act(async () => settle.reject(new Error('No access'))),
  };
}
const open = async (rows: unknown[], host: { workbench?: object; local?: object }) => {
  await act(async () =>
    root.render(
      <HostProvider
        host={
          {
            platform: 'macos',
            ...host,
            workbench: { list: async () => rows, ...host.workbench },
          } as unknown as ConsoleHost
        }
      >
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <WorkbenchPage />
          </MemoryRouter>
        </QueryClientProvider>
      </HostProvider>
    )
  );
  await act(() => vi.waitFor(() => expect(container.textContent).not.toContain('Loading workspaces…')));
};
/** The label shows at once, and the work starts only after it had its frames. */
async function showsBeforeWork(label: string, call: ReturnType<typeof vi.fn>) {
  expect(button(label)?.disabled).toBe(true);
  expect(call).not.toHaveBeenCalled();
  await frame();
  expect(call).not.toHaveBeenCalled();
  await frame();
  expect(call).toHaveBeenCalledOnce();
}

it.each(['the page', 'the dialog'])('Open existing project on %s', async (place) => {
  const pick = work();
  await open([], { local: { pickDirectory: pick.call } });
  if (place === 'the dialog') await click('Create workspace');
  await click('Open existing project');
  await showsBeforeWork('Opening folder…', pick.call);
  await pick.end();
  expect(button('Opening folder…')).toBeUndefined();
  expect(button('Open existing project')!.disabled).toBe(false);
});

it('shows it in the dialog also after the form for a blank workspace was left', async () => {
  const pick = work();
  await open([], { local: { pickDirectory: pick.call } });
  await click('Create blank workspace');
  expect(document.querySelector('[role=dialog] form')).not.toBeNull();
  await click('Cancel');
  await act(() => vi.waitFor(() => expect(document.querySelector('[role=dialog]')).toBeNull()));
  await click('Open existing project');
  expect(document.querySelector('[role=dialog]')).not.toBeNull();
  // No way to the form, which would hide it, while it works.
  expect(button('Create blank workspace')!.disabled).toBe(true);
  await showsBeforeWork('Opening folder…', pick.call);
});

it('creates a blank workspace', async () => {
  const create = work();
  await open([], { local: { pickDirectory: async () => '/work' }, workbench: { create: create.call } });
  await click('Create blank workspace');
  await click('Choose parent directory');
  await frame();
  await frame();
  const name = document.querySelector<HTMLInputElement>('form input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'demo');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Create blank workspace');
  await showsBeforeWork('Creating…', create.call);
  expect(create.call).toHaveBeenCalledWith('/work', 'demo');
  await create.fail();
  expect(document.body.textContent).toContain('No access');
  expect(button('Create blank workspace')!.disabled).toBe(false);
});

it('removes a workspace from the list', async () => {
  const forget = work();
  await open([broken], { workbench: { forget: forget.call } });
  await click('Remove from Workbench');
  await showsBeforeWork('Removing…', forget.call);
  await forget.fail();
  expect(container.textContent).toContain('No access');
  expect(button('Remove from Workbench')!.disabled).toBe(false);
});
