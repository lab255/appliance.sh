// Reads the two stylesheets for the tests.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postcss, { type AtRule, type Rule } from 'postcss';
import parser from 'postcss-selector-parser';

export const sheets = ['styles/overrides.css', 'styles/components.css'].map((path) => {
  const rules: Rule[] = [];
  postcss.parse(readFileSync(join(import.meta.dirname, '..', path), 'utf8')).walkRules((rule) => {
    const parent = rule.parent as AtRule;
    if (!(parent.type === 'atrule' && parent.name === 'keyframes')) rules.push(rule);
  });
  return { path, rules };
});

/** The custom properties a rule sets. */
export const properties = (rule: Rule): Record<string, string> => {
  const set: Record<string, string> = {};
  rule.walkDecls(/^--/, ({ prop, value }) => void (set[prop] = value));
  return set;
};

const products = (parts: string[][]): string[] =>
  parts.reduce<string[]>((all, part) => all.flatMap((start) => part.map((end) => start + end)), ['']);

/**
 * What must be found on a page for a selector to do all that it says. `:is(a, b)`
 * needs an a and a b. `:not(a)` needs something it applies to, and an a that it spares.
 */
export function needs(selector: string): string[] {
  const parts = (node: parser.Selector): string[] =>
    products(
      node.nodes.map((part) => {
        if (part.type !== 'pseudo') return [String(part)];
        if (part.value.startsWith('::')) return [''];
        if (part.value === ':is') return part.nodes.flatMap((each) => parts(each).map((text) => `:is(${text.trim()})`));
        if (part.value === ':not') return [String(part), ...part.nodes.map((each) => `:is(${String(each).trim()})`)];
        return [String(part)];
      })
    );
  // jsdom cannot find `a:has(> [b]) c`, so this looks for `a c` and for `a > [b]`.
  const plain = selector.replace(/^(.*?):has\((.*?)\)(.*)$/, '$1$3, $1 $2');
  return parser()
    .astSync(plain)
    .nodes.flatMap(parts)
    .map((text) => text.trim());
}
