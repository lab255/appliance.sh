import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAnchors } from './check-handler-anchors.mjs';

const row = (handler, verdict = 'clean', file = 'a.tsx') =>
  `| ${handler} | [a.tsx](../${file}) | ${verdict} | reason |`;
const check = (rows, sources, text) =>
  checkAnchors(
    rows.join('\n'),
    sources.map((source) => ({ file: 'a.tsx', source })),
    () => text
  );

test('finds a handler wherever its lines are', () => {
  check([row('save')], ['onClick={save}'], 'onClick={save}');
  check([row('save')], ['onClick={save}'], '<p>\n\n\n    onClick={save}\n</p>');
  check(
    [row('() => { open(); close(); }')],
    ['onClick={() => {\nopen();'],
    '\n  onClick={() => {\n    open();\n    close();'
  );
});

test('rejects a handler that changed or is gone', () => {
  const drifted = /changed, removed or added/;
  assert.throws(() => check([row('save')], ['onClick={save}'], 'onClick={store}'), drifted);
  assert.throws(() => check([row('save')], ['onClick={save}'], 'onClick={save} disabled'), drifted);
  assert.throws(
    () => check([row('() => { open(); }')], ['onClick={() => {\nopen();'], 'onClick={() => {\nawait open();'),
    drifted
  );
});

test('a text that repeats is listed as often as it is there, with one verdict', () => {
  const twice = ['onClick={save}', 'onClick={save}'];
  check([row('save'), row('save')], twice, twice.join('\n'));
  assert.throws(() => check([row('save')], ['onClick={save}'], twice.join('\n')), /changed, removed or added/);
  assert.throws(() => check([row('save'), row('save')], twice, twice[0]), /changed, removed or added/);
  assert.throws(() => check([row('save'), row('save', 'fixed')], twice, twice.join('\n')), /Two verdicts for one text/);
});

test('rejects a table and a manifest that differ', () => {
  const text = 'onClick={save}\nonClick={open}';
  const sources = text.split('\n');
  check([row('save'), row('open')], sources, text);
  assert.throws(() => check([row('save')], sources, text), /Audit inventory changed/);
  assert.throws(() => check([row('open'), row('save')], sources, text), /describes another handler/);
  assert.throws(() => check([row('save', 'clean', 'b.tsx'), row('open')], sources, text), /name different files/);
});
