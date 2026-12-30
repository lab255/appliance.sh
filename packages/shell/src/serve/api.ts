/**
 * What a page in a browser can ask of Appliance, and all that it is told.
 *
 * What is not in here does not exist. A shape is data, so that what a message has
 * to look like and its type are one thing, and test/serve-api.json holds a copy of
 * them all: one that changes needs another `API`. The page reads this file too, so
 * there is nothing of Node in it.
 */

export const API = 1;
export const SOCKET = `/api/v${API}/socket`;
/** Of one message from a browser, in bytes. */
export const MAX_MESSAGE = 64 * 1024;

export type Shape =
  /** Anything that a message can hold. Whoever reads it checks it. */
  | { is: 'any' }
  | { is: 'nothing' }
  | { is: 'yes' }
  | { is: 'flag' }
  /** A whole number that is not below zero. */
  | { is: 'whole' }
  /** `like` is an expression that all of it has to match. */
  | { is: 'text'; max?: number; like?: string }
  | { is: 'one'; of: readonly string[] }
  | { is: 'list'; of: Shape }
  /** These fields, some of these, and no others. */
  | { is: 'fields'; all: Fields; some: Fields }
  | { is: 'either'; of: readonly Shape[] };
type Fields = Readonly<Record<string, Shape>>;

interface Plain {
  any: string | number | boolean | object | null;
  nothing: null;
  yes: true;
  flag: boolean;
  whole: number;
  text: string;
}
/** The type of what fits a shape. */
export type Of<S> = S extends { is: infer I extends keyof Plain }
  ? Plain[I]
  : S extends { is: 'one'; of: readonly (infer T)[] }
    ? T
    : S extends { is: 'list'; of: infer T }
      ? Of<T>[]
      : S extends { is: 'either'; of: readonly (infer T)[] }
        ? Of<T>
        : S extends { all: infer A; some: infer B }
          ? { [K in keyof A]: Of<A[K]> } & { [K in keyof B]?: Of<B[K]> }
          : never;

function match(shape: Shape, value: unknown): boolean {
  switch (shape.is) {
    case 'any':
      return value !== undefined;
    case 'nothing':
      return value === null;
    case 'yes':
      return value === true;
    case 'flag':
      return typeof value === 'boolean';
    case 'whole':
      return Number.isSafeInteger(value) && (value as number) >= 0;
    case 'text':
      return (
        typeof value === 'string' &&
        value.length <= (shape.max ?? Infinity) &&
        (!shape.like || new RegExp(`^(?:${shape.like})$`).test(value))
      );
    case 'one':
      return shape.of.includes(value as string);
    case 'list':
      return Array.isArray(value) && value.every((one) => match(shape.of, one));
    case 'fields': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
      const { all, some } = shape;
      const known = (key: string) => Object.hasOwn(all, key) || Object.hasOwn(some, key);
      const held = value as Record<string, unknown>;
      return (
        Object.keys(held).every(known) &&
        Object.entries(all).every(([key, its]) => Object.hasOwn(held, key) && match(its, held[key])) &&
        Object.entries(some).every(([key, its]) => !Object.hasOwn(held, key) || match(its, held[key]))
      );
    }
    case 'either':
      return shape.of.some((one) => match(one, value));
  }
}
export const fits = <const S extends Shape>(shape: S, value: unknown): value is Of<S> => match(shape, value);

const any = { is: 'any' } as const;
const nothing = { is: 'nothing' } as const;
const yes = { is: 'yes' } as const;
const flag = { is: 'flag' } as const;
const whole = { is: 'whole' } as const;
const text = { is: 'text' } as const;
const like = (like: string, max?: number) => ({ is: 'text', like, ...(max && { max }) }) as const;
const one = <const T extends readonly string[]>(...of: T) => ({ is: 'one', of }) as const;
const list = <const S extends Shape>(of: S) => ({ is: 'list', of }) as const;
const either = <const T extends readonly Shape[]>(...of: T) => ({ is: 'either', of }) as const;
function fields<const A extends Fields>(all: A): { is: 'fields'; all: A; some: Record<never, never> };
function fields<const A extends Fields, const B extends Fields>(all: A, some: B): { is: 'fields'; all: A; some: B };
function fields(all: Fields, some: Fields = {}): Shape {
  return { is: 'fields', all, some };
}

/** So many bytes, in base64url, in the one way to write them: the last character has bits to spare, and they are zero. */
const bytes = (count: 16 | 32 | 64) =>
  like(`[A-Za-z0-9_-]{${Math.floor((count * 4) / 3)}}${count % 3 === 1 ? '[AQgw]' : '[AEIMQUYcgkosw048]'}`);
/** An instant, in UTC. */
const time = like('\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z');
const build = like('[A-Za-z0-9._-]{1,64}');
/** Of an app, as the Catalogue has them. */
const id = like('[a-z0-9]+(?:[.-][a-z0-9]+)*', 200);
/** The command gets it as an argument, so it is not to look like an option. */
const version = like('[0-9A-Za-z][0-9A-Za-z.+_-]{0,99}');
/** Which file it is, byte for byte. */
const digest = like('sha256:[0-9a-f]{64}');
/** A random number that the page makes, to ask later what became of a call. */
const op = bytes(16);

/** What went wrong, beside the one below. The page has the words for each. */
const plainCodes = one(
  /** There is no such call, or not from here. */
  'not-allowed',
  /** Its arguments are not what it takes. */
  'bad-request',
  /** The list of apps is too old to install from, or a newer one could not be verified. */
  'stale-catalogue',
  /** That app, in that version, is not in the list. */
  'not-listed',
  /** There is another file by now than the page showed, so it was not installed. It has to look at the list again. */
  'changed',
  'not-installed',
  /** Another app has its id as a name, so it is not sure which one is meant. */
  'ambiguous',
  /** It works unseen. */
  'no-page',
  /** Something is being changed already. */
  'busy',
  /** The `appliance` command is not there, or too old to check what it installs. */
  'unavailable',
  /** This computer could not reach the Catalogue, or what was to be downloaded. */
  'unreachable',
  'too-many',
  /** Nothing is kept of that `op`. */
  'unknown',
  /**
   * Something else. What it was is only for the person at the computer: the
   * command can name a folder, or an address that is good for a while.
   */
  'failed'
);
const error = either(
  fields({ code: plainCodes }),
  /** There is a question, and only the person at the computer can answer it. */
  fields({ code: one('needs-computer'), about: one('publisher', 'needs', 'unvouched') })
);

const tier = one('first-party', 'known', 'unknown');
/** Where it is downloaded from is not in it. */
const listing = fields({
  id: text,
  name: text,
  version: text,
  digest,
  about: text,
  license: text,
  publisher: text,
  tier,
  categories: list(text),
});
const owned = fields(
  { id: text, name: text, version: text, publisher: text, tier, running: flag, opens: flag },
  /** It stopped, and was not meant to. `exit`: the code it ended with. */
  { trouble: fields({}, { exit: whole }) }
);
/** Whoever sends it reads it as an address too: a port can still be too high. */
const opened = fields({ url: like('http://127\\.0\\.0\\.1:[1-9]\\d{0,4}/\\S*') });
const none = fields({});

/** `changes`: it changes something on this computer, and so has an `op`. */
export const calls = {
  'catalogue.browse': {
    changes: false,
    args: none,
    returns: fields({ listings: list(listing), stale: flag }, { checked: time }),
  },
  'catalogue.installed': { changes: false, args: none, returns: list(owned) },
  /** Of what the page showed, as it was listed. */
  'catalogue.install': { changes: true, args: fields({ id, version, digest }), returns: nothing },
  'catalogue.open': { changes: true, args: fields({ id }), returns: opened },
  'catalogue.stop': { changes: true, args: fields({ id }), returns: nothing },
  'ops.result': {
    changes: false,
    args: fields({ op }),
    returns: either(
      fields({ pending: yes }),
      fields({ done: yes, value: either(nothing, opened) }),
      fields({ done: yes, error })
    ),
  },
  'session.end': { changes: false, args: none, returns: nothing },
} as const satisfies Record<string, { changes: boolean; args: Shape; returns: Shape }>;

export const events = {
  'installed.changed': none,
  'op.done': fields({ op }),
  'session.ending': fields({ minutes: whole }),
} as const;
const event = <const N extends keyof typeof events>(name: N) =>
  fields({ is: one('event'), name: one(name), data: events[name] });

/** What a browser sends. */
export const fromBrowser = {
  hello: fields(
    {
      is: one('hello'),
      api: whole,
      build,
      /** The public half of the browser's key, on the curve P-256. */
      key: fields({ kty: one('EC'), crv: one('P-256'), x: bytes(32), y: bytes(32) }),
      /** That it has the other half. */
      proof: bytes(64),
    },
    {
      /** What Appliance put in the address when it opened the browser. */
      open: bytes(16),
      /** Without `with`: to sign in as somebody else than who is signed in to the site. */
      fresh: yes,
      with: either(fields({ code: like('[!-~]+', 2048), state: bytes(32) }), fields({ session: bytes(32) })),
    }
  ),
  call: fields({ is: one('call'), id: whole, name: text, args: any }, { op }),
} as const;

/** The database in which a browser keeps its key. */
export const KEPT_IN = 'appliance';

export const ends = one(
  'signed-out',
  'ended',
  'expired',
  'idle',
  'refused',
  'no-answer',
  'other-account',
  'elsewhere',
  /** The page was opened by something else, and Appliance has to open it. */
  'open-from-app',
  /** Another program may have used the key, so it is over. The next page has a new one. */
  'new-key',
  'stale',
  'off',
  'try-later'
);

/** What a browser is sent. */
export const fromServer = {
  challenge: fields({ is: one('challenge'), nonce: bytes(32), api: whole, build }),
  /** The page keeps the `state`, and brings a code back only for a sign-in that it began. */
  signin: fields({ is: one('signin'), url: text, state: bytes(32) }),
  /** A person is being asked. The window that asks shows the same `fingerprint`, in Crockford's base32. */
  wait: fields({ is: one('wait'), fingerprint: like('[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}') }),
  ready: fields({ is: one('ready'), session: bytes(32), endsAt: time }),
  result: either(fields({ is: one('result'), id: whole, value: any }), fields({ is: one('result'), id: whole, error })),
  event: either(event('installed.changed'), event('op.done'), event('session.ending')),
  end: fields({ is: one('end'), why: ends }),
} as const;

export type CallName = keyof typeof calls;
export type Args<N extends CallName> = Of<(typeof calls)[N]['args']>;
export type Returns<N extends CallName> = Of<(typeof calls)[N]['returns']>;
export type EventName = keyof typeof events;
export type EventData<N extends EventName> = Of<(typeof events)[N]>;
export type CallError = Of<typeof error>;
export type ErrorCode = CallError['code'];
export type EndWhy = Of<typeof ends>;
export type Hello = Of<typeof fromBrowser.hello>;
export type Call = Of<typeof fromBrowser.call>;
export type FromBrowser = Hello | Call;
export type FromServer = { [K in keyof typeof fromServer]: Of<(typeof fromServer)[K]> }[keyof typeof fromServer];

/** A call that was checked: it exists, and has the arguments it takes. One that changes something has its `op`. */
export type Asked = {
  [N in CallName]: { name: N; args: Args<N> } & ((typeof calls)[N]['changes'] extends true
    ? { op: string }
    : { op?: undefined });
}[CallName];
/** Bytes as they are written in a message. */
export const written = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/** What the proof in a `hello` is about: how it is called, and its text, whose hash is signed. */
export const broughtBy = (its: Hello['with']): [kind: 'none' | 'code' | 'session', text: string] =>
  !its ? ['none', ''] : 'code' in its ? ['code', `${its.code}\n${its.state}`] : ['session', its.session];
/** What a browser signs with its key. `hash`: SHA-256, in base64url. */
export const toProve = (its: { origin: string; nonce: string; build: string; kind: string; hash: string }): string =>
  ['appliance-desktop-web hello v1', its.origin, its.nonce, its.build, its.kind, its.hash].join('\n');

/** What is wrong with one that is not good. */
export type NotAsked = Extract<ErrorCode, 'not-allowed' | 'bad-request'>;

/** Whether this is an answer to that call. */
export const answers = (name: CallName, value: unknown): boolean => match(calls[name].returns, value);

/** What a message from a browser says, or null if it is not one. */
export function heard(message: string): FromBrowser | null {
  if (new TextEncoder().encode(message).length > MAX_MESSAGE) return null;
  let said: unknown;
  try {
    said = JSON.parse(message);
  } catch {
    return null;
  }
  return fits(fromBrowser.hello, said) || fits(fromBrowser.call, said) ? said : null;
}

/** Check a call before anything is done for it. */
export function check({ name, args, op: its }: Call): Asked | NotAsked {
  // Its name comes from outside, and every object has more than was put in it.
  if (!Object.hasOwn(calls, name)) return 'not-allowed';
  const { changes, args: takes } = calls[name as CallName];
  if (changes ? !match(op, its) : its !== undefined) return 'bad-request';
  if (!match(takes, args)) return 'bad-request';
  return { name, args, ...(changes && { op: its }) } as Asked;
}
