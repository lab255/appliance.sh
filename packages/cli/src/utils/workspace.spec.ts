import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  answersScript,
  needsDocker,
  openPort,
  parseFiles,
  parseRecipe,
  cloneScript,
  parseSource,
  readProject,
  runScript,
  setupScript,
  toolsScript,
} from './workspace.js';

describe('cloneScript with a branch', () => {
  const source = { name: 'formsg', url: 'https://github.com/opengovsg/FormSG.git' };

  it('clones that branch, and never switches a copy that is already there', () => {
    const script = cloneScript({ ...source, branch: 'feat/dash-v4' });
    expect(script).toContain("--branch 'feat/dash-v4'");
    expect(script).toContain('branch --show-current');
    expect(script).not.toMatch(/checkout|switch /);
    expect(cloneScript(source)).not.toContain('--branch');
  });

  it('refuses what git would read as an option', () => {
    for (const branch of ['--upload-pack=x', '', "a'b", 'a b']) {
      expect(() => cloneScript({ ...source, branch }), branch).toThrow(/not a branch name/);
    }
  });
});

describe('parseSource', () => {
  it('takes an address, a GitHub short name, or the name of a workspace', () => {
    expect(parseSource('https://github.com/opengovsg/FormSG')).toEqual({
      name: 'formsg',
      url: 'https://github.com/opengovsg/FormSG',
    });
    expect(parseSource('opengovsg/FormSG')).toEqual({ name: 'formsg', url: 'https://github.com/opengovsg/FormSG.git' });
    expect(parseSource('formsg')).toEqual({ name: 'formsg' });
  });

  it('refuses anything that could save a secret or run something else', () => {
    expect(() => parseSource('https://me:token@github.com/a/b')).toThrow(/saved inside the VM/);
    for (const bad of ['git@github.com:a/b.git', 'file:///etc', 'ext::sh -c id', '--upload-pack=x', '../up', 'a b']) {
      expect(() => parseSource(bad), bad).toThrow();
    }
  });
});

describe('parseRecipe', () => {
  it('accepts the FormSG example', () => {
    const file = path.resolve(__dirname, '../../../../docs/examples/formsg.workspace.json');
    const recipe = parseRecipe(fs.readFileSync(file, 'utf8'));
    expect(recipe.open).toBe('http://localhost:5173');
    expect(Object.keys(recipe.run!)).toEqual(['services', 'app']);
  });

  it('says what is wrong', () => {
    expect(() => parseRecipe('{')).toThrow(/not valid JSON/);
    expect(() => parseRecipe('{"runs":{}}')).toThrow(/does not know: runs/);
    expect(() => parseRecipe('{"packages":["cmake; rm -rf /"]}')).toThrow(/not a package name/);
    expect(() => parseRecipe('{"run":{"My App":"x"}}')).toThrow(/cannot name a command/);
    expect(() => parseRecipe('{"open":"https://example.com:80"}')).toThrow(/localhost/);
  });
});

it('openPort reads only localhost addresses that name a port', () => {
  expect(openPort('http://localhost:5173/admin')).toBe(5173);
  for (const bad of ['http://localhost', 'http://evil.test:1', 'javascript:1', 'x']) expect(openPort(bad)).toBeNull();
});

describe('readProject', () => {
  it('works FormSG out from its own files', () => {
    const project = readProject({
      'package.json': JSON.stringify({
        packageManager: 'pnpm@10.30.3',
        engines: { node: '>=26.15.1' },
        scripts: { dev: 'x' },
      }),
      '.npmrc': 'use-node-version=26.15.1\n',
      'pnpm-lock.yaml': '',
      'docker-compose.yml': '',
    });
    expect(project).toEqual({
      node: '26.15.1',
      manager: { name: 'pnpm', version: '10.30.3' },
      compose: true,
      recipe: { setup: ['pnpm install'], run: { services: 'docker compose up', app: 'pnpm run dev' } },
    });
    expect(needsDocker(project)).toBe(true);
  });

  it('uses the lockfile when the project does not name its package manager', () => {
    expect(readProject({ 'package.json': '{}', 'yarn.lock': '' }).manager).toEqual({ name: 'yarn' });
    expect(readProject({ 'package.json': '{}' }).manager).toEqual({ name: 'npm' });
    expect(readProject({}).recipe).toEqual({ run: {} });
  });

  it("prefers a recipe given by hand to the project's own, and either to guessing", () => {
    const own = { 'package.json': '{}', '.appliance/workspace.json': '{"setup":["make"],"run":{"web":"./go"}}' };
    expect(readProject(own).recipe).toEqual({ setup: ['make'], run: { web: './go' } });
    expect(readProject(own, { setup: ['true'], run: {} }).recipe).toEqual({ setup: ['true'], run: {} });
  });
});

it('parseFiles ignores anything it did not ask for', () => {
  const line = (name: string, text: string) => `${name}\t${Buffer.from(text).toString('base64')}`;
  expect(parseFiles(['noise', line('.nvmrc', '22\n'), line('/etc/passwd', 'x'), 'yarn.lock\t'].join('\r\n'))).toEqual({
    '.nvmrc': '22\n',
    'yarn.lock': '',
  });
});

describe('guest scripts', () => {
  const project = {
    node: "26'; id; '",
    manager: { name: 'pnpm' as const, version: '10.30.3' },
    compose: true,
    recipe: {},
  };

  it('are valid shell, whatever the project wrote', () => {
    const scripts = [
      toolsScript('formsg', project),
      setupScript('formsg', ["echo 'it'\"'\"'s' # note", 'cd x && make'], false),
      runScript('formsg', { app: "FOO='a b' pnpm dev" }),
      answersScript("http://localhost:1/'; id; '", 1),
    ];
    for (const script of scripts) execFileSync('bash', ['-n'], { input: script });
  });

  it.skipIf(process.platform === 'win32')('waits until the app answers with something but a server error', async () => {
    const ask = async (seconds: number, ...codes: number[]) => {
      const server = createServer((_, response) => {
        response.statusCode = codes.length > 1 ? codes.shift()! : codes[0];
        response.end('page');
      });
      await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
      const { port } = server.address() as AddressInfo;
      const script = answersScript(`http://127.0.0.1:${port}/`, seconds);
      const { stdout } = await promisify(execFile)('bash', ['-c', script]);
      server.close();
      return stdout;
    };
    expect(await ask(60, 200)).toBe('answers\n');
    expect(await ask(60, 404)).toBe('answers\n');
    expect(await ask(60, 503, 200)).toBe('answers\n');
    expect(await ask(1, 500)).toBe('');
    expect(execFileSync('bash', ['-c', answersScript('http://127.0.0.1:1/', 1)], { encoding: 'utf8' })).toBe('');
  });

  // The script runs in the Linux guest; a Windows path cannot stand in for one.
  it.skipIf(process.platform === 'win32')(
    'setup stops at the first failure, says which, and is not repeated once done',
    () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
      fs.mkdirSync(path.join(home, 'demo'));
      fs.mkdirSync(path.join(home, '.appliance/workspaces'), { recursive: true });
      const run = (setup: string[], force = false) => {
        const script = setupScript('demo', setup, force).replaceAll('/persist/workspace', home);
        try {
          const sum = `sha256sum() { shasum -a 256; }\n`;
          return { code: 0, out: execFileSync('bash', [], { input: sum + script, encoding: 'utf8' }) };
        } catch (error) {
          const { status, stdout } = error as { status: number; stdout: string };
          return { code: status, out: stdout };
        }
      };
      const failed = run(['echo one', 'exit 3', 'echo never']);
      expect(failed.code).toBe(1);
      expect(failed.out).toContain('This step failed (exit 3): exit 3');
      expect(failed.out.split('\n')).not.toContain('never');

      expect(run(['echo one >> log']).code).toBe(0);
      expect(run(['echo one >> log']).out).toContain('Already set up');
      run(['echo one >> log'], true);
      fs.writeFileSync(path.join(home, 'demo/yarn.lock'), 'changed');
      run(['echo one >> log']);
      expect(fs.readFileSync(path.join(home, 'demo/log'), 'utf8')).toBe('one\none\none\n');
      fs.rmSync(home, { recursive: true });
    }
  );
});
