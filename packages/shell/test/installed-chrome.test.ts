// What the script in an installed app's page says to Appliance, in a real browser.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Page } from '../src/desktop-pages.ts';
import type { Note, Spot } from '../src/model.ts';
import { browsers } from './browser.ts';

const chrome = browsers.Chrome as (typeof browsers)[string] | undefined;
if (process.env.SHELL_REQUIRED) assert.ok(chrome, 'there has to be a Chrome here');

test('it points at what is pressed, by its place alone', { skip: !chrome && 'there is no Chrome here' }, async (t) => {
  const app = createServer((_, to) => {
    to.writeHead(200, { 'content-type': 'text/html' });
    to.end(
      `<!doctype html><title>Journal</title><main id="words"><p>One <b>x</b></p><my-words><b class="words" title="words">Two</b></my-words></main><aside><only-one>Three</only-one></aside><footer><blockquote>Four</blockquote></footer>`
    );
  }).listen(0, '127.0.0.1');
  await new Promise((done) => app.once('listening', done));
  const { port } = app.address() as AddressInfo;
  const pointed: Spot[] = [];
  let opens = true;
  let tell: (notes: Note[]) => void = () => undefined;
  const page = new Page(
    { host: `127.0.0.1:${port}`, connect: async () => connect(port, '127.0.0.1') },
    { point: (spot) => (pointed.push(spot), opens), watch: (heard) => ((tell = heard), () => undefined) }
  );
  t.after(() => {
    page.close();
    app.close();
    app.closeAllConnections();
  });
  const tab = await chrome!(t);
  await tab.go(await page.start('/entries/3?token=words#words'));
  const point = (at = 'b.words') => `document.querySelector('${at}').dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, composed: true, clientX: 20, clientY: 20 }))`;
  const until = async (what: string, ready: () => boolean) => {
    for (const end = Date.now() + 10_000; !ready(); await new Promise((r) => setTimeout(r, 20)))
      assert.ok(Date.now() < end, `never: ${what}`);
  };
  await until('its script', () => tell.length === 1);
  await tab.run(point());
  await until('a place', () => pointed.length === 1);
  const place = { page: '/entries/3', element: '*:nth-child(2) > b:nth-child(1)', shows: '' };
  assert.deepEqual(pointed, [place]);
  // What it says finds that element and no other, whatever the page calls it.
  for (const at of ['only-one', 'blockquote', 'main', 'body', 'p']) {
    const before = pointed.length;
    await tab.run(point(at));
    await until(at, () => pointed.length > before);
    const found = `[...document.querySelectorAll(${JSON.stringify(pointed.pop()!.element)})]`;
    assert.ok(await tab.run(`${found}.length === 1 && ${found}[0] === document.querySelector('${at}')`), at);
  }
  // A sign that an address may have is a number here.
  await tab.run(`history.pushState(null, '', '/@me/a+b')`);
  await tab.run(point());
  await until('a place there', () => pointed.length === 2);
  assert.equal(pointed.pop()!.page, '/%40me/a%2Bb');
  // One that is too long is not cut: another page's could begin the same.
  await tab.run(`history.pushState(null, '', '/' + 'a'.repeat(200))`);
  await tab.run(point());
  await until('the longest', () => pointed.length === 2);
  assert.equal(pointed.pop()!.page.length, 201);
  await tab.run(`history.pushState(null, '', '/' + 'a'.repeat(200) + '/first')`);
  const posts = () => tab.run<number>(`performance.getEntriesByName(location.origin + '/.appliance/comments').length`);
  const before = await posts();
  await tab.run(point());
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([pointed.length, await posts()], [1, before], 'it says so without asking');
  await tab.run(`history.pushState(null, '', '/entries/3')`);
  // It takes a mark there without a word of the comment.
  tell([{ id: 'note', on: 'app.journal', spot: place, text: '' }]);
  opens = false;
  await tab.run(point());
  await until('it was refused', () => pointed.length === 2);
});
