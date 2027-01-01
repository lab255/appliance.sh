// Handing comments to bb and herdr, with stand-ins that write down what they
// were told, and what is kept of the choice between agents.

import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, parseSettings } from '../src/agents.ts';
import { DesktopHost } from '../src/desktop-host.ts';
import { brief } from '../src/feedback.ts';
import { addNote, newBoard } from '../src/model.ts';

const cli = [process.execPath, fileURLToPath(new URL('./appliance-stand-in.mjs', import.meta.url))];
let home: string;
let host: DesktopHost;
const told = async () => (await readFile(join(home, 'told'), 'utf8')).trim().split('\n');

async function program(name: string, body: string): Promise<void> {
  const file = join(home, 'bin', name);
  await writeFile(file, `#!/bin/sh\necho "${name} $*" >> "$HOME/told"\n${body}\n`);
  await chmod(file, 0o755);
  // Windows starts only real programs: this one is Node, which runs that script.
  if (process.platform === 'win32') await copyFile(process.execPath, `${file}.exe`);
}
/** What such a copy of Node does before anything else. */
const RUN_SCRIPT = `import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';
const script = process.execPath.replace(/\\.exe$/, '');
if (/[\\\\](bb|herdr)$/.test(script)) {
  // Node takes the first word for a file, and has made it a full path.
  const [first, ...rest] = process.argv.slice(1);
  process.exit(spawnSync('bash', [script, basename(first), ...rest], { stdio: 'inherit' }).status ?? 1);
}`;

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'appliance-shell-agents-'));
  process.env.HOME = process.env.USERPROFILE = home;
  if (process.platform === 'win32') {
    process.env.PATH = `${join(home, 'bin')}${delimiter}${process.env.PATH}`;
    process.env.NODE_OPTIONS = `--import "data:text/javascript,${encodeURIComponent(RUN_SCRIPT)}"`;
  } else process.env.PATH = `${join(home, 'bin')}${delimiter}/usr/bin${delimiter}/bin`;
  delete process.env.FORCE_COLOR;
  delete process.env.BB_CLI;
  delete process.env.BB_DATA_DIR;
  delete process.env.BB_SERVER_URL;
  delete process.env.APPLIANCE_VM;
  await mkdir(join(home, 'bin'));
  host = new DesktopHost({ cli, home });
  await host.change('shop', () => newBoard('Corner Shop'));
});
after(async () => {
  host.close();
  await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test('what is not there says so', async () => {
  assert.deepEqual(
    (await host.agents()).map((a) => [a.id, a.ready, a.detail]),
    [
      ['claude-code', false, 'Not connected'],
      ['codex', false, 'Not connected'],
      ['bb', false, 'Not installed'],
      ['herdr', false, 'Not installed'],
    ]
  );
  await assert.rejects(host.prepare('shop', 'codex', 'go'), /^Error: codex is not connected$/);
});

test('bb gets the comments in a thread, in the project that was picked', async () => {
  await program(
    'bb',
    `case "$1 $2" in
  "machine list") echo '[{"id":"h1"},{"id":"h2"}]' ;;
  "project list") echo '[{"id":"p1","name":"Shop"}]' ;;
  "thread spawn") case "$*" in *personal*) echo "only for the personal project" >&2; exit 1 ;; esac; cat > "$HOME/prompt"; echo '{"id":"thr_1"}' ;;
esac`
  );
  const state = async () => (await host.agents()).find((a) => a.id === 'bb')!;
  assert.equal((await state()).detail, 'Can’t be reached: this computer is not one of its machines');
  await mkdir(join(home, '.bb-machines/here'), { recursive: true });
  await writeFile(join(home, '.bb-machines/here/host-id'), 'h2\n');
  const bb = await state();
  assert.deepEqual([bb.ready, bb.choices], [true, [{ id: 'p1', title: 'Shop' }]]);
  const { done } = await host.handOff('shop', 'bb', 'p1', 'Comments', 'line one\nline two');
  await done;
  assert.equal(await readFile(join(home, 'prompt'), 'utf8'), 'line one\nline two');
  assert.deepEqual((await told()).slice(-2), [
    `bb thread spawn --project p1 --machine h2 --environment ${join(home, '.appliance/shell-agents/shop')} --title Comments --prompt-file - --json`,
    'bb thread wait thr_1 --timeout 1h',
  ]);
});

test(
  'bb is told where its server is when that is another computer',
  { skip: process.platform === 'win32' },
  async () => {
    // What bb's worker is here: it has a port that it writes down, and passes commands on at another one.
    const open = (answer: unknown) =>
      new Promise<Server>((resolve) => {
        const server = createServer((_, to) => to.end(JSON.stringify(answer)));
        server.listen(0, '127.0.0.1', () => resolve(server));
      });
    const port = (server: Server) => (server.address() as AddressInfo).port;
    const [own, other, door] = [
      await open({ hostId: 'h2' }),
      await open([{ id: 'h1' }]),
      await open([{ id: 'h1' }, { id: 'h2' }]),
    ];
    const file = join(home, '.bb-machines/here/host-daemon-port');
    await program(
      'bb',
      `echo "at $BB_SERVER_URL" >> "$HOME/told"
[ "$BB_SERVER_URL" != http://127.0.0.1:2 ] || { echo "no answer" >&2; exit 1; }
[ -n "$BB_SERVER_URL" ] || [ -e "$HOME/own-server" ] || { echo "Cannot connect to BB server" >&2; exit 1; }
case "$1" in machine) echo '[{"id":"h2"}]' ;; project) echo '[]' ;; thread) echo '{"id":"thr_2"}' ;; esac`
    );
    const at = async () => {
      await host.agents();
      return (await told()).filter((line) => line.startsWith('at')).at(-1);
    };
    try {
      assert.equal(await at(), 'at', 'nothing says that there is a worker');
      await writeFile(file, String(port(other)));
      assert.equal(await at(), 'at', 'another program has the port now');
      await writeFile(file, String(port(own)));
      assert.equal(await at(), `at http://127.0.0.1:${port(door)}`);
      const before = (await told()).length;
      await (
        await host.handOff('shop', 'bb', 'p1', 'Comments', 'x')
      ).done;
      const during = (await told()).slice(before).filter((line) => line.startsWith('at'));
      assert.deepEqual(
        [...new Set(during.slice(1))],
        [`at http://127.0.0.1:${port(door)}`],
        'one server for all of it'
      );
      await writeFile(join(home, 'own-server'), '');
      assert.equal(await at(), 'at', 'a server on this computer comes before that');
      await rm(join(home, 'own-server'));
      process.env.BB_SERVER_URL = 'http://127.0.0.1:1';
      assert.equal(await at(), 'at http://127.0.0.1:1', 'what it was told comes first');
      process.env.BB_SERVER_URL = 'http://127.0.0.1:2';
      assert.equal(await at(), 'at http://127.0.0.1:2', 'and no other takes its place when it does not answer');
    } finally {
      delete process.env.BB_SERVER_URL;
      await rm(file, { force: true });
      for (const server of [own, other, door]) server.close();
    }
  }
);

test('herdr gets a workspace with an agent that is told where to look', async () => {
  await program('herdr', `[ "$1" = workspace ] && echo '{"result":{"root_pane":{"pane_id":"w1:p1"}}}'; exit 0`);
  const { done } = await host.handOff('shop', 'herdr', 'codex', 'Comments', 'the comments');
  await done;
  const folder = join(home, '.appliance/shell-agents/shop');
  assert.equal(await readFile(join(folder, 'comments.md'), 'utf8'), 'the comments');
  const [create, start, prompt] = (await told()).slice(-3);
  assert.equal(create, `herdr workspace create --cwd ${folder} --label Comments --no-focus`);
  const name = /^herdr agent start (a-shop-[0-9a-f]{6}) --kind codex --pane w1:p1$/.exec(start)?.[1];
  assert.equal(prompt, `herdr agent prompt ${name} Read comments.md in this folder and do what it asks. --wait`);
});

test('a program that fails says why, without its command line', async () => {
  await program('herdr', 'echo "no server is running" >&2; exit 2');
  assert.equal((await host.agents()).at(-1)!.detail, 'Can’t be reached: no server is running');
  await assert.rejects(host.handOff('shop', 'herdr', 'codex', 'Comments', 'x'), /^Error: no server is running$/);
});

test('an agent outside is told how to reach in', () => {
  const board = newBoard('Corner Shop');
  addNote(board, 'shell', 'Taller');
  assert.ok(
    brief(board, host.reach('shop')).includes(`vm dev shell --name appliance -- 'cd appliances/shop && ls -a'`)
  );
  assert.ok(!brief(board).includes('vm dev shell'));
});

test('the choice is kept, and nonsense in its file is not', async () => {
  assert.deepEqual(await host.agentSettings(), DEFAULTS);
  await host.saveAgentSettings({ use: 'bb', picks: { bb: 'p1' } });
  assert.deepEqual(await host.agentSettings(), { use: 'bb', picks: { bb: 'p1' } });
  assert.deepEqual(parseSettings('{"use":"other","picks":{"codex":"x","herdr":3}}'), DEFAULTS);
});
