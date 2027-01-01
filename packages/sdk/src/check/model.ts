import type { z } from 'zod';

/* What a model allows at a place in a file: its fields, its values, its limits. */

interface Definition {
  type: string;
  innerType?: z.ZodType;
  getter?: () => z.ZodType;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  valueType?: z.ZodType;
  options?: z.ZodType[];
  discriminator?: string;
  values?: unknown[];
  entries?: Record<string, unknown>;
}

const definition = (model: z.ZodType): Definition => model._zod.def as unknown as Definition;
const own = <T>(record: Record<string, T> | undefined, key: PropertyKey): T | undefined =>
  record && Object.hasOwn(record, key) ? record[key as string] : undefined;

/** The value at a place in a file, or undefined. */
export const valueAt = (value: unknown, path: readonly PropertyKey[]): unknown =>
  path.reduce<unknown>(
    (at, key) => (typeof at === 'object' && at !== null ? own(at as Record<string, unknown>, key) : undefined),
    value
  );

/** The model of a value, without what is around it; of several, the one that the value is meant for. */
function inner(model: z.ZodType, value: unknown): z.ZodType {
  const { innerType, getter, options, discriminator } = definition(model);
  if (innerType) return inner(innerType, value);
  if (getter) return inner(getter(), value);
  const kind = discriminator && valueAt(value, [discriminator]);
  const meant = options?.find((option) => choicesOf(own(definition(option).shape, discriminator ?? '')).includes(kind));
  return meant ?? model;
}

/** The model at a place in a file, or undefined where it knows none. */
export function modelAt(model: z.ZodType, file: unknown, path: readonly PropertyKey[]): z.ZodType | undefined {
  let value = file;
  let at = inner(model, value);
  for (const key of path) {
    const { shape, element, valueType } = definition(at);
    const next = own(shape, key) ?? element ?? valueType;
    if (!next) return undefined;
    value = valueAt(value, [key]);
    at = inner(next, value);
  }
  return at;
}

/** The names of the fields that an object can have. */
export const fieldsOf = (model: z.ZodType | undefined): string[] =>
  Object.keys((model && definition(model).shape) ?? {});

/** The values to choose from, also of the field that decides between objects. */
export function choicesOf(model: z.ZodType | undefined, field?: PropertyKey): unknown[] {
  if (!model) return [];
  const { values, entries, options } = definition(model);
  if (field !== undefined) return (options ?? []).flatMap((option) => choicesOf(own(definition(option).shape, field)));
  return values ?? Object.values(entries ?? {});
}

/** The smallest and the largest whole number. */
export function limitsOf(model: z.ZodType | undefined): [min: number, max: number] {
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = (model?._zod.bag ?? {}) as Record<string, number>;
  return [
    exclusiveMinimum === undefined ? minimum : exclusiveMinimum + 1,
    exclusiveMaximum === undefined ? maximum : exclusiveMaximum - 1,
  ];
}

/** The name that somebody meant: one or two letters apart, or two of them in the other order. */
export function nearest(name: string, names: readonly string[]): string | undefined {
  const most = name.length > 4 ? 2 : 1;
  let best: string | undefined;
  let least = most + 1;
  for (const candidate of names) {
    if (Math.abs(candidate.length - name.length) > most) continue;
    const distance = apart(name.toLowerCase(), candidate.toLowerCase());
    if (distance < least) [best, least] = [candidate, distance];
  }
  return best;
}

function apart(a: string, b: string): number {
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i += 1) {
    rows.push([i]);
    for (let j = 1; j <= b.length; j += 1) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + same);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
      }
    }
  }
  return rows[a.length][b.length];
}
