import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { crc32 } from 'node:zlib';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerManifestOptions } from './common.js';
import { runDeploy } from './deploy-core.js';

// What `appliance deploy` uploads: the source as it is now, unless the user
// names a zip.

let dir: string;
let uploads: Buffer[];
const before = process.cwd();

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-build-'));
  process.chdir(dir);
  uploads = [];
  fs.writeFileSync('appliance.json', JSON.stringify({ manifest: 'v1', type: 'container', name: 'demo', port: 8080 }));
  fs.writeFileSync('Dockerfile', 'FROM scratch\n');
  fs.writeFileSync('app.js', 'first');
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(before);
  fs.rmSync(dir, { recursive: true, force: true });
});

const ok = (data: unknown) => ({ success: true, data });

const client = {
  listProjects: async () => ok([{ id: 'p', name: 'demo' }]),
  listEnvironments: async () => ok([{ id: 'e', name: 'dev', stackName: 'demo-dev' }]),
  getClusterInfo: async () => ok({ baseConfig: null }),
  uploadBuild: async (data: Buffer) => {
    uploads.push(data);
    return ok({ buildId: 'b' });
  },
  // Everything these tests look at has happened by now.
  deploy: async () => ({ success: false, error: new Error('stop here') }),
} as never;

async function deploy(build?: string): Promise<Buffer> {
  const program = registerManifestOptions(new Command());
  const run = runDeploy({
    client,
    apiUrl: 'http://localhost',
    program,
    cliProject: 'demo',
    cliEnvironment: 'dev',
    opts: { build, yes: true },
  });
  await expect(run).rejects.toThrow('stop here');
  return uploads[uploads.length - 1];
}

/** Whether a zip holds a file with exactly this text (by its checksum). */
function holds(zip: Buffer, text: string): boolean {
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32LE(crc32(text));
  return zip.includes(checksum);
}

it('creates nothing on the server when there is nothing to deploy, and names the command that helps', async () => {
  fs.rmSync('appliance.json');
  const listProjects = vi.fn();
  const program = registerManifestOptions(new Command());
  const params = { client: { listProjects } as never, apiUrl: 'http://localhost', program };
  const run = runDeploy({ ...params, cliProject: 'demo', cliEnvironment: 'dev', opts: { yes: true } });
  const { message } = await run.then(
    () => new Error('deployed'),
    (error: Error) => error
  );
  expect(message).toContain(`There is no appliance.json in ${process.cwd()}`);
  expect(message).toContain('Next: run `appliance configure` there.');
  expect(message).toContain('--build <path> or --image-uri <uri>');
  expect(listProjects).not.toHaveBeenCalled();
});

describe('what a deploy uploads', () => {
  it('builds again after the source changed', async () => {
    expect(holds(await deploy(), 'first')).toBe(true);

    fs.writeFileSync('app.js', 'second');
    const zip = await deploy();
    expect(holds(zip, 'second')).toBe(true);
    expect(holds(zip, 'first')).toBe(false);
  });

  it('neither uses nor overwrites an appliance.zip lying in the folder', async () => {
    const old = await deploy();
    fs.writeFileSync('appliance.zip', old);
    fs.writeFileSync('app.js', 'second');

    expect(holds(await deploy(), 'second')).toBe(true);
    expect(fs.readFileSync('appliance.zip')).toEqual(old);
    // Its whole path: --build is relative to where the command was called.
    const output = vi.mocked(console.log).mock.calls.join('\n');
    expect(output).toContain(`Not used: ${path.join(process.cwd(), 'appliance.zip')} `);
  });

  it.each(['appliance.zip', 'other.zip'])('uploads %s as it is when the user names it', async (name) => {
    const old = await deploy();
    fs.writeFileSync(name, old);
    fs.writeFileSync('app.js', 'second');

    expect(await deploy(name)).toEqual(old);
  });

  it('uses the appliance.zip in a folder without a manifest', async () => {
    const old = await deploy();
    fs.writeFileSync('appliance.zip', old);
    fs.rmSync('appliance.json');

    expect(await deploy()).toEqual(old);
  });

  it('refuses a named zip that does not exist', async () => {
    const program = registerManifestOptions(new Command());
    await expect(
      runDeploy({ client, apiUrl: 'http://localhost', program, opts: { build: 'missing.zip', yes: true } })
    ).rejects.toThrow('Build not found');
    expect(uploads).toEqual([]);
  });
});
