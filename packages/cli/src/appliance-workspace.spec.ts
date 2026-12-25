import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineCapability } from './utils/engine-capabilities.js';

const engine = vi.hoisted(() => ({
  says: {} as Record<string, EngineCapability | undefined>,
  recipe: {} as Record<string, unknown>,
  /** Whether the app answers inside the VM. */
  answers: true,
  needsRestart: false,
  exists: false,
  calls: [] as string[][],
  reports: 0,
}));

vi.mock('@appliance.sh/helper', async (original) => ({
  ...(await original<typeof import('@appliance.sh/helper')>()),
  ensureHelperBinOnPath: () => {},
}));
vi.mock('./utils/engine-capabilities.js', () => ({
  engineCapabilities: () => {
    engine.reports++;
    return (name: string) => engine.says[name];
  },
}));
vi.mock('./utils/sandbox.js', () => {
  const address = () => ({ on: true, needsRestart: engine.needsRestart, ports: [{ guest: 5173, local: 5173 }] });
  return {
    DEFAULT_SANDBOX_VM: 'shared',
    readVmSpec: () => (engine.exists ? { dev: true, docker: true } : null),
    vmStatus: () => ({ running: engine.exists }),
    waitForAgentRuntime: async () => {},
    waitForDocker: async () => {},
    runVm: (args: string[]) => engine.calls.push(args) && 0,
    runVmCapture: (args: string[]) => engine.calls.push(args) && { status: 0, stdout: JSON.stringify(address()) },
    // Asked whether the app answers, or else for the recipe saved for it.
    vmRunScript: (_: string, line: string) => {
      const script = Buffer.from(/printf %s (\S+) >>/.exec(line)![1], 'base64').toString();
      const said = engine.answers ? 'answers\n' : '';
      return { status: 0, stdout: script.includes('curl') ? said : JSON.stringify(engine.recipe) };
    },
  };
});

const recipe = { run: { app: 'serve' }, open: 'http://localhost:5173' };
const refused = async () => Promise.reject(new Error('refused'));

/** Run the command. `here` is what this computer gets from the address. */
async function open(given: Partial<typeof engine>, flags: string[] = [], here = async () => new Response('ok')) {
  Object.assign(
    engine,
    { says: {}, recipe, answers: true, needsRestart: false, exists: false, calls: [], reports: 0 },
    given
  );
  const lines: string[] = [];
  const say = (line = '') => void lines.push(stripVTControlCharacters(String(line)));
  vi.spyOn(console, 'log').mockImplementation(say);
  vi.spyOn(console, 'error').mockImplementation(say);
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  const asked = vi.fn(here);
  vi.stubGlobal('fetch', asked);
  // Waiting takes no time.
  vi.stubGlobal('setTimeout', (then: () => void) => setImmediate(then));
  process.argv = ['node', 'workspace', 'open', 'owner/web', ...flags];
  vi.resetModules();
  await import('./appliance-workspace.js');
  await vi.waitFor(() => expect(lines.join('\n')).toMatch(/Terminal|See what it is doing/), 20_000);
  expect(engine.reports).toBe(1);
  const called = (command: string) => engine.calls.filter(([name]) => name === command);
  return {
    text: lines.join('\n'),
    create: called('create')[0],
    ports: called('ports'),
    asked: asked.mock.calls.length,
    failed: exit.mock.calls.length > 0,
  };
}

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const sized = ['--cpus', '4', '--memory', '6144', '--disk', '20'];

const no = (reason: string): EngineCapability => ({ status: 'unavailable', reason });
const windows = { 'vm-size': no('One size for all.'), 'dev-ports': no('Not built yet.') };
const mac = { 'vm-size': { status: 'available' }, 'dev-ports': { status: 'available' } } as const;

describe('appliance workspace open', { timeout: 30_000 }, () => {
  it('leaves out what the engine cannot do, and still checks the address', async () => {
    const { text, create, ports, asked } = await open({ says: windows }, ['--memory', '8192']);
    expect(create).toEqual(['create', 'shared', '--dev', '--docker']);
    expect(text).toContain("The VM's size was not set. One size for all.");
    expect(ports).toEqual([]);
    expect(asked).toBe(1);
    expect(text).toMatch(/web is ready\n +Open +http:\/\/localhost:5173\/\n +If this shows something else/);
    expect(text).not.toContain('usual port');
  });

  it('says so when the app runs and this computer gets no answer', async () => {
    const { text, asked, failed } = await open({ says: windows }, [], refused);
    expect(asked).toBe(10);
    expect(text).toMatch(/web answers in the VM, but not on this computer\n +Tried +http:\/\/localhost:5173\n/);
    expect(text).toContain('Another program or VM on this computer uses the same port.');
    expect(text).toContain('WSL forwarding is turned off');
    expect(text).not.toMatch(/is ready|Open /);
    expect(failed).toBe(false);
  });

  it('fails with the same words on both when the app does not come up', async () => {
    const words = 'web started, but nothing answered at http://localhost:5173 within 5 minutes.';
    const there = await open({ says: windows, answers: false });
    expect([there.failed, there.asked]).toEqual([true, 0]);
    expect(there.text).toContain(words);
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000));
    const here = await open({ says: mac }, [], refused);
    expect(here.failed).toBe(true);
    expect(here.text).toContain(words);
  });

  it('sets the size, opens the ports and waits unless the engine clearly cannot', async () => {
    const unsure: EngineCapability = { status: 'unknown', reason: 'macOS does not say.' };
    for (const says of [mac, {}, { 'vm-size': unsure, 'dev-ports': unsure }]) {
      const { text, create, ports, asked } = await open({ says });
      expect(create).toEqual(['create', 'shared', '--dev', '--docker', ...sized]);
      expect(ports.slice(0, 2)).toEqual([
        ['ports', 'shared', '--on'],
        ['ports', 'shared', '--web', '5173'],
      ]);
      expect(asked).toBe(1);
      expect(text).toMatch(/web is ready\n +Open +http:\/\/localhost:5173/);
      expect(text).not.toMatch(/not set|something else/);
    }
  });

  it('leaves out only the one the engine lacks', async () => {
    const noSize = await open({ says: { ...mac, 'vm-size': windows['vm-size'] } });
    expect(noSize.create).toEqual(['create', 'shared', '--dev', '--docker']);
    expect(noSize.ports[0]).toEqual(['ports', 'shared', '--on']);
    const noPorts = await open({ says: { ...mac, 'dev-ports': windows['dev-ports'] } });
    expect(noPorts.create).toEqual(['create', 'shared', '--dev', '--docker', ...sized]);
    expect(noPorts.ports).toEqual([]);
  });

  it('leaves the size of a VM that exists alone', async () => {
    for (const says of [mac, windows]) {
      const { text, create, asked } = await open({ says, exists: true });
      expect(create).toBeUndefined();
      expect(text).not.toContain('size');
      expect(text).toContain('web is ready');
      expect(asked).toBe(1);
      const flagged = await open({ says, exists: true }, ['--cpus', '2']);
      expect(flagged.create).toBeUndefined();
      expect(flagged.text).toContain('already exists, so its size was left alone');
    }
  });

  it('calls nothing ready that was not checked', async () => {
    const quiet = { run: { app: 'serve' } };
    const cases: [Parameters<typeof open>, string][] = [
      [[{ says: windows }, ['--no-run']], 'web is set up'],
      [[{ says: mac }, ['--no-run']], 'web is set up'],
      [[{ says: windows, recipe: quiet }], 'web was started'],
      [[{ says: mac, recipe: quiet }], 'web was started'],
      [[{ says: mac, needsRestart: true }], 'web was started'],
    ];
    for (const [given, words] of cases) {
      const { text, asked } = await open(...given);
      expect(text).toContain(words);
      expect(text).not.toContain('is ready');
      expect(asked).toBe(0);
    }
  });
});
