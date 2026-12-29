/**
 * Signing in with a browser, as the account of this computer. The browser only
 * carries a code from the account site to here. This asks the site itself what the
 * code is worth, and keeps nothing of the answer but whether it is the same person.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { Who } from './account.ts';
import { subjectOf } from './idtoken.ts';
import type { SignedIn, SignIn } from './sessions.ts';
import type { Way } from './ways.ts';

/** The account site. No other address is ever asked, whatever a browser or the site says. */
const SITE = 'https://account.able.online';
export const ISSUER = `${SITE}/api/auth`;
export const ABOUT = `${SITE}/.well-known/openid-configuration`;
export const KEYS = `${ISSUER}/jwks`;
/** What this is called there. It has no secret: any program on this computer could read it. */
export const CLIENT = 'appliance-desktop-web';
/** Where the site sends the browser back to. */
export const RETURN = '/signin/return';

/** How long a person has to sign in. */
export const WITHIN = 5 * 60_000;
/** How many can be at it at once. */
export const MOST_WAITING = 5;
/** Who signed in to the site longer ago does so again. In seconds. */
export const MAX_AGE = 12 * 60 * 60;
const ANSWER_WITHIN = 10_000;
/**
 * The site is asked for less, or one that it lets through could be too old by the time its token is here:
 * the code can take all of that time, and there are three answers of the site to wait for.
 */
export const ASKED_AGE = MAX_AGE - (WITHIN + 3 * ANSWER_WITHIN) / 1000;

export interface AccountOptions {
  way: Way;
  /** Who this computer is signed in as, or null. It is asked each time. */
  computer: () => Promise<Who | null>;
  fetch?: typeof fetch;
  /** How long the site has for an answer, in milliseconds. */
  within?: number;
}

/** A sign-in that somebody is at. */
interface Waiting {
  /** Of the browser that started it. */
  key: string;
  /** What its page was opened with. */
  ticket: string | undefined;
  nonce: string;
  /** Without it the code is worth nothing. It does not leave this computer before the code is here. */
  verifier: string;
  until: number;
}

const random = () => randomBytes(32).toString('base64url');

/** An address of the site, or an error if it is anywhere else. */
function onSite(address: unknown): URL {
  const url = new URL(String(address));
  if (url.origin !== SITE) throw new Error('not an address of the account site');
  return url;
}

export class AccountSignIn implements SignIn {
  private readonly way: Way;
  private readonly computer: AccountOptions['computer'];
  private readonly fetch: typeof fetch;
  private readonly within: number;
  /** By `state`, which the site gives back with the code. */
  private readonly waiting = new Map<string, Waiting>();

  constructor({ way, computer, fetch: its = fetch, within = ANSWER_WITHIN }: AccountOptions) {
    this.way = way;
    this.computer = computer;
    this.fetch = its;
    this.within = within;
  }

  async begin(key: string, ticket?: string, fresh = false): ReturnType<SignIn['begin']> {
    const now = Date.now();
    // A browser that starts again is not at the one before any more.
    for (const [state, one] of this.waiting) if (one.key === key || one.until <= now) this.waiting.delete(state);
    if (this.waiting.size >= MOST_WAITING) return null;
    const [state, nonce, verifier] = [random(), random(), random()];
    // It has its place before the site is asked, so that nobody has the site asked for nothing.
    this.waiting.set(state, { key, ticket, nonce, verifier, until: now + WITHIN });
    let url: URL;
    try {
      url = onSite((await this.about()).authorization_endpoint);
    } catch (error) {
      this.waiting.delete(state);
      throw error;
    }

    const its = {
      ...{ response_type: 'code', client_id: CLIENT, redirect_uri: this.back, scope: 'openid' },
      ...{ state, nonce, max_age: String(fresh ? 0 : ASKED_AGE) },
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    };
    for (const [name, value] of Object.entries(its)) url.searchParams.set(name, value);
    return { url: url.href, state };
  }

  async finish(key: string, { code, state }: { code: string; state: string }, ticket?: string): Promise<SignedIn> {
    const started = this.waiting.get(state);
    // It is good for one try, whoever makes it.
    this.waiting.delete(state);
    // A page can be sent here with the code of somebody else. That one has another key.
    if (started?.key !== key || started.ticket !== ticket || started.until <= Date.now()) return 'not good';

    const { nonce, verifier } = started;
    const { token_endpoint } = await this.about();
    const form = { grant_type: 'authorization_code', code, redirect_uri: this.back, client_id: CLIENT };
    const body = new URLSearchParams({ ...form, code_verifier: verifier });
    const [{ id_token }, { keys }] = await Promise.all([
      this.ask(onSite(token_endpoint), { method: 'POST', body }),
      this.ask(KEYS),
    ]);
    if (typeof id_token !== 'string') return 'not good';
    const subject = subjectOf(id_token, keys, { issuer: ISSUER, client: CLIENT, nonce, maxAge: MAX_AGE });
    if (!subject) return 'not good';
    const its = await this.computer();
    if (!its) return 'not good';
    return subject === its.subject ? 'good' : 'another account';
  }

  forget(): string[] {
    const keys = [...this.waiting.values()].map(({ key }) => key);
    this.waiting.clear();
    return keys;
  }

  private get back(): string {
    return this.way.origin + RETURN;
  }

  /** What the site says of itself. */
  private async about(): Promise<Record<string, unknown>> {
    const about = await this.ask(ABOUT);
    if (about.issuer !== ISSUER) throw new Error('not the account site');
    return about;
  }

  private async ask(address: string | URL, how: RequestInit = {}): Promise<Record<string, unknown>> {
    const { fetch } = this;
    // It would take the code along to wherever it is sent.
    const answer = await fetch(address, { ...how, redirect: 'error', signal: AbortSignal.timeout(this.within) });
    if (!answer.ok) throw new Error(`the account site answered ${answer.status}`);
    return (await answer.json()) as Record<string, unknown>;
  }
}
