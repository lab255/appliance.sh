// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useRoutes } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { ToastProvider } from '@/components/ui/toast';
import type { AppMode, ConsoleHost, HostConfig } from '@/lib/host';
import { MotionProvider } from '@appliance.sh/ui';
import { HostProvider } from '@/providers/host-provider';
import { TerminalSessionsProvider } from '@/providers/terminal-sessions-provider';
import { routes } from '@/router/routes';

const REASON = "the file '/home/me/.appliance/profiles.json' is damaged, so it was not changed";
const empty: HostConfig = { clusters: [], selectedClusterId: null, apiKey: null };

const Pages = () => useRoutes(routes);

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const pause = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
/** How long it takes depends on the computer, and a list that could not be read is read again first. */
async function until(check: () => void) {
  for (const end = Date.now() + 3000; ; ) {
    await pause(20);
    try {
      return check();
    } catch (error) {
      if (Date.now() > end) throw error;
    }
  }
}
const alert = () => container.querySelector('main [role="alert"]')?.textContent ?? '';

let queryClient: QueryClient;
/** Opens a page, and waits until it says `text`. */
async function open(path: string, text: string, getConfig: () => Promise<HostConfig>, mode: AppMode = 'developer') {
  const host = {
    platform: 'macos',
    desktop: true,
    getConfig,
    appMode: { get: async () => mode, set: async () => undefined },
    localRuntime: {},
    vm: { list: async () => [] },
  } as unknown as ConsoleHost;
  queryClient = new QueryClient();
  await act(async () =>
    root.render(
      <HostProvider host={host}>
        <QueryClientProvider client={queryClient}>
          <MotionProvider>
            <ToastProvider>
              <ConfirmProvider>
                <TerminalSessionsProvider>
                  <MemoryRouter initialEntries={[path]}>
                    <Pages />
                  </MemoryRouter>
                </TerminalSessionsProvider>
              </ConfirmProvider>
            </ToastProvider>
          </MotionProvider>
        </QueryClientProvider>
      </HostProvider>
    )
  );
  await until(() => expect(container.querySelector('main')?.textContent ?? '').toContain(text));
}

it.each(['/', '/projects', '/setup', '/cloud', '/cloud/work'])('says at %s why there is no list', async (path) => {
  await open(path, REASON, () => Promise.reject(REASON));
  expect(alert()).toContain(REASON);
  await until(() => expect(container.querySelector('header')?.textContent).toContain('Servers can’t be shown'));
  // Time for the page to say something else as well, which it must not.
  await pause(150);
  for (const text of [
    'What do you want to do first?',
    'No cloud paired yet',
    'No cloud installation with id',
    'not set up',
  ]) {
    expect(container.textContent).not.toContain(text);
  }
});

it('says it in user mode too', async () => {
  await open('/', REASON, () => Promise.reject(REASON), 'user');
  expect(alert()).toContain(REASON);
});

it('shows the list again after a retry', async () => {
  const getConfig = vi
    .fn(async () => empty)
    .mockRejectedValueOnce(REASON)
    .mockRejectedValueOnce(REASON);
  await open('/cloud', REASON, getConfig);
  const retry = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('Retry'))!;
  await act(async () => retry.click());
  await until(() => {
    expect(container.textContent).toContain('No cloud paired yet');
    expect(container.textContent).not.toContain(REASON);
  });
  expect(getConfig).toHaveBeenCalledTimes(3);
});

it('shows the list that it has, and says that it could not be read again', async () => {
  const work = { id: 'work', name: 'Work', apiServerUrl: 'https://api.example.test', createdAt: '' };
  const getConfig = vi.fn(async (): Promise<HostConfig> => ({ ...empty, clusters: [work] }));
  await open('/cloud', 'Work', getConfig);
  expect(container.querySelector('main [role="alert"]')).toBeNull();
  const readAgain = () => act(async () => void queryClient.invalidateQueries({ queryKey: ['host', 'config'] }));
  getConfig.mockRejectedValue(REASON);
  await readAgain();
  await until(() => expect(alert()).toContain(REASON));
  expect(container.querySelector('main')?.textContent).toContain('Work');

  getConfig.mockResolvedValue({ ...empty, clusters: [work] });
  await readAgain();
  await until(() => expect(container.textContent).not.toContain(REASON));
  expect(container.querySelector('main')?.textContent).toContain('Work');
});

it('says where the kept copy of a damaged settings file is, until it is dismissed', async () => {
  const notice = "The settings file '/a/config.json' was damaged. It is kept as '/a/config.damaged-1.json'";
  await open('/cloud', notice, async () => ({ ...empty, notice }));
  expect(alert()).toContain(notice);
  await act(async () => container.querySelector<HTMLButtonElement>('main [role="alert"] button')!.click());
  await until(() => expect(container.textContent).not.toContain(notice));
});
