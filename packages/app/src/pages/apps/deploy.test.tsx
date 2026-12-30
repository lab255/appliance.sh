// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MotionProvider } from '@appliance.sh/ui/motion-provider';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/toast';
import type { ConsoleHost } from '@/lib/host';
import { workUnderWay } from '@/lib/work-under-way';
import { HostProvider } from '@/providers/host-provider';
import { DeployPage } from './deploy';

const ok = (data: unknown) => ({ success: true, data });
const client = vi.hoisted(() => ({
  getClusterInfo: vi.fn(),
  createBuild: vi.fn(),
  listProjects: vi.fn(),
  listEnvironments: vi.fn(),
  deleteEnvironment: vi.fn(),
  createEnvironment: vi.fn(),
  deploy: vi.fn(),
  getDeployment: vi.fn(),
}));
vi.mock('@/hooks/use-appliance-client', () => ({ useApplianceClient: () => client }));
vi.mock('@/hooks/use-selected-cluster', () => {
  const cluster = { id: 'cloud', name: 'cloud' };
  const config = { clusters: [cluster], selectedClusterId: 'cloud' };
  return { useSelectedCluster: () => ({ cluster, config, isLoading: false }) };
});

/** A call that the test lets end. */
const held = (mock: ReturnType<typeof vi.fn>) => {
  let end!: (value: unknown) => void;
  mock.mockReturnValue(new Promise((resolve) => (end = resolve)));
  return (value: unknown) => act(async () => end(value));
};
async function until(ready: () => unknown) {
  for (let tries = 0; !ready(); tries++) {
    if (tries > 400) throw new Error(`still waiting: ${document.body.textContent}`);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }
}
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((element) => element.textContent!.trim() === name && !element.disabled);
const click = async (name: string) => {
  await until(() => button(name));
  await act(async () => button(name)!.click());
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  for (const mock of Object.values(client)) mock.mockReset();
  client.getClusterInfo.mockResolvedValue(ok({ baseConfig: { type: 'appliance-base-kubernetes', kubernetes: {} } }));
  client.createBuild.mockResolvedValue(ok({ buildId: 'b', uploadUrl: 'https://example.test/upload' }));
});
afterEach(() => vi.unstubAllGlobals());

/** Starts a deploy and leaves the page once the source is with the server. */
async function deployAndLeave() {
  const upload = vi.fn(async () => {});
  const host = {
    local: {
      pickDirectory: async () => '/work/notes',
      readApplianceManifest: async () => ({ name: 'notes', type: 'container', manifestPath: '/work/notes/a.json' }),
      packageAndUploadBuild: upload,
    },
  } as unknown as ConsoleHost;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <HostProvider host={host}>
            <MotionProvider>
              <ToastProvider>
                <DeployPage />
              </ToastProvider>
            </MotionProvider>
          </HostProvider>
        </QueryClientProvider>
      </MemoryRouter>
    )
  );
  await click('Pick folder');
  await click('Next: review settings');
  await click('Build & deploy');
  await until(() => client.listProjects.mock.calls.length);
  expect(upload).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
  container.remove();
}

it('counts a deploy as work until the server has it, also after the page is left', async () => {
  const projects = held(client.listProjects);
  await deployAndLeave();
  expect(workUnderWay()).toEqual(['deploy']);

  // Between the deletion of an old environment and the new one.
  client.listEnvironments.mockResolvedValue(ok([{ id: 'old', name: 'local', stackName: 'other' }]));
  const created = held(client.createEnvironment);
  await projects(ok([{ id: 'p', name: 'notes' }]));
  await until(() => client.createEnvironment.mock.calls.length);
  expect(client.deleteEnvironment).toHaveBeenCalledTimes(1);
  expect(workUnderWay()).toEqual(['deploy']);

  const accepted = held(client.deploy);
  await created(ok({ id: 'e' }));
  await until(() => client.deploy.mock.calls.length);
  expect(workUnderWay()).toEqual(['deploy']);

  // What is left is to look at the server.
  client.getDeployment.mockReturnValue(new Promise(() => {}));
  await accepted(ok({ id: 'd' }));
  expect(workUnderWay()).toEqual([]);
});

it('no longer counts a deploy that failed', async () => {
  const projects = held(client.listProjects);
  await deployAndLeave();
  expect(workUnderWay()).toEqual(['deploy']);
  await projects({ success: false, error: { message: 'no' } });
  expect(workUnderWay()).toEqual([]);
});
