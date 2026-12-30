/** Changing Appliance itself: its source goes into an appliance, and comes back as edits. */

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import type { Edit } from './diff.ts';
import { ownNames } from './feedback.ts';
import type { Self } from './host.ts';
import { checked, copyIn, digest, readSource, type Source } from './self-files.ts';
import { quoted } from './session.ts';

type Ask = (name: string, command: string) => Promise<{ code: number; text: string }>;

/** Where the source goes in the appliance, and which original it was made from. */
const FOLDER = 'src';
const BASE = '.appliance/shell/base';
/** What the source needs to be checked, and nothing here can change. It is beside the source, as if it were in it. */
const FIXED = 'serve';

const PACKAGE = {
  name: 'appliance-desktop',
  private: true,
  type: 'module',
  scripts: { check: 'tsc -p .' },
  devDependencies: { '@types/node': '^24', '@types/ws': '^8', typescript: '^5.9' },
};
const TSCONFIG = {
  compilerOptions: {
    target: 'es2023',
    lib: ['es2023', 'dom', 'dom.iterable'],
    module: 'esnext',
    moduleResolution: 'bundler',
    types: ['node'],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    erasableSyntaxOnly: true,
    verbatimModuleSyntax: true,
    rootDirs: [FOLDER, '.'],
    paths: { aluminium: ['./aluminium/index.d.ts'], 'aluminium/wire.js': ['./aluminium/wire.d.ts'] },
  },
  include: [FOLDER],
};

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export class DesktopSelf implements Self {
  private readonly ask: Ask;
  private readonly home: string;
  /** What is running, and the source it was made from. */
  private readonly running: Source;
  private readonly original: Source;
  private readonly root: string;
  readonly edited: boolean;
  readonly named: Self['named'];
  readonly use?: Self['use'];

  /** `runs`: an edited copy may run here, once it was read. */
  constructor(ask: Ask, home: string, runs: boolean) {
    if (runs) this.use = (edits) => this.keep(edits);
    this.ask = ask;
    this.home = home;
    const here = import.meta.dirname;
    // Set by bin/appliance-shell.mjs. Without it this is the original.
    this.root = process.env.APPLIANCE_SHELL_ROOT ?? join(here, '..');
    this.original = readSource(join(this.root, 'src'));
    this.running = readSource(here);
    this.named = ownNames(this.running.values());
    this.edited = digest(this.running) !== digest(this.original);
  }

  /** Write files in the appliance, all in one go. */
  private async put(name: string, files: Iterable<[string, string]>, first = ''): Promise<void> {
    const one = ([path, text]: [string, string]) =>
      `base64 -d > ${quoted(path)} <<'END'\n${Buffer.from(text).toString('base64').replace(/.{76}/g, '$&\n')}\nEND`;
    const { code } = await this.ask(name, ['set -e', first, ...[...files].map(one)].filter(Boolean).join('\n'));
    if (code !== 0) throw new Error('its source could not be put in the project');
  }

  async prepare(name: string): Promise<void> {
    const base = digest(this.original);
    const { text } = await this.ask(name, `cat ${BASE} 2>/dev/null; [ -f ${FOLDER}/desktop.ts ] && echo there`);
    // Unread edits from last time are built on, unless Appliance is newer.
    if (text.includes(base) && text.includes('there')) return;
    const types = join(this.root, '.aluminium/packages/aluminium-ts');
    const files: [string, string][] = [
      ['package.json', json(PACKAGE)],
      ['tsconfig.json', json(TSCONFIG)],
      ...(existsSync(types) ? readdirSync(types) : [])
        .filter((file) => file.endsWith('.d.ts'))
        .map((file): [string, string] => [`aluminium/${file}`, readFileSync(join(types, file), 'utf8')]),
      ...readdirSync(join(this.root, 'src', FIXED)).map((file): [string, string] => {
        const path = `${FIXED}/${file}`;
        return [path, readFileSync(join(this.root, 'src', path), 'utf8')];
      }),
      ...this.source(),
      [BASE, base],
    ];
    await this.put(name, files, `rm -rf ${FOLDER} && mkdir -p ${FOLDER} aluminium ${FIXED} .appliance/shell`);
  }
  private source = () => [...this.running].map(([file, text]): [string, string] => [`${FOLDER}/${file}`, text]);

  async changes(name: string): Promise<Edit[]> {
    const { code, text } = await this.ask(
      name,
      `cd ${FOLDER} || exit 44; for f in *; do [ -f "$f" ] && [ ! -L "$f" ] || continue; ` +
        `echo ":$(printf %s "$f" | base64 | tr -d '\\n')"; head -c 1000000 "$f" | base64; done`
    );
    if (code !== 0) throw new Error('its source could not be read');
    const plain = (base64: string) => Buffer.from(base64, 'base64').toString();
    const theirs = checked(
      text
        .split(/^:/m)
        .slice(1)
        .map((part): [string, string] => {
          const end = part.indexOf('\n');
          return [plain(part.slice(0, end)), plain(part.slice(end + 1))];
        })
    );
    const names = new Set([...this.running.keys(), ...theirs.keys()]);
    return [...names]
      .sort()
      .map((file) => ({ file, before: this.running.get(file) ?? null, after: theirs.get(file) ?? null }))
      .filter((edit) => edit.before !== edit.after);
  }

  async discard(name: string): Promise<void> {
    await this.put(name, this.source(), `rm -rf ${FOLDER} && mkdir -p ${FOLDER}`);
  }

  private async keep(edits: Edit[]): Promise<void> {
    // The launcher would put them aside, and open the new version without them.
    if (digest(readSource(join(this.root, 'src'))) !== digest(this.original)) {
      throw new Error(
        'Appliance was updated while it was open, and these are for the version before. Open Appliance again, then send your comments again'
      );
    }
    // What was read is what is written: the appliance is not asked again.
    const next = new Map(this.running);
    for (const { file, after } of edits) {
      if (after === null) next.delete(file);
      else next.set(file, after);
    }
    const source = checked(next);
    for (const [file, text] of source) {
      try {
        stripTypeScriptTypes(text);
      } catch (error) {
        throw new Error(`${file} is not valid: ${(error as Error).message.split('\n')[0]}`);
      }
    }
    const copy = copyIn(this.home);
    const made = `${copy}.new`;
    await rm(made, { recursive: true, force: true });
    await mkdir(join(made, 'src'), { recursive: true });
    for (const [file, text] of source) await writeFile(join(made, 'src', file), text);
    await writeFile(join(made, 'base'), digest(this.original));
    await this.starts(join(made, 'src/desktop.ts'));
    await rm(copy, { recursive: true, force: true });
    await rename(made, copy);
  }

  /** Build its first window with sample data and nothing on screen. */
  private starts(entry: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, APPLIANCE_SHELL_DEMO: '1' };
      const window = join(this.root, 'bin/window.mjs');
      execFile(process.execPath, [window, entry, '--check'], { env, timeout: 30_000 }, (error, _out, err) => {
        if (!error) return resolve();
        reject(new Error(`it does not start: ${err.trim().split('\n')[0]?.slice(0, 300) || 'it did not say why'}`));
      });
    });
  }

  async restore(): Promise<void> {
    await rm(copyIn(this.home), { recursive: true, force: true });
  }
}
