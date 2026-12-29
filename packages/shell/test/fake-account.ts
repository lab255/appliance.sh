/**
 * An account site to sign in to, on a free port of this computer. What is sent to
 * the real address comes here, and nothing is ever sent there. Its answers can be
 * made wrong in one thing at a time.
 */

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

const SITE = 'https://account.able.online';
const ISSUER = `${SITE}/api/auth`;

export type Claims = Record<string, unknown>;
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
export const seconds = () => Math.floor(Date.now() / 1000);

/** Write a token, signed in the way that the site does it unless `by` says how else. */
export type Signer = (text: string) => Buffer;
export function write(header: Claims, claims: Claims, by: Signer): string {
  const text = `${part(header)}.${part(claims)}`;
  return `${text}.${by(text).toString('base64url')}`;
}
export const ed25519 =
  (key: KeyObject): Signer =>
  (text) =>
    sign(null, Buffer.from(text), key);

/** What the person at the browser does. */
export interface Person {
  subject?: string;
  /** When they showed who they are, in seconds. */
  at?: number;
}
interface Code {
  asked: URLSearchParams;
  person: Required<Person>;
}

interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

export class FakeAccount {
  /** All that was asked for, by its real address. */
  readonly asked: string[] = [];
  /** What was sent for a code. */
  readonly forms: { headers: IncomingMessage['headers']; form: Record<string, string> }[] = [];
  /** All that nobody may write down. */
  readonly secrets: string[] = [];
  readonly key = generateKeyPairSync('ed25519');
  /** It has more than one: each region its own. */
  keys: unknown[] = [generateKeyPairSync('ed25519'), this.key].map(({ publicKey }, n) => ({
    ...{ ...publicKey.export({ format: 'jwk' }), kid: ['of another region', 'one'][n], alg: 'EdDSA' },
  }));
  about: Claims = {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/oauth2/authorize`,
    token_endpoint: `${ISSUER}/oauth2/token`,
    // It is not asked for its keys there.
    jwks_uri: 'https://elsewhere.example/keys',
  };
  /** The ID token for these claims. */
  token = (claims: Claims): unknown => write(this.header, claims, ed25519(this.key.privateKey));
  readonly header = { alg: 'EdDSA', kid: 'one' };
  /** Answers in place of the site, by path. None at all for `null`. */
  instead: Record<string, Answer | null> = {};
  private readonly codes = new Map<string, Code>();
  private port = 0;

  static async start(t: TestContext): Promise<FakeAccount> {
    const site = new FakeAccount();
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const answer = site.answer(request, Buffer.concat(chunks).toString());
      if (answer) response.writeHead(answer.status, answer.headers).end(answer.body);
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    site.port = (server.address() as AddressInfo).port;
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    return site;
  }

  /** As `fetch`, but for the site only, and that is here. */
  readonly fetch: typeof fetch = (address, how) => {
    const url = new URL(String(address));
    this.asked.push(url.href);
    if (url.origin !== SITE) throw new Error(`${url.href} was asked`);
    return fetch(`http://127.0.0.1:${this.port}${url.pathname}${url.search}`, how);
  };

  private answer(request: IncomingMessage, body: string): Answer | null {
    const path = request.url!;
    const json = (value: unknown, status = 200) => ({ status, body: JSON.stringify(value) });
    if (path in this.instead) return this.instead[path];
    if (path === '/.well-known/openid-configuration') return json(this.about);
    if (path === '/api/auth/jwks') return json({ keys: this.keys });
    if (path !== '/api/auth/oauth2/token' || request.method !== 'POST') return json({}, 404);

    const form = Object.fromEntries(new URLSearchParams(body));
    this.forms.push({ headers: request.headers, form });
    const its = this.codes.get(form.code);
    this.codes.delete(form.code);
    const proof = createHash('sha256')
      .update(form.code_verifier ?? '')
      .digest('base64url');
    const good =
      its &&
      form.grant_type === 'authorization_code' &&
      ['client_id', 'redirect_uri'].every((name) => form[name] === its.asked.get(name)) &&
      its.asked.get('code_challenge') === proof;
    if (!good) return json({ error: 'invalid_grant' }, 400);

    const { subject, at } = its.person;
    const now = seconds();
    const id_token = this.token({
      ...{ iss: ISSUER, aud: form.client_id, sub: subject, iat: now, exp: now + 36_000 },
      ...{ nonce: its.asked.get('nonce'), auth_time: at, acr: '0', at_hash: 'not looked at' },
    });
    const access_token = `us1_${randomBytes(16).toString('hex')}`;
    this.secrets.push(access_token, String(id_token), form.code_verifier);
    return json({ access_token, id_token, token_type: 'Bearer', expires_in: 900, scope: 'openid' });
  }

  /** Somebody signs in at this address, and is sent back with this. */
  visit(address: string, { subject = 'person-1', at = seconds() }: Person = {}): { code: string; state: string } {
    const asked = new URL(address).searchParams;
    const code = randomBytes(24).toString('base64url');
    const state = asked.get('state')!;
    this.codes.set(code, { asked, person: { subject, at } });
    this.secrets.push(code, state, asked.get('nonce')!);
    return { code, state };
  }
}
