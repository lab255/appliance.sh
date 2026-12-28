// The kit: the parameters that make @able.online/design look like Appliance.
// What no parameter reaches is in styles/overrides.css.
import { createKit, type KitOptions } from '@able.online/design';

const SANS = "'Inter Variable', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
const MONO = "'Geist Mono Variable', ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace";

export const kitOptions: KitOptions = {
  name: 'Appliance',
  // Labels of statuses, fields and columns are uppercase mono.
  language: 'technical',
  purpose: 'product',
  density: 'compact',
  // Checked boxes and switches follow it. The focus ring does not.
  accent: '#EDEDED',
  // Every other colour is solved against the page.
  canvas: { dark: '#0A0A0A' },
  neutral: { hue: 0, chroma: 0 },
  status: { danger: '#F58989', warning: '#F8D177', success: '#78E29F', info: '#77B5F8' },
  radius: { control: 6, small: 4, large: 10, xl: 10, group: 10 },
  // Final on the web: density does not scale them. Aluminium takes one height, and does.
  controlHeight: { small: 32, regular: 36, large: 40 },
  typeScale: { base: 14, regular: 400, emphasis: 600 },
  // 0.6 puts the hairline on #2E2E2E.
  stroke: { width: 1, contrast: 0.6 },
  // Exits are shorter, which no parameter says: styles/overrides.css.
  motion: { short: 80, medium: 160, long: 240, easing: { cubicBezier: [0.25, 1, 0.5, 1] } },
  // The darkest gray that is kept as given. A darker one is lifted to this.
  focusRing: { width: 2, offset: 2, color: '#A0A19F' },
  elevation: 'flat',
  highlight: 'glide',
  web: {
    scheme: 'dark',
    // Named, not shipped: the page loads them.
    fonts: { sans: SANS, mono: MONO, display: SANS },
    emphasis: 'crisp',
    expression: 'functional',
  },
};

export const kit = createKit(kitOptions);
