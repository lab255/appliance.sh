import chalk from 'chalk';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import {
  PINNED_CATALOGUE_TRUST,
  type ApplianceV2,
  type ApplianceV2Service,
  type EntitlementGrant,
  type InstalledApp,
} from '@appliance.sh/sdk';
import {
  describeRuntimeApp,
  runtimeManifestRequestsEgress,
  runtimeUiPortName,
  waitForTcpPort,
  type RuntimeOpenDescriptor,
  PUBLISHER_OPTIONS,
} from './appliance-runtime-open.js';
import { appIn } from './utils/runtime-arguments.js';
import { runVm, vmBinary, vmDir } from './utils/microvm-up.js';
import { runVmCapture } from './utils/sandbox.js';
import { computeBundleDigest } from './utils/bundle-digest.js';
import { assertSamePublisher, keepsPermissions, replacedApp, type ReplacedApp } from './utils/app-publisher.js';
import { readBundleManifest, unpackBundle, verifyBundle, type VerifyBundleResult } from './utils/bundle-read.js';
import {
  controlsSummaryForManifest,
  currentWorkspaceTarget,
  findInstalledApp,
  installedTargetDirectory,
  listInstalledTargets,
  readInstalledApps,
  removeImmutableFile,
  resolveInstalledApp,
} from './utils/installed-apps.js';
import {
  assertIndexBinding,
  assertNotBlacklisted,
  BlacklistedBundleError,
  findLocalEvidence,
  loadBlacklist,
  markUnknownPublisherWarned,
  newerSavedBlacklist,
  promptForUnknownPublisher,
  readCachedIndex,
  runRuntimeInstallCommand,
  runRuntimeListCommand,
  runRuntimeUninstallCommand,
  unknownPublisherWarningDue,
} from './appliance-runtime-install.js';
import {
  answers,
  readOpenAnswer,
  writeNotGranted,
  writeOpenQuestion,
  type OpenAnswer,
  type OpenDetails,
  type OpenSubject,
} from './runtime-open-question.js';
import {
  readRuntimeRegistry,
  removeRuntimeRecord,
  runtimeRoot,
  updateRuntimeRecord,
  upsertRuntimeRecord,
  writeRuntimeRegistry,
  type RuntimeHostPort,
  type RuntimeRecord,
  type RuntimeState,
} from './utils/runtime-registry.js';
import { forgetOutdated, noteOutdated, readOutdated } from './utils/pool-restart.js';
import {
  applianceHome,
  assertManifestEntitled,
  latestEntitlement,
  readEntitlementStore,
  requestedGrantsForManifest,
  stampEntitlementUsage,
  UngrantedControlError,
} from './utils/entitlements.js';
import { askEngine, engineRuntimeStatusBackend, isWarmRuntimeState, runtimePsRows } from './utils/runtime-reconcile.js';
import { unlessLocked, withInstallLock } from './utils/install-lock.js';
import { decideRuntimeWslEgress, runtimeEgressCapability } from './utils/runtime-wsl-egress.js';

export { WSL_COOPERATIVE_WARNING } from './utils/settings.js';
export { decideRuntimeWslEgress } from './utils/runtime-wsl-egress.js';

export const RUNTIME_POOL_VM = 'appliance-runtime';

interface RuntimePlanBase {
  appId: string;
  version: string;
  principalIp: string;
  uid: number;
  share: { tag: string; hostPath: string; readOnly: true };
  ports: Array<RuntimeHostPort & { relay: number; target: string }>;
  resources: { cpus: number; memoryMib: number; diskGib: number; pids: number };
}

type RuntimeHealth =
  | {
      type: 'http';
      port: number;
      path: string;
      intervalSeconds: number;
      timeoutSeconds: number;
      failureThreshold: number;
    }
  | {
      type: 'tcp';
      port: number;
      intervalSeconds: number;
      timeoutSeconds: number;
      failureThreshold: number;
    }
  | {
      type: 'exec';
      command: string[];
      intervalSeconds: number;
      timeoutSeconds: number;
      failureThreshold: number;
    };

type RuntimeLeafWorkload =
  | { kind: 'container'; imagePath: string; env: Record<string, string> }
  | {
      kind: 'binary';
      target: {
        path: string;
        entrypoint: string;
        args: string[];
        env: Record<string, string>;
        cwd: string;
      };
    };

export type RuntimeServicePlan = RuntimeLeafWorkload & {
  name: string;
  path: string[];
  isolation: 'shared' | 'vm';
  dependsOn: string[];
  required: boolean;
  health?: RuntimeHealth;
  restart: { policy: 'never' | 'on-failure' | 'always'; maxAttempts: number; backoffSeconds: number };
  ports: Array<{ name: string; guest: number; protocol: 'tcp' | 'udp'; primary: boolean }>;
  resources: { cpus: number; memoryMib: number; diskGib: number; pids: number };
  mounts?: RuntimeVolume[];
};

/** Storage of the app's own, kept in the VM between runs. Named as the
 *  user approved it: `data`, or `<service>.data` in a compound app. */
export interface RuntimeVolume {
  name: string;
  guest: string;
  readOnly: boolean;
}

export type RuntimePlan = RuntimePlanBase & { mounts?: RuntimeVolume[] } & (
    | RuntimeLeafWorkload
    | { kind: 'compound'; services: RuntimeServicePlan[] }
  );

export type LoadedRuntimeBundle = VerifyBundleResult;

export interface EffectiveRuntimePolicy {
  version: 1;
  app: string;
  vm: string;
  principal: string;
  source: string;
  policy: { default: 'deny'; allow: string[]; deny: []; mitm: false };
  allowPorts: Record<string, number[]>;
}

export function manifestToRuntimePolicy(
  manifest: ApplianceV2,
  principalIp: string,
  effectiveGrants?: EntitlementGrant[]
): EffectiveRuntimePolicy {
  const allowed = new Map<string, Set<number>>();
  const rules = effectiveGrants
    ? effectiveGrants.flatMap((grant) => (grant.control === 'egress-host' ? [grant.value] : []))
    : (manifest.network?.egress ?? []);
  for (const rule of rules) {
    const host = rule.host.startsWith('*.') ? rule.host.slice(2) : rule.host;
    const ports = allowed.get(host) ?? new Set<number>();
    for (const port of rule.ports) ports.add(port);
    allowed.set(host, ports);
  }
  const allow = [...allowed.keys()].sort();
  return {
    version: 1,
    app: manifest.name,
    vm: RUNTIME_POOL_VM,
    principal: manifest.name,
    source: principalIp,
    policy: { default: 'deny', allow, deny: [], mitm: false },
    allowPorts: Object.fromEntries(allow.map((host) => [host, [...(allowed.get(host) ?? [])].sort((a, b) => a - b)])),
  };
}

export function manifestToRuntimePlan(
  manifest: ApplianceV2,
  installDir: string,
  principalIp: string,
  uid: number,
  hostPorts: RuntimeHostPort[],
  runtimeArch: NodeJS.Architecture = process.arch,
  effectiveGrants?: EntitlementGrant[]
): RuntimePlan {
  const platform = runtimeLinuxPlatform(runtimeArch);
  const storageFor = (mounts: ApplianceV2['mounts'], prefix: string): { mounts?: RuntimeVolume[] } => {
    const volumes = (mounts ?? [])
      .filter((mount) => mount.source === 'volume')
      .map(({ name, guest, readOnly }) => ({ name: `${prefix}${name}`, guest, readOnly }))
      .filter(({ name }) => !effectiveGrants || effectiveGrants.some((grant) => grant.id === `mount:${name}`));
    return volumes.length ? { mounts: volumes } : {};
  };
  const workloadFor = (
    service: Exclude<ApplianceV2, { type: 'compound' }> | Exclude<ApplianceV2Service, { type: 'compound' }>,
    env: Record<string, string>
  ): RuntimeLeafWorkload =>
    service.type === 'container'
      ? (() => {
          const image = service.payload.images[platform];
          if (!image) throw missingRuntimeTarget(manifest.name, platform, 'images');
          return { kind: 'container' as const, imagePath: image.path, env };
        })()
      : (() => {
          const target = service.payload.targets[platform];
          if (!target)
            throw missingRuntimeTarget(
              manifest.name,
              platform,
              'targets',
              service.native?.macos ? ' macOS native targets are out of scope.' : ''
            );
          return {
            kind: 'binary' as const,
            target: {
              path: target.root,
              entrypoint: target.entrypoint,
              args: target.args,
              env,
              cwd: '.',
            },
          };
        })();
  let workload: RuntimeLeafWorkload | { kind: 'compound'; services: RuntimeServicePlan[] };
  let requested: { cpus?: number; memoryMib?: number; diskGib?: number };
  let published: Array<{ name: string; guest: number; protocol: 'tcp' | 'udp' }>;
  if (manifest.type === 'compound') {
    const leaves = compoundLeaves(manifest);
    const leafEgress = leaves.find(({ service }) => service.network?.egress !== undefined);
    if (leafEgress) {
      throw new Error(
        'compound apps declare network.egress at the root (shared principal); ' +
          `move ${leafEgress.path.join('.')}.network.egress to the top level`
      );
    }
    const isolated = leaves.find(({ isolation }) => isolation === 'vm');
    if (isolated) throw new Error(`service '${isolated.name}' requests isolation: vm, which is not yet supported`);
    const services = leaves.map(({ name, path: servicePath, service }) => {
      const ports = service.ports ?? [];
      const healthConfig = service.health;
      const health =
        healthConfig?.type === 'http' || healthConfig?.type === 'tcp'
          ? {
              ...healthConfig,
              port: ports.find((port) => port.name === healthConfig.port)?.guest ?? 0,
            }
          : healthConfig;
      const serviceResources = service.resources ?? {};
      return {
        name,
        path: servicePath,
        isolation: 'shared',
        dependsOn: [...service.dependsOn],
        required: service.required,
        health,
        restart: service.restart,
        ports: ports.map((port) => ({
          name: port.name,
          guest: port.guest,
          protocol: port.protocol,
          primary: port.primary ?? false,
        })),
        resources: {
          cpus: serviceResources.cpus ?? 1,
          memoryMib: serviceResources.memoryMib ?? 512,
          diskGib: serviceResources.diskGib ?? 2,
          pids: 256,
        },
        ...storageFor(service.mounts, `${servicePath.join('.')}.`),
        ...workloadFor(service, { ...service.env, ...publicUrls(hostPorts, manifest.ui) }),
      } satisfies RuntimeServicePlan;
    });
    workload = { kind: 'compound', services };
    requested = {
      cpus: services.reduce((sum, service) => sum + service.resources.cpus, 0),
      memoryMib: services.reduce((sum, service) => sum + service.resources.memoryMib, 0),
      diskGib: services.reduce((sum, service) => sum + service.resources.diskGib, 0),
    };
    published = leaves.flatMap(({ name, service }) =>
      (service.ports ?? [])
        .filter((port) => port.expose === 'host' && port.primary)
        .map((port) => ({ ...port, name: `${name}.${port.name}` }))
    );
  } else {
    workload = workloadFor(manifest, { ...manifest.env, ...publicUrls(hostPorts, manifest.ui) });
    requested = manifest.resources ?? {};
    published = (manifest.ports ?? []).filter((port) => port.expose === 'host');
  }
  if (published.some((port) => port.protocol !== 'tcp')) throw new Error('UDP published ports are not yet supported');
  if (published.length > 16) throw new Error('runtime apps may publish at most 16 ports');
  if (hostPorts.length !== published.length) throw new Error('host port allocation does not match manifest');
  const shareTag = `ap-${createHash('sha256').update(`${manifest.name}/payload`).digest('hex').slice(0, 32)}`;
  return {
    appId: manifest.name,
    version: manifest.version,
    principalIp,
    uid,
    share: { tag: shareTag, hostPath: installDir, readOnly: true },
    ...(manifest.type === 'compound' ? {} : storageFor(manifest.mounts, '')),
    ...workload,
    ports: published.map((port, index) => ({
      ...hostPorts[index],
      relay: 22000 + (uid - 20000) * 16 + index,
      target: principalIp,
    })),
    resources: {
      cpus: requested.cpus ?? 1,
      memoryMib: requested.memoryMib ?? 512,
      diskGib: requested.diskGib ?? 2,
      pids: workload.kind === 'compound' ? workload.services.length * 256 : 256,
    },
  };
}

/** Where people reach the app: its host ports are chosen at install, and
 *  apps need their own address for links in emails, sign-in callbacks and
 *  the like. `APPLIANCE_PUBLIC_<SERVICE>_URL` for each published service of
 *  a compound app, and `APPLIANCE_PUBLIC_URL` for the one it opens on. */
function publicUrls(hostPorts: RuntimeHostPort[], ui: ApplianceV2['ui']): Record<string, string> {
  const urls: Record<string, string> = {};
  const opens = ui?.type === 'web' ? [ui.service, ui.port].filter(Boolean).join('.') : undefined;
  for (const { name, host } of hostPorts) {
    const url = `http://127.0.0.1:${host}`;
    const [service, port] = name.split('.');
    if (port) urls[`APPLIANCE_PUBLIC_${service!.toUpperCase().replace(/-/g, '_')}_URL`] = url;
    if (name === opens || hostPorts.length === 1) urls.APPLIANCE_PUBLIC_URL = url;
  }
  return urls;
}

/** A declared mount the app will run without, said before it starts: what
 *  it writes there is lost when it stops. */
export function unattachedMountWarnings(manifest: ApplianceV2, effectiveGrants: EntitlementGrant[]): string[] {
  const granted = new Set(effectiveGrants.map((grant) => grant.id));
  return requestedGrantsForManifest(manifest).flatMap((grant) => {
    if (grant.control !== 'mount') return [];
    const { name, source, guest } = grant.value;
    if (source === 'host') {
      return [
        `${manifest.name} asks for a folder from this computer at ${guest} ('${name}'). ` +
          'Appliance cannot share one with an app yet, so it starts without it.',
      ];
    }
    if (granted.has(grant.id)) return [];
    return [
      `Storage '${name}' is not approved for ${manifest.name}, so what it saves in ${guest} is lost when it stops.`,
    ];
  });
}

function compoundLeaves(manifest: Extract<ApplianceV2, { type: 'compound' }>): Array<{
  name: string;
  path: string[];
  isolation: 'shared' | 'vm';
  service: Exclude<ApplianceV2Service, { type: 'compound' }>;
}> {
  const leaves: Array<{
    name: string;
    path: string[];
    isolation: 'shared' | 'vm';
    service: Exclude<ApplianceV2Service, { type: 'compound' }>;
  }> = [];
  for (const [name, service] of Object.entries(manifest.services)) {
    const isolation = service.isolation ?? 'shared';
    if (service.type === 'compound') {
      for (const [childName, child] of Object.entries(service.services)) {
        if (child.type === 'compound')
          throw new Error(`service containment exceeds depth two at '${name}/${childName}'`);
        leaves.push({ name: childName, path: [name, childName], isolation, service: child });
      }
    } else {
      leaves.push({ name, path: [name], isolation, service });
    }
  }
  return leaves.sort((a, b) => a.name.localeCompare(b.name));
}

function runtimeLinuxPlatform(arch: NodeJS.Architecture): 'linux/amd64' | 'linux/arm64' {
  if (arch === 'arm64') return 'linux/arm64';
  if (arch === 'x64') return 'linux/amd64';
  throw new Error(
    `host architecture '${arch}' is not supported by the Linux Runtime VM; build on an amd64 or arm64 host`
  );
}

function missingRuntimeTarget(
  appName: string,
  platform: 'linux/amd64' | 'linux/arm64',
  branch: 'images' | 'targets',
  suffix = ''
): Error {
  return new Error(
    `bundle '${appName}' has no payload for host runtime platform ${platform}; ` +
      `add payload.${branch}["${platform}"] and repackage.${suffix}`
  );
}

export async function runRuntimeCommand(verb: string, args: string[]): Promise<void> {
  switch (verb) {
    case 'install':
      await runRuntimeInstallCommand(args);
      return;
    case 'uninstall':
      await runRuntimeUninstallCommand(args, stopRegistered, removeEffectiveRuntimePolicy, deleteRuntimeData);
      return;
    case 'list':
      runRuntimeListCommand(args);
      return;
    case 'entitlements': {
      const { runRuntimeEntitlementsCommand } = await import('./appliance-runtime-entitlements.js');
      await runRuntimeEntitlementsCommand(args, rewriteEffectivePolicyAfterRevocation);
      return;
    }
    case 'run':
      if (args.includes('--help') || args.includes('-h')) printRunHelp();
      else await runtimeRun(args);
      return;
    case 'ps':
      runtimePs(args);
      return;
    case 'stop':
      await runtimeStop(args);
      return;
    case 'logs':
      await runtimeLogs(args);
      return;
    default: {
      const { runRuntimeStub } = await import('./appliance-runtime-stub.js');
      runRuntimeStub(
        verb,
        args.some((arg) => arg === '--help' || arg === '-h')
      );
    }
  }
}

function printRunHelp(): void {
  console.log('Usage: appliance runtime run <path-to-app.appliance.zip>');
  console.log(
    'Runs one container, binary, or compound bundle in the pooled appliance-runtime VM; Ctrl-C stops the app.'
  );
  console.log('The argument may also be an installed app name; use --accept-unknown-publisher for headless opens.');
  console.log('For other programs:');
  console.log('  --json-question  write the question about an unknown publisher as JSON to standard output');
  console.log('                   or, if the app needs something that is not allowed, what that is:');
  console.log('                   {"error":{"code":"not-granted","grant":{"id","control","value"}}}');
  console.log('  --answer-stdin   read the answer to it, written exactly like this, with true for 30 days:');
  console.log('                   {"subject":<as in the question>,"remember":false}');
}

/** What does not change with what is installed or what runs, so it is read before the lock is taken. */
interface Evidence {
  now: Date;
  index: Awaited<ReturnType<typeof readCachedIndex>>;
  blacklist: Awaited<ReturnType<typeof loadBlacklist>>;
}

interface OpeningRequest {
  args: string[];
  target: string;
  /** Null: `source` is a file that was named. */
  installed: InstalledApp | null;
  source: string;
  /** Also if it is the file of an installed app that was named. */
  copies: Copies | null;
  /** Nothing was installed or started since the command began. */
  isAsSeen: (appId: string) => boolean;
  /** To the question about an unknown publisher. */
  answer?: OpenAnswer;
  /** Its page is to be shown, so it has to have one. */
  needsPage: boolean;
}

interface OpenQuestion {
  subject: OpenSubject;
  shown: OpenDetails;
}

/** What runs under the ID of an app. Only one can, whichever workspace it was started in. */
interface RunningCopy {
  record: RuntimeRecord;
  /** It was started in this workspace, so opening an app here may stop it. */
  isHere: boolean;
  /** Undefined: it cannot be told any more. */
  digest?: string;
  publisherKeyId?: string;
  /** It counts as running because it was noted so. The engine did not say. */
  isUnsure: boolean;
}

/** Both copies of an app that everything is decided about. */
interface Copies {
  appId: string;
  target: string;
  installed: InstalledApp | null;
  record: RuntimeRecord | null;
  running: RunningCopy | null;
}
interface CopiesSeen {
  apps: InstalledApp[];
  records: RuntimeRecord[];
}

/**
 * All that has to hold before an app is started, and before one that already runs
 * is shown. Nothing else decides about either. What runs although it is blocked,
 * or whose installed copy is not what was installed, is stopped.
 */
function checkBeforeOpening(
  { args, target, installed, source, needsPage, ...request }: OpeningRequest,
  { now, index, blacklist }: Evidence
):
  | { question: OpenQuestion }
  | { opened: VerifiedRuntimeOpenCopy; copies: Copies; effectiveGrants: EntitlementGrant[] } {
  // Also from an old list, as for an install: the id is a hash of the key.
  const publisherKeyFor = (keyId: string) =>
    index?.payload.entries.find((entry) => entry.publisher.keyId === keyId)?.publisher.publicKey;
  let opened: VerifiedRuntimeOpenCopy;
  try {
    opened = stageAndVerifyRuntimeOpenCopy(source, request.copies?.installed?.digest, undefined, publisherKeyFor);
  } catch (cause) {
    if (!request.copies?.running?.isHere || !isAboutTheBytes(cause)) throw cause;
    throw new Error(`${(cause as Error).message}\n${tellTakeDown(request.copies).said}`);
  }
  let isKept = false;
  try {
    const { loaded, bundlePath } = opened;
    const { name: appId, version, publisher } = loaded.manifest;
    const copies = request.copies ?? copiesOnceKnown(appId, target);
    const isOneOfThem = [copies.installed?.digest, copies.running?.digest].includes(loaded.digest);
    const running = request.copies || isOneOfThem ? copies.running : null;
    const refusal = blacklist && refusalIn(blacklist, appId, version, loaded.digest, publisher.keyId);
    // What runs can be an earlier version, with an entry of its own or none.
    const wrong = running && whatIsWrongWith(running, blacklist);
    const stopped = running?.isHere && wrong ? tellTakeDown(copies) : null;
    if (refusal) {
      const which = running && `'${nameOf(copies)}' ${running.record.version}, which runs`;
      const runsOn = running && !running.isHere ? `${which} in another workspace, was not stopped.` : '';
      const isFine = running && !wrong ? `${which}, is not blocked.` : '';
      throw new Error([refusal.message, stopped?.said ?? (runsOn || isFine)].filter(Boolean).join('\n'));
    }
    if (stopped) {
      const why = `'${nameOf(copies)}' ${running!.record.version}, which ran until now, ${wrong}.`;
      if (!stopped.isDown) throw new Error(`${why}\n${stopped.said}`);
      console.error(chalk.yellow(`${why} ${stopped.said}`));
      copies.running = null;
    }
    // The same rules as for an install.
    const publisherRule = { root: runtimeRoot(), outcome: 'It was not started.', resolvePublicKey: publisherKeyFor };
    if (!installed) assertSamePublisher(loaded, publisherRule);
    const keeps = Boolean(installed) || keepsPermissions(loaded, publisherRule);
    if (needsPage && !runtimeUiPortName(loaded.manifest)) {
      throw new Error(
        `'${installed?.name ?? appId}' has no web UI. View its logs with: appliance runtime logs ${appId}`
      );
    }

    const evidence = findLocalEvidence(index, bundlePath);
    // The index moves on after an install: every renewal raises its generation,
    // and an app can leave it. Without evidence today the publisher is unknown,
    // which is a warning. An entry for these bytes that contradicts them is
    // refused, also a paid one, which is left out of the evidence above.
    if (installed?.verification.indexBound && index && !index.stale) {
      for (const entry of index.payload.entries) {
        if (entry.appId !== appId || entry.bundle.digest !== loaded.digest) continue;
        assertIndexBinding(entry, loaded.digest, loaded.manifest);
      }
    }

    const knownPublisher = Boolean(
      evidence && evidence.entry.publisher.tier !== 'unknown' && loaded.signature?.valid === true
    );
    // With no key to check the signature against, what the install found still
    // holds: the digest was compared above, so these are the same bytes.
    const signatureHolds =
      loaded.signature &&
      (loaded.signature.valid ||
        (installed?.verification.signature === 'valid' && !publisherKeyFor(loaded.signature.keyId)));
    const signature = loaded.signature ? (signatureHolds ? 'valid' : 'invalid') : 'unsigned';
    const warningDue =
      !knownPublisher &&
      (!installed ||
        // Whoever vouched for the publisher at install does not do so now.
        unknownPublisherWarningDue({ ...installed, publisher: { ...installed.publisher, tier: 'unknown' } }, now) ||
        installed.verification.signature !== signature);
    if (warningDue) {
      const shared = installed || !keeps ? null : sharesDataOf(loaded, target);
      const subject: OpenSubject = {
        target,
        appId,
        name: evidence?.entry.name ?? installed?.name ?? appId,
        version,
        digest: loaded.digest,
        publisher: publisher.name,
        publisherKeyId: publisher.keyId ?? null,
        signature,
        running: copies.running && (copies.running.digest ?? 'unknown'),
        ...(shared && { sharesDataDigest: shared.digest }),
      };
      const shown = {
        license: loaded.manifest.license,
        source: installed?.source ?? 'file',
        controlsSummary: controlsSummaryForManifest(loaded.manifest),
        ...(shared && { sharesDataOf: shared }),
      };
      // An answer is about what its question was about. The options are about
      // whatever was there when the command began.
      const answer = request.answer && answers(request.answer, subject) ? request.answer : undefined;
      const option = (name: string) => !request.answer && args.includes(name) && request.isAsSeen(appId);
      const forThirtyDays = answer?.remember ?? option('--remember-unknown-publisher');
      if (!answer && !forThirtyDays && !option('--accept-unknown-publisher')) return { question: { subject, shown } };
      // Only who asks for it is not asked again for 30 days.
      if (installed && forThirtyDays) markUnknownPublisherWarned(installed, target);
    }

    const wslDecision = decideRuntimeWslEgress(
      appId,
      runtimeEgressCapability(),
      runtimeManifestRequestsEgress(loaded.manifest)
    );
    if (wslDecision.action === 'refuse') throw new Error(wslDecision.message);
    if (wslDecision.warning) console.error(chalk.yellow(wslDecision.warning));
    if (wslDecision.firstRunNotice && !readRuntimeRegistry().some((entry) => entry.appId === appId)) {
      console.error(chalk.yellow(wslDecision.firstRunNotice));
    }
    let effectiveGrants: EntitlementGrant[];
    try {
      effectiveGrants = assertRuntimeRunEntitled(loaded.manifest, applianceHome(), keeps);
    } catch (cause) {
      if (!installed && cause instanceof UngrantedControlError)
        cause.message += '\nInstall it first, which asks for what it needs: appliance runtime install <file>';
      throw cause;
    }
    isKept = true;
    return { opened, copies, effectiveGrants };
  } finally {
    if (!isKept) removeImmutableFile(opened.bundlePath);
  }
}

/**
 * What an app may mount is kept under its name, so a file with that name finds
 * the same. What was allowed is not looked up here: that needs the device key,
 * and a problem with it must not take the place of the question.
 */
function sharesDataOf(loaded: VerifyBundleResult, target: string): ReplacedApp | null {
  const usesData = requestedGrantsForManifest(loaded.manifest).some(({ control }) => control === 'mount');
  return usesData ? replacedApp(loaded, target, runtimeRoot()) : null;
}

/** Not that they could not be read or copied now, for example because the disk is full. */
function isAboutTheBytes(cause: unknown): boolean {
  const { syscall, code, path: file } = cause as NodeJS.ErrnoException;
  return !syscall || (code === 'ENOENT' && Boolean(file?.endsWith('.appliance.zip')));
}

function refusalIn(...check: Parameters<typeof assertNotBlacklisted>): BlacklistedBundleError | null {
  try {
    assertNotBlacklisted(...check);
    return null;
  } catch (cause) {
    if (cause instanceof BlacklistedBundleError) return cause;
    throw cause;
  }
}

function copiesOf(appId: string, target: string): Copies {
  const record = findRecord(appId);
  const state = record ? askEngine(record) : 'down';
  // The engine cannot always be asked.
  const isUnsure = state === 'unknown' && isWarmRuntimeState(record!.state);
  const running = record && (state === 'up' || isUnsure) ? { ...describeRunning(record, target), isUnsure } : null;
  return { appId, target, installed: findIn(lookAt(target).apps, appId), record, running };
}

/** A VM that is still starting does not say what runs in it. So this waits until it is up. */
function copiesOnceKnown(appId: string, target: string): Copies {
  const copies = copiesOf(appId, target);
  if (!copies.running?.isUnsure) return copies;
  bringUpPool();
  return copiesOf(appId, target);
}

const notKnown = (copies: Copies) =>
  `It is not known whether '${nameOf(copies)}' runs, because ${RUNTIME_POOL_VM} does not answer. ` +
  `It was not started a second time. Try again, or stop it first: appliance runtime stop ${copies.appId}`;

const lookAt = (target: string): CopiesSeen => ({
  apps: readInstalledApps(target, runtimeRoot()),
  records: readRuntimeRegistry(),
});
const findIn = <T extends { appId: string }>(all: T[], appId: string): T | null =>
  all.find((one) => one.appId === appId) ?? null;
/** Tells one installed copy from another, and one start from another. */
function startOf({ apps, records }: CopiesSeen, appId: string): string {
  const record = findIn(records, appId);
  return [findIn(apps, appId)?.digest, record?.startedAt, record?.version].join();
}

function findRecord(appId: string): RuntimeRecord | null {
  return findIn(readRuntimeRegistry(), appId);
}
function nameOf({ installed, appId }: Copies): string {
  return installed?.name ?? appId;
}

/** One with a name that can't be that of a folder goes by both names. */
const isSameWorkspace = (one: string, other: string) =>
  installedTargetDirectory(one) === installedTargetDirectory(other);

/** What was noted when it was started counts. Only an earlier version did not note it. */
function describeRunning(record: RuntimeRecord, target: string): Omit<RunningCopy, 'isUnsure'> {
  const { startedFrom, installDir, signatureKeyId } = record;
  if (startedFrom) return { record, isHere: isSameWorkspace(startedFrom.target, target), ...startedFrom };
  const read = (name: string) => {
    try {
      return fs.readFileSync(path.join(installDir, name), 'utf8').trim();
    } catch {
      return '';
    }
  };
  let publisherKeyId = signatureKeyId;
  try {
    publisherKeyId = (JSON.parse(read('appliance.json')) as ApplianceV2).publisher?.keyId ?? publisherKeyId;
  } catch {
    // What the registry has is left.
  }
  const digest = read('digest');
  // Nor the workspace. It is this one if no other has the app.
  const here = path.basename(installedTargetDirectory(target));
  const isHere = !listInstalledTargets(runtimeRoot()).some(
    (other) => other.target !== here && findIn(other.apps, record.appId)
  );
  return { record, isHere, digest: /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : undefined, publisherKeyId };
}

function whatIsWrongWith(
  { record, digest, publisherKeyId }: RunningCopy,
  blacklist: Awaited<ReturnType<typeof loadBlacklist>>
): string | null {
  if (!digest) return 'could not be checked';
  const refusal = blacklist && refusalIn(blacklist, record.appId, record.version, digest, publisherKeyId);
  return refusal && `is blocked (${refusal.reason})`;
}

/** With what another command has saved since it was checked. Nothing is downloaded. */
async function blockedSince(
  blacklist: Evidence['blacklist'],
  { manifest, digest }: LoadedRuntimeBundle
): Promise<BlacklistedBundleError | null> {
  const newest = await newerSavedBlacklist(blacklist, PINNED_CATALOGUE_TRUST, runtimeRoot());
  return newest && refusalIn(newest, manifest.name, manifest.version, digest, manifest.publisher.keyId);
}

/** Stops what runs as `runtime stop` does, and says how that went. Its data stays. */
function tellTakeDown(copies: Copies): { isDown: boolean; said: string } {
  const state = takeDown(copies.running!.record);
  return state === 'down'
    ? { isDown: true, said: `'${nameOf(copies)}' was running and has been stopped because of this. Its data was kept.` }
    : { isDown: false, said: `'${nameOf(copies)}' ${notStopped(state, copies.appId)}` };
}

function notStopped(state: 'up' | 'unknown', appId: string): string {
  const now = state === 'up' ? 'is still running' : 'may still be running';
  return `${now}: it could not be stopped. To try again: appliance runtime stop ${appId}`;
}

function takeDown(record: RuntimeRecord): ReturnType<typeof askEngine> {
  const { state: said } = vmJson(['runtime', 'stop', record.poolVm, record.appId]);
  // An engine that failed reads as if the app were gone. So ask whether it is.
  const state = askEngine(record);
  const isDown = state === 'down' || (state === 'unknown' && said === 'stopped');
  if (isDown) removeRuntimeRecord(record.appId);
  return isDown ? 'down' : state;
}

export interface OpenedRuntimeApp {
  /** Warm: it was running already. */
  kind: 'warm' | 'cold';
  descriptor: RuntimeOpenDescriptor;
}

/** Shows an installed app: starts it, or restarts it if what runs is not what is installed. */
export async function openInstalledRuntimeApp(
  app: string,
  target: string,
  options: string[]
): Promise<OpenedRuntimeApp> {
  return (await runtimeRun([app, '--target', target, '--detach', ...options], true))!;
}

/** `opening`: its page is to be shown, and it may run already. */
async function runtimeRun(args: string[], opening = false): Promise<OpenedRuntimeApp | null> {
  const input = clearly(() =>
    appIn(args, { flags: [...PUBLISHER_OPTIONS, '--detach', '--json'], values: ['--target'] })
  );
  if (!input) fail('Usage: appliance runtime run <path-to-app.appliance.zip>', 2);
  if (/^https?:\/\//.test(input))
    fail(
      '`appliance runtime run` starts an installed app or a file, not a URL.\n' +
        `Next: appliance runtime install ${input}\nThen start it with \`appliance runtime open\` and its name.`,
      2
    );
  const target = workspaceToRunIn(input, optionValue(args, '--target'));
  let outcome: Awaited<ReturnType<typeof startInLock>>;
  showsProgress = !args.includes('--json-question');
  try {
    let answer = args.includes('--answer-stdin') ? await readOpenAnswer() : undefined;
    const seen = lookAt(target);
    for (;;) {
      const now = new Date();
      const evidence = {
        now,
        index: await readCachedIndex(PINNED_CATALOGUE_TRUST, now, runtimeRoot()),
        blacklist: await loadBlacklist({
          fetcher: fetch,
          policy: PINNED_CATALOGUE_TRUST,
          now,
          root: runtimeRoot(),
          networkInstall: false,
          preOpen: true,
        }),
      };
      outcome = await withInstallLock(applianceHome(), `starting ${input}`, async () => {
        const blacklist = await newerSavedBlacklist(evidence.blacklist, PINNED_CATALOGUE_TRUST, runtimeRoot());
        return startInLock({ args, input, target, seen, answer, opening }, { ...evidence, blacklist });
      });
      if (!('question' in outcome)) break;
      // Others can go on while a person thinks about it.
      const { subject, shown } = outcome.question;
      if (!(await promptForUnknownPublisher({ ...subject, ...shown }, 'open'))) {
        if (args.includes('--json-question')) await writeOpenQuestion(subject, shown);
        throw new Error('Unknown Publisher acknowledgement required; pass --accept-unknown-publisher for this run');
      }
      answer = { subject: { ...subject }, remember: false };
    }
  } catch (error) {
    if (error instanceof UngrantedControlError && args.includes('--json-question')) await writeNotGranted(error.grant);
    fail(error instanceof Error ? error.message : String(error), error instanceof StartError ? 1 : 2);
  }
  const { record, copies, kind, installed, loaded, blacklist } = outcome;
  const { appId } = copies;
  let descriptor: RuntimeOpenDescriptor | null = null;
  if (opening) {
    descriptor = describeRuntimeApp(appId, target, { installed: installed!, record, manifest: loaded.manifest });
    if (!descriptor.url || descriptor.hostPort == null) {
      throw new Error(`'${descriptor.name}' did not publish its manifest UI port`);
    }
    await waitForTcpPort(descriptor.hostPort, 15_000).catch((error: Error) => {
      throw kind === 'warm' && copies.running?.isUnsure ? new Error(notKnown(copies)) : error;
    });
    // The lock was free meanwhile, and the app can also have ended by itself.
    const present = lookAt(target);
    const shown = { apps: installed ? [installed] : [], records: [record] };
    if (!copiesOf(appId, target).running || startOf(present, appId) !== startOf(shown, appId)) {
      fail(`'${nameOf(copies)}' was stopped or replaced, or has ended, while it was being opened. Try again.`, 1);
    }
  }
  const refusal = await blockedSince(blacklist, loaded);
  if (refusal) {
    const said = await withInstallLock(applianceHome(), `stopping ${appId}`, async () => {
      const present = copiesOf(appId, target);
      const isSame = present.running?.isHere && present.running.record.startedAt === record.startedAt;
      return isSame ? tellTakeDown(present).said : '';
    }).catch((error: Error) => error.message);
    fail([refusal.message, said].filter(Boolean).join('\n'), 2);
  }
  if (descriptor) return { kind, descriptor };
  await followRun(args, record);
  return null;
}

/** Without a workspace, an installed app is the same one whichever machine is active. A file runs in the current one. */
function workspaceToRunIn(input: string, explicit?: string): string {
  const isFile = fs.statSync(path.resolve(input), { throwIfNoEntry: false })?.isFile();
  return clearly(() => (!explicit && !isFile && findInstalledApp(input)?.target) || currentWorkspaceTarget(explicit));
}

/** Ends here, before anything is started, for a command that does not say clearly what it is about. */
function clearly<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), 2);
  }
}

/** It could not be started, or what runs could not be stopped for it. */
class StartError extends Error {}

async function startInLock(
  {
    input,
    opening,
    seen,
    ...request
  }: Pick<OpeningRequest, 'args' | 'target' | 'answer'> & { input: string; opening: boolean; seen: CopiesSeen },
  evidence: Evidence
): Promise<
  | { question: OpenQuestion }
  | {
      kind: OpenedRuntimeApp['kind'];
      record: RuntimeRecord;
      copies: Copies;
      installed: InstalledApp | null;
      loaded: LoadedRuntimeBundle;
      blacklist: Evidence['blacklist'];
    }
> {
  const { target } = request;
  const present = lookAt(target);
  const inputPath = path.resolve(input);
  const inputIsFile = !opening && fs.existsSync(inputPath) && fs.statSync(inputPath).isFile();
  const installed = inputIsFile ? null : resolveInstalledApp(input, target);
  if (opening && !installed) throw new Error(`installed app '${input}' was not found in workspace '${target}'`);
  const originalBundlePath = installed?.bundlePath ?? inputPath;
  const isInput = ({ bundlePath: file }: InstalledApp) =>
    fs.existsSync(file) && fs.realpathSync(file) === fs.realpathSync(inputPath);
  const named = inputIsFile ? present.apps.find(isInput) : installed;
  const checked = checkBeforeOpening(
    {
      ...request,
      installed,
      source: originalBundlePath,
      copies: named ? copiesOnceKnown(named.appId, target) : null,
      isAsSeen: (appId) => startOf(seen, appId) === startOf(present, appId),
      needsPage: opening,
    },
    evidence
  );
  if ('question' in checked) return checked;
  const { copies, effectiveGrants } = checked;
  const { bundlePath, loaded } = checked.opened;
  const { blacklist } = evidence;
  let installDir: string;
  let staged: string | null = null;
  let principalIp: string;
  let uid: number;
  let hostPorts: RuntimeHostPort[];
  let plan: RuntimePlan;
  // Also when the process ends in here.
  const removeCopy = () => {
    removeImmutableFile(bundlePath);
    if (staged) fs.rmSync(staged, { recursive: true, force: true });
  };
  process.once('exit', removeCopy);
  try {
    const { running, record: before } = copies;
    if (opening && running) {
      if (running.digest === loaded.digest) {
        return { kind: 'warm', record: running.record, copies, installed, loaded, blacklist };
      }
      if (!running.isHere) {
        const { version, poolVm } = running.record;
        throw new Error(
          `'${nameOf(copies)}' ${version} runs in ${poolVm} for another workspace. Stop it first: appliance runtime stop ${copies.appId}`
        );
      }
    } else if (running?.isUnsure) {
      throw new Error(notKnown(copies));
    } else if (running && !(running.isHere && running.record.state === 'degraded')) {
      throw new Error(`runtime instance '${copies.appId}' is already running in ${running.record.poolVm}`);
    }

    installDir = path.join(runtimeRoot(), 'apps', loaded.manifest.name, loaded.manifest.version);
    const records = readRuntimeRegistry().filter((entry) => entry.appId !== loaded.manifest.name);
    const persisted = persistedRuntimeAllocation(loaded.manifest);
    principalIp = persisted?.principalIp ?? allocatePrincipalIp(records);
    uid = persisted?.uid ?? allocateUid(records);
    hostPorts = persisted?.hostPorts ?? (await allocatePublishedPorts(loaded.manifest, records));
    plan = manifestToRuntimePlan(
      loaded.manifest,
      installDir,
      principalIp,
      uid,
      hostPorts,
      process.arch,
      effectiveGrants
    );
    progress(chalk.cyan(`» validating and unpacking ${path.basename(bundlePath)}`));
    // This is the verify-on-open integrity gate. On WSL, Windows can still
    // mutate drvfs bytes after verification and before/during guest reads; the
    // read-only bind narrows guest writes but cannot eliminate that TOCTOU.
    staged = stageRuntimeBundle(bundlePath, installDir, loaded);
    for (const warning of unattachedMountWarnings(loaded.manifest, effectiveGrants)) {
      console.error(chalk.yellow(warning));
    }

    // Nothing is left that could speak against this one.
    if (opening && running) restartFrom(copies);
    // The pool still has the files from before, also if this start fails.
    const isPending = Boolean(before?.poolRestartPending) || staged !== null;
    const now = new Date().toISOString();
    const record: RuntimeRecord = {
      appId: plan.appId,
      version: plan.version,
      state: 'starting',
      principalIp,
      hostPorts,
      startedAt: now,
      updatedAt: now,
      poolVm: RUNTIME_POOL_VM,
      poolRestartPending: isPending,
      bundlePath: originalBundlePath,
      installDir,
      shareTag: plan.share.tag,
      uid,
      signatureKeyId: loaded.signature?.keyId,
      signatureValid: loaded.signature?.valid,
      startedFrom: { target, digest: loaded.digest, publisherKeyId: loaded.manifest.publisher.keyId },
    };
    upsertRuntimeRecord(record);
    try {
      await prepareRuntimePlan(plan, loaded, staged, record, effectiveGrants, Boolean(before?.poolRestartPending));
      // The VM can have taken minutes.
      const refusal = await blockedSince(blacklist, loaded);
      if (refusal) throw refusal;
      startRuntimePlan(plan, effectiveGrants);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      updateRuntimeRecord(plan.appId, { state: 'stopped', reason });
      throw new StartError(reason);
    }
    return { kind: 'cold', record: findRecord(plan.appId) ?? record, copies, installed, loaded, blacklist };
  } finally {
    process.removeListener('exit', removeCopy);
    removeCopy();
  }
}

/** Says where it is and, unless it was started with `--detach`, follows its logs and stops it with Ctrl-C. */
async function followRun(args: string[], record: RuntimeRecord): Promise<void> {
  const { appId, hostPorts, principalIp } = record;
  const urls = hostPorts.map((port) => `http://127.0.0.1:${port.host}`);
  if (args.includes('--json')) console.log(JSON.stringify({ appId, urls }));
  else {
    for (const port of hostPorts) {
      console.log(`${chalk.green('✓')} ${port.name}: http://127.0.0.1:${port.host} → ${principalIp}:${port.guest}/tcp`);
    }
  }
  if (args.includes('--detach')) return;
  console.log(chalk.dim(`streaming ${appId} logs; Ctrl-C stops the app but leaves ${RUNTIME_POOL_VM} running`));

  let stopping = false;
  const stopOnSignal = async () => {
    // It can be waiting for another command.
    if (stopping) process.exit(130);
    stopping = true;
    console.log();
    try {
      await withInstallLock(applianceHome(), `stopping ${appId}`, async () => {
        // Another one can run by now, for example since an update.
        if (findRecord(appId)?.startedAt === record.startedAt) stopRegistered(appId);
      });
    } catch (error) {
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
    }
    process.exit(130);
  };
  process.on('SIGINT', stopOnSignal);
  try {
    const exitCode = await followLogs(appId, true);
    if (exitCode !== undefined) process.exitCode = exitCode;
  } finally {
    process.removeListener('SIGINT', stopOnSignal);
  }
}

/**
 * `staged`: the unpacked copy to put in its place, if it is not there already.
 * `notedBefore`: an earlier version noted that the pool has to be restarted, for a start that failed.
 */
async function prepareRuntimePlan(
  plan: RuntimePlan,
  loaded: LoadedRuntimeBundle,
  staged: string | null,
  { principalIp }: RuntimeRecord,
  effectiveGrants: EntitlementGrant[],
  notedBefore: boolean
): Promise<void> {
  const root = runtimeRoot();
  const outdated = readOutdated(root)[plan.appId];
  // Before anything changes, and until it is known: this can be cut off at any
  // point, and the engine says only once that a share is new. 0: whichever runs.
  noteOutdated(root, plan.appId, runtimePoolProcess() ?? 0);
  if (staged) placeRuntimeBundle(staged, plan.share.hostPath);
  progress(chalk.cyan('» reconciling the pooled appliance-runtime VM (2 vCPU / 4096 MiB)'));
  const prepared = engineJson(['runtime', 'prepare', RUNTIME_POOL_VM, JSON.stringify(plan)]);
  // Asked only now: it can have started or stopped since.
  const vm = runtimePoolProcess();
  const isOutdated = outdated === undefined ? notedBefore : !vm || !outdated || outdated === vm;
  const restartRequired =
    vm !== null &&
    runtimePoolRestartRequired(
      staged !== null || isOutdated,
      Boolean(prepared.restartRequired),
      prepared.shareTransport === 'drvfs'
    );
  noteOutdated(root, plan.appId, restartRequired ? (vm ?? 0) : null);
  updateRuntimeRecord(plan.appId, { poolRestartPending: restartRequired });
  installEffectiveRuntimePolicy(manifestToRuntimePolicy(loaded.manifest, principalIp, effectiveGrants));
  stampUsageBestEffort(
    loaded.manifest.name,
    effectiveGrants.filter((grant) => grant.control === 'egress-host').map((grant) => grant.id)
  );
  if (restartRequired) {
    progress(
      chalk.yellow("pool restart required to attach the app's boot-time VirtioFS share; running apps will pause")
    );
    const stop = runEngine(['stop', RUNTIME_POOL_VM]);
    if (stop !== 0) throw new Error(`could not stop ${RUNTIME_POOL_VM} for share reconciliation`);
    // Workloads must not race the asynchronous VZ shutdown: the next boot
    // must attach the reconciled share regardless of payload kind.
    await waitForRuntimePoolStop();
    // The next one has the files of all apps as they are now, also if this start fails.
    for (const { appId, poolRestartPending } of readRuntimeRegistry()) {
      if (poolRestartPending) updateRuntimeRecord(appId, { poolRestartPending: false });
    }
    forgetOutdated(root);
  }
  if (bringUpPool() !== 0) {
    throw new Error(`pooled VM '${RUNTIME_POOL_VM}' failed to become core-ready`);
  }
}

function startRuntimePlan(plan: RuntimePlan, effectiveGrants: EntitlementGrant[]): void {
  const started = engineJson(['runtime', 'start', RUNTIME_POOL_VM, JSON.stringify(plan)]);
  if (started.state !== 'running' && started.state !== 'degraded' && started.state !== 'exited') {
    const culprit = typeof started.culprit === 'string' ? ` (culprit: ${started.culprit})` : '';
    throw new Error(
      `runtime supervisor did not start '${plan.appId}'${culprit}: ${String(started.message ?? 'unknown error')}`
    );
  }
  const initialExitCode = started.state === 'exited' ? (numberOrUndefined(started.exitCode) ?? 1) : undefined;
  updateRuntimeRecord(plan.appId, {
    state: initialExitCode === undefined ? (started.state === 'degraded' ? 'degraded' : 'running') : 'exited',
    exitCode: initialExitCode,
    poolRestartPending: false,
  });
  stampUsageBestEffort(
    plan.appId,
    effectiveGrants.filter((grant) => grant.control === 'published-port').map((grant) => grant.id)
  );
}

/**
 * Standard output is for the question or the result. A program that reads those
 * shows all of the other one as the reason of a failure, so it gets no progress.
 */
let showsProgress = true;
function progress(line: string): void {
  if (showsProgress) console.error(line);
}

/** What the engine says on the way is progress, too. */
function runEngine(args: string[]): number {
  return spawnSync(vmBinary(), args, { stdio: ['inherit', showsProgress ? 2 : 'ignore', 'inherit'] }).status ?? 1;
}

function bringUpPool(): number {
  return runEngine(['up', RUNTIME_POOL_VM, '--runtime', '--timeout', '900']);
}

function runtimePs(args: string[]): void {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: appliance runtime ps [--json]');
    return;
  }
  const json = args.includes('--json');
  const rows = unlessLocked(applianceHome(), (isFree) => {
    const all = runtimePsRows(readRuntimeRegistry(), engineRuntimeStatusBackend());
    // A pool restart deliberately does not auto-start apps. Preserve their
    // allocations and report stopped until `runtime open` restarts one.
    if (isFree) writeRuntimeRegistry(all.map((row) => row.record));
    return all;
  });
  const kept = rows.map((row) => row.record);
  const statuses = new Map<string, RuntimeAppStatus>();
  for (const row of rows) {
    if (row.status) statuses.set(row.record.appId, row.status as RuntimeAppStatus);
  }
  if (json) {
    console.log(
      JSON.stringify(
        rows.map(({ record, confirmed }) => ({
          ...record,
          confirmed,
          culprit: statuses.get(record.appId)?.culprit,
          services: statuses.get(record.appId)?.services ?? [],
        })),
        null,
        2
      )
    );
    return;
  }
  if (kept.length === 0) {
    console.log('No runtime apps.');
    return;
  }
  console.log('APP\tVERSION\tSTATE\tPRINCIPAL\tPORTS\tSIGNATURE\tUPTIME\tPOOL');
  for (const record of kept) {
    const status = statuses.get(record.appId);
    const culprit = typeof status?.culprit === 'string' ? status.culprit : undefined;
    const state =
      record.state === 'exited'
        ? `exited (${record.exitCode ?? '?'})`
        : record.state === 'failed' && culprit
          ? `failed (culprit: ${culprit}, exit: ${record.exitCode ?? '?'})`
          : record.state;
    const ports = record.hostPorts.map((port) => `${port.name}=127.0.0.1:${port.host}->${port.guest}`).join(',') || '-';
    const signature = record.signatureKeyId
      ? record.signatureValid
        ? `valid:${record.signatureKeyId}`
        : `unverified:${record.signatureKeyId}`
      : 'unsigned';
    const pending = record.poolRestartPending ? ' · pool restart pending' : '';
    console.log(
      `${record.appId}\t${record.version}\t${state}\t${record.principalIp}\t${ports}\t${signature}\t${formatUptime(record.startedAt)}\t${record.poolVm}${pending}`
    );
    for (const service of statuses.get(record.appId)?.services ?? []) {
      const health = service.health === 'none' ? '-' : service.health;
      const required = service.required ? 'required' : 'optional';
      console.log(
        `  ↳ ${service.name}\t-\t${service.state}\t${required}\thealth=${health}, restarts=${service.restarts}\t-\t-\t${service.endpoint ?? 'shared'}`
      );
    }
  }
}

/** What runs is another version than the installed one, or an earlier copy of it. */
function restartFrom(copies: Copies): void {
  const { name, version } = copies.installed!;
  const { record } = copies.running!;
  const was = record.version === version ? `An earlier copy of ${name}` : `${name} ${record.version}`;
  progress(chalk.cyan(`» ${was} is running; restarting it as the installed ${version}`));
  const state = takeDown(record);
  if (state === 'down') return;
  throw new StartError(`The installed ${version} was not started. ${was} ${notStopped(state, record.appId)}`);
}

async function runtimeStop(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: appliance runtime stop <app>');
    return;
  }
  const appId = args.find((arg) => !arg.startsWith('-'));
  if (!appId) fail('Usage: appliance runtime stop <app>', 2);
  await withInstallLock(
    applianceHome(),
    `stopping ${appId}`,
    async () => {
      // Not before: it can be about to start.
      if (!findRecord(appId)) fail(`runtime app '${appId}' is not registered`, 2);
      stopRegistered(appId);
    },
    {
      // The first start of the VM can take 15.
      waitMs: 20 * 60_000,
      tell: (message, theirs) =>
        console.error(
          theirs === `starting ${appId}`
            ? `'${appId}' is still starting; it will be stopped after that. Ctrl+C stops the waiting, and changes nothing.`
            : message
        ),
    }
  );
  console.log(`${chalk.green('✓')} stopped ${appId}; pooled VM ${RUNTIME_POOL_VM} remains running`);
}

/** For the holder of the lock. */
function stopRegistered(appId: string): void {
  const record = findRecord(appId);
  if (record && takeDown(record) === 'up') fail(`failed to stop '${appId}'; it is still running`, 1);
  removeRuntimeRecord(appId);
}

export interface VerifiedRuntimeOpenCopy {
  bundlePath: string;
  loaded: LoadedRuntimeBundle;
}

export function stageAndVerifyRuntimeOpenCopy(
  source: string,
  expectedDigest?: string,
  directory = path.join(runtimeRoot(), 'preopen'),
  resolvePublicKey?: (keyId: string) => string | undefined
): VerifiedRuntimeOpenCopy {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const destination = path.join(
    directory,
    `open-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.appliance.zip`
  );
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(destination, 0o400);
  try {
    const bounded = readBundleManifest(destination);
    if (bounded.classification !== 'runnable') {
      throw new Error('runtime run requires a manifest v2 runnable bundle');
    }
    const loaded = verifyBundle(destination, { resolvePublicKey });
    if (expectedDigest && loaded.digest !== expectedDigest) {
      throw new Error('installed bundle integrity check failed for the exact immutable pre-open copy');
    }
    return { bundlePath: destination, loaded };
  } catch (cause) {
    removeImmutableFile(destination);
    throw cause;
  }
}

async function runtimeLogs(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: appliance runtime logs <app> [--service <name>] [-f|--follow]');
    return;
  }
  const appId = args.find((arg) => !arg.startsWith('-'));
  if (!appId) fail('Usage: appliance runtime logs <app> [--service <name>] [-f|--follow]', 2);
  if (!readRuntimeRegistry().some((entry) => entry.appId === appId))
    fail(`runtime app '${appId}' is not registered`, 2);
  const service = optionValue(args, '--service');
  await followLogs(appId, args.includes('-f') || args.includes('--follow'), service);
}

async function followLogs(appId: string, follow: boolean, selectedService?: string): Promise<number | undefined> {
  const offsets = new Map<string, number>();
  for (;;) {
    const record = readRuntimeRegistry().find((entry) => entry.appId === appId);
    if (!record) return undefined;
    const status = vmJson(['runtime', 'status', record.poolVm, appId]) as RuntimeAppStatus;
    const services = status.services ?? [];
    if (selectedService && services.length > 0 && !services.some((service) => service.name === selectedService)) {
      fail(`runtime app '${appId}' has no service '${selectedService}'`, 2);
    }
    const targets: Array<string | undefined> =
      services.length > 0
        ? selectedService
          ? [selectedService]
          : services.map((service) => service.name)
        : [undefined];
    let receivedData = false;
    for (const service of targets) {
      const key = service ?? '';
      const logArgs = ['runtime', 'logs', record.poolVm, appId, String(offsets.get(key) ?? 0)];
      if (service) logArgs.push('--service', service);
      const logs = runVmCapture(logArgs);
      if (logs.status !== 0) continue;
      try {
        const chunk = JSON.parse(logs.stdout) as { offset?: unknown; data?: unknown; service?: unknown };
        if (typeof chunk.offset === 'number' && typeof chunk.data === 'string') {
          offsets.set(key, chunk.offset);
          const decoded = Buffer.from(chunk.data, 'base64').toString('utf8');
          receivedData ||= decoded.length > 0;
          const safe = sanitizeRuntimeLog(decoded);
          if (safe) {
            const rendered = service ? prefixServiceLog(service, safe) : safe;
            process.stdout.write(rendered + (rendered.endsWith('\n') ? '' : '\n'));
          }
        }
      } catch {
        // A malformed log response is transient; status below still reports
        // the task outcome without replaying unsafe bytes.
      }
    }
    if (receivedData) continue;
    if (status.state === 'exited' || status.state === 'failed') {
      const exitCode = numberOrUndefined(status.exitCode) ?? 1;
      unlessLocked(applianceHome(), (isFree) => {
        const isSame = findRecord(appId)?.startedAt === record.startedAt;
        if (isFree && isSame) updateRuntimeRecord(appId, { state: status.state as RuntimeState, exitCode });
      });
      const culprit = typeof status.culprit === 'string' ? `, culprit: ${status.culprit}` : '';
      if (follow) console.log(chalk.yellow(`${appId} ${status.state} (${exitCode}${culprit})`));
      return exitCode;
    }
    if (!follow) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

interface RuntimeServiceStatus {
  id: string;
  name: string;
  state: string;
  required: boolean;
  health: string;
  restarts: number;
  endpoint?: string | null;
}

interface RuntimeAppStatus extends Record<string, unknown> {
  state?: unknown;
  exitCode?: unknown;
  culprit?: unknown;
  services?: RuntimeServiceStatus[];
}

function optionValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('-')) fail(`${name} requires a value`, 2);
  return value;
}

export function prefixServiceLog(service: string, value: string): string {
  return value
    .split('\n')
    .map((line, index, lines) => (line.length > 0 || index < lines.length - 1 ? `[${service}] ${line}` : ''))
    .join('\n');
}

export function sanitizeRuntimeLog(value: string): string {
  const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'g');
  const withoutAnsi = value.replace(ansi, '');
  let safe = '';
  for (const character of withoutAnsi) {
    const code = character.charCodeAt(0);
    if (character === '\n' || character === '\t' || code >= 0x20) safe += character;
  }
  return safe.split(String.fromCharCode(0x7f)).join('');
}

/** Unpacks and checks it next to where it belongs. Null: it is there already. */
function stageRuntimeBundle(bundlePath: string, destination: string, verified: LoadedRuntimeBundle): string | null {
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  if (runtimeInstallMatches(destination, verified.digest)) {
    removePreviousRuntimeInstalls(destination);
    return null;
  }
  const staging = `${destination}.staging-${process.pid}-${Date.now()}`;
  try {
    unpackBundle(bundlePath, staging);
    if (!runtimeInstallMatches(staging, verified.digest)) {
      throw new Error('unpacked Runtime bundle digest does not match verified archive');
    }
    return staging;
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function placeRuntimeBundle(staging: string, destination: string): void {
  const previous = `${destination}.previous-${process.pid}-${Date.now()}`;
  try {
    if (fs.existsSync(destination)) fs.renameSync(destination, previous);
    fs.renameSync(staging, destination);
    if (fs.existsSync(previous)) fs.rmSync(previous, { recursive: true, force: true });
    removePreviousRuntimeInstalls(destination);
  } catch (error) {
    if (!fs.existsSync(destination) && fs.existsSync(previous)) fs.renameSync(previous, destination);
    throw error;
  }
}

export function runtimePoolRestartRequired(
  installChanged: boolean,
  prepareRequiresRestart: boolean,
  payloadHotPluggable = false
): boolean {
  // Replacing an installed directory preserves its path but changes its inode.
  // A running VZ VirtioFS device still holds the old directory and must reboot
  // before any app can read the replacement payload. WSL's drvfs
  // helper resolves the path for each start, so it does not need that reboot.
  return prepareRequiresRestart || (!payloadHotPluggable && installChanged);
}

function runtimeInstallMatches(destination: string, digest: string): boolean {
  try {
    const root = fs.realpathSync(destination);
    if (!fs.lstatSync(root).isDirectory()) return false;
    if (fs.readFileSync(path.join(root, 'digest'), 'utf8') !== `${digest}\n`) return false;
    const entries: Array<{ path: string; data: Buffer }> = [];
    const walk = (directory: string): void => {
      for (const name of fs.readdirSync(directory)) {
        const absolute = path.join(directory, name);
        const stat = fs.lstatSync(absolute);
        if (stat.isSymbolicLink()) throw new Error('installed Runtime bundle contains a symlink');
        if (stat.isDirectory()) {
          walk(absolute);
        } else if (stat.isFile()) {
          const relative = path.relative(root, absolute).split(path.sep).join('/');
          if (relative !== 'digest' && relative !== 'signature.sig') {
            entries.push({ path: relative, data: fs.readFileSync(absolute) });
          }
        } else {
          throw new Error('installed Runtime bundle contains an unsupported file type');
        }
      }
    };
    walk(root);
    return computeBundleDigest(entries) === digest;
  } catch {
    return false;
  }
}

function removePreviousRuntimeInstalls(destination: string): void {
  const parent = path.dirname(destination);
  const prefix = `${path.basename(destination)}.previous-`;
  for (const name of fs.readdirSync(parent)) {
    if (name.startsWith(prefix)) fs.rmSync(path.join(parent, name), { recursive: true, force: true });
  }
}

function persistedRuntimeAllocation(
  manifest: ApplianceV2
): { principalIp: string; uid: number; hostPorts: RuntimeHostPort[] } | undefined {
  try {
    const spec = JSON.parse(fs.readFileSync(path.join(vmDir(RUNTIME_POOL_VM), 'vm.json'), 'utf8')) as {
      published?: Array<{
        host?: number;
        container?: number;
        runtimeTarget?: { principal?: string; address?: string };
      }>;
    };
    const expected = publishedManifestPorts(manifest);
    const published = (spec.published ?? []).filter((port) => port.runtimeTarget?.principal === manifest.name);
    if (published.length !== expected.length || published.some((port) => !port.runtimeTarget?.address))
      return undefined;
    const principalIp = published[0]?.runtimeTarget?.address;
    if (published.some((port) => port.runtimeTarget?.address !== principalIp)) return undefined;
    const leaf = Number.parseInt(principalIp?.split('.').slice(-1)[0] ?? '', 10);
    if (!principalIp || !Number.isInteger(leaf) || leaf < 10 || leaf > 239) return undefined;
    const relayBase = 22000 + (leaf - 10) * 16;
    const ordered = [...published].sort((a, b) => (a.container ?? 0) - (b.container ?? 0));
    const hostPorts = expected.map((port, index) => {
      const existing = ordered[index];
      if (!existing || typeof existing.host !== 'number' || existing.container !== relayBase + index) {
        throw new Error('published relay shape changed');
      }
      return { name: port.name, host: existing.host, guest: port.guest, protocol: 'tcp' as const };
    });
    return { principalIp, uid: 20000 + leaf - 10, hostPorts };
  } catch {
    return undefined;
  }
}

export function installEffectiveRuntimePolicy(policy: EffectiveRuntimePolicy): void {
  const result = spawnSync(vmBinary(), ['runtime-policy', 'set', policy.vm, policy.principal], {
    encoding: 'utf8',
    input: `${JSON.stringify(policy)}\n`,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`could not install effective Runtime policy for '${policy.app}'${detail ? `: ${detail}` : ''}`);
  }
}

/** Delete what an app stored in the pooled VM, starting the VM if it is
 *  off: its disk can only be reached from inside. */
export function deleteRuntimeData(appId: string): void {
  if (!fs.existsSync(path.join(vmDir(RUNTIME_POOL_VM), 'vm.json'))) return;
  const status = runVmCapture(['status', RUNTIME_POOL_VM]);
  const running = status.status === 0 && (JSON.parse(status.stdout) as { running?: boolean }).running;
  if (!running) {
    console.log(chalk.cyan('» starting the pooled appliance-runtime VM to delete its data'));
    if (runVm(['up', RUNTIME_POOL_VM]) !== 0) throw new Error('The pooled appliance-runtime VM did not start.');
  }
  const result = runVmCapture(['runtime', 'delete-data', RUNTIME_POOL_VM, appId]);
  let state: { state?: string; message?: string } = {};
  try {
    state = JSON.parse(result.stdout) as typeof state;
  } catch {
    // Whatever went wrong, the engine has already printed it.
  }
  if (result.status !== 0 || state.state !== 'deleted') {
    throw new Error(state.message ?? 'the engine could not delete it');
  }
}

export function removeEffectiveRuntimePolicy(appId: string): void {
  const result = spawnSync(vmBinary(), ['runtime-policy', 'remove', RUNTIME_POOL_VM, appId], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    fail(`could not revoke effective Runtime policy for '${appId}'${detail ? `: ${detail}` : ''}`, 1);
  }
}

/** `keeps`: what was allowed under this name was allowed to this app. */
export function assertRuntimeRunEntitled(
  manifest: ApplianceV2,
  home = applianceHome(),
  keeps = true
): EntitlementGrant[] {
  const store = readEntitlementStore({ home });
  return assertManifestEntitled(manifest, keeps ? latestEntitlement(store.records, manifest.name) : null);
}

export interface RevocationRewriteDependencies {
  readRuntimeRecords?: () => RuntimeRecord[];
  readManifest?: (bundlePath: string) => ApplianceV2;
  readCurrentGrants?: (appId: string) => EntitlementGrant[];
  installPolicy?: (policy: EffectiveRuntimePolicy) => void;
  stopRuntime?: (appId: string) => void;
}

export function rewriteEffectivePolicyAfterRevocation(
  appId: string,
  grantId: string,
  dependencies: RevocationRewriteDependencies = {}
): void {
  const runtime = (dependencies.readRuntimeRecords ?? readRuntimeRegistry)().find(
    (record) => record.appId === appId && (record.state === 'running' || record.state === 'starting')
  );
  if (!runtime) return;
  const manifest = dependencies.readManifest
    ? dependencies.readManifest(runtime.bundlePath)
    : verifyBundle(runtime.bundlePath).manifest;
  const grants = dependencies.readCurrentGrants
    ? dependencies.readCurrentGrants(appId)
    : (latestEntitlement(readEntitlementStore().records, appId)?.grants ?? []);
  (dependencies.installPolicy ?? installEffectiveRuntimePolicy)(
    manifestToRuntimePolicy(manifest, runtime.principalIp, grants)
  );
  if (grantId.startsWith('port:') || grantId.startsWith('resources:')) {
    (dependencies.stopRuntime ?? stopRegistered)(appId);
  }
}

function stampUsageBestEffort(appId: string, grantIds: string[]): void {
  try {
    stampEntitlementUsage(appId, grantIds, { home: applianceHome() });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    console.error(
      chalk.yellow(`Warning: entitlement usage could not be persisted; latest use remains in memory only. ${detail}`)
    );
  }
}

async function allocatePublishedPorts(manifest: ApplianceV2, records: RuntimeRecord[]): Promise<RuntimeHostPort[]> {
  const requested = publishedManifestPorts(manifest);
  const used = new Set(records.flatMap((record) => record.hostPorts.map((port) => port.host)));
  const result: RuntimeHostPort[] = [];
  for (const port of requested) {
    if (port.protocol !== 'tcp') fail(`port '${port.name}' uses unsupported protocol ${port.protocol}`, 2);
    let selected: number | undefined;
    for (let candidate = 20000; candidate <= 29999; candidate += 1) {
      if (!used.has(candidate) && (await portIsFree(candidate))) {
        selected = candidate;
        break;
      }
    }
    if (!selected) fail('no free runtime host port in 20000-29999', 1);
    used.add(selected);
    result.push({ name: port.name, host: selected, guest: port.guest, protocol: 'tcp' });
  }
  return result;
}

function publishedManifestPorts(
  manifest: ApplianceV2
): Array<{ name: string; guest: number; protocol: 'tcp' | 'udp' }> {
  if (manifest.type !== 'compound') return (manifest.ports ?? []).filter((port) => port.expose === 'host');
  return compoundLeaves(manifest).flatMap(({ name, service }) =>
    (service.ports ?? [])
      .filter((port) => port.expose === 'host' && port.primary)
      .map((port) => ({ ...port, name: `${name}.${port.name}` }))
  );
}

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

function allocatePrincipalIp(records: RuntimeRecord[]): string {
  const used = new Set(records.map((entry) => entry.principalIp));
  for (let leaf = 10; leaf <= 239; leaf += 1) {
    const ip = `192.168.127.${leaf}`;
    if (!used.has(ip)) return ip;
  }
  throw new Error('runtime principal address pool is exhausted');
}

function allocateUid(records: RuntimeRecord[]): number {
  const used = new Set(records.map((entry) => entry.uid));
  for (let uid = 20000; uid <= 20239; uid += 1) if (!used.has(uid)) return uid;
  throw new Error('runtime principal UID pool is exhausted');
}

function engineJson(args: string[]): Record<string, unknown> {
  const result = runVmCapture(args);
  if (result.status !== 0) throw new Error(`appliance-vm ${args.slice(0, 2).join(' ')} failed`);
  try {
    return JSON.parse(result.stdout) as Record<string, unknown>;
  } catch {
    throw new Error('runtime engine returned malformed JSON');
  }
}

/** An engine that fails says the same as one that does not have the app. */
function vmJson(args: string[]): Record<string, unknown> {
  try {
    return engineJson(args);
  } catch {
    return { state: 'missing' };
  }
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * The process of the pooled VM, another one after each start. Null: it is off.
 * Undefined: the engine does not say, as between the end of the process and
 * the cleanup of its files.
 */
function runtimePoolProcess(): number | null | undefined {
  const status = runVmCapture(['status', RUNTIME_POOL_VM]);
  if (status.status !== 0) return undefined;
  try {
    const { running, pid } = JSON.parse(status.stdout) as { running?: unknown; pid?: unknown };
    if (running === false) return null;
    return running === true && typeof pid === 'number' ? pid : undefined;
  } catch {
    return undefined;
  }
}

async function waitForRuntimePoolStop(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (runtimePoolProcess() === null) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting for ${RUNTIME_POOL_VM} to stop for payload share reconciliation`);
}

function formatUptime(startedAt: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h`;
}

function fail(message: string, code: number): never {
  console.error(chalk.red(message));
  process.exit(code);
}
