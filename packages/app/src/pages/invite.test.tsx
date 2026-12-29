// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConsoleHost } from '@/lib/host';
import { HostProvider } from '@/providers/host-provider';
import { InvitePage } from './invite';

const server = vi.fn(async () => Response.json({ id: 'k', name: 'Ada', role: 'member', secret: 's3cret' }));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('fetch', server.mockClear());
  window.location.hash = '#token=inv_1&server=https://api.example.test';
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const open = (host: Partial<ConsoleHost>) =>
  act(async () =>
    root.render(
      <HostProvider host={host as ConsoleHost}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <InvitePage />
          </MemoryRouter>
        </QueryClientProvider>
      </HostProvider>
    )
  );
const button = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === text);

it('does not use the invite when its sign-in could not be saved', async () => {
  const addCluster = vi.fn();
  await open({ checkCanAddCluster: () => Promise.reject('the storage is full'), addCluster });
  expect(server).not.toHaveBeenCalled();
  expect(addCluster).not.toHaveBeenCalled();
  expect(container.textContent).toContain('the storage is full');
  expect(container.textContent).toContain('The invite was not used');
});

it('keeps a sign-in that could not be saved for another try', async () => {
  const addCluster = vi.fn(async () => ({ id: 'c', name: '', apiServerUrl: '', createdAt: '' }));
  addCluster.mockRejectedValueOnce(new Error('the storage is full'));
  await open({ checkCanAddCluster: async () => undefined, addCluster });
  expect(container.textContent).toContain('the storage is full');
  expect(container.textContent).not.toContain('s3cret');
  // The page shows that it saves before it starts.
  await act(async () => button('Try again')!.click());
  expect(container.textContent).toContain('Joining your team…');
  expect(addCluster).toHaveBeenCalledTimes(1);
  await act(() => vi.waitFor(() => expect(addCluster).toHaveBeenCalledTimes(2)));
  expect(server).toHaveBeenCalledTimes(1);
  expect(addCluster).toHaveBeenLastCalledWith(expect.objectContaining({ apiKey: { id: 'k', secret: 's3cret' } }));
  expect(container.textContent).toContain("You're in");
});

it('shows where the desktop has put a sign-in that could not be saved', async () => {
  const addCluster = vi.fn(async () => Promise.reject('It is kept in /home/me/unsaved-key-1.json'));
  await open({ desktop: true, checkCanAddCluster: async () => undefined, addCluster });
  expect(addCluster).toHaveBeenCalledWith(expect.objectContaining({ isOnlyCopy: true }));
  expect(container.textContent).toContain('unsaved-key-1.json');
  expect(button('Try again')).toBeUndefined();
});
