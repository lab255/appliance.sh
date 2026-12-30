// For the tests that open the app: what they may do, and where.

/** Send a signal to one program. 0, for one that was not found, would be this test and all beside it. */
export function signal(pid, name) {
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error(`there is no program to send ${name} to`);
  process.kill(pid, name);
}

/** On a computer that GitHub made for this run alone. One of someone's own can run its jobs too. */
export const isHosted = (variables) =>
  variables.GITHUB_ACTIONS === 'true' && variables.RUNNER_ENVIRONMENT === 'github-hosted';
