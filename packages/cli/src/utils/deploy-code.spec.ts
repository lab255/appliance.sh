import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerManifestOptions } from './common.js';
import { runDeploy } from './deploy-core.js';
import { deployStackApps } from './stack-deploy.js';

// A deploy whose manifest is code that nobody allowed ends before it asks or
// changes anything on the server.

const before = process.cwd();
const settings = { manifest: 'v1', type: 'container', name: 'shop', port: 80 };
/** Throws when it runs, so a run that should not be is seen. */
const CANARY = `throw new Error('canary: it ran');\nexport default ${JSON.stringify(settings)};`;
let root: string;
let printed: string[];
let called: string[];
/** Notes each call, and fails it. */
const client = new Proxy(
  {},
  {
    get: (_, name) => async () => {
      called.push(String(name));
      return { success: false, error: new Error('the server was called') };
    },
  }
) as never;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-code-')));
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, path.join(root, 'home'));
  for (const name of ['home', 'shop', 'api']) fs.mkdirSync(path.join(root, name));
  process.chdir(path.join(root, 'shop'));
  fs.writeFileSync('appliance.js', CANARY);
  fs.writeFileSync('Dockerfile', 'FROM scratch\n');
  printed = [];
  called = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((line = '') => void printed.push(`${line}`));
  }
});

afterEach(() => {
  process.chdir(before);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('appliance deploy', () => {
  const link = () => {
    fs.mkdirSync('.appliance');
    fs.writeFileSync('.appliance/link.json', JSON.stringify({ projectName: 'shop', environmentName: 'dev' }));
  };
  it.each<[string, () => void, string[], object]>([
    ['to a linked target', link, [], {}],
    ['to a target that was named', () => undefined, ['shop', 'dev'], {}],
    ['of an image', () => undefined, ['shop', 'dev'], { imageUri: 'example.test/shop:1' }],
    ['with no target', () => undefined, [], {}],
  ])('changes nothing %s', async (_, prepare, [cliProject, cliEnvironment], opts) => {
    prepare();
    const files = fs.readdirSync('.', { recursive: true });
    const program = registerManifestOptions(new Command());
    const run = runDeploy({
      client,
      apiUrl: 'http://localhost',
      program,
      cliProject,
      cliEnvironment,
      opts: { yes: true, ...opts },
    });
    await expect(run).rejects.toThrow('appliance.js was not run');
    expect(called).toEqual([]);
    expect(fs.readdirSync('.', { recursive: true })).toEqual(files);
  });
});

describe('appliance stack deploy', () => {
  const member = (name: string, env?: Record<string, string>) => ({
    dir: path.join(root, name),
    relDir: name,
    environment: 'dev',
    env,
  });
  const stack = (env?: Record<string, string>) =>
    deployStackApps({ client, apiUrl: 'http://localhost', apps: [member('api', env), member('shop')] });
  const api = (text: string) => fs.writeFileSync(path.join(root, 'api/appliance.json'), text);

  it.each([
    ['', undefined],
    [' that gives others its address', { SHOP: '{{host:shop}}' }],
  ])('deploys no member when a later one%s is code that nobody allowed', async (_, env) => {
    api(JSON.stringify({ ...settings, name: 'api' }));
    expect(await stack(env)).toMatchObject({ failed: true, rows: [] });
    expect(printed.join('\n')).toContain('appliance.js was not run');
    expect(printed.join('\n')).toContain('Nothing was deployed.');
    expect(printed.join('\n')).not.toContain('canary');
    expect(called).toEqual([]);
  });

  it('deploys no member with an address that is made up', async () => {
    api('{');
    fs.rmSync(path.join(root, 'shop/appliance.js'));
    fs.writeFileSync(path.join(root, 'shop/appliance.json'), JSON.stringify(settings));
    expect(await stack({ SHOP: '{{host:shop}}' })).toMatchObject({ failed: true, rows: [] });
    expect(printed.join('\n')).toContain('Cannot read the manifest of "api"');
    expect(called).toEqual([]);
  });
});
