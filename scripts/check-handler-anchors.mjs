import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));

const lines = (text) => text.split('\n').map((line) => line.trim());

/** How often `source`, one or more whole lines, is in `text`. Indentation does not count. */
function occurrences(text, source) {
  const wanted = lines(source);
  const found = lines(text);
  return found.filter((_, at) => wanted.every((line, offset) => found[at + offset] === line)).length;
}

/** The handler as written, without its attribute, spaces, code quotes and the mark of a shortened text. */
const handlerText = (text) => text.replace(/^.*?\bon[A-Z]\w*=\{/s, '').replace(/[\s`]|…$/g, '');

/**
 * Row N of the audit's table and entry N of the manifest describe the same handler. It is found by
 * its text in the file, so lines may move. A text that is in the file more than once is listed that
 * often, and with one verdict, because nothing else tells those handlers apart.
 */
export function checkAnchors(document, anchors, readSource) {
  const rows = [...document.matchAll(/^\| (.+?) +\| \[[^\]]+\]\(\.\.\/([^)]+)\) +\| (\S+) /gm)].map(
    ([, handler, file, verdict]) => ({ handler, file, verdict })
  );
  assert.equal(rows.length, anchors.length, 'Audit inventory changed: review the anchor manifest');
  const listed = new Map();
  rows.forEach(({ handler, file, verdict }, index) => {
    const { file: expected, source } = anchors[index];
    const where = `${file}: ${source}`;
    assert.equal(file, expected, `Row ${index + 1} of the audit and of the manifest name different files`);
    const [row, entry] = [handlerText(handler), handlerText(source)];
    assert.ok(
      row !== '' && entry !== '' && (row.startsWith(entry) || entry.startsWith(row)),
      `${where}\nRow ${index + 1} of the audit describes another handler: ${handler}`
    );
    const same = listed.get(where) ?? { file, source, verdict, count: 0 };
    assert.equal(verdict, same.verdict, `${where}\nTwo verdicts for one text: add the next line to each source`);
    same.count += 1;
    listed.set(where, same);
  });
  for (const [where, { file, source, count }] of listed) {
    assert.equal(
      occurrences(readSource(file), source),
      count,
      `${where}\nHandler changed, removed or added: review it, then update the audit and manifest together`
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
