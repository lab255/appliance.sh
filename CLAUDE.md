# Appliance repository decisions

## Fluid Functionalism

GLA-271 decision, 2026-10-26: adopt [Fluid Functionalism](https://www.fluidfunctionalism.com)
as the motion/interaction doctrine layered on DS v2. This spike changes registry
wiring and compatibility policy only; **no visual change**. Font, token, and hover
migrations below are owner rulings for follow-up implementation, not shipped here.

### Registry and ownership

- Install lane: `packages/ui` (`@appliance.sh/ui`), consumed by `packages/app`.
  App `src/components/ui/*` remain re-export shims.
- Flavor: **radix**, using bare `@fluid/<name>` names, never `base/` names or
  `@base-ui`. Existing Radix dependencies are authoritative.
- `packages/ui/components.json` maps both components and ui to `src/components`,
  lib to `src/lib`, hooks to the existing `src/hooks`, and Tailwind v4 CSS to
  `src/theme.css`. No `tailwind.config` is needed. Its aliases resolve through
  `@/* -> ./src/*` in the UI tsconfig.
- Registry: `"@fluid": "https://www.fluidfunctionalism.com/r/{name}.json"`.
  From `packages/ui`, run `npx --yes shadcn@latest add @fluid/springs --yes`.
  The spike actually ran this command: one file landed at `src/lib/springs.ts`;
  no package or lockfile change, no primitive installation. It is not wired into
  production components or exported as a new feature.
- Never use `--overwrite`: every existing DS v2 component and test is locally
  authored. Inspect registry files and dependencies before each install.
- Preserve upstream files byte-pristine for upgrade comparisons against the live
  registry (see the drift-manifest section below). Springs is excluded from
  Prettier. The CLI dropped its leading 11 comment lines: the upstream checker
  reported `DIFFERS (-0 +11)`. Restoring the registry's exact `files[0].content`
  mechanically (JSON parse + file write, no code edits) made it report
  `CURRENT springs src/lib/springs.ts`. Check future installs for this CLI issue;
  a pristine policy alone cannot guarantee a buggy CLI preserves upstream text.

### LazyMotion: two options evaluated

**Choose (a): remove `strict`, keep asynchronous features and existing `m.*`.**
`MotionConfig reducedMotion="user"` and readiness behavior remain intact. FF's
`motion.*` can coexist with our `m.*` without strict-mode runtime exceptions.
Installed FF files retain upstream source, making upgrades reviewable without a
local Motion transform. Removing strict is a compatibility allowance, not an
instruction to replace existing `m.*` or eagerly load features.

**Reject (b): keep strict and generate an install-time `motion.* -> m.*` codemod.**
This can enforce lazy feature usage but requires a committed, reproducible
transform covering imports, aliases, component factories, and future upstream
syntax, plus upgrade-time regeneration and tests. Transformed files differ from
upstream and lose straightforward `CURRENT` results. It also requires validating
FF behavior before asynchronous features become ready. No handwritten conversion
or unused codemod is shipped because this option is not selected.

Bundle measurement on the same worktree and dependency lockfile, Vite 6.4.2:
build UI before app for each provider variant; compare all `packages/app/dist/*.js`
(exclude source maps), summing file bytes and Node `gzipSync` bytes per chunk.

| App library output         |    Strict | Non-strict | Delta |
| -------------------------- | --------: | ---------: | ----: |
| All JS, bytes              | 1,813,749 |  1,813,737 |   -12 |
| All JS, gzip bytes         |   441,540 |    441,535 |    -5 |
| Lazy features chunk, bytes |    58,356 |     58,356 |     0 |

Commands: `pnpm exec nx run @appliance.sh/app:build --skip-nx-cache` for the
baseline (builds dependencies), then `pnpm --filter @appliance.sh/ui run build`
and `pnpm --filter @appliance.sh/app run build` after removing strict. Gzip numbers
include chunk-hash/build-time noise. There is no meaningful cost from removing
the flag itself. **This is not a zero-cost claim for future FF components:**
importing full `motion` can put features into the eager graph and reduce lazy
splitting. Measure each adoption's consumer bundle. Springs has no Motion import.

### Mechanical compatibility guard

`packages/ui/src/components/fluid-policy.test.ts` reads every non-test JS/TS source
under UI, including all future FF installs, and rejects Motion's full `motion.*`
usage while the provider has `strict`. TypeScript parsing distinguishes imports,
aliases, comments, and unrelated objects; scanner coverage is intentionally broader
than a registry filename list. The existing design-system test still checks
reduced motion, the provider location, and asynchronous feature loading.

`motion.*` under the recorded non-strict provider is legal. Inline synthetic
sources exercise this same checker with a strict provider and require reports for
both direct and aliased Motion imports, independently of production policy.

`packages/ui/ff-manifest.json` records each installed FF file's registry item,
URL, registry date, and SHA-256 of its exact bytes. The drift test checks these
committed hashes without network access; the on-demand live check is fetching the
item's registry URL from the manifest and diffing `files[0].content` (no committed
tooling for this yet). The initial registry date records the spike's upstream comparison.
Sanctioned refresh: **legitimate upstream release → re-install the item via shadcn,
regenerate the manifest hash, note the registry version/date**. Follow the install
precautions above, including the CLI comment-loss check, and keep springs.ts
registry-pristine. Compute the hash from local file bytes with
`shasum -a 256 packages/ui/src/lib/springs.ts` and update that manifest entry;
keep the assertion when upgrading.

Run `pnpm --filter @appliance.sh/ui exec vitest run src/components/fluid-policy.test.ts`
for both checks. Final acceptance is `pnpm verify` in the foreground, including
builds before consumer typechecks.

### DS v2 constraints and owner rulings (2026-10-26)

- **Dark-only** (DS v2 rule 4). Deliberately ignore FF light-mode guidance.
- Interaction colors must be **named tokens** (DS v2 §A1), never `/5`, `/10`,
  `/15` opacity recipes. Hover must use a named hover token, never `--color-accent`.
- **Inter Variable with `opsz` replaces Geist sans.** This spike records the
  ruling; it does not change the current font assets or typography.
- Retime motion tokens to FF spring tiers: **fast 0.08s, moderate 0.16s, slow
  0.24s**, with named exits **0.06s / 0.12s / 0.16s** respectively. Future migration
  must reconcile existing DS v2 generated tokens rather than add ad hoc durations.
- **Fluid hover everywhere, including the sidebar.** Preserve reduced-motion
  behavior and named interaction tokens during adoption.

Proposed review gate: **code (Quinn)**, because the provider compatibility change
is non-trivial. Environment/configuration: none beyond repository registry wiring.

### GLA-281 overlay continuity (2026-10-27)

- Dialog/confirm content uses the **base** spring (160ms, bounce 0) and named
  base exit (120ms); the scrim keeps fast (80ms / 60ms). Tooltip, dropdown and
  popover use fast (80ms / 60ms). JS presence owns unmount, Radix owns interaction.
  This replaces CSS state-keyed animations whose interrupted exits restart at
  opacity 1. No hover motion is introduced; menu hover-glide remains deferred.
- Base wraps moderate, already consumed by toast. Dialog-on-base deliberately
  avoids introducing slow's bounce character. **Slow has no current consumer**;
  its first consumer requires a design pass. Registry springs remain pristine.
- Terminal and pod-log drawers deliberately remain still (0ms enter/exit).
  Their view lifecycle immediately detaches/reattaches xterm or aborts log
  streaming and restores focus. Deferring unmount for a decorative exit would
  retain those live effects and custom keyboard handlers after dismissal.
  A future animated drawer should separate presentation lifetime from session,
  stream and focus lifetime first; this task preserves immediate dismissal.

### GLA-277: selection weight without reflow (2026-10-27)

Registry checked: `/r/registry.json` and `/r/font-weight.json`. There is no
standalone ghost-width label item. The nearest helper, `font-weight`, deliberately
pins `opsz` to compensate width, selects at 550, and documents residual shifts
of ±0.4px (semibold) / ±0.7px (bold). Option A: install that helper pristine and
wrap it; this cannot satisfy automatic optical sizing or exact zero reflow.
Option B (recommended and implemented): local `WeightLabel`, ghost reserving 600,
visible `wght` 400 → 600, `opsz` automatic, CSS fast token (80ms), instant reduced
motion. No registry file or manifest change. Sidebar route labels and terminal
titles adopt it; settings has no separate navigation. Button variants stay intact.

### Owner live-pass rulings (2026-10-28, GLA-284)

- **Glide travels across gaps.** Supersedes GLA-280's “2px gaps inert” design:
  while inside a HoverGlide container, keep the last eligible row highlighted
  through gaps, padding, and active/disabled-row crossings, then glide to the
  next eligible row. Active/disabled rows remain excluded as destinations;
  crossing them now holds the last row instead of exiting and re-entering.
  Container leave, scroll, resize/mutation hygiene, and reduced-motion immediate
  behavior retain their existing clearing/suppression semantics.
- **Button Option B accepted.** Resolves PR #156's open A/B decision and
  supersedes ghost/outline active-token hover: use the named hover fill and
  explicitly use the active fill on press. Ghost hover text uses the ordinary
  foreground, replacing accent-foreground; outline already uses that foreground.
  Terminal pressed-preview remains deliberate and unchanged.
- **Weight-as-hierarchy confirmed 2026-10-28, both sidebar and terminal.**
  Settles PR #156's “hierarchy or heaviness?” live-pass question in favor of the
  existing GLA-277 400→600 WeightLabel treatment. No weight code change.

## able design system (2026-12-28)

Decision: Appliance moves onto [`@able.online/design`](https://www.npmjs.com/package/@able.online/design)
with its own compact technical kit, one group of components at a time. `packages/ui` keeps
its exports and props while the insides move, so screens do not change.

- **The kit is `packages/kit` (`@appliance.sh/kit`).** It has no React components. Those
  stay in `packages/ui`.
- **`@able.online/design` is pinned to one exact version** (`0.5.0`, no caret), because the
  stylesheets use class names and data attributes that able does not promise to keep.
  `packages/kit/test/contract.test.tsx` names the selectors that an upgrade breaks.
- **Two stylesheets, both outside able's layers.** `styles/overrides.css` corrects able's
  components; `styles/components.css` draws Appliance's own. Never edit able's stylesheet
  or class names, and never use `!important`.
- **Parts Appliance keeps:** Starting activity, log pane, loading spinner with words,
  weight without reflow, sidebar hover glide, overlay timing.
- **`"private": true` stays in `packages/kit/package.json` until the package exists on npm
  with trusted publishing set up.** Without that, publishing it fails and stops the release
  of every other package. Remove it before a published package depends on the kit.

A ruling marked **now** applies to all work from this date. One marked **once moved**
applies to a component only after it is drawn by able. Until then the sections above hold
for that component as they are written.

| Ruling                                                                                                                                                                                                                                                                    | Applies    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Fluid Functionalism stays the motion and interaction doctrine. Components come from able, and replace DS v2's own group by group.                                                                                                                                         | now        |
| No new `@fluid` install and no new Radix component. `springs.ts` stays pristine, with its manifest and drift test, until nothing reads it.                                                                                                                                | now        |
| Non-strict LazyMotion and `fluid-policy.test.ts` stay while anything imports Motion. Every pull request that moves components reports the app bundle before and after, measured as above.                                                                                 | now        |
| Dark-only.                                                                                                                                                                                                                                                                | now        |
| Inter Variable with `opsz`, and Geist Mono. The kit names the fonts, the page loads them.                                                                                                                                                                                 | now        |
| Motion is 80 / 160 / 240 ms, with exits of 60 / 120 / 160 ms.                                                                                                                                                                                                             | now        |
| Fluid hover everywhere, including the sidebar, with `HoverGlide`. It glides across gaps. `WeightLabel` goes from 400 to 600 without reflow. Button Option B.                                                                                                              | now        |
| Terminal and pod-log drawers stay still.                                                                                                                                                                                                                                  | now        |
| React Aria, through able, owns interaction. Radix remains only in components that have not moved.                                                                                                                                                                         | once moved |
| Interaction colors are still named tokens, never opacity recipes. Hover is `--able-color-fill-hover` (`#1A1A1A`, and `#262626` on a menu, popover, dialog or toast). Pressed is `--able-color-fill-pressed` (`#242424`, and `#2E2E2E`). `--color-*` names become aliases. | once moved |
| The focus ring is `--able-color-focus-ring`: `#A0A19F`, 2px wide, with a 2px gap, on every control. A focused field keeps its edge inside the gap.                                                                                                                        | once moved |
| Field, select, checkbox and switch edges are `--able-color-control-border`, `#9FA09E`. `#2E2E2E` is for hairlines and cards only.                                                                                                                                         | once moved |
| Labels of statuses, badges, fields, table columns and menu sections are uppercase Geist Mono, as able's technical language draws them. Headings, buttons and sentences stay in sentence case.                                                                             | once moved |
| Overlay timing stays: dialog 160 in, 120 out; scrim, tooltip, menu and popover 80 in, 60 out. React Aria's `data-entering` and `data-exiting` replace JS presence, on condition that an interrupted exit does not restart at full opacity.                                | once moved |
| Tab labels reserve the 600 width, as `WeightLabel` does.                                                                                                                                                                                                                  | once moved |
| The terminal uses `terminalTheme` and a minimum contrast ratio of 4.5. ANSI black stays dark, because it is a background.                                                                                                                                                 | once moved |
