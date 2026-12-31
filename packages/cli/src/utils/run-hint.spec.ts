import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { inQuotes } from './errors.js';
import { howToRun } from './run-hint.js';

const before = process.cwd();
let dir: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'run-hint-')));
  process.chdir(dir);
  dir = process.cwd();
  fs.writeFileSync('appliance.json', '{}');
});

afterEach(() => {
  process.chdir(before);
  fs.rmSync(dir, { recursive: true, force: true });
});

const named = (file: string) => `\`appliance deploy --file ${inQuotes(path.join(dir, file))}`;

it('names `dev` where it runs this manifest', () => {
  expect(howToRun(path.join(dir, 'appliance.json'))).toBe('`appliance dev`');
  process.chdir(before);
  expect(howToRun(path.join(dir, 'appliance.json'))).toBe(`\`appliance dev\` in ${dir}`);
});

it.each(['appliance.js', 'appliance.stack.json'])('names the file when `dev` would take %s', (other) => {
  fs.writeFileSync(other, '');
  expect(howToRun(path.join(dir, 'appliance.json'))).toBe(`${named('appliance.json')}\``);
});

it('names a file that `dev` does not look for, in quotes when it needs them', () => {
  expect(howToRun(path.join(dir, 'my app.json'))).toBe(`${named('my app.json')}\``);
});

it('keeps the variant', () => {
  expect(howToRun(path.join(dir, 'appliance.json'), 'small')).toBe(`${named('appliance.json')} --variant small\``);
});
