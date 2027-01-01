import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as prompts from '@inquirer/prompts';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@inquirer/prompts');
/** What a later version of the sandbox would say it is. */
const contract = vi.hoisted(() => ({ next: '' }));
vi.mock('../sandbox/index.js', async (original) => {
  const sandbox = await original<typeof import('../sandbox/index.js')>();
  return {
    ...sandbox,
    get SANDBOX_CONTRACT() {
      return contract.next || sandbox.SANDBOX_CONTRACT;
    },
  };
});

let root: string;
let home: string;
let folder: string;
let printed: string[];

const settings = { manifest: 'v1', type: 'other', name: 'shop' };
/** Throws when it runs, so a run that should not be is seen. */
const CANARY = `throw new Error('canary: it ran');\nexport default ${JSON.stringify(settings)};`;
const GOOD = `export default ${JSON.stringify(settings)};`;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-code-')));
  [home, folder] = ['home', 'shop'].map((name) => path.join(root, name));
  for (const dir of [path.join(home, '.appliance'), folder]) fs.mkdirSync(dir, { recursive: true });
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
  printed = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((line = '') => void printed.push(line));
  }
  vi.mocked(prompts.confirm).mockReset().mockResolvedValue(false);
  contract.next = '';
});

afterEach(() => {
  terminal(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function terminal(isTTY: boolean | undefined): void {
  for (const stream of [process.stdin, process.stdout, process.stderr]) {
    Object.defineProperty(stream, 'isTTY', { value: isTTY, configurable: true });
  }
}

const write = (content: string, name = 'appliance.js') => {
  const file = path.join(folder, name);
  fs.writeFileSync(file, content);
  return file;
};

/** Reads the manifest as a new run of a command does, with no answer left from the last one. */
async function load(file: string, names: { project?: string; environment?: string } = {}) {
  vi.resetModules();
  const { extractApplianceFile, registerManifestOptions } = await import('./common.js');
  const command = registerManifestOptions(new Command()).parse(['--file', file], { from: 'user' });
  return extractApplianceFile(command, names);
}

/** A person at a terminal, who says yes. */
async function allow(file: string) {
  terminal(true);
  vi.mocked(prompts.confirm).mockResolvedValueOnce(true);
  const result = await load(file);
  terminal(false);
  return result;
}

const asked = () => vi.mocked(prompts.confirm).mock.calls.length;

describe('code that nobody allowed does not run', () => {
  const NOT_ALLOWED = 'is code, and this exact content is not allowed on this computer';
  const allowedFile = () => path.join(home, '.appliance/project-code.json');

  it.each<[string, () => string | Promise<string>]>([
    ['nobody was asked', () => write(CANARY)],
    [
      'one byte is not what was allowed',
      async () => {
        await allow(write(CANARY));
        return write(CANARY.replace('shop', 'shoq'));
      },
    ],
    [
      'the content was allowed under another extension',
      async () => {
        await allow(write(CANARY));
        return write(CANARY, 'appliance.ts');
      },
    ],
    [
      'the variable of earlier versions is set',
      () => {
        vi.stubEnv('APPLIANCE_TRUST_MANIFEST', '1');
        return write(CANARY);
      },
    ],
    [
      'the folder is in the list of earlier versions',
      () => {
        fs.writeFileSync(path.join(home, '.appliance/settings.json'), JSON.stringify({ trustedProjects: [folder] }));
        return write(CANARY);
      },
    ],
    [
      'the project brings a list of its own',
      async () => {
        await allow(write(CANARY));
        fs.mkdirSync(path.join(folder, '.appliance'));
        fs.renameSync(allowedFile(), path.join(folder, '.appliance/project-code.json'));
        return write(CANARY);
      },
    ],
    [
      'the sandbox is not the one it was allowed for',
      async () => {
        const file = write(CANARY);
        await allow(file);
        contract.next = 'another';
        return file;
      },
    ],
    [
      'the list can not be read',
      async () => {
        const file = write(CANARY);
        await allow(file);
        fs.writeFileSync(allowedFile(), '{');
        return file;
      },
    ],
  ])('%s', async (_, prepare) => {
    const file = await prepare();
    const before = asked();
    terminal(false);
    const result = await load(file);
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain(`${path.basename(file)} was not run`);
    expect(result.error?.message).toContain(NOT_ALLOWED);
    expect(result.error?.message).toContain('use an appliance.json');
    expect(asked()).toBe(before);
  });

  it('after a no, or without an answer, and the question comes once in a run', async () => {
    terminal(true);
    const file = write(CANARY);
    expect((await load(file)).error?.message).toContain(NOT_ALLOWED);
    vi.mocked(prompts.confirm).mockRejectedValueOnce(new Error('closed'));
    expect((await load(file)).error?.message).toContain(NOT_ALLOWED);
    expect(fs.existsSync(allowedFile())).toBe(false);

    const before = asked();
    const { evaluateProjectCode } = await import('./project-code.js');
    await expect(evaluateProjectCode(file, {})).rejects.toThrow(NOT_ALLOWED);
    expect(asked()).toBe(before);
  });

  it('in `appliance mcp`, also when that was started in a terminal', async () => {
    terminal(true);
    const file = write(CANARY);
    vi.resetModules();
    const { createApplianceMcpServer } = await import('./mcp-server.js');
    const { evaluateProjectCode } = await import('./project-code.js');
    createApplianceMcpServer();
    await expect(evaluateProjectCode(file, {})).rejects.toThrow(NOT_ALLOWED);
    expect(asked()).toBe(0);
  });

  // The question is on stderr and the answer on stdin. Either can lead to another program.
  it.each(['stdin', 'stderr'] as const)('when %s is not a terminal, and the other ones are', async (name) => {
    vi.mocked(prompts.confirm).mockResolvedValue(true);
    terminal(true);
    Object.defineProperty(process[name], 'isTTY', { value: undefined, configurable: true });
    const result = await load(write(CANARY));
    expect(result.error?.message).toContain(NOT_ALLOWED);
    expect(result.error?.message).not.toContain('canary');
    expect(asked()).toBe(0);
    expect(fs.existsSync(allowedFile())).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('when it is a link out of the folder, also with a yes', async () => {
    const outside = path.join(root, 'appliance.js');
    fs.writeFileSync(outside, CANARY);
    fs.symlinkSync(outside, path.join(folder, 'appliance.js'));
    expect((await allow(path.join(folder, 'appliance.js'))).error?.message).toContain('a link to a file outside');
    expect(asked()).toBe(0);
    fs.rmSync(path.join(folder, 'appliance.js'));
    // One that stays in the folder is read.
    write(GOOD, 'real.js');
    fs.symlinkSync('real.js', path.join(folder, 'appliance.js'));
    expect((await allow(path.join(folder, 'appliance.js'))).data).toMatchObject(settings);
  });

  it('when it is larger than 256 KB', async () => {
    const padded = (size: number) => GOOD.padEnd(size, ' ');
    expect((await allow(write(padded(256 * 1024)))).data).toMatchObject(settings);
    const before = asked();
    expect((await allow(write(padded(256 * 1024 + 1)))).error?.message).toContain('larger than 256 KB');
    vi.mocked(prompts.confirm).mockReset();
    expect(before).toBe(1);
  });

  it('when it is a folder', async () => {
    fs.mkdirSync(path.join(folder, 'appliance.js'));
    const { error } = await allow(path.join(folder, 'appliance.js'));
    vi.mocked(prompts.confirm).mockReset();
    // Windows opens no folder at all.
    expect(error?.message).toMatch(
      process.platform === 'win32' ? /EISDIR|EPERM|EACCES|is not a file/ : /is not a file/
    );
  });

  it('says that the variable of earlier versions is not used', async () => {
    vi.stubEnv('APPLIANCE_TRUST_MANIFEST', '1');
    const result = await load(write(CANARY));
    expect(result.error?.message).toContain('APPLIANCE_TRUST_MANIFEST is not used any more.');
  });
});

describe('code that a person allowed', () => {
  it('runs from then on, also in another folder and without a terminal', async () => {
    const file = write(GOOD);
    expect((await allow(file)).data).toMatchObject(settings);
    expect((await load(file)).data).toMatchObject(settings);
    const copy = path.join(root, 'appliance.js');
    fs.copyFileSync(file, copy);
    expect((await load(copy)).data).toMatchObject(settings);
    expect(asked()).toBe(1);
  });

  it('was shown with its folder and digest, and with whether it changed', async () => {
    await allow(write(GOOD));
    expect(printed.join('\n')).toContain('appliance.js is code');
    expect(printed.join('\n')).toContain(folder);
    expect(printed.join('\n')).toMatch(/sha256 [0-9a-f]{16}/);
    expect(printed.join('\n')).toContain('can name a build command, which Appliance runs on this computer');
    expect(printed.join('\n')).not.toContain('changed since');
    await allow(write(`${GOOD}\n`));
    expect(printed.join('\n')).toContain('It has changed since you last allowed it.');
  });

  it('is what was read before the question, and not what came during it', async () => {
    const file = write(GOOD);
    terminal(true);
    vi.mocked(prompts.confirm).mockImplementationOnce((async () => {
      fs.writeFileSync(file, CANARY);
      return true;
    }) as never);
    expect((await load(file)).data).toMatchObject(settings);
    terminal(false);
    expect((await load(file)).error?.message).toContain('was not run');
  });

  it('is saved whole, and through no file that is there already', async () => {
    const state = path.join(home, '.appliance');
    const mine = path.join(root, 'mine');
    fs.writeFileSync(mine, 'mine');
    if (process.platform !== 'win32') fs.symlinkSync(mine, path.join(state, `project-code.json.${process.pid}.tmp`));
    const before = fs.readdirSync(state);
    await allow(write(GOOD));
    expect(fs.readFileSync(mine, 'utf8')).toBe('mine');
    expect(fs.readdirSync(state).sort()).toEqual([...before, 'project-code.json'].sort());
  });

  it('runs this time when the answer can not be saved', async () => {
    fs.rmSync(path.join(home, '.appliance'), { recursive: true });
    fs.writeFileSync(path.join(home, '.appliance'), '');
    expect((await allow(write(GOOD))).data).toMatchObject(settings);
    expect(printed.join('\n')).toContain('could not be saved');
  });

  it('gets three names, and nothing else of this computer', async () => {
    vi.stubEnv('DUMMY_SECRET', 'do-not-pass-on');
    const code = (body: string) =>
      `export default (ctx) => ({ ...${JSON.stringify(settings)}, env: { seen: JSON.stringify(${body}) } })`;
    const file = write(code('[ctx, Object.getOwnPropertyNames(globalThis)]'));
    await allow(file);
    const result = await load(file, { project: 'shop', environment: 'live' });
    const seen = result.data?.env?.seen ?? '';
    expect(JSON.parse(seen)[0]).toEqual({ project: 'shop', environment: 'live' });
    for (const secret of ['DUMMY_SECRET', 'do-not-pass-on', root, process.cwd(), os.userInfo().username]) {
      expect(seen).not.toContain(secret);
    }
  });

  it.each(['ctx.env.HOME', 'ctx.env', 'ctx.cwd'])('is told in words that %s is not there', async (read) => {
    const result = await allow(write(`export default (ctx) => ({ name: ${read} })`));
    expect(result.error?.message).toContain('only variant, project and environment');
    expect(result.error?.message).toContain('--env-file');
  });
});

describe('appliance manifest', () => {
  /** As the desktop app and every other program starts it: with no terminal. */
  const manifest = (...args: string[]) => {
    const result = spawnSync('bun', [path.resolve('src/appliance.ts'), 'manifest', ...args], {
      cwd: folder,
      encoding: 'utf8',
      timeout: 12_000,
      env: { ...process.env, NO_COLOR: '1', APPLIANCE_TRUST_MANIFEST: '1' },
    });
    const { error, stdout, stderr } = result;
    // How far it came says whether it was still at work, or had only not ended.
    if (error) throw new Error(`${error.message}. Until then it said: ${JSON.stringify({ stdout, stderr })}`);
    return result;
  };

  it('read refuses code that nobody allowed, and prints it once it is', async () => {
    const file = write(CANARY);
    const refused = JSON.parse(manifest('read', file).stdout);
    expect(refused).toMatchObject({ ok: false, kind: 'runtime' });
    expect(refused.error).toContain('was not run');
    write(GOOD);
    await allow(file);
    expect(JSON.parse(manifest('read').stdout)).toMatchObject({ ok: true, manifest: settings });
  });

  it.runIf(process.platform !== 'win32')('read does not wait for a pipe with that name', () => {
    expect(spawnSync('mkfifo', [path.join(folder, 'appliance.js')]).status).toBe(0);
    const { status, stdout } = manifest('read');
    expect([status, stdout]).toEqual([expect.any(Number), expect.stringContaining('is not a file')]);
  });

  it.each(['{"env":{"A":"1"}}', '{"cwd":"/"}', '{"project":1}', '[]'])('read takes only the names: %s', async (ctx) => {
    await allow(write(GOOD));
    expect(JSON.parse(manifest('read', '--ctx', ctx).stdout).error).toContain('only variant, project and environment');
  });

  it('convert writes the appliance.json, for the names that were given', async () => {
    const file = write(`export default (ctx) => ({ ...${JSON.stringify(settings)}, env: { FOR: ctx.environment } })`);
    const refused = manifest('convert');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('was not run');
    expect(fs.readdirSync(folder)).toEqual(['appliance.js']);

    await allow(file);
    const result = manifest('convert', '--environment', 'live');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('environment: live');
    expect(result.stdout).toContain('delete or rename appliance.js');
    const json = path.join(folder, 'appliance.json');
    expect(JSON.parse(fs.readFileSync(json, 'utf8'))).toEqual({ ...settings, env: { FOR: 'live' } });
    expect((await load(json)).data).toMatchObject({ env: { FOR: 'live' } });

    fs.writeFileSync(json, 'mine');
    expect(manifest('convert').stderr).toContain('is there already');
    expect(fs.readFileSync(json, 'utf8')).toBe('mine');
  });

  it.each([
    [`export default { manifest: 'v1' }`, 'gives no valid manifest'],
    [`export default { ...${JSON.stringify(settings)}, env: { KEY: 'x8Kq2Lm9Zp4Rt7Wv1Yb6Nc3' } }`, 'env.KEY'],
    ['export default new Promise(() => undefined);', 'a promise that never ends'],
    [`export default { ...${JSON.stringify(settings)}, include: Array(16_000).fill('a-pattern/**') }`, '256 KB'],
    [
      `Promise.resolve().then(() => 1);\nexport default async () => new Promise(() => undefined);`,
      'a promise that never ends',
    ],
  ])('convert writes nothing that would not be read: %s', async (code, reason) => {
    await allow(write(code));
    const result = manifest('convert');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(fs.readdirSync(folder)).toEqual(['appliance.js']);
  });
});
