/*
 * For shipped-program.spec.ts: builds the CLI as it is shipped, for this
 * computer. Only this differs: whose block lists count, the first port for an
 * app, as other tests run at the same time, and on a Mac the program that keeps
 * the keys.
 *
 *   bun shipped-program-fixture.mjs <policy> <key program> <program to write>
 */
import { build } from 'bun';
import { readFileSync } from 'node:fs';

const [policy, keyProgram, outfile] = process.argv.slice(2);
const left = new Map([
  [
    /sdk.dist.esm.models.catalogue-trust\.js$/,
    ['catalogueTrustPolicyFromManifest(CATALOGUE_RELEASE_MANIFEST)', policy],
  ],
  [/cli.src.appliance-runtime\.ts$/, ['candidate = 20000', 'candidate = 27000']],
  [/cli.src.utils.credential-store\.ts$/, ["'/usr/bin/security'", JSON.stringify(keyProgram)]],
]);

const built = await build({
  entrypoints: ['src/appliance.ts'],
  compile: { outfile },
  plugins: [
    {
      name: 'test',
      setup({ onLoad }) {
        for (const [filter, [from, to]] of left) {
          onLoad({ filter }, ({ path }) => {
            const parts = readFileSync(path, 'utf8').split(from);
            if (parts.length !== 2) throw new Error(`${path} does not have ${from} once`);
            left.delete(filter);
            return { contents: parts.join(to), loader: path.endsWith('.ts') ? 'ts' : 'js' };
          });
        }
      },
    },
  ],
});
if (!built.success) throw new AggregateError(built.logs, 'the program was not built');
if (left.size) throw new Error(`not used: ${[...left.keys()].join(', ')}`);
