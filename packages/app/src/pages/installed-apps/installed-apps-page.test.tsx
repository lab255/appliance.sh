// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MotionProvider } from '@appliance.sh/ui/motion-provider';
import {
  localMachineLabel,
  type ConsoleHost,
  type InstallAnswers,
  type InstalledRuntimeApp,
  type RuntimeOpenQuestion,
} from '@/lib/host';
import { ToastProvider } from '@/components/ui/toast';
import { HostProvider } from '@/providers/host-provider';
import type { UnknownPublisherPrompt } from '@/lib/installed-apps';
import { GrantDialog, InstalledAppCard, InstalledAppsEmptyState, InstalledAppsPage } from './index';
import { UnknownPublisherDialog } from './unknown-publisher-dialog';

// These tests exercise outcomes; paint ordering is covered in paint-pending.test.tsx.
vi.mock('@/lib/paint-pending', () => ({ paintPending: async (update: () => void) => update() }));

vi.mock('@/components/layout/workspace-switcher', () => ({
  useCurrentWorkspace: () => ({ cluster: null, kind: 'local', isLoading: false }),
}));

// Dialog content is portalled by Radix and is only rendered in the browser.
function renderDialog(element: React.ReactNode) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(element));
  const html = document.querySelector('[role="alertdialog"]')?.outerHTML ?? '';
  act(() => root.unmount());
  container.remove();
  return html;
}

function fixture(overrides: Partial<InstalledRuntimeApp> = {}): InstalledRuntimeApp {
  return {
    app: {
      appId: 'notes-sync',
      name: 'Notes+Sync',
      version: '2.4.0',
      license: 'AGPL-3.0',
      publisher: { name: 'Lab 255', tier: 'known-publisher' },
      digest: `sha256:${'1'.repeat(64)}`,
      bundlePath: '/tmp/notes.appliance.zip',
      installedAt: '2026-09-02T08:00:00.000Z',
      source: 'https://notes-sync.appliance.zip/',
      verification: { signature: 'valid', indexBound: { generation: 7 } },
      controlsSummary: {
        egressHosts: ['sync.example.com'],
        mounts: [],
        publishedPorts: [{ name: 'web', guest: 8080, protocol: 'tcp' }],
        resources: {},
        serviceCount: 2,
        serviceNames: ['web', 'sync'],
      },
    },
    state: 'running',
    urls: ['http://127.0.0.1:8443'],
    entitlement: { license: 'AGPL-3.0', grantedAt: '2026-09-03T09:30:00.000Z' },
    ui: { type: 'web', port: 'web', path: '/' },
    ...overrides,
  };
}

async function installedAppsInstallMessage(rejection: unknown): Promise<string> {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  const installedApps = {
    list: vi.fn().mockResolvedValue([]),
    pickBundle: vi.fn().mockResolvedValue('C:\\x.zip'),
    installBundle: vi.fn().mockRejectedValue(rejection),
  };
  const host = { installedApps, platform: 'macos' } as unknown as ConsoleHost;
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <HostProvider host={host}>
            <ToastProvider>
              <InstalledAppsPage />
            </ToastProvider>
          </HostProvider>
        </MemoryRouter>
      );
    });
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent?.includes('Install from file'))
        ?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(installedApps.installBundle).toHaveBeenCalledWith('C:\\x.zip', 'local', {
      acceptUnknownPublisher: false,
    });
    expect(consoleError).toHaveBeenCalledWith('[installed-apps] install failed', rejection);
    return container.textContent ?? '';
  } finally {
    await act(async () => root.unmount());
    consoleError.mockRestore();
  }
}

describe('Installed Apps mock scenarios', () => {
  it('answers a question about an app that is replaced only for that one, and asks again about another', async () => {
    const { app } = fixture();
    const asked = (replaces: UnknownPublisherPrompt['replaces']) =>
      `UNKNOWN_PUBLISHER:${JSON.stringify({ ...app, signature: 'unsigned', publisher: 'Someone', replaces })}`;
    const installBundle = vi
      .fn()
      .mockRejectedValueOnce(asked(null))
      .mockRejectedValueOnce(asked({ name: 'Journal', version: '1.0.0', digest: 'sha256:1' }))
      .mockResolvedValue(app);
    const installedApps = {
      list: vi.fn().mockResolvedValue([]),
      pickBundle: vi.fn().mockResolvedValue('/x.zip'),
      installBundle,
    };
    const host = { installedApps, platform: 'macos' } as unknown as ConsoleHost;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const press = (label: string) =>
      act(async () => {
        Array.from(document.querySelectorAll('button'))
          .find((button) => button.textContent?.includes(label))!
          .click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    const dialog = () => document.querySelector('[role="alertdialog"]')?.textContent ?? '';
    try {
      await act(async () =>
        root.render(
          <MemoryRouter>
            <HostProvider host={host}>
              <ToastProvider>
                <InstalledAppsPage />
              </ToastProvider>
            </HostProvider>
          </MemoryRouter>
        )
      );
      await press('Install from file');
      expect(dialog()).not.toContain('It changed after you were asked');
      await press('Install this bundle');
      expect(dialog()).toContain('It changed after you were asked');
      expect(dialog()).toContain('This app replaces Journal 1.0.0');
      await press('Install this bundle');
      expect(installBundle.mock.calls.map(([, , options]) => options)).toEqual([
        { acceptUnknownPublisher: false },
        { acceptUnknownPublisher: true, expectReplaced: 'none', expectDigest: app.digest },
        { acceptUnknownPublisher: true, expectReplaced: 'sha256:1', expectDigest: app.digest },
      ]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('asks everything again if there is another file at that path by the time of an answer', async () => {
    const { app } = fixture();
    const [one, other] = ['1', '2'].map((digit) => `sha256:${digit.repeat(64)}`);
    const publisher = (digest: string) =>
      `UNKNOWN_PUBLISHER:${JSON.stringify({ ...app, digest, signature: 'unsigned', publisher: 'Someone', replaces: null })}`;
    const grants = [{ id: 'port:web', control: 'published-port', value: { name: 'web', guest: 80, protocol: 'tcp' } }];
    const needs = { appId: 'notes', version: '1.0.0', license: 'MIT', upgrade: false, grants };
    const controls = (digest: string) =>
      `ENTITLEMENT_GRANT_REQUIRED:${JSON.stringify({ ...needs, requiredGrantIds: ['port:web'], digest })}`;
    let there = one;
    const installBundle = vi.fn(async (_source: string, _target: string, answers: InstallAnswers) => {
      if (answers.expectDigest && answers.expectDigest !== there)
        throw `Install refused: expected ${answers.expectDigest}, found ${there}.`;
      if (!answers.acceptUnknownPublisher && there !== 'known') throw publisher(there);
      if (!answers.grantIds) throw controls(there);
      return app;
    });
    const installedApps = {
      list: vi.fn().mockResolvedValue([]),
      pickBundle: vi.fn().mockResolvedValue('/x.zip'),
      installBundle,
    };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const press = (label: string) =>
      act(async () => {
        Array.from(document.querySelectorAll('button'))
          .filter((button) => button.textContent?.includes(label))
          .at(-1)!
          .click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    const dialog = () => Array.from(document.querySelectorAll('[role="alertdialog"]')).at(-1)?.textContent ?? '';
    const answers = () => installBundle.mock.calls.map(([, , each]) => each);
    const isNew = 'It changed after you were asked, so this is a new question.';
    const none = { acceptUnknownPublisher: false };
    const yes = (expectDigest: string) => ({ acceptUnknownPublisher: true, expectReplaced: 'none', expectDigest });
    try {
      await act(async () =>
        root.render(
          <MemoryRouter>
            <HostProvider host={{ installedApps, platform: 'macos' } as unknown as ConsoleHost}>
              <ToastProvider>
                <InstalledAppsPage />
              </ToastProvider>
            </HostProvider>
          </MemoryRouter>
        )
      );
      await press('Install from file');
      await press('Install this bundle');
      expect(dialog()).toContain('port:web');
      expect(dialog()).not.toContain('changed after you were asked');
      there = other;
      await press('Grant and install');
      expect(answers()).toEqual([none, yes(one), { ...yes(one), grantIds: ['port:web'] }, none]);
      expect(dialog()).toContain('Unknown Publisher');
      expect(dialog()).toContain(isNew);
      // Another one again, of which only the permissions are asked.
      there = 'known';
      await press('Install this bundle');
      expect(answers().slice(4)).toEqual([yes(other), none]);
      expect(dialog()).toContain('port:web');
      expect(dialog()).toContain('The file changed after you were asked, so this is a new question.');
      await press('Grant and install');
      expect(answers().slice(6)).toEqual([{ ...none, expectDigest: 'known', grantIds: ['port:web'] }]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it.each(['Open', 'Stop'] as const)('keeps Install from file available during %s', async (action) => {
    const item = fixture({ state: action === 'Open' ? 'stopped' : 'running' });
    const pending = () => new Promise<never>(() => {});
    const installedApps = {
      list: vi.fn().mockResolvedValue([item]),
      run: vi.fn(pending),
      stop: vi.fn(pending),
      pickBundle: vi.fn().mockResolvedValue(null),
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <MemoryRouter>
            <HostProvider host={{ platform: 'macos', installedApps } as unknown as ConsoleHost}>
              <ToastProvider>
                <InstalledAppsPage />
              </ToastProvider>
            </HostProvider>
          </MemoryRouter>
        )
      );
      await act(async () =>
        container.querySelector<HTMLButtonElement>(`button[aria-label="${action} Notes+Sync"]`)!.click()
      );
      const install = container.querySelector<HTMLButtonElement>('button[aria-label="Install from file"]')!;
      expect(install.getAttribute('aria-disabled')).toBe('false');
      expect(install.getAttribute('aria-busy')).toBe('false');
      expect(install.querySelector('[role="status"]')).toBeNull();
      await act(async () => install.click());
      expect(installedApps.pickBundle).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each(['Stop', 'Open'] as const)(
    'keeps cards mounted during the %s refetch and shows success feedback',
    async (action) => {
      let resolveList!: (apps: InstalledRuntimeApp[]) => void;
      const initial = fixture({ state: action === 'Stop' ? 'running' : 'stopped' });
      const updated = fixture({ state: action === 'Stop' ? 'stopped' : 'running' });
      const installedApps = {
        list: vi
          .fn()
          .mockResolvedValueOnce([initial])
          .mockImplementation(
            () =>
              new Promise((resolve) => {
                resolveList = resolve;
              })
          ),
        stop: vi.fn().mockResolvedValue(undefined),
        run: vi.fn().mockResolvedValue({ urls: ['http://localhost'] }),
        openWindow: vi.fn().mockResolvedValue(undefined),
      };
      const container = document.createElement('div');
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <MemoryRouter>
              <HostProvider host={{ platform: 'macos', installedApps } as unknown as ConsoleHost}>
                <ToastProvider>
                  <InstalledAppsPage />
                </ToastProvider>
              </HostProvider>
            </MemoryRouter>
          )
        );
        const card = container.querySelector('article');
        await act(async () => {
          container.querySelector<HTMLButtonElement>(`button[aria-label="${action} Notes+Sync"]`)!.click();
        });
        expect(installedApps.list).toHaveBeenCalledTimes(2);
        expect(container.querySelector('article')).toBe(card);
        expect(container.textContent).not.toContain('Loading installed apps');
        expect(container.querySelector('button[aria-busy="true"]')).not.toBeNull();
        if (action === 'Open') {
          // The address that was checked, not one that a status names.
          const url = 'http://localhost';
          expect(installedApps.openWindow).toHaveBeenCalledWith(initial.app.appId, 'local', url, expect.anything());
        }
        const message = `Notes+Sync is ${action === 'Stop' ? 'stopped' : 'running'}.`;
        expect(container.querySelector('.sr-only[role="status"]')?.textContent).toBe(message);
        expect(container.querySelector('.fixed [role="status"]')?.textContent).toBe(message);
        await act(async () => resolveList([updated]));
        expect(container.querySelector('article')).toBe(card);
        expect(card?.textContent).toContain(action === 'Stop' ? 'Stopped' : 'Running');
        expect(container.querySelector('button[aria-busy="true"]')).toBeNull();
      } finally {
        await act(async () => root.unmount());
      }
    }
  );

  it.each(['Stop', 'Open'] as const)('shows a visible error and live announcement when %s fails', async (action) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const installedApps = {
      list: vi.fn().mockResolvedValue([fixture()]),
      stop: vi.fn().mockRejectedValue(new Error('Action failed')),
      run: vi.fn().mockRejectedValue(new Error('Action failed')),
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <MemoryRouter>
            <HostProvider host={{ platform: 'macos', installedApps } as unknown as ConsoleHost}>
              <ToastProvider>
                <InstalledAppsPage />
              </ToastProvider>
            </HostProvider>
          </MemoryRouter>
        )
      );
      const card = container.querySelector('article');
      await act(async () => {
        container.querySelector<HTMLButtonElement>(`button[aria-label="${action} Notes+Sync"]`)!.click();
      });
      expect(container.querySelector('.fixed [role="alert"]')?.textContent).toBe('Action failed');
      expect(container.querySelector('.sr-only[role="status"]')?.textContent).toBe('Action failed');
      expect(container.querySelector('article')).toBe(card);
      // A refusal can also have stopped it.
      expect(installedApps.list).toHaveBeenCalledTimes(action === 'Open' ? 2 : 1);
      expect(container.querySelector('button[aria-busy="true"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      consoleError.mockRestore();
    }
  });

  describe('asking about the publisher before an app opens', () => {
    // Installed as a known publisher, so the page itself sees nothing to ask.
    const item = fixture({ state: 'stopped' });
    const about = (publisher: string): RuntimeOpenQuestion => ({
      subject: {
        target: 'local',
        appId: 'notes-sync',
        name: 'Notes+Sync',
        version: '2.5.0',
        digest: `sha256:${'2'.repeat(64)}`,
        publisher,
        publisherKeyId: null,
        signature: 'unsigned',
        running: null,
      },
      shown: {
        license: 'MIT',
        source: 'file',
        controlsSummary: { ...item.app.controlsSummary, egressHosts: ['other.example.com'] },
      },
    });
    const opened = { appId: 'notes-sync', urls: [] };
    const CHANGED = 'It changed after you were asked, so this is a new question.';
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    const dialog = () => document.querySelector('[role="alertdialog"]');
    const run = vi.fn();
    const list = vi.fn();
    let container: HTMLElement;
    let root: ReturnType<typeof createRoot>;

    const click = async (label: string) => {
      const button = [...document.querySelectorAll('button')].find((one) =>
        [one.getAttribute('aria-label'), one.textContent].includes(label)
      );
      await act(async () => {
        button!.click();
        await settle();
      });
    };
    beforeEach(async () => {
      run.mockReset();
      list.mockReset().mockResolvedValue([item, fixture({ app: { ...item.app, appId: 'other', name: 'Other' } })]);
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      const installedApps = { list, run };
      await act(async () =>
        root.render(
          <MemoryRouter>
            <HostProvider host={{ platform: 'macos', installedApps } as unknown as ConsoleHost}>
              <ToastProvider>
                <InstalledAppsPage />
              </ToastProvider>
            </HostProvider>
          </MemoryRouter>
        )
      );
    });
    afterEach(async () => {
      await act(async () => root.unmount());
      container.remove();
    });

    it.each([
      ['Open once', false],
      ['Open and remember for 30 days', true],
    ])('shows what the question is about, and "%s" answers exactly that', async (label, remember) => {
      const question = about('Someone');
      run.mockResolvedValueOnce({ question }).mockResolvedValue(opened);
      await click('Open Notes+Sync');
      expect(run).toHaveBeenLastCalledWith('notes-sync', 'local', undefined);
      const text = dialog()!.textContent;
      for (const fact of ['Notes+Sync 2.5.0', 'Someone', 'MIT', 'Unsigned', 'sha256:2222', 'file', 'other.example.com'])
        expect(text).toContain(fact);
      expect(text).not.toContain(CHANGED);
      await click(label);
      expect(run).toHaveBeenLastCalledWith('notes-sync', 'local', { subject: question.subject, remember });
      expect(run).toHaveBeenCalledTimes(2);
      expect(dialog()).toBeNull();
    });

    it('asks again, and says so, if it is another app by the time of the answer', async () => {
      const [first, second] = [about('Someone'), about('Someone Else')];
      run.mockResolvedValueOnce({ question: first }).mockResolvedValueOnce({ question: second });
      run.mockResolvedValue(opened);
      await click('Open Notes+Sync');
      await click('Open once');
      expect(dialog()!.textContent).toContain(CHANGED);
      expect(dialog()!.textContent).toContain('Someone Else');
      await click('Open once');
      expect(run).toHaveBeenLastCalledWith('notes-sync', 'local', { subject: second.subject, remember: false });
      expect(dialog()).toBeNull();
    });

    it('does not open anything on Cancel', async () => {
      run.mockResolvedValue({ question: about('Someone') });
      await click('Open Notes+Sync');
      await click('Cancel');
      expect(dialog()).toBeNull();
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('keeps the question of the later one when an earlier one asks late', async () => {
      let answerFirst: (result: object) => void;
      run.mockReturnValueOnce(new Promise((resolve) => (answerFirst = resolve)));
      run.mockResolvedValueOnce({ question: about('Of the later one') });
      await click('Open Notes+Sync');
      await click('Open Other');
      expect(dialog()!.textContent).toContain('Of the later one');
      await act(async () => {
        answerFirst({ question: about('Of the earlier one') });
        await settle();
      });
      expect(dialog()!.textContent).toContain('Of the later one');
    });

    it('takes no error for a question, whatever it quotes, and shows what has become of the app', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const refusal = `Unknown Publisher acknowledgement required ${JSON.stringify({ question: about('Someone') })}`;
      run.mockRejectedValue(refusal);
      const before = list.mock.calls.length;
      await click('Open Notes+Sync');
      expect(dialog()).toBeNull();
      expect(container.querySelector('.fixed [role="alert"]')?.textContent).toBe(refusal);
      expect(list.mock.calls.length).toBe(before + 1);
      consoleError.mockRestore();
    });
  });

  it('uses the Windows workspace label', () => {
    expect(localMachineLabel('windows')).toBe('This PC');
  });

  it('shows a Tauri invoke string rejection in the installation banner', async () => {
    await expect(installedAppsInstallMessage('Bundle is not a regular file: C:\\x.zip')).resolves.toContain(
      'Bundle is not a regular file: C:\\x.zip'
    );
  });

  it('shows an Error rejection message in the installation banner', async () => {
    await expect(installedAppsInstallMessage(new Error('install exploded'))).resolves.toContain('install exploded');
  });

  it('shows the installation fallback for an empty string rejection', async () => {
    await expect(installedAppsInstallMessage('')).resolves.toContain('The bundle could not be installed.');
  });

  it('renders the installed-apps card contract from mock frame 2', () => {
    const html = renderToStaticMarkup(<InstalledAppCard item={fixture()} />);
    expect(html).toContain('Notes+Sync');
    expect(html).toContain('v2.4.0');
    expect(html).toContain('AGPL-3.0');
    expect(html).toContain('granted 2026-09-03');
    expect(html).toContain('rounded bg-[var(--color-muted)]');
    expect(html).toContain('Running');
    expect(html).toContain('2 services');
    expect(html).toContain('web, sync');
    expect(html).toContain('egress: 1 host');
    expect(html).toContain('aria-label="Open Notes+Sync"');
    expect(html).toContain('aria-label="Stop Notes+Sync"');
    expect(html).toContain('aria-label="Logs for Notes+Sync"');
    expect(html).toContain('Open');
    expect(html).toContain('Stop');
  });

  it('renders exited and no-UI card states without an Open action', () => {
    const html = renderToStaticMarkup(
      <InstalledAppCard item={fixture({ state: 'exited', exitCode: 7, urls: [], ui: { type: 'native' } })} />
    );
    expect(html).toContain('Exited (7)');
    expect(html).toContain('No UI');
    expect(html).toContain('Logs');
    expect(html).not.toContain('aria-label="Open Notes+Sync"');
  });

  it('announces opening and stopping busy actions', () => {
    const opening = renderToStaticMarkup(<InstalledAppCard item={fixture()} busy busyAction="opening" />);
    expect(opening).toContain('Opening…');
    expect(opening).toContain('aria-busy="true"');

    const stopping = renderToStaticMarkup(<InstalledAppCard item={fixture()} busy busyAction="stopping" />);
    expect(stopping).toContain('Stopping…');
    expect(stopping).toContain('aria-busy="true"');
  });

  it('renders installed-apps-empty', () => {
    const html = renderToStaticMarkup(<InstalledAppsEmptyState onInstall={() => {}} />);
    expect(html).toContain('No apps installed in this workspace');
    expect(html).toContain('font-mono');
    expect(html).toContain('.appliance.zip');
    expect(html).toContain('Install from file');
  });

  it('renders unknown-publisher with separate requested controls', () => {
    const item = fixture();
    const html = renderDialog(
      <UnknownPublisherDialog
        action="open"
        prompt={{
          appId: item.app.appId,
          name: item.app.name,
          version: item.app.version,
          license: item.app.license,
          source: item.app.source,
          digest: item.app.digest,
          signature: 'unsigned',
          publisher: 'Local developer',
          controlsSummary: item.app.controlsSummary,
        }}
        onCancel={() => {}}
        onAccept={() => {}}
        onRemember={() => {}}
      />
    );
    expect(html).toContain('Unknown Publisher');
    expect(html).toContain('Publisher (unverified)');
    expect(html).toContain('Local developer');
    expect(html).toContain('Unsigned');
    expect(html).toContain('Requested controls');
    expect(html).toContain('Open once');
    expect(html).toContain('Open and remember for 30 days');
    expect(html.match(/<button/g)?.length).toBe(3);
    expect(html.match(/bg-\[var\(--color-primary\)\]/g)?.length).toBe(1);
  });

  it.each([
    [undefined, 'This app replaces Journal 1.0.0 and gets its data.'],
    ['work', 'Journal 1.0.0 is installed in workspace work. This app gets the same data.'],
  ])('names the app whose data an unknown publisher gets (%s)', (workspace, line) => {
    const { app } = fixture();
    const prompt = {
      ...{ appId: app.appId, name: app.name, version: app.version, license: app.license, source: app.source },
      ...{ digest: app.digest, signature: 'unsigned' as const, publisher: 'Someone' },
      controlsSummary: app.controlsSummary,
    };
    const dialog = (replaces?: UnknownPublisherPrompt['replaces']) =>
      renderDialog(
        <UnknownPublisherDialog
          action="install"
          prompt={{ ...prompt, replaces }}
          onCancel={() => {}}
          onAccept={() => {}}
        />
      );
    expect(dialog({ name: 'Journal', version: '1.0.0', digest: app.digest, workspace })).toContain(line);
    expect(dialog()).not.toContain('data.');
  });

  it('renders an accessible grant dialog with grouped required controls and selectable mounts', () => {
    const html = renderDialog(
      <GrantDialog
        platform="windows"
        wslMode="cooperative"
        prompt={{
          appId: 'notes-sync',
          version: '2.4.0',
          license: 'AGPL-3.0',
          upgrade: false,
          requiredGrantIds: ['egress:sync.example.com', 'resources:runtime'],
          grants: [
            {
              id: 'egress:sync.example.com',
              control: 'egress-host',
              value: { host: 'sync.example.com', ports: [443] },
              approvedAt: '2026-09-03T09:30:00.000Z',
            },
            {
              id: 'mount:data',
              control: 'mount',
              value: { name: 'data', source: 'volume', guest: '/data', access: 'read-write' },
              approvedAt: '2026-09-03T09:30:00.000Z',
            },
            {
              id: 'resources:runtime',
              control: 'resources',
              value: { cpus: 1, memoryMib: 512, diskGib: 2 },
              approvedAt: '2026-09-03T09:30:00.000Z',
            },
          ],
        }}
        onCancel={() => {}}
        onGrant={() => {}}
      />
    );
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="grant-dialog-title"');
    expect(html).toContain('aria-describedby="grant-dialog-description grant-wsl-egress-warning"');
    expect(html).toContain('id="grant-wsl-egress-warning"');
    expect(html).toContain('notes-sync 2.4.0 (AGPL-3.0) asks for the controls below');
    expect(html).toContain('Required');
    expect(html).toContain('Mounts');
    expect(html).toContain('egress:sync.example.com');
    expect(html).toContain('mount:data');
    expect(html).toContain('1 CPU · 512 MiB memory · 2 GiB disk');
    expect(html.match(/role="checkbox"/g)).toHaveLength(1);
    expect(html).toContain('id="grant-mount:data"');
    expect(html).not.toContain('disabled=""');
    expect(html).toContain('Grant and install');
    expect(html).toContain('WSL cooperative mode is bypassable');
  });
});

describe('security dialog interactions', () => {
  it('keeps optional mounts functional and delegates focus and busy Escape handling to Radix', async () => {
    const container = document.createElement('div');
    const invoker = document.createElement('button');
    document.body.append(invoker, container);
    invoker.focus();
    const root = createRoot(container);
    const onCancel = vi.fn();
    const onGrant = vi.fn();
    const prompt = {
      appId: 'test',
      version: '1',
      license: 'MIT',
      upgrade: false,
      requiredGrantIds: ['network'],
      grants: [
        {
          id: 'network',
          control: 'egress-host' as const,
          value: { host: 'example.com', ports: [443] },
          approvedAt: '',
        },
        {
          id: 'mount:data',
          control: 'mount' as const,
          value: { name: 'data', source: 'volume' as const, guest: '/data', access: 'read-write' as const },
          approvedAt: '',
        },
      ],
    };
    const render = (busy: boolean, visible = true) =>
      act(() =>
        root.render(<GrantDialog prompt={visible ? prompt : null} busy={busy} onCancel={onCancel} onGrant={onGrant} />)
      );
    try {
      render(false);
      const dialog = document.querySelector('[role="alertdialog"]')!;
      const buttons = dialog.querySelectorAll<HTMLButtonElement>('button:not([role="checkbox"])');
      expect(document.activeElement).toBe(buttons[0]);
      act(() => (dialog.querySelector('[role="checkbox"]') as HTMLButtonElement).click());
      act(() => buttons[1].click());
      expect(onGrant).toHaveBeenCalledWith(['network']);
      act(() => {
        buttons[1].focus();
        buttons[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(dialog.querySelector('[role="checkbox"]'));
      render(true);
      act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
      expect(onCancel).not.toHaveBeenCalled();
      render(false);
      act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
      expect(onCancel).toHaveBeenCalledOnce();
      await act(async () => {
        render(false, false);
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.activeElement).toBe(invoker);
      render(false);
      expect(document.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
    } finally {
      act(() => root.unmount());
      container.remove();
      invoker.remove();
    }
  });

  // The animated (non-reduced-motion) lane: the retained dialog stays mounted
  // and pointer-interactive for the ~120ms base exit after the prompt is nulled.
  const stubAnimatedMatchMedia = () =>
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    }));

  async function waitForAnimatedDialog() {
    for (let i = 0; i < 400; i += 1) {
      const dialog = document.querySelector('[role="alertdialog"]');
      if (dialog && !dialog.hasAttribute('data-immediate')) return;
      await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    }
    throw new Error('Timed out waiting for the animated dialog');
  }

  it('does not grant when the retained grant dialog is clicked during the exit window', async () => {
    stubAnimatedMatchMedia();
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const onGrant = vi.fn();
    const prompt = {
      appId: 'test',
      version: '1',
      license: 'MIT',
      upgrade: false,
      requiredGrantIds: ['network'],
      grants: [
        {
          id: 'network',
          control: 'egress-host' as const,
          value: { host: 'example.com', ports: [443] },
          approvedAt: '',
        },
      ],
    };
    const render = (visible: boolean) =>
      act(() =>
        root.render(
          <MotionProvider>
            <GrantDialog prompt={visible ? prompt : null} onCancel={() => {}} onGrant={onGrant} />
          </MotionProvider>
        )
      );
    try {
      render(true);
      await waitForAnimatedDialog();
      // Cancel/Escape sets the prompt to null; the retained content stays mounted for the exit.
      render(false);
      const dialog = document.querySelector('[role="alertdialog"]');
      expect(dialog).not.toBeNull();
      const grantButton = Array.from(dialog!.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Grant and install')
      )!;
      act(() => grantButton.click());
      expect(onGrant).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it('does not accept when the retained unknown-publisher dialog is clicked during the exit window', async () => {
    stubAnimatedMatchMedia();
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const onAccept = vi.fn();
    const onRemember = vi.fn();
    const item = fixture();
    const prompt = {
      appId: item.app.appId,
      name: item.app.name,
      version: item.app.version,
      license: item.app.license,
      source: item.app.source,
      digest: item.app.digest,
      signature: 'unsigned' as const,
      publisher: 'Local developer',
      controlsSummary: item.app.controlsSummary,
    };
    const render = (visible: boolean) =>
      act(() =>
        root.render(
          <MotionProvider>
            <UnknownPublisherDialog
              action="open"
              prompt={visible ? prompt : null}
              onCancel={() => {}}
              onAccept={onAccept}
              onRemember={onRemember}
            />
          </MotionProvider>
        )
      );
    try {
      render(true);
      await waitForAnimatedDialog();
      // Cancel/Escape sets the prompt to null; the retained content stays mounted for the exit.
      render(false);
      const dialog = document.querySelector('[role="alertdialog"]');
      expect(dialog).not.toBeNull();
      const buttons = Array.from(dialog!.querySelectorAll('button'));
      act(() => buttons.find((button) => button.textContent?.includes('Open once'))!.click());
      act(() => buttons.find((button) => button.textContent?.includes('Open and remember'))!.click());
      expect(onAccept).not.toHaveBeenCalled();
      expect(onRemember).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
