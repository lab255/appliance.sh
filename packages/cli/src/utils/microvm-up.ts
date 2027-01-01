import chalk from 'chalk';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mintApiKey, ServerHasKeysError, waitForApiServerUrl, apiServerUrlForHostPort } from '@appliance.sh/helper';
import { createApplianceClient, PINNED_RELEASE_TRUST, VERSION as SDK_VERSION } from '@appliance.sh/sdk';
import { probeProfileCredential, resolveProfileSecret, type KeychainApiKey } from './credential-store.js';
import { readProfilesStrict, readVmLogins, removeVmLogins, vmLoginsToRemove, type VmLogins } from './profile-store.js';
import { checkVmLogins, profilesForVm } from './vm-login.js';
import { renewVmLogins } from './vm-login-keys.js';
import { missingEngineText, sourcePackages } from './engine-missing.js';
import { ensureApiServerArtifacts, stagedReleaseKey } from './api-server-artifact.js';

// Shared microVM bring-up core.
//
// `runUp` boots the fast core sandbox by default. Its explicit cluster
// mode stages the api-server artifacts before the engine performs a
// full boot-media re-up, then waits for and adopts the local profile.
// The lazy cluster mode is used by first deploy / `--cluster`; ordinary
// `appliance vm up` and `appliance init` stop at core readiness. The
// lower-level VM primitives it leans on — binary resolution, the
// spec-derived ports, the per-VM profile name — live here too so
// `appliance-vm.ts` and `appliance-init.ts` share one copy.

export const DEFAULT_VM_NAME = 'appliance';
export const RUNTIME_POOL_VM_NAME = 'appliance-runtime';

/** Boot the runtime design doc's fixed core-only pool. The engine's --runtime flag
 * reasserts agent_only=true, dev/docker/cluster=false, Netstack, and
 * the conservative 2 vCPU / 4096 MiB profile before core readiness. */
export function ensurePooledRuntime(timeout = 900): void {
  const status = runVm(['up', RUNTIME_POOL_VM_NAME, '--runtime', '--timeout', String(timeout)]);
  if (status !== 0) {
    throw new Error(`pooled VM '${RUNTIME_POOL_VM_NAME}' failed to become core-ready`);
  }
}

// Mirrors VmSpec defaults in packages/vm/src/spec.rs — keep in sync.
// These are the *default* VM's canonical ports; additional VMs get an
// allocated block, read per-VM from their persisted spec (vmPorts).
const DEFAULT_VM_PORTS = {
  hostPort: 8081,
  apiPort: 6443,
  registryPort: 5052,
  egressPort: 5053,
  buildkitPort: 5054,
} as const;

/** A VM's forwarded host ports. */
export type VmPorts = { -readonly [K in keyof typeof DEFAULT_VM_PORTS]: number };

/** What `ensureVmRuntime` hands back: enough for a host-side control
 *  plane to drive the VM's cluster (kubeconfig + forwarded ports). */
export interface VmRuntimeInfo {
  name: string;
  /** Host path of the VM's admin kubeconfig, already rewritten to the
   *  forwarded 127.0.0.1:<apiPort> server address by the engine. */
  kubeconfigPath: string;
  ports: VmPorts;
}

/** The one local profile: the default VM's api-server. What `appliance
 *  dev` / `deploy` resolve when no profile is pinned. */
export const LOCAL_PROFILE = 'local';

/** Pre-cutover name of the default VM's profile. Still dual-written
 *  (and read as a verification fallback) for one release so existing
 *  installs and the desktop's cluster registry keep working. */
export const LEGACY_MICROVM_PROFILE = 'microvm';

/** The credentials profile a VM owns. The default VM owns the `local`
 *  profile (there is ONE local runtime); each additional VM gets its
 *  own `microvm-<name>` profile so multiple VMs coexist without
 *  clobbering each other's credentials. */
export function profileForVm(name: string): string {
  return name === DEFAULT_VM_NAME ? LOCAL_PROFILE : `microvm-${name}`;
}

export function vmDir(name: string): string {
  return path.join(os.homedir(), '.appliance', 'vm', name);
}

/** Read a VM's forwarded host ports from its persisted spec, falling
 *  back to the canonical defaults when the spec isn't written yet.
 *  Module-private: only `ensureVmRuntime` below consumes it. */
function vmPorts(name: string): VmPorts {
  try {
    const raw = fs.readFileSync(path.join(vmDir(name), 'vm.json'), 'utf8');
    const spec = JSON.parse(raw) as Partial<typeof DEFAULT_VM_PORTS>;
    return {
      hostPort: spec.hostPort ?? DEFAULT_VM_PORTS.hostPort,
      apiPort: spec.apiPort ?? DEFAULT_VM_PORTS.apiPort,
      registryPort: spec.registryPort ?? DEFAULT_VM_PORTS.registryPort,
      egressPort: spec.egressPort ?? DEFAULT_VM_PORTS.egressPort,
      buildkitPort: spec.buildkitPort ?? DEFAULT_VM_PORTS.buildkitPort,
    };
  } catch {
    return { ...DEFAULT_VM_PORTS };
  }
}

/** Whether the VM starts its cluster each time, also without `--cluster`. */
function hasSavedCluster(name: string): boolean {
  try {
    return JSON.parse(fs.readFileSync(path.join(vmDir(name), 'vm.json'), 'utf8')).cluster === true;
  } catch {
    return false;
  }
}

/** The key of the releases that this CLI trusts, as the engine takes it. */
export function releaseTrustPin(): string[] {
  const keyIds = Object.keys(PINNED_RELEASE_TRUST.keys);
  if (keyIds.length > 1) {
    throw new Error('release trust contains multiple signing keys; the VM seed gate requires one active release keyId');
  }
  return keyIds[0] ? ['--release-key-id', keyIds[0]] : [];
}

/**
 * What a start without `--cluster` needs for a VM that has a cluster already.
 * One from before the key was kept with the VM has none, and its guest then
 * refuses the api-server. So this does once what `--cluster` does each time:
 * get the api-server of this release, check its signature, and pin the key.
 * Without a connection the VM starts with what it has, and the engine says so
 * at once if its guest would refuse that.
 */
export async function savedClusterArgs(name: string): Promise<string[]> {
  if (!hasSavedCluster(name)) return [];
  const pin = releaseTrustPin();
  const key = pin[1];
  const staged = stagedReleaseKey();
  if (!key || (pinnedReleaseKey(name) === key && (staged === key || staged === null))) return [];
  try {
    await ensureApiServerArtifacts();
    return pin;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    console.error(chalk.yellow(`The api-server for VM '${name}' could not be renewed: ${why}`));
    return [];
  }
}

function pinnedReleaseKey(name: string): string | undefined {
  try {
    return fs.readFileSync(path.join(vmDir(name), 'release-key-id'), 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** Repo-checkout builds of the engine binary, resolved relative to this
 *  module's file — so `appliance dev`/`server start` find it from ANY
 *  working directory, not just the repo root. */
function repoVmBinaryCandidates(): string[] {
  const packages = sourcePackages();
  if (!packages) return [];
  return ['release', 'debug'].map((profile) => path.join(packages, 'vm', 'target', profile, 'appliance-vm'));
}

/** Resolve the appliance-vm binary that `runVm` would invoke, or null
 *  when none is runnable. Resolution order: explicit override → managed
 *  install → PATH → the repo build. The desktop app installs it into
 *  ~/.appliance/bin, and the npm package does not bring one; the repo
 *  paths keep `pnpm`-checkout workflows working.
 *  Returns the path without exiting so callers that only want to inspect
 *  the binary (e.g. the dev-signing preflight) can probe it safely.
 *  `timeLeft` is asked anew before each candidate. */
export function resolveVmBinary(timeLeft?: () => number): string | null {
  const candidates = [
    process.env.APPLIANCE_VM,
    path.join(os.homedir(), '.appliance', 'bin', 'appliance-vm'),
    'appliance-vm',
    // Repo-checkout fallbacks: relative to this module first (works
    // from any cwd), then the working directory (legacy behavior).
    ...repoVmBinaryCandidates(),
    path.resolve('packages/vm/target/release/appliance-vm'),
    path.resolve('packages/vm/target/debug/appliance-vm'),
  ].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    const timeout = timeLeft?.();
    if (timeout !== undefined && timeout <= 0) return null;
    const probe = spawnSync(candidate, ['--version'], { stdio: 'ignore', timeout, killSignal: 'SIGKILL' });
    if (!probe.error && probe.status === 0) return candidate;
  }
  return null;
}

export function vmBinary(): string {
  const bin = resolveVmBinary();
  if (bin) return bin;
  console.error(chalk.red(missingEngineText()));
  process.exit(1);
}

/** After `appliance-vm up` ended with an error. It wrote why, and what to do. */
const notReady = (name: string) => `VM '${name}' is not ready. The reason is above.`;

export function runVm(args: string[]): number {
  const bin = vmBinary();
  const r = spawnSync(bin, args, { stdio: 'inherit' });
  return r.status ?? 1;
}

/** Best-effort engine invocation with output suppressed — for calls
 *  that are allowed to fail quietly (e.g. `egress sync` before the
 *  cluster namespace exists). Returns the exit code; never exits. */
export function runVmQuiet(args: string[]): number {
  const bin = resolveVmBinary();
  if (!bin) return 1;
  const r = spawnSync(bin, args, { stdio: 'ignore' });
  return r.status ?? 1;
}

/** A VM's forwarded host ports, read from its persisted spec. Exported
 *  for status displays; boot flows get the same data via
 *  `ensureVmRuntime`. */
export function readVmPorts(name: string = DEFAULT_VM_NAME): VmPorts {
  return vmPorts(name);
}

/** The engine's `status <name>` JSON report (packages/vm/src/spec.rs
 *  VmStatus, camelCase). Only the fields the summary renders. */
export interface EngineVmStatus {
  name: string;
  exists: boolean;
  running: boolean;
  pid?: number;
  backend: string;
  clusterReady: boolean;
  coreReady?: boolean;
  cluster?: boolean;
  phase?: string;
  phaseDetail?: string;
  /** Backend availability error (WSL broken, no entitlement, …). */
  message?: string;
  hostPort?: number;
  apiPort?: number;
  registryPort?: number;
  buildkitPort?: number;
  dev?: boolean;
  /** Of a VM on Windows that was upgraded to a newer Alpine. */
  systems?: { name: string; inUse: boolean; sizeBytes?: number; dataFrom?: string; usedSince?: string }[];
  /** What deleting it takes along besides the system that it uses. */
  alsoDeleted?: string;
}

/** What goes with a VM besides the system that it uses, in the engine's words.
 *  Null: this engine is too old to say it. */
export type Told = Record<string, string | null>;

/** Asked anew, and not read from `status`, which fails for a VM with a damaged
 *  definition. If the engine fails to answer, nobody is asked to agree. */
export function alsoDeleted(vms: string[]): Told {
  const bin = vmBinary();
  return Object.fromEntries(
    vms.map((vm) => {
      const { status, stdout, stderr } = spawnSync(bin, ['delete', vm, '--what'], { encoding: 'utf8' });
      if (status === 0) return [vm, stdout.trim()];
      if (status === UNKNOWN_ARGUMENT) return [vm, null];
      console.error(chalk.red(`Nothing was deleted: what goes with the VM '${vm}' cannot be read.`));
      if (stderr) console.error(chalk.dim(stderr.trim()));
      process.exit(1);
    })
  );
}
const UNKNOWN_ARGUMENT = 2;

/** The question before VMs are deleted, with what goes with them. */
export function deleteQuestion(question: string, told: Told): string {
  const all = Object.entries(told);
  const lines = all.flatMap(([vm, text]) => {
    text ??=
      process.platform === 'win32'
        ? 'If it was moved to a newer Alpine, this also deletes the kept old system and the data in it.'
        : '';
    return text ? [all.length > 1 ? `'${vm}': ${text}` : text] : [];
  });
  return [question, ...lines].join('\n');
}

/** The system that an upgraded VM does not use any more. */
function otherSystems(s: EngineVmStatus): string[] {
  return (s.systems ?? [])
    .filter(({ inUse }) => !inUse)
    .map(({ name, sizeBytes, dataFrom, usedSince }) => {
      const size = sizeBytes === undefined ? '' : ` (${(sizeBytes / 1e9).toFixed(1)} GB)`;
      // Then it is no mere copy, and nobody is told to delete it.
      if (usedSince) return chalk.yellow(`  Other system${size}: ${usedSince}`);
      return (
        `  Other system: '${name}'${size} has a copy of your data from ${dataFrom ?? 'before'}, and gets no security ` +
        `fixes. Delete it when you no longer need it: appliance vm upgrade --name ${s.name} --delete-old`
      );
    });
}

/**
 * Render the engine's status JSON as the human summary `appliance vm
 * status` prints: one state line, the facts that matter (URL, ports,
 * dev-ness), and ALWAYS a "Next:" line naming the command that moves
 * this state forward — a non-developer should never have to guess.
 * Pure (returns lines, no printing) for testability.
 */
export function renderVmStatus(s: EngineVmStatus): string[] {
  const lines: string[] = [];
  const flag = s.name === DEFAULT_VM_NAME ? '' : ` --name ${s.name}`;
  const title = (state: string) => `VM ${chalk.bold(`'${s.name}'`)} — ${state}`;

  if (!s.exists) {
    lines.push(title('not created yet'));
    lines.push(
      `  ${chalk.dim('Next:')} appliance init (first-time setup) — or \`appliance vm up${flag}\` to just boot it.`
    );
    return lines;
  }
  if (!s.running) {
    lines.push(title(`${chalk.yellow('stopped')} (state preserved)`));
    if (s.dev) lines.push(`  Dev environment: yes`);
    if (s.message && s.systems) lines.push(chalk.yellow(`  Warning: ${s.message.split('\n')[0]}`));
    lines.push(...otherSystems(s));
    lines.push(
      `  ${chalk.dim('Next:')} appliance vm up${flag}${flag ? '' : ' — or just `appliance dev`, which boots it for you.'}`
    );
    return lines;
  }

  if (s.phase === 'failed') {
    const why = s.phaseDetail?.split('\n')[0] || 'it did not say why';
    lines.push(title(`${chalk.red('did not start')} (state preserved)`));
    lines.push(`  Why: ${why}`);
    lines.push(
      `  ${chalk.dim('Next:')} appliance vm up${flag} — starts it again. Its log: appliance vm console${flag}`
    );
    if (s.message) lines.push(chalk.yellow(`  Warning: ${s.message.split('\n')[0]}`));
    lines.push(...otherSystems(s));
    return lines;
  }

  const pid = s.pid !== undefined ? ` (pid ${s.pid})` : '';
  if (s.cluster === false && s.coreReady) {
    lines.push(title(`${chalk.green('running')}${pid} — core sandbox ready`));
    lines.push(`  Shell: ${chalk.cyan(`appliance vm shell${flag}`)}`);
    lines.push(`  ${chalk.dim('Next:')} appliance deploy — the cluster layer is provisioned lazily on first deploy.`);
    if (s.dev) lines.push(`  Dev environment: yes (\`appliance vm shell${flag}\` lands in the persistent workspace)`);
    if (s.message) lines.push(chalk.yellow(`  Warning: ${s.message.split('\n')[0]}`));
    lines.push(...otherSystems(s));
    return lines;
  }
  if (!s.clusterReady) {
    const phase = s.phase ? `${s.phase}${s.phaseDetail ? `: ${s.phaseDetail}` : ''}` : 'starting';
    lines.push(title(`${chalk.cyan('starting')}${pid} — ${phase}`));
    lines.push(
      `  ${chalk.dim('Next:')} watch the boot with \`appliance vm console${flag} -f\`; first boots can take a few minutes.`
    );
  } else {
    lines.push(title(`${chalk.green('running')}${pid}`));
    if (s.hostPort !== undefined) {
      lines.push(`  Console + API: ${chalk.cyan(`http://api.appliance.localhost:${s.hostPort}`)}`);
      lines.push(`  Apps deploy to: http://<app>-<env>.appliance.localhost:${s.hostPort}`);
    }
    const ports = [
      s.hostPort !== undefined && `ingress ${s.hostPort}`,
      s.apiPort !== undefined && `kubernetes ${s.apiPort}`,
      s.registryPort !== undefined && `registry ${s.registryPort}`,
      s.buildkitPort !== undefined && `buildkit ${s.buildkitPort}`,
    ].filter(Boolean);
    if (ports.length > 0) lines.push(chalk.dim(`  Ports: ${ports.join(' · ')}`));
    lines.push(
      `  ${chalk.dim('Next:')} appliance dev — deploy + logs + rebuild on save. Park it with \`appliance vm stop${flag}\`.`
    );
  }
  if (s.dev) lines.push(`  Dev environment: yes (\`appliance vm shell${flag}\` lands in the persistent workspace)`);
  if (s.message) {
    lines.push(chalk.yellow(`  Warning: ${s.message.split('\n')[0]}`));
  }
  lines.push(...otherSystems(s));
  return lines;
}

/** Pure decision core for the engine fast-pass: the history must show an
 *  `ingress` phase AND be at least as fresh as the kubeconfig. The
 *  freshness guard closes the engine-downgrade hole — old engines clear
 *  only `bringup.json`, never the history file, so a boot under a
 *  downgraded engine leaves the NEW engine's stale history next to a
 *  kubeconfig the old engine just wrote. History from this boot is
 *  always written after (or in the same instant as) the kubeconfig: the
 *  engine appends `ingress`/`ready` entries after persisting it.
 *  Exported for tests. */
export function historyGuaranteesPlatformReady(
  historyRaw: string,
  historyMtimeMs: number,
  kubeconfigMtimeMs: number
): boolean {
  return historyRaw.includes('"phase":"ingress"') && historyMtimeMs >= kubeconfigMtimeMs;
}

/** True when the engine's bring-up history shows THIS boot gated `ready`
 *  on the FULL platform (an `ingress` phase: registry /v2/ + the
 *  api-server's traefik route answering) — the honest-readiness engine
 *  contract. Old engines never write that phase (or the history file at
 *  all), and a stale history left behind by an engine downgrade fails
 *  the mtime freshness check — either way the CLI keeps the long,
 *  load-bearing wait budgets below; against a new engine the same waits
 *  shrink to fast-pass confirmations. */
function engineGuaranteedPlatformReady(name: string): boolean {
  try {
    const historyPath = path.join(vmDir(name), 'bringup-history.jsonl');
    const raw = fs.readFileSync(historyPath, 'utf8');
    return historyGuaranteesPlatformReady(
      raw,
      fs.statSync(historyPath).mtimeMs,
      fs.statSync(path.join(vmDir(name), 'kubeconfig.yaml')).mtimeMs
    );
  } catch {
    return false;
  }
}

// Deleting a microVM is not a plain engine passthrough. The Rust engine
// removes the VM and its on-disk state, but the credential profile that
// `vm up` minted (`microvm` for the default VM, `microvm-<name>`
// otherwise) lives in the CLI profile store — which the engine knows
// nothing about. Without pruning it, a deleted VM leaves an orphan
// cluster behind in both the CLI and the desktop (both read
// ~/.appliance/profiles.json). So both `appliance vm delete` and
// `appliance cluster rm --delete-vm` route through this one helper.

/** Delete a microVM via the engine, then prune its CLI credential
 *  profile. The profile is only removed once the engine confirms the VM
 *  is gone (exit 0), so a failed delete never strips a usable profile.
 *  A login to another server with the same name stays; the engine has
 *  said so already. `told` is what the person has agreed to: the engine deletes
 *  nothing if that is not all by now. Returns the engine's exit code. */
export function deleteVmAndProfile(name: string, told?: string | null): number {
  let logins: VmLogins | undefined;
  let problem: unknown;
  try {
    logins = vmLoginsToRemove(name);
  } catch (cause) {
    problem = cause;
  }
  const code = runVm(['delete', name, ...(typeof told === 'string' ? [`--told=${told}`] : [])]);
  if (code !== 0) return code;
  // The VM is gone, whatever happens to its logins.
  try {
    if (!logins) throw problem;
    const { removed, kept } = removeVmLogins(name, logins);
    for (const profile of removed) console.log(chalk.dim(`removed credential profile '${profile}'`));
    for (const reason of kept) console.error(chalk.yellow(reason));
  } catch (cause) {
    console.error(chalk.yellow(`Its login was not removed: ${cause instanceof Error ? cause.message : cause}`));
  }
  return code;
}

/**
 * Promote, boot (or reuse) the microVM and wait until its cluster endpoint and
 * in-VM registry answer. Does NOT deliver or bootstrap the in-cluster
 * api-server — callers that run the control plane host-side
 * (`appliance server start`, `appliance dev`) stop here; `runUp`
 * continues on to the in-VM api-server.
 *
 * Throws (instead of exiting) on failure so programmatic callers can
 * catch and render their own remediation.
 */
export async function ensureVmRuntime(
  name: string = DEFAULT_VM_NAME,
  opts: {
    timeout?: number;
    resources?: { cpus?: number; memory?: number; dev?: boolean; docker?: boolean; mount?: string };
  } = {}
): Promise<VmRuntimeInfo> {
  // New engines gate `vm up` on the WHOLE platform (kubeconfig +
  // registry + api-server ingress), which folds the waits below into the
  // engine's own budget — so `up` needs headroom beyond the old
  // kubeconfig-only 600s for a cold, network-pulling first boot.
  const timeout = opts.timeout ?? 900;
  const resources = opts.resources ?? {};
  // Boot the VM + wait for its kubernetes endpoint. Per-VM resource
  // overrides are persisted into the spec by the engine, so they
  // survive restarts; omitting them keeps the VM's current sizing.
  // `--dev` provisions the VM as a development environment (persisted
  // one-way, so a later plain `up` keeps it a dev VM).
  const upArgs = ['up', name, '--timeout', String(timeout), '--cluster', ...releaseTrustPin()];
  if (resources.cpus !== undefined) upArgs.push('--cpus', String(resources.cpus));
  if (resources.memory !== undefined) upArgs.push('--memory', String(resources.memory));
  if (resources.dev) upArgs.push('--dev');
  if (resources.docker) upArgs.push('--docker');
  // Resolve --mount to an absolute path so it's unambiguous to the
  // engine regardless of its working directory (it canonicalizes too).
  if (resources.mount) upArgs.push('--mount', path.resolve(resources.mount));
  const status = runVm(upArgs);
  if (status !== 0) {
    throw new Error(notReady(name));
  }
  // Read ports AFTER `vm up`: it creates the spec (with allocated
  // ports) when it didn't exist, so an earlier read may be stale.
  const ports = vmPorts(name);
  const kubeconfigPath = path.join(vmDir(name), 'kubeconfig.yaml');
  const kubeconfigDeadline = Date.now() + 30_000;
  while (!fs.existsSync(kubeconfigPath)) {
    if (Date.now() >= kubeconfigDeadline) {
      throw new Error(`expected kubeconfig at ${kubeconfigPath} after appliance-vm up`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }

  // Confirm the in-VM registry forward — image delivery for the
  // in-cluster api-server and every `appliance deploy` rides this. A T2
  // engine already gated `ready` on it, so this is a fast-pass check;
  // against an older engine (no `ingress` phase in its history) it stays
  // the load-bearing wait it always was — first boot includes the
  // registry:2 image pull.
  const engineReady = engineGuaranteedPlatformReady(name);
  console.log(chalk.cyan(engineReady ? '» confirming the in-VM registry' : '» waiting for the in-VM registry'));
  await waitForRegistry(`http://127.0.0.1:${ports.registryPort}/v2/`, engineReady ? 30_000 : 240_000);

  return { name, kubeconfigPath, ports };
}

/** The engine makes the first key of a VM that has a cluster, but not while it
 *  could not save it: then this says why. */
function whyNoKeyIsMade(name: string): string | null {
  if (!hasSavedCluster(name)) return null;
  try {
    const next = `run \`${startCommand(name)}\``;
    checkVmLogins(name, readProfilesStrict(), 'No key was made for it.', profilesForVm(name), next);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

export async function runUp(
  name: string,
  imageOverride: string | undefined,
  timeout: number,
  resources: { cpus?: number; memory?: number; dev?: boolean; docker?: boolean; mount?: string } = {},
  // `showDeployHint` controls the banner's closing `Deploy:` line.
  // `appliance vm up` leaves it on; `appliance init` suppresses it so its
  // own hand-off prints the single, unambiguous next command.
  // `keepActive` leaves the active profile as it is, unless there is none.
  opts: { showDeployHint?: boolean; cluster?: boolean; allowUnsigned?: boolean; keepActive?: boolean } = {}
): Promise<void> {
  if (!opts.cluster) {
    if (imageOverride) {
      console.log(chalk.yellow('--image is no longer used: the microVM boots its core sandbox directly.'));
    }
    const engineBin = resolveVmBinary();
    if (engineBin) console.log(chalk.dim(`engine: ${engineBin}`));
    const upArgs = ['up', name, '--timeout', String(timeout), ...(await savedClusterArgs(name))];
    if (resources.cpus !== undefined) upArgs.push('--cpus', String(resources.cpus));
    if (resources.memory !== undefined) upArgs.push('--memory', String(resources.memory));
    if (resources.dev) upArgs.push('--dev');
    if (resources.docker) upArgs.push('--docker');
    if (resources.mount) upArgs.push('--mount', path.resolve(resources.mount));
    const status = runVm(upArgs);
    if (status !== 0) {
      throw new Error(notReady(name));
    }
    console.log();
    console.log(chalk.green(`MicroVM '${name}' core sandbox is ready.`));
    console.log(`  Shell:       appliance vm shell${name === DEFAULT_VM_NAME ? '' : ` --name ${name}`}`);
    console.log(`  Cluster:     lazy (first appliance deploy, or appliance vm up --cluster)`);
    const noKey = whyNoKeyIsMade(name);
    if (noKey) console.log(chalk.yellow(noKey));
    return;
  }

  // Already before the boot, because the engine saves the first key of a VM too.
  checkVmLogins(name, readProfilesStrict(), 'Nothing was started or changed.');

  const profile = profileForVm(name);
  if (imageOverride) {
    console.log(
      chalk.yellow(
        '--image is no longer used: the api-server runs as a guest binary, not a container. ' +
          'Point APPLIANCE_API_SERVER_BINARY at a prebuilt linux binary to override it.'
      )
    );
  }

  // 1. Stage the api-server guest artifacts BEFORE the boot so the
  //    engine embeds them into the boot media. No docker anywhere.
  try {
    await ensureApiServerArtifacts({ allowUnsigned: opts.allowUnsigned });
  } catch (err) {
    console.error(chalk.red((err as Error).message));
    process.exit(1);
  }

  // 2. Boot + wait for the cluster and registry. Name the engine binary
  //    (path + build date) first: resolution prefers the installed
  //    ~/.appliance/bin copy over a repo build, and a silently-stale
  //    engine produces failures that look like guest bugs — make which
  //    engine booted this VM a printed fact, not archaeology.
  const engineBin = resolveVmBinary();
  if (engineBin) {
    let built = '';
    try {
      built = ` (built ${fs.statSync(engineBin).mtime.toISOString().slice(0, 10)})`;
    } catch {
      // best-effort — the path alone is still worth printing
    }
    console.log(chalk.dim(`engine: ${engineBin}${built}`));
  }
  let vm: VmRuntimeInfo;
  try {
    vm = await ensureVmRuntime(name, { timeout, resources });
  } catch (err) {
    console.error(chalk.red((err as Error).message));
    process.exit(1);
  }
  const ports = vm.ports;

  // 3. Wait for the guest api-server via its ingress route and adopt
  //    the VM's credential profile. Credentials are kept when they still
  //    authenticate (no-key-sprawl behavior), and else minted with the
  //    VM's bootstrap token.
  const seen = readVmLogins(name);
  checkVmLogins(name, seen.file, 'The VM runs, but its key was neither checked nor saved.');
  const apiServerUrl = apiServerUrlForHostPort(ports.hostPort);
  // Fast-pass against a T2 engine (which already gated `ready` on the
  // api-server's ingress route); the long cold budget stays for older
  // engines, whose first boot installs traefik inside this window.
  const engineReady = engineGuaranteedPlatformReady(name);
  console.log(chalk.cyan(engineReady ? '» confirming the in-VM api-server' : '» waiting for the in-VM api-server'));
  await waitForApiServerUrl(apiServerUrl, engineReady ? 60_000 : 600_000);
  const mint = () => mintVmKey(name, apiServerUrl, readVmBootstrapToken(name));
  const outcome = 'The VM runs, but no login was changed.';
  const makeActive = !opts.keepActive;
  const { mintedId, unsettled } = await renewVmLogins(name, apiServerUrl, seen, mint, { outcome, makeActive });
  for (const reason of unsettled) console.log(chalk.yellow(reason));
  console.log(
    mintedId
      ? `${chalk.green('✓')} api-server ready; credentials saved to profile ${chalk.bold(profile)}`
      : `${chalk.green('✓')} api-server reachable; profile ${chalk.bold(profile)} already authenticated`
  );

  // Version-skew preflight: compare the guest api-server's reported
  // version with this CLI's SDK. Purely advisory (a one-line warn with
  // the fix), and best-effort — an older guest binary without
  // cluster-info must never fail a successful bring-up.
  await warnOnServerVersionSkew(name, profile, apiServerUrl);

  // Publish the egress policy into the cluster now that the namespace
  // exists, so the api-server can confine workloads per policy. Best-
  // effort: a permissive default policy is a harmless no-op.
  runVm(['egress', 'sync', name]);

  console.log();
  console.log(chalk.green(`MicroVM runtime '${name}' is up.`));
  console.log(`  API server:  ${apiServerUrl}`);
  console.log(`  Ingress:     http://*.appliance.localhost:${ports.hostPort}`);
  console.log(`  Profile:     ${profile}`);
  if (opts.showDeployHint ?? true) {
    console.log(`  Deploy:      appliance deploy <project> <environment> --profile ${profile}`);
  }
  if (resources.dev) {
    const nameFlag = name === DEFAULT_VM_NAME ? '' : ` --name ${name}`;
    const workspace = resources.mount
      ? `/persist/workspace ← ${path.resolve(resources.mount)} (shared from the host)`
      : '/persist/workspace (persists across stop/up)';
    console.log(`  Workspace:   ${workspace}`);
    console.log(`  Shell:       appliance vm dev shell${nameFlag}`);
    console.log(chalk.dim('  (the dev toolchain finishes installing in the background on first boot)'));
  }
}

/** The key of a profile, which is left where it is. Undefined when
 *  none is saved; throws when there is one that the key store does not give. */
export function savedKey(profile: string): KeychainApiKey | undefined {
  const entry = readProfilesStrict().profiles[profile];
  if (!entry) return undefined;
  const key = resolveProfileSecret(profile, entry, { migrateCredentials: false });
  if (key.secret) return key;
  const { state } = probeProfileCredential(profile, entry);
  if (state === 'missing' || state === 'not-applicable') return undefined;
  throw new Error(
    `The key store of this computer did not give the key of profile '${profile}' (${state}). Unlock it, allow the access and run the command again.`
  );
}

/** What to run when the server in a VM and this CLI differ in version. A
 *  restart of the VM keeps the server it has, so an older server needs
 *  `vm update`. Undefined when they match or a build has no version. */
export function versionSkewWarning(name: string, serverVersion: string | undefined, cliVersion: string) {
  // Normalize the optional v-prefix (the SDK stamps "v1.x.y").
  const server = serverVersion?.replace(/^v/, '');
  const cli = cliVersion.replace(/^v/, '');
  // Unstamped dev builds ('0.0.0-…') can't be meaningfully compared.
  if (!server || server === cli || cli.startsWith('0.0.0') || server.startsWith('0.0.0')) return undefined;
  const cliIsOlder = cli.localeCompare(server, 'en', { numeric: true }) < 0;
  const nameFlag = name === DEFAULT_VM_NAME ? '' : ` --name ${vmNameArg(name)}`;
  const fix = cliIsOlder
    ? 'run `appliance upgrade` to see how to update this CLI.'
    : `run \`appliance vm update${nameFlag}\` to update the control plane.`;
  return `⚠ control plane is v${server} but this CLI is v${cli} — ${fix}`;
}

/** One-line advisory when the guest api-server's version ≠ this CLI's
 *  SDK version (they release in lockstep, so skew means the server in
 *  the VM lags the CLI, or vice versa).
 *  Best-effort: pre-cluster-info guests and transient errors warn
 *  nothing and never fail the bring-up. */
async function warnOnServerVersionSkew(name: string, profile: string, apiServerUrl: string): Promise<void> {
  try {
    const key = savedKey(profile);
    if (!key) return;
    const client = createApplianceClient({
      baseUrl: apiServerUrl,
      credentials: { keyId: key.keyId, secret: key.secret },
      product: 'cli',
    });
    const info = await client.getClusterInfo();
    if (!info.success) return;
    const warning = versionSkewWarning(name, info.data.serverVersion, SDK_VERSION);
    if (warning) console.log(chalk.yellow(warning));
  } catch {
    // advisory only
  }
}

async function waitForRegistry(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
      if (res.ok) return;
    } catch {
      // keep polling
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `in-VM registry not reachable at ${url} after ${Math.round(timeoutMs / 1000)}s.\n` +
          'The VM booted but its registry forward never came up. Inspect the boot log with `appliance vm console`, ' +
          'and run `appliance doctor` to confirm the host prerequisites (free ports, virtualization) are healthy.'
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

/** Whether double quotes keep a VM name as it is, in every shell. */
export function isPlainVmName(name: string): boolean {
  return /^[\w.][\w. -]*$/.test(name);
}

/** A VM name as part of a command to copy. */
export function vmNameArg(name: string): string {
  if (!isPlainVmName(name)) return '<name>';
  return name.includes(' ') ? `"${name}"` : name;
}

export function startCommand(name: string): string {
  return `appliance vm up --cluster --name ${vmNameArg(name)}`;
}

/** The engine makes a missing bootstrap token at every start, and puts the VM's
 *  clock right. */
export function restartAdvice(name: string): string {
  return (
    `Restart the VM, which keeps its apps and data: \`appliance vm stop --name ${vmNameArg(name)}\`, ` +
    `then \`${startCommand(name)}\`.`
  );
}

/** Make the first key of a VM. When its server has one already, this computer
 *  has lost it: say how to get it back. */
export async function mintVmKey(name: string, apiUrl: string, token: string): Promise<{ id: string; secret: string }> {
  const keyName = name === DEFAULT_VM_NAME ? 'Dev Machine' : `Dev Machine (${name})`;
  try {
    return await mintApiKey(apiUrl, token, keyName);
  } catch (cause) {
    if (!(cause instanceof ServerHasKeysError)) throw cause;
    throw new ServerHasKeysError(
      `The VM '${name}' has a key, but this computer has no working copy of it. ` +
        `Run \`appliance vm recover-key ${vmNameArg(name)}\` to get it back.`
    );
  }
}

/**
 * Bring the ONE local runtime (the default VM + its guest api-server)
 * up and adopt the `local` profile — the front door `appliance dev`
 * (and the `server start` shim) call. Thin alias over `runUp` so every
 * entry point shares the exact same bring-up.
 */
export async function ensureLocalRuntime(
  resources: { cpus?: number; memory?: number; dev?: boolean; docker?: boolean; mount?: string } = {}
): Promise<void> {
  await runUp(DEFAULT_VM_NAME, undefined, 900, resources, { showDeployHint: false, cluster: true });
}

/**
 * Read the VM's bootstrap token — generated once by the engine
 * (`appliance-vm up`) and persisted both host-side (here) and inside
 * the guest, where the api-server binary verifies create-key calls
 * against it.
 */
export function readVmBootstrapToken(name: string): string {
  const tokenPath = path.join(vmDir(name), 'bootstrap-token');
  try {
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    if (token) return token;
  } catch {
    // fall through to the error below
  }
  throw new Error(
    `no bootstrap token at ${tokenPath}. ${restartAdvice(name)} If that does not help, check \`appliance vm console --name ${vmNameArg(name)}\` for boot errors.`
  );
}
