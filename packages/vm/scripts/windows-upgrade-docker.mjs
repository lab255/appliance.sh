// What windows-upgrade.mjs does when Docker does not answer in a VM.
import assert from 'node:assert/strict';

const ANSWERS = 'DOCKER ANSWERS';
const SILENT = 'DOCKER DOES NOT ANSWER';
/** Runs in the VM. Says that Docker does not answer, and shows its log, up to the end of the output. */
export const LOG = `
timeout 10 docker info >/dev/null 2>&1 || {
  echo '${SILENT}'
  echo "It is $(date). Processes of dockerd: $(pidof dockerd || echo none)"
  ls -l /var/log/appliance-docker.log 2>&1
  tail -n 60 /var/log/appliance-docker.log 2>&1
}
`;
/** Waits until Docker answers, for `seconds`. */
export const wait = (seconds = 120) => `
end=$(($(date +%s) + ${seconds}))
while :; do
  timeout 10 docker info >/dev/null 2>&1 && { echo '${ANSWERS}'; exit 0; }
  [ $(date +%s) -lt $end ] || break
  sleep 1
done
${LOG}`;
/** Before a script that uses Docker: shows the same when a command of it fails. */
export const LOG_ON_FAILURE = `
log() { ${LOG} }
trap 'code=$?; set +e; [ $code = 0 ] || log; exit $code' EXIT
set -e
`;
/** The log that is in the output of `LOG`, or nothing when Docker answered. */
export const logIn = (out) => (out.includes(SILENT) ? out.slice(out.indexOf(SILENT)).trim() : undefined);

/**
 * k3s writes its firewall rules at the same moment as Docker, and can take away
 * a chain that Docker has just made, or make one first. Docker ends then.
 */
export function isFirewallFault(log) {
  const last = log
    .split('\n')
    .filter((line) => line.startsWith('failed to start daemon'))
    .at(-1);
  return (
    /^failed to start daemon: Error initializing network controller: .*\biptables failed: /.test(last ?? '') &&
    /Chain '[^']+' does not exist|No chain\/target\/match by that name|Chain already exists|CHAIN_USER_ADD failed \(File exists\)|RULE_APPEND failed \(No such file or directory\)/.test(
      last
    )
  );
}

/**
 * Starts a VM with the released 1.70.0, which starts Docker only once. After the
 * firewall fault, and after no other, the VM is started once more. Later versions
 * start Docker again themselves, so they get no second start here.
 *
 * `ask` runs `wait()` in the VM and gives its whole output.
 */
export function startReleased({ start, stop, ask, show, note }) {
  for (const again of [false, true]) {
    start();
    const out = ask();
    if (out.includes(ANSWERS)) return;
    show(logIn(out) ?? `No answer from the VM about Docker:\n${out}`);
    const known = isFirewallFault(out);
    assert.ok(
      known && !again,
      `Docker does not answer in the VM of 1.70.0${again ? ', also after a second start' : ''}`
    );
    note('Docker of 1.70.0 lost its firewall rules to the cluster, a known fault. The VM was started once more.');
    stop();
  }
}
