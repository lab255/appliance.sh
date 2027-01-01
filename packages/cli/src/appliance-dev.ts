import { Command } from 'commander';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import chalk from 'chalk';
import { DeploymentStatus, dnsName } from '@appliance.sh/sdk';
import { attachProfileOption } from './utils/profile-flag.js';
import { getActiveProfileOverride, setActiveProfileOverride } from './utils/credentials.js';
import { extractApplianceFile, NO_MANIFEST, resolveManifestPath } from './utils/common.js';
import {
  DEFAULT_STACK_ENVIRONMENT,
  loadStack,
  resolveStackApps,
  STACK_FILENAME,
  type ResolvedStackApp,
} from './utils/stack.js';
import {
  deployStackApps,
  deployStackMember,
  manifestCommand,
  printSummary,
  requireAllowedMembers,
  requireClient,
  type StackDeployResult,
} from './utils/stack-deploy.js';
import { ensureLocalRuntime, LOCAL_PROFILE } from './utils/microvm-up.js';
import { startVmOfProfile } from './utils/vm-of-profile.js';
import { createDevChanges, createRebuildQueue, watchMember } from './utils/dev-watch.js';
import { LogMux } from './utils/log-mux.js';
import { BRAND } from './utils/progress.js';
import { isPrintedError } from './utils/deploy-core.js';
import { printCliError } from './utils/errors.js';
import { guessManifest, offerManifest } from './wizards/appliance.js';

// `appliance dev` — the local dev loop, docker-compose-up feel with no
// Docker anywhere: bring the ONE managed VM (and its guest api-server)
// up, deploy the current app or stack, stream every member's logs
// merged and color-prefixed, and rebuild + redeploy a member when its
// files change. Images build server-side against the in-VM BuildKit,
// whose persistent cache makes a save-to-rollout loop a few seconds;
// an unchanged rebuild short-circuits as a no-op. Ctrl+C ends the
// session but leaves the apps running.

function exitWith(message: string): never {
  console.error(chalk.red(message));
  process.exit(1);
}

interface DevOptions {
  file?: string;
  runtime?: string;
  /** commander --no-logs / --no-watch land as logs/watch = false. */
  logs: boolean;
  watch: boolean;
}

/** Whether the folder is the home folder of the user, or one above it. */
function holdsHome(dir: string): boolean {
  const home = os.homedir();
  // On Windows this does not mind the case of the letters.
  const below = path.relative(dir, fs.existsSync(home) ? fs.realpathSync(home) : home);
  return below.split(path.sep)[0] !== '..' && !path.isAbsolute(below);
}

/** Nothing in the current folder says how to run an app. Offers to write the
 *  file, or says what to do and ends. */
async function writeMissingManifest(): Promise<void> {
  const dir = process.cwd();
  if (dir === path.parse(dir).root || holdsHome(dir)) {
    exitWith(`There is no app in ${dir}.\nNext: go to the folder of your app, and run \`appliance dev\` there.`);
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    exitWith(
      `There is no appliance.json in ${dir}, so there is nothing to run. No file was written.\n` +
        'Next: run `appliance configure --yes` there, which asks nothing, or write appliance.json yourself, for example:\n' +
        `  ${JSON.stringify(guessManifest(dir))}\n` +
        'Several apps at once need a stack: `appliance stack init`.'
    );
  }
  try {
    if (await offerManifest(dir)) {
      // Only what was just agreed to runs, and nothing that came here meanwhile.
      const first = [path.join(dir, STACK_FILENAME), resolveManifestPath(manifestCommand())].find(
        (file) => file && fs.existsSync(file)
      );
      if (first === path.join(dir, 'appliance.json')) return;
      throw new Error(
        `${first ?? 'appliance.json'} changed during the questions. Nothing was started.\n` +
          'Next: look at the files here, and run `appliance dev` again.'
      );
    }
    console.log(
      'No file was written. Next: `appliance configure` writes it, or `appliance stack init` for several apps.'
    );
    process.exitCode = 1;
  } catch (error) {
    printCliError(error);
  }
  process.exit();
}

/** The stack members to run: the stack file when present, else the
 *  current directory's manifest as a synthetic one-member stack. */
async function resolveDevApps(
  environmentArg: string | undefined,
  fileOpt: string | undefined
): Promise<{ name: string; apps: ResolvedStackApp[]; isStack: boolean }> {
  const stackPath = fileOpt ? path.resolve(fileOpt) : path.join(process.cwd(), STACK_FILENAME);
  if (fileOpt && !fs.existsSync(stackPath)) exitWith(`Stack file not found: ${stackPath}`);
  if (fs.existsSync(stackPath)) {
    const loaded = loadStack(fileOpt);
    return { name: loaded.stack.name, apps: resolveStackApps(loaded, environmentArg), isStack: true };
  }
  let manifest = await extractApplianceFile(manifestCommand());
  if (!manifest.success && manifest.error.name === NO_MANIFEST) {
    await writeMissingManifest();
    manifest = await extractApplianceFile(manifestCommand());
  }
  if (!manifest.success) exitWith(manifest.error.message);
  return {
    name: manifest.data.name,
    apps: [
      {
        dir: process.cwd(),
        relDir: manifest.data.name,
        environment: environmentArg ?? DEFAULT_STACK_ENVIRONMENT,
      },
    ],
    isStack: false,
  };
}

function printSessionFooter(result: StackDeployResult, teardownHint: string): void {
  console.log();
  console.log(`${chalk.cyan(BRAND)} dev session ended — apps are still running:`);
  for (const row of result.rows) {
    if (row.ok && row.url)
      console.log(`  ${chalk.green('✓')} ${row.app}  ${chalk.cyan(result.urls.get(row.app) ?? row.url)}`);
  }
  console.log(chalk.dim(`Tear down with \`${teardownHint}\`.`));
}

/** Say what `appliance dev` does not build by itself any more, and what to do. */
function printPause(files: string[]): void {
  const shown = files.slice(0, 10).map((file) => `  ${path.relative(process.cwd(), file)}`);
  if (files.length > shown.length) shown.push(`  and ${files.length - shown.length} more`);
  console.log();
  console.log(
    chalk.yellow('Rebuilding is paused: each build changed files again. These changes are not deployed yet:')
  );
  for (const line of shown) console.log(chalk.yellow(line));
  console.log(chalk.dim('Save any file to go on.'));
  console.log(
    chalk.dim('If the build script writes them: let it write to a folder that is not watched, like dist/ or build/.')
  );
  console.log(
    chalk.dim('If the output of `appliance dev` goes there: use a file that ends in .log. Those are not watched.')
  );
}

async function runDev(environmentArg: string | undefined, opts: DevOptions): Promise<void> {
  if (environmentArg !== undefined && !dnsName.safeParse(environmentArg).success) {
    exitWith(`Invalid environment name "${environmentArg}" — lowercase alphanumeric with hyphens, DNS-safe.`);
  }
  if (opts.runtime) {
    console.log(
      chalk.yellow(
        '--runtime is gone: the control plane always runs inside the microVM now (the host Docker runtime was removed).'
      )
    );
  }
  const { name, apps, isStack } = await resolveDevApps(environmentArg, opts.file);

  console.log(
    `${chalk.cyan(BRAND)} ${chalk.bold('appliance dev')} — ${name} (${apps.length} app${apps.length === 1 ? '' : 's'})`
  );

  await requireAllowedMembers(apps).catch((error: Error) => exitWith(error.message));

  // Profile: `dev` owns the local runtime unless the caller pinned a
  // different profile — dev against a cloud profile is legitimate (any
  // k8s base streams logs the same way); the VM auto-start only applies
  // to the `local` one.
  const pinnedProfile = getActiveProfileOverride() ?? process.env.APPLIANCE_PROFILE;
  if (!pinnedProfile || pinnedProfile === LOCAL_PROFILE) {
    await ensureLocalRuntime();
    setActiveProfileOverride(LOCAL_PROFILE);
  } else {
    try {
      await startVmOfProfile(pinnedProfile);
    } catch (error) {
      printCliError(error, { profile: pinnedProfile });
      process.exit(1);
    }
  }
  const { client, apiUrl } = requireClient();

  // Watch + rebuild: a member's save re-runs its exact stack deploy
  // (BuildKit cache → seconds; unchanged digest → idempotent no-op).
  // Watching starts before the initial deploy, so a save during it is
  // built after it.
  const watchers: Array<{ close(): void }> = [];
  // By entry, not by folder: two entries can share one, for example to run it
  // in two environments.
  const idOf = (app: ResolvedStackApp): string => String(apps.indexOf(app));
  const changes = createDevChanges(new Map(opts.watch ? apps.map((app) => [idOf(app), app.dir]) : []), printPause);
  const endBuild = (app: ResolvedStackApp, succeeded: boolean): void => {
    for (const next of changes.end(idOf(app), succeeded)) queue.notify(next);
  };
  const rebuild = async (id: string): Promise<void> => {
    const app = apps[Number(id)];
    if (!app || !changes.start(id)) return;
    const { relDir } = app;
    let succeeded = false;
    console.log();
    console.log(chalk.bold(`${BRAND} rebuilding ${relDir}`) + chalk.dim(' (file change)'));
    try {
      const outcome = await deployStackMember({
        client,
        apiUrl,
        app,
        memberInfo: result.memberInfo,
        deployedUrls: result.urls,
      });
      if (outcome.url) result.urls.set(relDir, outcome.url);
      succeeded = outcome.deployment.status === DeploymentStatus.Succeeded;
    } catch (error) {
      if (!isPrintedError(error)) printCliError(error, { apiUrl });
      console.log(chalk.dim(`${relDir} redeploy failed — still watching; save again to retry.`));
    } finally {
      endBuild(app, succeeded);
    }
  };
  const queue = createRebuildQueue(rebuild, undefined, {
    held: true,
    toBuild: (id) => changes.look(id),
  });
  if (opts.watch) {
    for (const app of apps) watchers.push(watchMember(app.dir, () => queue.notify(idOf(app))));
  }

  // Initial deploy — the exact `appliance stack deploy` engine.
  const result = await deployStackApps({
    client,
    apiUrl,
    apps,
    onStart: (app) => changes.start(idOf(app)),
    onEnd: endBuild,
  });
  printSummary(result.rows);
  if (result.failed) {
    const remaining = apps.length - result.rows.length;
    if (remaining > 0) {
      console.log(chalk.dim(`  (${remaining} app${remaining === 1 ? '' : 's'} not attempted after the failure)`));
    }
    process.exit(1);
  }

  const teardownHint = isStack
    ? `appliance stack destroy${environmentArg ? ` ${environmentArg}` : ''} --yes`
    : `appliance destroy`;

  if (!opts.logs && !opts.watch) {
    console.log(chalk.dim('(--no-logs and --no-watch — nothing to keep the session open; apps keep running)'));
    console.log(chalk.dim(`Tear down with \`${teardownHint}\`.`));
    return;
  }

  console.log();
  const activities = [opts.logs ? 'streaming logs' : null, opts.watch ? 'watching for changes' : null]
    .filter(Boolean)
    .join(' + ');
  console.log(chalk.dim(`${activities} — Ctrl+C ends the session (apps keep running)`));
  console.log();

  // Merged log streaming: every member's pods, color-prefixed.
  let mux: LogMux | null = null;
  if (opts.logs) {
    const padTo = Math.max(...apps.map((a) => a.relDir.length + 2), 5);
    mux = new LogMux(client, { padTo });
    for (const app of apps) {
      const outcome = result.outcomes.get(app.relDir);
      if (outcome) mux.add(app.relDir, outcome.environmentId);
    }
  }

  queue.release();

  let interrupted = false;
  process.on('SIGINT', () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    queue.close();
    for (const w of watchers) w.close();
    mux?.stop();
    printSessionFooter(result, teardownHint);
    process.exit(0);
  });
}

const program = new Command();

attachProfileOption(program);

program
  .name('appliance dev')
  .description(
    'run your app locally with live rebuild + logs: deploy, stream logs, rebuild on save (Ctrl+C leaves apps running)'
  )
  .argument('[environment]', "environment for every app (default 'dev')")
  .option('-f, --file <path>', `stack file (default: ./${STACK_FILENAME}; falls back to the current app)`)
  .option('--runtime <runtime>', 'removed — the control plane always runs inside the microVM')
  .option('--no-logs', 'skip merged log streaming')
  .option('--no-watch', 'skip file watching / rebuild on save')
  .action(runDev);

program.parse(process.argv);
