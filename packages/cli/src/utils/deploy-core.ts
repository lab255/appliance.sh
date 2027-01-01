import { Command } from 'commander';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { input } from '@inquirer/prompts';
import { createApplianceClient, DeploymentStatus, isDockerBase, isKubernetesBase } from '@appliance.sh/sdk';
import type { Project, Environment, Deployment } from '@appliance.sh/sdk';
import { getActiveProfileOverride } from './credentials.js';
import { extractApplianceFile, hasManifest, missingManifest, requireAllowedManifest } from './common.js';
import { buildApplianceZip } from './build-package.js';
import { withTempFolder } from './temp-folder.js';
import { findLinkLocation, readLink, writeLink } from './link.js';
import { pollDeploymentUntilDone, extractDeploymentUrl } from './deploy-poll.js';
import { startProgressLine, BRAND } from './progress.js';
import { readBundleManifestForDeploy } from './bundle-read.js';
import { DEFAULT_STACK_ENVIRONMENT } from './stack.js';
import { LOCAL_PROFILE } from './microvm-up.js';
import chalk from 'chalk';

// The deploy engine, shared by `appliance deploy` (single app in cwd)
// and `appliance stack deploy` (fan-out over a collection). Everything
// here throws instead of process.exit-ing so an orchestrator can run
// several deploys in one process and still print a summary.

const DEFAULT_BUILD_OUTPUT = 'appliance.zip';

// Error whose message has already been rendered to the terminal (e.g.
// via a progress line's fail state). Callers should exit/continue
// without printing it again.
export class PrintedError extends Error {
  readonly printed = true;
}

export function isPrintedError(err: unknown): err is PrintedError {
  return err instanceof Error && (err as PrintedError).printed === true;
}

/** Bounded pre-upload discriminator. Existing v1 bytes remain untouched. */
export function assertSourceBundleForDeploy(buildPath: string): void {
  const bundle = readBundleManifestForDeploy(buildPath);
  if (bundle.classification === 'runnable') {
    throw new Error(
      'deploy currently accepts manifest v1 source bundles only; ' +
        'runnable bundles will be handled by appliance runtime in a later release.'
    );
  }
}

/**
 * The existing zip to deploy, or undefined to build one from the source.
 * A zip lying in the project folder says nothing about the source as it is
 * now, so it only counts when the user names it, or when there is no
 * manifest to build from.
 */
export function existingBuildPath(program: Command, build: string | undefined): string | undefined {
  if (build) {
    const named = path.resolve(build);
    if (!fs.existsSync(named)) throw new Error(`Build not found: ${named}`);
    return named;
  }
  const leftover = path.resolve(DEFAULT_BUILD_OUTPUT);
  return fs.existsSync(leftover) && !hasManifest(program) ? leftover : undefined;
}

/** Without a manifest, a build or an image there is nothing to deploy. Said
 *  before anything is started, or created on the server, for it. */
export function assertSomethingToDeploy(program: Command, opts: { build?: string; imageUri?: string }): void {
  const file = program.getOptionValue('file') as string | undefined;
  // Also with a build from elsewhere: the settings of the app come from this file.
  if (file && file !== 'appliance.json' && !fs.existsSync(file)) {
    throw new Error(
      `There is no manifest at ${path.resolve(file)}, so there is nothing to deploy.\n` +
        'Next: check the path after --file, or run `appliance configure` to write a manifest.'
    );
  }
  if (opts.imageUri || hasManifest(program) || existingBuildPath(program, opts.build)) return;
  throw new Error(
    `${missingManifest(process.cwd(), 'deploy')}\n` +
      'To deploy without building, pass --build <path> or --image-uri <uri>.'
  );
}

export interface DeployOptions {
  /** Path to an appliance.zip to deploy as is. Left out, the project is
   *  built from its source every time. */
  build?: string;
  /** Deploy an already-published image instead of uploading a build. */
  imageUri?: string;
  /** Env file with runtime variables; defaults to `.env.<environment>`. */
  envFile?: string;
  /** Pre-resolved deploy-time env from an orchestrator (stack deploy's
   *  wiring). Beats manifest env, loses to --env-file. */
  extraEnv?: Record<string, string>;
  /** Never prompt; fail when input would be needed. */
  yes: boolean;
}

export interface DeployOutcome {
  deployment: Deployment;
  projectName: string;
  environmentName: string;
  /** Ids of the resolved target — orchestrators (stack deploy,
   *  `appliance dev` log streaming) key follow-up API calls on these. */
  projectId: string;
  environmentId: string;
  url?: string;
}

function parseEnvFile(filePath: string): Record<string, string> {
  const content = fs.readFileSync(filePath, 'utf-8');
  const env: Record<string, string> = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

export async function findOrCreateProject(
  client: ReturnType<typeof createApplianceClient>,
  name: string
): Promise<Project> {
  const listResult = await client.listProjects();
  if (!listResult.success) throw new Error(`Failed to list projects: ${listResult.error.message}`);

  const existing = listResult.data.find((p) => p.name === name);
  if (existing) {
    console.log(chalk.dim(`Using existing project: ${existing.id}`));
    return existing;
  }

  const createResult = await client.createProject({ name });
  if (!createResult.success) throw new Error(`Failed to create project: ${createResult.error.message}`);
  console.log(chalk.green(`Created project: ${createResult.data.id}`));
  return createResult.data;
}

/** `isOffer`: the name is the one that `environmentToOffer` gave, and not one that somebody chose. */
export async function findOrCreateEnvironment(
  client: ReturnType<typeof createApplianceClient>,
  projectId: string,
  projectName: string,
  name: string,
  isOffer = false
): Promise<Environment> {
  const expectedStackName = `${projectName}-${name}`;
  const listResult = await client.listEnvironments(projectId);
  if (!listResult.success) throw new Error(`Failed to list environments: ${listResult.error.message}`);

  // The question may have waited for long. What counts is the list that is used from here on, and an
  // environment of the offered name that is there already does not make the offer right.
  if (isOffer && name !== DEFAULT_ENVIRONMENT && listResult.data.some(isDefaultEnvironment)) {
    throw new Error(
      `${projectName} has the environment ${DEFAULT_ENVIRONMENT} now, which was made during the question. Nothing was deployed.\n` +
        `Next: run \`appliance deploy\` again. It offers ${DEFAULT_ENVIRONMENT} now.`
    );
  }
  const existing = listResult.data.find((e) => e.name === name);
  if (existing) {
    if (existing.stackName === expectedStackName) {
      console.log(chalk.dim(`Using existing environment: ${existing.id}`));
      return existing;
    }
    console.log(chalk.yellow(`Replacing environment with stale stack name: ${existing.stackName}`));
    await client.deleteEnvironment(projectId, existing.id);
  }

  const createResult = await client.createEnvironment({ name, projectId });
  if (!createResult.success) throw new Error(`Failed to create environment: ${createResult.error.message}`);
  console.log(chalk.green(`Created environment: ${createResult.data.id} (stack: ${createResult.data.stackName})`));
  return createResult.data;
}

interface RenderedRuntime {
  env?: Record<string, string>;
  memory?: number;
  timeout?: number;
  storage?: number;
  replicas?: number;
}

// Re-render the manifest at deploy time with project + environment
// context so the manifest function (if any) can produce per-target
// runtime config (env vars + Lambda memory/timeout/storage). Returns
// undefined when there's no manifest source reachable from cwd — in
// that case the deploy proceeds with just --env-file values and
// whatever defaults the api-server applies.
async function renderRuntimeConfig(
  program: Command,
  projectName: string,
  environmentName: string
): Promise<RenderedRuntime | undefined> {
  const result = await extractApplianceFile(program, {
    project: projectName,
    environment: environmentName,
  });
  if (!result.success) {
    if (result.error.name === 'File Not Found') return undefined;
    throw new Error(`Failed to render manifest runtime config: ${result.error.message}`);
  }
  const { env, memory, timeout, storage, replicas } = result.data;
  const runtime: RenderedRuntime = {};
  if (env && Object.keys(env).length > 0) {
    console.log(chalk.dim(`Rendered ${Object.keys(env).length} env vars from manifest`));
    runtime.env = env;
  }
  if (memory !== undefined) runtime.memory = memory;
  if (timeout !== undefined) runtime.timeout = timeout;
  if (storage !== undefined) runtime.storage = storage;
  if (replicas !== undefined) runtime.replicas = replicas;
  if (Object.keys(runtime).length === 0) return undefined;
  return runtime;
}

function loadEnvFile(explicit: string | undefined, environmentName: string): Record<string, string> | undefined {
  const envFilePath = path.resolve(explicit ?? `.env.${environmentName}`);
  if (fs.existsSync(envFilePath)) {
    const vars = parseEnvFile(envFilePath);
    console.log(chalk.dim(`Loaded ${Object.keys(vars).length} env vars from ${path.basename(envFilePath)}`));
    return vars;
  }
  if (explicit) {
    throw new Error(`Env file not found: ${envFilePath}`);
  }
  return undefined;
}

const DEFAULT_ENVIRONMENT = 'production';
const isDefaultEnvironment = ({ name }: { name: string }) => name === DEFAULT_ENVIRONMENT;

/**
 * The environment name to offer when nothing else says where to deploy. On the
 * local runtime it is the one of `appliance dev`, so that Enter does not make a
 * second copy of the app that `dev` runs. Where the project already has
 * `production`, or that can not be found out, `production` stays the offer: a
 * deployment that is there is updated, and never gets a copy next to it.
 */
export async function environmentToOffer(
  client: Pick<ReturnType<typeof createApplianceClient>, 'listProjects' | 'listEnvironments'>,
  projectName: string,
  profile: string | null | undefined
): Promise<string> {
  if (profile !== LOCAL_PROFILE) return DEFAULT_ENVIRONMENT;
  const projects = await client.listProjects();
  if (!projects.success) return DEFAULT_ENVIRONMENT;
  const project = projects.data.find(({ name }) => name === projectName);
  if (!project) return DEFAULT_STACK_ENVIRONMENT;
  const environments = await client.listEnvironments(project.id);
  if (!environments.success) return DEFAULT_ENVIRONMENT;
  return environments.data.some(isDefaultEnvironment) ? DEFAULT_ENVIRONMENT : DEFAULT_STACK_ENVIRONMENT;
}

// Resolve which project and environment the deploy should target.
// Cascade, in priority order:
//   1. Explicit positional args (back-compat with `appliance deploy <p> <e>`)
//   2. .appliance/link.json (set by a prior setup/deploy in this tree)
//   3. Manifest `name` for project + prompt for env (TTY only)
// Non-TTY without args or link is a hard error with a clear remediation.
async function resolveTarget(
  cliProject: string | undefined,
  cliEnv: string | undefined,
  program: Command,
  yes: boolean,
  offerEnvironment: (projectName: string) => Promise<string>,
  ownLinkOnly = false
): Promise<{ projectName: string; environmentName: string; source: string; isOffer?: boolean }> {
  if (cliProject && cliEnv) {
    return { projectName: cliProject, environmentName: cliEnv, source: 'args' };
  }

  let link = readLink();
  const linkedFolder = findLinkLocation()?.rootDir;
  if (link && ownLinkOnly && linkedFolder !== process.cwd()) {
    console.log(
      chalk.dim(
        `${process.cwd()} is not linked. The link of ${linkedFolder} ` +
          `(${link.projectName} → ${link.environmentName}) is not used for it.`
      )
    );
    link = null;
  }
  const manifest = await extractApplianceFile(program);

  let projectName = cliProject ?? link?.projectName;
  let environmentName = cliEnv ?? link?.environmentName;
  let source = link ? 'link' : 'args';
  let isOffer = false;

  // Fill project from manifest when neither args nor link supplied one.
  if (!projectName && manifest.success && manifest.data.name) {
    projectName = manifest.data.name;
    source = 'manifest';
  }

  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (!projectName) {
    if (!isTTY || yes) {
      throw new Error(
        'No project to deploy to. Pass `<project>` as an argument, run `appliance setup` to link this folder, or set a manifest `name`.'
      );
    }
    projectName = await input({ message: 'Project name:' });
    if (!projectName) throw new Error('Project name is required.');
    source = 'prompt';
  }

  if (!environmentName) {
    if (!isTTY || yes) {
      throw new Error(
        'No environment to deploy to. Pass `<environment>` as an argument or run `appliance setup` to link this folder.'
      );
    }
    const offered = await offerEnvironment(projectName);
    environmentName = await input({ message: 'Environment name:', default: offered });
    isOffer = environmentName === offered;
    if (!environmentName) throw new Error('Environment name is required.');
    source = source === 'link' ? 'link' : 'prompt';
  }

  return { projectName, environmentName, source, isOffer };
}

function readSourceBundle(buildPath: string): Buffer {
  assertSourceBundleForDeploy(buildPath);
  return fs.readFileSync(buildPath);
}

// The zip is only on its way to the server, so it is kept out of the project
// folder: an appliance.zip the user made there is never overwritten.
async function buildFromSource(program: Command, lambdaPrep: boolean): Promise<Buffer> {
  console.log(chalk.dim('Building from source.'));
  if (fs.existsSync(DEFAULT_BUILD_OUTPUT)) {
    console.log(
      chalk.dim(`Not used: ${path.resolve(DEFAULT_BUILD_OUTPUT)} (to deploy that file as it is, name it with --build)`)
    );
  }
  const manifest = await extractApplianceFile(program);
  if (!manifest.success) {
    throw new Error(
      `Cannot build: ${manifest.error.message}\nTo deploy without building, pass --build <path> or --image-uri <uri>.`
    );
  }
  return withTempFolder(async (folder) => {
    const outputPath = path.join(folder, DEFAULT_BUILD_OUTPUT);
    await buildApplianceZip({ appliance: manifest.data, outputPath, lambdaPrep });
    return readSourceBundle(outputPath);
  });
}

// Resolve which build to deploy. Three mutually-exclusive paths:
//   --image-uri <uri>    : register an external image build (no upload)
//   <existing zip>       : upload it as is (see existingBuildPath)
//   <neither>            : build the source into a temporary zip, then
//                          upload it
//
// Uploaded zips are SOURCE — the api-server builds the image
// server-side (BuildKit against the base's builder) on every base, so
// there is no client-side docker/buildctl path anymore. The only
// base-type sensitivity left is packaging: Lambda zips carry
// pre-installed deps + run.sh, container-runtime zips are plain source.
async function resolveBuildId(
  client: ReturnType<typeof createApplianceClient>,
  program: Command,
  opts: { imageUri?: string; existingBuild?: string },
  lambdaPrep: boolean
): Promise<string> {
  if (opts.imageUri) {
    console.log(chalk.dim(`Using image: ${opts.imageUri}`));
    const createResult = await client.createBuild({ uploadUrl: opts.imageUri });
    if (!createResult.success) throw new Error(`Failed to create external build: ${createResult.error.message}`);
    console.log(chalk.dim(`External build created: ${createResult.data.buildId}`));
    return createResult.data.buildId;
  }

  const buildData = opts.existingBuild
    ? readSourceBundle(opts.existingBuild)
    : await buildFromSource(program, lambdaPrep);
  const sizeMb = (buildData.length / 1024 / 1024).toFixed(1);
  console.log(chalk.dim(`Uploading build (${sizeMb} MB)...`));
  const uploadResult = await client.uploadBuild(buildData);
  if (!uploadResult.success) throw new Error(`Upload failed: ${uploadResult.error.message}`);
  console.log(chalk.dim(`Build uploaded: ${uploadResult.data.buildId}`));
  return uploadResult.data.buildId;
}

function formatStatus(d: Deployment): string {
  const base = chalk.dim(d.status);
  return d.message ? `${base} ${chalk.dim('—')} ${d.message}` : base;
}

/**
 * A deploy can "succeed" (the rollout was applied) and the app then
 * crashloop — the deployment record tracks the operation, not workload
 * health. After a successful deploy, probe the environment-health
 * endpoint for a few seconds and tell the user when their app is not
 * actually staying up, with the exact next command. Silent on healthy,
 * on non-Kubernetes bases (status `unknown`), and on any probe error —
 * this is a courtesy check that must never fail a successful deploy.
 */
export async function warnIfNotHealthy(
  client: ReturnType<typeof createApplianceClient>,
  projectId: string,
  environmentId: string,
  projectName: string,
  environmentName: string,
  opts: { probes?: number; delayMs?: number } = {}
): Promise<void> {
  const probes = opts.probes ?? 3;
  const delayMs = opts.delayMs ?? 3_000;
  let last;
  for (let i = 0; i < probes; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, delayMs));
    const result = await client.getEnvironmentHealth(projectId, environmentId);
    if (!result.success) return;
    last = result.data;
    if (last.status === 'healthy' || last.status === 'unknown' || last.status === 'not_deployed') return;
    if (last.status === 'unhealthy') break;
  }
  if (!last) return;
  const reason = last.pods.find((p) => p.reason)?.reason;
  if (last.status === 'unhealthy') {
    console.log(
      chalk.yellow(
        `Deployed, but the app is not staying up${reason ? ` (${reason})` : ''}: ` +
          `${last.readyReplicas}/${last.desiredReplicas} replicas ready, ${last.restarts} restart(s).`
      )
    );
    console.log(chalk.dim(`  See why with \`appliance logs ${projectName} ${environmentName}\`.`));
  } else {
    console.log(
      chalk.dim(
        `Still starting: ${last.readyReplicas}/${last.desiredReplicas} replicas ready` +
          `${reason ? ` (${reason})` : ''} — \`appliance status\` shows progress.`
      )
    );
  }
}

export function printFinalBanner(deployment: Deployment, projectName: string, environmentName: string): void {
  const url = extractDeploymentUrl(deployment.message);
  console.log();
  if (deployment.status === DeploymentStatus.Succeeded) {
    if (deployment.idempotentNoop) {
      console.log(
        `${chalk.cyan(BRAND)} ${chalk.bold('No changes')} — ${projectName}/${environmentName} is up to date.`
      );
    } else {
      console.log(`${chalk.green(BRAND)} ${chalk.bold('Deployed')} ${projectName}/${environmentName}`);
    }
    if (url) {
      console.log(`  ${chalk.bold('URL:')} ${chalk.cyan(url)}`);
    }
  } else if (deployment.status === DeploymentStatus.Cancelled) {
    console.log(`${chalk.yellow(BRAND)} ${chalk.bold('Cancelled')} ${projectName}/${environmentName}`);
    if (deployment.message) console.log(`  ${deployment.message}`);
  } else {
    console.log(`${chalk.red(BRAND)} ${chalk.bold('Failed')} ${projectName}/${environmentName}`);
    if (deployment.message) console.log(`  ${deployment.message}`);
    console.log(
      chalk.dim(
        `  If the app built but won't start, \`appliance logs ${projectName} ${environmentName}\` shows why. ` +
          'Re-running the same deploy is safe (deploys are idempotent).'
      )
    );
  }
  console.log(`  ${chalk.dim('deployment')} ${deployment.id}`);
}

export interface RunDeployParams {
  client: ReturnType<typeof createApplianceClient>;
  /** API server URL the client points at (for the link file). */
  apiUrl: string;
  /** Commander instance carrying the -f/-d/--variant manifest options. */
  program: Command;
  cliProject?: string;
  cliEnvironment?: string;
  opts: DeployOptions;
  /** The user chose this folder, so the link of a folder above it does not count. */
  ownLinkOnly?: boolean;
  /** Profile name to record in the link file. Callers that resolve a
   *  per-call profile without holding the process-wide override (the
   *  MCP server) pass it here; defaults to the override/env cascade. */
  linkProfile?: string;
  /** Called the moment the deployment is dispatched server-side. Before
   *  this fires, aborting loses nothing — after it, the deploy runs to
   *  completion regardless of this process. SIGINT messaging keys on it. */
  onDispatched?: () => void;
}

// One full deploy: resolve target, find-or-create project + environment,
// resolve/produce the build, dispatch, write the link, poll to a
// terminal state, and print the final banner. Returns the outcome (the
// caller decides the exit code); throws on any pre-terminal failure.
export async function runDeploy(params: RunDeployParams): Promise<DeployOutcome> {
  const { client, apiUrl, program, opts } = params;
  assertSomethingToDeploy(program, opts);
  await requireAllowedManifest(program);

  // Inspect an existing archive before target resolution or API mutation so a
  // runnable/invalid bundle cannot be obscured by an unrelated link/prompt
  // error. The guard in resolveBuildId also covers a zip built just now.
  const existingBuild = opts.imageUri ? undefined : existingBuildPath(program, opts.build);
  if (existingBuild) assertSourceBundleForDeploy(existingBuild);

  const { projectName, environmentName, source, isOffer } = await resolveTarget(
    params.cliProject,
    params.cliEnvironment,
    program,
    opts.yes,
    (name) => environmentToOffer(client, name, params.linkProfile ?? getActiveProfileOverride()),
    params.ownLinkOnly
  );

  if (source === 'link') {
    console.log(
      chalk.dim(
        `Deploying linked target: ${chalk.bold(projectName)} → ${chalk.bold(environmentName)} ` +
          `(linked in ${findLinkLocation()?.rootDir}, unlink with \`appliance unlink\`)`
      )
    );
  } else if (source === 'manifest') {
    console.log(chalk.dim(`Deploying ${chalk.bold(projectName)} → ${chalk.bold(environmentName)} (from manifest)`));
  }

  const project = await findOrCreateProject(client, projectName);
  const environment = await findOrCreateEnvironment(client, project.id, projectName, environmentName, isOffer);

  // Every base consumes the same source-zip artifact; the only
  // base-type sensitivity left is packaging (Lambda zips carry
  // pre-installed deps + run.sh for the zip runtime; container
  // runtimes build an image from plain source server-side). Probe the
  // base type once for that decision — probe failures are treated as
  // "cloud-shaped" since older api-servers without /cluster-info
  // predate the container runtimes.
  const clusterInfo = await client.getClusterInfo();
  const baseConfig = clusterInfo.success ? clusterInfo.data.baseConfig : null;
  if (baseConfig && isDockerBase(baseConfig) && !opts.imageUri) {
    throw new Error(
      'This environment targets the removed local Docker runtime. Deploy to the microVM runtime instead ' +
        '(`appliance dev`), or pass --image-uri <ref> to reference a pre-built image.'
    );
  }
  const lambdaPrep = !(baseConfig && isKubernetesBase(baseConfig));

  const buildId = await resolveBuildId(client, program, { imageUri: opts.imageUri, existingBuild }, lambdaPrep);

  const manifestRuntime = await renderRuntimeConfig(program, projectName, environmentName);
  const envFileVars = loadEnvFile(opts.envFile, environmentName);

  // Cascade, least to most local: manifest env (declared defaults) <
  // orchestrator extraEnv (stack wiring) < --env-file (ad-hoc,
  // per-deploy overrides, typically secrets).
  const envVars: Record<string, string> | undefined =
    manifestRuntime?.env || opts.extraEnv || envFileVars
      ? { ...(manifestRuntime?.env ?? {}), ...(opts.extraEnv ?? {}), ...(envFileVars ?? {}) }
      : undefined;

  const result = await client.deploy(environment.id, {
    buildId,
    environment: envVars,
    memory: manifestRuntime?.memory,
    timeout: manifestRuntime?.timeout,
    storage: manifestRuntime?.storage,
    replicas: manifestRuntime?.replicas,
  });
  if (!result.success) {
    // Throw rather than print-and-exit so the caller's shared handler
    // attaches a remediation line (auth/cluster/network shapes).
    throw new Error(`Deploy failed: ${result.error.message}`);
  }
  params.onDispatched?.();

  // Persist the link so the next `appliance deploy` (no args)
  // targets the same place. Done after the dispatch succeeds so
  // we don't link to something that never got an id.
  writeLink({
    projectName,
    environmentName,
    apiUrl,
    profile: params.linkProfile ?? getActiveProfileOverride() ?? process.env.APPLIANCE_PROFILE ?? undefined,
  });

  const progress = startProgressLine(`Deploying ${projectName}/${environmentName} — pending`);
  let finalDeployment: Deployment;
  try {
    const { deployment } = await pollDeploymentUntilDone(client, result.data.id, {
      onProgress: (d) => progress.update(`Deploying ${projectName}/${environmentName} — ${formatStatus(d)}`),
    });
    finalDeployment = deployment;
    progress.clear();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    progress.fail(chalk.red(message));
    throw new PrintedError(message);
  }

  printFinalBanner(finalDeployment, projectName, environmentName);

  // "Deployed" must not be a lie: check the workload actually stays up
  // and warn (with the logs command) when it crashloops right away.
  if (finalDeployment.status === DeploymentStatus.Succeeded && !finalDeployment.idempotentNoop) {
    await warnIfNotHealthy(client, project.id, environment.id, projectName, environmentName);
  }

  return {
    deployment: finalDeployment,
    projectName,
    environmentName,
    projectId: project.id,
    environmentId: environment.id,
    url: extractDeploymentUrl(finalDeployment.message) ?? undefined,
  };
}
