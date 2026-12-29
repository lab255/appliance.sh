// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HostProvider } from '@/providers/host-provider';
import type { ConsoleHost, MicroVmStatus } from '@/lib/host';
import { RuntimeDetail, askToDelete, whatIsDeleted } from './runtime-detail';

vi.mock('@/providers/terminal-sessions-provider', () => ({ useTerminalSessions: () => ({}) }));
const confirm = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => confirm }));
vi.mock('@/components/ui/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

const helper = 'Start the Sandbox to use Internet access, Credentials, and Facts. Set up hosting to use Workloads.';

describe('Sandbox helper', () => {
  it.each([
    { running: false, kubeconfigReady: false },
    { running: true, kubeconfigReady: false },
    { running: true, kubeconfigReady: true },
  ])('follows sandbox state: %j', ({ running, kubeconfigReady }) => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(['microvm', 'appliance', 'status'], {
      available: true,
      running,
      kubeconfigReady,
      clusterProvisioned: false,
    });
    client.setQueryData(['microvm', 'list'], []);
    const host = { vm: { instance: () => ({}) } } as unknown as ConsoleHost;
    try {
      const html = renderToStaticMarkup(
        <MemoryRouter>
          <QueryClientProvider client={client}>
            <HostProvider host={host}>
              <RuntimeDetail name="appliance" clusterId="microvm:appliance" />
            </HostProvider>
          </QueryClientProvider>
        </MemoryRouter>
      );
      expect(html.includes(helper)).toBe(!running);
      // Hosting remains unavailable in the running core-only regression case.
      expect(html).toMatch(/<button[^>]*disabled[^>]*>Workloads<\/button>/);
    } finally {
      client.clear();
    }
  });
});

it('says before a Sandbox is deleted that a second system goes too', () => {
  const alsoDeleted = "This also deletes the kept old system 'appliance-vm-a' and the data in it.";
  expect(whatIsDeleted({ alsoDeleted })).toBe(`${whatIsDeleted({})} ${alsoDeleted}`);
  expect(whatIsDeleted({})).toMatch(/are kept\.$/);
});

describe('the question before a Sandbox is deleted', () => {
  const alsoDeleted = "This also deletes the kept old system 'appliance-vm-a' and the data in it.";
  const ask = async (status: Partial<MicroVmStatus>, answer = true) => {
    const vm = { status: vi.fn().mockResolvedValue({ exists: true, ...status }), remove: vi.fn() };
    const confirm = vi.fn().mockResolvedValue(answer);
    return { vm, confirm, remove: await askToDelete('dev', vm, confirm) };
  };

  it('looks anew, and the engine gets what the person agreed to', async () => {
    const { vm, confirm, remove } = await ask({ alsoDeleted });
    expect(vm.status).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]![0].description).toContain(alsoDeleted);
    await remove!();
    expect(vm.remove).toHaveBeenCalledWith(alsoDeleted);
  });

  it('tells the engine as well when nothing else was named', async () => {
    const { vm, remove } = await ask({});
    await remove!();
    expect(vm.remove).toHaveBeenCalledWith('');
  });

  it('is not asked when the Sandbox cannot be read, and a no deletes nothing', async () => {
    await expect(ask({ exists: false, message: 'vm.json is damaged' })).rejects.toThrow('vm.json is damaged');
    expect((await ask({ alsoDeleted }, false)).remove).toBeNull();
  });
});

describe('the button that deletes a Sandbox', () => {
  beforeAll(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });
  afterAll(() => vi.unstubAllGlobals());

  const exists = { available: true, exists: true, running: false, clusterProvisioned: false } as MicroVmStatus;

  /** Clicks Delete while the read of the state is still open. */
  async function clicked(body: (page: Clicked) => Promise<void>) {
    let settle!: { resolve: (status: MicroVmStatus) => void; reject: (error: Error) => void };
    const vm = {
      status: vi.fn(() => new Promise<MicroVmStatus>((resolve, reject) => (settle = { resolve, reject }))),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    confirm.mockReset();
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    client.setQueryData(['microvm', 'dev', 'status'], exists);
    client.setQueryData(['microvm', 'list'], []);
    const host = { vm: { instance: () => vm, list: async () => [] } } as unknown as ConsoleHost;
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const button = () =>
      [...container.querySelectorAll('button')].find((candidate) => /^Delet/.test(candidate.textContent!.trim()))!;
    try {
      await act(async () =>
        root.render(
          <MemoryRouter>
            <QueryClientProvider client={client}>
              <HostProvider host={host}>
                <RuntimeDetail name="dev" clusterId="microvm:dev" />
              </HostProvider>
            </QueryClientProvider>
          </MemoryRouter>
        )
      );
      vm.status.mockClear();
      act(() => button().click());
      await body({ vm, container, button, read: () => settle });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      client.clear();
    }
  }
  interface Clicked {
    vm: { status: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };
    container: HTMLElement;
    button: () => HTMLButtonElement;
    read: () => { resolve: (status: MicroVmStatus) => void; reject: (error: Error) => void };
  }
  const isBusy = (button: HTMLButtonElement) =>
    button.getAttribute('aria-busy') === 'true' && button.getAttribute('aria-disabled') === 'true';
  const wait = (condition: () => void) => act(() => vi.waitFor(condition));

  it('is busy at once, before the state is read, and reads it once', () =>
    clicked(async ({ vm, button }) => {
      expect(isBusy(button())).toBe(true);
      expect(button().textContent).toContain('Delete Sandbox');
      expect(vm.status).not.toHaveBeenCalled();
      button().click();
      await wait(() => expect(vm.status).toHaveBeenCalled());
      expect(vm.status).toHaveBeenCalledOnce();
      expect(confirm).not.toHaveBeenCalled();
    }));

  it('is not busy while the question is open, and a no leaves it as it was', () =>
    clicked(async ({ vm, button, read }) => {
      let answer!: (yes: boolean) => void;
      confirm.mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)));
      await wait(() => expect(vm.status).toHaveBeenCalled());
      await act(async () => read().resolve(exists));
      expect(confirm).toHaveBeenCalledOnce();
      expect(isBusy(button())).toBe(false);
      await act(async () => answer(false));
      expect(isBusy(button())).toBe(false);
      expect(vm.remove).not.toHaveBeenCalled();
    }));

  it('says that it deletes only after a yes', () =>
    clicked(async ({ vm, button, read }) => {
      confirm.mockResolvedValue(true);
      vm.remove.mockReturnValue(new Promise(() => {}));
      await wait(() => expect(vm.status).toHaveBeenCalled());
      expect(button().textContent).not.toContain('Deleting');
      await act(async () => read().resolve(exists));
      await wait(() => expect(vm.remove).toHaveBeenCalledOnce());
      expect(button().textContent).toContain('Deleting…');
      expect(button().disabled).toBe(true);
      expect(button().getAttribute('aria-disabled')).toBeNull();
      expect(button().getAttribute('aria-busy')).toBe('true');
    }));

  it('can be used again after a read that failed', () =>
    clicked(async ({ vm, container, button, read }) => {
      await wait(() => expect(vm.status).toHaveBeenCalled());
      await act(async () => read().reject(new Error('The state could not be read')));
      expect(container.textContent).toContain("couldn't be deleted");
      expect(isBusy(button())).toBe(false);
      expect(confirm).not.toHaveBeenCalled();
    }));
});
