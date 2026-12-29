import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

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

test('nothing that works in a project, or changes Appliance, is loaded by the server', () => {
  const serve = (readdirSync(join(src, 'serve'), { recursive: true }) as string[])
    .filter((name) => name.endsWith('.ts'))
    .map((name) => join(src, 'serve', name));
  assert.ok(serve.length >= 5);
  const never = [
    'desktop-host',
    'desktop-self',
    'desktop-plugins',
    'desktop-agents',
    'desktop-pages',
    'session',
    'tunnel',
  ];
  const files = new Set(readdirSync(src));
  for (const name of never) assert.ok(files.has(`${name}.ts`), `${name}.ts has another name now`);

  const all = reaches(serve);
  for (const name of never) assert.ok(!all.includes(join(src, `${name}.ts`)), `${name}.ts`);
  // Nor the means to load or run what is not in here.
  const known = ['node:crypto', 'node:fs', 'node:http', 'node:net', 'node:path', 'ws'];
  assert.deepEqual(all.filter((from) => !from.startsWith(src)).sort(), known);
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
