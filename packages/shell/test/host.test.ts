import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DesktopHost } from '../src/desktop-host.ts';
import type { Status } from '../src/host.ts';
import { addAction, newBoard, type Board } from '../src/model.ts';
import { failsOn, NO_TERMINAL } from './known.ts';

const cli = [process.execPath, fileURLToPath(new URL('./appliance-stand-in.mjs', import.meta.url))];
const isolated = (name: string): Board => ({ ...newBoard(name), isolation: 'vm' });
let home: string;
let host: DesktopHost;

/** A folder's name in the shell, which on Windows is Git's: `/c/…` for `C:\…`. */
const inShell = (path: string) =>
  process.platform === 'win32'
    ? path.replace(/^(\w):/, (_, drive: string) => `/${drive.toLowerCase()}`).replaceAll('\\', '/')
    : path;

/** The folder last reported. */
let folder = '';

function sink() {
  let end: (status: Status) => void;
  const result = {
    text: '',
    ended: new Promise<Status>((resolve) => (end = resolve)),
    write: (text: string) => void (result.text += text),
    status: (status: Status) => status.is !== 'running' && end(status),
    folder: (path: string) => void (folder = path),
  };
  return result;
}
const shell = async (command: string) => {
  const out = sink();
  host.shell('shop', command, out);
  return { status: await out.ended, text: out.text };
};
const until = async (ready: () => boolean) => {
  for (let n = 0; n < 500 && !ready(); n++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ready(), 'in time');
};
/** Its own number, in the shell. Git's shell on Windows numbers processes its own way. */
const PID = '$(cat /proc/$$/winpid 2>/dev/null || echo $$)';
const running = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
/** Past the instant between two commands, when a terminal loses Control-C. */
const settled = () => new Promise((r) => setTimeout(r, 150));

before(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'appliance-shell-')));
  process.env.HOME = process.env.USERPROFILE = home;
  host = new DesktopHost({ cli, home });
  await host.save('shop', isolated('Corner Shop'));
  const out = sink();
  host.start('shop', out);
  assert.deepEqual(await out.ended, { is: 'done', code: 0 });
  assert.match(out.text, /booting shop/);
});
after(async () => {
  host.close();
  await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test('the shell keeps its folder and variables, and shows only what commands print', async () => {
  assert.deepEqual(await shell('mkdir -p src && cd src && export WHO=me'), {
    status: { is: 'done', code: 0 },
    text: '',
  });
  assert.equal(folder, inShell(join(home, '.appliance/vm/shop/workspace/src')));
  assert.deepEqual(await shell('echo "$WHO: it\'s $(basename "$PWD")"'), {
    status: { is: 'done', code: 0 },
    text: "me: it's src\n",
  });
  assert.deepEqual((await shell('exit_code() { return 7; }; exit_code')).status, { is: 'done', code: 7 });
  assert.equal((await shell('printf "a\\nb"\n printf c')).text, 'a\nbc');
});

test('odd commands do not break it', async () => {
  assert.notDeepEqual((await shell("echo 'unfinished")).status, { is: 'done', code: 0 });
  assert.equal((await shell('cat; echo "wow!"')).text, 'wow!\n');
  assert.equal((await shell(`echo ${'x'.repeat(5000)}`)).status.is, 'failed');
  assert.equal((await shell('echo still here')).text, 'still here\n');
});

test(
  'stop interrupts a command and keeps the shell; again ends it',
  failsOn({ win32: { why: NO_TERMINAL, match: /./ } }),
  async () => {
    await shell('KEPT=yes');
    const slow = sink();
    host.shell('shop', 'echo begun; sleep 30', slow);
    await until(() => slow.text.includes('begun'));
    await settled();
    host.interrupt('shop');
    assert.deepEqual(await slow.ended, { is: 'done', code: -1 });
    assert.equal((await shell('echo $KEPT')).text, 'yes\n');

    const stubborn = sink();
    host.shell('shop', 'bash -c \'trap "" INT; echo begun; sleep 30\'', stubborn);
    await until(() => stubborn.text.includes('begun'));
    await settled();
    host.interrupt('shop');
    host.interrupt('shop');
    assert.deepEqual(await stubborn.ended, { is: 'done', code: -1 });
    assert.equal((await shell('echo "[$KEPT]"')).text, '[]\n', 'a new shell');
  }
);

test('blocks run beside the shell and stop on their own', async () => {
  const [server, check] = [sink(), sink()];
  host.run('shop', 'server', 'echo listening; sleep 30', server);
  host.run('shop', 'check', 'echo checked; false', check);
  assert.deepEqual(await check.ended, { is: 'done', code: 1 });
  assert.equal(check.text, 'checked\n');
  await until(() => server.text.includes('listening'));
  host.stop('shop', 'server');
  assert.deepEqual(await server.ended, { is: 'done', code: -1 });
});

const STOPPED = failsOn({ win32: { why: NO_TERMINAL, match: /./ } });
test('a stopped block leaves nothing running in the machine', { timeout: 20_000, ...STOPPED }, async (t) => {
  const stubborn = sink();
  host.run('shop', 'stubborn', `bash -c 'trap "" INT; echo pid ${PID}; while :; do sleep 0.2; done'`, stubborn);
  await until(() => /pid \d+\n/.test(stubborn.text));
  const pid = Number(/pid (\d+)/.exec(stubborn.text)![1]);
  t.after(() => running(pid) && process.kill(pid, 'SIGKILL'));
  await settled();
  host.stop('shop', 'stubborn');
  assert.deepEqual(await stubborn.ended, { is: 'done', code: -1 });
  await until(() => !running(pid));
});

test('a board is kept, and never written over an edit made elsewhere', async () => {
  const board = isolated('Corner Shop');
  addAction(board, 'Test', 'npm test');
  await host.save('shop', board);
  assert.deepEqual(await host.list(), [{ name: 'shop', power: 'running', board }]);
  const path = join(home, '.appliance/shell/shop.json');
  const edited = (await readFile(path, 'utf8')).replace('Corner', 'Village');
  await writeFile(path, edited);
  await assert.rejects(host.save('shop', board), /changed outside/);
  assert.equal(await readFile(path, 'utf8'), edited);
  await writeFile(path, '{"version":9}');
  assert.match((await host.list())[0].problem ?? '', /version 9/);
  await rm(path);
  await assert.rejects(host.save('../shop', board), /not an appliance name/);
});

test('appliances share a machine unless their policy says otherwise', async () => {
  await host.save('notes', newBoard('Notes'));
  await host.save('clock', newBoard('Clock'));
  const up = sink();
  host.start('notes', up);
  assert.deepEqual(await up.ended, { is: 'done', code: 0 });
  assert.match(up.text, /booting appliance\n/);
  const power = async () => Object.fromEntries((await host.list()).map((a) => [a.name, a.power]));
  assert.deepEqual(await power(), { clock: 'running', notes: 'running', shop: 'running' });
  const where = async (name: string) => {
    const out = sink();
    host.shell(name, 'pwd', out);
    await out.ended;
    return out.text.trim();
  };
  assert.equal(await where('notes'), inShell(join(home, '.appliance/vm/appliance/workspace/appliances/notes')));
  assert.equal(await where('clock'), inShell(join(home, '.appliance/vm/appliance/workspace/appliances/clock')));
  await assert.rejects(host.save('clock', isolated('Clock')), /cannot move/);

  const [server, down] = [sink(), sink()];
  host.run('clock', 'server', 'echo listening; sleep 30', server);
  await until(() => server.text.includes('listening'));
  host.shutDown('notes', down);
  await Promise.all([down.ended, server.ended]);
  assert.deepEqual(await power(), { clock: 'stopped', notes: 'stopped', shop: 'running' });
  await host.forget('notes');
  await host.forget('clock');
});

test('files go into an appliance and come back as they were', async () => {
  const text = `it's “quoted” $HOME \`no\` \\ \t\n${'long '.repeat(3000)}\nEND\n`;
  await host.write('shop', '.appliance/shell/feedback.md', text);
  assert.equal(await host.read('shop', '.appliance/shell/feedback.md'), text);
  await host.write('shop', 'empty', '');
  assert.equal(await host.read('shop', 'empty'), '');
  await host.remove('shop', 'empty');
  assert.equal(await host.read('shop', 'empty'), null);
});

test('an appliance that did not start says why, and is still listed', async () => {
  await host.save('broken', isolated('Broken'));
  const out = sink();
  host.start('broken', out);
  assert.deepEqual(await out.ended, { is: 'done', code: 1 });
  assert.match(out.text, /no space left/);
  assert.equal((await host.list()).find((a) => a.name === 'broken')?.power, 'missing');
  await host.forget('broken');
  assert.equal((await host.list()).length, 1);
});

test('one that is off says so, and so does a missing command', async () => {
  const [stopped, late, none] = [sink(), sink(), sink()];
  host.shutDown('shop', stopped);
  await stopped.ended;
  host.run('shop', 'late', 'echo no', late);
  assert.equal((await late.ended).is, 'failed');
  assert.match(late.text, /no shell channel/);
  const bare = new DesktopHost({ cli: [join(home, 'nowhere')], home });
  await bare.save('other', isolated('Other'));
  bare.shell('other', 'echo no', none);
  assert.match(JSON.stringify(await none.ended), /not found on this computer/);
  await assert.rejects(bare.list(), /not found on this computer/);
});
