import { Command } from 'commander';
import path from 'node:path';
import * as fs from 'node:fs';
import { manifestProblem, type ManifestContext } from '@appliance.sh/sdk';
import { z } from 'zod';
import { MANIFEST_FILENAMES, parseApplianceManifestForPrint, secretsIn } from './utils/common.js';
import { printCliError } from './utils/errors.js';
import { ManifestError } from './utils/manifest-error.js';
import { evaluateProjectCode } from './utils/project-code.js';
import { readManifestFile } from './utils/project-file.js';

// `appliance manifest read` evaluates a programmatic manifest in the
// QuickJS sandbox and prints the resolved object as JSON on stdout.
// `appliance manifest convert` writes the same object as appliance.json.
//
// Path resolution mirrors loadManifest: a directory is probed for the
// usual filenames in order; a file path is taken verbatim. `read` also
// accepts `appliance.json`, which is only parsed.
const text = z.string().optional();
const contextInput = z.strictObject({ variant: text, project: text, environment: text });

const program = new Command();
program
  .command('read [path]')
  .description('Evaluate a programmatic appliance manifest in a QuickJS sandbox and print the resolved object as JSON')
  .option('--ctx <json>', 'JSON object with the variant, project and environment to pass to the manifest function')
  .option('--timeout <ms>', 'Sandbox wall-clock timeout in milliseconds (default 5000)')
  .option('--memory <mb>', 'Sandbox memory cap in MB (default 64)')
  .option('--no-validate', 'Skip Zod validation of the result against applianceFullInput')
  .action(async (pathArg: string | undefined, opts) => {
    try {
      const resolved = resolveManifestPath(pathArg);
      const ctx = parseContext(opts.ctx as string | undefined);
      const ext = path.extname(resolved).toLowerCase();

      let raw: unknown;
      if (ext === '.json') {
        raw = readManifestFile(resolved);
      } else {
        raw = await evaluateProjectCode(resolved, ctx, {
          timeoutMs: opts.timeout ? Number(opts.timeout) : undefined,
          memoryLimitMB: opts.memory ? Number(opts.memory) : undefined,
        });
      }

      if (opts.validate !== false) {
        const parsed = parseApplianceManifestForPrint(raw);
        if (!parsed.success) {
          fail({
            ok: false,
            kind: 'validation',
            error: parsed.error.message,
            problems: of(parsed.error),
            path: resolved,
          });
        }
        emit({ ok: true, path: resolved, manifest: parsed.data });
      } else {
        emit({ ok: true, path: resolved, manifest: raw });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      fail({ ok: false, kind: 'runtime', error: message, problems: of(err) });
    }
  });

program
  .command('convert [path]')
  .description('Write the appliance.json that a manifest in code (appliance.ts, appliance.js) stands for, next to it')
  .option('--variant <name>', 'variant to pass to the code')
  .option('--project <name>', 'project to pass to the code')
  .option('--environment <name>', 'environment to pass to the code')
  .action(async (pathArg: string | undefined, names: ManifestContext) => {
    try {
      const code = resolveManifestPath(pathArg);
      const name = path.basename(code);
      if (path.extname(code).toLowerCase() === '.json') throw new Error(`${name} is not code. There is nothing to do.`);
      const target = path.join(path.dirname(code), 'appliance.json');
      if (fs.existsSync(target)) throw new Error(`${target} is there already. Nothing was written.`);

      const raw = await evaluateProjectCode(code, names);
      const parsed = parseApplianceManifestForPrint(raw);
      if (!parsed.success) throw new Error(`${name} gives no valid manifest: ${parsed.error.message}`);
      const secrets = secretsIn(raw);
      if (secrets.length) throw new ManifestError(name, secrets);
      writeNew(target, `${JSON.stringify(raw, null, 2)}\n`);

      console.log(`Wrote ${target}`);
      console.log(
        `It is the same for every variant, project and environment. If ${name} chooses by one of these, this is what it gives for:`
      );
      for (const key of ['variant', 'project', 'environment'] as const)
        console.log(`  ${key}: ${names[key] ?? '(none)'}`);
      console.log(`Next: look at it, and then delete or rename ${name}. While that is there, it is used instead.`);
    } catch (err) {
      printCliError(err);
    }
  });

/** Each problem of a manifest for itself, as `appliance check --json` prints them. */
const of = (error: unknown) => (error instanceof ManifestError ? error.problems : undefined);

function resolveManifestPath(pathArg: string | undefined): string {
  const cwd = process.cwd();
  if (!pathArg) {
    for (const name of MANIFEST_FILENAMES) {
      const candidate = path.join(cwd, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    throw new Error(`No appliance manifest found in ${cwd}`);
  }

  const resolved = path.isAbsolute(pathArg) ? pathArg : path.resolve(cwd, pathArg);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat) throw new ManifestError('', [manifestProblem('file.not-found', [], resolved)]);
  if (stat.isDirectory()) {
    for (const name of MANIFEST_FILENAMES) {
      const candidate = path.join(resolved, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    throw new Error(`No appliance manifest found in ${resolved}`);
  }
  return resolved;
}

/** The whole file, or none: half of one would be read as the manifest. Nothing that is there is replaced. */
function writeNew(file: string, text: string): void {
  const descriptor = fs.openSync(file, 'wx');
  try {
    fs.writeFileSync(descriptor, text);
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  } finally {
    fs.closeSync(descriptor);
  }
}

function parseContext(raw: string | undefined): ManifestContext {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`--ctx is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const context = contextInput.safeParse(parsed);
  if (!context.success) throw new Error('--ctx takes only variant, project and environment, each as text.');
  return context.data;
}

function emit(payload: object): void {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function fail(payload: object): never {
  process.stdout.write(JSON.stringify(payload) + '\n');
  process.exit(1);
}

program.parse(process.argv);
