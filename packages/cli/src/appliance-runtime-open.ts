import chalk from 'chalk';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { applianceV2Input, type ApplianceV2, type InstalledApp } from '@appliance.sh/sdk';
import { findInstalledApp, resolveInstalledApp, type InstalledCopy } from './utils/installed-apps.js';
import { readBundleManifest } from './utils/bundle-read.js';
import { readRuntimeRegistry, type RuntimeRecord } from './utils/runtime-registry.js';
import { resolveVmBinary } from './utils/microvm-up.js';
import { openExternalUrl } from './utils/open-external-url.js';
import { requestedGrantsForManifest } from './utils/entitlements.js';

export interface RuntimeOpenDescriptor {
  appId: string;
  target: string;
  name: string;
  version: string;
  license: string;
  ui: { type: 'web' | 'native' | 'none'; port?: string; path?: string };
  state: 'starting' | 'running' | 'degraded' | 'stopped' | 'exited' | 'failed';
  exitCode?: number;
  url?: string;
  hostPort?: number;
  egressHostCount: number;
  openMetric?: RuntimeOpenMetricContext;
}

export interface RuntimeOpenMetricContext {
  kind: 'cold' | 'warm' | 'reopen';
  startedAtMs: number;
}

interface DesktopIpcRegistration {
  version: 1;
  pid: number;
  port: number;
  token: string;
}

export interface RuntimeOpenRoute {
  sendDesktop(descriptor: RuntimeOpenDescriptor): Promise<boolean>;
  openBrowser(url: string): void;
}

const RUNTIME_POOL_VM = 'appliance-runtime';

export function desktopIpcFile(home = os.homedir()): string {
  return path.join(home, '.appliance', 'runtime', 'desktop-ipc.json');
}

export function describeRuntimeApp(
  selector: string,
  target?: string,
  options: {
    installed?: InstalledApp;
    record?: RuntimeRecord;
    manifest?: ApplianceV2;
  } = {}
): RuntimeOpenDescriptor {
  const { app: installed, target: workspace } =
    options.installed && target ? { app: options.installed, target } : installedOrError(selector, target);
  const manifest = options.manifest ?? readInstalledManifest(installed);
  const record = options.record ?? readRuntimeRegistry().find((candidate) => candidate.appId === installed.appId);
  const state = record?.state ?? 'stopped';
  const ui = runtimeUi(manifest);
  const portName = runtimeUiPortName(manifest);
  const hostPort = portName ? record?.hostPorts.find((candidate) => candidate.name === portName)?.host : undefined;
  const pathName = ui.type === 'web' ? ui.path : undefined;
  const url = hostPort == null ? undefined : runtimeOpenUrl(hostPort, pathName);

  return {
    appId: installed.appId,
    target: workspace,
    name: installed.name,
    version: installed.version,
    license: installed.license,
    ui:
      ui.type === 'web'
        ? { type: 'web', port: portName, path: pathName }
        : ui.type === 'native'
          ? { type: 'native' }
          : { type: 'none' },
    state,
    ...(record?.exitCode == null ? {} : { exitCode: record.exitCode }),
    ...(url ? { url } : {}),
    ...(hostPort == null ? {} : { hostPort }),
    egressHostCount: effectiveEgressHostCount(installed),
  };
}

/** In that workspace, or without one wherever it is installed on this computer. */
function installedOrError(selector: string, target?: string): InstalledCopy {
  const app = target && resolveInstalledApp(selector, target);
  const found = target ? app && { app, target } : findInstalledApp(selector);
  if (found) return found;
  throw new Error(`installed app '${selector}' was not found${target ? ` in workspace '${target}'` : ''}`);
}

function readInstalledManifest({ bundlePath, name }: InstalledApp): ApplianceV2 {
  const opened = readBundleManifest(bundlePath);
  if (opened.classification !== 'runnable') throw new Error(`installed app '${name}' is not runnable`);
  return applianceV2Input.parse(opened.manifest);
}

export async function routeRuntimeOpen(
  descriptor: RuntimeOpenDescriptor,
  route: RuntimeOpenRoute
): Promise<'desktop' | 'browser'> {
  if (!descriptor.url) throw new Error(`installed app '${descriptor.name}' has no web UI`);
  if (await route.sendDesktop(descriptor)) return 'desktop';
  route.openBrowser(descriptor.url);
  return 'browser';
}

export function runtimeOpenJson(descriptor: RuntimeOpenDescriptor, route: 'desktop' | 'browser') {
  return {
    descriptor,
    route,
    metrics: { appOpenTtv: descriptor.openMetric },
  };
}

export async function sendRuntimeOpenToDesktop(
  descriptor: RuntimeOpenDescriptor,
  file = desktopIpcFile()
): Promise<boolean> {
  let registration: DesktopIpcRegistration;
  try {
    registration = JSON.parse(fs.readFileSync(file, 'utf8')) as DesktopIpcRegistration;
    if (
      registration.version !== 1 ||
      !Number.isInteger(registration.port) ||
      registration.port < 1 ||
      registration.port > 65535 ||
      typeof registration.token !== 'string' ||
      registration.token.length < 16
    ) {
      return false;
    }
  } catch {
    return false;
  }

  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: registration.port });
    const timer = setTimeout(() => socket.destroy(), 500);
    socket.setEncoding('utf8');
    let response = '';
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ token: registration.token, action: 'open', descriptor })}\n`);
    });
    socket.on('data', (chunk) => {
      response += chunk;
      if (response.includes('\n')) socket.end();
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(response.trim() === 'ok');
    });
  });
}

export async function runRuntimeOpen(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: appliance runtime open <app> [--target <workspace>] [--print] [--json]');
    console.log('Opens the dedicated Appliance app window when Desktop is running, otherwise the default browser.');
    console.log('For other programs: --json-question and --answer-stdin, as in `appliance runtime run --help`.');
    return;
  }
  const selector = firstPositional(args, ['--target']);
  if (!selector) throw new Error('Usage: appliance runtime open <app>');
  const { app, target } = installedOrError(selector, optionValue(args, '--target')?.trim());
  const startedAtMs = Date.now();
  if (args.includes('--describe')) {
    console.log(JSON.stringify(describeRuntimeApp(app.appId, target)));
    return;
  }
  // Whether it runs already or not, all checks are in there. Nothing is read
  // from the bundle before, as that could end this without them, or after, as
  // that could be another one.
  const { openInstalledRuntimeApp } = await import('./appliance-runtime.js');
  const opened = await openInstalledRuntimeApp(app.appId, target, publisherAcceptanceIn(args));
  if (args.includes('--print')) {
    console.log(opened.descriptor.url);
    return;
  }
  const descriptor = { ...opened.descriptor, openMetric: { kind: opened.kind, startedAtMs } };
  const routed = await routeRuntimeOpen(descriptor, {
    sendDesktop: sendRuntimeOpenToDesktop,
    openBrowser: openExternalUrl,
  });
  if (args.includes('--json')) {
    console.log(JSON.stringify(runtimeOpenJson(descriptor, routed)));
    return;
  }
  console.log(
    chalk.dim(routed === 'desktop' ? `Opened ${descriptor.name} in Appliance Desktop` : `Opening ${descriptor.url}`)
  );
}

export function runtimeManifestRequestsEgress(manifest: ApplianceV2): boolean {
  return requestedGrantsForManifest(manifest).some((grant) => grant.control === 'egress-host');
}

/** Asking about an unknown publisher is up to `runtime run`. These options are for that. */
const PUBLISHER_OPTIONS = [
  '--accept-unknown-publisher',
  '--remember-unknown-publisher',
  '--json-question',
  '--answer-stdin',
];
export function publisherAcceptanceIn(args: string[]): string[] {
  return PUBLISHER_OPTIONS.filter((option) => args.includes(option));
}

export function runtimeUiPortName(manifest: ApplianceV2): string | undefined {
  const ui = runtimeUi(manifest);
  return ui.type === 'web' ? (ui.service ? `${ui.service}.${ui.port}` : ui.port) : undefined;
}

export function runtimeOpenUrl(hostPort: number, pathName = '/'): string {
  return `http://127.0.0.1:${hostPort}${pathName}`;
}

export function waitForTcpPort(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.setTimeout(250);
      let finished = false;
      socket.once('connect', () => {
        if (finished) return;
        finished = true;
        socket.destroy();
        resolve();
      });
      const retry = () => {
        if (finished) return;
        finished = true;
        socket.destroy();
        if (Date.now() >= deadline) reject(new Error(`app port ${port} was not ready within ${timeoutMs}ms`));
        else setTimeout(attempt, Math.min(100, deadline - Date.now()));
      };
      socket.once('error', retry);
      socket.once('timeout', retry);
    };
    attempt();
  });
}

function runtimeUi(
  manifest: ApplianceV2
): { type: 'web'; port: string; path: string; service?: string } | { type: 'native' } | { type: 'none' } {
  if (!manifest.ui) return { type: 'none' };
  if (manifest.ui.type === 'native') return { type: 'native' };
  return manifest.ui;
}

function effectiveEgressHostCount(installed: InstalledApp): number {
  const binary = resolveVmBinary();
  if (binary) {
    const result = spawnSync(binary, ['runtime-policy', 'get', RUNTIME_POOL_VM, installed.appId], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (result.status === 0) {
      try {
        const policy = JSON.parse(result.stdout) as { policy?: { allow?: unknown[] } };
        if (Array.isArray(policy.policy?.allow)) return policy.policy.allow.length;
      } catch {
        // The installed controls summary remains the safe display fallback.
      }
    }
  }
  return installed.controlsSummary.egressHosts.length;
}

function optionValue(args: string[], option: string): string | undefined {
  const index = args.indexOf(option);
  return index >= 0 ? args[index + 1] : undefined;
}

function firstPositional(args: string[], valueOptions: string[]): string | undefined {
  const consumed = new Set<number>();
  for (let index = 0; index < args.length; index += 1) {
    if (valueOptions.includes(args[index] ?? '')) consumed.add(index + 1);
  }
  return args.find((arg, index) => !arg.startsWith('-') && !consumed.has(index));
}
