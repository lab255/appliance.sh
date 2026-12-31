import { Command } from 'commander';
import { confirm, input } from '@inquirer/prompts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApplianceClient } from '@appliance.sh/sdk';
import { ensureHelperBinOnPath } from '@appliance.sh/helper';
import { logInWithBootstrapToken, logInWithExistingKey } from './utils/login.js';
import { attachProfileOption } from './utils/profile-flag.js';
import { DEFAULT_PROFILE_NAME } from './utils/profile-store.js';
import { runFixes, runPreflight } from './utils/preflight.js';
import type { CheckResult, FixOutcome, PreflightReport } from './utils/preflight.js';
import { DEFAULT_VM_NAME, LOCAL_PROFILE, profileForVm, resolveVmBinary, runUp } from './utils/microvm-up.js';
import { printCliError } from './utils/errors.js';
import { MANIFEST_FILENAMES } from './utils/common.js';
import { readLink } from './utils/link.js';
import { DEFAULT_STACK_ENVIRONMENT, STACK_FILENAME } from './utils/stack.js';
import chalk from 'chalk';

// `appliance init` — one command from nothing to a reachable runtime.
//
// Bare `appliance init` runs LOCAL microVM onboarding (the default):
//   doctor preflight + safe auto-fixes  →  boot the default microVM and
//   reach core sandbox readiness (the shared runUp)  →  hand off into
//   `appliance dev`, which lazily provisions the cluster and local profile.
//
// The historical remote/cloud (BYO api-server) credential setup is
// preserved behind `appliance init --remote <url>` (and `appliance
// login` for plain credential entry). Local-first: cloud provisioning
// stays `appliance bootstrap`; `init` does not subsume it.

ensureHelperBinOnPath();

const program = new Command();

attachProfileOption(program);

program
  .description('one command from nothing to a reachable runtime: boot the local microVM and run your app')
  .option(
    '--remote <url>',
    'set up credentials for a remote/cloud api-server instead of booting the local microVM runtime'
  )
  .option('--name <name>', 'microVM to boot (local onboarding)', DEFAULT_VM_NAME)
  .option('--no-deploy', 'only name the next command, do not offer to run your app (local onboarding)')
  .option('-y, --yes', 'skip interactive prompts (CI/non-TTY safe)', false)
  .option('--timeout <seconds>', 'seconds to wait for the platform to be ready', '900')
  .action(
    async (opts: {
      profile?: string;
      remote?: string;
      name: string;
      deploy: boolean;
      yes: boolean;
      timeout: string;
    }) => {
      // `--remote <url>` selects the legacy cloud/BYO credential flow;
      // bare `init` is local microVM onboarding.
      if (opts.remote !== undefined) {
        await runRemoteInit(opts.remote, opts.profile);
        return;
      }
      await runLocalInit({
        name: opts.name,
        deploy: opts.deploy,
        yes: opts.yes,
        timeout: Number.parseInt(opts.timeout, 10),
        profile: opts.profile,
      });
    }
  );

program.parse(process.argv);

// ---- local microVM onboarding ------------------------------------------

interface LocalInitOptions {
  name: string;
  deploy: boolean;
  yes: boolean;
  timeout: number;
  profile?: string;
}

async function runLocalInit(opts: LocalInitOptions): Promise<void> {
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);

  // `--profile` only steers the remote/cloud credential flow; local
  // onboarding always adopts the microVM's own profile, so a passed
  // `--profile` is a no-op here — say so rather than silently ignore it.
  if (opts.profile !== undefined) {
    console.log(
      chalk.dim(
        `Note: --profile is ignored in local onboarding — the microVM owns the ${profileForVm(opts.name)} profile.`
      )
    );
  }

  // 1. Preflight + safe auto-fixes (pull api-server image for the host
  //    arch, start a stopped colima, install missing helper binaries).
  console.log(chalk.bold('Appliance doctor — fixing what’s safe…'));
  let report = await runPreflight();
  printChecklist(report);
  const fixes = await runFixes(report);
  printFixes(fixes);
  if (fixes.some((f) => f.status === 'fixed')) {
    // Re-run so the gate below reflects the post-fix state.
    report = await runPreflight();
  }

  // 2. Fail-fast on any hard failure auto-fix couldn't clear — BEFORE we
  //    prompt to sign or touch the VM, so signing is only ever offered
  //    once bring-up will actually proceed.
  if (!report.ok) {
    console.log();
    console.error(
      chalk.red('Preflight has unresolved failures — fix the items marked → above, then re-run `appliance init`.')
    );
    process.exit(1);
  }

  // 3. macOS dev-binary signing — PROMPTED, not blind. A published
  //    binary is already signed (no-op); only a repo build is unsigned.
  await maybeSignDevBinary({ yes: opts.yes, isTTY });

  // 4. Boot the core sandbox — the same runUp `appliance vm up` uses, with its
  //    closing deploy hint suppressed so the hand-off below is the single
  //    next command. Idempotent: re-running keeps existing credentials
  //    when they still authenticate.
  console.log();
  console.log(chalk.bold(`Starting microVM '${opts.name}'…`));
  try {
    await runUp(opts.name, undefined, opts.timeout, {}, { showDeployHint: false });
  } catch (err) {
    printCliError(err);
    process.exit(1);
  }

  // 5. Hand off into the first run of the app.
  await handOff({ name: opts.name, deploy: opts.deploy, yes: opts.yes, isTTY });
}

function marker(status: CheckResult['status']): string {
  if (status === 'pass') return chalk.green('✓');
  if (status === 'warn') return chalk.yellow('!');
  return chalk.red('✗');
}

function printChecklist(report: PreflightReport): void {
  for (const r of report.results) {
    const detail = r.detail ? chalk.dim(` — ${r.detail}`) : '';
    console.log(`  ${marker(r.status)} ${r.label}${detail}`);
    // Only hard failures need their remediation up front; warnings are
    // non-blocking and stay quiet so the happy path reads cleanly.
    if (r.status === 'fail' && r.remediation) {
      console.log(`    ${chalk.cyan('→')} ${r.remediation}`);
    }
  }
}

function printFixes(fixes: FixOutcome[]): void {
  for (const f of fixes) {
    const tag =
      f.status === 'fixed'
        ? chalk.green('fixed  ')
        : f.status === 'failed'
          ? chalk.red('failed ')
          : chalk.yellow('skipped');
    console.log(`  ${tag} ${f.label} ${chalk.dim(`— ${f.detail}`)}`);
  }
}

/**
 * On macOS, booting a microVM needs the
 * `com.apple.security.virtualization` entitlement, which requires a code
 * signature. A published/installed binary already ships signed (no-op);
 * only a repo-built `appliance-vm` is unsigned. Signing forks a
 * trust/identity decision, so we PROMPT before running the dev signer
 * (and in CI / non-TTY / `-y` we only print the command, never sign
 * behind the user's back).
 */
async function maybeSignDevBinary(ctx: { yes: boolean; isTTY: boolean }): Promise<void> {
  if (process.platform !== 'darwin') return;
  const bin = resolveVmBinary();
  // A missing binary surfaces at runUp with build guidance — nothing to
  // sign here.
  if (!bin) return;
  // Only the repo build is unsigned; the installed/published binary ships
  // signed.
  if (!/packages\/vm\/target\/(?:debug|release)\/appliance-vm$/.test(bin)) return;
  if (hasVirtualizationEntitlement(bin)) return;
  // Derive the signer from the binary, not the cwd: `init` runs from the
  // user's app dir, so a cwd-relative resolve would silently miss the
  // repo build's sibling script. bin is .../packages/vm/target/<profile>/
  // appliance-vm → script is .../packages/vm/scripts/sign-dev.sh.
  const signScript = path.resolve(path.dirname(bin), '..', '..', 'scripts', 'sign-dev.sh');
  // Not in a repo checkout (or the script moved) — nothing we can run.
  if (!fs.existsSync(signScript)) return;
  const profileFlag = bin.includes('/release/') ? ['--release'] : [];
  const manualCmd = `bash ${signScript}${profileFlag.length ? ' --release' : ''}`;

  console.log();
  console.log(chalk.yellow('The local appliance-vm is a repo build and isn’t signed to boot a microVM.'));
  console.log(chalk.dim('  Booting needs the com.apple.security.virtualization entitlement (ad-hoc dev signature).'));

  if (ctx.yes || !ctx.isTTY) {
    console.log(chalk.dim(`  Sign it with: ${manualCmd}`));
    return;
  }
  const ok = await confirm({ message: 'Sign the dev appliance-vm binary now?', default: true });
  if (!ok) {
    console.log(chalk.dim(`  Skipped — boot may fail until you run: ${manualCmd}`));
    return;
  }
  const r = spawnSync('bash', [signScript, ...profileFlag], { stdio: 'inherit' });
  if (r.status === 0) {
    console.log(`${chalk.green('✓')} signed the dev appliance-vm binary`);
  } else {
    console.log(chalk.red(`signing failed — re-run manually: ${manualCmd}`));
  }
}

/** Whether the binary already carries the virtualization entitlement
 *  (i.e. it's signed for booting microVMs). `codesign -d --entitlements`
 *  dumps the entitlements; an unsigned binary prints nothing useful. */
function hasVirtualizationEntitlement(bin: string): boolean {
  const r = spawnSync('codesign', ['-d', '--entitlements', ':-', bin], { encoding: 'utf8' });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return out.includes('com.apple.security.virtualization');
}

// ---- hand-off ----------------------------------------------------------

/** What says which app runs from this folder, and where. It is read once, so
 *  that the offer, and the yes to it, are about the same thing. */
interface Folder {
  /** The files that can name an app, with their text, as `dev` looks for them. */
  files: [name: string, text: string][];
  link: { projectName?: string; environmentName?: string } | null;
  /** The same files in the folders of the members of the stack. */
  members: [name: string, text: string][][];
}

function readFolder(cwd: string): Folder {
  const filesIn = (folder: string) =>
    [STACK_FILENAME, ...MANIFEST_FILENAMES].flatMap((name): [string, string][] => {
      try {
        return [[name, fs.readFileSync(path.join(folder, name), 'utf8')]];
      } catch {
        // Not there. One that can not be read is for `dev` to report.
        return [];
      }
    });
  const files = filesIn(cwd);
  const link = readLink();
  return {
    files,
    link: link && { projectName: link.projectName, environmentName: link.environmentName },
    members: stackFolders(files).map((folder) => filesIn(path.resolve(cwd, folder))),
  };
}

function parse(files: Folder['files'], name: string): Record<string, unknown> {
  try {
    return (JSON.parse(files.find(([file]) => file === name)?.[1] ?? '{}') ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function stackFolders(files: Folder['files']): string[] {
  const { apps } = parse(files, STACK_FILENAME);
  if (!Array.isArray(apps)) return [];
  return apps.map((app) => (app as { dir?: unknown } | null)?.dir).filter((dir) => typeof dir === 'string');
}

/** The `name` in a JSON file, if it is there and has one. */
function nameIn(files: Folder['files'], file: string): string | undefined {
  const { name } = parse(files, file);
  return typeof name === 'string' && name.trim() ? name.trim() : undefined;
}

/** A human label for the app: the `name` in its stack file or JSON manifest,
 *  else the directory basename. Best-effort and cosmetic — used only to make
 *  the prompt concrete. */
function appName({ files }: Folder, cwd: string): string {
  return nameIn(files, STACK_FILENAME) ?? nameIn(files, 'appliance.json') ?? path.basename(cwd);
}

/** The command that runs the app in this folder. That is `dev`, which starts
 *  only the VM of the local profile, and names the project and environment by
 *  itself. So a folder that is linked to anything else stays with `deploy`,
 *  which follows the link and makes no second copy, and so does another VM. */
function nextCommand(profile: string, { files, link }: Folder): 'dev' | 'deploy' {
  if (profile !== LOCAL_PROFILE) return 'deploy';
  const first = files[0]?.[0];
  // Both deploy the members of a stack to the same places.
  if (first === STACK_FILENAME) return 'dev';
  if (!link) return 'dev';
  // The name that code gives is not known here, as this does not run it.
  const project = first === 'appliance.json' ? nameIn(files, first) : undefined;
  return link.projectName === project && link.environmentName === DEFAULT_STACK_ENVIRONMENT ? 'dev' : 'deploy';
}

async function handOff(ctx: { name: string; deploy: boolean; yes: boolean; isTTY: boolean }): Promise<void> {
  // The subprocess pins the VM's future profile explicitly; its
  // lazy cluster bring-up creates and activates that profile.
  const profile = profileForVm(ctx.name);
  const cwd = process.cwd();
  const folder = readFolder(cwd);
  const command = nextCommand(profile, folder);
  const shown = chalk.bold(`appliance ${command}${profile === LOCAL_PROFILE ? '' : ` --profile ${profile}`}`);

  console.log();
  // For a Dockerfile, `appliance dev` offers to write the manifest.
  if (folder.files.length === 0 && !fs.existsSync(path.join(cwd, 'Dockerfile'))) {
    console.log(chalk.bold('Next — run your first app:'));
    console.log(`  ${chalk.cyan('→')} from your app's folder, run ${shown}`);
    return;
  }

  // An app, but the offer is off (--no-deploy) or we can't prompt
  // (CI / non-TTY / -y): print-only, mirroring deploy's own non-TTY
  // discipline.
  if (!ctx.deploy || ctx.yes || !ctx.isTTY) {
    console.log(chalk.bold(command === 'dev' ? 'Next — run this app:' : 'Next — deploy this project:'));
    console.log(`  ${chalk.cyan('→')} ${shown}`);
    return;
  }

  // Interactive: offer to run it now, naming the app so the prompt is concrete.
  const verb = command === 'dev' ? 'Run' : 'Deploy';
  const go = await confirm({ message: `${verb} ${appName(folder, cwd)} now?`, default: true });
  if (!go) {
    console.log(`  ${chalk.cyan('→')} when you're ready: ${shown}`);
    return;
  }
  // The question may have waited for long. The yes was about what was here before it.
  if (JSON.stringify(folder) !== JSON.stringify(readFolder(cwd))) {
    console.log(chalk.yellow('This folder, or its link, changed during the question. Nothing was started.'));
    console.log(`  ${chalk.cyan('→')} run \`appliance init\` again, and it offers what fits now`);
    process.exit(1);
    return;
  }
  process.exit(spawnSelf([command, '--profile', profile]));
}

/** Re-invoke this CLI as a subprocess so its output (build log, banner,
 *  live URL) prints exactly as a direct call would. Works in both the
 *  single-binary build (process.execPath IS the appliance binary) and
 *  Node/dev (spawn the sibling dispatcher entry). */
function spawnSelf(args: string[]): number {
  const moduleUrl = import.meta.url;
  const compiled = moduleUrl.includes('$bunfs') || moduleUrl.includes('~BUN');
  // Ctrl+C reaches both processes. It ends the `dev` session, whose last
  // words must come before the prompt of the shell, so stay until then.
  process.on('SIGINT', () => {});
  const entry = compiled ? [] : [path.join(path.dirname(fileURLToPath(moduleUrl)), 'appliance.js')];
  const r = spawnSync(process.execPath, [...entry, ...args], { stdio: 'inherit' });
  if (r.error) console.error(chalk.red(`Could not start it — run \`appliance ${args[0]}\` yourself.`));
  return r.status ?? 1;
}

// ---- remote / cloud credential setup (legacy `init`) -------------------

/**
 * The historical interactive cloud / BYO-api-server credential flow,
 * now gated behind `--remote <url>`: check the server, bootstrap it (or
 * accept an existing API key), verify, and save the profile. `appliance
 * login` remains the lower-ceremony credential-entry path.
 */
async function runRemoteInit(apiUrl: string, profileOverride?: string): Promise<void> {
  // Profile to save credentials under. Picks up --profile / env /
  // active. Prompts only when nothing else has chosen a name, with
  // "default" as the default — matching the legacy single-profile UX.
  let profileName = profileOverride ?? process.env.APPLIANCE_PROFILE ?? null;
  if (!profileName) {
    profileName = await input({
      message: 'Profile name:',
      default: DEFAULT_PROFILE_NAME,
    });
  }

  const client = createApplianceClient({ baseUrl: apiUrl, product: 'cli' });

  // Check server connectivity and bootstrap status
  console.log(chalk.dim('Checking server status...'));
  const statusResult = await client.getBootstrapStatus();
  if (!statusResult.success) {
    console.error(chalk.red(`Server unreachable at ${apiUrl}: ${statusResult.error.message}`));
    process.exit(1);
  }

  try {
    if (!statusResult.data.initialized) {
      // Bootstrap flow — server has no API keys yet
      console.log(chalk.yellow('Server is not initialized. Starting bootstrap flow.'));
      await logInWithBootstrapToken(apiUrl, profileName);
    } else {
      // Existing key flow — server already initialized
      console.log(chalk.dim('Server is initialized. Enter your existing API key.'));
      await logInWithExistingKey(apiUrl, profileName);
    }
  } catch (err) {
    console.error(chalk.red((err as Error).message));
    process.exit(1);
  }
}
