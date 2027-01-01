// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MotionProvider } from '@appliance.sh/ui';
import type { ConsoleHost } from '@/lib/host';
import { HostProvider } from '@/providers/host-provider';
import { NewerVersionBanner, NewerVersionCheck } from './newer-version';

vi.stubGlobal('__APPLIANCE_VERSION__', '1.79.0');
type Host = NonNullable<ConsoleHost['newerVersion']>;
const host = (its: Partial<Host>): Host => ({
  get: async () => null,
  look: async () => null,
  openDownloadPage: async () => undefined,
  ...its,
});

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

const show = (newerVersion?: Host, what = <NewerVersionBanner />) =>
  act(async () =>
    root.render(
      <HostProvider host={{ platform: 'macos', newerVersion } as unknown as ConsoleHost}>
        <QueryClientProvider client={client}>
          <MotionProvider>{what}</MotionProvider>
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
  await show(host({ get, openDownloadPage: vi.fn() }));
  await vi.waitFor(() => expect(get).toHaveBeenCalled());
  await saysNothing();
  get.mockRejectedValue('no');
  await again();
  await saysNothing();
});

it('says what is known also without a network', async () => {
  onlineManager.setOnline(false);
  try {
    await show(host({ get: async () => '1.99.0', openDownloadPage: vi.fn() }));
    await says('Appliance 1.99.0 is available');
  } finally {
    onlineManager.setOnline(true);
  }
});

it('says that there is a newer version until it is closed, and again for the next one', async () => {
  const get = vi.fn(async () => '1.99.0');
  await show(host({ get, openDownloadPage: vi.fn() }));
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
  await show(host({ get: async () => '1.99.0', openDownloadPage }));
  await says('Appliance 1.99.0 is available');
  await act(async () => button('Open the download page').click());
  expect(openDownloadPage).toHaveBeenCalledOnce();
  expect(container.textContent).not.toContain('did not open');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  openDownloadPage.mockRejectedValueOnce('no browser');
  await act(async () => button('Open the download page').click());
  await says('Go to www.appliance.sh/download');
});

const UP_TO_DATE = 'Appliance 1.79.0 is up to date';
const FAILED = 'Appliance couldn’t check for updates. Make sure you’re online, then check again.';
const status = () => container.querySelector('[role=status]')!.textContent;
const press = () => act(async () => button('Check for updates').click());

it('looks when a person asks, one look at a time, and says how it ends', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let version: string | null = null;
  const ends: { resolve(version: string | null): void; reject(error: unknown): void }[] = [];
  const look = vi.fn(() => new Promise<string | null>((resolve, reject) => ends.push({ resolve, reject })));
  const end = (answered: boolean) =>
    act(async () => (answered ? ends.shift()!.resolve(version) : ends.shift()!.reject('there was no answer')));
  await show(host({ get: async () => version, look }), <NewerVersionCheck />);
  await vi.waitFor(() => expect(button('Check for updates')).toBeTruthy());
  expect(status()).toBe('');
  button('Check for updates').focus();
  await press();
  await says('Checking for updates…');
  await vi.waitFor(() => expect(look).toHaveBeenCalledOnce());
  expect(status()).toBe('Checking for updates…');
  // A disabled one would lose the keyboard.
  expect([button('Check for updates').disabled, button('Check for updates').ariaDisabled]).toEqual([false, 'true']);
  await press();
  expect(look).toHaveBeenCalledOnce();
  await end(true);
  await says(UP_TO_DATE);
  expect(status()).toMatch(/Checked at \d/);
  // It never reads as up to date after a look without an answer.
  await press();
  await vi.waitFor(() => expect(ends).toHaveLength(1));
  await end(false);
  await says(FAILED);
  expect(status()).toBe(FAILED);
  await press();
  await vi.waitFor(() => expect(ends).toHaveLength(1));
  version = '1.80.0';
  await end(true);
  await says('Appliance 1.80.0 is available');
  expect(status()).toBe('Appliance 1.80.0 is available');
  // What is known stays, with the way to it.
  await press();
  await vi.waitFor(() => expect(ends).toHaveLength(1));
  await end(false);
  await says(FAILED);
  expect(status()).toBe(`Appliance 1.80.0 is available${FAILED}`);
  expect(button('Open the download page')).toBeTruthy();
  expect(document.activeElement).toBe(button('Check for updates'));
});

const later = () => act(() => new Promise((done) => setTimeout(done, 20)));

it('goes by what the look found, and not by what was read before it ended', async () => {
  const reads: ((version: string | null) => void)[] = [];
  const get = vi.fn(() => new Promise<string | null>((resolve) => reads.push(resolve)));
  await show(host({ get, look: async () => '1.80.0' }), <NewerVersionCheck />);
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  await press();
  await says('Appliance 1.80.0 is available');
  await act(async () => reads[0]!(null));
  await later();
  expect(status()).toBe('Appliance 1.80.0 is available');
});

it('keeps a failed look apart from the version, which can be read again before the next one', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const get = vi.fn(async (): Promise<string | null> => '1.79.1');
  const look = vi.fn(async (): Promise<string | null> => {
    get.mockRejectedValueOnce('no');
    throw new Error('no');
  });
  const its = host({ get, look });
  await show(its, <NewerVersionCheck />);
  await says('Appliance 1.79.1 is available');
  await press();
  await says(FAILED);
  // It can't be read, and then it is another one.
  await again();
  await later();
  expect(status()).toBe(`Appliance 1.79.1 is available${FAILED}`);
  get.mockResolvedValue('1.80.0');
  for (let n = 0; n < 2; n++) {
    await again();
    await later();
    expect(status()).toBe(`Appliance 1.80.0 is available${FAILED}`);
  }
  expect(button('Open the download page')).toBeTruthy();
  // Also after leaving Settings.
  await show(its);
  await show(its, <NewerVersionCheck />);
  expect(status()).toBe(`Appliance 1.80.0 is available${FAILED}`);
});

it('goes on with a look after leaving Settings', async () => {
  const ends: ((version: string | null) => void)[] = [];
  const look = vi.fn(() => new Promise<string | null>((resolve) => ends.push(resolve)));
  const its = host({ look });
  await show(its, <NewerVersionCheck />);
  await press();
  await vi.waitFor(() => expect(ends).toHaveLength(1));
  await act(async () => ends.shift()!(null));
  await says(UP_TO_DATE);
  await press();
  await vi.waitFor(() => expect(ends).toHaveLength(1));
  await show(its);
  await show(its, <NewerVersionCheck />);
  expect(status()).toBe('Checking for updates…');
  await press();
  await later();
  expect(look).toHaveBeenCalledTimes(2);
  // It ends while nobody is there to see it, too.
  await show(its);
  await act(async () => ends.shift()!(null));
  await show(its, <NewerVersionCheck />);
  await says(UP_TO_DATE);
});

it('takes back a version, which alone is not “up to date”', async () => {
  const get = vi.fn(async (): Promise<string | null> => null);
  await show(host({ get, look: async () => '9.0.0' }), <NewerVersionCheck />);
  await press();
  await says('Appliance 9.0.0 is available');
  await again();
  await later();
  expect(status()).toBe('');
});

it('says “up to date” only for as long as no newer version is known', async () => {
  const get = vi.fn(async (): Promise<string | null> => null);
  await show(host({ get }), <NewerVersionCheck />);
  await later();
  expect(status()).toBe('');
  await press();
  await says(UP_TO_DATE);
  get.mockResolvedValue('1.80.0');
  await again();
  await says('Appliance 1.80.0 is available');
  expect(status()).toBe('Appliance 1.80.0 is available');
});
