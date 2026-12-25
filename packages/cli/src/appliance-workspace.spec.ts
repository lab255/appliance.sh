import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineCapability } from './utils/engine-capabilities.js';

const engine = vi.hoisted(() => ({
  says: {} as Record<string, EngineCapability | undefined>,
  calls: [] as string[][],
}));

vi.mock('@appliance.sh/helper', async (original) => ({
  ...(await original<typeof import('@appliance.sh/helper')>()),
  ensureHelperBinOnPath: () => {},
}));
vi.mock('./utils/engine-capabilities.js', () => ({ engineCapability: (name: string) => engine.says[name] }));
vi.mock('./utils/sandbox.js', () => {
  const address = { on: true, needsRestart: false, ports: [{ guest: 5173, local: 5173 }] };
  const recipe = JSON.stringify({ run: { app: 'serve' }, open: 'http://localhost:5173' });
  return {
    DEFAULT_SANDBOX_VM: 'shared',
    readVmSpec: () => null,
    vmStatus: () => null,
    waitForAgentRuntime: async () => {},
    waitForDocker: async () => {},
    runVm: (args: string[]) => engine.calls.push(args) && 0,
    runVmCapture: (args: string[]) => engine.calls.push(args) && { status: 0, stdout: JSON.stringify(address) },
    // The only answer that matters is the recipe saved for the project.
    vmRunScript: () => ({ status: 0, stdout: recipe }),
  };
});

async function open(says: typeof engine.says, ...flags: string[]) {
  Object.assign(engine, { says, calls: [] });
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line = '') => void lines.push(stripVTControlCharacters(String(line))));
  const answer = vi.fn(async () => new Response('ok'));
  vi.stubGlobal('fetch', answer);
  process.argv = ['node', 'workspace', 'open', 'owner/web', ...flags];
  vi.resetModules();
  await import('./appliance-workspace.js');
  await vi.waitFor(() => expect(lines.join('\n')).toContain('Terminal'), 20_000);
  const called = (command: string) => engine.calls.filter(([name]) => name === command);
  return { text: lines.join('\n'), create: called('create')[0], ports: called('ports'), waited: answer.mock.calls };
}

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const sized = ['--cpus', '4', '--memory', '6144', '--disk', '20'];

describe('appliance workspace open', { timeout: 30_000 }, () => {
  it('leaves out what the engine cannot do, and says so', async () => {
    const no = (reason: string): EngineCapability => ({ status: 'unavailable', reason });
    const says = { 'vm-size': no('One size for all.'), 'dev-ports': no('Not built yet.') };
    const { text, create, ports, waited } = await open(says, '--memory', '8192');
    expect(create).toEqual(['create', 'shared', '--dev', '--docker']);
    expect(text).toContain("The VM's size was not set. One size for all.");
    expect(ports).toEqual([]);
    expect(waited).toEqual([]);
    expect(text).toMatch(
      /Try +http:\/\/localhost:5173\n.*opened no ports and did not wait for the app\. Not built yet\./
    );
  });

  it('sets the size, opens the ports and waits where the engine can, or is too old to say', async () => {
    for (const says of [{ 'vm-size': { status: 'available' }, 'dev-ports': { status: 'available' } } as const, {}]) {
      const { text, create, ports, waited } = await open(says);
      expect(create).toEqual(['create', 'shared', '--dev', '--docker', ...sized]);
      expect(ports.slice(0, 2)).toEqual([
        ['ports', 'shared', '--on'],
        ['ports', 'shared', '--web', '5173'],
      ]);
      expect(waited).toHaveLength(1);
      expect(text).toMatch(/Open +http:\/\/localhost:5173/);
      expect(text).not.toContain('not set');
    }
  });
});
