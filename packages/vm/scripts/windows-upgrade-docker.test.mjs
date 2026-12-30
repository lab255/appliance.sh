import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { isFirewallFault, LOG_ON_FAILURE, logIn, startReleased, wait } from './windows-upgrade-docker.mjs';

const START = 'failed to start daemon: Error initializing network controller: ';
const BRIDGE = `${START}error obtaining controller instance: failed to register "bridge" driver: `;
// Lines from the logs of real VMs.
const FAULTS = [
  `${BRIDGE}unable to insert jump to DOCKER-CT rule in DOCKER-FORWARD chain:  (iptables failed: iptables --wait -t filter -I DOCKER-FORWARD -j DOCKER-CT: iptables v1.8.11 (nf_tables): Chain 'DOCKER-CT' does not exist`,
  `${BRIDGE}unable to add return rule in DOCKER-ISOLATION-STAGE-2 chain:  (iptables failed: iptables --wait -A DOCKER-ISOLATION-STAGE-2 -j RETURN: iptables v1.8.11 (nf_tables):  RULE_APPEND failed (No such file or directory): rule in chain DOCKER-ISOLATION-STAGE-2`,
  `${BRIDGE}failed to create FILTER chain DOCKER: iptables failed: iptables --wait -t filter -N DOCKER: iptables: Chain already exists.`,
  `${BRIDGE}failed to create FILTER chain DOCKER: iptables failed: iptables --wait -t filter -N DOCKER: iptables v1.8.11 (nf_tables):  CHAIN_USER_ADD failed (File exists): chain DOCKER`,
  `${START}error creating default "bridge" network: failed to add default-drop rule: Unable to enable DEFAULT FWD rule:  (iptables failed: iptables --wait -t filter -A DOCKER ! -i docker0 -o docker0 -j DROP: iptables: No chain/target/match by that name.`,
];
const OTHERS = [
  '',
  'tail: /var/log/appliance-docker.log: No such file or directory',
  'time="2026-12-29T09:28:02Z" level=info msg="API listen on /var/run/docker.sock"',
  'failed to start daemon: error initializing graphdriver: driver not supported: overlay2',
  'failed to start daemon, ensure docker is not running or delete /var/run/docker.pid: process with PID 9 is still running',
  `${BRIDGE}failed to create NAT chain DOCKER: iptables failed: iptables --wait -t nat -N DOCKER: iptables v1.8.11 (nf_tables): Could not fetch rule set generation id: Permission denied (you must be root)`,
  `${BRIDGE}unable to enable forwarding: open /proc/sys/net/ipv4/ip_forward: read-only file system`,
  // Only a note on the way, and not why it ended.
  `level=warning msg="iptables failed: Chain 'DOCKER-CT' does not exist"\nfailed to start daemon: error while opening volume store metadata database: timeout`,
  // It ended with the fault once, and then with something else.
  `${FAULTS[0]}\nfailed to start daemon: no space left on device`,
  `${FAULTS[0]}\nfailed to start daemon, ensure docker is not running or delete /var/run/docker.pid: process with PID 9 is still running`,
];
const silent = (log) => `DOCKER DOES NOT ANSWER\nprocesses of dockerd: none\n${log}\n`;

test('knows the firewall fault, and nothing else', () => {
  for (const log of FAULTS) assert.equal(isFirewallFault(silent(`some line\n${log}\nTry iptables -h`)), true, log);
  for (const log of OTHERS) assert.equal(isFirewallFault(silent(log)), false, log);
});

/** Starts a VM that answers with each of `outputs` in turn. */
function trial(...outputs) {
  const did = [];
  const shown = [];
  let error;
  try {
    startReleased({
      start: () => did.push('start'),
      stop: () => did.push('stop'),
      ask: () => outputs.shift(),
      show: (text) => shown.push(text),
      note: () => did.push('note'),
    });
  } catch (caught) {
    error = caught.message;
  }
  return { did: did.join(' '), shown, error };
}

test('starts a VM once when Docker answers', () => {
  assert.deepEqual(trial('DOCKER ANSWERS\n'), { did: 'start', shown: [], error: undefined });
});

test('starts it once more after the firewall fault, and says so', () => {
  const { did, shown, error } = trial(silent(FAULTS[0]), 'DOCKER ANSWERS\n');
  assert.deepEqual([did, error], ['start note stop start', undefined]);
  assert.match(shown.join(), /DOCKER-CT/);
});

test('never starts it a third time', () => {
  const { did, shown, error } = trial(silent(FAULTS[0]), silent(FAULTS[1]), 'DOCKER ANSWERS\n');
  assert.equal(did, 'start note stop start');
  assert.match(error, /also after a second start/);
  assert.equal(shown.length, 2);
});

test('fails at once after anything else, and shows the log', () => {
  for (const out of [...OTHERS.map(silent), 'the VM is not running']) {
    const { did, shown, error } = trial(out, 'DOCKER ANSWERS\n');
    assert.equal(did, 'start', out);
    assert.match(error, /Docker does not answer/);
    assert.ok(shown.join().includes(out.trim()), out);
  }
});

test(
  'what runs in the VM waits, and shows the log only without an answer',
  { skip: process.platform === 'win32' },
  () => {
    const folder = mkdtempSync(join(tmpdir(), 'docker-'));
    const ask = (docker, input = wait(3)) => {
      for (const [name, text] of [
        ['docker', docker],
        ['timeout', 'shift; exec "$@"'],
        ['pidof', 'exit 1'],
        ['tail', `echo "${FAULTS[2].replaceAll('"', '\\"')}"`],
      ]) {
        writeFileSync(join(folder, name), `#!/bin/sh\n${text}\n`);
        chmodSync(join(folder, name), 0o755);
      }
      const env = { ...process.env, PATH: `${folder}${delimiter}${process.env.PATH}` };
      return spawnSync('/bin/sh', ['-s'], { input, env, encoding: 'utf8' });
    };
    try {
      assert.equal(ask('exit 0').stdout, 'DOCKER ANSWERS\n');
      assert.equal(logIn(ask('exit 0').stdout), undefined);
      // The first answer comes after a while.
      assert.equal(ask(`[ -f ${folder}/asked ] || { : > ${folder}/asked; exit 1; }`).stdout, 'DOCKER ANSWERS\n');
      const log = logIn(ask('exit 1').stdout);
      assert.match(log, /dockerd: none/);
      assert.equal(isFirewallFault(log), true);
      // A script that uses Docker ends at the first command that fails, with its code.
      const script = `${LOG_ON_FAILURE}\necho one\ndocker build || exit 7\necho two\n`;
      const { status, stdout } = ask('exit 1', script);
      assert.deepEqual([status, stdout.split('\n')[0]], [7, 'one']);
      assert.match(logIn(stdout), /dockerd: none/);
      assert.ok(!stdout.split('\n').includes('two'));
      assert.equal(ask('exit 1', script.replace(' || exit 7', '')).status, 1);
      assert.equal(ask('exit 0', script).stdout, 'one\ntwo\n');
    } finally {
      rmSync(folder, { recursive: true });
    }
  }
);
