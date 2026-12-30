/** What the page was opened with. Only the ticket stays in the address, as a page that is loaded again needs it too. */

import { fits, fromBrowser, type Hello } from '../src/serve/api.ts';

/** What this tab keeps while the person is at the account site. None of it lets anybody in by itself. */
export interface Kept {
  state: string;
  ticket?: string;
}

export interface Arrival {
  ticket?: string;
  /** What the account site sent the browser back with. */
  its?: Hello['with'];
  /** The person was there, and did not sign in. */
  refused: boolean;
  /** It is the way back from the account site, whatever that sent along. */
  isBack: boolean;
  /** What is to be in the address from now on. */
  address: string;
}

const { open, with: brings } = fromBrowser.hello.some;

/** Another program can have left anything there. */
function read(kept: string | null): Kept | null {
  try {
    return JSON.parse(kept ?? 'null') as Kept | null;
  } catch {
    return null;
  }
}

/** `kept`: what this tab kept when it left for the account site, if it did. */
export function arrive(href: string, kept: string | null): Arrival {
  const { pathname, searchParams: said } = new URL(href);
  const left = read(kept);
  const isBack = pathname === '/signin/return';
  const ticket = isBack ? left?.ticket : said.get('open');
  const good = fits(open, ticket) ? ticket : undefined;
  // Any page can send this one here with a code of its own. Only what this tab began is gone on with.
  const isOurs = isBack && !!left && said.get('state') === left.state;
  const its = { code: said.get('code'), state: left?.state };
  return {
    ...(good && { ticket: good }),
    ...(isOurs && fits(brings.of[0], its) && { its }),
    refused: isOurs && said.has('error'),
    isBack,
    address: good ? `/?open=${good}` : '/',
  };
}
