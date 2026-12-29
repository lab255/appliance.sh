import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineCapability } from './utils/engine-capabilities.js';

const engine = vi.hoisted(() => ({
  says: {} as Record<string, EngineCapability | undefined>,
  recipe: {} as Record<string, unknown> | null,
  /** The project's own files, if they are to say how it runs. */
  files: {} as Record<string, string>,
  /** What is seen in the VM, one look after another; the last one stays. */
  looks: [] as string[],
  /** What a stop says. */
  left: 'checked',
  running: true as boolean | null,
  needsRestart: false,
  exists: false,
  script: '',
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
  const said = (script: string) => {
    if (script.includes('kill-session')) return engine.left;
    if (script.includes('containers ')) return engine.looks.length > 1 ? engine.looks.shift()! : engine.looks[0];
    if (script.includes('capture-pane')) return '|  at line 1\n|Error: no database';
    if (script.includes('package.json')) {
      const files = Object.entries(engine.files).map(([file, text]) => [file, btoa(text), '.'].join('\t'));
      return files.join('\n');
    }
    // The recipe saved for it.
    return engine.recipe ? JSON.stringify(engine.recipe) : '';
  };
  const address = () => ({ on: true, needsRestart: engine.needsRestart, ports: [{ guest: 5173, local: 5173 }] });
  return {
    DEFAULT_SANDBOX_VM: 'shared',
    readVmSpec: () => (engine.exists ? { dev: true, docker: true } : null),
    vmStatus: () => (engine.running === null ? null : { running: engine.exists && engine.running }),
    waitForAgentRuntime: async () => {},
    waitForDocker: async () => {},
    runVm: (args: string[]) => {
      // The last part of a script whose output is shown.
      engine.script = '';
      return engine.calls.push(args) && 0;
    },
    runVmCapture: (args: string[]) => engine.calls.push(args) && { status: 0, stdout: JSON.stringify(address()) },
    vmRunScript: (_: string, line: string) => {
      engine.script += /printf %s (\S+) >>/.exec(line)![1];
      if (!line.includes('base64 -d')) return { status: 0, stdout: '' };
      const script = Buffer.from(engine.script, 'base64').toString();
      engine.script = '';
      return { status: 0, stdout: said(script) };
    },
  };
});

const recipe = { run: { app: 'serve' }, open: 'http://localhost:5173' };
const refused = async () => Promise.reject(new Error('refused'));

const UP = 'command app running\nstatus 200';

/** Run the command. `here` is what this computer gets from the address. */
async function open(
  given: Partial<typeof engine>,
  flags: string[] = [],
  here: (url: string) => Promise<Response> = async () => new Response('ok')
) {
  Object.assign(
    engine,
    {
      says: {},
      recipe,
      files: {},
      looks: [UP],
      needsRestart: false,
      running: true,
      exists: false,
      calls: [],
      reports: 0,
    },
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
  await vi.waitFor(() => expect(lines.join('\n')).toMatch(/Terminal|appliance workspace open web/), 20_000);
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
    expect(asked).toBe(2);
    expect(text).toMatch(/web is ready\n +Open +http:\/\/localhost:5173\/\n +If this shows something else/);
    expect(text).not.toContain('usual port');
  });

  it('says so when the app runs and this computer gets no answer', async () => {
    const { text, asked, failed } = await open({ says: windows }, [], refused);
    expect(asked).toBe(11);
    expect(text).toMatch(/web answers in the VM, but not on this computer\n +Tried +http:\/\/localhost:5173\n/);
    expect(text).toContain('Another program or VM on this computer uses the same port.');
    expect(text).toContain('WSL forwarding is turned off');
    expect(text).not.toMatch(/is ready|Open /);
    expect(failed).toBe(false);
  });

  it('fails with the same words on both when the app does not come up', async () => {
    const words = 'web was started, but nothing answered at http://localhost:5173 within 5 minutes.';
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000));
    const looks = ['command app running\nstatus 000'];
    const there = await open({ says: windows, looks });
    expect([there.failed, there.asked]).toEqual([true, 0]);
    expect(there.text).toContain(words);
    expect(there.text).toContain("Last output of 'app':\n    at line 1\n  Error: no database");
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000));
    const here = await open({ says: mac, looks }, [], refused);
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
      expect(asked).toBe(2);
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
      expect(asked).toBe(2);
      const flagged = await open({ says, exists: true }, ['--cpus', '2']);
      expect(flagged.create).toBeUndefined();
      expect(flagged.text).toContain('already exists, so its size was left alone');
    }
  });

  it('calls nothing ready that was not checked', async () => {
    const quiet = { run: { app: 'serve' } };
    const cases: [Parameters<typeof open>, string][] = [
      [[{ says: windows }, ['--no-run']], 'web is set up, and was not started'],
      [[{ says: mac }, ['--no-run']], 'web is set up, and was not started'],
      [[{ says: mac, recipe: { run: {} } }], 'Appliance found nothing in it to start'],
      [
        [{ says: mac, needsRestart: true }],
        'web is running\n            It answers at http://localhost:5173 in the VM.',
      ],
    ];
    for (const says of [windows, mac])
      cases.push([[{ says, recipe: quiet, looks: ['command app running'] }], 'web is running\n            Its recipe']);
    let now = 0;
    for (const [given, words] of cases) {
      vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000));
      const { text, asked, failed } = await open(...given);
      expect(text).toContain(words);
      expect(text).not.toMatch(/is ready|was started/);
      expect([asked, failed]).toEqual([0, false]);
    }
  });

  it.each(['before', 'just after'])('fails if a command ends %s it answers', async (when) => {
    const ended = 'command app ended 3\nstatus 200';
    const { text, failed } = await open({ says: mac, looks: when === 'before' ? [ended] : [UP, ended] });
    expect(failed).toBe(true);
    expect(text).toContain("web is not running: its command 'app' ended by itself (exit 3).");
    expect(text).toContain('appliance workspace shell web --session app');
    expect(text).toContain('Error: no database');
    expect(text).not.toContain('is ready');
  });

  it('lets a command end well only if others go on', async () => {
    const both = { ...recipe, run: { services: 'docker compose up -d', app: 'serve' } };
    const looks = (services: string, app: string) => [`command services ${services}\ncommand app ${app}\nstatus 200`];
    expect((await open({ says: mac, exists: true, recipe: both, looks: looks('ended 0', 'running') })).text).toContain(
      'web is ready'
    );
    for (const [services, app] of ['ended 0,ended 0', 'ended 1,running', 'ended,running', 'gone,running'].map((all) =>
      all.split(',')
    ))
      expect((await open({ says: mac, exists: true, recipe: both, looks: looks(services!, app!) })).failed).toBe(true);
  });

  it('finds the page by itself, and leaves out the pages of containers', async () => {
    const looks = [
      'command services running\ncommand app running\nport 5432 000 container\nport 8025 200 container',
      'command services running\ncommand app running\nport 8025 200 container\nport 5173 200 command',
    ];
    const both = { run: { services: 'docker compose up', app: 'serve' } };
    const { text } = await open({ says: mac, exists: true, recipe: both, looks });
    expect(text).toMatch(/web is ready\n +Open +http:\/\/localhost:5173\//);
  });
});

describe('what nobody can see', { timeout: 30_000 }, () => {
  it.each(['command app ended 0\nunsure', 'command app unseen'])('does not make an app ready: %j', async (look) => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000));
    // Another project in the same VM answers.
    const { text, failed } = await open({ says: mac, exists: true, looks: [`${look}\nstatus 200`] });
    expect(failed).toBe(true);
    expect(text).toContain('It is not known whether web runs');
    expect(text).not.toContain('web is ready');
  });
});

describe('containers that do not run yet', { timeout: 30_000 }, () => {
  const services = { run: { services: 'docker compose up', app: 'serve' }, open: 'http://localhost:5173' };
  const looks = (more: string) => [`command services running\ncommand app running\nstatus 200${more}`];

  it('are named next to a page that answers', async () => {
    const early = await open({ says: mac, exists: true, recipe: services, looks: looks('') });
    expect(early.failed).toBe(false);
    expect(early.text).toContain('web is ready');
    expect(early.text).toMatch(/none of its containers runs yet.*\n.* workspace shell web --session services/);
    for (const more of ['\ncontainer web-db-1', '\nunsure']) {
      const { text } = await open({ says: mac, exists: true, recipe: services, looks: looks(more) });
      expect(text).not.toContain('containers');
    }
    expect((await open({ says: mac, exists: true })).text).not.toContain('containers');
  });
});

describe('the address that open finds', { timeout: 30_000 }, () => {
  const guessed = { recipe: null, files: { 'package.json': '{"scripts":{"dev":"serve"}}', 'package-lock.json': '{}' } };
  const only = (port: number) => async (url: string) =>
    new URL(url).port === String(port) ? new Response('ok') : refused();
  const inner = 'command app running\nport 3000 200 command';
  const both = `${inner}\nport 5173 200 command`;
  const passes = () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 5000));
  };

  it('is not needed if the recipe names none, also if a port of its own shows something', async () => {
    passes();
    const { text, failed } = await open({ says: mac, recipe: { run: { app: 'work' } }, looks: [inner] }, [], refused);
    expect(failed).toBe(false);
    expect(text).toContain('web is running');
    expect(text).not.toMatch(/is ready|Open /);
  });

  it('is the port that this computer reaches, also if it comes later', async () => {
    const { text, failed } = await open({ says: mac, ...guessed, looks: [inner, inner, both] }, [], only(5173));
    expect(failed).toBe(false);
    expect(text).toMatch(/web is ready\n +Open +http:\/\/localhost:5173\//);
  });

  it('is not one of two that answer once each', async () => {
    passes();
    const page = (port: number) => `command app running\nport ${port} 200 command`;
    const looks = [page(3000), page(5173), 'command app running'];
    const windowsOnly = await open({ says: windows, ...guessed, looks });
    expect(windowsOnly.failed).toBe(true);
    expect(windowsOnly.text).toContain('its page answered and then stopped answering');
    passes();
    const stays = await open({ says: windows, ...guessed, looks: [page(3000), page(5173)] });
    expect(stays.text).toMatch(/web is ready\n +Open +http:\/\/localhost:5173\//);
    expect(stays.asked).toBe(3);
  });

  it.each([
    ['a guessed', guessed, 'its page answered'],
    ["the recipe's", { recipe }, 'its page answered at http://localhost:5173'],
  ])('has to answer twice: %s one', async (_, given, words) => {
    const looks = [both, 'command app running\nstatus 000'];
    const once = () => {
      let asked = 0;
      return async () => (asked++ ? refused() : new Response('ok'));
    };
    passes();
    const { text, failed } = await open({ says: mac, ...given, looks }, [], once());
    expect(failed).toBe(true);
    expect(text).toContain(words);
    expect(text).toContain('and then stopped answering');
    expect(text).not.toContain('web is ready');
    // Back in time, it is ready.
    let asked = 0;
    const back = await open({ says: mac, ...given, looks: [both, 'command app running', both] }, [], async () =>
      asked++ === 1 ? refused() : new Response('ok')
    );
    expect(back.text).toContain('web is ready');
  });
});

describe('appliance workspace stop', { timeout: 30_000 }, () => {
  async function stop(given: Partial<typeof engine>) {
    Object.assign(engine, { recipe, files: {}, exists: true, running: true, left: 'checked', ...given });
    const lines: string[] = [];
    const say = (line = '') => void lines.push(stripVTControlCharacters(String(line)));
    vi.spyOn(console, 'log').mockImplementation(say);
    vi.spyOn(console, 'error').mockImplementation(say);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    process.argv = ['node', 'workspace', 'stop', 'web'];
    vi.resetModules();
    await import('./appliance-workspace.js');
    await vi.waitFor(() => expect(lines).not.toEqual([]));
    return { text: lines.join('\n'), failed: exit.mock.calls.length > 0 };
  }

  it('says stopped only if nothing is left', async () => {
    expect(await stop({})).toEqual({ text: 'Stopped web. Its files stay in the VM.', failed: false });
    const left = await stop({ left: 'container web-db-1\ncontainer web-mail-1\nprocess 12\nchecked' });
    expect(left.failed).toBe(true);
    expect(left.text).toContain('These still run: containers web-db-1, web-mail-1; processes 12.');
    expect(left.text).toContain('docker stop web-db-1 web-mail-1');
    expect(left.text).not.toContain('Stopped web');
  });

  it.each([
    ['Docker says nothing', { left: 'unsure\nchecked' }],
    ['the script did not reach its end', { left: '' }],
    ['a terminal cannot be looked at', { left: 'unseen\nchecked' }],
    ['what to end could not be written down', { left: 'unsaved\nchecked' }, 'web was not stopped'],
    ["the VM's state cannot be read", { running: null }],
    ["the VM's state is incomplete", { running: undefined }],
  ])('says that it does not know if %s', async (_, given, words = 'It is not known whether') => {
    const { text, failed } = await stop(given);
    expect(failed).toBe(true);
    expect(text).toContain(words);
    expect(text).not.toMatch(/Stopped web|is stopped/);
  });

  it('says so if there is nothing to stop', async () => {
    expect((await stop({ running: false })).text).toBe("web does not run: VM 'shared' is stopped.");
    expect(await stop({ exists: false })).toMatchObject({ failed: true });
  });
});
