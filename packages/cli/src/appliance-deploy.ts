import { Command } from 'commander';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createApplianceClient, DeploymentStatus } from '@appliance.sh/sdk';
import { loadCredentials } from './utils/credentials.js';
import { getActiveProfileOverride, setActiveProfileOverride } from './utils/credentials.js';
import { neverAskAboutCode } from './utils/project-code.js';
import { attachProfileOption } from './utils/profile-flag.js';
import { choosesFolder, enterApplianceDir, registerManifestOptions, requireAllowedManifest } from './utils/common.js';
import {
  assertSomethingToDeploy,
  assertSourceBundleForDeploy,
  existingBuildPath,
  isPrintedError,
  runDeploy,
} from './utils/deploy-core.js';
import { STACK_FILENAME } from './utils/stack.js';
import { printCliError } from './utils/errors.js';
import chalk from 'chalk';
import { ensureLocalRuntime, LEGACY_MICROVM_PROFILE, LOCAL_PROFILE } from './utils/microvm-up.js';
import { readProfiles } from './utils/profile-store.js';
import { selectDeployCluster } from './utils/cluster-registry.js';
import { startVmOfProfile } from './utils/vm-of-profile.js';

// Thin commander wrapper around the shared deploy engine in
// utils/deploy-core.ts. In a stack folder (appliance.stack.json) a
// bare `appliance deploy` fans out over every member — one deploy
// command for single apps and multi-service applications alike.

const program = new Command();

// The umbrella dispatcher normalizes argv[1] to appliance-<command>.
// Both spellings share this thin wrapper over runDeploy; only target-profile
// selection and help copy differ.
const command = process.argv[1]?.endsWith('appliance-install') ? 'install' : 'deploy';

attachProfileOption(program);
if (command === 'install') {
  program.option('--cluster <name>', 'cluster to install to (defaults to local; see `appliance cluster list`)');
}

interface StackOptions {
  cliProject?: string;
  build?: string;
  imageUri?: string;
  envFile?: string;
  file?: string;
}

/** Bare `appliance deploy` in a stack folder deploys the whole stack.
 *  Any explicit target/build flag opts back into single-app mode. */
function deploysStack(opts: StackOptions): boolean {
  // `file` carries the manifest default ('appliance.json') — only an
  // explicit one, a full path by now, opts out of stack detection.
  if (opts.cliProject || opts.imageUri || opts.envFile || (opts.file && opts.file !== 'appliance.json')) return false;
  if (opts.build) return false;
  return fs.existsSync(path.join(process.cwd(), STACK_FILENAME));
}

/** Before the VM is started for it. */
async function checkWhatToDeploy(opts: StackOptions): Promise<void> {
  if (deploysStack(opts)) {
    const { loadStack, resolveStackApps } = await import('./utils/stack.js');
    const { requireAllowedMembers } = await import('./utils/stack-deploy.js');
    return requireAllowedMembers(resolveStackApps(loadStack(undefined), undefined));
  }
  assertSomethingToDeploy(program, opts);
  await requireAllowedManifest(program);
}

async function maybeDeployStack(opts: StackOptions): Promise<boolean> {
  if (!deploysStack(opts)) return false;
  const { loadStack, resolveStackApps } = await import('./utils/stack.js');
  const { deployStackApps, printSummary, requireClient } = await import('./utils/stack-deploy.js');
  const loaded = loadStack(undefined);
  const apps = resolveStackApps(loaded, undefined);
  console.log(
    chalk.dim(`${STACK_FILENAME} found — deploying the whole stack (${apps.length} apps). `) +
      chalk.dim('Target one app by running deploy from its folder.')
  );
  const { client, apiUrl } = requireClient();
  const result = await deployStackApps({ client, apiUrl, apps });
  printSummary(result.rows);
  process.exit(result.failed ? 1 : 0);
}

registerManifestOptions(program)
  .description(
    command === 'install'
      ? 'install the linked (or named) project to the local VM cluster (--cluster <name> to override) — or the whole stack in a stack folder'
      : 'deploy the linked (or named) project to the active cluster (see `appliance cluster`; usually cloud)'
  )
  .argument('[project]', 'project name (defaults to the linked project, then to the manifest `name`)')
  .argument('[environment]', 'environment name (defaults to the linked environment)')
  .option('-a, --build <path>', 'deploy this appliance.zip as is, instead of building from the source')
  .option(
    '--image-uri <uri>',
    'reference an already-published image (e.g. ghcr.io/org/app:tag) instead of uploading a build'
  )
  .option('-e, --env-file <path>', 'env file with runtime environment variables')
  .option(
    '-y, --yes',
    'skip interactive prompts; fail when input would be needed, also for a manifest in code that is not allowed yet',
    false
  )
  .action(async (cliProject: string | undefined, cliEnvironment: string | undefined) => {
    const opts = program.opts<{
      build?: string;
      imageUri?: string;
      envFile?: string;
      file?: string;
      directory?: string;
      variant?: string;
      profile?: string;
      cluster?: string;
      yes: boolean;
    }>();

    if (opts.yes) neverAskAboutCode();
    if (opts.imageUri && opts.build) {
      console.error(chalk.red('Provide either --image-uri or --build, not both.'));
      process.exit(1);
    }
    if (opts.build) opts.build = path.resolve(opts.build);
    if (opts.envFile) opts.envFile = path.resolve(opts.envFile);
    const ownLinkOnly = choosesFolder(program);
    try {
      enterApplianceDir(program);
    } catch (error) {
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
      process.exit(1);
    }

    // The local control plane is a lazy VM layer. A fresh deploy, or an
    // explicitly selected local profile, promotes the core VM through a
    // full --cluster re-up before any credential/client resolution.
    // Explicit/active remote profiles remain untouched.
    if (opts.cluster && opts.profile) {
      console.error(chalk.red('Provide either --cluster or --profile, not both.'));
      process.exit(1);
    }

    try {
      await checkWhatToDeploy({ ...opts, cliProject });
    } catch (error) {
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
      process.exit(1);
    }

    const profiles = readProfiles();
    const selectedProfile = selectDeployCluster({
      command,
      cluster: opts.cluster,
      profile: getActiveProfileOverride(),
      envProfile: process.env.APPLIANCE_PROFILE,
      activeProfile: profiles.activeProfile,
    });
    if (!selectedProfile || selectedProfile === LOCAL_PROFILE || selectedProfile === LEGACY_MICROVM_PROFILE) {
      await ensureLocalRuntime();
      setActiveProfileOverride(LOCAL_PROFILE);
    } else {
      // To the end: another one can become active while the VM starts.
      setActiveProfileOverride(selectedProfile);
      try {
        await startVmOfProfile(selectedProfile);
      } catch (error) {
        printCliError(error, { profile: selectedProfile });
        process.exit(1);
      }
    }

    await maybeDeployStack({
      cliProject,
      build: opts.build,
      imageUri: opts.imageUri,
      envFile: opts.envFile,
      file: opts.file,
    });

    // Stack detection gets first refusal; in single-app mode reject a v2 or
    // malformed archive before credentials, target resolution, or upload.
    if (!opts.imageUri) {
      try {
        const existingBuild = existingBuildPath(program, opts.build);
        if (existingBuild) assertSourceBundleForDeploy(existingBuild);
      } catch (error) {
        console.error(chalk.red(error instanceof Error ? error.message : String(error)));
        process.exit(1);
      }
    }

    const credentials = loadCredentials();
    if (!credentials) {
      console.error(chalk.red('Not logged in — no credentials for the active profile.'));
      console.error(
        chalk.dim(
          'Run `appliance login` to authenticate, or start the local runtime with `appliance vm up --cluster` ' +
            '(which saves a profile for you). `appliance whoami` shows the active profile; `appliance doctor` checks the host prerequisites.'
        )
      );
      process.exit(1);
    }

    const client = createApplianceClient({
      baseUrl: credentials.apiUrl,
      credentials: { keyId: credentials.keyId, secret: credentials.secret },
      product: 'cli',
    });

    // Ctrl+C messaging must be honest about WHERE the deploy is. Before
    // dispatch (target resolution, the slow first build, the upload) an
    // abort loses nothing; after dispatch the deploy keeps running
    // server-side and the abort only stops the watching. runDeploy
    // flips `dispatched` at the exact server-accept moment.
    let dispatched = false;
    process.on('SIGINT', () => {
      console.error();
      console.error(
        dispatched
          ? chalk.yellow('Stopped watching — the deployment continues server-side. Check it with `appliance status`.')
          : chalk.yellow('Cancelled — nothing was deployed.')
      );
      process.exit(130);
    });

    try {
      const outcome = await runDeploy({
        client,
        apiUrl: credentials.apiUrl,
        program,
        cliProject,
        cliEnvironment,
        ownLinkOnly,
        opts: { build: opts.build, imageUri: opts.imageUri, envFile: opts.envFile, yes: opts.yes },
        onDispatched: () => {
          dispatched = true;
        },
      });

      if (outcome.deployment.status !== DeploymentStatus.Succeeded) {
        process.exit(1);
      }
    } catch (error) {
      if (isPrintedError(error)) process.exit(1);
      printCliError(error, { apiUrl: credentials.apiUrl });
      process.exit(process.exitCode ?? 1);
    }
  });

program.parse(process.argv);
