import * as fs from 'node:fs';
import * as path from 'node:path';
import { Command } from 'commander';
import chalk from 'chalk';
import {
  applianceFileSchema,
  checkFolder,
  checkManifest,
  manifestKind,
  manifestProblem,
  type ManifestProblem,
} from '@appliance.sh/sdk';
import { CODE_EXTENSIONS, MANIFEST_FILENAMES, resolveApplianceDir, resolveManifestPath } from './utils/common.js';
import { headline, ManifestError, problemLines } from './utils/manifest-error.js';
import { projectFolder, readManifestFile } from './utils/project-file.js';
import { STACK_FILENAME } from './utils/stack.js';

// `appliance check`: what is wrong with the project file, in plain words. It
// only reads, and only files in the folder: nothing there is run, no file is
// written, and no VM, engine or server is asked.

const program = new Command();
program
  .description('check the appliance.json of this folder, and say what to change')
  .option('-f, --file <file>', 'appliance manifest file', 'appliance.json')
  .option('-d, --directory <directory>', 'appliance directory')
  .option('--json', 'print the problems as JSON, for programs')
  .option('--schema', 'print the JSON Schema of appliance.json');
program.parse(process.argv);

const WHAT_IT_IS = {
  v1:
    'This file describes a project to run and deploy: `appliance dev` and `appliance deploy` take it, ' +
    '`appliance package` does not yet.',
  v2: 'This file describes an app that can be packaged: `appliance package` takes it, `appliance dev` does not yet.',
};

interface Result {
  file: string | null;
  manifest: 'v1' | 'v2' | null;
  problems: ManifestProblem[];
}

/** The one thing that is wrong when there is no manifest to look at. */
const unread = (file: string | null, problem: ManifestProblem): Result => ({
  file,
  manifest: null,
  problems: [problem],
});

/** The file that the commands take, also when it is a link to nothing. Code that comes first is not run here. */
function fileToCheck(dir: string): string | null {
  if (program.getOptionValueSource('file') === 'cli') return resolveManifestPath(program);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Folder not found: ${dir}`);
  const files = MANIFEST_FILENAMES.map((name) => path.join(dir, name));
  return files.find((file) => fs.lstatSync(file, { throwIfNoEntry: false })) ?? null;
}

function check(): Result {
  let file: string | null = null;
  try {
    const dir = resolveApplianceDir(program);
    file = fileToCheck(dir);
    if (!file) {
      const isStack = fs.existsSync(path.join(dir, STACK_FILENAME));
      return unread(
        null,
        isStack ? manifestProblem('file.stack', []) : manifestProblem('file.missing', [], dir, 'check')
      );
    }
    if (CODE_EXTENSIONS.has(path.extname(file).toLowerCase())) {
      return unread(file, manifestProblem('file.code', [], path.basename(file)));
    }
    const raw = readManifestFile(file);
    const here = `linux/${process.arch === 'arm64' ? 'arm64' : 'amd64'}`;
    const isUnread = manifestKind(raw) === 'v1' && path.extname(file).toLowerCase() !== '.json';
    if (isUnread) return unread(file, manifestProblem('file.extension', [], path.basename(file)));
    const found = checkManifest(raw, { file: path.basename(file), here });
    const problems = [...found, ...checkFolder(raw, projectFolder(path.dirname(file)), found)];
    return { file, manifest: manifestKind(raw) ?? null, problems };
  } catch (error) {
    if (error instanceof ManifestError) return unread(file, error.problems[0]);
    return unread(file, manifestProblem('file.unreadable', [], error instanceof Error ? error.message : String(error)));
  }
}

function print({ file, manifest, problems }: Result): void {
  const name = file ? path.basename(file) : 'appliance.json';
  const wrong = problems.filter(({ level }) => level === 'problem');
  const notes = problems.filter(({ level }) => level === 'note');
  if (!manifest && wrong.length === 1 && !wrong[0].path) {
    console.log(chalk.red(wrong[0].message));
    return;
  }
  console.log(problems.length ? headline(name, problems) : chalk.green(`${name} is ready.`));
  if (wrong.length) console.log(`\n${chalk.red(problemLines(wrong))}`);
  if (notes.length) console.log(`\n${notes.length === 1 ? 'Note' : 'Notes'}\n${problemLines(notes)}`);
  if (manifest) console.log(`\n${WHAT_IT_IS[manifest]}`);
}

/** Waits until all of it is taken: a pipe takes 64 KB, and the program could end before the rest. */
const say = (text: string) => new Promise<void>((resolve) => process.stdout.write(`${text}\n`, () => resolve()));

if (program.opts<{ schema?: boolean }>().schema) {
  await say(JSON.stringify(applianceFileSchema(), null, 2));
} else {
  const result = check();
  const ok = result.problems.every(({ level }) => level === 'note');
  if (program.opts<{ json?: boolean }>().json) await say(JSON.stringify({ ok, ...result }));
  else print(result);
  if (!ok) process.exitCode = 1;
}
