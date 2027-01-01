// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import type { ConsoleHost } from '@/lib/host';
import { HostProvider } from '@/providers/host-provider';
import { SettingsPage } from './settings';

const updater = { check: vi.fn(), downloadAndInstall: vi.fn(), relaunch: vi.fn() };

const newerVersion = {
  get: vi.fn(async () => '1.99.0'),
  look: vi.fn(),
  openDownloadPage: vi.fn(async () => undefined),
};

it.each([
  ['with its own updater', { updater }, true, false],
  ['as part of a package', { updatedWithPackage: true, newerVersion }, true, true],
  ['in a browser', {}, false, false],
])('says where updates come from %s', async (_, parts, button, line) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const host = {
    platform: 'macos',
    getConfig: async () => ({ clusters: [], selectedClusterId: null, apiKey: null }),
    ...parts,
  } as unknown as ConsoleHost;
  await act(async () =>
    root.render(
      <HostProvider host={host}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <SettingsPage />
          </MemoryRouter>
        </QueryClientProvider>
      </HostProvider>
    )
  );
  expect(container.textContent).toContain('Settings');
  expect(container.textContent!.includes('Check for updates')).toBe(button);
  expect(container.textContent!.includes('Updates for Appliance Classic come with Appliance.')).toBe(line);
  // It says what is new, and only opens the page to get it from.
  if (line) await act(() => vi.waitFor(() => expect(container.textContent).toContain('is available')));
  const download = [...container.querySelectorAll('button')].find(
    (each) => each.textContent === 'Open the download page'
  );
  expect(container.textContent!.includes('Appliance 1.99.0 is available')).toBe(line);
  expect(Boolean(download)).toBe(line);
  if (download) {
    await act(async () => download.click());
    expect(newerVersion.openDownloadPage).toHaveBeenCalledOnce();
  }
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
