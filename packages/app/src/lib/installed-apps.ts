import type { InstalledApp } from '@appliance.sh/sdk';
import type { EntitlementGrantPrompt, InstallAnswers, InstalledAppsHost, RuntimeOpenQuestion } from './host';

export interface UnknownPublisherPrompt {
  appId: string;
  name: string;
  version: string;
  license: string;
  source: string;
  digest: string;
  signature: 'valid' | 'unsigned' | 'invalid';
  publisher: string;
  controlsSummary: InstalledApp['controlsSummary'];
  /** An installed app of the same name, whose data it gets. `workspace`: the other one that has it, so that both stay. */
  replaces?: { name: string; version: string; digest: string; workspace?: string } | null;
}

/** A yes to this question, for the next try. An older `appliance` does not say what is replaced, and takes no such options. */
export function yesTo({ digest, replaces }: UnknownPublisherPrompt): InstallAnswers {
  return {
    acceptUnknownPublisher: true,
    ...(replaces !== undefined && { expectDigest: digest, expectReplaced: replaces?.digest ?? 'none' }),
  };
}

/** If there is another file by now, nothing was agreed to about that: then it is asked about from the start. */
export async function installAgreed(
  apps: Pick<InstalledAppsHost, 'installBundle'>,
  source: string,
  target: string,
  answers: InstallAnswers
): Promise<InstalledApp> {
  try {
    return await apps.installBundle(source, target, answers);
  } catch (cause) {
    const { expectDigest } = answers;
    // As `appliance` says it about the digest that it was given.
    const isOther = expectDigest && errorMessage(cause, '').includes(`Install refused: expected ${expectDigest}`);
    if (!isOther) throw cause;
    return apps.installBundle(source, target, { acceptUnknownPublisher: false });
  }
}

const UNKNOWN_PREFIX = 'UNKNOWN_PUBLISHER:';
const GRANT_PREFIX = 'ENTITLEMENT_GRANT_REQUIRED:';

export function errorMessage(cause: unknown, fallback: string): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.trim() ? message : fallback;
}

export function parseUnknownPublisherError(cause: unknown): UnknownPublisherPrompt | null {
  const message = cause instanceof Error ? cause.message : String(cause);
  const offset = message.indexOf(UNKNOWN_PREFIX);
  if (offset < 0) return null;
  try {
    const value = JSON.parse(message.slice(offset + UNKNOWN_PREFIX.length)) as UnknownPublisherPrompt;
    if (!value || typeof value !== 'object' || typeof value.appId !== 'string' || typeof value.digest !== 'string') {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

export function parseEntitlementGrantError(cause: unknown): EntitlementGrantPrompt | null {
  const message = cause instanceof Error ? cause.message : String(cause);
  const offset = message.indexOf(GRANT_PREFIX);
  if (offset < 0) return null;
  try {
    const value = JSON.parse(message.slice(offset + GRANT_PREFIX.length)) as EntitlementGrantPrompt;
    if (
      !value ||
      typeof value !== 'object' ||
      typeof value.appId !== 'string' ||
      !Array.isArray(value.grants) ||
      !Array.isArray(value.requiredGrantIds)
    ) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

export function promptForOpening({ subject, shown }: RuntimeOpenQuestion): UnknownPublisherPrompt {
  const { appId, name, version, digest, signature, publisher } = subject;
  return { appId, name, version, digest, signature, publisher, ...shown };
}
