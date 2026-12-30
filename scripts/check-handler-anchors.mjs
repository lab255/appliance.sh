import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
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

const parse = (source, file = 'source.tsx') => ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);

/** The same for one handler however it is laid out: the formatter moves words and adds last commas. */
function identity(handler) {
  const text = words(parse(/^on\w+\s*=/.test(handler) ? `<a ${handler} />` : handler)).map((word) => word.getText());
  // Before a closing bracket, a comma is layout, unless it stands for a hole in a list.
  const isLast = (index) => /^[)\]}]$/.test(text[index + 1]) && !/^[[,]$/.test(text[index - 1]);
  return JSON.stringify(text.filter((word, index) => word !== ',' || !isLast(index)));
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
    node.arguments[0] !== undefined &&
    ts.isStringLiteralLike(node.arguments[0]) &&
    node.arguments[0].text === 'click'
  );
}

/** Every handler in a source text, complete, with its component. Comments are not code, so they hold none. */
export function handlersIn(source, file) {
  const found = [];
  const visit = (node) => {
    if (isHandler(node)) found.push({ component: componentOf(node), handler: oneLine(node) });
    ts.forEachChild(node, visit);
  };
  visit(parse(source, file));
  return found;
}

/** How a row of the table names a handler: its component, then the start of the handler. */
export function rowName({ component, handler }) {
  const text = handler
    .replace(/^on\w+\s*=\s*\{(.*)\}$/s, '$1')
    .replaceAll('`', '')
    .replace(/\s+/g, ' ');
  const start = text.length > 80 ? `${text.slice(0, 80).trim()}…` : text;
  // A bare bar would end the cell of the table.
  return `\`${component}: ${start.replaceAll('|', '\\|')}\``;
}

const VERDICTS = ['fixed', 'fixed-in-GLA-338', 'fixed-in-GLA-339', 'deferred-with-reason', 'clean'];

/** What to add for a handler that nobody listed, ready to paste. */
function entryFor(anchor) {
  const label = anchor.file.replace(/^packages\/(?:app\/src\/|(ui\/)src\/)/, '$1');
  return [
    'Judge the handler: does its busy state show before its work starts? Then',
    '1. add this at the end of docs/gla-337-handler-anchors.json:',
    JSON.stringify(anchor, null, 2),
    '2. add this at the end of the table in docs/gla-337-handler-audit.md, with your verdict',
    '   (fixed, deferred-with-reason or clean) and reason, and correct the totals above the table:',
    `| ${rowName(anchor)} | [${label}](../${anchor.file}) | VERDICT | REASON |`,
  ].join('\n');
}

/**
 * Row N of the audit's table and entry N of the manifest are the same handler, by file and name. The
 * code (`sources`: the text of each file) has to have exactly the handlers of the manifest: complete,
 * unchanged, in the component they name, and as often as they are listed. Lines may move. Handlers
 * that a row cannot tell apart share one verdict.
 */
export function checkAnchors(document, anchors, sources) {
  const rows = [...document.matchAll(/^\| (.+?) +\| \[[^\]]+\]\(\.\.\/([^)]+)\) +\| (\S+) /gm)].map(
    ([, name, file, verdict]) => ({ name, file, verdict })
  );
  assert.equal(rows.length, anchors.length, 'The table and the manifest do not list the same number of handlers');

  const verdicts = new Map();
  rows.forEach(({ name, file, verdict }, index) => {
    const anchor = anchors[index];
    const where = `Row ${index + 1}, ${anchor.file}`;
    assert.equal(file, anchor.file, `${where}: the audit and the manifest name different files`);
    assert.equal(name, rowName(anchor), `${where}: the audit and the manifest name different handlers`);
    assert.ok(VERDICTS.includes(verdict), `${where}: not a verdict: ${verdict}`);
    const known = verdicts.get(`${file}\n${name}`) ?? verdict;
    assert.equal(verdict, known, `${where}: two verdicts for one name: ${name}`);
    verdicts.set(`${file}\n${name}`, verdict);
  });

  const handlers = new Map();
  const count = (anchor, side) => {
    const key = [anchor.file, anchor.component, identity(anchor.handler)].join('\n');
    const known = handlers.get(key) ?? { anchor, listed: 0, found: 0 };
    known[side] += 1;
    handlers.set(key, known);
  };
  for (const anchor of anchors) count(anchor, 'listed');
  for (const [file, source] of Object.entries(sources)) {
    for (const handler of handlersIn(source, file)) count({ file, ...handler }, 'found');
  }

  const wrong = [...handlers.values()].filter(({ listed, found }) => listed !== found);
  const problems = wrong.map(({ anchor, listed, found }) => {
    const what = `${anchor.file}\n  ${anchor.component}: ${anchor.handler}`;
    return found > listed
      ? `NOT LISTED (${found} in the code, ${listed} listed): ${what}\n${entryFor(anchor)}`
      : `NOT IN THE CODE (${found} in the code, ${listed} listed): ${what}\n` +
          'It changed or is gone. Remove its row and its entry. If it changed, review it and add it as it is now.';
  });
  assert.ok(problems.length === 0, `The handler audit does not match the code.\n\n${problems.join('\n\n')}\n`);
}

/** Pages for development only. They are not in the app. */
const DEVELOPMENT = [
  'packages/app/src/pages/workbench/inspection-audit.tsx',
  'packages/app/src/pages/workbench/sessions-audit.tsx',
];

/** The code of the app and of its components, without tests. */
function productionSources() {
  const sources = {};
  for (const folder of ['packages/app/src', 'packages/ui/src']) {
    for (const name of readdirSync(path.join(root, folder), { recursive: true }).sort()) {
      const file = `${folder}/${name.split(path.sep).join('/')}`;
      if (!/\.tsx?$/.test(file) || /\.(test|spec)\.tsx?$/.test(file) || DEVELOPMENT.includes(file)) continue;
      sources[file] = readFileSync(path.join(root, file), 'utf8');
    }
  }
  return sources;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    checkAnchors(
      readFileSync(path.join(root, 'docs/gla-337-handler-audit.md'), 'utf8'),
      JSON.parse(readFileSync(path.join(root, 'docs/gla-337-handler-anchors.json'), 'utf8')),
      productionSources()
    );
    console.log('Handler audit: the list and the code have the same handlers');
  } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
