# @appliance.sh/kit

How Appliance looks: a kit for the [able design system](https://www.npmjs.com/package/@able.online/design),
two stylesheets, and the same colours for a terminal and for a native window. It has no
React components of its own. Appliance's components are in `@appliance.sh/ui`.

| Import                                           | What it is                                                           |
| ------------------------------------------------ | -------------------------------------------------------------------- |
| `@appliance.sh/kit`                              | `kit`, `kitOptions`, `terminalTheme`, `terminalMinimumContrastRatio` |
| `@appliance.sh/kit/styles.css`                   | able's stylesheet, then `overrides.css`, then `components.css`       |
| `@appliance.sh/kit/tokens.css`                   | The kit's `--able-*` tokens, for a page without `DesignProvider`     |
| `@appliance.sh/kit/aluminium/appliance.kit.toml` | The kit for an Aluminium window                                      |

## Use it

```tsx
import '@fontsource-variable/inter/standard.css';
import '@fontsource-variable/geist-mono';
import '@appliance.sh/kit/styles.css';
import { DesignProvider } from '@able.online/design/react';
import { kit } from '@appliance.sh/kit';

<DesignProvider kit={kit} scheme="dark">
  …
</DesignProvider>;
```

- Install `@able.online/design` at the same exact version as this package has, with
  `react`, `react-dom` and `react-aria-components`. A second copy of able would not
  match the stylesheets.
- A page without `DesignProvider` also needs `@appliance.sh/kit/tokens.css`, and
  `kitRootProps(kit, 'dark')` from `@able.online/design` as the attributes of its root
  element. Without them no token has a value.
- `styles.css` has all of able. To load only what a site uses, import able's own files,
  such as `@able.online/design/styles/core.css` and `@able.online/design/styles/react/Button.css`,
  and then `@appliance.sh/kit/styles/overrides.css` and
  `@appliance.sh/kit/styles/components.css`.
- Figures have equal widths only where they stand in a column, because Inter then also
  widens hyphens and spaces. Use `<Text numeric>`, or align the column to the end.
- The fonts are named and not shipped. Without them the system's fonts are used.
- The kit is dark only.

## Change it

- `src/kit.ts` has everything that is a parameter of able. After a change, run
  `pnpm run generate` and commit `tokens.css` and `aluminium/appliance.kit.toml`.
- `styles/overrides.css` corrects able's components. `styles/components.css` draws the
  parts that only Appliance has. Both are outside able's layers, so they win without
  `!important`. Do not edit able's own files.
- `@able.online/design` is pinned to one exact version, because the stylesheets use its
  class names and data attributes. After an upgrade, `test/contract.test.tsx` names each
  selector that finds nothing. Look at the components too: a test cannot see them.
