import { Command } from 'commander';
import path from 'path';
import * as fs from 'node:fs';
import {
  Appliance,
  applianceFullInput,
  ApplianceFullInput,
  applianceV2Input,
  ApplianceV2,
  ManifestContext,
  Result,
} from '@appliance.sh/sdk';
import chalk from 'chalk';
import { evaluateProjectCode, readAllowedCode } from './project-code.js';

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

const CODE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);

export interface ExtractOptions {
  /** Project name forwarded into ManifestContext (deploy time only). */
  project?: string;
  /** Environment name forwarded into ManifestContext (deploy time only). */
  environment?: string;
}

export async function extractApplianceFile(
  cmd: Command,
  opts: ExtractOptions = {}
): Promise<Result<ApplianceFullInput>> {
  const filePath = resolveManifestPath(cmd);
  if (!filePath) {
    return {
      success: false,
      error: { name: NO_MANIFEST, message: 'No appliance file found.' } as Error,
    };
  }

  const ext = path.extname(filePath).toLowerCase();
  const isCode = CODE_EXTENSIONS.has(ext);

  const ctx: ManifestContext = {
    variant: (cmd.getOptionValue('variant') as string | undefined) || undefined,
    project: opts.project,
    environment: opts.environment,
  };

  try {
    const raw = await loadManifest(filePath, ext, ctx);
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
      // One line per problem, naming the field — mirror the stack
      // loader's formatting instead of returning Zod's raw issue dump.
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
      return {
        success: false,
        error: new Error(
          `Invalid manifest ${path.basename(filePath)}: ${issues}. ` +
            'See the manifest reference in the README, or delete the file and run `appliance configure`.'
        ),
      };
    }

    if (!isCode) {
      const entropyErr = rejectHighEntropyEnv(parsed.data.env);
      if (entropyErr) return { success: false, error: entropyErr };
    }
    return parsed;
  } catch (err) {
    return { success: false, error: err as Error };
  }
}

/** Before a command changes anything: ends here when its manifest is code that nobody allowed. It runs nothing. */
export async function requireAllowedManifest(cmd: Command): Promise<void> {
  const filePath = resolveManifestPath(cmd);
  if (filePath && CODE_EXTENSIONS.has(path.extname(filePath).toLowerCase())) await readAllowedCode(filePath);
}

/** Parse-only path used by `appliance manifest read`. Runtime/build/deploy
 * consumers deliberately continue through extractApplianceFile's v1 gate. */
export function parseApplianceManifestForPrint(raw: unknown): Result<ApplianceFullInput | ApplianceV2> {
  const parsed = isManifestV2(raw) ? applianceV2Input.safeParse(raw) : applianceFullInput.safeParse(raw);
  if (!parsed.success) return { success: false, error: parsed.error };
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
  return (
    `There is no appliance.json in ${dir}, so there is nothing to ${purpose}.\n` +
    'Next: run `appliance configure` there. It asks a few questions and writes the file.'
  );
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
          `⚠  Code manifest ${path.basename(picked)} is shadowing ${path.basename(shadowedJson)}. ` +
            `The code manifest will be executed to load the appliance definition. ` +
            `Delete one of the two, or pass --file explicitly, to silence this warning.`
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

// Reject high-entropy hardcoded env values in JSON manifests. The
// intent: an environment variable that looks like a secret (API key,
// connection string with password) is passed when you deploy, and
// not baked into the repo as a string.
export function rejectHighEntropyEnv(env?: Record<string, string>): Error | null {
  if (!env) return null;
  const flagged: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (looksLikeSecret(value)) flagged.push(key);
  }
  if (flagged.length === 0) return null;
  return new Error(
    `Manifest env contains high-entropy value(s) that look like secrets: ${flagged.join(', ')}. ` +
      `Hardcoded secrets in JSON manifests are rejected. ` +
      `Pass them when you deploy, with --env-file.`
  );
}

// Shannon entropy per character. A length floor avoids flagging
// short random-looking strings; the entropy floor avoids flagging
// ordinary config values (URLs, mode names, port numbers).
function looksLikeSecret(value: string): boolean {
  if (value.length < 20) return false;
  const entropy = shannonEntropy(value);
  return entropy >= 4.0;
}

function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

async function loadManifest(filePath: string, ext: string, ctx: ManifestContext): Promise<unknown> {
  if (ext === '.json') {
    // Name the file in parse errors: a bare "Unexpected token } at
    // position 42" gives a non-developer nothing to act on.
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch (err) {
      throw new Error(
        `${path.basename(filePath)} is not valid JSON (${err instanceof Error ? err.message : String(err)}). ` +
          'Fix the syntax (a JSON-aware editor highlights the spot), or delete the file and run `appliance configure`.'
      );
    }
  }
  if (CODE_EXTENSIONS.has(ext)) {
    // Programmatic manifests run inside a QuickJS sandbox (see
    // src/sandbox/), once a person allowed the code.
    return evaluateProjectCode(filePath, ctx);
  }
  throw new Error(`Unsupported manifest extension: ${ext}`);
}

/** `isNew`: there was no such file, so one that is there by now is an error. */
export function saveApplianceFile(
  filePath: string,
  appliance: Appliance,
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
    fs.writeFileSync(filePath, JSON.stringify(appliance, null, 2), { flag: options.isNew ? 'wx' : 'w' });
    return { success: true, data: undefined };
  } catch (err) {
    return { success: false, error: err as Error };
  }
}
