import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Ajv from 'ajv';
import deprecated from 'spdx-license-ids/deprecated.json';
import { describe, expect, it } from 'vitest';
import { applianceFullInput, applianceV2Input, withoutSchemaField } from '../models';
import { applianceFileSchema } from '../models/appliance-file';
import { ROWS, SAID_BY_THE_COMMAND, V1, V1_FOLDER, V2, V2_FOLDER, type Row } from './check.data';
import { checkFolder, checkManifest, jsonMistake, manifestProblem, type ManifestProblem, type ProjectFolder } from '.';
import { hasRule } from './check';
import { OLD_LICENSES } from './license';
import { SENTENCES, VALUES } from './sentences';

const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const rawOf = ({ raw, v1, v2 }: Row) => json(raw ?? (v1 ? { ...V1, ...v1 } : { ...V2, ...v2 }));
const codeOf = (key: string) => key.split(':')[0];

/** A folder that is only said to be there. */
function folderOf(files: Record<string, string>): ProjectFolder {
  const names = Object.keys(files);
  const entries = (path: string) => {
    const inside = names.filter((name) => !path || name.startsWith(`${path}/`));
    const first = inside.map((name) => name.slice(path ? path.length + 1 : 0).split('/'));
    return [...new Map(first.map((parts) => [parts[0], parts])).values()].map(([name, ...more]) => {
      const text = files[path ? `${path}/${name}` : name];
      const kind = more.length ? 'folder' : text.startsWith('->') ? 'link' : 'file';
      return { name, kind, size: text?.length ?? 0 } as const;
    });
  };
  return {
    entries,
    look: (path) => {
      if (files[path]?.startsWith('-> ..')) return 'outside';
      if (files[path]?.startsWith('->')) return 'link';
      if (files[path] !== undefined) return 'file';
      return names.some((name) => name.startsWith(`${path}/`)) ? 'folder' : undefined;
    },
    text: (path, bytes) => files[path]?.slice(0, bytes),
  };
}

function check(row: Row): ManifestProblem[] {
  if (row.text !== undefined) {
    return [manifestProblem('file.not-json', [], 'appliance.json', jsonMistake(row.text))];
  }
  const raw = rawOf(row);
  const found = checkManifest(raw, { here: row.here });
  return [...found, ...checkFolder(raw, folderOf(row.folder ?? (row.v1 ? V1_FOLDER : V2_FOLDER)), found)];
}

const isRefused = (raw: unknown) =>
  (raw as { manifest?: unknown }).manifest === 'v2'
    ? !applianceV2Input.safeParse(withoutSchemaField(raw)).success
    : !applianceFullInput.safeParse(raw).success;

describe('each sentence', () => {
  it.each(ROWS.map((row) => [row.key, row.says, row] as const))('%s: %s', (key, says, row) => {
    const problems = check(row);
    // One mistake, one sentence.
    expect(problems).toEqual([
      {
        code: key === 'field.type:number' && row.path === 'port' ? 'port.invalid' : codeOf(key),
        level: expect.any(String),
        path: row.path,
        message: says,
      },
    ]);
    expect(problems[0].code).not.toBe('other');
  });

  it('has a broken file', () => {
    const rows = new Set([...ROWS.map(({ key }) => key), ...SAID_BY_THE_COMMAND, 'other']);
    expect([...Object.keys(SENTENCES), ...Object.keys(VALUES)].filter((key) => !rows.has(key))).toEqual([]);
  });

  it('is there for each rule of the model', () => {
    const source = readFileSync(join(__dirname, '../models/appliance-v2.ts'), 'utf8');
    const rules = source.slice(source.indexOf('const protectedMountPaths'));
    const messages = [...rules.matchAll(/message:\s*(?:'([^']+)'|`([^`]+)`)/g)].map(
      ([, text, template]) => text ?? template
    );
    expect(messages.length).toBeGreaterThan(15);
    expect(messages.filter((message) => !hasRule(message.replace('${name}', 'x')))).toEqual([]);
  });
});

describe('what the commands take', () => {
  it('says nothing about a good file', () => {
    expect(check({ key: '', path: '', says: '', v1: {} })).toEqual([]);
    expect(check({ key: '', path: '', says: '', v2: {} })).toEqual([]);
  });

  // `env.secret` is refused by the loader, and what is in the folder by the one that packs it.
  const about = ROWS.filter(({ text, key }) => text === undefined && key !== 'env.secret');
  it.each(about.map((row) => [`${row.key} ${row.says}`, row] as const))('agrees with them: %s', (_, row) => {
    const raw = rawOf(row);
    const problems = checkManifest(raw).filter(({ level }) => level === 'problem');
    expect(problems.length > 0).toBe(isRefused(raw) || Boolean(row.isException));
  });

  it('notes a field of a project that it does not know and that looks like no other', () => {
    expect(checkManifest({ ...V1, colour: 'red' })).toEqual([
      { code: 'field.unknown', level: 'note', path: 'colour', message: '`colour` is not a field of this file.' },
    ]);
  });

  it('takes `$schema` in the file of a project, and not in an app file', () => {
    const $schema = 'https://appliance.sh/schema/appliance.json';
    expect(checkManifest({ $schema, ...V1 })).toEqual([]);
    expect(checkManifest({ $schema, ...V2 })).toEqual([]);
    expect(checkManifest({ $schema: 1, ...V2 })).toHaveLength(1);
    expect(applianceV2Input.safeParse({ $schema, ...V2 }).success).toBe(false);
  });

  it('lets code have a secret in `env`', () => {
    const raw = rawOf(ROWS.find(({ key }) => key === 'env.secret')!);
    expect(checkManifest(raw, { isCode: true })).toEqual([]);
  });
});

it('shows what a file hides in a name, and cuts a long one', () => {
  const [hidden] = checkManifest({ ...V2, name: '\u001b[31mred\u202e' });
  expect(hidden.message).toContain('"\\u{1b}[31mred\\u{202e}"');
  const [long] = checkManifest({ ...V2, license: 'x'.repeat(5000) });
  expect(long.message).toContain(`"${'x'.repeat(40)}…"`);
  const [key] = checkManifest({ ...V2, ['\n\u001b[2J']: 1 });
  expect(key.message).toBe('`["\\u{a}\\u{1b}[2J"]` is not a field of this file.');
});

it('does not take a field of every object for one of the file', () => {
  for (const name of ['constructor', 'toString', '__proto__']) {
    const raw = JSON.parse(`{ "${name}": {}, ${JSON.stringify(V2).slice(1)}`) as unknown;
    expect(checkManifest(raw).map(({ code }) => code)).toEqual(['field.unknown']);
  }
});

it('offers no licence that means the opposite', () => {
  for (const license of ['UNLICENSED', 'unlicensed', 'Proprietary', 'LicenseRef-Mine', 'All rights reserved']) {
    expect(checkManifest({ ...V2, license })[0].code).toBe('license.closed');
  }
});

it('knows the licence ids that were retired', () => {
  expect(OLD_LICENSES).toEqual(deprecated);
});

it('tells a private key from a certificate', () => {
  const notes = (folder: Record<string, string>) =>
    checkFolder(V1, folderOf({ ...V1_FOLDER, ...folder }), []).map(({ message }) => message.split(' ')[0]);
  expect(
    notes({
      'a.pem': '-----BEGIN CERTIFICATE-----',
      'b.key': 'x',
      'c/id_rsa': '',
      'd.txt': 'BEGIN',
      'talk.key': 'PK\u0003\u0004',
    })
  ).toEqual(['b.key', 'c/id_rsa']);
  expect(notes({ 'dev.json': '{ "privateKey": "ed25519:abc" }' })).toEqual(['dev.json']);
  expect(notes({ 'node_modules/a.key': 'x', 'a/b/c.key': 'x' })).toEqual([]);
});

it('leaves what the build script can make to the build script', () => {
  const raw = { ...V1, type: 'container', framework: undefined, port: 80, scripts: { build: 'make' } };
  expect(checkFolder(raw, folderOf({}), [])).toEqual([]);
});

describe('where a file stops being JSON', () => {
  it.each([
    ['', 1, 1, 'the file is empty.'],
    ['\ufeff{}', 1, 1, 'the file begins with a hidden mark. Save it as UTF-8 without BOM.'],
    ['{\r\n  // why\r\n}', 2, 3, 'a comment begins there. Remove it: JSON has none.'],
    ['{ "a": 1\n  "b": 2 }', 2, 3, 'a comma or a closing } is missing before this place.'],
    ["{ 'a': 1 }", 1, 3, 'the name of a field needs double quotes ("), not single ones.'],
    ['{ "a": \'b\' }', 1, 8, 'a text needs double quotes ("), not single ones.'],
    ['{ a: 1 }', 1, 3, 'the name of a field needs double quotes: "a".'],
    ['{ "a": yes }', 1, 8, 'a text needs double quotes: "yes".'],
    ['{ "a": 01 }', 1, 8, 'a text needs double quotes: "01".'],
    ['{ "a" 1 }', 1, 7, 'a colon is missing between a name and its value.'],
    ['{ "a": }', 1, 8, 'a value is missing.'],
    ['{ "a": 1', 1, 9, 'the file ends too early. A closing } is missing.'],
    ['[1,\n2,]', 2, 2, 'there is a comma before the closing ]. Remove it.'],
    ['{ "a": "b\n" }', 1, 8, 'the text that begins there has no closing " on its line.'],
    ['{ "a": "C:\\dir" }', 1, 11, 'a single \\ is in a text. Write two: \\\\.'],
    ['{} {}', 1, 4, 'something follows after the end. Remove it.'],
  ])('%j', (text, line, column, reason) => {
    expect(() => JSON.parse(text)).toThrow();
    expect(jsonMistake(text)).toEqual({ line, column, reason });
  });

  it('finds nothing in a good file, and does not fail for a deep one', () => {
    expect(jsonMistake(JSON.stringify([V1, V2, 'é\\"\u2028', -1.5e-7, true, null]))).toBeUndefined();
    expect(() => jsonMistake('['.repeat(200_000))).not.toThrow();
  });
});

describe('the schema', () => {
  const root = join(__dirname, '../../../..');
  const committed = readFileSync(join(root, 'packages/sdk/schema/appliance.json'), 'utf8');
  const validate = new Ajv({ strict: false }).compile(JSON.parse(committed) as object);

  it('is the one that the models make: `pnpm --filter @appliance.sh/sdk run schema`', () => {
    expect(JSON.parse(committed)).toEqual(json(applianceFileSchema()));
  });

  const samples = (folder: string): string[] =>
    readdirSync(join(root, folder)).flatMap((name) => {
      const path = `${folder}/${name}`;
      if (name !== 'node_modules' && statSync(join(root, path)).isDirectory()) return samples(path);
      return name === 'appliance.json' ? [path] : [];
    });
  it.each([...samples('examples'), ...samples('docs/examples')])('takes %s, and so does the check', (path) => {
    const raw = JSON.parse(readFileSync(join(root, path), 'utf8')) as unknown;
    expect(validate(raw), JSON.stringify(validate.errors)).toBe(true);
    expect(checkManifest(raw).filter(({ level }) => level === 'problem')).toEqual([]);
  });

  it.each(ROWS.filter(({ text }) => text === undefined).map((row) => [`${row.key} ${row.says}`, row] as const))(
    'refuses the shape only: %s',
    (_, row) => expect(validate(rawOf(row))).toBe(!row.isShape)
  );
});
