import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { calls, check } from '../src/serve/api.ts';
import { Calls } from '../src/serve/calls.ts';
import { Sessions } from '../src/serve/sessions.ts';
import { thisComputer } from '../src/serve/ways.ts';
import { freePort, get, hello, journal, Key, nobody, op, Page, Recorder, serve, signedIn } from './serving.ts';

const src = fileURLToPath(new URL('../src/', import.meta.url));

/** What a file loads when it runs. An import of types alone is not there by then, but `import { type A }` is. */
function loads(file: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    const from =
      ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly
        ? node.moduleSpecifier
        : ts.isExportDeclaration(node) && !node.isTypeOnly
          ? node.moduleSpecifier
          : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
            ? node.arguments[0]
            : undefined;
    if (from) found.push(ts.isStringLiteral(from) ? from.text : `something that is worked out: ${from.getText()}`);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true));
  return found;
}
/** All that is loaded with these files, by themselves or through others. */
function reaches(files: string[]): string[] {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const from of loads(file)) {
      if (from.startsWith('.')) visit(resolve(file, '..', from));
      else seen.add(from);
    }
  };
  files.forEach(visit);
  return [...seen];
}

/** What works in a project, or changes Appliance. */
const others = [
  'desktop-host',
  'desktop-self',
  'desktop-plugins',
  'desktop-agents',
  'desktop-pages',
  'session',
  'tunnel',
].map((name) => join(src, `${name}.ts`));

test('nothing that works in a project, or changes Appliance, is loaded by the server', () => {
  const serve = (readdirSync(join(src, 'serve'), { recursive: true }) as string[])
    .filter((name) => name.endsWith('.ts'))
    .map((name) => join(src, 'serve', name));
  assert.ok(serve.length >= 5);
  const files = new Set(readdirSync(src).map((name) => join(src, name)));
  for (const file of others) assert.ok(files.has(file), `${file} has another name now`);

  const all = reaches(serve);
  for (const file of others) assert.ok(!all.includes(file), file);
  // Nor the means to load or run what is not in here.
  const known = ['node:crypto', 'node:fs', 'node:http', 'node:net', 'node:path', 'ws'];
  assert.deepEqual(all.filter((from) => !from.startsWith(src)).sort(), known);
});

test('nor by the program that it runs in, which is never an edited copy', () => {
  const program = fileURLToPath(new URL('../bin/serve.mjs', import.meta.url));
  const all = reaches([program]);
  assert.ok(all.includes(join(src, 'serve/main.ts')));
  for (const file of others) assert.ok(!all.includes(file), file);
  assert.ok(!all.some((from) => /plugin|self|worked out/.test(from.replace(src, ''))), all.join('\n'));
  // Only the command of Appliance is run, in these two.
  const runs = all.filter((file) => file.startsWith(src) && loads(file).includes('node:child_process'));
  assert.deepEqual(runs.map((file) => file.replace(src, '')).sort(), ['desktop-account.ts', 'desktop-store.ts']);
});

test('nothing that lets a browser in is written down', () => {
  // The keys, the yes and the tickets are over when Appliance is. This is all that there is to do with files.
  const uses = (readdirSync(join(src, 'serve'), { recursive: true }) as string[])
    .filter((name) => name.endsWith('.ts'))
    .flatMap((name) => {
      const text = readFileSync(join(src, 'serve', name), 'utf8');
      return [...text.matchAll(/.*(?:\bfs\b|[Ss]torage\b|setItem|\bwrite\w*File|createWriteStream).*/g)].map(
        ([line]) => `${name}: ${line.trim()}`
      );
    });
  assert.deepEqual(uses, ["files.ts: import { readFileSync } from 'node:fs';"]);
});

test('a file that is loaded through another is found', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'loads-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const write = (name: string, text: string) => writeFileSync(join(folder, name), text);
  const all = () =>
    reaches([join(folder, 'a.ts')]).map((file) => file.replace(`${folder}/`, '').replace(`${folder}\\`, ''));
  write('c.ts', 'export const c = 1;');
  for (const how of [
    "import { c } from './c.ts';",
    "import { type C } from './c.ts';",
    "import './c.ts';",
    "export * from './c.ts';",
    "const c = await import('./c.ts');",
  ]) {
    write('b.ts', how);
    write('a.ts', "import * as b from './b.ts';");
    assert.deepEqual(all(), ['a.ts', 'b.ts', 'c.ts'], how);
  }
  write('b.ts', "import type { C } from './c.ts';\nexport type { D } from './c.ts';");
  assert.deepEqual(all(), ['a.ts', 'b.ts']);
  write('b.ts', 'await import(name);');
  assert.match(all()[2], /worked out/);
});

/** The names of all that these can do, with those of what they hold. */
function methods(file: string, ...interfaces: string[]): string[] {
  const names: string[] = [];
  const left = new Set(interfaces);
  ts.createSourceFile(file, readFileSync(join(src, file), 'utf8'), ts.ScriptTarget.Latest, true).forEachChild(
    (node) => {
      if (!ts.isInterfaceDeclaration(node) || !left.delete(node.name.text)) return;
      for (const { name } of node.members) if (name) names.push(name.getText());
    }
  );
  assert.equal(left.size, 0, `${[...left]} is not in ${file}`);
  return names;
}

/** What may never be asked for from a browser, in the words a page might try. */
const never = {
  'a command on this computer': ['exec', 'spawn', 'command', 'terminal', 'appliance', 'host.handOff', 'host.shell'],
  'changing Appliance, or adding code to it': ['self.use', 'self.restore', 'plugins.save', 'plugins.turn', 'update'],
  'keys and logins': ['host.connect', 'host.disconnect', 'agents.key', 'keys.list', 'account.login', 'config.read'],
  'more access for an app': ['catalogue.grant', 'catalogue.agree', 'catalogue.accept', 'network.allow', 'rules.save'],
  'files and ports': ['host.read', 'host.write', 'host.remove', 'host.page', 'files.read', 'ports.open', 'proxy'],
  'what cannot be undone': [
    'catalogue.uninstall',
    'catalogue.remove',
    'store.uninstall',
    'machine.delete',
    'host.start',
  ],
  'who may come in': [
    'sessions.list',
    'session.approve',
    'browsers.approve',
    'browsers.list',
    'serve.off',
    'prefs.save',
    ...['ticket', 'tickets', 'tickets.make', 'sessions.ticket', 'session.ticket', 'open'],
  ],
};

test('a page that asks for anything else gets nothing, and nothing is done', async (t) => {
  const store = new Recorder();
  const { way } = await serve(t, {
    welcome: (_hello, _nonce, line) => {
      const { port } = way;
      const all = new Calls({ store, port, tell: () => undefined, sure: async () => undefined });
      return {
        call: (id, asked) =>
          void all
            .answer('one', asked, assert.fail)
            .then((outcome) => line.send({ is: 'result', id, ...outcome } as never)),
        gone() {},
      };
    },
  });
  const page = new Page(way);
  await page.next('challenge');
  page.send(hello);

  const own = [...methods('host.ts', 'Host', 'Self', 'Plugins'), ...methods('shelf.ts', 'Store')];
  for (const name of ['shell', 'handOff', 'write', 'use', 'load', 'turn', 'uninstall'])
    assert.ok(own.includes(name), name);
  const names = [
    ...own.flatMap((name) => [name, `host.${name}`, `store.${name}`, `catalogue.${name}`]),
    ...['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString', 'valueOf', '__defineGetter__', 'then'],
    ...Object.values(never).flat(),
    ...['', ' ', '*', 'catalogue', 'catalogue.', '.browse', 'CATALOGUE.BROWSE', 'catalogue.browse\0', 'ops', 'session'],
  ].filter((name) => !Object.keys(calls).includes(name));
  const args = [{}, { id: 'journal' }, { name: 'journal', path: 'a', text: 'a', command: 'id' }, ['journal'], null];
  let id = 0;
  // A few at a time, as so many unanswered calls would be too many.
  for (const name of new Set(names)) {
    const sent = args.flatMap((its) => [
      { is: 'call', id: ++id, name, args: its },
      { is: 'call', id: ++id, name, args: its, op: op(id) },
    ]);
    for (const one of sent) page.send(one);
    for (const one of sent)
      assert.deepEqual(await page.next('result'), { is: 'result', id: one.id, error: { code: 'not-allowed' } }, name);
  }
  assert.ok(id > 1000);
  assert.deepEqual(store.asked, []);
});

test('a browser cannot have a ticket made, only Appliance can', async (t) => {
  // There is one place that makes them, and nothing that a request or a call reaches uses it.
  const uses = (readdirSync(join(src, 'serve'), { recursive: true }) as string[])
    .filter((name) => name.endsWith('.ts'))
    .flatMap((name) => {
      const text = readFileSync(join(src, 'serve', name), 'utf8');
      return [...text.matchAll(/\bnew Tickets\b|\btickets\.make\b|\.ticket\(/g)].map(([use]) => `${name}: ${use}`);
    });
  // The other is what Appliance asks for one, over its own pipe.
  assert.deepEqual(uses, ['main.ts: .ticket(', 'sessions.ts: new Tickets', 'sessions.ts: tickets.make']);

  const way = thisComputer(await freePort());
  const signIn = { begin: async () => null, finish: async () => 'not good' as const, forget: () => [] };
  const { broke } = nobody;
  const [ask, tell, log] = [async () => false, async () => undefined, () => undefined];
  const sessions = new Sessions({
    way,
    store: new Recorder(),
    signIn,
    account: signedIn(),
    changed() {},
    ask,
    tell,
    log,
    broke,
  });
  const make = t.mock.method(sessions, 'ticket');
  await serve(t, { way, welcome: sessions.welcome, planted: sessions.planted });
  for (const path of ['/ticket', '/tickets', '/open', '/api/v1/ticket', '/api/v1/open'])
    for (const method of ['GET', 'POST']) assert.equal((await get(way, path, {}, method))?.status, 404, path);
  const page = new Page(way);
  const { nonce } = await page.next('challenge');
  page.send(new Key().hello(nonce, undefined, way.origin));
  page.send({ is: 'call', id: 1, name: 'ticket', args: {} });
  assert.deepEqual(await page.next('end'), { is: 'end', why: 'open-from-app' });
  assert.equal(make.mock.callCount(), 0);
});

test('nor does a call that is there take more than it should', async () => {
  const store = new Recorder();
  const all = new Calls({ store, port: 1, tell: () => undefined, sure: async () => undefined });
  let n = 0;
  const ask = (name: string, args: unknown) =>
    all.answer('one', check({ is: 'call', id: 1, name, args: args as object, op: op(++n) }), assert.fail);
  const its = { id: 'journal', version: '1.2.0', digest: journal.digest };
  for (const [more, value] of Object.entries({
    source: 'https://a.example/a.zip',
    consent: { unknown: true },
    unknown: true,
    needs: ['port:web'],
    accepted: { subject: {}, remember: true },
    target: 'other',
  })) {
    assert.deepEqual(
      await ask('catalogue.install', { ...its, [more]: value }),
      { error: { code: 'bad-request' } },
      more
    );
    assert.deepEqual(await ask('catalogue.open', { id: 'journal', [more]: value }), { error: { code: 'bad-request' } });
  }
  // Nor is a list read to look for what can't be in it.
  for (const digest of [
    undefined,
    '',
    'journal',
    `${its.digest} `,
    its.digest.toUpperCase(),
    '--accept-unknown-publisher',
  ])
    assert.deepEqual(await ask('catalogue.install', { ...its, digest }), { error: { code: 'bad-request' } }, digest);
  assert.deepEqual(store.asked, []);
});
