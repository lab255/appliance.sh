// The colours and text of tokens.ts: that nothing has its own instead, and that they can be read.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Color } from 'aluminium';
import { cssRoles, MORE_CONTRAST, PALETTES, REFERENCE, systemOf, TEXT, type Role, type System } from '../src/tokens.ts';

/** What belongs in tokens.ts, wherever else it is. */
function strays(source: string): string[] {
  return [
    /(?<![\w&])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})\b/gi,
    /\b(?:rgb|hsl)a?\(|\bcolor-mix\(/gi,
    // Of a view, or in CSS; `opacity: 0` and 1 only hide and show.
    /\.opacity\(|\bopacity:\s*(?![01]\b(?!\.))[\d.]+/gi,
    /\bfontSize\(\s*[\d.]+|\bfont(?:-size)?:[^;}\n]*?\b[\d.]+(?:px|pt|r?em)\b/gi,
  ].flatMap((kind) => source.match(kind) ?? []);
}

test('no file of src has a colour, an opacity or a text size of its own', () => {
  const src = new URL('../src/', import.meta.url);
  const files = readdirSync(src).filter((name) => name.endsWith('.ts') && name !== 'tokens.ts');
  assert.ok(files.includes('ui.ts') && files.includes('page-comments.ts'));
  for (const file of files) assert.deepEqual(strays(readFileSync(new URL(file, src), 'utf8')), [], file);
  const css = readFileSync(new URL('../aluminium/web/dom.css', import.meta.url), 'utf8');
  assert.deepEqual(
    strays(css).filter((found) => !found.startsWith('font')),
    [],
    'dom.css'
  );
});

test('what looks for them finds them', () => {
  const each = [
    `.background('#ffffff0a')`,
    `color: #fff;`,
    `box-shadow: 0 2px 8px #0006;`,
    `rgba(255, 255, 255, 0.5)`,
    `.opacity(0.4)`,
    `.opacity(() => (on() ? 1 : 0.4))`,
    `opacity: .4;`,
    `.fontSize(12)`,
    `font-size: 12px;`,
    `font: 13px/1.4 system-ui;`,
  ];
  for (const source of each) assert.equal(strays(source).length, 1, source);
  const fine = [
    '`#${CSS.escape(id)}`',
    '`&#${code};`',
    '.fontSize(text.title.size)',
    'font: var(--alu-body-size)/1.4 x;',
  ];
  for (const source of fine) assert.deepEqual(strays(source), [], source);
});

type Rgb = [number, number, number];
const parts = (hex: string) => [1, 3, 5, 7].map((at) => parseInt(hex.slice(at, at + 2) || 'ff', 16));
/** A colour as it is seen on what is behind it. */
function over(hex: string, behind: Rgb): Rgb {
  const [r, g, b, a] = parts(hex);
  return [r, g, b].map((v, n) => (v * a + behind[n] * (255 - a)) / 255) as Rgb;
}
function luminance(color: Rgb): number {
  const [r, g, b] = color.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** As in WCAG 2. */
function ratio(a: Rgb, b: Rgb): number {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
}

const PAGES: Role[] = [
  'windowBackground',
  'sidebarBackground',
  'groupBackground',
  'elevatedBackground',
  'controlBackground',
];
const TINTS: Role[] = ['successBackground', 'warningBackground', 'infoBackground', 'dangerBackground'];
const FILLS: Role[] = ['fillHover', 'fillPressed', 'selectedBackground'];
/** What is on what, itself on a page, and the least contrast it may have. */
const PAIRS: [Role[], Role[], Role[], number][] = [
  [['label', 'secondaryLabel', 'success', 'warning', 'info', 'danger'], PAGES, ['windowBackground'], 4.5],
  [['label'], TINTS, ['windowBackground'], 4.5],
  [['label'], FILLS, PAGES, 4.5],
  // A button in a question that deletes something, on the web.
  [['danger'], ['fillHover'], ['controlBackground'], 4.5],
  [['onMark'], ['mark'], PAGES, 4.5],
  [['mark', 'focusRing'], PAGES, ['windowBackground'], 3],
];

for (const system of Object.keys(PALETTES) as System[]) {
  for (const more of [false, true]) {
    test(`text, marks and focus can be seen on ${system}${more ? ' with more contrast' : ''}`, () => {
      const natives = { ...REFERENCE[system], ...(more ? MORE_CONTRAST[system] : {}) };
      const hex = (role: Role) => {
        const color: Color = PALETTES[system][role];
        return typeof color === 'string' ? color : natives[color.system];
      };
      const window = over(hex('windowBackground'), [0, 0, 0]);
      const low: string[] = [];
      for (const [fronts, backs, pages, least] of PAIRS)
        for (const page of pages)
          for (const back of backs)
            for (const front of fronts) {
              const behind = over(hex(back), over(hex(page), window));
              const is = ratio(over(hex(front), behind), behind);
              if (is < least) low.push(`${front} on ${back} on ${page} is ${is.toFixed(2)}:1, not ${least}:1`);
            }
      assert.deepEqual(low, []);
    });
  }
}

test('nothing is smaller than a caption', () => {
  for (const roles of Object.values(TEXT))
    for (const { size } of Object.values(roles)) assert.ok(size >= roles.caption.size);
});

test('a page gets every role as CSS, and more contrast when that is asked for', () => {
  assert.deepEqual(['MacIntel', 'Win32', 'Linux x86_64'].map(systemOf), ['mac', 'windows', 'linux']);
  const [usual, more] = cssRoles(':host', 'mac').split('@media (prefers-contrast:more)');
  assert.match(usual, /^:host\{.*--alu-secondary-label:#ffffff8c;.*--alu-elevated-background:#1e1e1e;/);
  assert.match(usual, /--alu-caption-size:11px;/);
  assert.match(more, /^\{:host\{.*--alu-secondary-label:#ffffffcc;/);
  // Each one that is used is there.
  const page = readFileSync(new URL('../src/page-comments.ts', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../aluminium/web/dom.css', import.meta.url), 'utf8');
  for (const [, name] of (page + css).matchAll(/var\((--alu-[a-z-]+)\)/g)) assert.ok(usual.includes(`${name}:`), name);
});
