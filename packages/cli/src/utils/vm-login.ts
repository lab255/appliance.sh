import * as fs from 'node:fs';
import * as path from 'node:path';
import { apiServerUrlForHostPort } from '@appliance.sh/helper';
import { DEFAULT_VM_NAME, LEGACY_MICROVM_PROFILE, profileForVm, vmDir } from './microvm-up.js';
import type { ProfilesFile } from './profile-store.js';

// A login with the name that a VM's own would have (`local`, `microvm-dev`)
// can belong to any server: `appliance login` takes every name. Only its
// address says whose it is.

/** Whether a saved login is for the server at `vmUrl`: the same protocol, host
 *  name, port and path. A missing or damaged address is not. */
export function isVmLogin(savedUrl: string | undefined, vmUrl: string | null): boolean {
  try {
    return vmUrl !== null && new URL(savedUrl ?? '').href === new URL(vmUrl).href;
  } catch {
    return false;
  }
}

/** The port of a login to the server of a VM on this computer, or null when it is to another server. */
function vmLoginPort(savedUrl: string | undefined): number | null {
  try {
    const port = Number(new URL(savedUrl ?? '').port || 80);
    return isVmLogin(savedUrl, apiServerUrlForHostPort(port)) ? port : null;
  } catch {
    return null;
  }
}

/** Whether a saved login is this VM's own. It can have a port that the VM had
 *  before, but not one that another VM has: then it is a login to that VM. When
 *  two VMs have the same port, it is not known whose it is. */
export function isOwnLogin(savedUrl: string | undefined, vm: string): boolean {
  const port = vmLoginPort(savedUrl);
  if (port === null) return false;
  const owners = vmsAtPort(port);
  return owners.every((owner) => owner === vm);
}

function vmsAtPort(port: number): string[] {
  const root = path.dirname(vmDir(DEFAULT_VM_NAME));
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((vm) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, vm, 'vm.json'), 'utf8')).hostPort === port;
    } catch {
      return false;
    }
  });
}

/** Refuse to go on while another VM has the port of this one: a key could go
 *  to the wrong one, or be saved for it. */
export function checkVmPort(vm: string, outcome: string): void {
  let port: number;
  try {
    port = JSON.parse(fs.readFileSync(path.join(vmDir(vm), 'vm.json'), 'utf8')).hostPort;
  } catch {
    return; // A VM that is still to be made gets a port of its own.
  }
  const vms = vmsAtPort(port);
  if (vms.length < 2) return;
  throw new Error(
    `${namesOfVms(vms)} have the same port ${port}, so it is not known which one answers there. ${outcome} ` +
      `Stop them, and give one of them another \`hostPort\` in its vm.json in ${path.dirname(vmDir(vm))}.`
  );
}

export const namesOfVms = (vms: string[]) => `the VMs ${vms.map((vm) => `'${vm}'`).join(' and ')}`;

/** The profiles that a key of this VM is saved to. */
export function profilesForVm(vm: string): string[] {
  return vm === DEFAULT_VM_NAME ? [profileForVm(vm), LEGACY_MICROVM_PROFILE] : [profileForVm(vm)];
}

/** Which addresses these logins have, and how to go on without losing one. */
export function describeOtherLogins(
  names: string[],
  file: ProfilesFile,
  next = 'run this again'
): { have: string; remedy: string } {
  const have = names.map((name) => {
    const { apiUrl } = file.profiles[name];
    const port = vmLoginPort(apiUrl);
    const owners = port === null ? [] : vmsAtPort(port);
    const whose = owners.length > 1 ? `the port of ${namesOfVms(owners)}` : `which is the VM '${owners[0]}'`;
    return `'${name}' has ${shownAddress(apiUrl)}${owners.length ? `, ${whose}` : ''}`;
  });
  return {
    have: `the profile ${have.join(', and ')}`,
    remedy:
      `To keep that login, save it under another name with \`appliance login --profile <name>\`. ` +
      `Then remove ${names.map((name) => `'${name}'`).join(' and ')} with \`appliance profile remove <name>\`, and ${next}.`,
  };
}

/** Refuse to save a key of this VM to these profiles while one of them is a login to another server. */
export function checkVmLogins(
  vm: string,
  file: ProfilesFile,
  outcome: string,
  names = profilesForVm(vm),
  next?: string
): void {
  checkVmPort(vm, outcome);
  const others = names.filter((name) => file.profiles[name] && !isOwnLogin(file.profiles[name].apiUrl, vm));
  if (others.length === 0) return;
  const { have, remedy } = describeOtherLogins(others, file, next);
  throw new Error(`The VM '${vm}' cannot save its key: ${have}. ${outcome} ${remedy}`);
}

/** An address to show: only its origin, because a password or a key can be in the rest. */
export function shownAddress(savedUrl: string | undefined): string {
  try {
    const { protocol, host, pathname, search, hash } = new URL(savedUrl ?? '');
    return `${protocol}//${host}${/^\/?$/.test(pathname + search + hash) ? '' : ' with a path'}`;
  } catch {
    return 'an address that is missing or damaged';
  }
}
