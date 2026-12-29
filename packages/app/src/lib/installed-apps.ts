import type { InstalledApp } from '@appliance.sh/sdk';
import type { EntitlementGrantPrompt, RuntimeOpenQuestion } from './host';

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

/** A yes to this question, for the next try. An older `appliance` does not say what is replaced, and takes no such option. */
export function yesTo({ replaces }: UnknownPublisherPrompt): { acceptUnknownPublisher: true; expectReplaced?: string } {
  return {
    acceptUnknownPublisher: true,
    ...(replaces !== undefined && { expectReplaced: replaces?.digest ?? 'none' }),
  };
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
