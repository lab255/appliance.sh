// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MotionProvider } from '@appliance.sh/ui';
import type { ConsoleHost } from '@/lib/host';
import { HostProvider } from '@/providers/host-provider';
import { NewerVersionBanner } from './newer-version';

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  client = new QueryClient();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const show = (newerVersion?: ConsoleHost['newerVersion']) =>
  act(async () =>
    root.render(
      <HostProvider host={{ platform: 'macos', newerVersion } as unknown as ConsoleHost}>
        <QueryClientProvider client={client}>
          <MotionProvider>
            <NewerVersionBanner />
          </MotionProvider>
        </QueryClientProvider>
      </HostProvider>
    )
  );
const again = () => act(async () => void client.invalidateQueries({ queryKey: ['newer-version'] }));
const says = (text: string) => act(() => vi.waitFor(() => expect(container.textContent).toContain(text)));
const saysNothing = () => act(() => vi.waitFor(() => expect(container.textContent).toBe('')));
const button = (name: string) =>
  [...container.querySelectorAll('button')].find(
    (each) => each.textContent === name || each.getAttribute('aria-label') === name
  )!;

it('says nothing where there is nothing newer, no look, or one that failed', async () => {
  await show();
  await saysNothing();
  const get = vi.fn(async (): Promise<string | null> => null);
  await show({ get, openDownloadPage: vi.fn() });
  await vi.waitFor(() => expect(get).toHaveBeenCalled());
  await saysNothing();
  get.mockRejectedValue('no');
  await again();
  await saysNothing();
});

it('says what is known also without a network', async () => {
  onlineManager.setOnline(false);
  try {
    await show({ get: async () => '1.99.0', openDownloadPage: vi.fn() });
    await says('Appliance 1.99.0 is available');
  } finally {
    onlineManager.setOnline(true);
  }
});

it('says that there is a newer version until it is closed, and again for the next one', async () => {
  const get = vi.fn(async () => '1.99.0');
  await show({ get, openDownloadPage: vi.fn() });
  await says('Appliance 1.99.0 is available');
  await act(async () => button('Dismiss').click());
  await saysNothing();
  await again();
  await saysNothing();
  get.mockResolvedValue('2.0.0');
  await again();
  await says('Appliance 2.0.0 is available');
});

it('opens the download page, or says where it is', async () => {
  const openDownloadPage = vi.fn(async () => undefined);
  await show({ get: async () => '1.99.0', openDownloadPage });
  await says('Appliance 1.99.0 is available');
  await act(async () => button('Open the download page').click());
  expect(openDownloadPage).toHaveBeenCalledOnce();
  expect(container.textContent).not.toContain('did not open');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  openDownloadPage.mockRejectedValueOnce('no browser');
  await act(async () => button('Open the download page').click());
  await says('Go to www.appliance.sh/download');
});
