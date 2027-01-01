import { Command } from 'commander';
import chalk from 'chalk';
import { createApplianceClient, DeploymentStatus } from '@appliance.sh/sdk';
import { loadCredentials } from './credentials.js';
import { extractApplianceFile, registerManifestOptions, requireAllowedManifest } from './common.js';
import { isPrintedError, runDeploy, type DeployOutcome } from './deploy-core.js';
import { resolveStackAppEnv, type ResolvedStackApp, type StackMemberInfo } from './stack.js';
import { printCliError } from './errors.js';

// Shared stack-deploy engine: the sequential fail-fast member loop
// `appliance stack deploy` runs, extracted so `appliance dev` drives
// the exact same deploys (env wiring, cwd semantics, summary rows)
// before layering logs + watch on top.

export function requireClient() {
  const credentials = loadCredentials();
  if (!credentials) {
    console.error(chalk.red('Not logged in — no credentials for the active profile.'));
    console.error(
      chalk.dim(
        'Run `appliance login`, or start the local runtime with `appliance vm up --cluster` (which saves a profile).'
      )
    );
    process.exit(1);
  }
  return {
    client: createApplianceClient({
      baseUrl: credentials.apiUrl,
      credentials: { keyId: credentials.keyId, secret: credentials.secret },
      product: 'cli',
    }),
    apiUrl: credentials.apiUrl,
  };
}

// A fresh Command carrying only the -f/-d/--variant manifest options at
// their defaults, so per-app manifest resolution behaves exactly as if
// `appliance deploy` had been run inside the member directory.
export function manifestCommand(): Command {
  const cmd = new Command();
  registerManifestOptions(cmd);
  return cmd;
}

// Resolve a member's project name: the stack entry's `project` pin,
// else the member manifest's `name`. Must run with cwd inside the
// member directory (see withDir) so manifest detection and any
// programmatic-manifest evaluation see the right folder.
export async function resolveProjectName(app: ResolvedStackApp): Promise<string> {
  if (app.project) return app.project;
  const manifest = await extractApplianceFile(manifestCommand());
  if (!manifest.success) {
    throw new Error(
      `Cannot resolve a project name for "${app.relDir}": ${manifest.error.message} ` +
        `Set "project" on the stack entry, or add a manifest with a \`name\`.`
    );
  }
  return manifest.data.name;
}

// Run fn with cwd temporarily switched to the member directory. The
// deploy engine (manifest detection, link.json, .env.<env> lookup,
// docker build context) is cwd-relative by design — switching cwd makes
// a stack member behave identically to a hand-run `appliance deploy`
// in that folder. Members run sequentially, so the global cwd swap is
// safe.
export async function withDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(prev);
  }
}

export interface StackRow {
  app: string;
  target: string;
  status: string;
  url?: string;
  /** true → green check, false → red cross, null → neutral dot. */
  ok: boolean | null;
}

export function printSummary(rows: StackRow[]): void {
  if (rows.length === 0) return;
  const appW = Math.max(...rows.map((r) => r.app.length), 3);
  const targetW = Math.max(...rows.map((r) => r.target.length), 6);
  const statusW = Math.max(...rows.map((r) => r.status.length), 6);
  console.log();
  for (const r of rows) {
    const glyph = r.ok === true ? chalk.green('✓') : r.ok === false ? chalk.red('✗') : chalk.yellow('•');
    const url = r.url ? `  ${chalk.cyan(r.url)}` : '';
    console.log(
      `  ${glyph} ${r.app.padEnd(appW)}  ${chalk.dim(r.target.padEnd(targetW))}  ${r.status.padEnd(statusW)}${url}`
    );
  }
}

const unreadable = (app: ResolvedStackApp, { message }: Error) =>
  new Error(`Cannot read the manifest of "${app.relDir}": ${message}`);

/** Before a VM is started or anything is deployed: ends when the manifest of a member is code that nobody allowed. */
export async function requireAllowedMembers(apps: ResolvedStackApp[]): Promise<void> {
  for (const app of apps) {
    await withDir(app.dir, () => requireAllowedManifest(manifestCommand())).catch((error: Error) => {
      throw unreadable(app, error);
    });
  }
}

/**
 * Env wiring inputs: when any entry declares `env`, gather what the
 * placeholders can reference, which is each member's project name and port
 * from its manifest. One that can't be read is an error, because the others
 * would get an address that is made up. Returns an empty map without wiring,
 * so that no manifest is evaluated an extra time.
 */
export async function gatherMemberInfo(apps: ResolvedStackApp[]): Promise<Map<string, StackMemberInfo>> {
  const memberInfo = new Map<string, StackMemberInfo>();
  if (apps.some((a) => a.env && Object.keys(a.env).length > 0)) {
    for (const app of apps) {
      const manifest = await withDir(app.dir, () => extractApplianceFile(manifestCommand()));
      if (!manifest.success) throw unreadable(app, manifest.error);
      memberInfo.set(app.relDir, {
        projectName: app.project ?? manifest.data.name,
        environment: app.environment,
        port: ('port' in manifest.data && manifest.data.port) || 8080,
      });
    }
  }
  return memberInfo;
}

/** Deploy one member exactly as `appliance deploy` would inside its
 *  directory, with the stack's wired env. Reused verbatim by the dev
 *  loop's rebuild-on-save path. */
export async function deployStackMember(params: {
  client: ReturnType<typeof createApplianceClient>;
  apiUrl: string;
  app: ResolvedStackApp;
  memberInfo: Map<string, StackMemberInfo>;
  deployedUrls: Map<string, string>;
}): Promise<DeployOutcome> {
  const { client, apiUrl, app, memberInfo, deployedUrls } = params;
  const extraEnv = resolveStackAppEnv(app, memberInfo, deployedUrls);
  if (extraEnv) {
    console.log(chalk.dim(`Stack env: ${Object.keys(extraEnv).join(', ')}`));
  }
  return withDir(app.dir, async () => {
    const projectName = await resolveProjectName(app);
    return runDeploy({
      client,
      apiUrl,
      program: manifestCommand(),
      cliProject: projectName,
      cliEnvironment: app.environment,
      opts: { yes: true, extraEnv },
    });
  });
}

export interface StackDeployResult {
  rows: StackRow[];
  /** relDir → host-facing URL, in deploy order ({{url:…}} inputs). */
  urls: Map<string, string>;
  /** relDir → full deploy outcome (ids for log streaming etc.). */
  outcomes: Map<string, DeployOutcome>;
  memberInfo: Map<string, StackMemberInfo>;
  failed: boolean;
  /** Why no member was tried at all. It was printed already. */
  error?: Error;
}

/**
 * Deploy every member in file order, fail-fast — the engine behind
 * `appliance stack deploy`. Prints the per-member headers and deploy
 * progress; the caller renders the summary and decides the exit code.
 */
export async function deployStackApps(params: {
  client: ReturnType<typeof createApplianceClient>;
  apiUrl: string;
  apps: ResolvedStackApp[];
  /** Defaults to the active profile. */
  profile?: string;
  /** Called before anything of a member is read, and when its deploy has ended. */
  onStart?: (app: ResolvedStackApp) => void;
  onEnd?: (app: ResolvedStackApp, succeeded: boolean) => void;
}): Promise<StackDeployResult> {
  const { client, apiUrl, apps, profile, onStart, onEnd } = params;
  const rows: StackRow[] = [];
  const deployedUrls = new Map<string, string>();
  const outcomes = new Map<string, DeployOutcome>();
  let failed = false;
  let memberInfo: Map<string, StackMemberInfo>;
  try {
    await requireAllowedMembers(apps);
    memberInfo = await gatherMemberInfo(apps);
  } catch (error) {
    printCliError(error, { apiUrl, profile });
    console.error(chalk.dim('Nothing was deployed.'));
    return { rows, urls: deployedUrls, outcomes, memberInfo: new Map(), failed: true, error: error as Error };
  }

  for (const [i, app] of apps.entries()) {
    console.log();
    console.log(chalk.bold(`[${i + 1}/${apps.length}] ${app.relDir}`) + chalk.dim(` → ${app.environment}`));
    let succeeded = false;
    onStart?.(app);
    try {
      const outcome = await deployStackMember({
        client,
        apiUrl,
        app,
        memberInfo,
        deployedUrls,
      });
      outcomes.set(app.relDir, outcome);
      if (outcome.url) deployedUrls.set(app.relDir, outcome.url);
      const ok = outcome.deployment.status === DeploymentStatus.Succeeded;
      succeeded = ok;
      rows.push({
        app: app.relDir,
        target: `${outcome.projectName}/${outcome.environmentName}`,
        status: outcome.deployment.status,
        url: outcome.url,
        ok,
      });
      if (!ok) {
        failed = true;
        break; // Fail fast: later members may depend on this one.
      }
    } catch (error) {
      if (!isPrintedError(error)) printCliError(error, { apiUrl, profile });
      rows.push({ app: app.relDir, target: `${app.project ?? '?'}/${app.environment}`, status: 'error', ok: false });
      failed = true;
      break;
    } finally {
      onEnd?.(app, succeeded);
    }
  }

  return { rows, urls: deployedUrls, outcomes, memberInfo, failed };
}
