import { Command } from 'commander';
import path from 'path';
import * as fs from 'node:fs';
import {
  Appliance,
  applianceFullInput,
  ApplianceFullInput,
  applianceV2Input,
  ApplianceV2,
  checkManifest,
  ManifestContext,
  manifestProblem,
  Result,
  withoutNotes,
  withoutSchemaField,
} from '@appliance.sh/sdk';
import chalk from 'chalk';
import { ManifestError } from './manifest-error.js';
import { evaluateProjectCode, readAllowedCode } from './project-code.js';
import { readManifestFile, writeProjectFile } from './project-file.js';

// Ordered by precedence. First hit wins when the user passes neither
// --file nor --directory (or --directory without --file). Exported so
// other surfaces (e.g. `appliance stack init` scanning for member
// apps) recognize exactly the same set of manifest filenames.
export const MANIFEST_FILENAMES = [
  'appliance.ts',
  'appliance.mts',
  'appliance.cts',
  'appliance.js',
  'appliance.mjs',
  'appliance.cjs',
  'appliance.json',
];

/** Name of the error when there is no manifest at all. One that is there but
 *  can not be used has another name, and says what is wrong with it. */
export const NO_MANIFEST = 'File Not Found';

export const CODE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);

/** What a manifest is refused for although it has the right shape. */
const SECRETS = ['env.secret', 'file.key'];

export interface ExtractOptions {
  /** Project name forwarded into ManifestContext (deploy time only). */
  project?: string;
  /** Environment name forwarded into ManifestContext (deploy time only). */
  environment?: string;
}

export interface ApplianceFile {
  appliance: ApplianceFullInput;
  /** What the file itself says, with the fields that no command knows. */
  raw: object;
  isCode: boolean;
}

export async function extractApplianceFile(
  cmd: Command,
  opts: ExtractOptions = {}
): Promise<Result<ApplianceFullInput>> {
  const read = await readApplianceFile(cmd, opts);
  return read.success ? { success: true, data: read.data.appliance } : read;
}

export async function readApplianceFile(cmd: Command, opts: ExtractOptions = {}): Promise<Result<ApplianceFile>> {
  const filePath = resolveManifestPath(cmd);
  if (!filePath) {
    return {
      success: false,
      error: { name: NO_MANIFEST, message: 'No appliance file found.' } as Error,
    };
  }

  try {
    const { raw, isCode } = await loadManifest(cmd, filePath, opts);
    if (isManifestV2(raw)) {
      return {
        success: false,
        error: new Error(
          `manifest v2 is not yet supported by ${commandDisplayName(cmd)}. ` +
            `To make an app file from ${path.basename(filePath)}, run \`appliance package\`.`
        ),
      };
    }
    // Parse against the combined build+runtime schema so callers can
    // pull either half: `appliance build` archives only the build
    // fields; `appliance deploy` forwards env / memory / timeout /
    // storage on the deploy payload.
    const parsed = applianceFullInput.safeParse(raw);
    if (!parsed.success) {
      return { success: false, error: refusalOf(path.basename(filePath), raw, isCode) };
    }

    // The intent: what looks like a key or a password is given when the app is
    // deployed, or computed by an appliance.ts, and not kept in the repository.
    const secrets = isCode ? [] : secretsIn(raw);
    if (secrets.length) return { success: false, error: new ManifestError(path.basename(filePath), secrets) };
    return { success: true, data: { appliance: parsed.data, raw: raw as object, isCode } };
  } catch (err) {
    return { success: false, error: err as Error };
  }
}

/** Before a command changes anything: ends here when its manifest is code that nobody allowed. It runs nothing. */
export async function requireAllowedManifest(cmd: Command): Promise<void> {
  const filePath = resolveManifestPath(cmd);
  if (filePath && CODE_EXTENSIONS.has(path.extname(filePath).toLowerCase())) await readAllowedCode(filePath);
}

/** What looks like a key or a password in a manifest, and may not be in an appliance.json. */
export const secretsIn = (raw: unknown) => checkManifest(raw).filter(({ code }) => SECRETS.includes(code));

/** What is wrong with a manifest that a command does not take. */
export function refusalOf(file: string, raw: unknown, isCode = false): ManifestError {
  return new ManifestError(file, withoutNotes(checkManifest(raw, { file, isCode })));
}

/** Parse-only path used by `appliance manifest read`. Runtime/build/deploy
 * consumers deliberately continue through extractApplianceFile's v1 gate. */
export function parseApplianceManifestForPrint(raw: unknown): Result<ApplianceFullInput | ApplianceV2> {
  const parsed = isManifestV2(raw)
    ? applianceV2Input.safeParse(withoutSchemaField(raw))
    : applianceFullInput.safeParse(raw);
  if (!parsed.success) return { success: false, error: refusalOf('appliance.json', raw) };
  return { success: true, data: parsed.data };
}

function isManifestV2(raw: unknown): raw is { manifest: 'v2' } {
  return typeof raw === 'object' && raw !== null && 'manifest' in raw && raw.manifest === 'v2';
}

function commandDisplayName(cmd: Command): string {
  const commanderName = cmd.name();
  const executable = path.basename(process.argv[1] ?? 'appliance').replace(/\.[cm]?[jt]s$/, '');
  const name = commanderName || executable;
  if (name === 'appliance') return 'appliance';
  if (name.startsWith('appliance-')) return name.replace(/^appliance-/, 'appliance ');
  return `appliance ${name}`;
}

// Standard manifest options every command that loads a manifest
// should accept. Centralised so the variant/file/directory triplet
// stays consistent across `appliance build`, `appliance configure`,
// etc., and so the loader can read each option uniformly.
export function registerManifestOptions(program: Command): Command {
  return program
    .option('-f, --file <file>', 'appliance manifest file', 'appliance.json')
    .option('-d, --directory <directory>', 'appliance directory')
    .option('--variant <name>', 'variant to load from a programmatic (.ts/.js) manifest');
}

/**
 * Directory the appliance lives in — the docker build context for
 * container builds (and the base for relative paths in the manifest).
 * Mirrors resolveManifestPath's location logic: an explicit --file's
 * dirname, else --directory, else cwd. So `appliance deploy -d app/`
 * builds `app/`'s Dockerfile, not the one (or none) in cwd. With no
 * --file/--directory this is exactly cwd, preserving today's behavior.
 */
export function resolveApplianceDir(cmd: Command): string {
  const fileOpt = cmd.getOptionValue('file') as string | undefined;
  const dirOpt = cmd.getOptionValue('directory') as string | undefined;
  if (fileOpt && fileOpt !== 'appliance.json') {
    return path.dirname(path.resolve(process.cwd(), fileOpt));
  }
  return dirOpt ? path.resolve(process.cwd(), dirOpt) : process.cwd();
}

/** Whether the user chose the folder with --directory or --file. */
export function choosesFolder(cmd: Command): boolean {
  return ['directory', 'file'].some((option) => cmd.getOptionValueSource(option) === 'cli');
}

/**
 * Go to the folder that --directory or --file chooses, as if the command had
 * been called there: the build script, the source, the stack file, the linked
 * target and the env files are all looked up in the current folder. Resolve
 * the command's other relative paths before.
 */
export function enterApplianceDir(cmd: Command): void {
  const dir = resolveApplianceDir(cmd);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Folder not found: ${dir}`);
  const file = cmd.getOptionValue('file') as string | undefined;
  if (file && file !== 'appliance.json') cmd.setOptionValue('file', path.resolve(file));
  // Named by the user, it is that file, and not the default any more.
  else if (cmd.getOptionValueSource('file') === 'cli') cmd.setOptionValue('file', path.join(dir, 'appliance.json'));
  cmd.setOptionValue('directory', undefined);
  process.chdir(dir);
}

/** Whether the folder (or the given --file / --directory) has a manifest. */
export function hasManifest(cmd: Command): boolean {
  const fileOpt = cmd.getOptionValue('file') as string | undefined;
  if (fileOpt && fileOpt !== 'appliance.json') return true;
  const dir = resolveApplianceDir(cmd);
  return MANIFEST_FILENAMES.some((name) => fs.existsSync(path.join(dir, name)));
}

/** What to do in a folder where a command needs a manifest and there is none. */
export function missingManifest(dir: string, purpose: string): string {
  return manifestProblem('file.missing', [], dir, purpose).message;
}

/** The manifest that a command reads, or null when the folder has none. */
export function resolveManifestPath(cmd: Command): string | null {
  const fileOpt = cmd.getOptionValue('file') as string | undefined;
  const dirOpt = cmd.getOptionValue('directory') as string | undefined;

  // An explicit --file (anything other than the default sentinel
  // 'appliance.json') is taken verbatim — even if the file doesn't
  // exist, we return its path so the caller reports a clear error
  // against what the user asked for.
  if (fileOpt && fileOpt !== 'appliance.json') {
    return path.resolve(process.cwd(), fileOpt);
  }

  const dir = dirOpt ? path.resolve(process.cwd(), dirOpt) : process.cwd();
  // Named by the user, it is that file, and none that comes before it.
  if (fileOpt && cmd.getOptionValueSource('file') === 'cli') {
    const named = path.join(dir, fileOpt);
    return fs.existsSync(named) ? named : null;
  }
  const matches = MANIFEST_FILENAMES.map((name) => path.join(dir, name)).filter((p) => fs.existsSync(p));
  if (matches.length === 0) return null;

  const picked = matches[0];
  const pickedIsCode = CODE_EXTENSIONS.has(path.extname(picked).toLowerCase());
  const shadowedJson = matches.find((p) => path.extname(p).toLowerCase() === '.json');

  if (matches.length > 1) {
    if (pickedIsCode && shadowedJson) {
      console.warn(
        chalk.yellow(
          `⚠  This folder has ${path.basename(picked)} and ${path.basename(shadowedJson)}. ` +
            `${path.basename(picked)}, which is code, comes first. Delete or rename one of the two.`
        )
      );
    } else {
      const others = matches
        .slice(1)
        .map((p) => path.basename(p))
        .join(', ');
      console.warn(
        chalk.yellow(
          `Multiple appliance manifests found (${path.basename(picked)}, ${others}). Using ${path.basename(picked)}.`
        )
      );
    }
  }
  return picked;
}

/** What the file says, or what its code gives back. Code runs only once a person allowed it. */
async function loadManifest(
  cmd: Command,
  filePath: string,
  opts: ExtractOptions
): Promise<{ raw: unknown; isCode: boolean }> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.json') return { raw: readManifestFile(filePath), isCode: false };
  if (!CODE_EXTENSIONS.has(ext)) {
    throw new Error(manifestProblem('file.extension', [], path.basename(filePath)).message);
  }
  const ctx: ManifestContext = {
    variant: (cmd.getOptionValue('variant') as string | undefined) || undefined,
    project: opts.project,
    environment: opts.environment,
  };
  return { raw: await evaluateProjectCode(filePath, ctx), isCode: true };
}

/** `isNew`: there was no such file, so one that is there by now is an error. */
export function saveApplianceFile(
  filePath: string,
  appliance: Appliance & { $schema?: unknown },
  options: { isNew?: boolean } = {}
): Result<void> {
  const ext = path.extname(filePath).toLowerCase();
  if (CODE_EXTENSIONS.has(ext)) {
    console.warn(
      `Refusing to overwrite ${path.basename(filePath)}: TypeScript/JavaScript manifests contain code, not data. ` +
        `Apply the following changes by hand:`
    );
    console.log(JSON.stringify(appliance, null, 2));
    return { success: true, data: undefined };
  }
  try {
    writeProjectFile(filePath, JSON.stringify(appliance, null, 2), options.isNew);
    return { success: true, data: undefined };
  } catch (err) {
    return { success: false, error: err as Error };
  }
}
