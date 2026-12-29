import { loadCatalogueIndex } from './utils/catalogue-index.js';
import { catalogueProblem, type CatalogueProblem } from './utils/catalogue-problem.js';
import { runtimeRoot } from './utils/runtime-registry.js';
import {
  PINNED_CATALOGUE_TRUST,
  freeCatalogueEntries,
  type CatalogueEntry,
  type CatalogueTrustPolicy,
} from '@appliance.sh/sdk';

const DEFAULT_CATALOGUE_ORIGIN = 'https://www.appliance.sh';

function catalogueOrigin(): string {
  const raw = process.env.APPLIANCE_CATALOGUE_URL?.trim() || DEFAULT_CATALOGUE_ORIGIN;
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error('APPLIANCE_CATALOGUE_URL must use HTTPS (except localhost development)');
  }
  return url.toString().replace(/\/$/, '');
}

export async function searchCatalogue(
  query: string,
  options: { root?: string; origin?: string; fetch?: typeof fetch; policy?: CatalogueTrustPolicy; now?: Date } = {}
): Promise<{
  entries: CatalogueEntry[];
  stale: boolean;
  /** When its signature was last checked. For a saved list that is now. */
  verifiedAt: string;
  /** When the list came from the catalogue, if that is known. */
  fetchedAt?: string;
  problem?: CatalogueProblem['code'];
}> {
  const origin = (options.origin ?? catalogueOrigin()).replace(/\/$/, '');
  const fetcher = options.fetch ?? fetch;
  let problem: CatalogueProblem['code'] | undefined;
  const verified = await loadCatalogueIndex({
    root: options.root ?? runtimeRoot(),
    origin,
    fetch: fetcher,
    policy: options.policy ?? PINNED_CATALOGUE_TRUST,
    now: options.now ?? new Date(),
    allowExpired: true,
    onSaved: (why) => (problem = catalogueProblem(why).code),
  });
  const needle = query.trim().toLocaleLowerCase();
  const entries = freeCatalogueEntries(verified.payload).filter((entry) => {
    if (!needle) return true;
    return [entry.appId, entry.name, entry.description, entry.license, entry.publisher.name, ...entry.categories]
      .join('\n')
      .toLocaleLowerCase()
      .includes(needle);
  });
  const { stale, verifiedAt, fetchedAt } = verified;
  return { entries, stale, verifiedAt, ...(fetchedAt && { fetchedAt }), ...(problem && { problem }) };
}

export async function runRuntimeSearch(argv = process.argv.slice(2)): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('Usage: appliance runtime search <query> [--json]');
    console.log('Search the verified free-app catalogue. APPLIANCE_CATALOGUE_URL overrides the origin.');
    console.log('With --json, a failure is {"error":{"code","reason"}} on standard output, and exit code 1.');
    console.log('The code is "unverified", "unreachable" or "unknown". If a saved list is shown, it is its "problem".');
    return;
  }
  const query = argv.filter((argument) => !argument.startsWith('-')).join(' ');
  const json = argv.includes('--json');
  const result = await searchCatalogue(query).catch((error) => {
    if (json) console.log(JSON.stringify({ error: catalogueProblem(error) }));
    throw error;
  });
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  // `install` refuses then, too, however new the saved list is.
  const isRefused = result.problem === 'unverified';
  if (isRefused) {
    console.error(
      'Warning: the Catalogue sent a list that could not be verified, so it was not used. This is the saved one, and ' +
        'nothing in it can be installed now. Try again later.'
    );
  } else if (result.stale) {
    console.error(
      'Warning: this is an old saved list, so nothing in it can be installed now. Check the internet connection and search again.'
    );
  }
  if (result.entries.length === 0) {
    console.log('No free apps matched.');
    return;
  }
  console.log('NAME\tVERSION\tLICENSE\tPUBLISHER\tURL');
  for (const { name, version, license, publisher, bundle } of result.entries) {
    console.log(`${name}\t${version}\t${license}\t${publisher.name}\t${bundle.url}`);
  }
  if (!result.stale && !isRefused) console.error('To install one: appliance runtime install <url>');
  console.error(`Verified signed index at ${result.verifiedAt}.`);
}
