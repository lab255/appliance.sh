import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { dockerFailure, parseDevcontainerUp, parseDockerPort, sameMountPath, waitForDocker } from './sandbox.js';

// The stand-in for the engine is a shell script.
it.skipIf(process.platform === 'win32')('says at once that a VM has given up on Docker, and what to do', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-failed-'));
  const engine = path.join(dir, 'engine');
  const standIn = (docker: number, said: string) =>
    fs.writeFileSync(
      engine,
      `#!/bin/sh\ncase "$*" in *'docker version'*) exit ${docker} ;; *appliance-docker-failed*) ${said} ;; esac\n`,
      { mode: 0o755 }
    );
  vi.stubEnv('APPLIANCE_VM', engine);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    standIn(1, 'echo Docker is not running');
    await expect(waitForDocker('mine', 60_000)).rejects.toThrow(
      /not running in VM 'mine'.*vm stop --name mine\n.*vm up --name mine\n/s
    );
    // It is only not there yet.
    standIn(1, 'exit 1');
    expect(dockerFailure('mine')).toBeUndefined();
    await expect(waitForDocker('mine', 0)).rejects.toThrow('never became ready');
    standIn(0, 'exit 1');
    await waitForDocker('mine', 0);
    // The VM does not answer.
    standIn(1, 'exec sleep 20');
    const began = Date.now();
    expect(dockerFailure('mine', 300)).toBeUndefined();
    expect(Date.now() - began).toBeLessThan(5_000);
  } finally {
    log.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('sameMountPath', () => {
  it('matches the engine-persisted extended-length form against the plain path on win32', () => {
    // The engine canonicalizes devMount, which on Windows persists the
    // `\\?\C:\…` form; a naive equality would force a VM restart per run.
    expect(sameMountPath('\\\\?\\C:\\Users\\Jo\\proj', 'C:\\Users\\Jo\\proj', 'win32')).toBe(true);
  });

  it('is case-insensitive on win32 only', () => {
    expect(sameMountPath('C:\\Users\\Jo\\Proj', 'c:\\users\\jo\\proj', 'win32')).toBe(true);
    expect(sameMountPath('/home/jo/Proj', '/home/jo/proj', 'linux')).toBe(false);
  });

  it('differs on genuinely different folders and handles nulls', () => {
    expect(sameMountPath('\\\\?\\C:\\a', 'C:\\b', 'win32')).toBe(false);
    expect(sameMountPath(null, 'C:\\a', 'win32')).toBe(false);
    expect(sameMountPath(null, null, 'win32')).toBe(true);
  });
});

describe('parseDevcontainerUp', () => {
  it('parses a success result with a container id', () => {
    const out =
      '{"outcome":"success","containerId":"abc123","remoteUser":"node","remoteWorkspaceFolder":"/workspaces/app"}';
    expect(parseDevcontainerUp(out)).toEqual({
      outcome: 'success',
      containerId: 'abc123',
      remoteUser: 'node',
      remoteWorkspaceFolder: '/workspaces/app',
    });
  });

  it('takes the LAST result object when stdout carries leading noise', () => {
    const out = ['{"some":"unrelated"}', 'plain log line', '{"outcome":"success","containerId":"deadbeef"}'].join('\n');
    expect(parseDevcontainerUp(out)?.containerId).toBe('deadbeef');
  });

  it('surfaces a non-success outcome + message', () => {
    const out = '{"outcome":"error","message":"build failed","description":"…"}';
    const r = parseDevcontainerUp(out);
    expect(r?.outcome).toBe('error');
    expect(r?.message).toBe('build failed');
  });

  it('returns null when no result object is present', () => {
    expect(parseDevcontainerUp('')).toBeNull();
    expect(parseDevcontainerUp('just some progress text\nno json here')).toBeNull();
  });
});

describe('parseDockerPort', () => {
  it('parses tcp mappings and dedupes the IPv4/IPv6 pair', () => {
    const out = ['3000/tcp -> 0.0.0.0:8201', '3000/tcp -> [::]:8201', '5432/tcp -> 0.0.0.0:8202'].join('\n');
    expect(parseDockerPort(out)).toEqual([
      { containerPort: 3000, hostPort: 8201 },
      { containerPort: 5432, hostPort: 8202 },
    ]);
  });

  it('ignores udp mappings and blank lines', () => {
    const out = ['', '53/udp -> 0.0.0.0:8203', '8080/tcp -> 0.0.0.0:8204', ''].join('\n');
    expect(parseDockerPort(out)).toEqual([{ containerPort: 8080, hostPort: 8204 }]);
  });

  it('returns empty for output with no published ports', () => {
    expect(parseDockerPort('')).toEqual([]);
  });
});
