import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { HostProvider } from '@/providers/host-provider';
import type { ConsoleHost, MicroVmStatus } from '@/lib/host';
import { RuntimeDetail, askToDelete, whatIsDeleted } from './runtime-detail';

vi.mock('@/providers/terminal-sessions-provider', () => ({ useTerminalSessions: () => ({}) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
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
