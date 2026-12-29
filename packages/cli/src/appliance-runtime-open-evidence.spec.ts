import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicaliseJson, type CatalogueEntry, type CatalogueTrustPolicy } from '@appliance.sh/sdk';

// The command under test reads the pinned key, the real home and, for the
// default home, the login Keychain. All are replaced: a throwaway key pair, and
// two temporary directories. The runtime root is not under the home, which is
// what makes entitlements use files; and nothing here may start a process, so
// a mistake in that fails the test before it reaches `security`. Windows needs
// its own tools to make a file private, and those may run.
const pin = vi.hoisted(() => ({
  policy: { keys: {} as Record<string, string>, generationFloor: 2 },
  home: '',
}));
vi.mock('@appliance.sh/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@appliance.sh/sdk')>()),
  PINNED_CATALOGUE_TRUST: pin.policy,
}));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => `${pin.home}/home`,
}));
vi.mock('./utils/runtime-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/runtime-registry.js')>()),
  runtimeRoot: () => `${pin.home}/state/runtime`,
}));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const refuse = (command: string) => {
    throw new Error(`this test must not start ${command}`);
  };
  const spawnSync = ((command: string, ...rest: [string[]]) =>
    process.platform === 'win32' && ['whoami', 'icacls'].includes(command)
      ? original.spawnSync(command, ...rest)
      : refuse(command)) as typeof original.spawnSync;
  return {
    ...original,
    exec: refuse,
    execSync: refuse,
    execFile: refuse,
    execFileSync: refuse,
    fork: refuse,
    spawn: refuse,
    spawnSync,
  };
});
vi.mock('node:readline/promises', () => ({ createInterface: vi.fn() }));
vi.mock('./utils/fs-acl.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/fs-acl.js')>()),
  restrictWindowsAcl: vi.fn(),
}));
// The first step after the publisher check. Reaching it is what "opens" means
// here; no engine and no VM is ever asked for anything.
const REACHED_START = 'reached the start of the app';
vi.mock('./utils/runtime-wsl-egress.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/runtime-wsl-egress.js')>()),
  runtimeEgressCapability: () => {
    throw new Error(REACHED_START);
  },
}));

import { runRuntimeCommand } from './appliance-runtime';
import { installBundle, uninstallInstalledApp } from './appliance-runtime-install';
import { tinyOciTar } from './utils/bundle-oci-fixture';
import { writeBundle } from './utils/bundle-write';
import { readDevSigningKey } from './utils/bundle-sign';
import { readInstalledApps } from './utils/installed-apps';

const TARGET = 'local';
const INSTALLED_AT = new Date('2026-10-02T00:00:00Z');
const UNREADABLE = 'not one that --answer-stdin can read';
const WARNING = 'Unknown Publisher acknowledgement required';
const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';

let catalogueKey: KeyObject;
let catalogueKeyId: string;
let blocked: Array<Record<string, string>>;
/** Happens while the blacklist is fetched. */
let meanwhile: (() => Promise<void>) | null;

function signed(payload: object, role: 'index' | 'blacklist') {
  const digest = createHash('sha256').update(canonicaliseJson(payload)).digest();
  const sig = sign(null, Buffer.concat([Buffer.from(`appliance/${role}\0`), digest]), catalogueKey);
  return {
    json: JSON.stringify(payload),
    signature: JSON.stringify({ alg: 'ed25519', keyId: catalogueKeyId, role, sig: sig.toString('base64url') }),
  };
}

/** What a fetch at `now` leaves on disk: a signed index, valid from the 1st for 14 days. */
function saveIndex(generation: number, entries: CatalogueEntry[]) {
  const { json, signature } = signed(
    {
      schema: 'appliance.catalogue-index/v1',
      generation,
      issuedAt: '2026-10-01T00:00:00Z',
      expiresAt: '2026-10-15T00:00:00Z',
      entries,
    },
    'index'
  );
  const directory = path.join(pin.home, 'state', 'catalogue');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'verified-cli-index.json'),
    JSON.stringify({
      indexJson: json,
      signatureJson: signature,
      highestGeneration: generation,
      maxSeenWallClock: '2026-10-01T00:00:00Z',
    })
  );
}

const runtime = () => path.join(pin.home, 'state', 'runtime');
const row = () => readInstalledApps(TARGET, runtime())[0]!;

/** `appliance runtime run journal`, and how it ended. */
async function open(at: string, ...args: string[]): Promise<string> {
  return run('journal', at, ...args);
}
async function run(app: string, at: string, ...args: string[]): Promise<string> {
  vi.setSystemTime(new Date(at));
  const said: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((line) => void said.push(String(line)));
  vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('exit');
  }) as never);
  await expect(runRuntimeCommand('run', [app, '--target', TARGET, '--json', ...args])).rejects.toThrow('exit');
  return stripVTControlCharacters(said.join('\n'));
}

interface Asked {
  question: string;
  subject: Record<string, unknown>;
  shown: Record<string, unknown>;
}
/** The same for another program: the question, or null, and how it ended. `answer`: what it writes, or in which pieces. */
async function ask(at: string, answer?: object, app = 'journal'): Promise<{ asked: Asked | null; said: string }> {
  const out: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(((text: string, done?: () => void) => {
    out.push(text);
    done?.();
    return true;
  }) as never);
  const pieces = Array.isArray(answer) ? answer : [Buffer.from(JSON.stringify(answer) ?? '')];
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from(pieces) as never);
  const said = await run(app, at, '--json-question', ...(answer ? ['--answer-stdin'] : []));
  return { asked: out.length ? JSON.parse(out.join('')) : null, said };
}

/** A Journal by `publisher`, signed with a key of its own unless there is one for `signer`. */
async function bundleBy(publisher: string, version = '1.2.0', signer: string = randomUUID(), more: object = {}) {
  const { privateKey } = generateKeyPairSync('ed25519');
  // Not every name of a publisher can be one of a file.
  const file = path.join(pin.home, randomUUID());
  const signingKeyPath = path.join(pin.home, `${signer}.pem`);
  if (!fs.existsSync(signingKeyPath)) {
    fs.writeFileSync(signingKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  }
  const { keyId, publicKeyWire: publicKey } = readDevSigningKey(signingKeyPath);
  const bundle = await writeBundle({
    outputPath: `${file}.appliance.zip`,
    manifest: {
      manifest: 'v2',
      kind: 'runnable',
      type: 'container',
      name: 'journal',
      version,
      license: 'MIT',
      description: 'Private daily notes.',
      publisher: { name: publisher },
      payload: { images: { [platform]: { path: 'payload/image.tar' } } },
      env: {},
      ...more,
    },
    files: [{ path: 'payload/image.tar', data: tinyOciTar(platform) }],
    signingKeyPath,
  });
  return { ...bundle, keyId, publicKey };
}

const uninstall = () => uninstallInstalledApp('journal', { target: TARGET, root: runtime() });
/** Another publisher's Journal takes the place of the installed one, which has to go first. */
async function replace(publisher = 'Someone Else'): Promise<void> {
  const { outputPath } = await bundleBy(publisher);
  await uninstall();
  await installBundle(outputPath, {
    target: TARGET,
    root: runtime(),
    policy: pin.policy,
    now: new Date(),
    verifiedBlacklist: null,
    acceptUnknownPublisher: true,
  });
}

/** A signed Journal, listed at generation 8 and installed from that listing. */
async function installListed(
  tier: CatalogueEntry['publisher']['tier'] = 'first-party',
  more: object = {}
): Promise<CatalogueEntry> {
  const { outputPath, digest, manifest, keyId, publicKey } = await bundleBy('Appliance', undefined, 'appliance', more);
  const entry: CatalogueEntry = {
    appId: 'journal',
    name: 'Journal',
    version: manifest.version,
    description: 'Private daily notes.',
    license: 'MIT',
    paid: false,
    categories: [],
    bundle: { url: 'https://journal.example.test/', digest },
    publisher: { name: 'Appliance', tier, keyId, publicKey },
  };
  saveIndex(8, [entry]);
  const policy: CatalogueTrustPolicy = pin.policy;
  const installed = await installBundle(outputPath, {
    target: TARGET,
    root: runtime(),
    policy,
    now: INSTALLED_AT,
    verifiedBlacklist: null,
    acceptUnknownPublisher: tier === 'unknown',
    grantAll: true,
  });
  expect(installed).toMatchObject({
    publisher: { tier },
    verification: { signature: 'valid', indexBound: { generation: 8 } },
  });
  return entry;
}

beforeEach(() => {
  pin.home = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-open-evidence-'));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
  catalogueKey = privateKey;
  catalogueKeyId = `ed25519:sha256:${createHash('sha256').update(raw).digest('hex')}`;
  pin.policy.keys = { [catalogueKeyId]: `ed25519:${raw.toString('base64url')}` };
  blocked = [];
  meanwhile = null;
  vi.useFakeTimers({ toFake: ['Date'], now: INSTALLED_AT });
  // Only the blacklist is ever fetched on open, dated by the test's clock.
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.includes('/catalogue/blacklist.json')) throw new Error(`unexpected request: ${url}`);
    const happens = meanwhile;
    meanwhile = null;
    await happens?.();
    const { json, signature } = signed(
      {
        schema: 'appliance.blacklist/v1',
        generation: 3,
        issuedAt: new Date(Date.now() - 3_600_000).toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        entries: blocked,
      },
      'blacklist'
    );
    return url.includes('.sig?')
      ? new Response(signature)
      : new Response(json, { headers: { 'X-Appliance-Catalogue-Snapshot': 'a'.repeat(64) } });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(pin.home, { recursive: true, force: true });
});

describe('opening an app that was installed from the catalogue', () => {
  it('opens without a warning at the generation it was installed at, and at a later one', async () => {
    const entry = await installListed();
    expect(await open('2026-10-03T00:00:00Z')).toBe(REACHED_START);
    saveIndex(9, [entry]);
    expect(await open('2026-10-04T00:00:00Z')).toBe(REACHED_START);
    expect(row().lastWarnedAt).toBeUndefined();
  });

  it.each([
    ['a newer version replaced it', '2026-10-04T00:00:00Z', 'newer'],
    ['it was taken down', '2026-10-04T00:00:00Z', 'gone'],
    ['the saved index has expired', '2026-10-16T00:00:00Z', 'expired'],
    ['there is no saved index', '2026-10-04T00:00:00Z', 'no index'],
  ])('warns, and opens once that is accepted, when %s', async (_, at, change) => {
    const entry = await installListed();
    if (change === 'newer') {
      const bundle = { ...entry.bundle, digest: `sha256:${'9'.repeat(64)}` };
      saveIndex(9, [{ ...entry, version: '1.3.0', bundle }]);
    }
    if (change === 'gone') saveIndex(9, []);
    if (change === 'no index') fs.rmSync(path.join(pin.home, 'state', 'catalogue'), { recursive: true });

    expect(await open(at)).toContain(WARNING);
    expect(await open(at, '--accept-unknown-publisher')).toBe(REACHED_START);
    // Accepted for that one run. Remembered, it is not asked again for 30 days.
    expect(await open(at)).toContain(WARNING);
    expect(await open(at, '--remember-unknown-publisher')).toBe(REACHED_START);
    expect(await open(at)).toBe(REACHED_START);
    const days = (count: number) => new Date(Date.parse(at) + count * 86_400_000).toISOString();
    expect(await open(days(29))).toBe(REACHED_START);
    expect(await open(days(30))).toContain(WARNING);
    // What was recorded at install is not rewritten.
    expect(row()).toMatchObject({
      publisher: { tier: 'first-party' },
      verification: { indexBound: { generation: 8 } },
    });
  });

  it('names the installed app whose data a file uses', async () => {
    const more = { mounts: [{ name: 'data', source: 'volume', guest: '/data', readOnly: false }] };
    const entry = await installListed('unknown', more);
    const at = '2026-10-04T00:00:00Z';
    const sharedBy = async (extra: object) => {
      const { outputPath } = await bundleBy('Appliance', '1.3.0', 'appliance', extra);
      return (await ask(at, undefined, outputPath)).asked!.shown.sharesDataOf;
    };
    expect(await sharedBy(more)).toEqual({ name: 'Journal', version: '1.2.0', digest: entry.bundle.digest });
    // It asks for no data, or is itself what is installed.
    expect(await sharedBy({})).toBeUndefined();
    saveIndex(9, []);
    expect((await ask(at)).asked!.shown.sharesDataOf).toBeUndefined();
  });

  it('asks again if the app whose data a file shares is another one, or gone, since the question', async () => {
    const more = { mounts: [{ name: 'data', source: 'volume', guest: '/data', readOnly: false }] };
    await installListed('unknown', more);
    const at = '2026-10-04T00:00:00Z';
    const { outputPath } = await bundleBy('Appliance', '1.3.0', 'appliance', more);
    const remove = () => uninstallInstalledApp('journal', { root: runtime(), target: TARGET });
    const answerTo = (asked: Asked | null) => ({ subject: asked!.subject, remember: false });

    const shared = (await ask(at, undefined, outputPath)).asked;
    expect((await ask(at, answerTo(shared), outputPath)).said).toContain(REACHED_START);
    await remove();
    const alone = await ask(at, answerTo(shared), outputPath);
    expect(alone.said).toContain(WARNING);
    expect(alone.asked!.shown.sharesDataOf).toBeUndefined();
    expect(alone.asked!.subject).not.toHaveProperty('sharesDataDigest');

    await installListed('unknown', more);
    const again = await ask(at, answerTo(alone.asked), outputPath);
    expect(again.said).toContain(WARNING);
    expect(again.asked).toEqual(shared);
  });

  it('starts a newer file of the same publisher also when the saved index has expired', async () => {
    await installListed();
    const at = '2026-10-16T00:00:00Z';
    const { outputPath } = await bundleBy('Appliance', '1.3.0', 'appliance');
    expect(await run(outputPath, at)).toContain(WARNING);
    expect(await run(outputPath, at, '--accept-unknown-publisher')).toBe(REACHED_START);
    const other = await bundleBy('Appliance', '1.3.0');
    expect(await run(other.outputPath, at, '--accept-unknown-publisher')).toContain('from another publisher');
  });

  it('warns when the index no longer vouches for the publisher', async () => {
    const entry = await installListed();
    saveIndex(9, [{ ...entry, publisher: { ...entry.publisher, tier: 'unknown' } }]);
    expect(await open('2026-10-04T00:00:00Z')).toContain(WARNING);
  });

  it('stops warning when the evidence is back', async () => {
    const entry = await installListed();
    saveIndex(9, []);
    expect(await open('2026-10-04T00:00:00Z')).toContain(WARNING);
    saveIndex(10, [entry]);
    expect(await open('2026-10-05T00:00:00Z')).toBe(REACHED_START);
  });

  it('still refuses a blocked app, whatever is accepted', async () => {
    await installListed();
    saveIndex(9, []);
    blocked = [{ appId: 'journal', reason: 'malware' }];
    expect(await open('2026-10-04T00:00:00Z', '--accept-unknown-publisher')).toContain('unsafe-app blacklist (malware');
  });

  it.each([
    ['', { license: 'GPL-3.0' }],
    [', when it became a paid one', { license: 'LicenseRef-Proprietary', paid: true }],
  ])('still refuses an entry for these bytes that contradicts them%s', async (_, change) => {
    const entry = await installListed();
    saveIndex(9, [{ ...entry, ...change }]);
    for (const accept of [[], ['--accept-unknown-publisher'], ['--remember-unknown-publisher']]) {
      expect(await open('2026-10-04T00:00:00Z', ...accept)).toContain(
        'does not match its current catalogue index entry'
      );
    }
  });

  it('warns when the entry became a paid one that says the same', async () => {
    const entry = await installListed();
    saveIndex(9, [{ ...entry, paid: true }]);
    expect(await open('2026-10-04T00:00:00Z')).toContain(WARNING);
  });

  it('takes a yes in the terminal for that one time, and says how to be asked less often', async () => {
    await installListed();
    saveIndex(9, []);
    const at = '2026-10-04T00:00:00Z';
    const answers = ['y', 'y', 'n'];
    const asked = vi.fn(async () => answers.shift() ?? '');
    vi.mocked(createInterface).mockReturnValue({ question: asked, close: () => undefined } as never);
    vi.spyOn(process, 'stdin', 'get').mockReturnValue({ isTTY: true } as never);
    const { isTTY } = process.stdout;
    process.stdout.isTTY = true;
    try {
      for (const outcome of [REACHED_START, REACHED_START, WARNING]) {
        const said = await open(at);
        expect(said).toContain('Yes is for this time. To open it without this question for 30 days,');
        expect(said).toContain('use --remember-unknown-publisher');
        expect(said).toContain(outcome);
        expect(row().lastWarnedAt).toBeUndefined();
      }
      expect(asked).toHaveBeenCalledTimes(3);
      expect(await open(at, '--remember-unknown-publisher')).toBe(REACHED_START);
      expect(await open(at)).toBe(REACHED_START);
      expect(asked).toHaveBeenCalledTimes(3);
      await replace();
      asked.mockImplementationOnce(async () => {
        await replace('A Third');
        return 'y';
      });
      // It has changed during the question, so there is another one.
      expect(await open(at)).toContain(WARNING);
      expect(asked).toHaveBeenCalledTimes(5);
    } finally {
      process.stdout.isTTY = isTTY;
    }
  });

  describe('asked by another program', () => {
    const at = '2026-10-04T00:00:00Z';
    /** Late enough for the blacklist to be fetched again. */
    const later = '2026-10-04T07:00:00Z';
    beforeEach(async () => {
      await installListed();
      saveIndex(9, []);
    });

    it('says exactly what the question is about, and opens that once or for 30 days', async () => {
      const { asked, said } = await ask(at);
      expect(said).toContain(WARNING);
      const { digest, publisher } = row();
      expect(asked).toEqual({
        question: 'unknown-publisher',
        subject: {
          target: TARGET,
          appId: 'journal',
          name: 'Journal',
          version: '1.2.0',
          digest,
          publisher: 'Appliance',
          publisherKeyId: publisher.keyId,
          signature: 'valid',
          running: null,
        },
        shown: { license: 'MIT', source: 'file', controlsSummary: row().controlsSummary },
      });
      const { subject } = asked!;
      expect(await ask(at, { subject, remember: false })).toEqual({ asked: null, said: REACHED_START });
      expect(row().lastWarnedAt).toBeUndefined();
      expect((await ask(at)).asked).toEqual(asked);
      expect(await ask(at, { subject, remember: true })).toEqual({ asked: null, said: REACHED_START });
      expect(await ask(at)).toEqual({ asked: null, said: REACHED_START });
    });

    it.each([false, true])(
      'asks again if another took its place before the answer (remember: %s)',
      async (remember) => {
        const { subject } = (await ask(at)).asked!;
        await replace();
        const { asked, said } = await ask(at, { subject, remember });
        expect(said).toContain(WARNING);
        expect(asked!.subject).toMatchObject({ publisher: 'Someone Else', digest: row().digest });
        expect(row().lastWarnedAt).toBeUndefined();
        expect((await ask(at)).asked).toEqual(asked);
      }
    );

    it.each([false, true])('asks again if another takes its place meanwhile (remember: %s)', async (remember) => {
      const { subject } = (await ask(at)).asked!;
      meanwhile = () => replace();
      const { asked, said } = await ask(later, { subject, remember });
      expect(meanwhile).toBeNull();
      expect(said).toContain(WARNING);
      expect(asked!.subject).toMatchObject({ publisher: 'Someone Else', digest: row().digest });
      expect(row().lastWarnedAt).toBeUndefined();
    });

    it('does not remember with the option, either, what took its place meanwhile', async () => {
      meanwhile = () => replace();
      expect(await open(at, '--remember-unknown-publisher')).toContain(WARNING);
      expect(meanwhile).toBeNull();
      expect(row()).toMatchObject({ publisher: { name: 'Someone Else' } });
      expect(row().lastWarnedAt).toBeUndefined();
    });

    it('takes no answer that differs in anything, or that is none', async () => {
      const { subject } = (await ask(at)).asked!;
      for (const key of Object.keys(subject)) {
        const { asked } = await ask(at, { subject: { ...subject, [key]: 'other' }, remember: true });
        expect(asked?.subject, key).toEqual(subject);
      }
      for (const none of [{ subject: {}, remember: true }, { remember: true }, { subject, remember: 1 }]) {
        expect((await ask(at, none)).said).toContain(UNREADABLE);
      }
      expect(row().lastWarnedAt).toBeUndefined();
    });

    it('reads an answer that is written in one way only', async () => {
      const { subject } = (await ask(at)).asked!;
      const written = JSON.stringify({ subject, remember: true });
      const { target, ...others } = subject;
      for (const [what, answer] of Object.entries({
        'both answers': written.replace('"remember":true', '"remember":false,"remember":true'),
        'both, in another way': written.replace('"remember":true', '"remember":false,"\\u0072emember":true'),
        'a field twice': written.replace('{"target"', '{"target":"other","target"'),
        'one more field': JSON.stringify({ subject, remember: true, more: 1 }),
        'one more field in the subject': JSON.stringify({ subject: { ...subject, more: 1 }, remember: true }),
        'another order': JSON.stringify({ remember: true, subject }),
        'another order in the subject': JSON.stringify({ subject: { ...others, target }, remember: true }),
        'a space': written.replace(':', ': '),
        'two final newlines': `${written}\n\n`,
        'a mark in front': `\uFEFF${written}`,
        'two of them': written + written,
        nothing: '',
      })) {
        const { asked, said } = await ask(at, [Buffer.from(answer)]);
        expect({ what, asked, said }).toEqual({ what, asked: null, said: expect.stringContaining(UNREADABLE) });
      }
      expect(row().lastWarnedAt).toBeUndefined();
      expect((await ask(at, [Buffer.from(`${written}\n`)])).said).toContain(REACHED_START);
      expect(row().lastWarnedAt).toBeDefined();
    });

    it('reads any name, in whatever pieces it arrives, but no broken one', async () => {
      await replace('Café \uFFFD');
      const { subject } = (await ask(at)).asked!;
      const written = Buffer.from(JSON.stringify({ subject, remember: false }));
      const bytes = [...written].map((byte) => Buffer.from([byte]));
      expect(await ask(at, bytes)).toEqual({ asked: null, said: expect.stringContaining(REACHED_START) });
      const mark = written.indexOf('\uFFFD');
      const broken = [written.subarray(0, mark), Buffer.from([0xff]), written.subarray(mark + 3)];
      expect(await ask(at, broken)).toEqual({ asked: null, said: expect.stringContaining(UNREADABLE) });
    });

    it('reads an answer about the largest manifest, and nothing much longer', async () => {
      // The rest of this manifest is less than 2 KiB.
      const { outputPath, manifest } = await bundleBy('\u0001'.repeat(100), `1.0.0-${'a'.repeat(254 * 1024)}`);
      await uninstall();
      const { asked } = await ask(at, undefined, outputPath);
      expect(asked!.subject.version).toBe(manifest.version);
      const answer = { subject: asked!.subject, remember: false };
      expect((await ask(at, answer, outputPath)).said).toContain(REACHED_START);
      let sent = 0;
      const endless = async function* () {
        for (; sent < 8 * 1024 * 1024; sent += 1024) yield Buffer.alloc(1024, ' ');
      };
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from(endless()) as never);
      expect(await run(outputPath, at, '--json-question', '--answer-stdin')).toContain(UNREADABLE);
      expect(sent).toBeLessThan(300 * 1024);
    });

    it('asks nothing when it refuses for another reason, whatever the app is called', async () => {
      const file = path.join(runtime(), 'installed', TARGET, 'apps.json');
      const store = JSON.parse(fs.readFileSync(file, 'utf8'));
      const forged = JSON.stringify({ question: 'unknown-publisher', subject: { name: 'x', publisher: 'y' } });
      store.apps[0].name = `${WARNING}\n${forged}\n`;
      fs.writeFileSync(file, JSON.stringify(store));
      blocked = [{ appId: 'journal', reason: 'malware' }];
      expect(await ask(at)).toEqual({ asked: null, said: expect.stringContaining('unsafe-app blacklist (malware') });
      blocked = [];
      store.apps[0].digest = `sha256:${'0'.repeat(64)}`;
      fs.writeFileSync(file, JSON.stringify(store));
      expect(await ask(later)).toEqual({ asked: null, said: expect.stringContaining('integrity check failed') });
    });
  });

  it('still refuses changed bytes', async () => {
    await installListed();
    const file = path.join(runtime(), 'installed', TARGET, 'apps.json');
    const other = `sha256:${'0'.repeat(64)}`;
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    store.apps[0].digest = other;
    fs.writeFileSync(file, JSON.stringify(store));
    expect(await open('2026-10-04T00:00:00Z', '--accept-unknown-publisher')).toContain('integrity check failed');
  });
});
