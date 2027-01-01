import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applianceFullInput, stackInput } from '@appliance.sh/sdk';

/*
 * The README, as somebody who is new follows it: the lines of "Run your app" one
 * after the other, in an empty folder and with a new home. A VM is not started, so
 * `init` is only looked up, and `dev` goes as far as the server that it needs.
 */

const root = path.join(import.meta.dirname, '../../..');
// Git on Windows can check it out with other line ends.
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8').replaceAll('\r\n', '\n');
/** The code blocks of a language in a part of the text. */
const blocks = (text: string, language: string) =>
  [...text.matchAll(new RegExp(`^\`\`\`${language}\\n(.*?)^\`\`\``, 'gms'))].map(([, code]) => code!);
const quickstart = readme.slice(readme.indexOf('## Quickstart'), readme.indexOf('## The three journeys'));
const lines = blocks(quickstart.slice(quickstart.indexOf('Run your app')), 'bash')
  .join('')
  .split('\n')
  .map((line) => line.replace(/#.*/, '').trim())
  .filter(Boolean);

let home: string;
let folder: string;
beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'readme-')));
  folder = path.join(home, 'projects');
  fs.mkdirSync(folder);
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

/** Runs a line of the README, and answers each question with Enter. */
async function run(line: string): Promise<{ code: number | null; said: string }> {
  const [program, ...args] = line.split(' ');
  expect(program).toBe('appliance');
  const child = spawn('bun', [path.join(import.meta.dirname, 'appliance.ts'), ...args], {
    cwd: folder,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      NO_COLOR: '1',
      // Of a server that this home does not know, so no VM is started for it.
      APPLIANCE_PROFILE: 'none',
    },
  });
  let said = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (said += data));
  const enter = setInterval(() => child.stdin.write('\n'), 200);
  child.stdin.on('error', () => clearInterval(enter));
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  clearInterval(enter);
  return { code, said: stripVTControlCharacters(said) };
}

describe('the quickstart of the README', () => {
  it('leads from an empty folder to an app that `dev` runs', { timeout: 60_000 }, async () => {
    const steps = lines.map((line) => (line.startsWith('cd ') ? 'cd' : line));
    expect(steps).toEqual(['appliance init', 'cd', 'appliance configure', 'appliance dev']);
    for (const line of lines) {
      const [first, second] = line.split(' ');
      if (first === 'cd') {
        folder = path.join(folder, second!);
        fs.mkdirSync(folder);
        continue;
      }
      if (line === 'appliance dev') {
        const { said } = await run(line);
        expect(said).toContain('appliance dev — ');
        expect(said).toContain('(1 app)');
        expect(said).toContain('Not logged in');
        return;
      }
      // There is no terminal here to ask the questions in, so each gets the answer that it offers.
      const option = { 'appliance init': ' --help', 'appliance configure': ' --yes' }[line] ?? '';
      const { code, said } = await run(line + option);
      expect(code, said).toBe(0);
    }
  });

  it('installs the packages that there are', () => {
    const { name } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../package.json'), 'utf8'));
    const installs = blocks(quickstart, 'bash')[0]!.trim().split('\n');
    expect(installs).toHaveLength(2);
    for (const line of installs) expect(line).toMatch(new RegExp(`-g --allow-\\w+=${name} ${name}$`));
  });
});

it('shows only files that Appliance takes', () => {
  const files = blocks(readme, 'json').map((text) => JSON.parse(text));
  expect(files.map(({ type }) => type)).toEqual(['framework', 'stack']);
  for (const file of files) (file.type === 'stack' ? stackInput : applianceFullInput).parse(file);
});
