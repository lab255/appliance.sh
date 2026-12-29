import { describe, it, expect, vi } from 'vitest';
import {
  historyGuaranteesPlatformReady,
  renderVmStatus,
  savedKey,
  versionSkewWarning,
  type EngineVmStatus,
} from './microvm-up.js';

// As on Windows, where reading the profiles leaves no secret in them.
const store = vi.hoisted(() => ({ secret: '', state: 'missing' }));
vi.mock('./profile-store.js', async (original) => ({
  ...(await original<object>()),
  readProfilesStrict: () => ({
    version: 1,
    activeProfile: null,
    profiles: { vm: { apiUrl: 'x', keyId: 'k', secret: '' } },
  }),
}));
vi.mock('./credential-store.js', async (original) => ({
  ...(await original<object>()),
  resolveProfileSecret: (_name: string, { keyId }: { keyId: string }) => ({ keyId, secret: store.secret }),
  probeProfileCredential: () => ({ state: store.state }),
}));

describe('savedKey', () => {
  it('takes the secret from the key store of the system, not from the profile', () => {
    store.secret = 'stored';
    expect(savedKey('vm')).toEqual({ keyId: 'k', secret: 'stored' });
    expect(savedKey('other')).toBeUndefined();
  });

  it('finds nothing when nothing is stored, so another profile gets its turn', () => {
    Object.assign(store, { secret: '', state: 'missing' });
    expect(savedKey('vm')).toBeUndefined();
  });

  it('says so when the key store refuses, instead of asking for a new key', () => {
    Object.assign(store, { secret: '', state: 'denied' });
    expect(() => savedKey('vm')).toThrow(/did not give the key of profile 'vm' \(denied\)/);
  });
});

describe('versionSkewWarning', () => {
  it('names the update of the VM when its server is older', () => {
    expect(versionSkewWarning('appliance', '1.9.0', 'v1.10.0')).toBe(
      '⚠ control plane is v1.9.0 but this CLI is v1.10.0 — run `appliance vm update` to update the control plane.'
    );
    expect(versionSkewWarning('dev', 'v1.9.0', 'v1.10.0')).toContain('`appliance vm update --name dev`');
  });

  it('names the update of the CLI when the CLI is older', () => {
    const warning = versionSkewWarning('dev', '1.10.0', 'v1.9.0');
    expect(warning).toContain('`appliance upgrade`');
    expect(warning).not.toContain('vm update');
  });

  it('says nothing for equal versions and for builds without one', () => {
    expect(versionSkewWarning('dev', '1.9.0', 'v1.9.0')).toBeUndefined();
    expect(versionSkewWarning('dev', undefined, 'v1.9.0')).toBeUndefined();
    expect(versionSkewWarning('dev', '1.9.0', 'v0.0.0-dev')).toBeUndefined();
  });
});

// The fast-pass decision that shrinks the CLI's load-bearing registry /
// api-server waits to quick confirmations. Two independent guards must
// BOTH hold: the engine's bring-up history shows the honest-readiness
// `ingress` phase, and the history is at least as fresh as the
// kubeconfig (an engine DOWNGRADE clears only bringup.json, so a new
// engine's history can survive, stale, next to a kubeconfig an old
// engine just wrote).
describe('historyGuaranteesPlatformReady', () => {
  const ingressHistory =
    '{"phase":"cluster-api","at":1000}\n{"phase":"ingress","detail":"in-VM registry","at":2000}\n{"phase":"ready","at":3000}\n';

  it('fast-passes when the history shows ingress and is fresher than the kubeconfig', () => {
    expect(historyGuaranteesPlatformReady(ingressHistory, 2_000, 1_000)).toBe(true);
  });

  it('fast-passes on equal mtimes (same-instant writes on coarse clocks)', () => {
    expect(historyGuaranteesPlatformReady(ingressHistory, 1_000, 1_000)).toBe(true);
  });

  it('slow-paths when the history is STALE (engine downgrade: old engine rewrote the kubeconfig, never the history)', () => {
    expect(historyGuaranteesPlatformReady(ingressHistory, 1_000, 2_000)).toBe(false);
  });

  it('slow-paths when the history never reached ingress (old engine, or a boot that died early)', () => {
    const early = '{"phase":"media","at":1000}\n{"phase":"cluster","at":2000}\n';
    expect(historyGuaranteesPlatformReady(early, 2_000, 1_000)).toBe(false);
  });

  it('slow-paths on an empty history', () => {
    expect(historyGuaranteesPlatformReady('', 2_000, 1_000)).toBe(false);
  });
});

// renderVmStatus turns the engine's status JSON into the human summary.
// Contract: every state names its next command, and the summary never
// throws on missing optional fields (older engines omit them).
describe('renderVmStatus', () => {
  const base: EngineVmStatus = {
    name: 'appliance',
    exists: true,
    running: true,
    pid: 4242,
    backend: 'wsl',
    clusterReady: true,
    hostPort: 8081,
    apiPort: 6443,
    registryPort: 5052,
  };
  const text = (s: EngineVmStatus) => renderVmStatus(s).join('\n');

  it('a ready VM shows the console URL, the app URL shape, and the dev-loop next step', () => {
    const out = text(base);
    expect(out).toContain('running');
    expect(out).toContain('http://api.appliance.localhost:8081');
    expect(out).toContain('<app>-<env>.appliance.localhost:8081');
    expect(out).toContain('appliance dev');
  });

  it('a stopped VM points at vm up / dev', () => {
    const out = text({ ...base, running: false, clusterReady: false, pid: undefined });
    expect(out).toContain('stopped');
    expect(out).toContain('appliance vm up');
  });

  it('names a system that is not in use, and how to delete it', () => {
    const systems = [
      { name: 'appliance-system-appliance-3.23', inUse: true, sizeBytes: 3e9 },
      { name: 'appliance-vm-appliance', inUse: false, sizeBytes: 2.5e9, dataFrom: '2026-12-29' },
    ];
    for (const state of [{}, { running: false }, { cluster: false, coreReady: true }]) {
      const out = text({ ...base, ...state, systems });
      expect(out).toContain("'appliance-vm-appliance' (2.5 GB) has a copy of your data from 2026-12-29");
      expect(out).toContain('no security fixes');
      expect(out).toContain('appliance vm upgrade --name appliance --delete-old');
      expect(out).not.toContain('appliance-system-appliance-3.23');
    }
    expect(text(base)).not.toContain('Other system');
  });

  it('does not tell to delete a system that was used after the change', () => {
    const usedSince = "'appliance-vm-appliance' was used after the VM had changed. What was done there is only there.";
    const systems = [
      { name: 'appliance-vm-appliance', inUse: false, sizeBytes: 2.5e9, dataFrom: '2026-12-29', usedSince },
    ];
    for (const state of [{}, { running: false }, { coreReady: true, phase: 'failed' }]) {
      const out = text({ ...base, ...state, systems });
      expect(out).toContain(`Other system (2.5 GB): ${usedSince}`);
      expect(out).not.toContain('--delete-old');
    }
    expect(text({ ...base, phase: 'failed', message: 'look out' })).toContain('Warning: look out');
  });

  it('warns of a stopped VM when nobody knows which system it uses', () => {
    const message = 'the VM has two systems, but the file that says which one it uses is missing';
    expect(text({ ...base, running: false, message, systems: [] })).toContain(`Warning: ${message}`);
  });

  it('every next step names the VM, unless it is the usual one', () => {
    const states = [
      { exists: false },
      { running: false },
      { coreReady: true, cluster: false },
      { clusterReady: false },
      {},
    ];
    for (const state of states) {
      const out = text({ ...base, name: 'two', dev: true, ...state });
      for (const [command] of out.matchAll(/appliance vm (?:up|shell|stop|console).*?(?=[`—]|$)/gm))
        expect(command).toContain('--name two');
      expect(text({ ...base, dev: true, ...state })).not.toContain('--name');
    }
  });

  it('a not-yet-created VM points at init', () => {
    const out = text({ ...base, exists: false, running: false, clusterReady: false });
    expect(out).toContain('not created yet');
    expect(out).toContain('appliance init');
  });

  it('a booting VM narrates the phase and points at the console', () => {
    const out = text({ ...base, clusterReady: false, phase: 'cluster', phaseDetail: 'importing images' });
    expect(out).toContain('starting');
    expect(out).toContain('cluster: importing images');
    expect(out).toContain('appliance vm console -f');
  });

  it('a VM whose start failed is not called starting, and says why', () => {
    const failed = { ...base, clusterReady: false, phase: 'failed', phaseDetail: 'port 8081 is in use\nat line 1' };
    const out = text(failed);
    expect(out).toContain('did not start');
    expect(out).toContain('Why: port 8081 is in use');
    expect(out).toContain('appliance vm up — starts it again');
    expect(out).not.toMatch(/line 1|starting|running/);
    expect(text({ ...failed, name: 'two', phaseDetail: undefined })).toContain('appliance vm up --name two');
  });

  it('a core-ready VM is usable without promising cluster URLs', () => {
    const out = text({ ...base, clusterReady: true, coreReady: true, cluster: false, phase: 'ready' });
    expect(out).toContain('core sandbox ready');
    expect(out).toContain('appliance vm shell');
    expect(out).toContain('provisioned lazily on first deploy');
    expect(out).not.toContain('appliance.localhost');
  });

  it('surfaces a backend availability warning without throwing on minimal payloads', () => {
    const out = text({
      name: 'appliance',
      exists: true,
      running: true,
      backend: 'wsl',
      clusterReady: true,
      message: 'WSL is not ready: kernel outdated\nsecond line',
    });
    expect(out).toContain('Warning: WSL is not ready: kernel outdated');
    expect(out).not.toContain('second line');
  });
});
