import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const ts = createRequire(path.join(root, 'packages/app/package.json'))('typescript');

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

/** Without what the formatter changes when a handler moves: spaces, line breaks and trailing commas. */
const compact = (text) => text.replace(/\s+/g, '').replace(/,(?=[)\]}])/g, '');

/** The outermost named function or constant around a node: the component. */
function componentOf(node) {
  let name = '';
  for (let at = node.parent; at; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isVariableDeclaration(at)) && at.name) name = at.name.getText();
  }
  return name;
}

function isHandler(node) {
  if (ts.isJsxAttribute(node)) return /^on(Click|Submit|Refetch)$/.test(node.name.getText());
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'addEventListener' &&
    node.arguments[0]?.getText() === "'click'"
  );
}

/** Every handler in a source text, complete, with its component. Comments are not code, so they hold none. */
export function handlersIn(source) {
  const found = [];
  const visit = (node) => {
    if (isHandler(node)) found.push({ component: componentOf(node), handler: oneLine(node.getText()) });
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('source.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  return found;
}

/** How a row of the table names a handler: its component, then the start of the handler. */
export function rowName({ component, handler }) {
  const text = handler.replace(/^on\w+=\{(.*)\}$/, '$1').replaceAll('`', '');
  const start = text.length > 80 ? `${text.slice(0, 80).trim()}…` : text;
  // A bare bar would end the cell of the table.
  return `\`${component}: ${start.replaceAll('|', '\\|')}\``;
}

/**
 * Row N of the audit's table and entry N of the manifest are the same handler, by file and name. The
 * code has to have each handler of the manifest, complete and unchanged, in the component it names,
 * as often as it is listed. Lines may move. Handlers that a row cannot tell apart share one verdict.
 */
export function checkAnchors(document, anchors, readSource) {
  const rows = [...document.matchAll(/^\| (.+?) +\| \[[^\]]+\]\(\.\.\/([^)]+)\) +\| (\S+) /gm)].map(
    ([, name, file, verdict]) => ({ name, file, verdict })
  );
  assert.equal(rows.length, anchors.length, 'Audit inventory changed: review the anchor manifest');

  const verdicts = new Map();
  const listed = new Map();
  rows.forEach(({ name, file, verdict }, index) => {
    const anchor = anchors[index];
    const where = `Row ${index + 1}, ${anchor.file}`;
    assert.equal(file, anchor.file, `${where}: the audit and the manifest name different files`);
    assert.equal(name, rowName(anchor), `${where}: the audit and the manifest name different handlers`);
    const known = verdicts.get(`${file}\n${name}`) ?? verdict;
    assert.equal(verdict, known, `${where}: two verdicts for one name: ${name}`);
    verdicts.set(`${file}\n${name}`, verdict);

    const key = [file, anchor.component, compact(anchor.handler)].join('\n');
    listed.set(key, { where, anchor, count: (listed.get(key)?.count ?? 0) + 1 });
  });

  const read = new Map();
  for (const { where, anchor, count } of listed.values()) {
    if (!read.has(anchor.file)) read.set(anchor.file, handlersIn(readSource(anchor.file)));
    const same = read
      .get(anchor.file)
      .filter((one) => one.component === anchor.component && compact(one.handler) === compact(anchor.handler));
    assert.equal(
      same.length,
      count,
      `${where}: handler changed, removed or added; review it, then update the audit and manifest together\n` +
        `${anchor.component}: ${anchor.handler}`
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkAnchors(
    readFileSync(path.join(root, 'docs/gla-337-handler-audit.md'), 'utf8'),
    JSON.parse(readFileSync(path.join(root, 'docs/gla-337-handler-anchors.json'), 'utf8')),
    (file) => readFileSync(path.join(root, file), 'utf8')
  );
  console.log('Handler audit: every recorded handler is in its file');
}
