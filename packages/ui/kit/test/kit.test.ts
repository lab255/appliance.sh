import { readFileSync } from 'node:fs';
import { buildTokens, engine } from '@able.online/design';
import { describe, expect, it } from 'vitest';
import { generated } from '../scripts/generated.ts';
import { kit, terminalMinimumContrastRatio, terminalTheme } from '../src/index.js';
import { properties, sheets } from './css.ts';

const { vars, warnings } = buildTokens(kit);
/** A token's dark value, which is the only one in use. */
const dark = (value: string) => /^light-dark\(.*, ?(#\w+)\)$/.exec(value)?.[1] ?? value;
const rules = sheets.flatMap((sheet) => sheet.rules);
const everywhere = rules.filter((rule) => rule.selector === '[data-able-kit]').map(properties);
const floating = rules.filter((rule) => rule.selector.includes('.able-Menu')).map(properties);

/** The colours of a page, with Appliance's corrections. */
const page: Record<string, string> = Object.assign(
  Object.fromEntries(Object.entries(vars).map(([name, value]) => [name, dark(value)])),
  ...everywhere
);
/** On a menu, popover, dialog or toast. */
const menu: Record<string, string> = Object.assign({}, page, ...floating);

const { composite, contrastRatio, formatHex, parseHex } = engine;
/** What is seen of a see-through colour on an opaque one. */
const over = (color: string, below: string) => formatHex(composite(parseHex(color), parseHex(below)));
const contrast = (a: string, b: string) => contrastRatio(parseHex(a), parseHex(b));

describe('the kit', () => {
  it('is taken as it is given', () => expect(warnings).toEqual([]));

  it.each(Object.entries(generated))('%s is what the kit makes now: run `pnpm run generate:kit`', (path, text) => {
    expect(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')).toBe(text);
  });

  it('has every token that the stylesheets set or read', () => {
    const known = new Set([...Object.keys(vars), ...everywhere.flatMap(Object.keys)]);
    const named = rules.flatMap((rule) => String(rule).match(/--(able|appliance)-[\w-]+/g) ?? []);
    expect(named.filter((name) => !known.has(name))).toEqual([]);
  });
});

// With equal widths Inter draws "self - hostable". Chromium's widths are not seen here.
it('text has figures of their own width', () => expect(page['--able-numeric']).toBe('normal'));

describe('the focus ring', () => {
  it('is #A0A19F, 2 px wide, with a 2 px gap', () => {
    expect(page['--able-color-focus-ring']).toBe('#A0A19F');
    expect(page['--able-focus-width']).toBe('2px');
    expect(page['--able-focus-offset']).toBe('2px');
    const field = rules.filter((rule) => rule.selector.startsWith('.able-Field-control:is('));
    const offsets = field.flatMap((rule) => String(rule).match(/outline-offset: .*;/) ?? []);
    expect(offsets).toEqual(['outline-offset: var(--able-focus-offset);']);
  });

  // Not the light fills and the edges: the gap is always between them and the ring.
  const surface = page['--able-color-window-background'];
  const overlay = page['--able-surface-overlay'];
  it.each([
    ['the page', surface],
    ['a card', page['--able-color-group-background']],
    ['the sidebar', page['--able-color-sidebar-background']],
    ['a raised surface', page['--able-surface-raised']],
    ['the fill of a field or button', page['--able-color-control-background']],
    ['a menu or popover', overlay],
    ['a dialog', page['--able-surface-dialog']],
    ['a hovered row', page['--able-color-fill-hover']],
    ['a pressed row', page['--able-color-fill-pressed']],
    ['a hovered row in a menu', menu['--able-color-fill-hover']],
    ['a pressed row in a menu', menu['--able-color-fill-pressed']],
    ['a selected row', over(page['--able-color-accent-subtle'], surface)],
    ['a selected row in a menu', over(page['--able-color-accent-subtle'], overlay)],
    ['an error message', page['--able-color-danger-background']],
    ['a warning', page['--able-color-warning-background']],
    ['a success message', page['--able-color-success-background']],
    ['a notice', page['--able-color-info-background']],
    ['a sandbox label', page['--appliance-color-sandbox-background']],
  ])('is at least 3:1 on %s, %s', (_, color) => {
    expect(contrast(page['--able-color-focus-ring'], color)).toBeGreaterThanOrEqual(3);
  });
});

describe('the terminal', () => {
  const { background, black, ...colors } = terminalTheme;

  it('has the colours of the kit', () => {
    expect(background).toBe(page['--able-color-window-background']);
    expect(terminalTheme.foreground.toLowerCase()).toBe(page['--able-color-label']);
    expect(terminalTheme.red).toBe(page['--able-color-danger-text']);
    expect(terminalTheme.green).toBe(page['--able-color-success-text']);
    expect(terminalTheme.yellow).toBe(page['--able-color-warning-text']);
    expect(terminalTheme.blue).toBe(page['--able-color-info-text']);
    expect(terminalTheme.cyan.toLowerCase()).toBe(page['--appliance-color-sandbox']);
  });

  it.each(Object.entries(colors))('%s can be read', (_, color) => {
    expect(contrast(color, background)).toBeGreaterThanOrEqual(4.5);
  });

  it('lifts black until it can be read', () => {
    /** `increaseLuminance` of xterm.js 6.0.0, which it applies to text lighter than what is behind it. */
    const lift = (color: string, ratio: number): string => {
      let channels = color.match(/\w\w/g)!.map((pair) => parseInt(pair, 16));
      const hex = () => `#${channels.map((v) => (v + 256).toString(16).slice(1)).join('')}`;
      while (contrast(hex(), background) < ratio && channels.some((v) => v < 255)) {
        channels = channels.map((v) => Math.min(255, v + Math.ceil((255 - v) * 0.1)));
      }
      return hex();
    };
    expect(contrast(black, background)).toBeLessThan(terminalMinimumContrastRatio);
    expect(lift(black, terminalMinimumContrastRatio)).toBe('#818181');
    expect(contrast('#818181', background)).toBeGreaterThanOrEqual(4.5);
  });
});
