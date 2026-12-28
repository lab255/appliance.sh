// The files that are made from the kit, and kept in git for who reads them without
// running it: a page with no React, and the Aluminium desktop.
import { renderTokens } from '@able.online/design';
import { toAluminiumToml } from '@able.online/design/aluminium';
import { kit } from '../src/kit.ts';

/** Each file, by its path in this package. */
export const generated: Record<string, string> = {
  'tokens.css': renderTokens(kit),
  'aluminium/appliance.kit.toml': toAluminiumToml(kit),
};
