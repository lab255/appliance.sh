import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Ajv from 'ajv';
import deprecated from 'spdx-license-ids/deprecated.json';
import { describe, expect, it } from 'vitest';
import { applianceFullInput, applianceV2Input, withoutSchemaField } from '../models';
import { applianceFileSchema } from '../models/appliance-file';
import { ROWS, SAID_BY_THE_COMMAND, V1, V1_FOLDER, V2, V2_FOLDER, type Row } from './check.data';
import {
  checkContext,
  checkFolder,
  checkManifest,
  filesToBuild,
  jsonMistake,
  manifestProblem,
  type ManifestProblem,
  type ProjectFolder,
} from '.';
import { hasRule } from './check';
import { ignoredBy } from './ignore';
import { OLD_LICENSES } from './license';
import { SENTENCES, VALUES } from './sentences';

const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const rawOf = ({ raw, v1, v2 }: Row) => json(raw ?? (v1 ? { ...V1, ...v1 } : { ...V2, ...v2 }));
/** They have a test of their own, and no row: the files would all be written for the commands. */
const WITHOUT_ROW = ['folder.many', 'folder.many:build', 'folder.many:payload', 'folder.ignore'];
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
    whole: (path, most) => (files[path]?.length > most ? null : files[path]),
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
    const rows = new Set([...ROWS.map(({ key }) => key), ...SAID_BY_THE_COMMAND, ...WITHOUT_ROW, 'other']);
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
    // It is a hint for editors only, so nobody minds what it says.
    for (const file of [V1, V2]) expect(checkManifest({ $schema: 1, ...file })).toEqual([]);
    expect(applianceV2Input.safeParse({ $schema, ...V2 }).success).toBe(false);
  });

  it('looks at all that goes into an app', () => {
    const SECRET = 'aB3xK9mQ2pL7vR5tY8wZ';
    const KEY = '-----BEGIN PRIVATE KEY-----';
    const service = (env: object, more = {}) => ({ type: 'container', payload: V2.payload, env, ...more });
    const services = {
      web: service({ TOKEN: SECRET, MODE: 'fast' }, { health: { type: 'exec', command: ['ask', SECRET] } }),
      group: { type: 'compound', services: { worker: service({ TOKEN: SECRET, KEY }) } },
      tool: {
        type: 'binary',
        payload: { targets: { 'linux/arm64': { root: 'payload/a', entrypoint: 'a', args: [`--key=${KEY}`] } } },
      },
    };
    const app = { ...V2, type: 'compound', payload: undefined, ports: undefined, ui: undefined, services };
    const raw = json({ ...app, description: KEY });
    const found = checkManifest(raw).filter(({ code }) => /secret|key/.test(code));
    expect(found.map(({ level, code, path }) => `${level} ${code} ${path}`)).toEqual([
      'note env.secret services.web.env.TOKEN',
      'note command.secret services.web.health.command[1]',
      'note env.secret services.group.services.worker.env.TOKEN',
      'problem file.key services.group.services.worker.env.KEY',
      'problem file.key services.tool.payload.targets.linux/arm64.args[0]',
      'problem file.key description',
    ]);
    expect(found[0].message).toContain('The value of "web.TOKEN" looks like a secret. Everyone who installs');
    expect(found[2].message).toContain('"worker.TOKEN"');
  });

  it.each([
    [true, 'shop_token_aB3xK9mQ2pL7vR5tY8wZ'],
    [true, 'postgres://shop:hunter2@db:5432/shop'],
    [true, 'https://hooks.example.com/services/T00/B00/aB3xK9mQ2pL7vR5tY8wZ'],
    [true, 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'],
    [false, 'postgres://db:5432/shop'],
    [false, 'https://accounts.example.com/.well-known/openid-configuration'],
    [false, '/etc/shop/certs/public_jwks_for_the_login.json'],
    [false, 'submission-history-v4-attachments'],
    [false, 'a long text, with several words in it, and the number 42'],
  ])('notes what looks like a secret in an app, and not what is only long: %s %s', (isSecret, value) => {
    const codes = checkManifest({ ...V2, env: { A: value } }).map(({ code }) => code);
    expect(codes).toEqual(isSecret ? ['env.secret'] : []);
  });

  it('lets code have a secret in `env`', () => {
    const raw = rawOf(ROWS.find(({ key }) => key === 'env.secret')!);
    expect(checkManifest(raw, { isCode: true })).toEqual([]);
  });
});

it('shows what a file hides in a name, and cuts a long one', () => {
  const [hidden] = checkManifest({ ...V2, name: '\u001b[31mred\u202e' });
  expect(hidden.message).toContain('"\\u{1b}[31mred\\u{202e}"');
  // Letters that look like nothing, and can still be read by a program.
  const [tagged] = checkManifest({ ...V2, name: 'a\u{e0041}b\ufe0fc\u3164' });
  expect(tagged.message).toContain('"a\\u{e0041}b\\u{fe0f}c\\u{3164}"');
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

describe('a private key', () => {
  const KEY = '-----BEGIN PRIVATE KEY-----\nabc';
  const CERTIFICATE = '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----\n';
  const files = (problems: ManifestProblem[]) => problems.map(({ message }) => message.split(' ')[0]);
  const near = (folder: Record<string, string>) => files(checkFolder(V1, folderOf({ ...V1_FOLDER, ...folder }), []));

  it('is told from what is for everybody', () => {
    const folder = {
      'a.pem': CERTIFICATE,
      'b.key': 'x',
      'c/id_rsa': '',
      'd.txt': 'BEGIN',
      'empty.key': '',
      'many.pem': `\n# Issuer: one\n${CERTIFICATE}`,
      'public.pem': '-----BEGIN PUBLIC KEY-----',
      'talk.key': 'PK\u0003\u0004',
    };
    expect(near(folder)).toEqual(['b.key', 'c/id_rsa']);
  });

  it.each(['server.pem', 'server.key', 'server.crt'])('is found after a long certificate in %s', (name) => {
    expect(near({ [name]: CERTIFICATE.repeat(50) + KEY })).toEqual([name]);
  });

  // The same list for a file and for a value in the file of an app.
  it.each([
    KEY,
    '-----BEGIN ENCRYPTED PRIVATE KEY-----',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    '-----BEGIN PGP PRIVATE KEY BLOCK-----',
    '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----',
    'PuTTY-User-Key-File-3: ssh-ed25519',
    `# created: 2026\nAGE-SECRET-KEY-1${'QPZRY9X8GF2TVDW0S3JN'.repeat(2)}`,
    `{ "kty": "OKP", "crv": "Ed25519", "d": "${'aB3xK9mQ2p'.repeat(4)}" }`,
    '{ "privateKey": "ed25519:abc" }',
  ])('is known as %j', (text) => {
    expect(near({ 'notes.txt': text })).toEqual(['notes.txt']);
    expect(checkManifest({ ...V2, env: { KEY: text } })).toMatchObject([{ code: 'file.key', path: 'env.KEY' }]);
  });

  it('can lie in what is not in the app, when it is further down', () => {
    expect(near({ 'node_modules/a.key': 'x', 'a/b/c.key': 'x' })).toEqual([]);
  });

  it('is found at any depth in what an image is built from, unless .dockerignore leaves it out', () => {
    const folder = { Dockerfile: '', 'a/b/c/d.key': 'x', 'node_modules/a.key': 'x', 'keys/own.key': 'x' };
    const sent = (ignore: Record<string, string>, dockerfile?: string) =>
      files(checkContext(folderOf({ ...folder, ...ignore }), { dockerfile })).sort();
    expect(sent({})).toEqual(['a/b/c/d.key', 'keys/own.key', 'node_modules/a.key']);
    expect(sent({ '.dockerignore': 'node_modules\n**/d.key' })).toEqual(['keys/own.key']);
    expect(sent({ '.dockerignore': '*\n!keys' })).toEqual(['keys/own.key']);
    expect(sent({ '.dockerignore': '*\n!a/b/c/*.key' })).toEqual(['a/b/c/d.key']);
    // With a list for this Dockerfile, both count: not every builder reads the same one.
    const own = { '.dockerignore': '*', 'web.Dockerfile.dockerignore': 'a\nkeys' };
    expect(sent(own, 'web.Dockerfile')).toEqual(['node_modules/a.key']);
    expect(sent({ 'Dockerfile.dockerignore': '*' })).toHaveLength(3);
  });

  it('is not looked for by half of a list', () => {
    const large = `#${'x'.repeat(8 * 1024 * 1024)}\n*.key`;
    for (const name of ['.dockerignore', 'Dockerfile.dockerignore']) {
      const folder = folderOf({ ...V1_FOLDER, Dockerfile: '', 'dev.key': KEY, [name]: large });
      const says = expect.stringMatching(`^${name} is larger than 8 MB`);
      const problem = { code: 'folder.ignore', level: 'problem', path: '', message: says };
      expect(checkContext(folder)).toEqual([problem]);
      expect(checkFolder({ ...V1, type: 'container' }, folder, [])).toEqual([problem]);
      expect(() => filesToBuild(folder)).toThrow(`${name} is larger than 8 MB`);
    }
    // Where no image is known to be built from the folder, the list only does not count.
    const folder = folderOf({ ...V2_FOLDER, 'dev.key': KEY, '.dockerignore': large });
    expect(files(checkFolder({ ...V2, type: 'compound' }, folder, []))).toContain('dev.key');
  });

  it('is not called absent when there are too many files to look at', () => {
    const many = (folder: string, count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, n) => [`${folder}${n}.txt`, '']));
    const codes = (problems: ManifestProblem[]) => problems.map(({ code, level }) => [code, level]);
    expect(codes(checkFolder(V1, folderOf({ ...V1_FOLDER, ...many('', 2_000) }), []))).toEqual([
      ['folder.many', 'note'],
    ]);
    const app = {
      ...V2,
      type: 'binary',
      payload: { targets: { 'linux/arm64': { root: 'bin', entrypoint: '0.txt' } } },
    };
    expect(codes(checkFolder(app, folderOf({ ...V2_FOLDER, ...many('bin/', 20_001) }), []))).toContainEqual([
      'folder.many',
      'problem',
    ]);
    const tree = folderOf(many('', 100_001));
    expect(codes(checkContext(tree))).toEqual([['folder.many', 'problem']]);
    expect(codes(checkContext({ ...tree, whole: () => '*' }))).toEqual([]);
  });
});

describe('.dockerignore', () => {
  it.each([
    ['a', ['a', 'a/b'], ['b/a', 'ab']],
    ['/a/', ['a', 'a/b'], ['b/a']],
    ['./a/../b', ['b'], ['a']],
    ['*.key', ['x.key', '.key'], ['a/x.key', 'x.keys']],
    ['**/*.key', ['x.key', 'a/b/x.key'], ['x.keys']],
    ['a/**', ['a/b', 'a/b/c'], ['b']],
    ['a/**/c', ['a/c', 'a/b/c', 'a/b/b/c/d'], ['a/bc']],
    ['?', ['a'], ['ab']],
    ['[a-c]1', ['b1'], ['d1']],
    ['[^a]1', ['b1'], ['a1']],
    ['a\\*', ['a*'], ['ab']],
    ['a+(b)', ['a+(b)'], ['ab']],
    ['# a\r\nb\r\n\n', ['b'], ['a', '# a']],
    ['*\n!a/b\na/b/c', ['x', 'a', 'a/b/c'], ['a/b', 'a/b/d']],
    ['a[', [], ['a', 'a[']],
  ])('%j', (text, out, kept) => {
    const ignored = ignoredBy(text);
    expect(out.filter((path) => !ignored.has(path))).toEqual([]);
    expect(kept.filter((path) => ignored.has(path))).toEqual([]);
  });

  it('takes no longer for a pattern that is made to be slow', () => {
    const started = Date.now();
    ignoredBy(`${'**/*a'.repeat(60)}b`).has('a/'.repeat(120));
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

it('finds no file where there is something else of that name', () => {
  const container = { ...V1, type: 'container', framework: undefined, port: 80, scripts: { build: '' } };
  const folder = folderOf({ 'Dockerfile/a': '' });
  expect(checkFolder(container, folder, []).map(({ code }) => code)).toEqual(['dockerfile.missing']);
});

it('says to take the quotes away only where the number is right', () => {
  const says = (fields: object) => checkManifest({ ...V1, ...fields }).map(({ message }) => message);
  expect(says({ memory: '512' })).toEqual(['"512" is a text. Write the number without quotes: 512.']);
  expect(says({ memory: '1' })[0]).toContain('`memory` is "1". It can be from ');
  expect(says({ timeout: '0' })[0]).toContain('`timeout` is "0". It can be from ');
  expect(says({ port: '70000' })[0]).toContain('"70000" is not a port number');
});

it('does not fail for a type that is no text', () => {
  for (const type of [{ toString: 'x' }, ['container'], null]) {
    expect(checkFolder({ ...V1, type }, folderOf(V1_FOLDER), [])).toEqual([]);
  }
});

it('looks at the other fields when it does not know the type', () => {
  const paths = (raw: object) => checkManifest(raw).map(({ path }) => path);
  expect(paths({ ...V1, type: 'contaner', port: 1, memory: -1, env: { x: 123 } })).toEqual(['type', 'memory', 'env.x']);
  expect(paths({ ...V2, type: 'contaner', version: '1' })).toEqual(['type', 'version']);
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
