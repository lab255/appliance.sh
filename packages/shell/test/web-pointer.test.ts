// What the pointer is over on the web, where Aluminium's parts are elements, in a real browser.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { browsers } from './browser.ts';

const chrome = browsers.Chrome as (typeof browsers)[string] | undefined;
if (process.env.SHELL_REQUIRED) assert.ok(chrome, 'there has to be a Chrome here');

test('what is round the button of a card is the card’s', { skip: !chrome && 'there is no Chrome here' }, async (t) => {
  const css = await readFile(new URL('../aluminium/web/dom.css', import.meta.url), 'utf8');
  const box = (left: number, width: number) => `left:${left}px;top:${left}px;width:${width}px;height:${width}px`;
  const tab = await chrome!(t);
  await tab.go(
    `data:text/html,${encodeURIComponent(`<!doctype html><style>${css} body { margin: 0; }</style><div class="alu-root" style="width:200px;height:200px">
      <div id="card" class="alu alu-surface alu-clickable" style="${box(0, 200)}"></div>
      <div id="round" class="alu alu-surface" data-testid="home.ours.notes.beside" style="${box(20, 60)}">
        <button id="get" class="alu alu-button" style="${box(4, 52)}">Get</button></div></div>`)}`
  );
  const at = (place: number) => tab.run<string>(`document.elementFromPoint(${place}, ${place}).id`);
  assert.deepEqual([await at(22), await at(40)], ['card', 'get']);
  // While a press picks what to comment on it takes them, as each part with a name does then.
  await tab.run(`document.getElementById('round').classList.add('alu-clickable')`);
  assert.deepEqual([await at(22), await at(40)], ['round', 'get']);
});
