import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as prompts from '@inquirer/prompts';
import { applianceFullInput } from '@appliance.sh/sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { askForManifest, fillManifest, guessManifest, offerManifest } from './appliance.js';

vi.mock('@inquirer/prompts');

let dir: string;
let file: string;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-')), 'My Shop');
  fs.mkdirSync(dir);
  file = path.join(dir, 'appliance.json');
  // Enter, at every question.
  const enter = async ({ default: answer }: { default?: unknown }) => answer;
  for (const ask of [prompts.input, prompts.select, prompts.number, prompts.confirm]) {
    vi.mocked(ask as (question: object) => Promise<unknown>)
      .mockReset()
      .mockImplementation(enter);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

const written = () => JSON.parse(fs.readFileSync(file, 'utf8'));

it('writes a manifest that is valid when every question is answered with Enter', async () => {
  expect(await offerManifest(dir)).toBe(true);
  expect(written()).toMatchObject({ manifest: 'v1', name: 'my-shop', type: 'framework', framework: 'auto' });
  expect(applianceFullInput.safeParse(written()).success).toBe(true);
});

it.each([
  [['app.py'], 'python'],
  [['app.py', 'package.json'], 'auto'],
])('with %j it suggests %s', async (files, framework) => {
  for (const name of files) fs.writeFileSync(path.join(dir, name), '');
  await offerManifest(dir);
  expect(written()).toMatchObject({ type: 'framework', framework });
});

it('takes the port from the Dockerfile', async () => {
  fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM scratch\nEXPOSE 3000/tcp\n');
  await offerManifest(dir);
  expect(written()).toMatchObject({ type: 'container', port: 3000 });
  expect(applianceFullInput.safeParse(written()).success).toBe(true);
});

it('takes a folder with the name of a file for none', () => {
  for (const name of ['Dockerfile', 'package.json']) fs.mkdirSync(path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'app.py'), '');
  expect(guessManifest(dir)).toMatchObject({ type: 'framework', framework: 'python' });
});

it('names the file, and writes nothing after a no', async () => {
  vi.mocked(prompts.confirm).mockResolvedValue(false);
  expect(await offerManifest(dir)).toBe(false);
  expect(vi.mocked(prompts.confirm).mock.calls[0][0].message).toContain(file);
  expect(fs.readdirSync(dir)).toEqual([]);
});

it('never replaces a file that appears during the questions', async () => {
  vi.mocked(prompts.input).mockImplementation((async () => {
    fs.writeFileSync(file, 'mine');
    return 'shop';
  }) as never);
  await expect(offerManifest(dir)).rejects.toThrow('EEXIST');
  expect(fs.readFileSync(file, 'utf8')).toBe('mine');
});

it('does not write through a link', async () => {
  const elsewhere = path.join(path.dirname(dir), 'elsewhere.json');
  fs.symlinkSync(elsewhere, file);
  await expect(offerManifest(dir)).rejects.toThrow('is a link');
  expect(fs.existsSync(elsewhere)).toBe(false);
});

it('refuses a name that can not be deployed', async () => {
  await askForManifest(guessManifest(dir));
  const { validate } = vi.mocked(prompts.input).mock.calls[0][0];
  expect(validate!('my-shop')).toBe(true);
  expect(validate!('My Shop')).toContain('lowercase');
});

it('keeps a field that is only called like the one of a framework', async () => {
  const container = { name: 'shop', type: 'container', port: 80, framework: { extra: 5 } } as never;
  expect(await askForManifest(container)).toMatchObject({ framework: { extra: 5 } });
  expect(fillManifest(container, { name: 'shop2' })).toMatchObject({ name: 'shop2', framework: { extra: 5 } });
  const project = { name: 'shop', type: 'framework', framework: 'node' } as never;
  expect(fillManifest(project, { type: 'container' })).toEqual({ name: 'shop', type: 'container', port: 8080 });
});

it('keeps what the questions do not cover, and drops the framework of a container', async () => {
  vi.mocked(prompts.select).mockImplementation((async ({ message, default: answer }: never) =>
    message === 'Choose a type:' ? 'container' : answer) as never);
  const manifest = await askForManifest({ name: 'shop', type: 'framework', framework: 'node', memory: 512 } as never);
  expect(manifest).toEqual({ name: 'shop', type: 'container', port: 8080, platform: 'linux/amd64', memory: 512 });
});
