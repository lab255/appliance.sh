import * as fs from 'node:fs';
import * as path from 'node:path';
import { Command } from 'commander';
import chalk from 'chalk';
import { type ApplianceInput, checkManifest, withoutNotes } from '@appliance.sh/sdk';
import {
  type ApplianceFile,
  missingManifest,
  NO_MANIFEST,
  readApplianceFile,
  registerManifestOptions,
  resolveApplianceDir,
  resolveManifestPath,
  saveApplianceFile,
} from './utils/common.js';
import { printCliError } from './utils/errors.js';
import { ManifestError } from './utils/manifest-error.js';
import { neverAskAboutCode } from './utils/project-code.js';
import { howToRun } from './utils/run-hint.js';
import { type Answers, askForManifest, fillManifest, guessManifest } from './wizards/appliance.js';
import * as diff from 'json-diff';

import * as prompt from '@inquirer/prompts';

const program = new Command();

registerManifestOptions(program)
  .description('write or change the appliance.json of this folder: it asks a few questions')
  .option('--name <name>', 'name of the app')
  .option('--type <type>', 'framework (Node or Python, without a Dockerfile) or container (with one)')
  .option('--framework <framework>', 'auto, node or python')
  .option('--port <port>', 'port that the app listens on')
  .option('--platform <platform>', 'linux/amd64 or linux/arm64')
  .option('-y, --yes', 'ask nothing: take the options, and for the rest what the folder says')
  .option('--force', 'with --yes, also change a file that is there already');

const cmd = program.parse(process.argv);
const { yes, force } = program.opts<{ yes?: boolean; force?: boolean }>();
const given = answers(program.opts());

// Chosen once: what is saved at the end is the file that was read, also when
// others come and go during the questions.
const dir = resolveApplianceDir(cmd);
const found = resolveManifestPath(cmd);
const file = found ?? path.join(dir, 'appliance.json');
const isNamed =
  Boolean(cmd.getOptionValue('directory')) || !['appliance.json', undefined].includes(cmd.getOptionValue('file'));
if (found) cmd.setOptionValue('file', found);

if (!yes && !(process.stdin.isTTY && process.stdout.isTTY)) {
  stop(
    'This needs a terminal to ask its questions. Without one: `appliance configure --yes`, ' +
      'with --name, --type and --port if the guess is wrong.'
  );
}
if (yes && !force && found && fs.existsSync(found)) {
  stop(`There is already ${found}, and nothing was changed. To change it with these options, add --force.`);
}

if (yes) neverAskAboutCode();
const applianceFileResult = await readApplianceFile(cmd);

if (!applianceFileResult.success) {
  if (applianceFileResult.error.name === NO_MANIFEST) {
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) stop(`Folder not found: ${dir}`);
    if (isNamed && !yes) stop(missingManifest(dir, 'change'));
    console.log(chalk.dim('No existing manifest found — starting from scratch.'));
  } else {
    // Anything else (parse error, code that nobody allowed) is
    // not safe to silently overwrite with wizard output.
    stop(applianceFileResult.error.message);
  }
}

// What the file says and no command knows stays in it, so that has to be right, too.
const before = applianceFileResult.data && whatItSays(applianceFileResult.data);

try {
  const current = before ?? guessManifest(dir);
  const answered = yes ? fillManifest(current, given) : await askForManifest(current, given);
  refuseWrong(answered);

  console.log(diff.colorize(diff.diff(before, answered)));

  const saveChanges = yes || (await prompt.confirm({ message: 'Save changes?', default: true }));
  if (!saveChanges) {
    console.log('Changes cancelled.');
    process.exit(0);
  }

  const saved = saveApplianceFile(file, answered, { isNew: !found });
  if (!saved.success) throw saved.error;
  // Code is not written: the changes to make by hand are printed instead.
  if (path.extname(file) === '.json') console.log(`${chalk.green('✓')} wrote ${file}`);
  console.log(`Next: run your app with ${howToRun(file, cmd.getOptionValue('variant'))}`);
} catch (error) {
  printCliError(error);
}

function stop(message: string): never {
  console.error(chalk.red(message));
  process.exit(1);
}

/** What the options say. A port is a number in the file. */
function answers({ name, type, framework, port, platform }: Record<string, string | undefined>): Answers {
  const all = { name, type, framework, port: port && /^\d+$/.test(port) ? Number(port) : port, platform };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
}

/** An option can hold anything, and the file is for `appliance check` to be content with. */
function refuseWrong(manifest: object): void {
  const problems = checkManifest(manifest, { isCode: applianceFileResult.data?.isCode }).filter(
    ({ code, level, path: field }) => level === 'problem' || (code === 'field.unknown' && field in given)
  );
  if (problems.length) throw new ManifestError('The answer', problems);
}

/** The manifest to change: as it stands in the file, or what its code gives back. */
function whatItSays({ appliance, raw, isCode }: ApplianceFile): ApplianceInput {
  if (isCode) return appliance;
  const problems = withoutNotes(checkManifest(raw));
  if (problems.length) stop(new ManifestError(path.basename(file), problems).message);
  return raw as ApplianceInput;
}
