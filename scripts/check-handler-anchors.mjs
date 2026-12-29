import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const ts = createRequire(path.join(root, 'packages/app/package.json'))('typescript');

/** The words of a piece of code. Text in quotes is one word and keeps its spaces; comments are none. */
function words(node) {
  if (node.getChildCount() === 0) return node.getText() === '' ? [] : [node];
  return node.getChildren().flatMap(words);
}

/** The code on one line, with a space wherever words were apart. */
const oneLine = (node) =>
  words(node)
    .map((word, index, all) => (index > 0 && word.getStart() > all[index - 1].getEnd() ? ' ' : '') + word.getText())
    .join('');

const parse = (source) => ts.createSourceFile('source.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** The same for one handler however it is laid out: the formatter moves words and adds last commas. */
function identity(handler) {
  const text = words(parse(/^on\w+=/.test(handler) ? `<a ${handler} />` : handler)).map((word) => word.getText());
  return JSON.stringify(text.filter((word, index) => word !== ',' || !/^[)\]}]$/.test(text[index + 1])));
}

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
    if (isHandler(node)) found.push({ component: componentOf(node), handler: oneLine(node) });
    ts.forEachChild(node, visit);
  };
  visit(parse(source));
  return found;
}

/** How a row of the table names a handler: its component, then the start of the handler. */
export function rowName({ component, handler }) {
  const text = handler
    .replace(/^on\w+=\{(.*)\}$/s, '$1')
    .replaceAll('`', '')
    .replace(/\s+/g, ' ');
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

    const key = [file, anchor.component, identity(anchor.handler)].join('\n');
    listed.set(key, { where, anchor, count: (listed.get(key)?.count ?? 0) + 1 });
  });

  const read = new Map();
  for (const { where, anchor, count } of listed.values()) {
    if (!read.has(anchor.file)) read.set(anchor.file, handlersIn(readSource(anchor.file)));
    const same = read
      .get(anchor.file)
      .filter((one) => one.component === anchor.component && identity(one.handler) === identity(anchor.handler));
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
