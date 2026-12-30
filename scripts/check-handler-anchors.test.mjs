import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAnchors, handlersIn, rowName } from './check-handler-anchors.mjs';

const row = (anchor, verdict = 'clean') =>
  `| ${rowName(anchor)}   | [a.tsx](../${anchor.file}) | ${verdict} | reason |`;
const anchor = (component, handler, file = 'a.tsx') => ({ file, component, handler });
const check = (anchors, source, rows = anchors.map((one) => row(one))) =>
  checkAnchors(rows.join('\n'), anchors, () => source);
const changed = /changed, removed or added/;

const save = anchor('Form', 'onClick={save}');
const form = (body) => `function Form() {\n  return (\n    <>\n${body}\n    </>\n  );\n}\n`;

test('finds a handler wherever its lines are', () => {
  check([save], form('<Button onClick={save} />'));
  check([save], `// more\n\n\n${form('<p>\n<Button\n  size="sm"\n  onClick={save}\n/>\n</p>')}`);
  const long = anchor('Form', 'onClick={() => { open(first, second); }}');
  check([long], form('<a onClick={() => {\n  open(\n    first,\n    second,\n  );\n}} />'));
});

test('rejects a handler that changed or is gone', () => {
  assert.throws(() => check([save], form('<Button onClick={store} />')), changed);
  assert.throws(() => check([save], form('<Button />')), changed);
  assert.throws(() => check([save], form('<Button onSubmit={save} />')), changed);
  const waits = anchor('Form', 'onClick={async () => { await paintPending(show); work(); }}');
  check([waits], form('<a onClick={async () => { await paintPending(show); work(); }} />'));
  assert.throws(
    () => check([waits], form('<a onClick={async () => { void paintPending(show); work(); }} />')),
    changed
  );
});

test('notices a change inside a quoted text, also of a space', () => {
  const retry = anchor('Form', "onRefetch={() => client.invalidateQueries({ queryKey: ['host'] })}");
  const code = (key) => form(`<R onRefetch={() =>\n  client.invalidateQueries({\n    queryKey: [${key}],\n  })\n} />`);
  check([retry], code("'host'"));
  for (const other of ["'host '", "'ho st'", "' host'", "'host,'"])
    assert.throws(() => check([retry], code(other)), changed);

  // Two spaces, a line break and a comma before a bracket are text here, not layout.
  for (const text of ["'a  b'", '`a\n  ${b}  c`', "'(a,)'", '`${a},)`', '/a  b,]/']) {
    const source = form(`<a onClick={() => open(${text})} />`);
    const [{ component, handler }] = handlersIn(source);
    check([anchor(component, handler)], source);
    const other = source.replace(text, text.replace(/\s+|,(?=[)\]])/, ' ,'));
    assert.throws(() => check([anchor(component, handler)], other), changed);
  }
});

test('a last comma is layout, but a hole in a list is not', () => {
  const list = anchor('Form', 'onClick={() => open([a, b])}');
  check([list], form('<a onClick={() => open([a, b,],)} />'));
  assert.throws(() => check([list], form('<a onClick={() => open([a, b,,])} />')), changed);
});

test('does not take a comment or a string for a handler', () => {
  for (const gone of [
    '{/*\n<Button onClick={save} />\n*/}',
    '{/*\n<Button onClick={save} />\n*/}\n<Button onClick={other} />',
    "{'<Button onClick={save} />'}",
  ])
    assert.throws(() => check([save], form(gone)), changed);
});

test('tells handlers with the same text apart by their component', () => {
  const steps = [anchor('Pick', 'onClick={next}'), anchor('Send', 'onClick={next}')];
  const source = steps.map(({ component }) => `const ${component} = () => <a onClick={next} />;`).join('\n');
  const rows = [row(steps[0], 'clean'), row(steps[1], 'fixed')];
  check(steps, source, rows);
  assert.throws(() => check(steps, source, rows.toReversed()), /name different handlers/);
  assert.throws(() => check([steps[0]], 'const Send = () => <a onClick={next} />;'), changed);
});

test('a handler that repeats in a component is listed as often as it is there, with one verdict', () => {
  const twice = form('<a onClick={save} /><b onClick={save} />');
  check([save, save], twice);
  assert.throws(() => check([save], twice), changed);
  assert.throws(() => check([save, save], form('<a onClick={save} />')), changed);
  assert.throws(() => check([save, save], twice, [row(save), row(save, 'fixed')]), /two verdicts for one name/);
});

test('rejects a table and a manifest that differ', () => {
  const source = form('<a onClick={save} />');
  assert.throws(() => check([save], source, []), /Audit inventory changed/);
  assert.throws(() => check([save], source, [row({ ...save, file: 'b.tsx' })]), /name different files/);
  assert.throws(() => check([save], source, [row({ ...save, handler: 'onClick={x}' })]), /name different handlers/);
});

test('reads the handlers that are not a plain click', () => {
  assert.deepEqual(handlersIn("export function open() {\n  button.addEventListener('click', () => go());\n}"), [
    { component: 'open', handler: "button.addEventListener('click', () => go())" },
  ]);
  assert.deepEqual(handlersIn('const Retry = forwardRef(() => <R onRefetch={() => query.refetch()} />);'), [
    { component: 'Retry', handler: 'onRefetch={() => query.refetch()}' },
  ]);
});
