// Writes the generated files. Not part of `build`, which would hide from the
// tests that the files in git are out of date.
import { writeFileSync } from 'node:fs';
import { generated } from './generated.ts';

for (const [path, text] of Object.entries(generated)) writeFileSync(new URL(`../${path}`, import.meta.url), text);
