import { z } from 'zod';
import { catalogueEntrySchema } from './catalogue';

/** Appliance's own catalogue, and the only one that can call a publisher official. */
export const ROOT_CATALOGUE_ID = 'appliance';

/** Parts of addresses, and `local` for the apps that came from a file. Never a catalogue. */
const RESERVED = new Set(['local', 'private', 'v1', 'v2']);

/**
 * The id of a catalogue. It has no dot, slash, colon, percent sign or capital,
 * so it is safe as one segment of an address. Check an id with this first.
 *
 * Never use an id, of a catalogue or of an app, as the whole name of a file or
 * folder: `con` and `nul` are ids, and devices on Windows. Put a fixed prefix
 * before it.
 */
export const catalogueIdSchema = z
  .string()
  .regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])$/, 'not a catalogue id')
  .refine((id) => !RESERVED.has(id), 'a reserved name, not a catalogue id');

export function isCatalogueId(value: unknown): value is string {
  return catalogueIdSchema.safeParse(value).success;
}

/** An app of a catalogue. The same app id in two catalogues is two different apps. */
export interface CatalogueAppId {
  catalogue: string;
  appId: string;
}

/** Reads `appliance/journal`, or `journal`, which means the same. Null when it is neither. */
export function parseCatalogueAppId(text: string): CatalogueAppId | null {
  const parts = text.split('/');
  if (parts.length > 2) return null;
  const appId = parts.pop()!;
  const catalogue = parts.pop() ?? ROOT_CATALOGUE_ID;
  if (!isCatalogueId(catalogue) || !catalogueEntrySchema.shape.appId.safeParse(appId).success) return null;
  return { catalogue, appId };
}

export function formatCatalogueAppId({ catalogue, appId }: CatalogueAppId): string {
  return `${catalogue}/${appId}`;
}
