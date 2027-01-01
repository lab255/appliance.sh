import * as fs from 'node:fs';
import * as path from 'node:path';
import { localVmStates } from './cluster-registry.js';
import { profileForVm, runUp, vmDir } from './microvm-up.js';
import { readProfiles } from './profile-store.js';
import { isOwnLogin } from './vm-login.js';

/**
 * Before a deploy to a VM with a name of its own: starts it with its cluster
 * when it has no login yet, as after `appliance init --name`, or when it is
 * stopped. The default VM has this at every deploy. Does nothing for a
 * profile that is not of a VM here, or is a login to another server.
 */
export async function startVmOfProfile(profile: string): Promise<void> {
  const vm = vmWithCluster(profile);
  if (!vm) return;
  const login = readProfiles().profiles[profile];
  if (login && (!isOwnLogin(login.apiUrl, vm) || localVmStates().get(vm) !== false)) return;
  await runUp(vm, undefined, 900, {}, { showDeployHint: false, cluster: true, keepActive: true });
}

/** The VM that a profile is named after, if it is there and can have a cluster. */
function vmWithCluster(profile: string): string | null {
  const vm = profile.replace(/^microvm-/, '');
  if (profileForVm(vm) !== profile || profile === vm) return null;
  try {
    const { runtime, agentOnly } = JSON.parse(fs.readFileSync(path.join(vmDir(vm), 'vm.json'), 'utf8'));
    return runtime || agentOnly ? null : vm;
  } catch {
    return null;
  }
}
