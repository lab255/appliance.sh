# @appliance.sh/ui

Shared Appliance React 19 primitives. Import components from the root or named
subpaths, and import `@appliance.sh/ui/styles.css` once at the application root.
JavaScript imports do not load CSS. Fonts are self-hosted.

`tokens.css` provides standalone CSS variables; `theme.css` is a Tailwind v4
build-time source. Consumer classes require consumer CSS. Static primitives
are server-compatible; interactive primitives preserve per-file client boundaries.

From the repository root, run `pnpm run build` and then
`node scripts/ui-packed-smoke.mjs` to pack and production-build isolated Vite
and Next 15 consumers. The smoke also checks export declarations, client
directives, standalone tokens, local fonts, and hydrated Button/Toast behavior.
It requires a Playwright Chromium installation (or `UI_SMOKE_CHROMIUM` pointing
to a Chromium executable). Fixtures and their npm cache stay under the system
temporary directory; the script prints their location.

Mount `MotionProvider` from `/motion-provider` once around the interactive subtree
(inside application providers, outside routes). Install the tested `motion@13.4.4`;
the peer supports that stable major. Features load in a separate `domAnimation`
chunk. Without a provider, or before features load, primitives remain immediate
and readable. Initial SSR content never starts hidden.

Use `BannerPresence` from `/banner` at the owner of conditional banner state:
`<BannerPresence>{visible ? <Banner key="notice">Message</Banner> : null}</BannerPresence>`.
Use `SkeletonSwap` from `/skeleton-swap` with `loading`, `fallback`, and `children`
for a loading-to-content crossfade. `/skeleton` itself stays server-compatible.
Preference changes select immediate transitions; state updates and actions never
wait for animation. Toast and dialog providers continue to own their own state.

Transition constants are generated from `src/theme.css` during the build. Author
CSS with `duration-(--duration-fast)` or explicit variables, and motion elements
with `import * as m from 'motion/react-m'`. No layout projection or drag features
are loaded. Static-only packed routes assert that Motion stays out of their JS.
The fixture reports gzip bytes for initial, lazy-feature, and static-route JS;
`UI_SMOKE_BASELINE=1 UI_SMOKE_TARBALL=/path/to/pre-motion.tgz` measures the same
consumer against the extraction artifact.

### Overlays

Import `Dialog`, `DropdownMenu`, `Tooltip`, and `Popover` compositions from
`@appliance.sh/ui/dialog`, `/dropdown-menu`, `/tooltip`, and `/popover`. Content
components portal to the document body and accept Radix content props and refs.
Use `asChild` on triggers/items to keep native button or link semantics.

The application's single `MotionProvider` also mounts one `TooltipProvider`, so
all routes share the 400 ms first-open delay and 300 ms subsequent-open grace
period. Standalone consumers can mount `TooltipProvider` themselves. Do not add
one provider per tooltip. Popovers are available as a kit primitive; the packed
smoke fixture and overlay design-system tests include an interactive example.

Radix owns modal focus trapping, Escape/outside dismissal, screen-reader isolation
(`aria-hidden`) and background pointer blocking. `ConfirmProvider` keeps the
promise-based `useConfirm` API, Cancel autofocus, and programmatic-opener focus
restoration. Background isolation is tested behaviorally rather than requiring
the previous implementation's literal `inert` attribute.

Radix Presence retains closing surfaces for CSS animations using the existing
motion tokens: dialog entry is 200 ms opacity plus 0.98→1 scale, its scrim and exit
are 120 ms, and menus/tooltips/popovers fade over 120 ms. `useTransition` disables
animation until lazy features are ready; reduced-motion CSS makes all transitions
immediate. No separate duration or easing constants are introduced.

## The kit

`@appliance.sh/ui/kit` is how Appliance looks: a kit for the
[able design system](https://www.npmjs.com/package/@able.online/design), two stylesheets,
and the same colours for a terminal and for a native window. It uses nothing else of this
package, so a website that takes only the kit has none of the rest in its bundles.

| Import                                              | What it is                                                           |
| --------------------------------------------------- | -------------------------------------------------------------------- |
| `@appliance.sh/ui/kit`                              | `kit`, `kitOptions`, `terminalTheme`, `terminalMinimumContrastRatio` |
| `@appliance.sh/ui/kit/styles.css`                   | able's stylesheet, then `overrides.css`, then `components.css`       |
| `@appliance.sh/ui/kit/styles/overrides.css`         | What Appliance corrects in able's components                         |
| `@appliance.sh/ui/kit/styles/components.css`        | The parts that only Appliance has                                    |
| `@appliance.sh/ui/kit/tokens.css`                   | The kit's `--able-*` tokens, for a page without `DesignProvider`     |
| `@appliance.sh/ui/kit/aluminium/appliance.kit.toml` | The kit for an Aluminium window                                      |

```tsx
import '@fontsource-variable/inter/standard.css';
import '@fontsource-variable/geist-mono';
import '@appliance.sh/ui/kit/styles.css';
import { DesignProvider } from '@able.online/design/react';
import { kit } from '@appliance.sh/ui/kit';

<DesignProvider kit={kit} scheme="dark">
  …
</DesignProvider>;
```

- Install `@able.online/design` at the same exact version as this package has, with
  `react`, `react-dom` and `react-aria-components`. A second copy of able would not
  match the stylesheets.
- A page without `DesignProvider` also needs `@appliance.sh/ui/kit/tokens.css`, and
  `kitRootProps(kit)` from `@able.online/design` as the attributes of its root
  element. Without them no token has a value.
- `styles.css` has all of able. To load only what a site uses, import able's own files,
  such as `@able.online/design/styles/core.css` and `@able.online/design/styles/react/Button.css`,
  and then `@appliance.sh/ui/kit/styles/overrides.css` and
  `@appliance.sh/ui/kit/styles/components.css`.
- Figures have equal widths only where they stand in a column, because Inter then also
  widens hyphens and spaces. Use `<Text numeric>`, or align the column to the end.
- The kit names the fonts and does not load them. To import them as above, install
  `@fontsource-variable/inter` and `@fontsource-variable/geist-mono` too. Without them the
  system's fonts are used.
- The kit is dark only.

### Change it

- `kit/src/kit.ts` has everything that is a parameter of able. After a change, run
  `pnpm run generate:kit` and commit `kit/tokens.css` and `kit/aluminium/appliance.kit.toml`.
- `kit/styles/overrides.css` corrects able's components. `kit/styles/components.css` draws the
  parts that only Appliance has. Both are outside able's layers, so they win without
  `!important`. Do not edit able's own files.
- `@able.online/design` is pinned to one exact version, because the stylesheets use its
  class names and data attributes. After an upgrade, `kit/test/contract.test.tsx` names each
  selector that finds nothing. Look at the components too: a test cannot see them.
