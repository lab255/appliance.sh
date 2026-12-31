// The colours and text of tokens.ts: that nothing has its own instead, and that they can be read.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Color, SystemColorName } from 'aluminium';
import { proxyScript, sampleScript } from '../src/page-comments.ts';
import { cssRoles, MORE_CONTRAST, PALETTES, REFERENCE, systemOf, TEXT, WEB, type System } from '../src/tokens.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const WEB_CSS = read('aluminium/web/dom.css');
const COMMENTS_CSS = read('src/page-comments.ts').split(/replaceSync\(`|`\);/)[1];

/** What belongs in tokens.ts, wherever else it is. */
function strays(source: string): string[] {
  return [
    /(?<![\w&])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})\b/gi,
    /\b(?:rgb|hsl)a?\(\s*[\d.]|\bcolor-mix\(/gi,
    // Of a view, or in CSS; `opacity: 0` and 1 only hide and show.
    /\.opacity\(|\bopacity:\s*(?![01]\b(?!\.))[\d.]+/gi,
    /\bfontSize\((?:[^()]|\([^()]*\))*?(?<![\w.])\d|\bfontSize\s*(?:\?\?|[=:])\s*\d/g,
    /\bfont(?:-size)?:[^;}]*?\b[\d.]+(?:px|pt|r?em)\b/gi,
  ].flatMap((kind) => source.match(kind) ?? []);
}
/** One that is put into the text of a style, whatever it is. An id in a selector and a character by its number are not. */
const putIn = (source: string): string[] =>
  source.match(
    /(?<!&)#\$\{(?!CSS\.escape\()|\b(?:opacity|font(?:-size)?|color|background(?:-color)?|border(?:-[a-z]+)*|outline(?:-color)?|box-shadow|fill|stroke):[^;:`{}#]*\$\{/g
  ) ?? [];

test('no file of src has a colour, an opacity or a text size of its own', () => {
  const files = readdirSync(new URL('../src/', import.meta.url), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && name !== 'tokens.ts')
    .map((name) => `src/${name}`);
  assert.ok(files.includes('src/ui.ts') && files.includes('src/page-comments.ts'));
  for (const file of [...files, 'web/main.ts', 'aluminium/web/dom.css']) {
    assert.deepEqual(strays(read(file)), [], file);
    assert.deepEqual(putIn(read(file)), [], file);
  }
  // It draws what the core tells it to, so there a size is put in.
  assert.deepEqual(strays(read('aluminium/web/dom.js')), []);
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
    `font:\n    13px/1.4 system-ui,\n    sans-serif;`,
    `.fontSize(\n  big() ? 18 : text.body.size\n)`,
    `const size = w.fontSize ?? 13;`,
  ];
  for (const source of each) assert.equal(strays(source).length, 1, source);
  const put = [
    'color: #${grey};',
    'opacity: ${faint};',
    'font-size: ${12}px;',
    'font: ${size}px/1.4 system-ui;',
    'border: 1px solid ${line};',
  ];
  for (const source of put) assert.equal(putIn(source).length, 1, source);
  const fine = [
    '`#${CSS.escape(id)}`',
    '`&#${code};`',
    '.fontSize(text.title.size).width(20)',
    'font: var(--alu-body-size)/1.4 x;',
    '`rgba(${r},${g},${b},${a / 255})`',
  ];
  for (const source of fine) assert.deepEqual([...strays(source), ...putIn(source)], [], source);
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

/** What a stylesheet says of `selector`, which is written there like this. The last one counts. */
function declared(css: string, selector: string, property: string): string | undefined {
  let found: string | undefined;
  for (const [, selectors, body] of css.replace(/\/\*[^]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g))
    if (selectors.split(',').some((one) => one.trim() === selector))
      found = new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+)`).exec(body)?.[1] ?? found;
  return found;
}
/** The role a declaration has. */
function role(value: string | undefined): string {
  if (value === 'transparent') return 'clear';
  if (value === 'inherit') return 'label';
  const name = /^var\(--alu-([a-z-]+)\)$/.exec(value ?? '')?.[1];
  assert.ok(name, `one role, not ${value}`);
  return name.replace(/-./g, (dash) => dash[1].toUpperCase());
}

test('a long word breaks where it is drawn as where it is measured, so that none of it is cut off', () => {
  for (const selector of ['.alu-root', '.alu-ruler'])
    assert.equal(declared(WEB_CSS, selector, 'overflow-wrap'), 'break-word', selector);
});

/** What is over the window, from the lowest up, where we put text, marks and controls. */
const PLACES = [
  [],
  ['sidebarBackground'],
  ['groupBackground'],
  ['elevatedBackground'],
  ['controlBackground'],
  ['groupBackground', 'controlBackground'],
];
/** What is on what, and the least contrast it may have. */
type Drawn = [fronts: string[], over: string[][], least: number];
const DRAWN: Drawn[] = [
  [['label', 'secondaryLabel', 'success', 'warning', 'info', 'danger'], PLACES, 4.5],
  [['label'], [['successBackground'], ['warningBackground'], ['infoBackground'], ['dangerBackground']], 4.5],
  [['mark', 'focusRing'], PLACES, 3],
  // `iconButton`: pointed at, on, on and marked.
  [
    ['label'],
    PLACES.flatMap((place) => [
      [...place, 'fillHover'],
      [...place, 'selectedBackground'],
    ]),
    4.5,
  ],
  [['onMark'], [['mark']], 4.5],
  // `mark`: its sign.
  [['controlBackground'], [['success'], ['warning'], ['danger'], ['info'], ['secondaryLabel']], 4.5],
];

/** The buttons of dom.css in each state, by their own rules. */
const BUTTONS = ['.alu-button', "[data-style='Plain']", "[data-style='Prominent']", '.alu-destructive'].flatMap(
  (kind) => {
    const selector = kind === '.alu-button' ? kind : `.alu-button${kind}`;
    const of = (property: string) =>
      role(declared(WEB_CSS, selector, property) ?? declared(WEB_CSS, '.alu-button', property));
    return PLACES.concat([['questionBackground']]).flatMap((place): Drawn[] => [
      [[of('color')], ['--rest', '--hover', '--pressed'].map((state) => [...place, of(state)]), 4.5],
      // Nothing asks this of what is turned off, but it should be readable.
      [[role(declared(WEB_CSS, '.alu-button:disabled', 'color'))], [[...place, of('--off')]], 3],
    ]);
  }
);
const ON_THE_WEB: Drawn[] = [
  ...BUTTONS,
  [
    ['label', role(declared(WEB_CSS, '.alu-alert p', 'color'))],
    [[role(declared(WEB_CSS, '.alu-alert', 'background'))]],
    4.5,
  ],
  [
    [role(declared(WEB_CSS, '.alu::placeholder', 'color'))],
    [[role(declared(WEB_CSS, '.alu-textinput', 'background'))]],
    4.5,
  ],
  [['focusRing'], [['questionBackground']], 3],
  // A list's chosen row on a Mac, and what else has text on the accent.
  [['selectedContentText'], [['selectedContentBackground']], 4.5],
];

const inComments = (selector: string, property: string) => role(declared(COMMENTS_CSS, selector, property));
const PANEL = inComments('.panel', 'background');
const IN_COMMENTS: Drawn[] = [
  [[inComments('.panel', 'color'), inComments('.note', 'color'), inComments('.pill .hint', 'color')], [[PANEL]], 4.5],
  [
    [inComments('.panel', 'color'), inComments('.panel li > button:hover .note', 'color')],
    [[PANEL, inComments('.panel li > button:hover', 'background')]],
    4.5,
  ],
  [[inComments('.stop', 'color')], [[PANEL, inComments('.stop', 'background')]], 4.5],
  [[inComments('.note', 'color'), 'danger'], [[inComments('.write', 'background')]], 4.5],
  [[inComments('.icon:disabled', 'color')], [[PANEL], [inComments('.write', 'background')]], 3],
  [[inComments('.pin', 'color')], [[inComments('.pin', 'background')]], 4.5],
  [['focusRing'], [[inComments('.pin', 'color')]], 3],
];

/** Text fields: where each is, the role of its edge, and of its ring when it has the focus. */
const FIELDS = ['textinput', 'secureinput', 'numberinput', 'textarea', 'select'].map((kind) => {
  const of = (selector: string, property: string) =>
    /^(\d)px solid (var\(.*\))$/.exec(declared(WEB_CSS, `.alu-${kind}${selector}`, property) ?? '')!;
  return {
    edge: of('', 'border'),
    ring: of(':focus-visible', 'outline'),
    fill: declared(WEB_CSS, `.alu-${kind}`, 'background'),
  };
});
/** The buttons' ring, and whether some of it is on the button. */
const RING = /^2px solid (var\(.*\))$/.exec(declared(WEB_CSS, '.alu-button:focus-visible', 'outline')!)![1];
const RING_OFF = ['.alu-button', '.alu-checkbox input', '.alu-switch input', ".alu[role='radiogroup']"].every(
  (one) => parseInt(declared(WEB_CSS, `${one}:focus-visible`, 'outline-offset')!) >= 1
);

for (const system of Object.keys(PALETTES) as System[]) {
  for (const more of [false, true]) {
    const natives = { ...REFERENCE[system], ...(more ? MORE_CONTRAST[system] : {}) };
    /** The colours, with `own` over them, and what `drawn` has too little contrast in. */
    const look = (own: Partial<Record<string, string>>) => {
      const all: Partial<Record<string, Color>> = { ...PALETTES[system], ...(own as Partial<Record<string, Color>>) };
      const hex = (name: string) => {
        const color = all[name] ?? natives[name as SystemColorName];
        assert.ok(color, name);
        return typeof color === 'string' ? color : natives[color.system];
      };
      const on = (layers: string[]) =>
        layers.reduce((below, name) => over(hex(name), below), over(hex('windowBackground'), [0, 0, 0]));
      const low = (drawn: Drawn[]) =>
        drawn.flatMap(([fronts, places, least]) =>
          places.flatMap((layers) =>
            fronts.flatMap((front) => {
              const is = ratio(over(hex(front), on(layers)), on(layers));
              return is < least ? [`${front} on ${layers.join(' on ') || 'the window'} is ${is.toFixed(2)}:1`] : [];
            })
          )
        );
      return { hex, on, low };
    };
    const when = `${system}${more ? ' with more contrast' : ''}`;

    test(`text, marks and focus can be seen on ${when}`, () => {
      assert.deepEqual(look({}).low([...DRAWN, ...IN_COMMENTS]), []);
    });

    test(`the web version's buttons and questions can be read on ${when}`, () => {
      const { low, on } = look(WEB[system]);
      assert.deepEqual(low([...DRAWN, ...ON_THE_WEB]), []);
      // A question is set off from the page, which the scrim makes darker.
      for (const place of PLACES)
        assert.ok(ratio(on(['questionBackground']), on([...place, 'scrim'])) > 1.1, place.join());
    });

    test(`the edge of a text field and the ring of a button can be seen on ${when}`, () => {
      const { hex, on, low } = look(WEB[system]);
      const everywhere = PLACES.concat([['questionBackground']]);
      // An edge is over the field's own fill, and next to what the field is on.
      const edge = (border: string, fill: string, place: string[]) => {
        const is = ratio(over(hex(border), on([...place, fill])), on(place));
        assert.ok(is >= 3, `${border} on ${place.join(' on ') || 'the window'} is ${is.toFixed(2)}:1`);
      };
      for (const { edge: border, ring, fill } of FIELDS) {
        for (const place of everywhere) edge(role(border[2]), role(fill), place);
        // With the focus it is a ring, in place of its edge. A rule for every input would come before the fields' own.
        assert.doesNotMatch(WEB_CSS, /\.alu input:focus/);
        assert.equal(role(ring[2]), 'focusRing');
        assert.ok(+ring[1] > +border[1]);
        assert.deepEqual(low([[[role(ring[2])], everywhere, 3]]), []);
      }
      const box = /1px solid (var\([^)]*\))/.exec(declared(COMMENTS_CSS, '.write', 'border')!)![1];
      edge(role(box), inComments('.write', 'background'), [PANEL]);
      assert.equal(declared(COMMENTS_CSS, '.write:focus-within', 'box-shadow'), '0 0 0 1px var(--alu-focus-ring)');
      assert.match(read('src/comments-ui.ts'), /focused\.get\(\) \? colors\.focusRing : colors\.fieldBorder/);
      edge('fieldBorder', 'controlBackground', ['elevatedBackground']);

      const buttons = BUTTONS.flatMap(([, fills]) => fills);
      assert.deepEqual(low([[[role(RING)], RING_OFF ? everywhere : [...everywhere, ...buttons], 3]]), []);
    });

    test(`a comment mark can be seen on a page of any colour on ${when}`, () => {
      const { hex } = look({});
      for (const mark of ['.pin', '.box', '.box span'])
        assert.match(declared(COMMENTS_CSS, mark, 'box-shadow')!, /var\(--alu-on-mark\).*var\(--alu-label\)/);
      const dark = over(hex('onMark'), [0, 0, 0]);
      const pages: Rgb[] = [over(hex('mark'), dark), [200, 30, 30], [30, 160, 60], [250, 220, 40]];
      for (let grey = 0; grey < 256; grey++) pages.push([grey, grey, grey]);
      for (const page of pages)
        assert.ok(Math.max(ratio(dark, page), ratio(over(hex('label'), page), page)) >= 3, page.join());
    });
  }
}

test('whatever has the focus has a gray ring', () => {
  for (const { focusRing } of Object.values(PALETTES)) {
    const [r, g, b] = over(focusRing as string, [0, 0, 0]);
    assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 4, String(focusRing));
  }
  for (const css of [WEB_CSS, COMMENTS_CSS])
    for (const [, selector, body] of css.replace(/\/\*[^]*?\*\//g, '').matchAll(/([^{}]*:focus[^{}]*)\{([^{}]*)\}/g))
      for (const [, name] of body.matchAll(/(?:outline|border-color):[^;]*var\(--alu-([a-z-]+)\)/g))
        assert.equal(name, 'focus-ring', selector.trim());
});

test('a state of a button is one background', () => {
  assert.doesNotMatch(WEB_CSS, /background-image|gradient/);
  for (const [state, value] of [
    ['', '--rest'],
    [':hover', '--hover'],
    [':active', '--pressed'],
    [':disabled', '--off'],
  ])
    assert.equal(declared(WEB_CSS.replace(/@media[^{]*\{/g, ''), `.alu-button${state}`, 'background'), `var(${value})`);
  for (const system of Object.values(WEB)) for (const hex of Object.values(system)) assert.match(hex, /^#[\da-f]{6}$/);
});

test('nothing is smaller than a caption', () => {
  for (const roles of Object.values(TEXT))
    for (const { size } of Object.values(roles)) assert.ok(size >= roles.caption.size);
});

test('a page gets every role as CSS, and more contrast when that is asked for', () => {
  assert.deepEqual(['MacIntel', 'Win32', 'Linux x86_64'].map(systemOf), ['mac', 'windows', 'linux']);
  const [usual, more] = cssRoles('.ours', 'mac').split('@media (prefers-contrast:more)');
  assert.match(usual, /^\.ours\{.*--alu-secondary-label:#ffffff8c;.*--alu-elevated-background:#1e1e1e;/);
  assert.match(usual, /--alu-caption-size:11px;/);
  assert.match(more, /^\{\.ours\{.*--alu-secondary-label:#ffffffcc;/);
  // Each one that is used is there.
  const used = (css: string) => [...css.matchAll(/var\((--alu-[a-z-]+)\)/g)].map(([, name]) => name);
  const web = cssRoles('.alu-root', 'mac', WEB.mac);
  for (const name of used(COMMENTS_CSS)) assert.ok(usual.includes(`${name}:`), name);
  for (const name of used(WEB_CSS)) assert.ok(web.includes(`${name}:`), name);
  // What dom.js reads as numbers.
  for (const system of Object.keys(WEB) as System[])
    assert.match(
      cssRoles('.alu-root', system, WEB[system]),
      /--alu-sidebar-background:#[\da-f]{6};.*--alu-body-size:\d+px;/
    );
});

test('a page that is commented on has no say in the colours', () => {
  // Its own styles for our host come before the ones on `:host`.
  for (const script of [proxyScript(), sampleScript()]) assert.doesNotMatch(script, /:host/);
});
