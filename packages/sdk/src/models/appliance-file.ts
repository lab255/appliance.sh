import { z } from 'zod';
import {
  applianceRuntimeConfig,
  applianceTypeContainerInput,
  applianceTypeDesktopInput,
  applianceTypeFrameworkInput,
  applianceTypeOtherInput,
} from './appliance';
import { applianceV2BinaryInput, applianceV2CompoundInput, applianceV2ContainerInput } from './appliance-v2';

/** Where editors find the schema of `appliance.json`. */
export const APPLIANCE_SCHEMA_URL = 'https://appliance.sh/schema/appliance.json';

const schemaField = { $schema: z.string().optional() };
const v1Fields = { ...applianceRuntimeConfig.shape, ...schemaField };

/**
 * The fields of an `appliance.json` with a manifest v1, and no others. The
 * models that run an app drop a field that they do not know, so a mistake in
 * the name of one is not noticed there.
 */
export const applianceV1FileInput = z.discriminatedUnion('type', [
  applianceTypeContainerInput.extend(v1Fields).strict(),
  applianceTypeFrameworkInput.extend(v1Fields).strict(),
  applianceTypeDesktopInput.extend(v1Fields).strict(),
  applianceTypeOtherInput.extend(v1Fields).strict(),
]);

/**
 * The fields of an `appliance.json` with a manifest v2. What they have to do
 * with each other is checked by `applianceV2Input` only.
 */
export const applianceV2FileInput: z.ZodType = z.discriminatedUnion('type', [
  applianceV2ContainerInput.extend(schemaField),
  applianceV2BinaryInput.extend(schemaField),
  applianceV2CompoundInput.extend(schemaField),
]);

/**
 * The manifest in a project's file. `$schema` is for editors: it belongs to the
 * file and not to the app, and an app file never has it.
 */
export function withoutSchemaField(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const { $schema, ...manifest } = raw as Record<string, unknown>;
  return $schema === undefined || typeof $schema === 'string' ? manifest : raw;
}

/** What can be in the file of a project. Each is a definition of its own in the schema. */
const FILE_KINDS = { 'manifest-v1': applianceV1FileInput, 'manifest-v2': applianceV2FileInput };

/** The JSON Schema of `appliance.json`, made from the models that check it. */
export function applianceFileSchema(): Record<string, unknown> {
  const { $schema, ...schema } = z.toJSONSchema(
    z.union(Object.entries(FILE_KINDS).map(([id, model]) => model.meta({ id }))),
    { target: 'draft-7', io: 'input' }
  );
  for (const kind of Object.values(schema.definitions ?? {})) if (typeof kind === 'object') delete kind.id;
  return {
    $schema,
    $id: APPLIANCE_SCHEMA_URL,
    title: 'appliance.json',
    description:
      'Says how to run a project (manifest v1), or what is in an app to package (manifest v2). ' +
      'This is the shape only: `appliance check` also checks what the fields have to do with each other.',
    ...schema,
  };
}
