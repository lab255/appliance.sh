import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';

/*
 * What tells one process from every other, for the locks. The profiles lock
 * compares it with what packages/credential-store/src/profiles_lock.rs writes,
 * so both have to say the same of a process. A test there runs this file by
 * itself: it can only import what is part of Node.
 */

let ownBirth: string | null | undefined;

/** When a process began. Undefined where the system does not say, and always on Windows. */
export function birthOf(pid: number): string | undefined {
  if (pid === process.pid && ownBirth !== undefined) return ownBirth ?? undefined;
  const birth = readBirth(pid);
  if (pid === process.pid) ownBirth = birth ?? null;
  return birth;
}

function readBirth(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      // After the name, which can hold anything, the 20th field is the start in ticks since boot.
      const fields = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\)/s, '').trim().split(' ');
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return fields[19] && boot ? `${boot}/${fields[19]}` : undefined;
    }
    if (process.platform === 'darwin') {
      const env = { LC_ALL: 'C', TZ: 'UTC' };
      const { status, stdout } = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env });
      return (status === 0 && stdout.trim()) || undefined;
    }
  } catch {
    // Without it, the number alone decides.
  }
  return undefined;
}

/**
 * The time when a process began. To tell two processes apart `birthOf` is better.
 * On Windows it takes a second or so. Undefined if the system does not say, and
 * always on Linux.
 */
export function beganAt(pid: number): number | undefined {
  if (process.platform === 'darwin') return Date.parse(`${birthOf(pid)} UTC`) || undefined;
  if (process.platform !== 'win32') return undefined;
  const powershell = `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  // Get-Process does not say it of the processes of others.
  const ask = `([DateTimeOffset](Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate).ToUnixTimeMilliseconds()`;
  const { status, stdout } = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', ask], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  return status === 0 && /^\d+$/.test(stdout.trim()) ? Number(stdout) : undefined;
}

let thisComputer: string | null | undefined;

/**
 * Where a process number means the same process: this computer, and on Linux
 * also this container. It stays the same when the computer restarts. Undefined
 * if the system does not say.
 */
export function computerId(): string | undefined {
  if (thisComputer === undefined) thisComputer = readComputerId() || null;
  return thisComputer ?? undefined;
}

function readComputerId(): string | undefined {
  try {
    if (process.platform === 'win32') return process.env.COMPUTERNAME;
    if (process.platform === 'darwin') {
      // Not the name: a Mac can get another one from each network.
      const args = ['-rd1', '-c', 'IOPlatformExpertDevice'];
      const { stdout } = spawnSync('/usr/sbin/ioreg', args, { encoding: 'utf8' });
      return /"IOPlatformUUID" = "([^"]+)"/.exec(stdout)?.[1];
    }
    const machine = fs.readFileSync('/etc/machine-id', 'utf8').trim();
    return machine && `${os.hostname()} ${machine} ${fs.readlinkSync('/proc/self/ns/pid')}`;
  } catch {
    return undefined;
  }
}
