import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke, Channel: class {} }));
// Without the browser router that the package starts.
vi.mock('@appliance.sh/app', () => import('../../app/src/lib/app-window'));

import { reopenApp, tauriHost } from './host';

/** What `runtime open` returned, and what the status says a moment later. */
const CHECKED = 'http://127.0.0.1:20421/';
const LATER = {
  appId: 'journal',
  state: 'running',
  ui: { type: 'web' },
  url: 'http://127.0.0.1:20422/new',
  hostPort: 20422,
};
const apps = tauriHost.installedApps!;

describe('the page in the window of an app', () => {
  beforeEach(() => {
    invoke.mockImplementation(async (command: string) => (command === 'runtime_open_descriptor' ? LATER : undefined));
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('fetch', async () => new Response());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    invoke.mockReset();
  });

  it('is the one that was returned when the app was opened', async () => {
    await apps.openWindow('journal', 'local', CHECKED);
    expect(invoke).toHaveBeenLastCalledWith('runtime_open_window', {
      descriptor: { ...LATER, url: CHECKED, hostPort: 20421 },
      stopOnClose: false,
    });
  });

  it('is that also after Reopen, which does not ask', async () => {
    const run = vi.fn().mockResolvedValue({ appId: 'journal', urls: [CHECKED] });
    const reopen = () => reopenApp({ run, windowStatus: apps.windowStatus }, 'journal', 'local');
    expect(await reopen()).toMatchObject({ url: CHECKED, hostPort: 20421 });
    run.mockResolvedValue({ question: {} });
    await expect(reopen()).rejects.toThrow('Open it from Installed Apps to decide.');
  });
});
