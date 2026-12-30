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

it.each([
  ['with its own updater', { updater }, true, false],
  ['as part of a package', { updatedWithPackage: true }, false, true],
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
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
