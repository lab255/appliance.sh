/** What the server writes down of what happened. There is no room in it for a token, a code or an address. */

import type { EndWhy } from './api.ts';
import type { Browser } from './key.ts';

export interface Entry {
  what:
    | 'bad proof'
    | 'not opened from Appliance'
    | 'sent to sign in'
    | 'sign-in not good'
    /** The account site could not be asked. */
    | 'sign-in failed'
    | 'another account'
    | 'asked for a yes'
    | 'yes'
    | 'no'
    | 'no answer'
    | 'could not ask'
    | 'nothing asked for a while'
    | 'too many browsers'
    | 'session'
    | 'calls that are not there'
    | 'key that is over'
    /** Any program on this computer can say that there is one. */
    | 'worker of another program'
    | 'session over';
  browser: Browser;
  /** The code of its key that people compare. */
  code?: string;
  why?: EndWhy;
  /** The way in, for what is about all that came by it. */
  way?: string;
}
export type Log = (entry: Entry) => void;

export const lineOf = ({ what, browser, code, why, way }: Entry, at: Date): string =>
  [at.toISOString(), browser, code ?? '-', what, ...[why, way].flatMap((more) => (more ? [`(${more})`] : []))].join(
    ' '
  );
