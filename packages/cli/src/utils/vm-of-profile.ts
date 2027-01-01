import * as fs from 'node:fs';
import * as path from 'node:path';
import { apiServerUrlForHostPort } from '@appliance.sh/helper';
import chalk from 'chalk';
import { localVmStates } from './cluster-registry.js';
import { profileForVm, readVmPorts, runUp, vmDir } from './microvm-up.js';
import { readProfiles } from './profile-store.js';
import { isOwnLogin, isVmLogin } from './vm-login.js';

/**
 * Before a deploy to a VM with a name of its own: starts it with its cluster
 * when it has no login yet, as after `appliance init --name`, when it is
 * stopped, or when its login has a port that it had before. This is what
 * `appliance vm up --cluster` does, and the default VM has it at every deploy.
 * Does nothing for a profile that is not of a VM here, or is a login to
 * another server.
 */
export async function startVmOfProfile(profile: string): Promise<void> {
  const vm = vmWithCluster(profile);
  // That address is used for every profile.
  if (!vm || process.env.APPLIANCE_API_URL) return;
  const login = readProfiles().profiles[profile];
  if (login) {
    if (!isOwnLogin(login.apiUrl, vm)) return;
    const isRight = isVmLogin(login.apiUrl, apiServerUrlForHostPort(readVmPorts(vm).hostPort));
    const isRunning = isRight && localVmStates().get(vm);
    if (isRight && isRunning === undefined) {
      const start = `appliance vm up --name ${vm} --cluster`;
      console.error(chalk.yellow(`Nothing says whether the VM '${vm}' is running. If it is not, start it: ${start}`));
    }
    if (isRight && isRunning !== false) return;
  }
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
