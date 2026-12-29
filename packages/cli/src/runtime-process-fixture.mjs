/*
 * For appliance-runtime-lock.spec.ts: one `appliance runtime …` in a process of
 * its own, run by Bun. The home, the engine and the network are replaced by
 * files in a folder that all the processes of a test share.
 */
import { mock } from 'bun:test';
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';

const [folder, verb, ...args] = process.argv.slice(2);
const state = path.join(folder, 'state');
const registry = path.join(state, 'registry.json');
const engineFile = path.join(folder, 'engine.json');

/** Waits here for as long as the test holds the gate. */
function gate(step) {
  const held = path.join(folder, `hold-${step}`);
  if (fs.existsSync(held)) fs.writeFileSync(path.join(folder, `at-${step}`), '');
  while (fs.existsSync(held)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}

/** What runs can be reached: one process at a time listens for it, and then the next. */
function serve(appId) {
  // The test does it, when it has seen that the page is awaited.
  if (fs.existsSync(path.join(folder, 'hold-page'))) return fs.writeFileSync(path.join(folder, 'at-page'), '');
  const { apps } = JSON.parse(fs.readFileSync(registry, 'utf8'));
  for (const { host } of apps.find((record) => record.appId === appId)?.hostPorts ?? []) {
    const server = net.createServer((socket) => socket.end());
    const listen = () => server.listen(host, '127.0.0.1').unref();
    // Another process has it, and may end before this one has seen the page.
    server.on('error', () => setTimeout(listen, 20).unref());
    listen();
  }
}

/** The engine is the same for all: `runs` has the version of each app that runs. */
function engine([group, step, , about, offset]) {
  const { runs, told } = JSON.parse(fs.readFileSync(engineFile, 'utf8'));
  const save = () => fs.writeFileSync(engineFile, JSON.stringify({ runs, told }));
  const say = (answer) => ({ status: 0, stdout: JSON.stringify(answer), stderr: '' });
  if (group === 'status') return say({ running: true });
  // Only Windows asks. What it does under WSL has tests of its own.
  if (group === 'egress') return say({ enforcement: { backend: 'stand-in' } });
  if (group !== 'runtime') {
    gate(group);
    return say({});
  }
  if (step === 'status') {
    if (runs[about]) serve(about);
    return say({ state: runs[about] ? 'running' : 'missing' });
  }
  if (step === 'logs') return say({ offset: 1, data: offset === '0' ? btoa('ready') : '' });
  if (step === 'stop') {
    if (runs[about]) told.push(`stop ${runs[about]}`);
    delete runs[about];
    save();
    return say({ state: 'stopped' });
  }
  const { appId, version } = JSON.parse(about);
  told.push(`${step} ${version}`);
  save();
  if (step === 'start') {
    runs[appId] = version;
    save();
    serve(appId);
  }
  gate(step);
  // It finds the files of an app by their path, so none needs a restart.
  return say(step === 'start' ? { state: 'running' } : { shareTransport: 'drvfs' });
}

// Bun also replaces what was imported above.
const real = { ...childProcess };
const spawnSync = (command, ...rest) => {
  if (/appliance-vm(\.exe)?$/.test(command)) return engine(rest[0] ?? []);
  if (['/bin/ps', 'whoami', 'icacls'].includes(command)) return real.spawnSync(command, ...rest);
  throw new Error(`this test must not start ${command}`);
};
const patched = { ...real, spawnSync };
mock.module('node:child_process', () => ({ ...patched, default: patched }));

// The first ports are for the tests that run at the same time.
const { createServer } = net;
const createOwnServer = (...options) => {
  const server = createServer(...options);
  const listen = server.listen.bind(server);
  server.listen = (where, ...rest) =>
    where.port < 25_000 ? server.emit('error', new Error('in use')) : listen(where, ...rest);
  return server;
};
const patchedNet = { ...net, createServer: createOwnServer };
mock.module('node:net', () => ({ ...patchedNet, default: patchedNet }));

const settings = JSON.parse(fs.readFileSync(path.join(folder, 'settings.json'), 'utf8'));
const sdk = { ...(await import('@appliance.sh/sdk')) };
mock.module('@appliance.sh/sdk', () => ({ ...sdk, PINNED_CATALOGUE_TRUST: settings.policy }));
const entitlements = { ...(await import('./utils/entitlements.ts')) };
mock.module('./utils/entitlements.ts', () => ({ ...entitlements, applianceHome: () => state }));
const records = { ...(await import('./utils/runtime-registry.ts')) };
mock.module('./utils/runtime-registry.ts', () => ({
  ...records,
  runtimeRoot: () => path.join(state, 'runtime'),
  readRuntimeRegistry: () => records.readRuntimeRegistry(registry),
  writeRuntimeRegistry: (apps) => records.writeRuntimeRegistry(apps, registry),
  upsertRuntimeRecord: (record) => records.upsertRuntimeRecord(record, registry),
  removeRuntimeRecord: (appId) => records.removeRuntimeRecord(appId, registry),
  updateRuntimeRecord: (appId, update) => records.updateRuntimeRecord(appId, update, registry),
}));

globalThis.fetch = async (url) => {
  const { json, signature } = settings.blockList;
  return String(url).includes('.sig?')
    ? new Response(signature)
    : new Response(json, { headers: { 'X-Appliance-Catalogue-Snapshot': 'a'.repeat(64) } });
};

const { runRuntimeCommand } = await import('./appliance-runtime.ts');
const { runRuntimeOpen } = await import('./appliance-runtime-open.ts');
try {
  await (verb === 'open' ? runRuntimeOpen(args) : runRuntimeCommand(verb, args));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
process.exit(process.exitCode ?? 0);
