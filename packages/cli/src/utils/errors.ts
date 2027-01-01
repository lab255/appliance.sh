import chalk from 'chalk';
import { activeProfileName } from './credentials.js';

/** True when the error is @inquirer/prompts' Ctrl-C cancellation —
 *  cosmetically an abort, not a failure worth a red stack trace. */
export function isPromptCancel(error: unknown): boolean {
  return error instanceof Error && error.name === 'ExitPromptError';
}

/** One-line remediation hint for the most common API/network failure
 *  shapes, or null when the raw message has to speak for itself. Order
 *  matters: more specific shapes are matched before the broad network
 *  catch-all so each failure points at the exact fix. */
export function remediationHint(message: string, apiUrl?: string, profile?: string): string | null {
  if (/not logged in|no credentials|no active profile|credentials not found/i.test(message)) {
    return 'Not logged in — run `appliance login` (or `appliance vm up --cluster` for the local runtime), then retry.';
  }
  if (/\b401\b|unauthoriz|signature|invalid key/i.test(message)) {
    return 'Authentication failed — run `appliance login` to refresh credentials, or check the active profile with `appliance whoami`.';
  }
  if (/\b403\b|forbidden/i.test(message)) {
    return 'This API key is not allowed to do that — check which profile is active with `appliance whoami`.';
  }
  if (/environment busy/i.test(message)) {
    return (
      'Another deployment here has not finished — wait for it. If it was interrupted (the runtime stopped, say), clear it with ' +
      `\`appliance deployment cancel <project> <environment> --force${profile ? ` --profile ${inQuotes(profile)}` : ''}\`, then retry.`
    );
  }
  if (/kubeconfig/i.test(message)) {
    return 'No kubeconfig for this runtime — bring it up with `appliance vm up`, which writes the kubeconfig.';
  }
  if (/no such (host|cluster)|cluster .*not (found|exist|running)|does not exist/i.test(message)) {
    return 'The local runtime is not running — start it with `appliance vm up` (`appliance vm status` shows what is missing).';
  }
  if (/buildkit|buildctl/i.test(message)) {
    return 'The BuildKit builder is not reachable — is the microVM up? `appliance vm up` brings it back (first-time setup: `appliance init`).';
  }
  // Only what is about the Docker of this computer: `appliance up` uses the one in the VM.
  if (/connect to the docker daemon/i.test(message)) {
    const start = process.platform === 'win32' ? 'open Docker Desktop' : '`colima start`, or open Docker Desktop';
    return `The container runtime is not reachable — start it (${start}), then re-run (\`appliance doctor\` checks the host prerequisites).`;
  }
  if (/\b5\d\d\b|bad gateway|gateway timeout|service unavailable/i.test(message)) {
    return `The api-server${apiUrl ? ` at ${apiUrl}` : ''} returned a server error — it may still be starting; wait a moment and retry, or check it with \`appliance test\`.`;
  }
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|socket hang up|abort|not reachable/i.test(message)) {
    return `Could not reach the api-server${apiUrl ? ` at ${apiUrl}` : ''} — is it running? \`appliance test\` runs connection diagnostics.`;
  }
  return null;
}

/** A value as it goes into a command that is shown, in quotes when it needs them. */
export function inQuotes(value: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[\w./:-]+$/.test(value) || (platform === 'win32' && /^[\w./:\\-]+$/.test(value))) return value;
  if (platform !== 'win32') return `'${value.replace(/'/g, `'\\''`)}'`;
  // The Command Prompt knows double quotes only, in which PowerShell still reads these two.
  return /[$`"]/.test(value) ? `'${value.replace(/'/g, "''")}'` : `"${value}"`;
}

/** Print an error in the CLI's standard shape (red message + dim
 *  remediation hint) and set a non-zero exit code. Prompt
 *  cancellations get a quiet "Cancelled." and the conventional 130. */
export function printCliError(error: unknown, opts?: { apiUrl?: string; profile?: string }): void {
  if (isPromptCancel(error)) {
    console.error(chalk.dim('Cancelled.'));
    process.exitCode = 130;
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error(chalk.red(message));
  const hint = remediationHint(message, opts?.apiUrl, opts?.profile ?? activeProfileName());
  if (hint) console.error(chalk.dim(hint));
  process.exitCode = 1;
}
