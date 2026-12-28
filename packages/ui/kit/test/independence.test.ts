// A website takes the kit and nothing else of this package, so the kit must not pull in
// Radix, Motion, Tailwind or our own components, and they must not pull in the kit.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import postcss from 'postcss';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const kit = resolve(import.meta.dirname, '..');
const ui = resolve(kit, '..');
const files = (folder: string, ending: RegExp) =>
  readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((path) => ending.test(path))
    .map((path) => join(folder, path));
/** Everything that a script imports or re-exports. Its name says whether `<T>` is a type or JSX. */
function importsOf(source: string, path: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    let from: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) from = node.moduleSpecifier;
    else if (ts.isExternalModuleReference(node)) from = node.expression;
    else if (ts.isImportTypeNode(node)) from = node.argument;
    else if (ts.isCallExpression(node) && /^(import|require)$/.test(node.expression.getText()))
      from = node.arguments[0];
    if (from) found.push(from.getText().replace(/^['"`]|['"`]$/g, ''));
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true));
  return found;
}
const imports = (path: string) => importsOf(readFileSync(path, 'utf8'), path);

const scripts = files(join(kit, 'src'), /\.tsx?$/);
const styles = [join(kit, 'styles.css'), join(kit, 'tokens.css'), ...files(join(kit, 'styles'), /\.css$/)];

it.each([
  "import 'motion/react';",
  "import { m } from 'motion/react';",
  "import type { M } from 'motion/react';",
  "export { m } from 'motion/react';",
  "export * from 'motion/react';",
  "export * as animations from 'motion/react';",
  "import m = require('motion/react');",
  "const m = require('motion/react');",
  "const m = await import('motion/react');",
  "type M = import('motion/react').M;",
  "const same = <T>(value: T) => value; export * as animations from 'motion/react';",
  "const same = <T>(value: T) => value; const load = () => import('motion/react');",
])('finds the import in %s', (source) => expect(importsOf(source, 'a.ts')).toEqual(['motion/react']));

describe('the kit', () => {
  it.each(scripts.map((path) => relative(kit, path)))('%s imports only able and the kit', (path) => {
    const outside = imports(join(kit, path)).filter(
      (name) => name !== '@able.online/design' && !/^\.\/[\w-]+\.js$/.test(name)
    );
    expect(outside).toEqual([]);
  });

  it.each(styles.map((path) => relative(kit, path)))('%s is plain CSS from able and the kit', (path) => {
    const outside: string[] = [];
    postcss.parse(readFileSync(join(kit, path), 'utf8')).walkAtRules((rule) => {
      const known = ['import', 'keyframes', 'layer', 'media'].includes(rule.name);
      const own = /^'(@able\.online\/design\/styles\.css|\.\/styles\/[\w-]+\.css)'$/.test(rule.params);
      if (!known || (rule.name === 'import' && !own)) outside.push(String(rule));
    });
    expect(outside).toEqual([]);
  });

  it('is imported by nothing else here', () => {
    const users = files(join(ui, 'src'), /\.(tsx?|css)$/).filter((path) => {
      const css = path.endsWith('.css') ? readFileSync(path, 'utf8').match(/@import[^;]+/g) : null;
      return [...(css ?? imports(path))].some((name) => /@appliance\.sh\/ui\/kit|\.\.?\/kit\b/.test(name));
    });
    expect(users).toEqual([]);
  });
});
